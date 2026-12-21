---
title: "PostgreSQL statement_timeout"
description: "느린 쿼리가 커넥션을 붙잡지 않도록 PostgreSQL statement_timeout 을 어디에, 어떤 값으로 거는지 정리합니다."
pubDate: "2026-12-22T08:55:31+09:00"
category: "Database"
tags: ["postgresql", "statement-timeout", "hikaricp", "spring", "pgbouncer"]
---

느린 쿼리 하나가 커넥션을 오래 붙잡으면 풀 전체가 막힌다. [HikariCP 풀 고갈](../hikaricp-pool-exhaustion/)을 겪고 나면 "쿼리에 상한을 걸자"는 말이 나온다. 이 글은 PostgreSQL 의 `statement_timeout` 을 **어디에, 어떤 값으로** 거는지 정리한다. 예시는 Spring Boot, HikariCP, pgjdbc 기준이다.

## 문제 상황

관리자 화면의 검색 쿼리가 인덱스를 못 타서 수십 초씩 돈다. 사용자는 기다리다 새로고침을 누른다. 같은 쿼리가 또 들어간다. 커넥션이 하나씩 묶이다 결국 다른 API 까지 커넥션을 못 얻는다.

PostgreSQL 은 기본으로 쿼리 시간에 상한이 없다. `statement_timeout` 의 기본값은 `0`, 즉 **꺼져 있다**.

## 세 가지 타임아웃 구분

같은 시리즈에서 본 타임아웃과 무엇을 막는지가 다르다.

| 설정 | 막는 것 | 관련 글 |
| --- | --- | --- |
| `statement_timeout` | 한 문장(쿼리)이 너무 오래 실행됨 | 이 글 |
| `lock_timeout` | 락을 너무 오래 기다림 | [마이그레이션 lock_timeout](../postgres-migration-lock-timeout/) |
| `idle_in_transaction_session_timeout` | 트랜잭션을 연 채 아무것도 안 함 | [idle in transaction](../postgres-idle-in-transaction-timeout/) |

시간이 넘으면 서버가 문장을 취소하고 `canceling statement due to statement timeout`(SQLSTATE `57014`) 오류를 돌려준다. 트랜잭션 안이었다면 그 트랜잭션은 실패 상태가 되어 롤백해야 한다.

## 방법 1. 역할(role) 기본값

```sql
ALTER ROLE app_api SET statement_timeout = '5s';
ALTER ROLE app_batch SET statement_timeout = '10min';
```

- **적용 범위**: 그 역할로 새로 연결한 세션 전부
- 장점: 애플리케이션 코드와 무관하게 DB 에서 바닥을 깐다. API 계정과 배치 계정을 나누면 값도 나눌 수 있다.
- 단점: 이미 열린 커넥션에는 반영되지 않는다. 풀을 재시작해야 한다.

## 방법 2. 커넥션 단위(JDBC URL)

```yaml
spring:
  datasource:
    url: jdbc:postgresql://db:5432/app?options=-c%20statement_timeout=5000
```

- **적용 범위**: 이 애플리케이션이 연 커넥션
- 장점: 배포 설정만으로 서비스별 값을 다르게 줄 수 있다.
- 단점: DB 를 직접 쓰는 다른 도구에는 적용되지 않는다. PgBouncer 를 거치면 startup 파라미터 처리 방식을 따로 확인해야 한다.

## 방법 3. 트랜잭션 단위(SET LOCAL)

```kotlin
@Transactional(readOnly = true)
fun searchForAdmin(cond: SearchCondition): List<OrderSummary> {
    jdbcTemplate.execute("SET LOCAL statement_timeout = '30s'")
    return orderQueryRepository.search(cond)
}
```

- **적용 범위**: 이 트랜잭션 안의 문장만. 커밋·롤백 후 원래 값으로 돌아간다.
- 장점: 기본은 짧게 두고, 무거운 것이 정상인 경로만 늘린다.
- 단점: 코드에 흩어지기 쉽다.

세 위치는 아래 순서로 덮어쓴다. 역할 기본값보다 커넥션 옵션이 우선하고, `SET LOCAL` 은 트랜잭션이 끝나면 사라진다.

![역할 기본값 10s를 커넥션 옵션 5s가 덮어쓰고, SET LOCAL 30s는 트랜잭션 안에서만 적용된 뒤 커밋하면 5s로 돌아간다](./img-1.svg)

**세션 단위 `SET` 은 피한다.** 풀에 반환된 커넥션에 값이 남아 다음 요청까지 영향을 준다. [PgBouncer 트랜잭션 풀링](../pgbouncer-transaction-pooling/) 환경이면 다른 클라이언트에까지 샌다. 바꿀 거면 `SET LOCAL` 로 트랜잭션 안에 가둔다.

## 애플리케이션 쪽 타임아웃과의 관계

JDBC 의 `Statement.setQueryTimeout`, JPA 의 `jakarta.persistence.query.timeout` 힌트, Spring `@Transactional(timeout = ...)` 도 쿼리 시간을 제한한다. 이들은 드라이버가 시간을 재다가 취소 요청을 보내는 방식이라, **애플리케이션 밖에서 들어온 쿼리는 막지 못한다**. 그래서 DB 쪽 `statement_timeout` 을 바닥으로 두고, 애플리케이션 타임아웃은 그보다 짧게 경로별로 쓴다.

PostgreSQL 17 부터는 트랜잭션 전체 시간을 제한하는 `transaction_timeout` 도 있다. 문장 하나는 짧은데 트랜잭션이 길게 늘어지는 경우를 따로 막는다.

## 값 정하기

- API 계정: 요청 타임아웃(로드밸런서·게이트웨이)보다 **짧게**. 클라이언트는 이미 떠났는데 DB 만 계속 일하는 상황을 막는다.
- 배치·마이그레이션 계정: 길게, 또는 작업 단위로 `SET LOCAL`. 마이그레이션은 [lock_timeout](../postgres-migration-lock-timeout/)과 함께 건다.
- 처음 걸 때는 로그(`log_min_duration_statement`)로 현재 느린 쿼리 분포를 먼저 본다. 근거 없이 짧게 걸면 정상 쿼리가 끊긴다.

## 정리

| 위치 | 범위 | 언제 |
| --- | --- | --- |
| `ALTER ROLE ... SET` | 역할의 새 세션 | 계정별 바닥값 |
| JDBC URL `options` | 앱의 커넥션 | 서비스별 기본값 |
| `SET LOCAL` | 트랜잭션 하나 | 무거운 것이 정상인 경로 |
| 세션 `SET` | 커넥션이 살아 있는 동안 | 풀 환경에서는 피함 |

실무에서는 **역할 기본값으로 바닥을 깔고, 예외 경로만 `SET LOCAL` 로 늘리는** 조합이 관리하기 쉽다. 면접에서는 `statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout` 이 각각 무엇을 막는지 구분하는 것이 핵심이다.

## 참고

- [PostgreSQL 문서 — Client Connection Defaults](https://www.postgresql.org/docs/current/runtime-config-client.html)
- [PostgreSQL 문서 — ALTER ROLE](https://www.postgresql.org/docs/current/sql-alterrole.html)
- [PostgreSQL JDBC Driver — Initializing the Driver](https://jdbc.postgresql.org/documentation/use/)
