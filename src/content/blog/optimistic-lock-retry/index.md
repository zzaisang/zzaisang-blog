---
title: "낙관적 락 재시도"
description: "JPA @Version 충돌 예외를 트랜잭션 밖에서 재시도해야 하는 이유와 재시도 횟수·백오프·부수 효과 처리 방법을 정리합니다."
pubDate: "2026-12-03T08:23:00+09:00"
category: "Spring"
tags: ["optimistic-lock", "jpa", "retry", "transaction", "concurrency", "spring"]
---
[재고 동시성 처리 방법](../inventory-concurrency-control/)에서 낙관적 락은 "충돌하면 다시 읽어서 재시도한다"로 짧게 넘어갔다. 막상 구현하면 재시도를 **어디에** 두느냐에서 자주 틀린다. 이 글은 `@Version` 충돌을 제대로 재시도하는 방법을 정리한다.

예시는 Spring Data JPA와 MySQL/MariaDB(InnoDB) 기준이다.

## 문제 상황

```kotlin
@Entity
class Coupon(
    @Id val id: Long,
    var remaining: Int,
    @Version var version: Long = 0,
)

@Service
class CouponService(private val couponRepository: CouponRepository) {

    @Transactional
    fun issue(couponId: Long) {
        repeat(3) {
            try {
                val coupon = couponRepository.findById(couponId).orElseThrow()
                coupon.remaining -= 1
                couponRepository.flush()
                return
            } catch (e: ObjectOptimisticLockingFailureException) {
                // 다시 시도
            }
        }
        throw IllegalStateException("쿠폰 발급 실패")
    }
}
```

재시도 세 번을 넣었으니 충돌 한두 번은 넘길 것 같다. 그런데 이 코드는 **두 번째 시도도 거의 항상 실패한다.**

이유는 두 가지다.

1. **같은 영속성 컨텍스트**: 두 번째 `findById`는 DB를 다시 읽지 않고 1차 캐시에 있는 엔티티를 돌려준다. version은 여전히 옛 값이다.
2. **rollback-only**: 충돌 예외가 리포지토리 프록시를 빠져나오는 순간 트랜잭션은 롤백 대상으로 표시된다. 예외를 잡고 정상 종료해도 커밋 시점에 `UnexpectedRollbackException`이 난다.

Spring Boot 3.5 + H2로 직접 돌려 봤다. 첫 읽기 직후 다른 트랜잭션이 같은 행을 고쳐 커밋하게 만들었다.

```text
[inside] attempt 1 version=0 -> ObjectOptimisticLockingFailureException
[inside] attempt 2 version=0 -> ObjectOptimisticLockingFailureException
[inside] attempt 3 version=0 -> ObjectOptimisticLockingFailureException
[inside] final: IllegalStateException: 쿠폰 발급 실패
```

세 번 모두 version 0을 읽었다. DB는 이미 1인데 1차 캐시의 값을 본 것이다. 예외를 잡고 메서드를 정상 종료하게 바꾸면 이번엔 커밋 시점에 `UnexpectedRollbackException`이 났다.

**재시도 단위는 트랜잭션 전체여야 한다.** 매 시도마다 새 트랜잭션, 새 영속성 컨텍스트에서 다시 읽어야 최신 version을 본다.

![재시도 루프가 트랜잭션 바깥에 있으면 시도마다 새 트랜잭션이 DB에서 최신 version을 다시 읽어 두 번째 시도에서 커밋된다](./img-1.svg)

## 방법 1. 재시도 전용 바깥 메서드

```kotlin
@Service
class CouponIssueFacade(private val couponService: CouponService) {

    fun issue(couponId: Long) {
        repeat(MAX_ATTEMPTS) { attempt ->
            try {
                couponService.issueOnce(couponId) // @Transactional, 한 번만 시도
                return
            } catch (e: ObjectOptimisticLockingFailureException) {
                Thread.sleep(backoffMillis(attempt))
            }
        }
        throw CouponIssueFailedException(couponId)
    }

    private fun backoffMillis(attempt: Int): Long =
        (50L shl attempt) + ThreadLocalRandom.current().nextLong(20) // 50, 100, 200ms + 지터

    companion object {
        private const val MAX_ATTEMPTS = 3
    }
}
```

- **다중 서버: 가능.** 충돌 판정은 DB의 `UPDATE … WHERE version = ?`가 한다.
- 장점: 흐름이 코드에 그대로 보인다. 라이브러리가 필요 없다.
- 단점: 재시도할 메서드마다 바깥 클래스가 생긴다.

같은 조건으로 돌리면 첫 시도는 version 0을 읽고 충돌하고, 두 번째 시도는 version 1을 읽어 커밋한다.

`issueOnce`를 **같은 클래스 안에서** 부르면 프록시를 거치지 않아 `@Transactional`이 적용되지 않는다. 그래서 다른 빈으로 분리했다. 전파 옵션은 기본값(REQUIRED)이면 충분하다. 바깥에 트랜잭션이 없기 때문이다. 바깥에 이미 트랜잭션이 있다면 이 구조 자체를 다시 봐야 한다([Spring 트랜잭션 전파 옵션 정리](../spring-transaction-propagation/)).

## 방법 2. TransactionTemplate

```kotlin
fun issue(couponId: Long) {
    repeat(MAX_ATTEMPTS) { attempt ->
        try {
            transactionTemplate.executeWithoutResult {
                val coupon = couponRepository.findById(couponId).orElseThrow()
                coupon.remaining -= 1
            }
            return
        } catch (e: ObjectOptimisticLockingFailureException) {
            Thread.sleep(backoffMillis(attempt))
        }
    }
    throw CouponIssueFailedException(couponId)
}
```

- **다중 서버: 가능.**
- 장점: 클래스를 나누지 않고 트랜잭션 경계를 코드로 직접 그린다.
- 단점: 선언적 `@Transactional`과 섞이면 경계가 어디인지 읽기 어려워진다.

## 방법 3. @Retryable

Spring Framework 7부터 `@Retryable`이 코어(`org.springframework.resilience.annotation`)에 들어왔다. 예전에 쓰던 spring-retry 프로젝트는 Framework 7로 대체됐다며 아카이브됐다.

```kotlin
@Configuration
@EnableResilientMethods
class ResilienceConfig

@Service
class CouponIssueFacade(private val couponService: CouponService) {

    @Retryable(
        includes = [ObjectOptimisticLockingFailureException::class],
        maxRetries = 2,   // 첫 시도 + 재시도 2번 = 최대 3번
        delay = 50,
        multiplier = 2.0,
        jitter = 10,
    )
    fun issue(couponId: Long) = couponService.issueOnce(couponId)
}
```

- **다중 서버: 가능.**
- 장점: 재시도 정책(횟수·백오프·지터)을 선언으로 모은다. 별도 의존성이 없다.
- 단점: `maxRetries`는 시도 횟수가 아니라 **재시도** 횟수다. spring-retry의 `maxAttempts`와 세는 방식이 다르다.

`@Retryable`과 `@Transactional`을 **같은 메서드에** 붙이면 어떻게 될까. `@EnableResilientMethods`의 기본 order는 `Ordered.LOWEST_PRECEDENCE - 1`이라 트랜잭션 어드바이스(`LOWEST_PRECEDENCE`)보다 바깥에 온다. Spring Boot 4.0.1에서 돌려 보니 시도마다 새 트랜잭션이 열렸고 두 번째 시도에서 version 1을 읽어 성공했다. 동작은 하지만 순서가 order 설정에 기대고 있으니, 읽는 사람이 헷갈리지 않게 방법 1처럼 빈을 나누는 편이 낫다.

## 재시도 정책에서 정할 것

- **횟수 상한**: 낙관적 락은 충돌이 드물다는 전제다. 3회 안팎에서도 실패하면 충돌이 잦은 것이고, 비관적 락이나 원자적 UPDATE로 바꿀 신호다([DB 락의 종류](../database-lock-types/)).
- **백오프 + 지터**: 바로 다시 시도하면 같이 충돌한 요청들이 또 같이 충돌한다. 대기 시간을 늘리고 무작위 폭을 섞는다.
- **부수 효과는 트랜잭션 안에 두지 않는다**: 재시도 안에서 메일 발송이나 외부 API 호출을 하면 시도 횟수만큼 나간다. 커밋 이후로 미루거나 아웃박스로 뺀다([트랜잭션 안의 외부 API 호출](../transactional-external-api-call/), [트랜잭셔널 아웃박스 패턴](../transactional-outbox-pattern/)).
- **최종 실패 응답**: 상한을 넘기면 사용자에게 "잠시 후 다시 시도" 같은 명확한 실패를 돌려준다. 409 Conflict가 자연스럽다.

## 정리

| 방법 | 트랜잭션 경계 | 추가 의존성 | 주의 |
|---|---|---|---|
| 트랜잭션 안 재시도 | 하나 | 없음 | **동작하지 않음** (1차 캐시, rollback-only) |
| 1. 바깥 메서드 | 시도마다 새로 | 없음 | 같은 클래스 호출 금지(프록시) |
| 2. TransactionTemplate | 시도마다 새로 | 없음 | 선언적 트랜잭션과 섞기 주의 |
| 3. @Retryable | 시도마다 새로 | 없음(Spring Framework 7+) | `maxRetries`는 재시도 횟수 |

실무에서는 **"재시도는 트랜잭션 바깥, 부수 효과는 커밋 이후"** 두 줄만 지키면 대부분의 함정을 피한다. 재시도가 자주 도는 것이 보이면 재시도를 늘릴 게 아니라 락 방식을 바꿀 때다.
