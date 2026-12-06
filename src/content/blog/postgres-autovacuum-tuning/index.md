---
title: "PostgreSQL autovacuum 튜닝"
description: "UPDATE·DELETE가 남기는 죽은 튜플과 autovacuum이 따라가지 못할 때의 증상, 테이블 단위 설정으로 조정하는 방법을 정리합니다."
pubDate: "2026-12-06T08:23:00+09:00"
category: "Database"
tags: ["postgresql", "vacuum", "autovacuum", "bloat", "outbox"]
---
[아웃박스 테이블 정리](../outbox-table-cleanup/)에서 `DELETE`는 행을 바로 지우지 않고 **죽은 튜플**로 남긴다고 했다. 이 죽은 튜플을 치우는 것이 autovacuum이다. 기본 설정은 대부분의 테이블에 맞지만, 상태 변경이 잦은 큰 테이블에서는 따라가지 못하는 경우가 있다. 이 글은 그 **증상**과 **테이블 단위 튜닝**을 정리한다. 예시는 PostgreSQL 기준이다.

## 문제 상황

[아웃박스 테이블](../transactional-outbox-pattern/)은 이런 식으로 쓰인다.

```sql
INSERT INTO outbox (...) VALUES (...);          -- PENDING
UPDATE outbox SET status = 'PUBLISHED' WHERE id = :id;
```

PostgreSQL의 `UPDATE`는 행을 제자리에서 고치지 않는다. **새 버전을 쓰고 옛 버전을 죽은 튜플로 남긴다**(MVCC). 행 하나가 INSERT 1번, UPDATE 1번이면 죽은 튜플이 하나씩 생긴다.

![UPDATE마다 옛 버전이 죽은 튜플로 쌓이고, autovacuum이 지나가면 빈칸으로 바뀌어 재사용되지만, 오래 열린 트랜잭션이 있으면 그보다 뒤에 죽은 튜플은 치우지 못한다](./img-1.svg)

죽은 튜플이 치워지지 않으면:

- 테이블과 인덱스가 커진다(bloat).
- 같은 쿼리가 읽어야 할 페이지가 늘어 느려진다.
- 디스크·백업·복제 비용이 늘어난다.

## 1. autovacuum이 언제 도는가

autovacuum은 테이블마다 이 조건을 본다.

```text
죽은 튜플 수 > autovacuum_vacuum_threshold
             + autovacuum_vacuum_scale_factor × 테이블 행 수
```

기본값은 threshold 50, scale_factor 0.2다. 즉 **테이블의 20%가 죽어야** 돈다. 행이 1,000만 개면 죽은 튜플이 약 200만 개 쌓일 때까지 기다린다는 뜻이다.

작은 테이블에는 문제없다. 큰 테이블에서는 20%가 너무 크다.

기본값은 PostgreSQL 15 로컬 인스턴스의 `pg_settings`와 공식 문서로 확인했다. PostgreSQL 18부터는 이 계산값에 상한을 두는 `autovacuum_vacuum_max_threshold`(기본 1억)가 생겼다. 행이 수억 개인 테이블이 아니면 위 계산이 그대로 적용된다.

## 2. 지금 상태 보기

```sql
SELECT relname,
       n_live_tup,
       n_dead_tup,
       last_autovacuum,
       autovacuum_count
FROM pg_stat_user_tables
ORDER BY n_dead_tup DESC
LIMIT 10;
```

- `n_dead_tup`가 계속 늘고 `last_autovacuum`이 오래전이면 조건에 못 미치거나 너무 느린 것이다.
- `last_autovacuum`이 최근인데도 `n_dead_tup`가 줄지 않으면 **치우지 못하는** 상황을 의심한다(3번).

## 3. 돌았는데 못 치우는 경우

VACUUM은 "아직 누군가 볼 수 있는" 죽은 튜플은 지우지 못한다. 가장 오래된 트랜잭션이 기준선을 붙잡는다.

- **오래 열린 트랜잭션**: [idle in transaction 세션](../postgres-idle-in-transaction-timeout/)이 대표적이다.
- **비활성 복제 슬롯**: [복제 슬롯과 WAL](../postgres-replication-slot-wal/)에서 본 것처럼 슬롯이 xmin을 붙잡을 수 있다.
- 오래 도는 분석 쿼리, standby의 `hot_standby_feedback`.

로컬 PostgreSQL 15에서 확인해 보면 차이가 분명하다. 10만 행을 모두 UPDATE한 뒤, 그 전에 시작한 REPEATABLE READ 트랜잭션이 열려 있는 동안 `VACUUM (VERBOSE)`를 돌렸다.

```text
tuples: 0 removed, 200000 remain, 100000 are dead but not yet removable
```

그 트랜잭션이 끝난 뒤 다시 돌리면 이렇게 바뀐다.

```text
tuples: 100000 removed, 100000 remain, 0 are dead but not yet removable
```

이 경우 autovacuum 설정을 아무리 바꿔도 소용없다. **기준선을 붙잡는 원인을 먼저 없앤다.**

```sql
SELECT pid, state, xact_start, backend_xmin
FROM pg_stat_activity
WHERE backend_xmin IS NOT NULL
ORDER BY xact_start;
```

## 4. 테이블 단위로 조정하기

전역 설정보다 **문제 테이블만** 조정하는 편이 안전하다.

```sql
ALTER TABLE outbox SET (
  autovacuum_vacuum_scale_factor = 0.01,
  autovacuum_vacuum_threshold    = 1000
);
```

- 20% 대신 1% + 1,000행에서 돈다. 더 자주, 대신 한 번에 조금씩 치운다.
- Flyway 마이그레이션에 넣으면 환경마다 같은 설정이 유지된다([Flyway 운영 도입](../flyway-production-introduction/)).

자주 돌아도 **속도가 느리면** 못 따라간다. autovacuum은 I/O를 아끼려고 일정량 일한 뒤 쉰다.

```sql
ALTER TABLE outbox SET (autovacuum_vacuum_cost_limit = 1000);
```

쉬기 전에 하는 일의 양을 늘리면 빨라지지만 그만큼 I/O를 더 쓴다. 디스크 여유를 보고 올린다.

## 5. INSERT만 하는 테이블

로그·이벤트처럼 INSERT만 하는 테이블은 죽은 튜플이 거의 없어 예전에는 autovacuum이 잘 돌지 않았다. PostgreSQL 13부터 `autovacuum_vacuum_insert_threshold`(기본 1,000)와 `autovacuum_vacuum_insert_scale_factor`(기본 0.2)로 INSERT 수 기준으로도 돈다. visibility map이 갱신돼 index-only scan이 잘 동작하는 효과가 있다.

## 정리

| 증상 | 원인 | 대응 |
|---|---|---|
| `last_autovacuum`이 오래전 | scale_factor 20%가 너무 큼 | 테이블 단위 scale_factor 낮추기 |
| 돌지만 `n_dead_tup` 계속 증가 | 처리 속도 부족 | cost_limit 올리기 |
| 돌아도 안 줄어듦 | 오래된 트랜잭션·슬롯이 xmin 고정 | 원인 세션·슬롯 정리, 타임아웃 설정 |
| 디스크 크기가 안 줄어듦 | VACUUM은 공간을 재사용할 뿐 반환하지 않음 | 파티션 삭제, pg_repack 검토 |

## 실무에서는

- 먼저 `pg_stat_user_tables`로 **어떤 테이블**이 문제인지 본다. 전역 설정은 마지막이다.
- "돌았는데 안 줄어든다"면 설정이 아니라 **오래된 트랜잭션**부터 의심한다.
- 상태 변경이 잦은 테이블(아웃박스, 작업 큐, 세션)은 만들 때부터 테이블 단위 autovacuum 설정을 같이 넣는다.
