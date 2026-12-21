---
title: "TinyLFU 캐시 승인 정책"
description: "LRU 캐시가 한 번 쓰이고 버려질 키에 밀려나는 문제와, 빈도 스케치로 새 키의 입장을 거르는 TinyLFU 승인 정책을 Kotlin 예시로 정리합니다."
pubDate: "2026-12-21T09:00:00+09:00"
category: "CS"
tags: ["algorithm", "cache", "tinylfu", "lru", "kotlin"]
---
로컬 캐시를 LRU 로 두면 평소엔 잘 맞는다. 그런데 배치가 전체 상품을 한 번씩 훑거나, 크롤러가 긴 꼬리 URL 을 두드리면 **한 번 쓰이고 다시 안 쓰일 키가 자주 쓰이던 키를 밀어낸다**. 이 글은 이 문제를 "누구를 내보낼까" 대신 "누구를 들일까"로 푸는 **TinyLFU 승인 정책**(admission policy)을 정리한다.

예시 코드는 Kotlin 이다.

## 문제 상황

LRU 는 공간이 차면 가장 오래 안 쓴 키를 버린다. 새 키는 **무조건 입장**한다.

```text
캐시 크기 3, 자주 쓰는 키 A, B, C
요청: A B C A B C  X1 X2 X3  A B C
                   └ 스캔: 한 번씩만 쓰임
```

X1~X3 이 들어오면서 A, B, C 가 전부 밀려난다. 스캔이 끝난 뒤 A, B, C 요청은 전부 미스다. 스캔 키는 다시 안 쓰이는데 캐시를 독차지한다. 이것을 **캐시 오염**(cache pollution)이라고 한다.

문제는 퇴출 정책이 아니라 **입장 심사가 없다**는 데 있다.

## 1. 아이디어: 들어오려면 내보낼 키보다 자주 쓰였어야 한다

TinyLFU 는 캐시가 꽉 찼을 때 두 키를 비교한다.

- **후보**(candidate): 새로 들어오려는 키
- **희생자**(victim): 기존 정책(LRU 등)이 내보내려는 키

후보의 최근 접근 빈도가 희생자보다 높을 때만 교체한다. 아니면 **후보를 버리고 희생자를 남긴다**. 스캔 키는 빈도가 1 이라 자주 쓰던 키를 이기지 못한다.

![스캔 키 X1 은 희생자 A 보다 빈도가 낮아 거절되고, 미스가 잦던 키 D 는 희생자 C 보다 빈도가 높아 입장한다](./img-1.svg)

여기서 빈도는 캐시에 **없는 키까지** 세야 한다. 그래야 후보의 빈도를 알 수 있다. 키마다 카운터를 두면 캐시보다 메타데이터가 커진다. 그래서 작은 확률적 자료구조를 쓴다.

## 2. 빈도 추정: Count-Min Sketch

Count-Min Sketch 는 `d` 개 행 × `w` 개 칸의 카운터 배열이다. 키를 행마다 다른 해시로 칸 하나에 대응시킨다.

- 증가: 각 행의 해당 칸을 +1
- 조회: 각 행의 해당 칸 중 **최솟값**

해시 충돌로 실제보다 크게 셀 수는 있어도 작게 세지는 않는다. 승인 판단에는 이 정도 오차면 충분하다.

```kotlin
class CountMinSketch(private val width: Int, private val depth: Int = 4) {
    private val table = Array(depth) { IntArray(width) }
    private val seeds = IntArray(depth) { it * 0x9E3779B9.toInt() + 1 }

    private fun index(key: Any, row: Int): Int {
        val h = (key.hashCode() * seeds[row]) xor (key.hashCode() ushr 16)
        return Math.floorMod(h, width)
    }

    fun increment(key: Any) {
        for (row in 0 until depth) table[row][index(key, row)]++
    }

    fun estimate(key: Any): Int =
        (0 until depth).minOf { row -> table[row][index(key, row)] }

    fun halve() {
        for (row in table) for (i in row.indices) row[i] = row[i] ushr 1
    }
}
```

## 3. 오래된 인기 잊기: 주기적 절반화

카운터를 계속 올리기만 하면 어제 인기 있던 키가 영원히 이긴다. TinyLFU 는 전체 증가 횟수가 일정 값(샘플 크기)에 닿으면 **모든 카운터를 절반으로** 줄인다. 최근 빈도에 가중치가 실리고, 카운터가 넘치지 않는다.

```kotlin
class FrequencySketch(capacity: Int) {
    private val sketch = CountMinSketch(width = capacity * 4)
    private val sampleSize = capacity * 10
    private var additions = 0

    fun record(key: Any) {
        sketch.increment(key)
        if (++additions >= sampleSize) {
            sketch.halve()
            additions /= 2
        }
    }

    fun frequency(key: Any): Int = sketch.estimate(key)
}
```

`width`, `sampleSize` 배수는 예시 값이다. 캐시 크기와 트래픽 분포에 맞춰 조정해야 한다.

## 4. LRU 에 승인 정책 붙이기

```kotlin
class TinyLfuCache<K : Any, V>(private val capacity: Int) {
    private val lru = LinkedHashMap<K, V>(capacity, 0.75f, true)
    private val sketch = FrequencySketch(capacity)

    fun get(key: K): V? {
        sketch.record(key) // 히트든 미스든 접근 1회로 센다
        return lru[key]
    }

    fun put(key: K, value: V) {
        if (key in lru || lru.size < capacity) {
            lru[key] = value
            return
        }
        val victim = lru.keys.first() // 접근 순서상 가장 오래된 키
        if (sketch.frequency(key) > sketch.frequency(victim)) {
            lru.remove(victim)
            lru[key] = value
        }
        // 아니면 후보를 버린다: 캐시는 그대로
    }
}
```

`get` 에서 미스가 난 키도 세는 것이 핵심이다. 그래야 다음에 들어올 자격을 얻는다.

빈도는 `get` 에서만 센다. "조회 → 미스 → `put`" 순서로 쓰는데 `put` 에서도 세면, 미스 난 키만 접근 한 번에 2 씩 오른다. 그러면 새 키가 기존 키보다 부풀려져 승인 심사가 느슨해진다.

이 코드를 문제 상황의 요청 순서(캐시 크기 3)로 돌리면 LRU 는 히트 3 번, TinyLFU 는 히트 6 번이다. 스캔 뒤의 A, B, C 가 남아 있기 때문이다.

## 5. 약점과 W-TinyLFU

순수 TinyLFU 는 **갑자기 뜬 새 키**에 불리하다. 처음엔 빈도가 낮아 계속 거절된다. 그래서 실무 구현은 앞에 작은 LRU 창(window)을 둔다.

- 새 키는 먼저 작은 window LRU 에 무조건 들어간다.
- window 에서 밀려난 키가 본 캐시에 들어갈 때 TinyLFU 심사를 받는다.

이 구조를 **W-TinyLFU** 라고 한다. JVM 로컬 캐시 라이브러리 Caffeine 이 이 방식을 쓴다(Caffeine 위키 Efficiency 문서). Caffeine 은 본 캐시를 Segmented LRU 로 두고, window 와 본 캐시의 비율도 워크로드에 맞춰 스스로 조정한다. 이 부분은 후속 글에서 다룬다.

| 정책 | 입장 심사 | 스캔 내성 | 새 인기 키 |
|---|---|---|---|
| LRU | 없음 | 약함 | 즉시 반영 |
| TinyLFU | 빈도 비교 | 강함 | 느리게 반영 |
| W-TinyLFU | window 후 빈도 비교 | 강함 | window 로 보완 |

## 실무에서는

- 직접 구현하기보다 Caffeine 을 쓰는 것이 낫다. 다만 **"왜 LRU 보다 적중률이 높은가"** 를 설명할 수 있어야 캐시 크기·만료 설정을 판단할 수 있다.
- 배치·크롤러처럼 스캔성 트래픽이 섞이는 캐시라면 LRU 를 의심해 본다.
- 면접에서는 "퇴출 정책과 승인 정책은 다른 질문이다"와 "빈도를 근사로 센다"가 핵심이다.

## 정리

- LRU 는 새 키를 무조건 들여서 스캔에 오염된다.
- TinyLFU 는 후보와 희생자의 최근 빈도를 비교해 입장을 거른다.
- 빈도는 Count-Min Sketch 로 근사하고, 주기적 절반화로 오래된 인기를 잊는다.
- 새 인기 키 문제는 앞단 window 로 보완한다(W-TinyLFU).

## 참고

- [TinyLFU: A Highly Efficient Cache Admission Policy (Einziger, Friedman, Manes, arXiv)](https://arxiv.org/abs/1512.00727)
- [Caffeine 위키: Efficiency](https://github.com/ben-manes/caffeine/wiki/Efficiency)
