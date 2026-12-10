---
title: "지수 백오프와 지터"
description: "재시도 간격을 지수로 늘리는 백오프에 지터를 섞어야 하는 이유와 Full·Equal·Decorrelated 지터 구현을 정리합니다."
pubDate: "2026-12-11T08:36:49+09:00"
category: "CS"
tags: ["retry", "exponential-backoff", "jitter", "kotlin", "resilience"]
---
재시도는 간격을 늘려 가며 하라는 말은 많이 듣는다. 그런데 간격만 늘리면 **같은 시각에 실패한 요청들이 같은 시각에 다시 몰린다**. 이 글은 지수 백오프에 지터(jitter)를 섞는 이유와 세 가지 구현 방식을 정리한다.

예시 코드는 Kotlin 기준이다.

## 문제 상황

외부 결제 API가 잠깐 503을 낸다. 서버 여러 대가 동시에 실패하고, 모두 같은 규칙으로 재시도한다.

```kotlin
fun backoff(attempt: Int, baseMs: Long = 100, capMs: Long = 10_000): Long =
    minOf(capMs, baseMs * (1L shl attempt))
```

1차 재시도는 100ms 뒤, 2차는 200ms 뒤, 3차는 400ms 뒤다. 간격은 늘어난다. 하지만 **모든 클라이언트가 같은 계산을 하므로** 재시도는 여전히 같은 순간에 뭉쳐 도착한다. 막 살아난 서버가 이 묶음을 받고 다시 쓰러진다.

![지터가 없으면 8개 클라이언트의 재시도가 100ms·300ms·700ms에 매번 한 점으로 몰리고, Full Jitter를 쓰면 같은 구간 안에서 흩어진다](./img-1.svg)

간격을 늘리는 것만으로는 부하를 **시간 축으로 흩지 못한다**. 흩는 역할을 하는 것이 지터다. 아래 세 방식은 AWS Architecture Blog의 "Exponential Backoff And Jitter"(Marc Brooker)가 비교한 분류를 따른다.

## 방법 1. Full Jitter

0부터 지수 백오프 값 사이에서 균등하게 뽑는다.

```kotlin
import kotlin.random.Random

fun fullJitter(attempt: Int, baseMs: Long = 100, capMs: Long = 10_000): Long {
    val ceiling = minOf(capMs, baseMs * (1L shl attempt))
    return Random.nextLong(0, ceiling + 1)
}
```

- 장점: 재시도가 가장 넓게 퍼진다. 구현이 한 줄이다.
- 단점: 운이 나쁘면 0에 가까운 값이 나와 거의 바로 재시도한다.

## 방법 2. Equal Jitter

백오프 값의 절반은 고정으로 기다리고, 나머지 절반만 무작위로 뽑는다.

```kotlin
fun equalJitter(attempt: Int, baseMs: Long = 100, capMs: Long = 10_000): Long {
    val ceiling = minOf(capMs, baseMs * (1L shl attempt))
    val half = ceiling / 2
    return half + Random.nextLong(0, half + 1)
}
```

- 장점: 최소 대기 시간이 보장된다. "적어도 이만큼은 쉰다"가 필요할 때 맞다.
- 단점: 퍼지는 폭이 Full Jitter의 절반이다.

## 방법 3. Decorrelated Jitter

직전 대기 시간을 기준으로 다음 대기 시간을 뽑는다. 시도 횟수 대신 **이전 값**에 기대는 방식이다.

```kotlin
class DecorrelatedJitter(
    private val baseMs: Long = 100,
    private val capMs: Long = 10_000,
) {
    private var previousMs = baseMs

    fun next(): Long {
        val upper = maxOf(baseMs, previousMs * 3)
        previousMs = minOf(capMs, Random.nextLong(baseMs, upper + 1))
        return previousMs
    }
}
```

- 장점: 시도 횟수를 따로 세지 않아도 된다. 간격이 자연스럽게 커진다.
- 단점: 상태(`previousMs`)를 가지므로 요청마다 인스턴스를 새로 만들어야 한다. 공유하면 서로 다른 요청의 간격이 섞인다.

## 무엇을 재시도할 것인가

지터보다 먼저 정해야 하는 것이 있다. **재시도해도 되는 실패인가**다.

- 503, 429, 타임아웃처럼 일시적인 실패만 재시도한다. 400, 404는 다시 보내도 같다.
- 429에 `Retry-After` 헤더가 오면 계산한 값보다 그 값을 우선한다.
- 결제·발송처럼 부수 효과가 있는 요청은 멱등키 없이 재시도하지 않는다. 자세한 내용은 [아웃박스 패턴에서 외부 API 중복 호출 막기](../outbox-idempotency-and-reprocessing/)에 있다.
- 최대 시도 횟수와 전체 대기 상한(cap)을 둔다. 끝없는 재시도는 장애를 늘린다.

DB 충돌 재시도도 같은 원리다. [낙관적 락 재시도](../optimistic-lock-retry/)에서 백오프를 짧게 둔 것도 같은 행을 노리는 요청끼리 다시 부딪히지 않게 하려는 것이다.

## 정리

| 방식 | 대기 시간 | 퍼짐 | 상태 |
|---|---|---|---|
| 지터 없음 | `min(cap, base·2ⁿ)` | 없음 | 없음 |
| Full | `random(0, 백오프)` | 가장 넓음 | 없음 |
| Equal | `백오프/2 + random(0, 백오프/2)` | 중간 | 없음 |
| Decorrelated | `random(base, 이전·3)` | 넓음 | 직전 값 |

AWS 원문의 시뮬레이션 결론도 비슷하다. 지터 없는 지수 백오프는 일도 많고 시간도 오래 걸렸다. 지터 방식 중에서는 Equal이 가장 불리했고, Full과 Decorrelated는 우열이 뚜렷하지 않았다.

실무에서는 특별한 이유가 없으면 **Full Jitter**로 시작한다. 최소 대기가 꼭 필요하면 Equal, 시도 횟수를 넘기기 어려운 구조면 Decorrelated를 고른다. 면접에서는 "지수 백오프만으로는 동시 재시도가 흩어지지 않는다"를 설명할 수 있으면 된다.

## 참고

- [Exponential Backoff And Jitter](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/) — AWS Architecture Blog, Marc Brooker
