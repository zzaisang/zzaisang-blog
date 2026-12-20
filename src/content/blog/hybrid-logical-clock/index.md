---
title: "하이브리드 논리 시계"
description: "서버 시계가 어긋나도 인과 순서를 지키는 타임스탬프를 만드는 하이브리드 논리 시계(HLC)의 원리와 Kotlin 구현을 정리합니다."
pubDate: "2026-12-20T23:12:57+09:00"
category: "CS"
tags: ["hybrid-logical-clock", "clock-skew", "distributed-systems", "event-ordering", "kotlin"]
---
여러 서버가 만든 이벤트를 시간순으로 정렬하면 가끔 원인보다 결과가 먼저 찍힌다. 서버마다 벽시계가 조금씩 어긋나기 때문이다. 이 글은 벽시계와 비슷한 값을 유지하면서도 인과 순서를 지키는 **하이브리드 논리 시계**(Hybrid Logical Clock, HLC)를 정리한다.

## 문제 상황

주문 서버 A 가 `주문 생성` 이벤트를 만들고, 결제 서버 B 가 그 이벤트를 받아 `결제 완료` 이벤트를 만든다. 각 서버는 `System.currentTimeMillis()` 로 시각을 찍는다.

```text
서버 A 시계: 10:00:00.120  → 주문 생성 (ts=120)
서버 B 시계: 10:00:00.080  → 결제 완료 (ts=80)   // B 시계가 50ms 느림
```

B 는 A 의 이벤트를 **받은 뒤에** 결제를 처리했다. 그런데 타임스탬프로 정렬하면 결제가 주문보다 앞선다. NTP 로 맞춰도 수 ms 단위 차이는 남고, 시계가 뒤로 보정되는 순간도 있다.

![서버 B 시계가 50ms 느리면 벽시계 정렬은 결제를 주문 앞에 두지만, HLC 는 받은 값 120 까지 끌어올려 (120, 1) 을 찍으므로 순서가 지켜진다](./img-1.svg)

같은 주문의 이벤트가 큐에서 뒤바뀌는 문제는 [아웃박스 이벤트 순서 보장](../outbox-event-ordering/)에서 다뤘다. 이 글은 그보다 앞 단계, **타임스탬프 자체가 거꾸로 찍히는 문제**를 본다.

선택지는 셋이다.

- 벽시계: 사람이 읽기 좋다. 인과 순서는 보장하지 않는다.
- 램포트 시계: 인과 순서는 지킨다. 값이 실제 시각과 무관한 정수라 "몇 시쯤 일어났나"를 알 수 없다.
- HLC: 둘을 합친다. **벽시계에 가까운 값**이면서 **인과 순서를 지킨다**.

## 방법 1. HLC 의 구조

HLC 타임스탬프는 두 칸이다.

- `l`(logical wall time): 지금까지 본 가장 큰 물리 시각
- `c`(counter): `l` 이 같을 때 순서를 가르는 카운터

비교는 `l` 먼저, 같으면 `c` 로 한다. 규칙은 두 가지뿐이다.

**로컬 이벤트·송신 시**

```text
l' = max(l, now)
c' = (l' == l) ? c + 1 : 0
```

**수신 시** (상대 타임스탬프 `(lm, cm)`)

```text
l' = max(l, lm, now)
c' = 경우에 따라
     l' == l == lm → max(c, cm) + 1
     l' == l       → c + 1
     l' == lm      → cm + 1
     그 외(now 가 가장 큼) → 0
```

핵심은 수신 시 `l` 을 **상대 값까지 끌어올린다**는 점이다. 그래서 받은 이벤트보다 늦은 타임스탬프가 항상 나온다.

- 다중 서버: 가능 (메시지에 타임스탬프를 실어 보내면 된다)
- 장점: 벽시계와 차이가 시계 오차 범위 안에 머문다. 64비트 하나에 담을 수 있다.
- 단점: 메시지로 이어지지 않은 두 이벤트의 순서는 여전히 벽시계 수준이다. 동시성 판별(누가 먼저인지 모름)은 벡터 시계가 필요하다.

## 방법 2. Kotlin 구현

```kotlin
data class HlcTimestamp(val wallTime: Long, val counter: Int) : Comparable<HlcTimestamp> {
    override fun compareTo(other: HlcTimestamp): Int =
        compareValuesBy(this, other, { it.wallTime }, { it.counter })
}

class HybridLogicalClock(
    private val physicalClock: () -> Long = System::currentTimeMillis,
) {
    private var last = HlcTimestamp(0, 0)

    @Synchronized
    fun now(): HlcTimestamp {
        val physical = physicalClock()
        last = if (physical > last.wallTime) {
            HlcTimestamp(physical, 0)
        } else {
            HlcTimestamp(last.wallTime, last.counter + 1)
        }
        return last
    }

    @Synchronized
    fun receive(remote: HlcTimestamp): HlcTimestamp {
        val physical = physicalClock()
        val wallTime = maxOf(last.wallTime, remote.wallTime, physical)
        val counter = when {
            wallTime == last.wallTime && wallTime == remote.wallTime ->
                maxOf(last.counter, remote.counter) + 1
            wallTime == last.wallTime -> last.counter + 1
            wallTime == remote.wallTime -> remote.counter + 1
            else -> 0
        }
        last = HlcTimestamp(wallTime, counter)
        return last
    }
}
```

`physicalClock` 를 주입받게 한 이유는 테스트다. 시계를 역행시키거나 상대 시각을 미래로 넣어 보면 규칙이 그대로 드러난다. 물리 시각을 바꿔 가며 Kotlin 스크립트로 돌려 본 결과다.

```text
B 물리 시각 80 에서 (120, 0) 수신 → (120, 1)
B 시계가 70 으로 역행한 뒤 now()  → (120, 2)   // 뒤로 가지 않는다
B 시계가 200 으로 진행한 뒤 now() → (200, 0)   // 다시 물리 시각을 따라간다
B 가 (500, 3) 수신              → (500, 4)
그다음 now() (물리 시각 200)     → (500, 5)   // 미래 값에 끌려간 채로 남는다
```

마지막 두 줄이 방법 3의 "오차 상한"이 필요한 이유다.

앞의 예시에 적용하면 이렇다. B 는 A 의 `(120, 0)` 을 받는다. B 의 물리 시각은 80 이지만 `l' = max(…, 120, 80) = 120`, `c' = 1`. 결제 완료는 `(120, 1)` 이 되어 주문 생성 `(120, 0)` 뒤에 정렬된다.

## 방법 3. 저장과 전파

- **64비트 하나로 묶기**: 상위 48비트에 ms 시각, 하위 16비트에 카운터. `BIGINT` 컬럼 하나로 정렬·인덱스가 된다.
- **전파**: 이벤트 페이로드나 HTTP 헤더에 타임스탬프를 싣고, 받는 쪽은 처리 전에 `receive()` 를 호출한다.
- **오차 상한 두기**: 상대 시각이 내 물리 시각보다 지나치게 크면(예: 설정한 최대 허용 오차 초과) 받아들이지 말고 경고한다. 시계가 크게 틀린 서버 하나가 전체 `l` 을 미래로 끌고 가는 것을 막는다.

- 다중 서버: 가능
- 장점: 기존 `created_at` 정렬 자리를 거의 그대로 대체한다.
- 단점: 모든 송수신 경로에서 `receive()` 를 빠뜨리지 않아야 한다. 빠진 경로는 벽시계와 같아진다.

## 실무에서는

- 이벤트를 **한 DB 에 쌓고 그 DB 의 시퀀스로 정렬**할 수 있으면 HLC 가 필요 없다. 시퀀스가 더 단순하다.
- HLC 가 필요한 건 여러 서비스·리전이 각자 타임스탬프를 찍고, 나중에 합쳐 정렬하거나 "이 시점 이전" 스냅숏을 읽어야 할 때다.
- 순서 보장이 필요한 범위(같은 주문, 같은 사용자)가 좁다면 그 키 단위 버전 번호로 충분한 경우가 많다.

## 정리

| 방식 | 인과 순서 | 실제 시각과 근접 | 크기 |
|---|---|---|---|
| 벽시계 | 보장 안 함 | 그대로 | 64비트 |
| 램포트 시계 | 보장 | 무관 | 64비트 |
| HLC | 보장 | 오차 범위 안 | 64비트(시각+카운터) |
| 벡터 시계 | 보장 + 동시성 판별 | 무관 | 노드 수에 비례 |

면접에서는 "왜 NTP 로 충분하지 않은가"와 "수신 시 `l` 을 max 로 끌어올리는 이유"가 핵심이다.

## 참고

- Kulkarni 외, [Logical Physical Clocks and Consistent Snapshots in Globally Distributed Databases](https://cse.buffalo.edu/tech-reports/2014-04.pdf) (2014)
