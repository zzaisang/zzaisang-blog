---
title: "PostgreSQL 외래 키와 락"
description: "자식 행을 넣을 때 부모 행에 걸리는 FOR KEY SHARE 락과, 외래 키 때문에 생기는 대기·데드락·느린 삭제의 대응을 정리합니다."
pubDate: "2026-12-23T08:14:28+09:00"
category: "Database"
tags: ["postgresql", "foreign-key", "lock", "deadlock", "index", "transaction"]
---

주문 상품을 추가하는 `INSERT`가 멈춰 있다. 같은 행을 건드리는 쿼리는 없다. 막고 있는 것은 **부모인 주문 행을 잠근 다른 트랜잭션**이다.

외래 키는 데이터만 검사하지 않는다. 검사하는 동안 부모가 사라지지 않도록 **부모 행에 락을 건다**. 이 글은 그 락이 언제 문제가 되는지 정리한다. 예시의 대기와 데드락은 로컬 PostgreSQL 15에서 재현해 확인했다.

## 문제 상황

```sql
CREATE TABLE orders (
    id     bigint PRIMARY KEY,
    status text   NOT NULL,
    total  bigint NOT NULL DEFAULT 0
);

CREATE TABLE order_items (
    id       bigint PRIMARY KEY,
    order_id bigint NOT NULL REFERENCES orders (id),
    price    bigint NOT NULL
);
```

`order_items`에 행을 넣으면 PostgreSQL은 `orders`에 해당 `id`가 있는지 확인한다. 확인 직후 다른 트랜잭션이 그 주문을 지우면 부모 없는 자식이 남는다. 그래서 부모 행에 `FOR KEY SHARE` 락을 걸고 트랜잭션이 끝날 때까지 유지한다.

## 행 락 네 가지

PostgreSQL의 행 락은 네 단계다. `O`는 동시에 잡을 수 있다는 뜻이다.

| | KEY SHARE | SHARE | NO KEY UPDATE | UPDATE |
|---|---|---|---|---|
| **KEY SHARE** | O | O | O | 대기 |
| **SHARE** | O | O | 대기 | 대기 |
| **NO KEY UPDATE** | O | 대기 | 대기 | 대기 |
| **UPDATE** | 대기 | 대기 | 대기 | 대기 |

- `FOR KEY SHARE`: 외래 키 검사가 부모 행에 건다.
- `FOR NO KEY UPDATE`: 키가 아닌 컬럼을 바꾸는 일반 `UPDATE`가 건다.
- `FOR UPDATE`: `DELETE`와, 외래 키가 참조할 수 있는 유니크 컬럼 값을 바꾸는 `UPDATE`가 건다. `SELECT ... FOR UPDATE`도 같다.

중요한 칸은 `KEY SHARE`와 `NO KEY UPDATE`가 만나는 곳이다. 둘은 충돌하지 않는다. **주문 상태를 바꾸는 중에도 주문 상품을 넣을 수 있다.** 락의 기본 개념은 [DB 락의 종류](../database-lock-types/)에서 다뤘다.

## 문제 1. 부모를 FOR UPDATE로 잠그면 자식 INSERT가 멈춘다

```sql
-- 트랜잭션 A
BEGIN;
SELECT * FROM orders WHERE id = 1 FOR UPDATE;
-- 다른 작업 중 ...

-- 트랜잭션 B
INSERT INTO order_items (id, order_id, price) VALUES (10, 1, 5000);
-- A 가 끝날 때까지 대기
```

A는 주문의 상태만 바꿀 생각이었다. 하지만 `FOR UPDATE`는 "이 행을 지우거나 키를 바꿀 수도 있다"는 가장 강한 락이다. 그래서 자식의 외래 키 검사까지 막는다.

**대응: 키를 바꾸지 않으면 `FOR NO KEY UPDATE`를 쓴다.**

```sql
SELECT * FROM orders WHERE id = 1 FOR NO KEY UPDATE;
```

- 같은 주문을 수정하는 트랜잭션끼리는 여전히 하나씩 처리된다.
- 자식 `INSERT`는 막지 않는다.
- 반대로 **자식 추가까지 막아야 한다면 `FOR UPDATE`가 맞다.** "주문당 상품 10개까지" 같은 규칙을 검사할 때다. 이때는 자식을 넣는 쪽도 부모를 먼저 잠그게 하면 의도가 더 분명하다.

JPA의 `PESSIMISTIC_WRITE`는 Hibernate 6.6(Spring Boot 3.5)과 7.4(Spring Boot 4.2)에서 실행해 보니 PostgreSQL에 `for no key update`로 나갔다. 이 버전에서는 자식 `INSERT`를 막지 않는다. 반대로 자식 추가까지 막을 의도였다면 이것만으로는 부족하다. 다른 버전은 다를 수 있으니 **실제 SQL 로그를 확인한다**.

## 문제 2. 자식을 넣고 부모를 잠그면 데드락이 난다

```sql
-- 트랜잭션 A
INSERT INTO order_items (id, order_id, price) VALUES (11, 1, 5000);

-- 트랜잭션 B
INSERT INTO order_items (id, order_id, price) VALUES (12, 1, 7000);

-- 트랜잭션 A: B 의 FOR KEY SHARE 를 기다림
SELECT * FROM orders WHERE id = 1 FOR UPDATE;

-- 트랜잭션 B: A 의 FOR KEY SHARE 를 기다림
SELECT * FROM orders WHERE id = 1 FOR UPDATE;
```

`INSERT` 두 개는 부모에 `FOR KEY SHARE`를 함께 잡는다. 여기까지는 문제없다. 그다음 둘 다 `FOR UPDATE`로 올리려 하면 서로가 상대의 락을 기다린다. PostgreSQL은 이를 감지해 한쪽을 `deadlock detected` 에러로 끝낸다.

![두 트랜잭션이 자식을 넣으며 부모 행에 FOR KEY SHARE를 함께 잡은 뒤, 둘 다 FOR UPDATE를 요청해 서로를 기다리는 데드락이 된다](./img-1.svg)

코드만 보면 부모를 잠그는 곳이 한 번뿐이라 원인을 찾기 어렵다. **첫 번째 락은 외래 키가 걸었기 때문이다.**

**대응: 부모를 먼저 잠그고 자식을 넣는다.**

```sql
BEGIN;
SELECT * FROM orders WHERE id = 1 FOR NO KEY UPDATE;
INSERT INTO order_items (id, order_id, price) VALUES (11, 1, 5000);
UPDATE orders SET total = total + 5000 WHERE id = 1;
COMMIT;
```

처음부터 필요한 세기로 잠그면 중간에 락을 올릴 일이 없다. 순서를 고정하는 원칙은 [DB 데드락 원인과 대응](../database-deadlock/)과 같다.

## 문제 3. 자식 컬럼에 인덱스가 없으면 부모 삭제가 느리다

부모를 지울 때 PostgreSQL은 그 부모를 참조하는 자식이 있는지 찾는다. 부모 쪽 컬럼에는 PK나 유니크 인덱스가 항상 있다. 하지만 **자식 쪽 컬럼의 인덱스는 자동으로 만들어지지 않는다**(PostgreSQL 공식 문서).

인덱스가 없으면 부모 한 건을 지울 때마다 자식 테이블을 훑을 수 있다. 여러 건을 지우면 그만큼 반복된다.

```sql
CREATE INDEX CONCURRENTLY idx_order_items_order_id
    ON order_items (order_id);
```

`CREATE INDEX CONCURRENTLY`는 트랜잭션 블록 안에서 실행할 수 없다. 마이그레이션 도구가 파일을 트랜잭션으로 감싸는지 확인해야 한다.

느린 이유가 외래 키 검사인지는 `EXPLAIN ANALYZE`로 볼 수 있다. 실제로 삭제되므로 롤백한다.

```sql
BEGIN;
EXPLAIN (ANALYZE, BUFFERS) DELETE FROM orders WHERE id = 1;
ROLLBACK;
```

출력 아래쪽에 `Trigger for constraint order_items_order_id_fkey: time=...` 줄이 나온다. 이 시간이 대부분이면 자식 쪽 인덱스를 의심한다. 로컬에서 자식 300만 행으로 재 보니 이 시간이 인덱스 없이 약 100ms, 인덱스를 만든 뒤 0.3ms 이하였다. 부모 **한 건**을 지울 때의 값이다. 자식이 남아 있으면 외래 키 에러가 나므로, 자식이 없는 부모로 확인한다.

- 모든 외래 키에 인덱스가 필요한 것은 아니다. 부모를 지우거나 키를 바꾸지 않고, 그 컬럼으로 조회·조인도 하지 않는다면 쓰기 비용만 늘어난다.
- `(order_id, created_at)`처럼 외래 키 컬럼이 **맨 앞에 있는** 복합 인덱스가 있으면 보통 따로 만들지 않아도 된다.

## 누가 막고 있는지 보기

```sql
SELECT pid,
       pg_blocking_pids(pid) AS blocked_by,
       state,
       now() - xact_start    AS xact_age,
       query
FROM pg_stat_activity
WHERE cardinality(pg_blocking_pids(pid)) > 0;
```

자식 `INSERT`가 대기 중으로 나오면 `blocked_by`의 세션이 **부모 행**을 잠갔는지 본다. 그 세션이 `idle in transaction`이면 [PostgreSQL idle in transaction 세션](../postgres-idle-in-transaction-timeout/)의 문제다.

## 실무에서는

- 부모를 수정만 한다면 `FOR NO KEY UPDATE`로 충분하다.
- 부모와 자식을 함께 바꾸면 **부모를 먼저** 잠근다.
- 부모를 삭제하는 배치를 만들기 전에 자식 쪽 인덱스를 확인한다.
- 운영 테이블에 외래 키를 새로 추가할 때는 검사와 추가를 나눈다. 방법은 [PostgreSQL NOT VALID 제약 조건](../postgres-not-valid-constraint/)에서 다뤘다.
- 이 때문에 외래 키를 없애는 것은 마지막 선택이다. 위 세 문제는 락의 세기, 순서, 인덱스로 풀 수 있다.

## 정리

| 증상 | 원인 | 대응 |
|---|---|---|
| 자식 INSERT가 대기 | 부모가 `FOR UPDATE`로 잠김 | `FOR NO KEY UPDATE` |
| 자식 INSERT 후 데드락 | 외래 키 락을 잡은 채 더 강한 락 요청 | 부모를 먼저 잠금 |
| 부모 DELETE가 느림 | 자식 쪽 외래 키 컬럼에 인덱스 없음 | 인덱스 추가 |

**자식 행을 쓰는 일은 부모 행을 잠그는 일이기도 하다.** 이것만 기억하면 원인 모를 대기의 상당수가 설명된다.

## 참고

- [PostgreSQL 문서: Explicit Locking](https://www.postgresql.org/docs/current/explicit-locking.html)
- [PostgreSQL 문서: Constraints](https://www.postgresql.org/docs/current/ddl-constraints.html)
