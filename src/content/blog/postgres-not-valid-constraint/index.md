---
title: "PostgreSQL NOT VALID 제약 조건"
description: "큰 테이블에 외래 키를 추가할 때 생기는 전체 검사와 락 문제를, NOT VALID 와 VALIDATE CONSTRAINT 두 단계 Flyway 마이그레이션으로 나누는 방법을 정리합니다."
pubDate: "2026-12-21T09:10:00+09:00"
category: "Database"
tags: ["postgresql", "flyway", "migration", "foreign-key", "ddl", "not-valid"]
---
[PostgreSQL 마이그레이션의 lock_timeout](../postgres-migration-lock-timeout/)에서는 **락을 오래 기다리는 것**이 위험하다고 정리했다. 이번에는 반대쪽, **락을 오래 잡는 DDL** 이다. 대표가 큰 테이블에 외래 키를 붙이는 마이그레이션이다. 이 글은 `NOT VALID` 와 `VALIDATE CONSTRAINT` 로 그 작업을 두 단계로 나누는 방법을 정리한다.

예시는 PostgreSQL 16 과 Flyway(Spring Boot) 기준이다. 본문의 락 동작은 로컬 PostgreSQL 16 에 `order_items` 800만 행을 넣고 `pg_locks` 로 확인했다.

## 문제 상황

주문 상세 테이블에 주문 FK 를 뒤늦게 붙인다.

```sql
-- V30__add_order_item_fk.sql
ALTER TABLE order_items
    ADD CONSTRAINT fk_order_items_order
    FOREIGN KEY (order_id) REFERENCES orders (id);
```

PostgreSQL 은 제약을 추가하면서 **기존 행 전체가 제약을 지키는지 검사**한다. `order_items` 가 크면 이 검사가 오래 걸린다. 그동안 `order_items` 와 `orders` 양쪽에 `SHARE ROW EXCLUSIVE` 락이 잡혀 있다. 이 락은 쓰기와 충돌한다. 조회는 통과해도 **INSERT·UPDATE·DELETE 는 검사가 끝날 때까지 기다린다.**

로컬에서 재현해 보면 이렇다. 제약 추가에 약 1.9초가 걸렸고, 시작 0.5초 뒤에 보낸 `order_items` INSERT 와 `orders` UPDATE 는 제약 추가가 끝난 순간에야 끝났다. 같은 시점의 SELECT 는 바로 끝났다. 운영 테이블이 수십 배 크면 이 대기도 그만큼 길어진다.

여기에 `lock_timeout` 을 걸면 기다리다 막는 문제는 줄지만, 락을 잡은 뒤 오래 붙잡는 문제는 그대로다.

![일반 추가는 검사 내내 쓰기가 기다리고, NOT VALID 뒤 VALIDATE 로 나누면 검사 중에도 쓰기가 통과한다](./img-1.svg)

## 1. NOT VALID: 새 행만 검사하고 바로 끝낸다

```sql
-- V30__add_order_item_fk_not_valid.sql
SET lock_timeout = '3s';

ALTER TABLE order_items
    ADD CONSTRAINT fk_order_items_order
    FOREIGN KEY (order_id) REFERENCES orders (id)
    NOT VALID;
```

`NOT VALID` 를 붙이면 **기존 행 검사를 건너뛴다.** 락 모드는 일반 추가와 같은 `SHARE ROW EXCLUSIVE` 지만, 테이블을 훑지 않으니 금방 끝난다. 같은 800만 행 테이블에서 0.1초 걸렸다.

중요한 점은 제약이 **이 시점부터 바로 동작한다**는 것이다. 이후 들어오는 INSERT·UPDATE 는 FK 를 검사받는다. 없는 주문 id 로 INSERT 하면 바로 `violates foreign key constraint` 오류가 난다. 검사가 미뤄진 것은 기존 행뿐이다.

- 장점: 쓰기를 막는 시간이 짧다.
- 단점: 기존 행에 고아 데이터가 있어도 모른다. 제약은 `convalidated = false` 상태로 남는다.

## 2. VALIDATE CONSTRAINT: 기존 행은 따로 천천히 검사한다

```sql
-- V31__validate_order_item_fk.sql
ALTER TABLE order_items
    VALIDATE CONSTRAINT fk_order_items_order;
```

`VALIDATE CONSTRAINT` 는 기존 행을 전부 검사하지만 **약한 락**을 잡는다. 제약을 건 테이블에는 `SHARE UPDATE EXCLUSIVE`, 참조하는 테이블에는 `ROW SHARE` 다(PostgreSQL 공식 문서 ALTER TABLE). 새로 들어오는 행은 이미 FK 를 검사받고 있으니, 기존 행만 보면 되기 때문이다.

그래서 검사하는 동안에도 일반 INSERT·UPDATE·DELETE 는 통과한다. 로컬에서도 VALIDATE 가 도는 중에 보낸 INSERT·UPDATE 가 기다리지 않고 끝났다. 오래 걸려도 서비스는 멈추지 않는다.

검사에서 위반 행이 나오면 실패한다. 그러니 먼저 고아 행을 찾아 정리한다.

```sql
SELECT oi.id, oi.order_id
FROM order_items oi
LEFT JOIN orders o ON o.id = oi.order_id
WHERE oi.order_id IS NOT NULL
  AND o.id IS NULL;
```

## 3. Flyway 에서 왜 파일을 나누나

Flyway 는 **마이그레이션 파일 하나를 트랜잭션 하나**로 감싸 실행한다(Flyway 공식 문서). 두 문장을 한 파일에 넣으면 `NOT VALID` 가 잡은 `SHARE ROW EXCLUSIVE` 락이 `VALIDATE` 가 끝날 때까지 커밋되지 않고 유지된다. 로컬에서 두 문장을 한 트랜잭션으로 돌려 보니, 쓰기가 일반 추가 때처럼 끝까지 기다렸다. 나눈 의미가 사라진다.

그래서 **버전 파일 두 개**로 나눈다.

| 단계 | 파일 | 하는 일 | 쓰기 영향 |
|---|---|---|---|
| 1 | `V30__..._not_valid.sql` | 제약 추가, 새 행부터 검사 | 짧게 막힘 |
| 2 | `V31__validate_....sql` | 기존 행 검사 | 거의 없음 |

두 파일을 같은 배포에 넣어도 되고, 고아 행 정리가 필요하면 배포를 나눠 그 사이에 정리 작업을 넣는다.

하나 주의할 설정이 있다. Flyway 의 `group` 을 `true` 로 켜면 대기 중인 마이그레이션 전체를 한 트랜잭션으로 묶는다. 이때는 파일을 나눠도 한 트랜잭션이 된다. 기본값은 `false` 다.

## 4. 남은 상태 확인하기

검증 안 된 제약이 남아 있는지 카탈로그로 확인한다.

```sql
SELECT conrelid::regclass AS table_name, conname
FROM pg_constraint
WHERE NOT convalidated;
```

`NOT VALID` 상태로 오래 두면 "FK 가 있으니 고아가 없다"는 가정이 틀린다. 1단계만 배포하고 잊는 것을 막으려면 위 쿼리를 배포 체크리스트에 넣는다.

## 실무에서는

- 큰 테이블에 FK 를 붙일 때는 **NOT VALID → 고아 정리 → VALIDATE** 순서를 기본으로 한다.
- 1단계에는 [lock_timeout](../postgres-migration-lock-timeout/)을 같이 건다. 짧은 락이라도 긴 트랜잭션 뒤에서 기다리면 똑같이 서비스를 막는다.
- 운영 DB 에 Flyway 를 들인 맥락은 [운영 DB에 Flyway 처음 도입하기](../flyway-production-introduction/)에 정리했다.
- CHECK 제약도 같은 문법을 지원하지만, 이 블로그에서는 값 제약을 애플리케이션에서 관리하는 쪽을 택했다([enum CHECK 제약을 버린 기록](../ban-check-constraints-flyway-ci-guard/)).

## 정리

- 제약 추가의 비용은 **기존 행 전체 검사**와 그동안 잡는 락에서 나온다.
- `NOT VALID` 는 검사를 미루고 새 행부터 제약을 적용한다.
- `VALIDATE CONSTRAINT` 는 약한 락으로 기존 행을 검사한다.
- Flyway 에서는 두 단계를 **다른 버전 파일**로 나눠야 효과가 있다.

## 참고

- [PostgreSQL 16 문서: ALTER TABLE](https://www.postgresql.org/docs/16/sql-altertable.html)
- [Flyway 문서: Migration transaction handling](https://documentation.red-gate.com/flyway/flyway-concepts/migrations/migration-transaction-handling)
- [Flyway 문서: Group setting](https://documentation.red-gate.com/flyway/reference/configuration/flyway-namespace/flyway-group-setting)
