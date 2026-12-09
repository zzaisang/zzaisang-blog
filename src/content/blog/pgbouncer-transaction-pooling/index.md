---
title: "PgBouncer 트랜잭션 풀링"
description: "PgBouncer 트랜잭션 풀링 모드에서 세션 기능이 깨지는 이유와 SET·advisory lock·prepared statement 를 안전하게 쓰는 방법을 정리합니다."
pubDate: "2026-12-09T11:59:49+09:00"
category: "Database"
tags: ["postgresql", "pgbouncer", "connection-pool", "hikaricp", "advisory-lock", "spring"]
---

[HikariCP 커넥션 풀 고갈 진단](../hikaricp-pool-exhaustion/)에서는 앱 안의 풀을 봤다. 인스턴스가 늘면 앱 풀의 합이 DB 의 `max_connections` 를 넘는다. 그래서 앞에 PgBouncer 같은 **외부 풀러**를 두고, 보통 **트랜잭션 풀링** 모드를 고른다. 이 글은 이 모드에서 무엇이 깨지는지, 어떻게 피하는지 정리한다.

예시는 PostgreSQL 16, PgBouncer 1.26, pgjdbc 42.7 기준이다. 아래 오류와 결과는 Docker 로 띄운 이 조합에서 직접 재현한 것이다.

## 문제 상황

PgBouncer 는 앱 커넥션(클라이언트)과 DB 커넥션(서버)을 분리한다. 트랜잭션 풀링에서는 **트랜잭션 하나 동안만** 서버 커넥션을 빌려준다. 트랜잭션이 끝나면 바로 다른 클라이언트에게 넘긴다.

그래서 "같은 커넥션이면 이어진다"고 가정한 기능이 깨진다.

![트랜잭션 풀링에서 C1 이 서버 커넥션 S1 에 건 SET 이 반납 후에도 남아, 다음에 S1 을 빌린 C2 에게 적용된다](./img-1.svg)

```kotlin
jdbcTemplate.execute("SET statement_timeout = '2s'") // 트랜잭션 밖: 이 서버 커넥션에 남는다
jdbcTemplate.queryForList("SELECT ...")              // 다른 서버 커넥션에서 실행될 수 있다
```

설정은 내가 원하는 쿼리에는 안 걸리고, **그 서버 커넥션을 다음에 빌린 다른 요청**에 걸린다.

## 1. 무엇이 깨지나: 세션 설정

`SET` 은 세션 수준이다. 트랜잭션이 끝나도 서버 커넥션에 남는다. `psql` 두 개로 확인하면 이렇다(서버 커넥션 1개).

```text
-- 클라이언트 A
SET statement_timeout = '2s';            -- 서버 pid 66

-- 클라이언트 B (A 와 무관한 새 연결)
SHOW statement_timeout;                  -- 2s, 서버 pid 66
```

B 는 아무것도 설정하지 않았는데 A 의 값을 물려받았다.

- 대신 **`SET LOCAL`** 을 트랜잭션 안에서 쓴다. 트랜잭션이 끝나면 사라진다.
- 모든 요청에 같은 값이 필요하면 `ALTER ROLE ... SET` 으로 DB 쪽 기본값을 둔다. [idle in transaction 세션](../postgres-idle-in-transaction-timeout/)에서 쓴 방식과 같다.

## 2. 무엇이 깨지나: advisory lock

[PostgreSQL Advisory Lock](../postgres-advisory-lock/)의 `pg_advisory_lock` 은 **세션 수준**이다. 트랜잭션 풀링에서는 락을 잡은 서버 커넥션과 `pg_advisory_unlock` 을 보내는 서버 커넥션이 다를 수 있다.

서버 커넥션 2개로 재현했다. A 가 락을 잡고, 그 서버 커넥션을 B 가 트랜잭션으로 쥔 상태에서 A 가 해제를 보냈다.

```text
A: SELECT pg_advisory_lock(42)      -- 서버 pid 68
B: BEGIN; ...                       -- 서버 pid 68 을 쥔다
A: SELECT pg_advisory_unlock(42)    -- 서버 pid 69 → false
WARNING:  you don't own a lock of type ExclusiveLock
```

락은 pid 68 에 그대로 남는다. 그 서버 커넥션을 다음에 빌리는 요청은 **자기도 모르는 락을 쥔 채** 실행된다.

- 대신 **`pg_advisory_xact_lock`**(트랜잭션 수준)을 쓴다. 커밋·롤백 때 자동으로 풀린다.
- 세션 락이 꼭 필요하면 그 작업만 PgBouncer 를 거치지 않고 DB 에 직접 붙는다.

## 3. 무엇이 깨지나: prepared statement

pgjdbc 는 같은 쿼리를 다섯 번째 실행할 때부터 서버 쪽 prepared statement 로 바꾼다(`prepareThreshold` 기본 5). 이 statement 는 서버 커넥션에 묶이고, 이름은 커넥션마다 `S_1`, `S_2` 순으로 붙는다.

PgBouncer 의 추적을 끄고(`max_prepared_statements = 0`) 클라이언트 3개가 같은 쿼리를 번갈아 실행하면 바로 깨진다.

```text
ERROR: prepared statement "S_1" already exists
```

다른 클라이언트가 이미 같은 서버 커넥션에 `S_1` 을 만들어 둔 것이다. 반대로 내가 만든 statement 가 없는 서버 커넥션을 빌리면 "존재하지 않는다"는 오류가 난다.

- **PgBouncer 1.21 이상**: `max_prepared_statements` 를 0 보다 크게 두면 PgBouncer 가 프로토콜 수준 prepared statement 를 추적해 준다. **1.24 부터는 기본값이 200** 이라 따로 켜지 않아도 된다. 같은 테스트를 기본값으로 돌리면 오류가 없다.
- 1.21 보다 낮은 버전이거나 추적을 끈 환경: JDBC URL 에 `prepareThreshold=0` 을 줘서 서버 prepared statement 를 끈다.

## 4. 무엇이 깨지나: 나머지 세션 기능

`LISTEN`, `WITH HOLD` 커서, 트랜잭션을 넘어 쓰는 임시 테이블도 같은 이유로 믿을 수 없다. 이런 기능을 쓰는 컴포넌트는 세션 풀링 포트나 직접 연결로 분리한다.

## 실무에서는

- **앱 풀은 작게, PgBouncer 풀은 DB 기준으로** 잡는다. 앱 인스턴스 수가 늘어도 DB 커넥션 수는 PgBouncer `default_pool_size` 가 정한다.
- **긴 트랜잭션은 여전히 문제다.** 트랜잭션 풀링은 쉬는 *커넥션*을 줄일 뿐, 트랜잭션 안에서 쉬는 세션은 서버 커넥션을 계속 쥔다. [트랜잭션 안의 외부 API 호출](../transactional-external-api-call/)을 먼저 없앤다.
- **마이그레이션은 직접 연결**로 돌린다. Flyway 는 PostgreSQL 에서 기본으로 트랜잭션 수준 락(`pg_try_advisory_xact_lock`)을 쓰지만, `flyway.postgresql.transactional.lock=false` 로 바꾸면 세션 수준 `pg_try_advisory_lock` 과 `pg_advisory_unlock` 으로 돌아간다. `CREATE INDEX CONCURRENTLY` 처럼 트랜잭션 밖에서 도는 DDL 도 있다. 마이그레이션의 [lock_timeout](../postgres-migration-lock-timeout/)은 `SET LOCAL` 로 걸어 둔다.

| 기능 | 트랜잭션 풀링 | 대안 |
|---|---|---|
| `SET` | 다음 요청에 누수 | `SET LOCAL`, `ALTER ROLE ... SET` |
| `pg_advisory_lock` | 해제 실패 위험 | `pg_advisory_xact_lock` |
| prepared statement | 오류 | PgBouncer 1.21+ `max_prepared_statements`(1.24+ 기본 200), 또는 `prepareThreshold=0` |
| `LISTEN`, `WITH HOLD` 커서 | 불가 | 직접 연결·세션 풀 |
| 일반 CRUD 트랜잭션 | 문제 없음 | — |

정리하면 **트랜잭션 풀링에서는 "세션"이 없다고 생각하고 코드를 쓴다.** 상태는 트랜잭션 안에 두고, 트랜잭션은 짧게 끝낸다.

## 참고

- [PgBouncer 문서: Configuration](https://www.pgbouncer.org/config.html)
- [PgBouncer 문서: Changelog](https://www.pgbouncer.org/changelog.html)
- [pgjdbc 문서: Using the Driver](https://jdbc.postgresql.org/documentation/use/)
- [Flyway 소스: PostgreSQLAdvisoryLockTemplate](https://github.com/flyway/flyway/blob/main/flyway-database/flyway-database-postgresql/src/main/java/org/flywaydb/database/postgresql/PostgreSQLAdvisoryLockTemplate.java)
