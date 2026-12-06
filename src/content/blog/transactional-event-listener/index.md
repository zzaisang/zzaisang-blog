---
title: "커밋 후 이벤트 처리"
description: "Spring @TransactionalEventListener로 커밋 이후에 후속 작업을 실행하는 방법과, AFTER_COMMIT 단계에서 생기는 함정을 정리합니다."
pubDate: "2026-12-05T08:23:00+09:00"
category: "Spring"
tags: ["spring", "transaction", "event", "transactional-event-listener", "outbox"]
---
주문을 저장하고 나서 알림을 보내거나 캐시를 지우는 일은 흔하다. 이걸 서비스 메서드 안에서 바로 하면 트랜잭션이 롤백돼도 알림은 이미 나가 버린다. 이 글은 Spring의 `@TransactionalEventListener`로 **커밋이 확정된 뒤에만** 후속 작업을 실행하는 방법과, 이때 자주 밟는 함정을 정리한다.

예시는 Kotlin + Spring Data JPA다. 아래 동작은 Spring Boot 3.5.16과 4.0.10, H2 테스트로 확인했다.

## 문제 상황

```kotlin
@Service
class OrderService(
    private val orderRepository: OrderRepository,
    private val stockService: StockService,
    private val eventPublisher: ApplicationEventPublisher,
) {
    @Transactional
    fun placeOrder(command: PlaceOrderCommand): Long {
        val order = orderRepository.save(Order.from(command))
        eventPublisher.publishEvent(OrderPlacedEvent(order.id))
        stockService.decrease(command.items) // 여기서 예외가 나면?
        return order.id
    }
}

@Component
class OrderNotificationListener(private val notifier: Notifier) {
    @EventListener
    fun on(event: OrderPlacedEvent) {
        notifier.sendOrderPlaced(event.orderId)
    }
}
```

`@EventListener`는 `publishEvent`를 부른 그 자리에서 **동기로, 같은 트랜잭션 안에서** 실행된다. 그래서 두 가지가 틀린다.

1. 재고 차감에서 예외가 나 트랜잭션이 롤백돼도 알림은 이미 나갔다. 고객은 없는 주문의 알림을 받는다.
2. 알림 API가 느리면 그동안 트랜잭션과 DB 커넥션이 잡혀 있다. 이 문제는 [트랜잭션 안의 외부 API 호출](../transactional-external-api-call/)에서 다뤘다.

## 방법 1. @TransactionalEventListener(AFTER_COMMIT)

- **롤백 시 실행: 안 함.**
- 장점: 코드 변경이 적다. 커밋이 확정된 뒤에만 실행된다.
- 단점: 리스너가 실패해도 다시 시도하지 않는다. 서버가 커밋 직후 죽으면 이벤트는 사라진다.

```kotlin
@Component
class OrderNotificationListener(private val notifier: Notifier) {
    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
    fun on(event: OrderPlacedEvent) {
        notifier.sendOrderPlaced(event.orderId)
    }
}
```

`phase`는 네 가지다. 기본값은 `AFTER_COMMIT`이다.

![트랜잭션 타임라인에서 BEFORE_COMMIT은 커밋 선 앞, AFTER_COMMIT과 AFTER_COMPLETION은 커밋 선 뒤에 실행되고, 커밋 뒤 리스너의 저장은 새 트랜잭션을 열어야 남는다](./img-1.svg)

| phase | 실행 시점 | 쓰임 |
| --- | --- | --- |
| BEFORE_COMMIT | 커밋 직전, 같은 트랜잭션 안 | 커밋 전에 함께 저장해야 하는 데이터 |
| AFTER_COMMIT | 커밋 성공 후 | 알림, 캐시 삭제, 외부 연동 |
| AFTER_ROLLBACK | 롤백 후 | 실패 기록 |
| AFTER_COMPLETION | 커밋이든 롤백이든 끝난 후 | 자원 정리 |

트랜잭션 밖에서 이벤트를 발행하면 이 리스너는 **아예 실행되지 않는다**. 트랜잭션이 없어도 실행하려면 `fallbackExecution = true`를 준다.

## 함정 1. AFTER_COMMIT 안의 DB 쓰기가 사라진다

알림 발송 이력을 리스너 안에서 저장한다고 해 보자.

```kotlin
@TransactionalEventListener
fun on(event: OrderPlacedEvent) {
    notifier.sendOrderPlaced(event.orderId)
    notificationHistoryRepository.save(NotificationHistory(event.orderId)) // 반영되지 않는다
}
```

AFTER_COMMIT 시점에도 원래 트랜잭션의 자원(커넥션, 영속성 컨텍스트)은 아직 묶여 있다. 하지만 커밋은 **이미 끝났다**. 여기서 일어난 변경은 다시 커밋되지 않는다. 오류 없이 저장이 사라진다.

테스트로 확인하면 주문은 저장되고, 리스너가 저장한 발송 이력은 0건이다. 예외도 로그도 없다.

해결은 리스너에서 **새 트랜잭션**을 여는 것이다. [트랜잭션 전파](../spring-transaction-propagation/) 옵션 중 `REQUIRES_NEW`를 쓴다.

```kotlin
@TransactionalEventListener
@Transactional(propagation = Propagation.REQUIRES_NEW)
fun on(event: OrderPlacedEvent) {
    notifier.sendOrderPlaced(event.orderId)
    notificationHistoryRepository.save(NotificationHistory(event.orderId))
}
```

이렇게 바꾸면 발송 이력이 1건 저장된다.

반대로 `@Transactional`만 붙이면(기본 전파 `REQUIRED`) Spring Framework 6.1(Spring Boot 3.2)부터는 **애플리케이션이 뜨지 않는다**. 3.5와 4.0 모두 컨텍스트 초기화에서 이렇게 실패했다.

```text
@TransactionalEventListener method must not be annotated with @Transactional
unless when declared as REQUIRES_NEW or NOT_SUPPORTED
```

`REQUIRED`로는 위의 "저장이 사라지는" 상황이 되기 때문에, 프레임워크가 기동 시점에 막는 것이다. 그 이전 버전에서는 이 검사가 없으니 조용히 사라지는 쪽을 조심해야 한다.

## 함정 2. 리스너 예외는 호출자에게 가지 않는다

AFTER_COMMIT 리스너에서 예외가 나도 원래 트랜잭션은 이미 커밋됐다. 주문은 성공했고 알림만 빠진다. 예외는 로그에만 남는다. 테스트에서 리스너가 예외를 던지게 하면 서비스 호출은 정상 반환하고, 로그에 `TransactionSynchronization.afterCompletion threw exception`만 찍힌다.

즉 이 방식은 **최선 노력**(best effort)이다. 알림 하나쯤 빠져도 되는 일에만 맞다.

## 방법 2. @Async와 함께 쓰기

- **롤백 시 실행: 안 함.**
- 장점: 요청 스레드가 리스너를 기다리지 않는다. 응답이 빨라진다.
- 단점: 스레드풀이 가득 차면 작업이 쌓이거나 버려진다. 실패 시 재시도는 여전히 없다.

```kotlin
@Async
@TransactionalEventListener
fun on(event: OrderPlacedEvent) {
    notifier.sendOrderPlaced(event.orderId)
}
```

`@Async`를 쓰면 리스너는 다른 스레드에서 돌고, 원래 트랜잭션 자원과도 분리된다. 스레드풀 크기와 거부 정책은 기본값에 맡기지 말고 직접 정해야 한다.

## 방법 3. 반드시 처리돼야 하면 아웃박스

- **롤백 시 실행: 안 함.**
- 장점: 이벤트가 주문과 **같은 트랜잭션에 저장**된다. 서버가 죽어도 남아 있고 재시도할 수 있다.
- 단점: 테이블, 발행기, 정리 작업이 추가된다.

결제 확정이나 외부 시스템 연동처럼 빠지면 안 되는 일은 `@TransactionalEventListener`로는 부족하다. 커밋과 발행 사이에 서버가 죽으면 이벤트를 되살릴 방법이 없기 때문이다. 이때는 [트랜잭셔널 아웃박스 패턴](../transactional-outbox-pattern/)을 쓰고, 중복 처리는 [멱등키와 재처리](../outbox-idempotency-and-reprocessing/)로 막는다. 같은 주문의 이벤트 순서가 중요하면 [아웃박스 이벤트 순서 보장](../outbox-event-ordering/)도 함께 본다.

## 실무에서는

- 이벤트 리스너를 붙일 때 먼저 묻는다. **"이 작업이 빠지면 문제가 되는가?"**
  - 빠져도 된다(알림, 캐시 삭제, 통계): `@TransactionalEventListener` (+ 필요하면 `@Async`)
  - 빠지면 안 된다(결제, 정산, 외부 상태 동기화): 아웃박스
- AFTER_COMMIT 리스너에서 DB에 쓰면 `REQUIRES_NEW`가 필요하다. 테스트에서 실제로 저장되는지 꼭 확인한다.
- 테스트 클래스에 `@Transactional`을 붙이면 테스트가 끝날 때 롤백되므로 AFTER_COMMIT 리스너가 **실행되지 않는다**. 이 리스너를 검증하는 테스트는 트랜잭션을 실제로 커밋하게 짠다.

## 정리

| 방식 | 롤백 시 실행 | 실패 재시도 | 서버 중단 시 | 맞는 작업 |
| --- | --- | --- | --- | --- |
| @EventListener | 실행됨 (문제) | 없음 | 유실 | 같은 트랜잭션 안의 처리 |
| @TransactionalEventListener | 안 함 | 없음 | 유실 | 알림, 캐시 삭제 |
| + @Async | 안 함 | 없음 | 유실 | 느린 후속 작업 |
| 아웃박스 | 안 함 | 있음 | 보존 | 결제, 외부 연동 |
