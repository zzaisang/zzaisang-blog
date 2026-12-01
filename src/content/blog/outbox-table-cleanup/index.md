---
title: "아웃박스 테이블 정리 방법"
description: "계속 쌓이는 아웃박스 테이블을 배치 삭제와 파티션 삭제로 정리하는 방법과 각각의 주의점을 정리합니다."
pubDate: "2026-12-02T08:35:12+09:00"
category: "Database"
tags: ["outbox", "postgresql", "partitioning", "batch-delete", "vacuum"]
---

[트랜잭셔널 아웃박스 패턴](../transactional-outbox-pattern/)을 쓰면 메시지마다 아웃박스 행이 하나씩 생긴다. 발행이 끝난 행은 더 쓸 일이 없지만, 따로 지우지 않으면 테이블은 계속 커진다. 이 글은 아웃박스 테이블을 정리하는 방법 두 가지와 각각의 주의점을 정리한다.

예시는 PostgreSQL 기준이다.

## 문제 상황

```sql
SELECT * FROM notification_outbox
WHERE status = 'PENDING' AND created_at < now() - interval '5 minutes'
ORDER BY created_at
LIMIT 100;
```

스윕 잡은 이런 쿼리로 놓친 행을 찾는다. 처음에는 빠르다. 그런데 PUBLISHED·STALE 행이 수천만 개 쌓이면 인덱스와 테이블이 함께 커지고, 백업·복제·`VACUUM`에 드는 시간도 늘어난다. 테이블 대부분이 다시 읽지 않을 행이다.

그렇다고 아무 때나 지우면 안 된다. [멱등키와 재처리](../outbox-idempotency-and-reprocessing/)에서 본 것처럼, 재처리에 쓸 기록은 일정 기간 남아 있어야 한다. 그래서 정리 기준은 "**끝난 행 중 보관 기간이 지난 것**"이다.

![왼쪽 배치 삭제는 지운 행이 죽은 튜플로 남아 VACUUM을 기다리고, 오른쪽 파티션 삭제는 오래된 파티션을 떼어 내 파일째 지우므로 디스크가 바로 줄어든다](./img-1.svg)

## 방법 1. 배치 삭제

정해진 주기로 오래된 행을 조금씩 지운다.

```sql
DELETE FROM notification_outbox
WHERE ctid IN (
    SELECT ctid FROM notification_outbox
    WHERE status IN ('PUBLISHED', 'STALE')
      AND created_at < now() - interval '14 days'
    LIMIT 5000
);
```

한 번에 다 지우지 않고 5000행씩 끊는 이유는 세 가지다. 긴 트랜잭션이 락과 WAL을 오래 붙잡지 않게 하고, 복제 지연을 줄이고, 실패해도 다음 회차에 이어서 지우기 위해서다. 지운 행이 0이 될 때까지 짧게 쉬면서 반복한다.

- **다중 서버: 가능.** 정리 잡이 동시에 여러 번 돌지 않도록 [ShedLock](../shedlock-redis-scheduled-job-lock/) 같은 분산 락을 건다.
- 장점: 스키마를 바꿀 필요가 없다. 바로 붙일 수 있다.
- 단점: PostgreSQL의 `DELETE`는 행을 바로 없애지 않고 죽은 튜플로 남긴다. 공간은 `VACUUM`이 돌아야 재사용되고, 디스크 크기는 보통 줄지 않는다. 지우는 양이 많으면 autovacuum 부담이 커진다.

이 `ctid` 서브쿼리 방식은 파티션이 없는 일반 테이블 기준이다. `ctid`는 행의 물리 위치라서 파티션마다 겹칠 수 있다. 보관 기간이 지난 행 1만 2천 개를 넣고 PostgreSQL 15에서 돌려 보면 한 회차에 5000행씩 지워진다.

조건 컬럼 `(status, created_at)`에 인덱스가 없으면 매 회차가 테이블 전체를 훑는다. 스윕 잡용 인덱스와 겹치는지 먼저 본다.

## 방법 2. 시간 기준 파티션 삭제

테이블을 날짜 범위로 나누고, 보관 기간이 지난 파티션을 통째로 떼어 낸다.

```sql
CREATE TABLE notification_outbox (
    id          bigint      NOT NULL,
    status      text        NOT NULL,
    payload     jsonb       NOT NULL,
    created_at  timestamptz NOT NULL,
    PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

CREATE TABLE notification_outbox_2026_12_02
    PARTITION OF notification_outbox
    FOR VALUES FROM ('2026-12-02') TO ('2026-12-03');
```

정리는 행 단위가 아니라 파티션 단위다.

```sql
ALTER TABLE notification_outbox DETACH PARTITION notification_outbox_2026_11_18 CONCURRENTLY;
DROP TABLE notification_outbox_2026_11_18;
```

- **다중 서버: 가능.** 파티션 생성·삭제 잡을 하나만 돌게 한다.
- 장점: 죽은 튜플이 남지 않는다. 파일이 통째로 사라지니 디스크도 바로 줄고 `VACUUM` 부담이 없다.
- 단점: 파티션 키가 기본키에 들어가야 한다(`PRIMARY KEY (id, created_at)`). 미래 파티션을 미리 만들어 두는 잡이 필요하다. 파티션이 없는 날짜로 INSERT하면 실패한다. 기존 테이블을 파티션 테이블로 바꾸는 작업 자체가 [운영 DB 마이그레이션](../flyway-production-introduction/)이다.

`DETACH PARTITION ... CONCURRENTLY`는 PostgreSQL 14부터 쓸 수 있고, 트랜잭션 블록 안에서는 실행할 수 없다(`cannot run inside a transaction block` 오류). 위 DDL은 PostgreSQL 15에서 그대로 실행되는 것을 확인했고, 파티션이 없는 날짜로 INSERT하면 `no partition of relation ... found for row` 오류가 난다. 운영 DDL은 [lock_timeout을 걸고](../postgres-migration-lock-timeout/) 실행한다.

## 주의: 아직 끝나지 않은 행

파티션을 통째로 지우면 그 안의 PENDING 행도 함께 사라진다. 보관 기간이 스윕 잡의 STALE 판정 기간보다 충분히 길어야 한다. 예를 들어 STALE 판정이 하루라면 보관 기간은 그보다 훨씬 길게 잡고, 지우기 전에 해당 파티션에 PENDING이 남았는지 한 번 확인한다.

```sql
SELECT count(*) FROM notification_outbox_2026_11_18 WHERE status = 'PENDING';
```

0이 아니면 지우지 않고 알림을 보낸다. 끝나지 않은 메시지를 조용히 버리는 것이 가장 나쁜 결과다.

## 실무에서는

- 쌓이는 양이 하루 수만 행 수준이면 **배치 삭제로 충분하다.** 스키마 변경 없이 잡 하나로 끝난다.
- 하루 수백만 행 이상이거나 `VACUUM`이 따라가지 못하면 **파티션**을 검토한다. 이때는 pg_partman 같은 도구로 파티션 생성·삭제를 자동화하는 경우가 많다.
- 어느 쪽이든 보관 기간은 멱등키 보관 기간, 재처리 가능 기간과 함께 정한다. 세 값이 따로 놀면 재처리 때 기록이 없다.

## 정리

| 기준 | 배치 삭제 | 파티션 삭제 |
|---|---|---|
| 도입 비용 | 낮음, 잡 하나 | 높음, 테이블 구조 변경 |
| 디스크 회수 | `VACUUM` 후 재사용, 크기는 유지 | 즉시 회수 |
| DB 부담 | 죽은 튜플, WAL 증가 | 거의 없음 |
| 위험 | 인덱스 없으면 풀 스캔 | 미래 파티션 누락 시 INSERT 실패 |
| 맞는 규모 | 중소량 | 대량 |
