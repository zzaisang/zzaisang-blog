---
title: "PostgreSQL 대량 백필"
description: "수백만 행 UPDATE 를 한 번에 돌리면 생기는 락·WAL·dead tuple 문제와, 키 범위 배치로 나눠 백필하는 방법을 정리합니다."
pubDate: "2026-12-07T10:31:37+09:00"
category: "Database"
tags: ["postgresql", "backfill", "batch-update", "flyway", "migration", "autovacuum"]
---
새 컬럼을 추가하고 기존 행을 채우는 백필은 SQL 한 줄로 끝나 보인다. `UPDATE orders SET status_code = ...` 를 Flyway 마이그레이션에 넣으면 된다. 행이 수백만 개면 이 한 줄이 운영 장애가 된다. 이 글은 대량 백필이 왜 위험한지, 어떻게 나눠 돌리는지 정리한다.

예시는 PostgreSQL 과 Kotlin + Spring(JdbcTemplate) 기준이다.

## 문제 상황

[Flyway 도입기](../flyway-production-introduction/)에서 정리한 expand-contract 순서를 따른다고 하자.

```sql
-- V10: expand
ALTER TABLE orders ADD COLUMN status_code smallint;

-- V11: backfill
UPDATE orders SET status_code = CASE status WHEN 'PAID' THEN 1 WHEN 'CANCELED' THEN 2 ELSE 0 END;
```

V11 이 한 트랜잭션으로 전체 행을 고치면 세 가지가 동시에 터진다.

- **행 락이 커밋까지 유지된다.** 그동안 같은 행을 고치려는 요청은 전부 기다린다.
- **dead tuple 이 한꺼번에 생긴다.** PostgreSQL 의 UPDATE 는 새 버전을 쓰고 옛 버전을 남긴다. 테이블 크기가 거의 두 배가 될 수 있다.
- **WAL 이 몰린다.** 복제본 지연이 늘고, 복제 슬롯이 있으면 WAL 이 쌓인다([복제 슬롯과 WAL 누적](../postgres-replication-slot-wal/)).

게다가 Spring Boot 에서 Flyway 는 마이그레이션이 끝나야 앱을 띄운다. 백필이 길면 배포 자체가 멈춘다.

## 방법 1. 키 범위로 나눠 UPDATE

- **다중 서버: 가능** (한 곳에서만 돌리면 된다)

PK 범위를 잘라 짧은 트랜잭션 여러 개로 나눈다.

```sql
UPDATE orders
SET status_code = CASE status WHEN 'PAID' THEN 1 WHEN 'CANCELED' THEN 2 ELSE 0 END
WHERE id > :lastId AND id <= :lastId + 5000
  AND status_code IS NULL;
```

- `id` 범위 조건은 PK 인덱스를 탄다. `OFFSET` 처럼 앞을 다시 읽지 않는다.
- `status_code IS NULL` 조건이 있으면 **중간에 끊겨도 다시 돌릴 수 있다.** 이미 채운 행은 건너뛴다.
- 배치마다 커밋하므로 락은 짧고, 끝난 배치의 dead tuple 은 autovacuum 이 치울 수 있다.

주의할 점이 있다. Flyway 는 PostgreSQL 에서 마이그레이션 하나를 트랜잭션 하나로 감싼다. 이 UPDATE 를 V11 안에서 여러 번 돌려도 커밋은 마지막에 한 번이다. 배치마다 커밋하려면 마이그레이션 밖(psql 스크립트나 방법 2 의 잡)에서 돌린다.

![한 방 UPDATE 는 락을 커밋까지 쥐고, 배치 UPDATE 는 짧게 잡고 놓기를 반복한다](./img-1.svg)

장점: 단순하고 재시작이 쉽다. 단점: id 가 듬성듬성하면 빈 배치가 많다.

## 방법 2. 앱 잡으로 돌리고 속도를 조절

- **다중 서버: 락 필요** (여러 태스크가 동시에 돌지 않게)

백필을 Flyway 밖으로 꺼내 배치 잡으로 돌린다. 배포는 expand 만 하고 바로 끝난다.

```kotlin
// 방법 1 의 UPDATE 에서 범위 조건을 id > ? AND id <= ? 로 바꾼 SQL
private const val BACKFILL_SQL = """
    UPDATE orders
    SET status_code = CASE status WHEN 'PAID' THEN 1 WHEN 'CANCELED' THEN 2 ELSE 0 END
    WHERE id > ? AND id <= ? AND status_code IS NULL
"""

fun backfill(batchSize: Int = 5_000, pause: Duration = Duration.ofMillis(200)) {
    var lastId = 0L
    val maxId = jdbc.queryForObject("SELECT coalesce(max(id), 0) FROM orders", Long::class.java)!!
    while (lastId < maxId) {
        val updated = jdbc.update(BACKFILL_SQL, lastId, lastId + batchSize)
        log.info("backfill orders id {}..{} updated={}", lastId, lastId + batchSize, updated)
        lastId += batchSize
        Thread.sleep(pause.toMillis()) // 고정 대기. 복제 지연에 맞춰 조절하려면 lag 를 조회해 반영한다
    }
}
```

- 배치 사이 대기로 **쓰기 부하와 WAL 생성 속도를 제한한다.**
- 메서드 전체에 `@Transactional` 을 붙이지 않는다. 붙이면 모든 배치가 다시 한 트랜잭션이 된다. 배치마다 따로 커밋해야 한다.
- 멀티 인스턴스면 [ShedLock](../shedlock-redis-scheduled-job-lock/)이나 [Advisory Lock](../postgres-advisory-lock/)으로 한 곳에서만 돌린다.

장점: 배포와 백필이 분리된다. 단점: 진행 상황 추적과 완료 확인을 따로 해야 한다.

## 방법 3. 새 테이블로 복사 후 교체

- **다중 서버: 가능, 단 교체 순간 짧은 배타 락**

거의 모든 행을 바꾸고 테이블도 크다면, `CREATE TABLE ... AS SELECT` 로 새 테이블을 만들고 이름을 바꾸는 방법도 있다. dead tuple 이 남지 않는다. 대신 복사 중 들어온 쓰기를 따라잡는 장치(트리거나 dual-write)가 필요해 복잡도가 크게 오른다. 일반 서비스 테이블에서는 방법 1·2 로 충분한 경우가 많다.

## 돌리는 동안 볼 것

| 지표 | 확인 방법 | 이상 신호 |
|---|---|---|
| 락 대기 | `pg_stat_activity` 의 `wait_event_type = 'Lock'` | 배치 크기를 줄인다 |
| dead tuple | `pg_stat_user_tables.n_dead_tup` | autovacuum 이 못 따라옴 |
| 복제 지연 | `pg_stat_replication.replay_lag` | 배치 사이 대기를 늘린다 |
| 긴 트랜잭션 | `xact_start` 가 오래된 세션 | 배치가 한 트랜잭션으로 묶였는지 확인 |

dead tuple 이 줄지 않으면 [autovacuum 튜닝](../postgres-autovacuum-tuning/)을, 오래 열린 트랜잭션이 vacuum 을 막는다면 [idle in transaction 세션](../postgres-idle-in-transaction-timeout/)을 같이 본다.

## 실무에서는

- **마이그레이션 파일에는 스키마 변경만, 데이터 백필은 잡으로** 나누는 편이 배포가 안전하다.
- 백필 SQL 은 **멱등**하게 쓴다(`IS NULL` 조건). 중간에 끊겨도 처음부터 다시 돌리면 된다.
- 백필이 끝난 뒤에야 contract(`SET NOT NULL`, 옛 컬럼 DROP)를 한다. `SET NOT NULL` 도 전체 스캔과 배타 락을 잡으니 [lock_timeout](../postgres-migration-lock-timeout/)을 걸어 둔다.

## 정리

| 방법 | 락 시간 | 배포와 분리 | 복잡도 |
|---|---|---|---|
| 한 방 UPDATE | 전체 | X | 낮음 |
| 1. 키 범위 배치 | 배치당(마이그레이션 밖에서 돌릴 때) | 마이그레이션 밖이면 O | 낮음 |
| 2. 앱 잡 + 속도 조절 | 배치당 | O | 중간 |
| 3. 복사 후 교체 | 교체 순간 | O | 높음 |

대량 백필의 핵심은 **짧은 트랜잭션 여러 개, 멱등한 조건, 속도 조절**이다.
