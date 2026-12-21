---
title: "링 버퍼"
description: "고정 크기 배열을 원형으로 돌려 최근 N개 결과를 집계하는 링 버퍼와, 서킷 브레이커 실패율 계산에 쓰는 방법을 정리합니다."
pubDate: "2026-12-22T08:52:44+09:00"
category: "CS"
tags: ["ring-buffer", "circular-buffer", "circuit-breaker", "sliding-window", "kotlin"]
---

"최근 100번 호출 중 실패가 몇 번인가"를 계속 계산해야 할 때가 있다. 호출마다 리스트에 넣고 오래된 것을 빼면 메모리와 시간이 낭비된다. 이 글은 고정 크기 배열 하나로 이 문제를 푸는 **링 버퍼**를 정리하고, 서킷 브레이커의 실패율 계산에 붙여 본다.

## 문제 상황

외부 결제 API 를 호출하는 서비스가 있다. 실패가 늘면 호출을 잠시 끊고 싶다. 기준은 "최근 N번 호출의 실패율"이다.

```kotlin
val results = mutableListOf<Boolean>()

fun record(success: Boolean) {
    results.add(success)
    if (results.size > 100) results.removeAt(0) // 매번 앞쪽 원소를 당긴다
}

fun failureRate(): Double = results.count { !it }.toDouble() / results.size
```

문제는 두 가지다.

- `removeAt(0)` 은 배열을 한 칸씩 당기므로 **O(N)** 이다.
- `failureRate()` 도 매번 전체를 세므로 **O(N)** 이다.

호출이 많은 경로에서 이 비용은 그대로 쌓인다.

## 링 버퍼란

크기가 고정된 배열에 **쓰기 위치(head)** 하나를 둔다. 새 값은 head 자리에 쓰고, head 는 한 칸 앞으로 간다. 끝에 닿으면 0으로 돌아간다. 배열이 가득 차면 **가장 오래된 값이 자연스럽게 덮어써진다**.

- 추가: O(1)
- 메모리: 크기 N 고정
- 오래된 값 제거: 따로 할 일 없음(덮어쓰기)

![크기 5 링 버퍼가 가득 찬 뒤에는 head 가 한 칸씩 돌며 가장 오래된 값을 덮어쓰고, 덮어쓴 값이 밀려난다](./img-1.svg)

## 방법 1. 원소만 담는 링 버퍼

```kotlin
class RingBuffer<T>(private val capacity: Int) {
    private val items = arrayOfNulls<Any>(capacity)
    private var head = 0
    var size = 0
        private set

    fun add(item: T): T? {
        @Suppress("UNCHECKED_CAST")
        val evicted = if (size == capacity) items[head] as T else null
        items[head] = item
        head = (head + 1) % capacity
        if (size < capacity) size++
        return evicted
    }
}
```

`add` 가 밀려난 값을 돌려준다는 점이 핵심이다. 밀려난 값을 알면 **집계값을 통째로 다시 세지 않고 증감만** 할 수 있다.

## 방법 2. 실패 수를 함께 들고 있는 윈도우

```kotlin
class FailureRateWindow(private val size: Int) {
    private val buffer = RingBuffer<Boolean>(size)
    private var failures = 0

    @Synchronized
    fun record(success: Boolean) {
        val evicted = buffer.add(success)
        if (!success) failures++
        if (evicted == false) failures--
    }

    @Synchronized
    fun failureRate(): Double? =
        if (buffer.size < size) null // 표본이 덜 찼으면 판단하지 않는다
        else failures.toDouble() / size
}
```

- 기록: O(1)
- 실패율 조회: O(1)
- **표본이 덜 찼을 때는 판단하지 않는다.** 첫 호출 하나가 실패했다고 실패율 100%로 회로를 여는 일을 막는다.

서킷 브레이커는 이 값을 임계치와 비교한다.

```kotlin
class SimpleCircuitBreaker(
    private val window: FailureRateWindow,
    private val threshold: Double, // 예: 0.5
) {
    fun shouldOpen(): Boolean = (window.failureRate() ?: 0.0) >= threshold
}
```

## 실제 라이브러리와의 관계

Resilience4j 의 서킷 브레이커는 횟수 기반(COUNT_BASED) 슬라이딩 윈도우를 고정 크기 원형 배열로 구현하고, 집계값을 증감으로 갱신한다(Resilience4j 공식 문서). 위 코드는 그 아이디어를 가장 작게 줄인 것이다. 실무에서는 직접 만들기보다 라이브러리를 쓰고, **윈도우 크기와 최소 호출 수(minimumNumberOfCalls)가 무엇을 뜻하는지** 이해하는 데 이 구조가 도움이 된다.

시간 단위 집계(최근 60초)가 필요하면 원소 대신 **초 단위 버킷**을 링에 담는다. 레이트 리미터의 슬라이딩 윈도우와 같은 발상이다([슬라이딩 윈도우 레이트 리미터](../sliding-window-rate-limiter/)).

## 주의할 점

- **동시성**: 위 코드는 `@Synchronized` 로 단순하게 막았다. 호출량이 매우 많으면 락 경합이 생긴다. 그때는 스레드별 버퍼나 lock-free 구조를 검토한다.
- **크기 선택**: 너무 작으면 일시적 실패에 회로가 열리고, 너무 크면 장애를 늦게 감지한다.
- **덮어쓰기 의도**: 링 버퍼는 오래된 값을 잃어도 되는 곳에만 쓴다. 로그·이벤트처럼 유실되면 안 되는 데이터에는 맞지 않는다.

## 정리

| 구현 | 추가 | 실패율 조회 | 메모리 |
| --- | --- | --- | --- |
| 리스트 + removeAt(0) | O(N) | O(N) | N |
| 링 버퍼 + 실패 수 증감 | O(1) | O(1) | N 고정 |

**링 버퍼는 "최근 N개"를 상수 시간과 고정 메모리로 다루는 구조다.** 서킷 브레이커, 지연 시간 표본, 최근 로그 보관처럼 "오래된 것은 버려도 되는" 집계에 쓴다. 실패 시 재시도 간격은 [지수 백오프와 지터](../exponential-backoff-jitter/)와 함께 보면 좋다.

## 참고

- [Resilience4j — CircuitBreaker](https://resilience4j.readme.io/docs/circuitbreaker)
