---
title: "PostgreSQL 마이그레이션의 lock_timeout"
description: "ALTER TABLE 이 긴 트랜잭션 뒤에서 락을 기다리며 서비스 전체를 막는 이유와, lock_timeout·재시도로 Flyway 마이그레이션을 안전하게 만드는 방법을 정리합니다."
pubDate: "2026-11-29T17:31:07+09:00"
category: "Database"
tags: ["postgresql", "flyway", "migration", "lock-timeout", "ddl"]
---
[운영 DB에 Flyway 처음 도입하기](../flyway-production-introduction/)에서 `lock_timeout` 과 재시도는 "문서로만 정리한 예방 항목"으로 남겨 두었다. 컬럼 하나 추가하는 마이그레이션이 왜 서비스를 멈출 수 있는지, 그리고 그걸 어떻게 막는지 이 글에서 정리한다.

예시는 PostgreSQL 과 Flyway(Spring Boot) 기준이다. 아래 동작은 로컬 PostgreSQL 16 과 Flyway 11 로 재현해 확인했다.

## 문제 상황

아래 마이그레이션은 PostgreSQL 11 이후로 테이블 크기와 상관없이 **거의 즉시 끝난다**. 상수 기본값이 있는 컬럼 추가는 테이블을 다시 쓰지 않고 메타데이터만 바꾸기 때문이다. 200만 행 테이블에서 돌려 봐도 20ms 정도였다.

```sql
-- V12__add_order_memo.sql
ALTER TABLE orders ADD COLUMN memo text DEFAULT '' NOT NULL;
```

그런데 배포 순간 API 가 전부 멈출 수 있다. 순서는 이렇다.

1. 세션 A: 배치나 분석 쿼리가 `orders` 를 읽는 트랜잭션을 길게 열어 두고 있다(`ACCESS SHARE` 락).
2. 세션 B: 마이그레이션의 `ALTER TABLE` 이 `ACCESS EXCLUSIVE` 락을 요청한다. A 와 충돌해서 **기다린다**.
3. 세션 C, D, E …: 평범한 `SELECT * FROM orders` 가 들어온다. `ACCESS SHARE` 는 A 와는 충돌하지 않지만, **먼저 줄 선 B 의 `ACCESS EXCLUSIVE` 와 충돌하므로 B 뒤에 줄을 선다**.

![긴 트랜잭션 A 가 ACCESS SHARE 를 잡고 있으면 ALTER TABLE B 가 기다리고, 그 뒤에 온 SELECT 들이 B 뒤에 쌓인다. lock_timeout 으로 B 가 포기하면 쌓였던 SELECT 가 풀린다](./img-1.svg)

로컬에서 A 를 10초 열어 두고 재현해 보면 `pg_blocking_pids()` 로 C 가 A 가 아니라 **B 에게 막혀 있다**는 것이 보인다. C 는 금방 끝날 조회인데 A 가 끝날 때까지 9초 가까이 기다렸다.

ALTER 자체는 0.02초짜리인데, A 가 끝날 때까지 `orders` 를 건드리는 모든 쿼리가 막힌다. 커넥션 풀이 금방 바닥나고 헬스체크가 실패한다. 락 모드 간 충돌은 [DB 락의 종류](../database-lock-types/)에서 정리했다.

핵심은 **락을 오래 잡는 것보다 락을 오래 기다리는 것이 더 위험하다**는 점이다. 기다리는 동안에도 뒤에 오는 요청을 막기 때문이다.

## 방법 1. lock_timeout 으로 기다림에 상한 걸기

마이그레이션이 락을 못 잡으면 오래 기다리지 말고 **빨리 실패하게** 한다.

```sql
-- V12__add_order_memo.sql
SET LOCAL lock_timeout = '3s';
ALTER TABLE orders ADD COLUMN memo text DEFAULT '' NOT NULL;
```

- **다중 서버: 가능** (DB 세션 설정이라 앱 인스턴스 수와 무관)
- Flyway 는 PostgreSQL 마이그레이션 하나를 트랜잭션으로 감싸므로 `SET LOCAL` 은 그 마이그레이션에만 적용된다.
- 3초 안에 락을 못 잡으면 `ERROR: canceling statement due to lock timeout` 으로 실패하고, 마이그레이션 트랜잭션이 롤백된다. 뒤에 줄 선 쿼리들도 그 즉시 풀린다. 재현에서도 B 가 실패한 직후 C 가 결과를 받았다.
- `SET LOCAL` 은 트랜잭션이 끝나면 사라진다. 마이그레이션 뒤 커넥션에 `lock_timeout` 이 남지 않는다.
- 장점: 최악의 경우 "배포 실패"로 끝나고 "서비스 장애"로 번지지 않는다.
- 단점: 실패한 배포를 누군가 다시 돌려야 한다.

모든 마이그레이션에 일일이 쓰기 싫다면 Flyway 커넥션 초기화 SQL(`init-sqls`)로 한 번에 걸 수 있다. 여기에는 함정이 있다.

**Flyway 가 앱의 DataSource 를 그대로 쓰면, 이 설정이 앱 커넥션 풀에 남는다.** Spring Boot 는 따로 지정하지 않으면 앱의 기본 DataSource 로 마이그레이션한다. Hikari 풀(커넥션 2개)을 Flyway 에 그대로 넘겨 `initSql` 로 `SET lock_timeout = '3s'` 를 걸어 보니, migrate 가 끝난 뒤 풀의 두 커넥션 모두 `lock_timeout` 이 `3s` 였다. 그 커넥션을 받은 앱 쿼리도 락을 3초 넘게 기다리면 실패한다.

그래서 `init-sqls` 를 쓰려면 Flyway 가 자기 DataSource 를 만들게 한다. Spring Boot 는 `spring.flyway.url` 이나 `spring.flyway.user` 중 하나만 지정해도 Flyway 전용 DataSource 를 만들고, 비어 있는 값은 `spring.datasource.*` 에서 가져온다(Spring Boot 문서).

```yaml
spring:
  flyway:
    url: ${spring.datasource.url} # 지정하면 Flyway 전용 DataSource 를 쓴다
    init-sqls: SET lock_timeout = '3s'
```

이 설정이 번거롭다면 마이그레이션 파일마다 `SET LOCAL` 을 쓰는 쪽이 더 단순하고 안전하다.

## 방법 2. 실패하면 재시도

`lock_timeout` 으로 실패했다면 대부분 "타이밍이 나빴을 뿐"이다. 긴 트랜잭션이 끝난 뒤 다시 하면 통과한다.

- **다중 서버: 가능** (Flyway 는 advisory lock 으로 동시 migrate 를 직렬화한다. [PostgreSQL Advisory Lock](../postgres-advisory-lock/) 참고)
- 배포 파이프라인에서 마이그레이션 단계를 몇 초 간격으로 2~3회 재시도한다.
- PostgreSQL 에서 Flyway 마이그레이션은 실패 시 트랜잭션째 롤백되어 해당 버전이 다시 pending 이 되므로, 같은 마이그레이션을 다시 돌려도 안전하다. 재현에서도 실패한 V2 는 `flyway_schema_history` 에 남지 않았고, 긴 트랜잭션이 끝난 뒤 다시 migrate 하자 그대로 통과했다.
- 장점: 사람이 개입하지 않아도 대부분 통과한다.
- 단점: 긴 트랜잭션이 계속 살아 있으면 재시도도 계속 실패한다. 그때는 원인을 찾아야 한다.

## 방법 3. 막고 있는 세션 찾기

재시도가 계속 실패하면 누가 락을 잡고 있는지 본다.

```sql
SELECT pid,
       pg_blocking_pids(pid) AS blocked_by,
       state,
       now() - xact_start AS xact_age,
       left(query, 80) AS query
FROM pg_stat_activity
WHERE datname = current_database()
  AND pid <> pg_backend_pid()
  AND (wait_event_type = 'Lock' OR now() - xact_start > interval '1 minute')
ORDER BY xact_start;
```

락을 기다리는 세션과 1분 넘게 열린 트랜잭션을 함께 본다. `blocked_by` 를 따라가면 맨 앞에서 막고 있는 세션이 나온다.

- `idle in transaction` 이 오래된 세션이 흔한 범인이다. 트랜잭션을 열고 커밋하지 않은 채 커넥션을 쥐고 있는 경우다.
- 예방으로 `idle_in_transaction_session_timeout` 을 DB 나 롤 단위로 걸어 둘 수 있다.
- 장점: 근본 원인을 없앤다.
- 단점: 운영 세션을 강제로 끊는 결정(`pg_terminate_backend`)은 신중해야 한다.

## 실무에서는

- **`lock_timeout` 과 `statement_timeout` 은 다르다.** 앞의 것은 락을 기다리는 시간, 뒤의 것은 문장 전체 실행 시간이다. 메타데이터만 바꾸는 DDL 에는 `lock_timeout` 이 핵심이다.
- 테이블을 다시 쓰는 DDL(컬럼 타입 변경 등)은 락을 **잡은 채로** 오래 걸린다. 이건 `lock_timeout` 으로 해결되지 않는다. expand-contract 로 나누거나 새 컬럼 + 백필로 바꿔야 한다.
- 인덱스 추가는 `CREATE INDEX CONCURRENTLY` 를 쓰되 트랜잭션 밖에서 돌아야 한다는 제약이 따로 있다.
- 배포 직전 `pg_stat_activity` 에서 오래 열린 트랜잭션이 없는지 보는 것만으로도 사고 대부분을 피한다.

## 정리

| 방법 | 막는 것 | 한계 |
|---|---|---|
| `lock_timeout` | 락 대기가 서비스 전체 장애로 번지는 것 | 배포가 실패할 수 있음 |
| 재시도 | 타이밍 탓 실패의 수동 재배포 | 긴 트랜잭션이 계속되면 무의미 |
| 막는 세션 찾기 | 반복 실패의 원인 | 운영 세션 종료는 판단 필요 |

## 참고

- [PostgreSQL 문서 — Explicit Locking](https://www.postgresql.org/docs/current/explicit-locking.html)
- [PostgreSQL 문서 — ALTER TABLE](https://www.postgresql.org/docs/current/sql-altertable.html)
- [PostgreSQL 문서 — Client Connection Defaults (lock_timeout)](https://www.postgresql.org/docs/current/runtime-config-client.html)
- [Spring Boot 문서 — Database Initialization (Flyway DataSource)](https://docs.spring.io/spring-boot/how-to/data-initialization.html)
