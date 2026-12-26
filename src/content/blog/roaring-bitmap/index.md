---
title: "Roaring Bitmap"
description: "정수 ID 집합을 작게 저장하면서 교집합·차집합을 빠르게 구하는 Roaring Bitmap의 구조와 사용 기준을 정리합니다."
pubDate: "2026-12-26T16:46:12+09:00"
category: "CS"
tags: ["roaring-bitmap", "bitmap", "set-operations", "data-structure", "kotlin", "algorithm"]
---
"최근 30일 안에 접속했고, 쿠폰을 받았고, 탈퇴하지 않은 회원"을 뽑아야 할 때가 있다. 조건마다 회원 ID 집합이 하나씩 있고, 필요한 건 교집합과 차집합이다. 집합이 커지면 어떤 자료구조에 담느냐가 메모리를 좌우한다.

이 글은 정수 집합을 작게 담으면서 집합 연산도 빠르게 하는 **Roaring Bitmap**을 정리한다. 예시 코드는 Kotlin이다.

## 문제 상황

```kotlin
val active: Set<Int> = loadActiveMemberIds()
val coupon: Set<Int> = loadCouponMemberIds()
val withdrawn: Set<Int> = loadWithdrawnMemberIds()

val targets = (active intersect coupon) - withdrawn
```

결과는 맞다. 문제는 메모리다. `HashSet<Int>`는 값마다 박싱된 `Integer`와 해시 노드를 둔다. 4바이트짜리 ID 하나에 수십 바이트가 붙는다.

먼저 떠오르는 대안은 둘이다.

- **정렬된 `IntArray`**: 값당 4바이트로 줄어든다. 대신 중간에 값을 넣으려면 뒤를 전부 밀어야 한다.
- **`BitSet`**: ID를 비트 위치로 쓴다. 교집합이 `AND` 연산이라 단순하다. 대신 크기가 **개수가 아니라 가장 큰 ID**에 따라 정해진다. ID 하나가 1억이면 그것만으로 약 12.5MB다.

한쪽은 빽빽한 집합에서 손해고, 다른 쪽은 드문드문한 집합에서 손해다. Roaring Bitmap은 **구간마다 유리한 쪽을 고른다**.

## 1. 구조: 상위 16비트로 나눈다

32비트 정수를 반으로 자른다.

![상위 16비트로 컨테이너를 고르고, 배열 컨테이너에 4,097번째 값이 들어오면 비트맵 컨테이너로 바뀐다](./img-1.svg)

- **상위 16비트**: 어느 컨테이너인지 정한다.
- **하위 16비트**: 그 컨테이너 안의 위치다. 0부터 65,535까지다.

ID 70,000이라면 상위는 1, 하위는 4,464다. 1번 컨테이너에 4,464를 넣는다. 값이 하나도 없는 구간은 컨테이너를 만들지 않는다.

컨테이너는 세 종류다.

| 컨테이너 | 저장 방식 | 유리한 경우 |
|---|---|---|
| 배열 | 하위 16비트 값을 정렬해 저장 | 값이 드문 구간 |
| 비트맵 | 65,536비트, 8KB 고정 | 값이 많은 구간 |
| 런(run) | 시작값과 길이의 목록 | 값이 연속된 구간 |

## 2. 왜 4,096개가 경계인가

배열 컨테이너는 값 하나에 2바이트를 쓴다. 비트맵 컨테이너는 몇 개가 들어 있든 8,192바이트다. 두 크기가 같아지는 지점은 `8,192 ÷ 2 = 4,096`개다.

- 4,096개 이하: 배열이 작거나 같다.
- 4,096개 초과: 비트맵이 작다.

그래서 배열에 4,097번째 값이 들어오면 비트맵으로 바꾼다. **배열과 비트맵만 쓰면 컨테이너 하나의 값은 8KB를 넘지 않는다.**

## 3. 구현

핵심만 남긴 버전이다. 런 컨테이너와 삭제는 뺐다.

```kotlin
class MiniRoaring {
    private sealed interface Container
    private class ArrayContainer(var values: CharArray = CharArray(4), var size: Int = 0) : Container
    private class BitmapContainer(val words: LongArray = LongArray(1024)) : Container

    private val containers = java.util.TreeMap<Int, Container>()

    fun add(id: Int) {
        val key = id ushr 16
        val low = id and 0xFFFF
        when (val c = containers.getOrPut(key) { ArrayContainer() }) {
            is BitmapContainer -> c.set(low)
            is ArrayContainer -> {
                val pos = c.values.binarySearch(low.toChar(), 0, c.size)
                if (pos >= 0) return
                if (c.size == MAX_ARRAY_SIZE) {
                    containers[key] = c.toBitmap().apply { set(low) }
                } else {
                    c.insert(-pos - 1, low.toChar())
                }
            }
        }
    }

    operator fun contains(id: Int): Boolean {
        val low = id and 0xFFFF
        return when (val c = containers[id ushr 16]) {
            null -> false
            is ArrayContainer -> c.values.binarySearch(low.toChar(), 0, c.size) >= 0
            is BitmapContainer -> c.words[low ushr 6] and (1L shl low) != 0L
        }
    }

    private fun BitmapContainer.set(low: Int) {
        words[low ushr 6] = words[low ushr 6] or (1L shl low)
    }

    private fun ArrayContainer.insert(at: Int, value: Char) {
        if (size == values.size) values = values.copyOf(minOf(size * 2, MAX_ARRAY_SIZE))
        values.copyInto(values, at + 1, at, size)
        values[at] = value
        size++
    }

    private fun ArrayContainer.toBitmap() = BitmapContainer().also { b ->
        for (i in 0 until size) b.set(values[i].code)
    }

    private companion object {
        const val MAX_ARRAY_SIZE = 4096
    }
}
```

`CharArray`를 쓴 이유는 JVM에서 부호 없는 16비트 기본 타입이 `char`이기 때문이다. `short`를 쓰면 32,768 이상이 음수가 되어 정렬 순서가 깨진다.

교집합은 **상위 16비트가 같은 컨테이너끼리만** 하면 된다. 한쪽에만 있는 컨테이너는 볼 필요 없이 건너뛴다. 양쪽이 비트맵이면 `Long` 1,024개를 `AND` 하고, 배열이 끼면 배열 쪽 값만 확인한다.

## 4. 크기 비교

RoaringBitmap 1.7.2로 직렬화 크기를 재 봤다. `IntArray`는 값당 4바이트로 계산했고, `BitSet`은 가장 큰 ID까지 담는 데 필요한 비트 수로 계산했다. 실제 `BitSet`은 배열을 여유 있게 늘려서 이보다 더 차지할 수 있다.

| 집합 | IntArray | BitSet | Roaring |
|---|---|---|---|
| 1억 범위에서 무작위 약 10만 개 | 약 400KB | 약 12.5MB | 약 212KB |
| 100만 범위에서 무작위 절반 | 약 2MB | 125KB | 약 131KB |
| 500만부터 연속된 100만 개 | 4MB | 750KB | 약 131KB(`runOptimize()` 후 230바이트) |

- 드문 집합에서는 `BitSet`보다 훨씬 작다.
- 빽빽한 무작위 집합에서는 `BitSet`과 거의 같다. **여기서는 얻는 게 별로 없다.**
- 연속 구간은 런 컨테이너가 압도적이다. 다만 `add(id)`로 하나씩 넣었다면 `runOptimize()`를 불러야 런으로 바뀐다. `add(시작, 끝)`처럼 범위로 넣으면 처음부터 런으로 저장된다.
- `BitSet`은 앞쪽 500만 개 자리가 비어 있어도 그만큼 공간을 쓴다.

무작위로 만든 데이터라 실제 ID 분포에서는 값이 달라진다.

## 실무에서는: 라이브러리를 쓴다

직접 만들 이유는 거의 없다. JVM에서는 `org.roaringbitmap:RoaringBitmap`을 쓴다.

```kotlin
val targets = RoaringBitmap.and(active, coupon)
targets.andNot(withdrawn)

// 결과 집합을 만들지 않고 개수만 센다
val expected = RoaringBitmap.andCardinality(active, coupon)
```

쓸 때 확인할 것은 네 가지다.

- **정수 ID가 필요하다.** UUID는 바로 넣을 수 없다. 정수로 바꿔 주는 매핑이 따로 있어야 한다.
- **ID가 `Long`이면 64비트용 클래스를 쓴다.** `Roaring64Bitmap`과 `Roaring64NavigableMap`이 있다. [Snowflake ID](../snowflake-id/)처럼 값이 넓게 퍼지면 한 컨테이너에 모이는 ID가 적어 압축 효과가 줄어든다.
- **스레드 안전하지 않다.** README도 같은 비트맵을 여러 스레드에서 쓰는 것은 일반적으로 안전하지 않다고 적고 있다. 다 만든 뒤 바꾸지 않는 방식으로 공유하거나 직접 동기화한다.
- **원본은 DB에 둔다.** 비트맵은 특정 시점의 사본이다. 탈퇴처럼 틀리면 안 되는 조건은 발송 직전에 한 번 더 확인한다.

집합이 작거나 조건 조합이 고정돼 있으면 SQL `JOIN`으로 충분하다. 큰 집합을 여러 조합으로 반복해서 계산할 때 꺼낼 도구다.

## 정리

| 기준 | HashSet | BitSet | Roaring Bitmap |
|---|---|---|---|
| 크기를 정하는 것 | 개수 | 가장 큰 ID | 구간별 개수와 연속성 |
| 드문 집합 | 큼 | 매우 큼 | 작음 |
| 빽빽한 집합 | 매우 큼 | 작음 | 작음 |
| 정확도 | 정확 | 정확 | 정확 |

Roaring Bitmap은 근사 자료구조가 아니다. 결과가 정확하다. 면접에서는 **상위 16비트로 나누고, 4,096개를 경계로 배열과 비트맵을 바꾼다**는 점과 그 숫자가 왜 나오는지를 설명하는 것이 핵심이다.

## 참고

- [RoaringBitmap](https://github.com/RoaringBitmap/RoaringBitmap) (Java 라이브러리 README)
