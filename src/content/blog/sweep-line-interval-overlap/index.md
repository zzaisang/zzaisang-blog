---
title: "스위프 라인으로 구간 겹침 계산"
description: "예약 충돌 검사와 최대 동시 접속 수를 스위프 라인 알고리즘으로 O(n log n)에 계산하는 방법을 정리합니다."
pubDate: "2026-12-17T09:01:51+09:00"
category: "CS"
tags: ["algorithm", "sweep-line", "interval", "kotlin", "reservation"]
---

회의실 예약, 상담 슬롯, 장비 대여처럼 **시간 구간**을 다루는 기능은 결국 같은 질문을 만난다. "이 구간들이 겹치나?", "가장 많이 겹친 순간은 몇 개인가?". 구간을 둘씩 다 비교하면 O(n²)이라 데이터가 늘면 바로 느려진다.

이 글은 이 문제를 **스위프 라인**(sweep line)으로 O(n log n)에 푸는 방법을 정리한다. 예시는 Kotlin 기준이다.

## 문제 상황

하루 동안의 접속 세션 기록이 있다. 운영팀은 "오늘 최대 동시 접속 수"를 알고 싶다.

```kotlin
data class Session(val start: Long, val end: Long) // [start, end) 반열린 구간

fun maxConcurrentNaive(sessions: List<Session>): Int {
    var max = 0
    for (a in sessions) {
        val overlapping = sessions.count { b -> b.start <= a.start && a.start < b.end }
        max = maxOf(max, overlapping)
    }
    return max
}
```

답은 맞다. 최대 겹침은 항상 어떤 구간의 시작 시점에서 생기기 때문이다. 하지만 세션이 10만 개면 비교가 100억 번이다. 데이터가 10배 늘면 시간은 100배 늘어난다.

## 구간 겹침의 기본 조건

먼저 두 구간이 겹치는 조건을 정확히 해 둔다. 반열린 구간 `[s1, e1)`, `[s2, e2)`에서

```text
겹친다  ⇔  s1 < e2 && s2 < e1
```

**반열린 구간**을 쓰면 10:00~11:00 예약과 11:00~12:00 예약은 겹치지 않는다. 실무 예약 시스템이 원하는 동작이 대부분 이것이다. 닫힌 구간 `[s, e]`로 저장하면 경계에서 충돌이 나거나, 끝 시각을 10:59:59로 저장하는 꼼수가 생긴다.

## 방법 1. 이벤트 정렬 스위프

구간 하나를 이벤트 두 개로 쪼갠다. 시작은 +1, 끝은 -1이다. 이벤트를 시간순으로 정렬하고 왼쪽부터 훑으며 카운터를 더한다. 카운터의 최댓값이 최대 동시 수다.

![구간 A~D를 세로선이 왼쪽부터 훑으며 시작마다 +1, 끝마다 −1을 더하면 시각 5에서 최대 동시 수 3이 나온다](./img-1.svg)

```kotlin
fun maxConcurrent(sessions: List<Session>): Int {
    val events = ArrayList<Pair<Long, Int>>(sessions.size * 2)
    for (s in sessions) {
        events += s.start to +1
        events += s.end to -1
    }
    // 같은 시각이면 끝(-1)을 먼저 처리한다: [start, end) 반열린 구간
    events.sortWith(compareBy<Pair<Long, Int>> { it.first }.thenBy { it.second })

    var current = 0
    var max = 0
    for ((_, delta) in events) {
        current += delta
        max = maxOf(max, current)
    }
    return max
}
```

- **시간 복잡도**: 정렬 O(n log n) + 훑기 O(n)
- 장점: 구현이 짧다. 메모리는 이벤트 2n개.
- 단점: "몇 개"만 알려 준다. "어느 세션들이" 겹쳤는지는 따로 기록해야 한다.

핵심은 **같은 시각의 정렬 순서**다. 끝을 먼저 처리하지 않으면 11:00에 끝나는 세션과 11:00에 시작하는 세션이 한 순간 겹친 것으로 세어진다. 정렬 키 하나가 반열린 구간의 의미를 결정한다.

## 방법 2. 새 예약이 기존 예약과 겹치는지 검사

예약 하나를 추가할 때는 전체를 다시 훑을 필요가 없다. 기존 예약을 시작 시각으로 정렬해 두면, 이진 탐색으로 앞뒤 이웃만 보면 된다. 한 자원의 예약끼리는 서로 겹치지 않는다는 불변식이 있기 때문이다.

```kotlin
import java.util.TreeMap

class RoomSchedule {
    private val byStart = TreeMap<Long, Long>() // start -> end

    fun tryBook(start: Long, end: Long): Boolean {
        require(start < end)
        val prev = byStart.floorEntry(start)        // 시작이 start 이하인 직전 예약
        if (prev != null && prev.value > start) return false
        val next = byStart.ceilingEntry(start)      // 시작이 start 이상인 다음 예약
        if (next != null && next.key < end) return false
        byStart[start] = end
        return true
    }
}
```

- **시간 복잡도**: 검사·삽입 모두 O(log n)
- 장점: 예약이 들어올 때마다 바로 판정한다.
- 단점: 메모리 안의 자료구조라 **다중 서버: 불가**. 서버가 여러 대면 판정은 DB에서 해야 한다.

## 방법 3. 차이 배열(시간 칸이 고정일 때)

시간이 30분 슬롯처럼 정해진 칸이면 정렬조차 필요 없다. 칸 개수 크기의 배열에 시작 칸 +1, 끝 칸 -1을 적고 누적합을 구한다.

```kotlin
fun loadPerSlot(bookings: List<IntRange>, slotCount: Int): IntArray {
    val diff = IntArray(slotCount + 1)
    for (b in bookings) {           // b = 시작 슬롯..끝 슬롯(포함)
        diff[b.first] += 1
        diff[b.last + 1] -= 1
    }
    val load = IntArray(slotCount)
    var running = 0
    for (i in 0 until slotCount) {
        running += diff[i]
        load[i] = running
    }
    return load
}
```

- **시간 복잡도**: O(n + 슬롯 수)
- 장점: 슬롯별 부하가 한 번에 나온다. 히트맵·대시보드에 바로 쓴다.
- 단점: 시간이 연속값(밀리초)이면 칸이 너무 많아 쓸 수 없다.

## 실무에서는

- **집계·리포트**(최대 동시 접속, 시간대별 부하)는 방법 1이나 3으로 배치에서 계산한다.
- **예약 충돌 방지**는 애플리케이션 메모리만 믿으면 안 된다. 서버 두 대가 동시에 같은 시간을 예약하면 둘 다 "비어 있음"을 본다. 최종 판정은 DB 제약이나 락으로 해야 한다([재고 동시성 처리 방법](../inventory-concurrency-control/)과 같은 문제다). PostgreSQL이면 `tstzrange`와 배제 제약(`EXCLUDE USING gist`)으로 겹치는 행 삽입 자체를 막을 수 있다. 회의실 ID 같은 일반 컬럼의 같음 조건까지 함께 걸려면 `btree_gist` 확장이 필요하다.
- 겹침 조건은 어디서든 `s1 < e2 && s2 < e1` 하나로 통일한다. SQL 쿼리, Kotlin 코드, 테스트가 경계 처리를 다르게 하면 버그가 경계 시각에서만 나서 찾기 어렵다.

## 정리

| 방법 | 언제 | 복잡도 | 다중 서버 |
|---|---|---|---|
| 이벤트 정렬 스위프 | 최대 동시 수, 겹친 구간 찾기 | O(n log n) | 배치라면 무관 |
| 정렬 맵 + 이웃 검사 | 예약 하나씩 추가 | O(log n) / 건 | 불가 (DB 판정 필요) |
| 차이 배열 | 시간 칸이 고정 | O(n + 칸 수) | 배치라면 무관 |

**구간을 이벤트로 쪼개고, 같은 시각의 순서를 정하는 것**이 스위프 라인의 전부다. 면접에서는 "왜 끝 이벤트를 먼저 처리하나"를 설명할 수 있는지가 핵심이다.
