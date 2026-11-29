---
title: "PostgreSQL idle in transaction 세션"
description: "트랜잭션을 연 채 멈춘 세션이 락과 VACUUM 에 주는 영향과 idle_in_transaction_session_timeout 등 타임아웃 설정의 차이를 정리합니다."
pubDate: "2026-11-30T08:25:05+09:00"
category: "Database"
tags: ["postgresql", "transaction", "timeout", "lock", "vacuum", "spring"]
---
`pg_stat_activity` 에 `idle in transaction` 상태가 오래 남아 있는 세션이 보일 때가 있다. 쿼리는 안 돌고 있는데 트랜잭션은 열려 있다. 이 글은 이런 세션이 **왜 위험한지**, 그리고 PostgreSQL 의 **타임아웃 설정**으로 어떻게 막는지를 정리한다.

[트랜잭션 안의 외부 API 호출](../transactional-external-api-call/)에서 본 문제의 DB 쪽 증상이 바로 이것이다. 예시는 PostgreSQL 과 Spring Data JPA 기준이고, 동작은 Docker 의 PostgreSQL 16 으로 재현했다.

## 문제 상황

```kotlin
@Transactional
fun confirm(orderId: Long) {
    val order = orderRepository.findByIdForUpdate(orderId) // SELECT ... FOR UPDATE
    paymentClient.approve(order)                            // 외부 호출 (느릴 수 있음)
    order.confirm()
}
```

외부 호출이 30초 걸리면, 그동안 이 세션은 쿼리를 보내지 않는다. 하지만 트랜잭션은 열려 있다. PostgreSQL 은 이 상태를 `idle in transaction` 으로 보여 준다.

이때 두 가지가 동시에 틀어진다. 락이 풀리지 않고, VACUUM 이 정리를 못 한다.

![세션 A 가 FOR UPDATE 후 외부 호출로 쉬는 동안 세션 B 는 락을 기다리고 VACUUM 은 다른 테이블의 dead tuple 도 회수하지 못하다가, 5초 타임아웃으로 A 가 종료되자 둘 다 풀린다](./img-1.svg)

## 1. 무엇을 막나: 락

`FOR UPDATE` 로 잡은 행 락은 커밋·롤백까지 유지된다. 같은 주문을 건드리는 다른 요청은 전부 대기한다. 대기하는 쪽도 커넥션을 쥐고 있으니 **커넥션 풀이 빠르게 고갈**된다. 락의 종류는 [DB 락의 종류](../database-lock-types/)에 정리했다.

명시적 락이 없어도 문제다. 트랜잭션 안에서 조회만 한 테이블에도 테이블 수준 락(`ACCESS SHARE`)이 남는다. 이 상태에서 `ALTER TABLE` 이 오면 DDL 이 기다리고, 그 뒤에 온 일반 쿼리까지 줄을 선다. 이 연쇄는 [PostgreSQL 마이그레이션의 lock_timeout](../postgres-migration-lock-timeout/)에서 다뤘다.

## 2. 무엇을 막나: VACUUM

PostgreSQL 은 MVCC 라서, 열려 있는 오래된 트랜잭션이 볼 수 있는 행 버전을 지우지 못한다. `idle in transaction` 세션이 오래 살아 있으면 **VACUUM 이 dead tuple 을 회수하지 못한다**. 테이블과 인덱스가 부풀고, 쿼리가 느려진다.

이 문제는 락과 달리 **세션이 건드린 테이블에만 머물지 않는다.** 재현에서 세션 A 는 `orders` 행 하나만 잠갔다. 그 사이 다른 테이블 `other` 의 1000행을 UPDATE 하고 VACUUM 하자 결과는 이랬다.

```text
tuples: 0 removed, 2000 remain, 1000 are dead but not yet removable
```

A 가 종료된 뒤 같은 VACUUM 은 `1000 removed` 였다. 공식 문서도 큰 락을 잡지 않았더라도 열린 트랜잭션은 최근 dead tuple 의 정리를 막는다고 적고 있다.

## 방법 1. idle_in_transaction_session_timeout

**막는 것: 트랜잭션 안에서 쉬는 세션.** 트랜잭션을 연 채 지정 시간 이상 쿼리가 없으면 서버가 **세션을 종료**한다(PostgreSQL 9.6+, 기본값 0 = 끔).

```sql
ALTER ROLE app_user SET idle_in_transaction_session_timeout = '60s';
```

- 장점: 앱 버그와 상관없이 DB 가 스스로 방어한다.
- 단점: 트랜잭션만이 아니라 **커넥션이 끊긴다**. 앱은 그 커넥션으로 다음 쿼리를 보낼 때 오류를 받고, 트랜잭션은 롤백된 상태다.

재현에서는 5초로 걸었다. 세션 B 는 약 4초 기다린 뒤 UPDATE 를 마쳤고, 세션 A 가 뒤늦게 보낸 `COMMIT` 은 이렇게 끝났다.

```text
FATAL:  terminating connection due to idle-in-transaction timeout
server closed the connection unexpectedly
```

DB 전체(`postgresql.conf`)보다 **애플리케이션 롤 단위**로 거는 편이 안전하다. 마이그레이션·배치 롤에는 다른 값을 줄 수 있다. `ALTER ROLE ... SET` 은 새로 맺는 세션부터 적용되니, 이미 풀에 있는 커넥션은 다시 연결돼야 바뀐다.

## 방법 2. statement_timeout

**막는 것: 오래 실행되는 쿼리.** 쿼리 하나가 지정 시간 이상 실행되면 그 쿼리를 취소한다. 세션은 살아 있다.

`idle in transaction` 은 쿼리를 실행 중이 아니므로 **이 설정으로는 막히지 않는다**. `statement_timeout = '1s'` 로 트랜잭션을 열고 3초 쉬어 봐도 `COMMIT` 은 정상으로 끝났다.

- statement_timeout: 오래 **도는** 쿼리
- idle_in_transaction_session_timeout: 오래 **쉬는** 트랜잭션

## 방법 3. transaction_timeout

**막는 것: 트랜잭션 전체 시간(PostgreSQL 17+).** 트랜잭션이 지정 시간을 넘으면 세션을 종료한다. 쿼리를 계속 보내며 오래 끄는 트랜잭션까지 잡는다.

PostgreSQL 17 에서 `transaction_timeout = '2s'` 를 걸고 1초, 1.5초짜리 쿼리를 이어 보내자 두 번째 쿼리 도중 `terminating connection due to transaction timeout` 으로 세션이 끊겼다. 쉬지 않아도 잡힌다는 점이 방법 1과 다르다.

문서에 따르면 `transaction_timeout` 이 다른 두 타임아웃보다 짧거나 같으면 긴 쪽은 무시된다. PostgreSQL 16 에는 이 설정이 없다(`pg_settings` 에도 없다). 버전이 받쳐 주면 가장 직접적인 장치다.

## 진단 쿼리

```sql
SELECT pid, usename, state, now() - xact_start AS xact_age, left(query, 80) AS last_query
FROM pg_stat_activity
WHERE state LIKE 'idle in transaction%'
ORDER BY xact_start;
```

`LIKE` 로 거는 이유는 트랜잭션 안에서 오류가 난 뒤 멈춘 `idle in transaction (aborted)` 상태까지 보기 위해서다. 이 상태도 커넥션을 쥐고 있다.

`query` 컬럼은 **마지막으로 실행한** 쿼리다. 그 뒤에 앱 코드 어디서 멈췄는지 추적하는 단서가 된다.

## 정리

| 설정 | 잡는 것 | 동작 | 버전 |
|---|---|---|---|
| statement_timeout | 오래 실행되는 쿼리 | 쿼리 취소 | 오래전부터 |
| idle_in_transaction_session_timeout | 트랜잭션 안에서 쉬는 세션 | 세션 종료 | 9.6+ |
| idle_session_timeout | 트랜잭션 밖에서 쉬는 세션 | 세션 종료 | 14+ |
| transaction_timeout | 트랜잭션 전체 시간 | 세션 종료 | 17+ |

네 설정 모두 기본값은 0(끔)이다.

실무에서는 **원인은 앱에서, 방어는 DB 에서** 한다. 트랜잭션 안의 외부 호출을 빼는 것이 근본 해결이고, 타임아웃은 놓친 버그가 DB 전체를 끌고 내려가지 않게 하는 안전망이다. `idle_session_timeout` 은 커넥션 풀이 유지하는 유휴 커넥션까지 끊는다. 공식 문서도 풀러나 미들웨어를 거치는 연결에는 조심하라고 적고 있으니, 앱 롤에는 걸지 않는 편이 낫다.

## 참고

- [PostgreSQL 문서 — Client Connection Defaults](https://www.postgresql.org/docs/current/runtime-config-client.html)
- [PostgreSQL 문서 — Routine Vacuuming](https://www.postgresql.org/docs/current/routine-vacuuming.html)
- [PostgreSQL 문서 — ALTER ROLE](https://www.postgresql.org/docs/current/sql-alterrole.html)
