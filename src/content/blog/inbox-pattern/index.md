---
title: "인박스 패턴"
description: "같은 메시지를 두 번 받는 컨슈머가 처리 기록 테이블로 중복 처리를 막는 인박스 패턴을 정리합니다."
pubDate: "2026-12-19T18:09:05+09:00"
category: "Spring"
tags: ["inbox-pattern", "outbox", "idempotency", "message-queue", "postgresql", "kotlin"]
---
[트랜잭셔널 아웃박스](../transactional-outbox-pattern/)는 메시지를 잃지 않는 대신 **같은 메시지를 두 번 보낼 수 있다.** 큐도 마찬가지다. SQS 표준 큐나 Kafka 컨슈머는 보통 "적어도 한 번" 전달로 동작한다. 그래서 받는 쪽이 중복을 걸러야 한다.

[이전 글](../outbox-idempotency-and-reprocessing/)에서는 외부 API 를 부르는 컨슈머가 멱등키로 중복을 막는 방법을 다뤘다. 이 글은 컨슈머가 **자기 DB 에 쓰는** 경우를 다룬다. 이때 쓰는 방법이 인박스 패턴이다. 예시는 PostgreSQL 과 Spring Data JPA 기준이다.

## 문제 상황

주문 완료 메시지를 받아 포인트를 적립하는 컨슈머가 있다.

```kotlin
@Transactional
fun handle(message: OrderCompleted) {
    pointRepository.add(message.memberId, message.point)
}
```

포인트를 적립하고 커밋했다. 그런데 큐에 처리 완료(ack)를 보내기 전에 서버가 죽었다. 큐는 메시지를 다시 준다. 컨슈머는 포인트를 **한 번 더** 적립한다.

포인트 적립은 상태를 확인할 값이 없다. "이미 적립했는가"를 판단할 근거가 테이블에 남지 않는다.

## 방법 1. 비즈니스 테이블에 유니크 키 두기

적립 이력 테이블에 `order_id` 유니크 제약을 건다. 같은 주문으로 두 번째 INSERT 를 하면 제약에 걸린다.

- **다중 컨슈머: 가능**
- 장점: 테이블 하나로 끝난다. 추가 저장소가 없다.
- 단점: 메시지마다 자연 키가 있어야 한다. 갱신(UPDATE)만 하는 처리에는 쓸 수 없다.

## 방법 2. 인박스 테이블

받은 메시지 ID 를 기록하는 테이블을 따로 둔다. **메시지 ID 기록과 비즈니스 처리를 한 트랜잭션에 묶는 것**이 핵심이다.

```sql
CREATE TABLE inbox_message (
    message_id  varchar(100) NOT NULL,
    consumer    varchar(50)  NOT NULL,
    received_at timestamptz  NOT NULL DEFAULT now(),
    PRIMARY KEY (message_id, consumer)
);
```

키를 `(message_id, consumer)`로 잡는다. 같은 메시지를 여러 컨슈머가 각자 처리해야 할 때, 한 컨슈머의 기록이 다른 컨슈머를 막지 않게 하기 위해서다.

```kotlin
@Transactional
fun handle(message: OrderCompleted) {
    val inserted = inboxRepository.insertIfAbsent(message.messageId, "point-consumer")
    if (inserted == 0) return

    pointRepository.add(message.memberId, message.point)
}
```

```kotlin
@Modifying
@Query(
    value = """
        INSERT INTO inbox_message (message_id, consumer)
        VALUES (:messageId, :consumer)
        ON CONFLICT (message_id, consumer) DO NOTHING
    """,
    nativeQuery = true,
)
fun insertIfAbsent(messageId: String, consumer: String): Int
```

`@Modifying` 쿼리는 영향받은 행 수를 `Int`로 돌려준다. `ON CONFLICT DO NOTHING`은 충돌하면 행을 넣지 않으므로 0이 온다.

![같은 메시지가 두 번 도착하면 첫 번째는 inbox INSERT가 1행이라 적립까지 진행하고, 두 번째는 INSERT가 0행이라 적립 없이 끝난다](./img-1.svg)

1. 메시지 m-1 이 도착하고 트랜잭션이 시작된다.
2. 인박스 INSERT 가 1행을 넣는다. 처음 받은 메시지다.
3. 포인트를 적립한다.
4. 인박스 기록과 적립이 함께 커밋된다.
5. ack 를 보내기 전에 서버가 죽는다.
6. 큐가 m-1 을 다시 보낸다.
7. 인박스 INSERT 가 PK 충돌로 0행이다.
8. 적립하지 않고 끝낸다. ack 를 보내면 큐에서 사라진다.

4단계 전에 죽었다면 인박스 기록도 같이 롤백된다. 다시 받으면 2단계부터 처음처럼 처리한다.

- **다중 컨슈머: 가능** (같은 메시지를 동시에 받아도 PK 가 하나만 통과시킨다)
- 장점: 처리 방식과 상관없이 쓸 수 있다. 어떤 메시지를 언제 받았는지 기록이 남는다.
- 단점: 테이블이 계속 자란다. 정리 작업이 필요하다.

`ON CONFLICT DO NOTHING` 을 쓰는 이유가 있다. 예외로 중복을 잡으면 PostgreSQL 에서는 트랜잭션 전체가 실패 상태가 된다. 0행을 받고 조용히 끝내는 쪽이 다루기 쉽다.

## 방법 3. 처리 상태 조건부 갱신

메시지가 가리키는 행의 상태를 `WHERE status = 'PENDING'` 조건으로 바꾼다. 영향받은 행이 0이면 이미 처리한 것이다.

- **다중 컨슈머: 가능**
- 장점: 추가 테이블이 없다.
- 단점: 상태 컬럼이 있는 처리에만 쓸 수 있다. 적립·누적처럼 상태가 없는 처리에는 맞지 않는다.

## 실무에서는

- **메시지 ID 는 보내는 쪽이 정한다.** 아웃박스 행 ID 를 그대로 쓰면 재전송해도 같다. 받는 쪽에서 새로 만든 UUID 는 쓸모없다.
- 인박스 행은 **큐의 재전달 가능 기간보다 오래** 둬야 한다. 그보다 먼저 지우면 늦게 온 중복을 못 막는다. 정리 방식은 [아웃박스 테이블 정리](../outbox-table-cleanup/)와 같다.
- 인박스는 중복을 막을 뿐 **순서**는 보장하지 않는다. 순서가 필요하면 [아웃박스 이벤트 순서 보장](../outbox-event-ordering/)을 같이 본다.
- 컨슈머가 외부 API 를 부른다면 인박스만으로는 부족하다. 외부 호출은 롤백되지 않으므로 멱등키가 필요하다.

## 정리

| 방법 | 추가 테이블 | 쓸 수 있는 처리 | 정리 작업 |
|---|---|---|---|
| 비즈니스 유니크 키 | 없음 | 자연 키가 있는 INSERT | 없음 |
| 인박스 테이블 | 있음 | 모든 DB 처리 | 필요 |
| 조건부 갱신 | 없음 | 상태 컬럼이 있는 처리 | 없음 |
