---
title: "Space-Saving Top-K"
description: "고정된 카운터 k개로 스트림에서 가장 자주 나온 키를 찾는 Space-Saving 알고리즘의 동작과 오차 범위를 정리합니다."
pubDate: "2026-12-02T08:31:46+09:00"
category: "CS"
tags: ["top-k", "heavy-hitters", "space-saving", "streaming", "kotlin", "algorithm"]
---

"오늘 가장 많이 호출한 사용자 10명"이나 "가장 많이 본 상품 20개"를 실시간으로 알고 싶을 때가 있다. 키마다 카운터를 두고 정렬하면 정확하지만, 키 종류가 많으면 메모리가 계속 늘어난다. 이 글은 카운터 k개만으로 자주 나온 키를 골라내는 **Space-Saving** 알고리즘을 정리한다.

예시 코드는 Kotlin이다.

## 문제 상황

```kotlin
val counts = HashMap<String, Long>()

fun record(key: String) = counts.merge(key, 1L, Long::plus)

fun top(k: Int) = counts.entries.sortedByDescending { it.value }.take(k)
```

키가 사용자 ID나 IP라면 맵 크기는 키 종류 수만큼 커진다. 하루 종일 쌓으면 대부분은 한두 번 나오고 사라지는 키다. 필요한 건 상위 몇 개뿐인데, 나머지 수백만 개를 다 들고 있는 셈이다.

## 1. 동작

Space-Saving은 **(키, 카운트, 오차)** 칸을 최대 k개만 둔다. 키가 하나 들어올 때마다 다음 세 경우 중 하나다.

1. **이미 있는 키**: 카운트를 +1 한다.
2. **빈 칸이 있음**: 새 칸을 만들고 카운트 1, 오차 0으로 둔다.
3. **칸이 꽉 참**: 카운트가 **가장 작은 칸**을 골라 키를 새 키로 바꾼다. 카운트는 그 최솟값 +1, 오차는 그 최솟값으로 둔다.

![카운터 4칸이 꽉 찬 상태에서 새 키 E가 들어오면 카운트가 가장 작은 D 칸을 차지하고, 카운트 2+1=3과 오차 2를 이어받는다](./img-1.svg)

3번이 핵심이다. 쫓겨난 키의 카운트를 새 키가 **이어받는다.** 그래서 새 키의 카운트는 실제보다 클 수 있지만, 작게 나오지는 않는다. 얼마나 부풀었을 수 있는지는 오차 값이 알려 준다.

## 2. 구현

```kotlin
class SpaceSaving(private val capacity: Int) {
    private class Counter(var key: String, var count: Long, var error: Long)

    private val counters = HashMap<String, Counter>()

    fun add(key: String) {
        counters[key]?.let { it.count++; return }
        if (counters.size < capacity) {
            counters[key] = Counter(key, 1, 0)
            return
        }
        // 최솟값을 매번 O(k)로 선형 탐색한다
        val min = counters.values.minBy { it.count }
        counters.remove(min.key)
        counters[key] = Counter(key, min.count + 1, min.count)
    }

    fun top(k: Int): List<Triple<String, Long, Long>> =
        counters.values.sortedByDescending { it.count }
            .take(k)
            .map { Triple(it.key, it.count, it.error) }
}
```

`top()`이 돌려주는 세 값은 키, 추정 카운트, 오차다. 실제 빈도는 **추정 카운트 − 오차 이상, 추정 카운트 이하**에 있다.

이 예시는 칸이 꽉 찬 뒤 새 키가 올 때마다 k개를 다 훑는다. k가 수십 개면 문제없지만, 수천 개면 이 탐색이 비용의 대부분이 된다. 원 논문은 같은 카운트끼리 묶은 연결 리스트인 **Stream-Summary** 구조로 이 연산을 상수 시간에 처리한다. 더 간단하게는 카운트 기준 최소 힙을 써서 O(log k)로 줄인다.

## 3. 무엇을 보장하나

스트림 길이를 N이라 하면 다음이 성립한다.

- **빈도가 N/k보다 큰 키는 반드시 남아 있다.** 그런 키는 최솟값 칸이 될 수 없을 만큼 카운트가 쌓이기 때문이다.
- **추정 카운트의 과대추정은 최대 N/k다.** 오차 값은 쫓겨날 당시 최솟값이고, 칸 k개의 카운트 합이 N이므로 최솟값은 N/k를 넘을 수 없다.
- **과소추정은 없다.**

위 구현을 무작위 스트림(길이 20만, k = 50, 시드 30개)으로 돌려 세 성질이 모두 지켜지는 것을 확인했다.

거꾸로 말하면, 빈도가 N/k 근처인 키는 들락날락할 수 있다. 상위 10개를 정확히 원하면 k를 10보다 넉넉히(예: 수백) 잡고, 결과에서 상위 10개만 쓴다.

## 4. Count-Min Sketch와 비교

| 기준 | Space-Saving | Count-Min Sketch |
|---|---|---|
| 답하는 질문 | 상위 K개는 무엇인가 | 이 키는 몇 번 나왔나 |
| 키 저장 | 상위 후보 키를 들고 있음 | 키를 저장하지 않음 |
| 메모리 | 카운터 k개 | d × w 표 |
| 오차 방향 | 과대추정만 | 과대추정만 |
| 서버 간 합치기 | 근사 병합 가능, 오차가 커짐 | 칸끼리 더하면 끝 |

Count-Min Sketch는 키를 저장하지 않아서 "누가 상위인가"에 혼자 답하지 못한다. 그래서 둘을 함께 쓰기도 한다. 빈도는 스케치로 세고, 상위 후보 목록은 Space-Saving이나 작은 힙으로 관리한다.

## 실무에서는

- **다중 서버: 근사 가능.** 서버마다 Space-Saving을 두고 주기적으로 상위 목록을 모아 합친다. 정확한 순위가 필요하면 Redis Sorted Set처럼 한곳에서 세는 편이 단순하다.
- 하루 누적보다 **"최근 5분"이 중요하면** 시간 창마다 새 인스턴스를 만들고 갈아 끼운다.
- 결과를 보여 줄 때는 오차도 함께 본다. 오차가 카운트에 비해 크면 그 키의 순위는 믿기 어렵다.

## 정리

| 항목 | 내용 |
|---|---|
| 메모리 | 카운터 k개로 고정 |
| 보장 | 빈도 N/k 초과 키는 반드시 포함, 과대추정 최대 N/k |
| 쓸 곳 | 핫 키, 인기 상품, 많이 호출한 사용자 |
| 주의 | 경계 근처 키는 순위가 흔들림, k는 원하는 K보다 넉넉히 |

## 참고

- Metwally, Agrawal, El Abbadi, [Efficient Computation of Frequent and Top-k Elements in Data Streams](https://doi.org/10.1007/978-3-540-30570-5_27) (ICDT 2005)
