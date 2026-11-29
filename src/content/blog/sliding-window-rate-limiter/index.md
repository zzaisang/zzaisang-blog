---
title: "슬라이딩 윈도우 레이트 리미터"
description: "고정 윈도우의 경계 버스트 문제와 슬라이딩 윈도우 로그·카운터 방식의 동작과 트레이드오프를 Kotlin 예시로 정리합니다."
pubDate: "2026-11-30T08:25:05+09:00"
category: "CS"
tags: ["algorithm", "rate-limiter", "sliding-window", "kotlin", "redis"]
---
"분당 100회"라는 제한은 단순해 보인다. 그런데 분 단위로 카운터를 리셋하면 경계 시점에 200회가 통과한다. 이 글은 **고정 윈도우의 경계 문제**와, 이를 줄이는 **슬라이딩 윈도우 로그·카운터** 방식을 정리한다. [토큰 버킷 레이트 리미터](../token-bucket-rate-limiter/)와 비교하며 언제 무엇을 고를지까지 본다.

예시 코드는 Kotlin 기준이고, 단일 인스턴스 메모리 구현이다.

## 문제 상황

가장 쉬운 구현은 고정 윈도우(fixed window)다. 현재 분(minute)을 키로 카운터를 올리고, 한도를 넘으면 거절한다.

```kotlin
class FixedWindowLimiter(private val limit: Int) {
    private var currentWindow = 0L
    private var count = 0

    @Synchronized
    fun tryAcquire(nowMillis: Long): Boolean {
        val window = nowMillis / 60_000
        if (window != currentWindow) {
            currentWindow = window
            count = 0
        }
        if (count >= limit) return false
        count++
        return true
    }
}
```

0:59에 100회, 1:01에 100회가 오면 둘 다 통과한다. 두 요청 묶음이 서로 다른 윈도우에 속하기 때문이다. **2초 사이에 한도의 2배**가 들어온다. 리미터가 지키려던 하위 시스템(DB, 외부 API) 입장에서는 제한이 없던 것과 같다.

![고정 윈도우는 0:59와 1:01의 100건씩을 모두 통과시키고, 슬라이딩 카운터는 지금부터 60초 전까지의 창과 겹친 만큼만 이전 윈도우를 센다](./img-1.svg)

## 방법 1. 슬라이딩 윈도우 로그

요청 시각을 전부 기록하고, "지금부터 60초 전" 이후의 기록만 센다.

- **정확도: 정확.** 어느 60초 구간을 잘라도 한도를 넘지 않는다.
- 장점: 경계 버스트가 원천적으로 없다.
- 단점: 메모리가 요청 수에 비례한다. 한도가 크면(분당 10만) 부담이 크다.

```kotlin
class SlidingLogLimiter(
    private val limit: Int,
    private val windowMillis: Long,
) {
    private val log = ArrayDeque<Long>()

    @Synchronized
    fun tryAcquire(nowMillis: Long): Boolean {
        while (log.isNotEmpty() && log.first() <= nowMillis - windowMillis) {
            log.removeFirst()
        }
        if (log.size >= limit) return false
        log.addLast(nowMillis)
        return true
    }
}
```

같은 시나리오(0:59에 100회, 1:01에 100회)를 넣으면 100회만 통과한다. 1:01 시점에는 0:59의 100건이 아직 60초 안에 있기 때문이다.

Redis 로 옮기면 Sorted Set 에 score=시각으로 넣고 `ZREMRANGEBYSCORE` → `ZCARD` 로 같은 일을 한다.

## 방법 2. 슬라이딩 윈도우 카운터

고정 윈도우 카운터 두 개(이전·현재)만 두고, 현재 시점이 윈도우 안에서 얼마나 지났는지로 **이전 윈도우를 가중**한다.

추정치 = 이전 윈도우 카운트 × (1 − 경과 비율) + 현재 윈도우 카운트

예를 들어 1:15 시점이면 경과 비율은 0.25다. 이전 윈도우에 100건이 있었다면 그중 75건만 "아직 60초 안에 있다"고 본다. 현재 윈도우에는 25건까지 더 받을 수 있다.

- **정확도: 근사.** 이전 윈도우 요청이 고르게 분포했다고 가정한다.
- 장점: 메모리가 키당 정수 두 개다. 고정 윈도우와 비용이 거의 같다.
- 단점: 가정이 깨지면 한도를 넘는다. 이전 윈도우 요청이 끝에 몰려 있었다면 더 많이 허용한다.

```kotlin
class SlidingCounterLimiter(
    private val limit: Int,
    private val windowMillis: Long,
) {
    private var currentWindow = 0L
    private var currentCount = 0
    private var previousCount = 0

    @Synchronized
    fun tryAcquire(nowMillis: Long): Boolean {
        val window = nowMillis / windowMillis
        if (window != currentWindow) {
            previousCount = if (window == currentWindow + 1) currentCount else 0
            currentCount = 0
            currentWindow = window
        }
        val elapsedRatio = (nowMillis % windowMillis).toDouble() / windowMillis
        val estimated = previousCount * (1 - elapsedRatio) + currentCount
        if (estimated >= limit) return false
        currentCount++
        return true
    }
}
```

윈도우를 두 칸 이상 건너뛰면 이전 카운트를 0으로 둔다. 이 분기를 빠뜨리면 오래전 트래픽이 계속 가중치에 남는다.

같은 시나리오에서는 102회가 통과한다. 1:01 시점 추정치가 100 × 59/60 ≈ 98.3이라서 2건을 더 받는다. 고정 윈도우의 200회보다 훨씬 낫다.

다만 **최악의 경우는 따로 봐야 한다.** 이전 윈도우의 100건이 0:59.9에 몰리고, 이후 요청이 고르게 계속 들어오는 경우를 시뮬레이션하면 0:59.9부터 60초 구간에 200건이 들어간다. 1:59 무렵에는 이전 윈도우 가중치가 거의 0이라 현재 윈도우에 100건 가까이 받기 때문이다. 근사가 깨지는 분포가 분명히 있다.

실제 트래픽에서는 오차가 작다고 알려져 있다. Cloudflare 는 4억 건 요청을 분석해 잘못 허용·거절된 요청이 0.003%였다고 밝혔다(Cloudflare 블로그). 자사 트래픽 기준 수치이니 그대로 일반화하지는 않는 편이 좋다.

## 토큰 버킷과의 차이

| 항목 | 고정 윈도우 | 슬라이딩 로그 | 슬라이딩 카운터 | 토큰 버킷 |
|---|---|---|---|---|
| 경계 버스트 | 최대 2배 | 없음 | 보통 작음(최악은 2배 가까이) | 버킷 크기만큼 허용 |
| 메모리(키당) | 정수 1 | 요청 수 비례 | 정수 2 | 정수 1 + 시각 |
| 표현하는 규칙 | "분당 N회" | "어느 60초든 N회" | "어느 60초든 약 N회" | "평균 R/s, 순간 B회" |

토큰 버킷은 **버스트를 의도적으로 허용**하는 모델이다. 슬라이딩 윈도우는 **구간 합을 지키는** 모델이다. 외부 API 계약이 "분당 N회"라면 슬라이딩 윈도우가 계약과 직접 대응한다.

## 실무에서는

- 외부 벤더 API 한도를 지킬 때: 슬라이딩 로그를 쓰거나, 카운터를 쓰되 한도에 여유분을 둔다. 넘으면 벤더 쪽에서 요청을 거절하기 때문이다.
- 우리 API 를 보호할 때: 슬라이딩 카운터가 비용 대비 충분하다.
- 서버가 여러 대면 카운터를 Redis 로 옮기고, 읽기·증가를 Lua 스크립트 하나로 묶어 원자적으로 처리한다. 두 명령으로 나누면 경쟁 조건으로 한도를 넘는다.

## 정리

- 고정 윈도우는 경계에서 **한도의 2배**까지 통과시킨다.
- 슬라이딩 로그는 정확하지만 메모리가 요청 수에 비례한다.
- 슬라이딩 카운터는 정수 두 개로 **근사**한다. 최악 분포에서는 한도를 넘지만 대부분의 API 보호에는 충분하다.
- 버스트를 허용하고 싶으면 토큰 버킷, 구간 합을 정확히 지켜야 하면 슬라이딩 로그를 고른다.

## 참고

- [Cloudflare — How we built rate limiting capable of scaling to millions of domains](https://blog.cloudflare.com/counting-things-a-lot-of-different-things/)
- [Redis — ZREMRANGEBYSCORE](https://redis.io/docs/latest/commands/zremrangebyscore/)
