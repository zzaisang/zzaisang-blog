---
title: "해시드 타이밍 휠"
description: "수많은 타임아웃을 O(1)로 등록·만료시키는 해시드 타이밍 휠의 구조와 Kotlin 구현, 우선순위 큐와의 차이를 정리합니다."
pubDate: "2026-11-29T17:23:45+09:00"
category: "CS"
tags: ["algorithm", "timing-wheel", "timeout", "scheduler", "kotlin"]
---
연결 유휴 타임아웃, 요청 타임아웃, 미결제 주문 자동 취소처럼 "N초 뒤에 무언가를 하라"는 작업은 서버 안에서 아주 많이 생긴다. 대부분은 실행되기 전에 취소된다. 이런 타이머가 수만 개로 늘면 등록·취소 비용이 그대로 CPU 로 돌아온다. 이 글은 이 문제를 O(1)로 푸는 **해시드 타이밍 휠**(hashed timing wheel)을 정리한다.

예시 코드는 Kotlin 기준이다.

## 문제 상황

가장 먼저 떠오르는 방법은 만료 시각 순으로 정렬된 우선순위 큐다. JDK 의 `ScheduledThreadPoolExecutor`, `DelayQueue` 도 내부적으로 힙을 쓴다.

```kotlin
val scheduler = Executors.newSingleThreadScheduledExecutor()
val future = scheduler.schedule({ closeIdleConnection(id) }, 30, TimeUnit.SECONDS)
// 요청이 오면 타임아웃 취소 후 다시 등록
future.cancel(false)
```

힙은 등록이 O(log n)이다. 취소도 공짜가 아니다. `ScheduledThreadPoolExecutor` 는 `setRemoveOnCancelPolicy(true)` 를 켜지 않으면 취소된 작업이 만료 시각까지 큐에 남는다. 켜면 취소할 때마다 힙에서 꺼내는 O(log n) 작업이 생긴다. 요청마다 타임아웃을 걸었다 푸는 서버라면 **타이머 조작이 요청 수만큼** 일어난다.

필요한 것은 두 가지다.

- 등록·취소가 타이머 개수와 무관하게 싸야 한다.
- 만료 시각은 밀리초 단위로 정확할 필요가 없다. 타임아웃은 보통 "대략 30초"면 된다.

## 방법 1. 우선순위 큐(힙)

- **등록: O(log n), 만료 처리: O(log n)**
- 장점: 정확한 시각에 실행된다. JDK 기본 제공이라 따로 만들 것이 없다.
- 단점: 타이머가 많고 취소가 잦으면 비용이 커진다. 큐에 하나의 락이 걸려 경합이 생긴다.

타이머가 수백 개 수준이면 이걸로 충분하다. 문제는 개수가 커질 때다.

## 방법 2. 해시드 타이밍 휠

시계 문자판을 떠올리면 된다. 크기 W 짜리 원형 배열(버킷)을 두고, 커서가 tick 마다 한 칸씩 돈다.

![버킷 8칸 휠에서 3 tick 작업은 3번 버킷에, 10 tick 작업은 rounds 1로 2번 버킷에 들어가고, 커서가 3번에 닿을 때와 한 바퀴 돌아 2번에 다시 닿을 때 각각 실행된다](./img-1.svg)

- 지연 시간을 tick 수 `t` 로 바꾼다.
- 작업을 `(커서 + t) % W` 번 버킷에 넣는다. **등록은 배열 인덱스 계산 한 번**이다.
- W 보다 긴 지연은 몇 바퀴를 더 돌아야 하는지 `rounds` 로 기록한다.
- tick 마다 커서가 가리키는 버킷만 본다. `rounds == 0` 이면 실행, 아니면 1 줄인다.

```kotlin
class TimingWheel(private val tickMs: Long, private val wheelSize: Int) {
    private class Task(var rounds: Long, val action: () -> Unit)

    private val buckets = Array(wheelSize) { mutableListOf<Task>() }
    private var cursor = 0

    fun schedule(delayMs: Long, action: () -> Unit) {
        require(delayMs >= 0) { "delayMs must be >= 0" }
        val ticks = maxOf(1L, (delayMs + tickMs - 1) / tickMs) // 올림, 최소 1 tick
        val index = ((cursor + ticks) % wheelSize).toInt()
        val rounds = (ticks - 1) / wheelSize
        buckets[index].add(Task(rounds, action))
    }

    // 실제로는 tickMs 마다 전용 스레드가 호출한다.
    fun tick() {
        cursor = (cursor + 1) % wheelSize
        val bucket = buckets[cursor]
        val due = bucket.filter { it.rounds == 0L }
        bucket.removeAll { it.rounds == 0L }
        bucket.forEach { it.rounds-- }
        due.forEach { it.action() } // 실행 중 새 schedule 이 들어와도 안전하도록 마지막에 실행
    }
}

fun main() {
    val wheel = TimingWheel(tickMs = 100, wheelSize = 8)
    val fired = mutableListOf<Pair<String, Int>>()
    var now = 0
    wheel.schedule(300) { fired += "short" to now }   // 3 tick
    wheel.schedule(1_000) { fired += "long" to now }  // 10 tick, 한 바퀴 더
    repeat(12) { now++; wheel.tick() }
    check(fired == listOf("short" to 3, "long" to 10)) { fired.toString() }
    println("ok")
}
```

`rounds` 계산이 핵심이다. 버킷에 처음 닿는 데 `((t - 1) % W) + 1` tick, 그 뒤 `rounds` 바퀴를 더 돌면 합이 정확히 `t` tick 이 된다.

- **등록: O(1), tick 처리: 해당 버킷 크기만큼**
- 장점: 타이머 개수와 무관하게 등록이 싸다. 취소는 작업에 취소 표시만 하고 다음 tick 때 버리면 된다(Netty `HashedWheelTimer` 도 취소된 작업을 따로 모아 두었다가 tick 마다 버킷에서 뺀다).
- 단점: **정확도가 tick 단위**다. 100ms tick 이면 최대 100ms 늦게 실행된다. 긴 지연이 많으면 한 버킷에 `rounds` 만 줄이고 지나가는 작업이 쌓인다.

Netty 의 `HashedWheelTimer` 가 이 구조이고, 기본값은 tick 100ms, 버킷 512칸이다. 이 원리는 Varghese·Lauck 의 1987년 논문 "Hashed and Hierarchical Timing Wheels" 에서 나왔다.

위 코드는 원리를 보이기 위한 단일 스레드 버전이다. 다른 스레드에서 `schedule` 을 부르려면 Netty 처럼 등록 요청을 큐에 넣고 tick 스레드가 꺼내 버킷에 넣는 식으로 동기화해야 한다.

## 방법 3. 계층형 타이밍 휠

단점 중 "긴 지연이 한 버킷에 쌓인다"를 푸는 방법이다. 시계의 초침·분침·시침처럼 휠을 여러 층으로 둔다.

- 1층: 1ms × 20칸, 2층: 20ms × 20칸, 3층: 400ms × 20칸 …
- 긴 지연은 위층에 넣고, 위층 버킷이 만료되면 그 안의 작업을 아래층으로 다시 나눠 넣는다(overflow → 재배치).
- `rounds` 를 돌며 확인하는 비용이 없어진다.

Kafka 는 조건이 채워지기를 기다리는 지연 요청(purgatory)의 타임아웃에 이 계층형 휠을 쓴다. 기본 1층이 1ms × 20칸이다(Confluent 블로그 "Apache Kafka, Purgatory, and Hierarchical Timing Wheels").

- 장점: 아주 긴 지연과 짧은 지연이 섞여도 효율이 유지된다.
- 단점: 구현이 복잡하다. 단일 휠로 충분한 경우가 많다.

## 실무에서는

- **애플리케이션 코드에서 직접 만들 일은 드물다.** 대부분 Netty, Kafka, 각종 커넥션 풀 안에 이미 들어 있다. 알아 둘 것은 "이 타이머는 tick 단위로 늦을 수 있다"는 성질이다.
- 타임아웃 값이 tick 보다 짧으면 의미가 없다. 50ms 타임아웃을 100ms tick 휠에 걸면 오차(최대 tick 하나)가 타임아웃 값보다 커진다.
- 서버가 여러 대이고 "30분 뒤 미결제 주문 취소"처럼 **재시작해도 살아남아야 하는 작업**이라면 메모리 타이머가 아니라 DB 의 만료 시각 컬럼 + 주기 스캔이 맞다. 타이밍 휠은 프로세스 메모리 안의 짧은 타이머용이다.
- 면접에서는 "왜 힙이 아니라 휠인가"에 **등록 O(1) 대신 정확도를 tick 단위로 포기한다**는 트레이드오프로 답하는 것이 핵심이다.

## 정리

| 방식 | 등록 | 정확도 | 적합한 경우 |
|---|---|---|---|
| 우선순위 큐 | O(log n) | 정확 | 타이머 수백 개, 정확한 시각이 필요할 때 |
| 해시드 타이밍 휠 | O(1) | tick 단위 | 짧은 타임아웃이 대량으로 생기고 자주 취소될 때 |
| 계층형 타이밍 휠 | O(1) | tick 단위 | 짧은 지연과 긴 지연이 섞여 대량으로 생길 때 |

## 참고

- [Varghese, Lauck — Hashed and Hierarchical Timing Wheels (SOSP 1987)](https://www.cs.columbia.edu/~nahum/w6998/papers/sosp87-timing-wheels.pdf)
- [Netty HashedWheelTimer API 문서](https://netty.io/4.1/api/io/netty/util/HashedWheelTimer.html)
- [Confluent — Apache Kafka, Purgatory, and Hierarchical Timing Wheels](https://www.confluent.io/blog/apache-kafka-purgatory-hierarchical-timing-wheels/)
- [ScheduledThreadPoolExecutor Javadoc](https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/concurrent/ScheduledThreadPoolExecutor.html)
