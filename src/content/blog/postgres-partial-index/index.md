---
title: "PostgreSQL 부분 인덱스"
description: "조건을 만족하는 행만 담는 PostgreSQL 부분 인덱스로 아웃박스 미처리 행 조회·소프트 삭제 유니크를 다루는 방법과 함정을 정리합니다."
pubDate: "2026-12-20T23:15:07+09:00"
category: "Database"
tags: ["postgresql", "partial-index", "index", "outbox", "soft-delete", "flyway"]
---
아웃박스 테이블은 계속 커지는데, 실제로 읽는 건 아직 안 보낸 소수 행뿐이다. 그런데 `status` 인덱스는 이미 보낸 수백만 행까지 다 담고 있다. 이 글은 조건을 만족하는 행만 인덱스에 넣는 **부분 인덱스**(partial index)를 정리한다.

예시는 PostgreSQL 15 와 Flyway 마이그레이션 기준이다.

## 문제 상황

[트랜잭셔널 아웃박스 패턴](../transactional-outbox-pattern/)의 릴레이는 이런 쿼리를 계속 돌린다.

```sql
select id, payload
from outbox_event
where status = 'PENDING'
order by id
limit 100;
```

인덱스를 `(status, id)` 로 걸면 쿼리는 빠르다. 하지만 행의 대부분은 `SENT` 다. 인덱스도 그만큼 크고, 모든 `INSERT`·`UPDATE` 가 그 큰 인덱스를 갱신한다. 정작 읽는 구간은 `PENDING` 몇 백 행이다. 오래된 행을 지우는 쪽은 [아웃박스 테이블 정리 방법](../outbox-table-cleanup/)에서 다뤘다. 이 글은 지우기 전까지 남아 있는 행을 인덱스에서 빼는 쪽이다.

## 방법 1. 조회용 부분 인덱스

```sql
create index idx_outbox_event_pending
    on outbox_event (id)
    where status = 'PENDING';
```

- 다중 서버: 상관없음 (DB 레벨)
- 장점: 인덱스에는 `PENDING` 행만 들어간다. 처리된 행은 VACUUM 이 정리하면서 인덱스에서 빠지므로 크기가 미처리 건수만큼만 유지된다.
- 단점: 쿼리의 `WHERE` 가 인덱스 조건을 **함의한다고 플래너가 증명할 수 있어야** 쓰인다.

![100만 행 중 PENDING 행만 부분 인덱스에 들어가고, 발송된 행은 VACUUM 뒤 인덱스에서 빠져 인덱스가 미처리 건수만큼만 유지된다](./img-1.svg)

로컬 PostgreSQL 15 에 100만 행을 넣고 0.1%(1,000행)만 `PENDING` 으로 두고 재 봤다. `(status, id)` 인덱스는 30MB, 부분 인덱스는 40kB 였다.

마지막 단점이 가장 자주 밟는 함정이다. PostgreSQL 문서는 플래너가 조건 함의를 단순한 형태만 증명한다고 설명한다. 그래서

- `where status = 'PENDING'` 은 쓰인다.
- `where status = ?` 처럼 바인딩 파라미터로 넘기면, 플래너가 계획 시점에 값을 모르는 일반 계획(generic plan)에서는 인덱스를 못 쓸 수 있다.

같은 쿼리를 `PREPARE` 로 만들고 일반 계획을 강제해 보면 차이가 보인다.

```sql
prepare q(text) as
  select id, payload from outbox_event
  where status = $1 order by id limit 100;

set plan_cache_mode = force_generic_plan;
explain execute q('PENDING');
```

```text
Limit
  ->  Index Scan using outbox_event_pkey on outbox_event
        Filter: (status = $1)
```

리터럴로 쓴 쿼리는 `Index Scan using idx_outbox_event_pending` 이 나왔지만, 일반 계획은 PK 를 훑으며 `status` 를 하나씩 거른다. 기본값(`plan_cache_mode = auto`)에서는 처음 몇 번은 값을 넣은 맞춤 계획을 쓰므로 부분 인덱스가 쓰이다가, 나중에 일반 계획으로 바뀌면 느려질 수 있다.

JPA 에서 이 쿼리를 쓴다면 상태 값을 JPQL 리터럴로 박거나 네이티브 쿼리로 고정하는 편이 안전하다. 실제로 쓰이는지는 `EXPLAIN` 으로 확인한다.

## 방법 2. 소프트 삭제와 부분 유니크 인덱스

`deleted_at` 으로 소프트 삭제하는 테이블에서 "살아 있는 행 중에서만 이메일 유일"을 지키고 싶을 때다. 일반 유니크 제약은 삭제된 행까지 검사해서 같은 이메일로 재가입을 막는다.

```sql
create unique index uq_member_email_active
    on member (email)
    where deleted_at is null;
```

- 다중 서버: 상관없음
- 장점: 삭제된 행은 검사에서 빠진다. 애플리케이션 중복 검사 없이 DB 가 막는다.
- 단점: 이건 제약(`constraint`)이 아니라 인덱스라서 `ON CONFLICT ON CONSTRAINT` 로 이름을 지정할 수 없다. `ON CONFLICT (email) WHERE deleted_at IS NULL` 처럼 조건까지 적어야 한다.

PostgreSQL 15 에서 직접 확인한 결과다.

```text
on conflict (email) where deleted_at is null do nothing  → INSERT 0 0
on conflict (email) do nothing
  → ERROR: there is no unique or exclusion constraint matching the ON CONFLICT specification
on conflict on constraint uq_member_email_active do nothing
  → ERROR: constraint "uq_member_email_active" for table "member" does not exist
```

NULL 이 섞인 복합 유니크를 다룬 [복합 유니크 제약 nullable 컬럼 검증](../postgresql-unique-constraint-nullable-columns/)도 같은 도구로 풀 수 있는 지점이 있다.

## 방법 3. Flyway 로 운영 DB 에 추가하기

JPA 의 `@Index` 에는 `WHERE` 조건을 적는 전용 속성이 없다. 부분 인덱스는 마이그레이션 SQL 로 관리한다([운영 DB에 Flyway 처음 도입하기](../flyway-production-introduction/)).

운영 테이블이 크면 `create index` 가 쓰기를 막는다. `concurrently` 로 만든다.

```sql
-- V42__add_outbox_pending_partial_index.sql
create index concurrently if not exists idx_outbox_event_pending
    on outbox_event (id)
    where status = 'PENDING';
```

`concurrently` 는 트랜잭션 안에서 돌 수 없다. Flyway 문서는 트랜잭션 안에서 돌 수 없는 문을 감지하면 그 마이그레이션을 트랜잭션 없이 실행한다고 설명한다. 그러면 같은 파일의 다른 문도 트랜잭션 없이 돈다. 중간에 실패해도 앞의 문이 롤백되지 않으니 이 문은 단독 파일로 둔다.

락도 하나 걸린다. Flyway 는 PostgreSQL 에서 기본으로 트랜잭션 락을 잡는데, 문서는 이것이 `CREATE INDEX CONCURRENTLY` 와 문제를 일으킬 수 있다고 적고 `flyway.postgresql.transactional.lock=false` 를 안내한다. `concurrently` 는 진행 중인 다른 트랜잭션이 끝나기를 기다리기 때문이다.

생성이 중간에 실패하면 `INVALID` 인덱스가 남으니 지우고 다시 만든다.

- 장점: 서비스 중에도 추가할 수 있다.
- 단점: 일반 생성보다 오래 걸리고, 실패 시 정리가 필요하다.

## 실무에서는

- **읽는 행이 전체의 작은 일부이고 조건이 고정**일 때 효과가 크다. 큐·아웃박스·소프트 삭제가 대표적이다.
- 조건 값이 요청마다 바뀌면 부분 인덱스가 아니라 일반 복합 인덱스가 맞다.
- 기존 `(status, id)` 인덱스를 지우기 전에 그 인덱스를 쓰는 다른 쿼리가 없는지 `pg_stat_user_indexes` 의 `idx_scan` 으로 확인한다.

## 정리

| 상황 | 인덱스 | 주의 |
|---|---|---|
| 미처리 행만 조회 | `(id) where status = 'PENDING'` | 쿼리 조건을 리터럴로 맞춘다 |
| 살아 있는 행만 유일 | `unique (email) where deleted_at is null` | `ON CONFLICT` 에 조건까지 적는다 |
| 운영 테이블 추가 | `create index concurrently` | 단독 마이그레이션, Flyway 락 설정, 실패 시 INVALID 정리 |

## 참고

- PostgreSQL 문서, [Partial Indexes](https://www.postgresql.org/docs/current/indexes-partial.html)
- PostgreSQL 문서, [CREATE INDEX](https://www.postgresql.org/docs/current/sql-createindex.html) (Building Indexes Concurrently)
- Flyway 문서, [PostgreSQL Database](https://documentation.red-gate.com/fd/postgresql-database-277579325.html), [Migration transaction handling](https://documentation.red-gate.com/fd/migration-transaction-handling-273973399.html)
