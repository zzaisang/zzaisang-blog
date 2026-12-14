---
title: "PostgreSQL HOT 업데이트와 fillfactor"
description: "UPDATE 가 많은 PostgreSQL 테이블에서 인덱스 갱신과 테이블 팽창을 줄이는 HOT 업데이트의 조건과 fillfactor 조정 방법을 정리합니다."
pubDate: "2026-12-15T08:24:15+09:00"
category: "Database"
tags: ["postgresql", "hot-update", "fillfactor", "mvcc", "vacuum", "index"]
---
PostgreSQL 에서 UPDATE 가 잦은 테이블은 생각보다 빨리 커지고, 인덱스도 같이 부푼다. 값 하나만 바꿨는데 인덱스까지 매번 새 항목이 생기기 때문이다. 이 글은 이 비용을 줄이는 **HOT(Heap-Only Tuple) 업데이트**가 언제 일어나는지, 그리고 **fillfactor** 로 그 확률을 어떻게 올리는지 정리한다. 예시는 PostgreSQL 과 Flyway 기준이다.

## 문제 상황

주문 상태를 자주 바꾸는 테이블이 있다고 하자.

```sql
CREATE TABLE orders (
    id          bigserial PRIMARY KEY,
    status      text        NOT NULL,
    updated_at  timestamptz NOT NULL,
    customer_id bigint      NOT NULL
);
CREATE INDEX idx_orders_customer ON orders (customer_id);
CREATE INDEX idx_orders_updated_at ON orders (updated_at);

UPDATE orders SET status = 'PAID', updated_at = now() WHERE id = 42;
```

PostgreSQL 의 UPDATE 는 MVCC 때문에 **기존 행을 고치지 않고 새 버전(튜플)을 하나 더 쓴다**. 이때 일반 UPDATE 면,

- 새 튜플 위치를 가리키는 항목이 **모든 인덱스에** 새로 들어간다.
- 옛 튜플과 옛 인덱스 항목은 vacuum 이 치울 때까지 남는다.

결과는 테이블·인덱스 팽창, 늘어난 WAL, 더 바빠지는 autovacuum 이다. autovacuum 쪽 조정은 [PostgreSQL autovacuum 튜닝](../postgres-autovacuum-tuning/)에서 다뤘다. 이 글은 애초에 치울 것을 덜 만드는 쪽이다.

## 1. HOT 업데이트란

HOT 업데이트는 새 튜플을 **같은 페이지에** 쓰고, 인덱스는 건드리지 않는 UPDATE 다.

- 인덱스는 여전히 옛 튜플 위치를 가리킨다.
- 옛 튜플에서 새 튜플로 **HOT 체인**이 이어져, 조회 시 체인을 따라 최신 버전을 찾는다.
- 체인의 죽은 튜플은 vacuum 없이도 그 페이지를 읽을 때 **정리(pruning)** 될 수 있다.

인덱스 항목이 늘지 않으니 인덱스 팽창과 쓰기 비용이 함께 준다.

## 2. HOT 가 일어나는 조건

두 가지를 모두 만족해야 한다.

1. **인덱스에 걸린 컬럼이 바뀌지 않는다.** 위 예에서 `updated_at` 에 인덱스가 있으니, `updated_at = now()` 를 같이 갱신하는 순간 HOT 가 안 된다. (PostgreSQL 16 부터는 BRIN 같은 요약 인덱스 컬럼만 바뀐 경우는 예외로 HOT 가 가능하다.)
2. **같은 페이지에 새 튜플이 들어갈 빈 공간이 있다.** 테이블 기본 fillfactor 는 100 이라, 꽉 찬 페이지에서는 새 튜플이 다른 페이지로 가고 HOT 가 안 된다.

즉 HOT 비율이 낮다면 원인은 둘 중 하나다. **자주 바뀌는 컬럼에 인덱스가 있거나, 페이지에 여유가 없거나.**

![같은 페이지에 빈 공간이 있으면 새 튜플이 HOT 체인으로 이어지고 인덱스는 그대로지만, 페이지가 꽉 차면 새 튜플이 다른 페이지로 가면서 인덱스에 새 항목이 생긴다](./img-1.svg)

## 3. 지금 HOT 비율 확인하기

```sql
SELECT relname,
       n_tup_upd,
       n_tup_hot_upd,
       round(100.0 * n_tup_hot_upd / nullif(n_tup_upd, 0), 1) AS hot_ratio
FROM pg_stat_user_tables
WHERE n_tup_upd > 0
ORDER BY n_tup_upd DESC
LIMIT 20;
```

- UPDATE 가 많은데 `hot_ratio` 가 낮은 테이블이 대상이다.
- PostgreSQL 16 이상이면 `n_tup_newpage_upd`(새 페이지로 간 UPDATE 수)도 함께 보면, 원인이 "공간 부족" 쪽인지 가늠할 수 있다.

## 방법 1. 자주 바뀌는 컬럼의 인덱스를 다시 본다

- **적용 범위**: 인덱스 하나 결정이라 영향이 크다.
- 장점: 조건 1을 바로 해결한다. 인덱스 하나가 줄면 쓰기 비용도 준다.
- 단점: 그 인덱스를 쓰던 조회가 느려질 수 있다. 실제로 쓰이는지 `pg_stat_user_indexes.idx_scan` 으로 먼저 확인한다.

`updated_at` 인덱스가 "혹시 몰라서" 만든 것이라면 지우는 것만으로 HOT 비율이 오른다. 꼭 필요하면 HOT 를 포기할지, 조회 쪽을 다른 방식으로 바꿀지 저울질한다.

## 방법 2. fillfactor 로 페이지에 여유를 둔다

```sql
-- Flyway: V20261215__orders_fillfactor.sql
ALTER TABLE orders SET (fillfactor = 85);
```

Flyway 를 운영 DB 에 붙이는 과정은 [운영 DB에 Flyway 처음 도입하기](../flyway-production-introduction/)에서 다뤘다.

- **적용 범위**: 테이블 단위. UPDATE 가 많은 테이블에만 쓴다.
- 장점: 조건 2를 해결한다. 페이지마다 15% 를 비워 두어 새 튜플이 같은 페이지에 들어갈 확률이 오른다.
- 단점: 같은 행 수에 더 많은 페이지가 필요하다. 테이블이 커지고 순차 스캔이 그만큼 더 읽는다. INSERT 만 하는 테이블에는 손해만 있다.

주의할 점이 두 가지 있다.

- **설정은 이후에 채워지는 페이지에만 적용된다.** 이미 꽉 찬 페이지는 그대로다. 기존 데이터까지 바꾸려면 `VACUUM FULL` 이나 pg_repack 처럼 테이블을 다시 쓰는 작업이 필요하고, `VACUUM FULL` 은 테이블을 오래 잠근다.
- **마이그레이션 락을 확인한다.** fillfactor 변경은 `SHARE UPDATE EXCLUSIVE` 락을 잡는다. 일반 읽기·쓰기는 막지 않지만, 돌고 있는 autovacuum 이나 다른 DDL 과는 충돌해 기다린다. 운영 중 적용할 때는 [PostgreSQL 마이그레이션의 lock_timeout](../postgres-migration-lock-timeout/)을 같이 건다.

값은 정답이 없다. 보통 70~90 사이에서 시작해 HOT 비율과 테이블 크기를 보며 조정한다.

## index-only scan 과의 관계

HOT 업데이트가 늘어도 페이지에 변경이 생기면 그 페이지는 visibility map 에서 "모두 보임" 표시가 빠진다. vacuum 이 다시 표시해 주기 전까지는 [인덱스 온리 스캔](../postgres-index-only-scan/)이 그 페이지에 대해 힙을 확인한다. UPDATE 가 많은 테이블에서 index-only scan 효과가 기대보다 작은 이유 중 하나다.

## 정리

| 원인 | 확인 | 해결 | 비용 |
|---|---|---|---|
| 자주 바뀌는 컬럼에 인덱스 | `pg_stat_user_indexes.idx_scan` | 인덱스 제거·재설계 | 그 인덱스를 쓰던 조회 |
| 페이지에 빈 공간 없음 | `n_tup_newpage_upd`(16+) | `fillfactor` 70~90 | 테이블 크기·순차 스캔 증가 |
| 기존 페이지가 꽉 참 | 설정 후에도 비율 그대로 | 테이블 재작성(pg_repack 등) | 작업 중 부하·락 |

실무에서는 먼저 `pg_stat_user_tables` 로 **UPDATE 는 많은데 HOT 비율이 낮은 테이블**을 찾는다. 그다음 인덱스 조건을 보고, 그래도 낮으면 fillfactor 를 내린다. 핵심은 **새 튜플이 같은 페이지에, 인덱스 변경 없이** 들어가게 만드는 것이다.
