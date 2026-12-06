---
title: "아웃박스 이벤트 순서 보장"
description: "아웃박스 패턴에서 같은 주문의 이벤트가 뒤바뀌어 처리되는 원인과 집계 단위 순서를 지키는 방법을 정리합니다."
pubDate: "2026-12-04T08:23:00+09:00"
category: "Spring"
tags: ["outbox", "event-ordering", "sqs-fifo", "kotlin", "postgresql"]
---
[트랜잭셔널 아웃박스 패턴](../transactional-outbox-pattern/)으로 "커밋되면 반드시 발행"은 지킬 수 있다. 그런데 같은 주문에 대해 `주문 생성` 다음 `주문 취소` 이벤트가 나갔는데, 컨슈머가 취소를 먼저 받는 일이 생긴다. 이 글은 **아웃박스 이벤트가 뒤바뀌는 원인과 순서를 지키는 방법**을 정리한다. 예시는 PostgreSQL, Spring, SQS 기준이다.

## 문제 상황

아웃박스 릴레이가 PENDING 행을 읽어 큐로 보낸다. 처리량을 늘리려고 릴레이 워커를 두 대로 늘렸다.

```sql
SELECT * FROM outbox
WHERE status = 'PENDING'
ORDER BY id
LIMIT 100
FOR UPDATE SKIP LOCKED;
```

같은 주문의 이벤트 두 개가 있다.

| id | aggregate_id | type |
|---|---|---|
| 10 | order-1 | ORDER_CREATED |
| 11 | order-1 | ORDER_CANCELED |

워커 A가 10을, 워커 B가 11을 가져갔다. B가 먼저 보내면 컨슈머는 **없는 주문을 취소**하려 한다. 재시도도 같은 문제를 만든다. 10이 실패해 다음 주기로 밀리는 동안 11은 먼저 나간다.

![워커 두 대가 같은 주문의 이벤트를 나눠 가지면 취소가 먼저 도착하고, 주문별 맨 앞 행만 가져가면 생성 다음에 취소가 나간다](./img-1.svg)

정리하면 순서가 깨지는 곳은 세 군데다.

1. **릴레이가 병렬**일 때
2. **실패한 이벤트를 건너뛰고** 다음 이벤트를 보낼 때
3. **큐와 컨슈머가 병렬**일 때 (표준 SQS는 순서를 보장하지 않는다)

## 먼저 정할 것: 무엇의 순서인가

모든 이벤트의 전역 순서를 지키면 결국 한 줄로 처리해야 한다. 대부분은 그럴 필요가 없다. 필요한 건 **같은 집계(aggregate), 예를 들어 같은 주문 안에서의 순서**다. 다른 주문끼리는 순서가 섞여도 된다.

그래서 아웃박스 행에 `aggregate_id`를 두고, 이 값 단위로 순서를 지킨다.

## 방법 1. 릴레이를 하나만 돌린다

- **다중 서버: 가능** (리더 하나만 실행)
- 장점: 가장 단순하다. [ShedLock](../shedlock-redis-scheduled-job-lock/)이나 [Advisory Lock](../postgres-advisory-lock/)으로 한 인스턴스만 릴레이를 돌리면 된다.
- 단점: 처리량이 릴레이 하나로 묶인다. 실패한 행을 건너뛰면 여전히 순서가 깨지므로, **실패하면 그 뒤를 멈추는 규칙**이 같이 필요하다.

## 방법 2. 집계별로 가장 오래된 행만 가져간다

릴레이는 여러 대 두되, 한 집계에서는 **가장 앞선 PENDING 행 하나만** 후보로 삼는다. 앞 행이 끝나야 다음 행이 후보가 된다.

```sql
WITH heads AS (
    SELECT DISTINCT ON (aggregate_id) id
    FROM outbox
    WHERE status = 'PENDING'
    ORDER BY aggregate_id, id
)
SELECT o.*
FROM outbox o
JOIN heads h ON o.id = h.id
ORDER BY o.id
LIMIT 100
FOR UPDATE OF o SKIP LOCKED;
```

- **다중 서버: 가능**
- 장점: 다른 주문끼리는 병렬로 나간다. 한 주문은 앞 이벤트가 끝나기 전에 다음이 나가지 않는다.
- 단점: 한 주문의 이벤트가 계속 실패하면 **그 주문만 막힌다**(head-of-line blocking). 쿼리도 조금 무겁다. `(status, aggregate_id, id)` 인덱스를 둔다.

로컬 PostgreSQL 15에서 두 세션으로 확인했다. 세션 A가 10번을 잠근 채 보내는 동안 세션 B가 같은 쿼리를 돌리면 order-1은 건너뛰고 다른 주문의 행만 받는다. 10번이 아직 PENDING이라 order-1의 head가 그대로 10번이고, 그 행은 잠겨 있기 때문이다.

여기서 두 가지를 지켜야 한다.

1. **보내는 동안 행 잠금을 쥐고 있는다.** 가져오자마자 `SENDING`으로 바꾸고 커밋하면 10번이 PENDING에서 빠져 11번이 head가 된다. 그러면 다른 워커가 11번을 바로 가져간다.
2. **실패한 행도 head 계산에 넣는다.** 재시도 한도를 넘은 행을 FAILED로 빼면 다음 이벤트가 그대로 나간다. head는 FAILED까지 포함해 고르고, PENDING인 head만 가져간다.

```sql
WITH heads AS (
    SELECT DISTINCT ON (aggregate_id) id, status
    FROM outbox
    WHERE status IN ('PENDING', 'FAILED')
    ORDER BY aggregate_id, id
)
SELECT o.*
FROM outbox o
JOIN heads h ON o.id = h.id
WHERE h.status = 'PENDING'
ORDER BY o.id
LIMIT 100
FOR UPDATE OF o SKIP LOCKED;
```

이러면 FAILED가 생긴 주문은 사람이 처리할 때까지 멈추고, 다른 주문은 계속 나간다. 막힌 주문은 알림으로 알린다.

## 방법 3. 큐에서 그룹 단위로 순서를 맡긴다

SQS FIFO 큐에 `MessageGroupId = aggregate_id`로 보내면, 같은 그룹 메시지는 들어온 순서대로 전달된다. 앞 메시지가 처리돼 삭제되기 전에는 같은 그룹의 다음 메시지를 내주지 않는다.

```kotlin
sqsClient.sendMessage {
    it.queueUrl(queueUrl)
        .messageBody(event.payload)
        .messageGroupId(event.aggregateId)
        .messageDeduplicationId(event.id.toString())
}
```

- **다중 서버: 가능**
- 장점: 컨슈머 쪽 병렬 처리에서도 그룹 순서가 지켜진다. 중복 제거 ID로 짧은 시간 안의 재발행 중복도 걸러진다.
- 단점: **큐에 들어가는 순서**는 여전히 릴레이가 정한다. 릴레이가 11을 10보다 먼저 넣으면 FIFO도 그 순서로 전달한다. 그래서 방법 1이나 2와 **같이** 써야 한다. 중복 제거 창은 5분뿐이니 [멱등키와 재처리](../outbox-idempotency-and-reprocessing/)는 그대로 필요하다.

## 방법 4. 컨슈머가 순서를 확인한다

이벤트에 집계별 버전(1, 2, 3 …)을 넣고, 컨슈머는 자기가 마지막으로 반영한 버전 + 1만 받는다. 앞 버전이 아직 안 왔으면 나중에 다시 처리하도록 돌려보낸다.

- **다중 서버: 가능**
- 장점: 전달 경로가 어떻든 최종 반영 순서가 맞는다. 외부 시스템이 순서를 보장해 주지 않을 때 마지막 방어선이 된다.
- 단점: 컨슈머가 버전을 저장해야 하고, 빠진 버전을 기다리는 로직이 들어간다. 컨슈머가 남의 시스템이면 쓸 수 없다.

## 비교

| 방법 | 어디서 지키나 | 병렬성 | 같이 필요한 것 |
|---|---|---|---|
| 1. 릴레이 하나 | 릴레이 | 낮음 | 실패 시 멈춤 규칙 |
| 2. 집계별 head만 | 릴레이 | 집계 단위 병렬 | 막힌 집계 알림 |
| 3. FIFO 그룹 | 큐·컨슈머 | 그룹 단위 병렬 | 1 또는 2 |
| 4. 버전 확인 | 컨슈머 | 높음 | 컨슈머 상태 저장 |

## 정리

- 순서는 **전역이 아니라 집계 단위**로 지키는 것이 보통 맞다.
- 순서가 깨지는 곳은 릴레이 병렬, 실패 건너뛰기, 큐·컨슈머 병렬 세 군데다. 한 군데만 막으면 다른 데서 깨진다.
- 실무에서는 **방법 2(집계별 head)로 릴레이 순서를 지키고, FIFO 그룹으로 전달 순서를 지키는 조합**이 무난하다. 막힌 집계를 빨리 알아채는 알림을 같이 둔다.
