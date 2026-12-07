---
title: "PostgreSQL 인덱스 온리 스캔"
description: "PostgreSQL 인덱스 온리 스캔이 동작하는 조건과 visibility map·VACUUM의 관계, INCLUDE 커버링 인덱스로 힙 접근을 줄이는 방법을 정리합니다."
pubDate: "2026-12-08T08:45:00+09:00"
category: "Database"
tags: ["postgresql", "index-only-scan", "covering-index", "visibility-map", "vacuum", "explain"]
---
인덱스에 필요한 컬럼이 다 들어 있으면 테이블은 안 읽는다고 흔히 생각한다. PostgreSQL 은 그렇지 않을 때가 있다. 실행 계획에 `Index Only Scan` 이 찍혀도 실제로는 테이블(힙)을 계속 읽을 수 있다. 이 글은 PostgreSQL 인덱스 온리 스캔이 동작하는 조건, visibility map 과 VACUUM 의 관계, INCLUDE 커버링 인덱스를 정리한다.

예시는 PostgreSQL 기준이다.

## 문제 상황

주문 테이블에서 회원별 최근 주문 금액을 자주 조회한다고 하자.

```sql
CREATE INDEX idx_orders_member_created ON orders (member_id, created_at);

SELECT created_at, amount
FROM orders
WHERE member_id = 42
ORDER BY created_at DESC
LIMIT 20;
```

`amount` 가 인덱스에 없으니 행마다 힙을 읽는다. 그래서 `amount` 까지 인덱스에 넣으면 끝일 것 같다. 넣고 나면 계획은 `Index Only Scan` 으로 바뀐다. 그런데 `EXPLAIN ANALYZE` 를 보면 이런 줄이 붙어 있다.

```text
Index Only Scan using idx_orders_member_created_amount on orders
  Heap Fetches: 20
```

**Heap Fetches** 가 0 이 아니면 그만큼 힙을 읽었다는 뜻이다.

## 1. 왜 힙을 읽나: MVCC 와 가시성

PostgreSQL 인덱스에는 **행의 가시성 정보가 없다**. 어떤 트랜잭션이 그 행을 볼 수 있는지는 힙 튜플의 `xmin`/`xmax` 를 봐야 안다. 그래서 인덱스만으로는 "이 행을 지금 돌려줘도 되는가"를 판단할 수 없다.

이를 줄이려고 PostgreSQL 은 **visibility map** 을 둔다. 힙 페이지마다 비트 하나를 두고, 그 페이지의 모든 튜플이 모든 트랜잭션에게 보이면 **all-visible** 로 표시한다.

인덱스 온리 스캔은 이렇게 동작한다.

1. 인덱스에서 항목을 찾는다.
2. 그 항목이 가리키는 힙 페이지가 visibility map 에서 all-visible 인지 본다.
3. all-visible 이면 힙을 읽지 않고 인덱스 값으로 반환한다.
4. 아니면 힙 페이지를 읽어 가시성을 확인한다. 이것이 Heap Fetches 다.

![visibility map 에서 all-visible 인 페이지만 힙을 건너뛰고, 아니면 힙 페이지를 방문한다](./img-1.svg)

## 2. all-visible 은 누가 켜나: VACUUM

visibility map 의 all-visible 비트는 **VACUUM 이 켠다**. 반대로 페이지에 UPDATE·DELETE·INSERT 가 생기면 그 페이지의 비트가 꺼진다.

그래서 이런 패턴이 생긴다.

- 자주 수정되는 테이블: 비트가 금방 꺼져서 인덱스 온리 스캔이 힙을 자주 읽는다.
- 대량 적재 직후 테이블: 아직 VACUUM 이 안 돌아서 거의 모든 페이지가 all-visible 이 아니다. [대량 백필](../postgres-batched-backfill/) 뒤에 조회가 기대보다 느린 이유 중 하나다.
- INSERT 만 있는 테이블: PostgreSQL 13 부터는 INSERT 수만으로도 autovacuum 이 돈다(`autovacuum_vacuum_insert_threshold`). 그 이전 버전에서는 이런 테이블의 VACUUM 이 늦어지기 쉬웠다.

확인 방법은 간단하다. 아래는 PostgreSQL 15 에서 100만 건을 넣고 autovacuum 을 끈 테이블에 INCLUDE 인덱스를 만든 뒤 돌린 결과다.

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT created_at, amount FROM orders WHERE member_id = 42
ORDER BY created_at DESC LIMIT 20;
```

적재 직후, VACUUM 전:

```text
Index Only Scan Backward using idx_orders_member_created_inc on orders
  Index Cond: (member_id = 42)
  Heap Fetches: 20
  Buffers: shared hit=20 read=3
```

`VACUUM orders;` 를 한 번 돌린 뒤 같은 쿼리:

```text
Index Only Scan Backward using idx_orders_member_created_inc on orders
  Index Cond: (member_id = 42)
  Heap Fetches: 0
  Buffers: shared hit=4
```

계획은 똑같이 `Index Only Scan` 이다. 달라진 것은 Heap Fetches 와 읽은 버퍼 수다. 이후 같은 회원의 행 일부를 UPDATE 하자 Heap Fetches 가 다시 0 이 아닌 값으로 올라갔다.

autovacuum 주기를 테이블 단위로 당기는 방법은 [PostgreSQL autovacuum 튜닝](../postgres-autovacuum-tuning/)에 정리했다.

## 3. INCLUDE 로 커버링 인덱스 만들기

`amount` 를 인덱스 키에 넣는 대신 **INCLUDE** 로 붙일 수 있다(PostgreSQL 11 부터).

```sql
CREATE INDEX idx_orders_member_created_inc
    ON orders (member_id, created_at) INCLUDE (amount);
```

키 컬럼과 INCLUDE 컬럼의 차이는 이렇다.

- **키 컬럼**: 정렬·검색에 쓰인다. B-tree 내부 페이지에도 들어간다.
- **INCLUDE 컬럼**: 리프 페이지에만 들어간다. 검색 조건이나 정렬에는 못 쓰고, 반환용이다.

검색에 안 쓰는 컬럼을 키에 넣으면 내부 페이지가 커지고, UNIQUE 인덱스라면 유일성 판단 범위까지 바뀐다. 반환만 필요한 컬럼은 INCLUDE 가 맞다.

## 4. 인덱스 온리 스캔이 안 되는 경우

- SELECT·WHERE·ORDER BY 에 인덱스에 없는 컬럼이 하나라도 있으면 일반 Index Scan 이 된다. `SELECT *` 는 거의 항상 여기에 걸린다.
- 인덱스 종류가 반환을 지원해야 한다. B-tree 는 지원하고, GIN 은 지원하지 않는다.
- 플래너는 visibility map 의 all-visible 비율을 비용에 반영한다. 비율이 낮으면 Index Only Scan 대신 다른 계획을 고를 수 있다.

## 실무에서는

- 자주 도는 조회 쿼리는 `SELECT *` 를 피하고 필요한 컬럼만 고른다. JPA 라면 엔티티 대신 DTO 프로젝션으로 받는다.
- 계획에 `Index Only Scan` 이 보여도 **Heap Fetches 를 같이 본다**.
- 수정이 잦은 테이블에 커버링 인덱스를 늘리면 쓰기 비용과 인덱스 크기만 늘고 효과는 작을 수 있다. 쓰기 패턴을 먼저 본다.

## 정리

| 상황 | Heap Fetches | 대응 |
|---|---|---|
| 필요한 컬럼이 인덱스에 없음 | Index Scan (매 행 힙) | INCLUDE 로 커버링 |
| VACUUM 직후, 수정 적음 | 거의 0 | 그대로 |
| 대량 적재 직후 | 많음 | 수동 VACUUM 또는 autovacuum 당기기 |
| 수정이 잦은 테이블 | 많음 | 커버링 효과 의심, 쓰기 비용과 비교 |

면접에서는 "PostgreSQL 인덱스 온리 스캔이 왜 힙을 읽을 수 있는가"에 MVCC 와 visibility map 으로 답하는 것이 핵심이다.
