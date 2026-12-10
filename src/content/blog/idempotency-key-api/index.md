---
title: "멱등키를 받는 API 설계"
description: "클라이언트가 보낸 Idempotency-Key 로 같은 요청을 한 번만 처리하도록 API 서버 쪽을 설계하는 방법을 정리합니다."
pubDate: "2026-12-11T08:38:57+09:00"
category: "Spring"
tags: ["idempotency", "api-design", "postgresql", "spring", "transaction", "concurrency"]
---
[아웃박스 패턴에서 외부 API 중복 호출 막기](../outbox-idempotency-and-reprocessing/)에서는 우리가 외부 벤더에 멱등키를 보냈다. 반대로 **우리 API가 멱등키를 받아야 하는 순간**도 온다. 클라이언트가 타임아웃 뒤에 같은 주문 요청을 다시 보내는 경우다. 이 글은 서버 쪽에서 멱등키를 처리하는 방법을 정리한다.

예시는 Kotlin, Spring, PostgreSQL 기준이다.

## 문제 상황

앱이 주문 생성 API를 호출한다. 서버는 주문을 저장했지만 응답이 네트워크에서 사라진다. 앱은 실패로 보고 같은 요청을 다시 보낸다.

```kotlin
@PostMapping("/orders")
fun create(@RequestBody request: CreateOrderRequest): OrderResponse =
    orderService.create(request)
```

이 코드는 두 번째 요청도 새 주문으로 만든다. 클라이언트 입장에서는 **실패한 줄 알았던 요청이 사실 성공했다**. 결과는 주문 두 건, 결제 두 번이다.

해결의 출발점은 클라이언트가 요청마다 고유한 키(`Idempotency-Key` 헤더, 보통 UUID)를 붙이고, 재전송할 때 **같은 키**를 다시 보내는 것이다. 서버는 이 키로 "이미 처리한 요청인가"를 판단한다. 이 헤더는 IETF httpapi 워킹 그룹에서 초안(draft-ietf-httpapi-idempotency-key-header)으로 논의 중이며, 아직 RFC로 확정되지 않았다.

## 방법 1. 조회 후 저장

키로 먼저 조회하고, 없으면 처리한다.

```kotlin
@Transactional
fun create(key: String, request: CreateOrderRequest): OrderResponse {
    idempotencyRepository.findByKey(key)?.let { return it.toResponse() }
    val response = orderService.create(request)
    idempotencyRepository.save(IdempotencyRecord(key, response))
    return response
}
```

- 다중 서버: 불가
- 장점: 읽기 쉽다.
- 단점: 같은 키 두 요청이 **동시에** 들어오면 둘 다 조회에서 비어 있음을 보고 둘 다 처리한다. [동시성 채번 글](../postgres-atomic-upsert-sequence-numbering/)에서 본 check-then-act 경쟁과 같은 구조다.

## 방법 2. 키를 먼저 선점

키 테이블에 유니크 제약을 두고, **처리 전에** 키를 먼저 넣는다. 넣는 데 성공한 요청만 처리한다.

```sql
CREATE TABLE idempotency_key (
    key          varchar(64) PRIMARY KEY,
    request_hash varchar(64) NOT NULL,
    status       varchar(16) NOT NULL,   -- PROCESSING, COMPLETED
    response     jsonb,
    created_at   timestamptz NOT NULL DEFAULT now()
);
```

```kotlin
fun create(key: String, request: CreateOrderRequest): OrderResponse {
    val claimed = idempotencyRepository.claim(key, request.hash()) // INSERT ... ON CONFLICT DO NOTHING
    if (!claimed) return replay(key, request)

    val response = orderService.create(request)
    idempotencyRepository.complete(key, response)
    return response
}

private fun replay(key: String, request: CreateOrderRequest): OrderResponse {
    val record = idempotencyRepository.findByKey(key)!!
    if (record.requestHash != request.hash()) throw IdempotencyKeyReusedException()
    if (record.status == Status.PROCESSING) throw RequestInProgressException()
    return record.toResponse()
}
```

- 다중 서버: 가능 (DB 유니크 제약이 직렬화한다)
- 장점: 동시 요청 중 하나만 처리한다. 나머지는 저장된 응답을 그대로 받는다.
- 단점: 처리 중에 서버가 죽으면 `PROCESSING` 행이 남는다. 처리에 걸리는 최대 시간보다 넉넉한 시간이 지나면 만료시키는 규칙이 필요하다.

같은 키로 두 트랜잭션이 동시에 `INSERT ... ON CONFLICT DO NOTHING` 을 실행하면, 뒤에 온 쪽은 앞 트랜잭션이 끝날 때까지 기다린다. 앞쪽이 커밋하면 뒤쪽은 0행을 받는다. PostgreSQL에서 같은 키로 50개를 동시에 넣어 보면 1행을 받는 요청은 하나뿐이다.

![같은 키로 들어온 요청 A와 B 중 키 테이블에 먼저 행을 넣은 A만 주문을 처리하고 응답을 저장하며, B는 저장된 응답을 그대로 받아 주문은 한 건만 생긴다](./img-1.svg)

선점과 처리를 한 트랜잭션에 묶으면 처리 실패 시 키도 함께 롤백된다. 다만 처리 안에 외부 API 호출이 있으면 [트랜잭션 안의 외부 API 호출](../transactional-external-api-call/)에서 본 문제가 그대로 따라온다. 그래서 선점은 짧은 트랜잭션으로 먼저 커밋하고, 처리 결과를 따로 기록하는 쪽이 안전하다.

## 세부 규칙 세 가지

**1. 같은 키, 다른 본문은 거절한다.** 키만 같고 금액이 다르면 클라이언트 버그다. 요청 본문 해시를 같이 저장하고, 다르면 422로 거절한다. IETF 초안도 이 경우 422를 권한다.

**2. 처리 중인 키는 기다리게 한다.** 첫 요청이 아직 끝나지 않았는데 재전송이 오면 409로 돌려보낸다. 초안이 권하는 상태 코드도 409다. 클라이언트는 잠시 뒤 다시 보낸다. 재전송 간격은 [지수 백오프와 지터](../exponential-backoff-jitter/)를 따른다.

**3. 키는 영원히 보관하지 않는다.** 재전송이 일어나는 시간보다 넉넉하게 보관하고 지운다. 보관 기간이 짧으면 늦게 온 재전송이 새 요청으로 처리된다. 반대편, 외부 벤더의 보관 기간이 바뀌어 문제가 됐던 사례는 [아웃박스 패턴에서 외부 API 중복 호출 막기](../outbox-idempotency-and-reprocessing/)에 정리했다.

## 정리

| 항목 | 방법 1. 조회 후 저장 | 방법 2. 키 선점 |
|---|---|---|
| 동시 중복 요청 | 둘 다 처리될 수 있음 | 하나만 처리 |
| 다중 서버 | 불가 | 가능 |
| 서버 장애 시 | 기록 없음 | `PROCESSING` 만료 필요 |
| 구현 난이도 | 낮음 | 중간 |

실무에서는 결제·주문처럼 **두 번 실행되면 돈이 움직이는 API**부터 방법 2를 적용한다. 핵심은 "조회해서 없으면 처리"가 아니라 "**먼저 키를 차지한 요청만 처리**"다.

## 참고

- [The Idempotency-Key HTTP Header Field](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/) — IETF httpapi WG 인터넷 초안(작성 시점 -09)
