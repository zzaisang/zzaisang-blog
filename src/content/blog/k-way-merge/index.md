---
title: "K-way 병합"
description: "정렬된 목록 여러 개를 최소 힙 하나로 합치는 K-way 병합과, 샤드 조회·외부 정렬에 적용할 때의 주의점을 정리합니다."
pubDate: "2026-12-23T08:14:22+09:00"
category: "CS"
tags: ["algorithm", "k-way-merge", "heap", "sharding", "external-sort", "kotlin"]
---

주문 테이블을 샤드 4개로 나눴다. "최근 주문 20건"을 보여 주려면 네 곳에서 가져와 하나로 합쳐야 한다. 각 샤드의 결과는 이미 정렬되어 있다. 그런데 전부 모아 다시 정렬하면 **이미 되어 있는 정렬을 버리는 셈**이다.

이 글은 정렬된 목록 K개를 하나로 합치는 **K-way 병합**(K-way merge)을 정리한다. 예시는 Kotlin이다.

## 문제 상황

네 샤드에서 최신순으로 20건씩 받았다.

```kotlin
val merged = shardResults      // List<List<Order>>, 각각 최신순
    .flatten()
    .sortedByDescending { it.createdAt }
    .take(20)
```

80건이면 이 코드로 충분하다. 문제는 합칠 양이 클 때다.

- 전부 메모리에 올려야 정렬을 시작할 수 있다. 합친 크기가 메모리보다 크면 이 방법은 쓸 수 없다.
- 앞의 20건만 필요해도 전체를 읽고 정렬한다.

## 방법 1. 모아서 다시 정렬

- **스트리밍: 불가** (전부 모은 뒤 시작)
- 시간: 전체 N건에 대해 일반적으로 O(N log N)
- 메모리: O(N)
- 장점: 코드가 한 줄이다.
- 단점: 데이터가 크면 메모리가 먼저 문제가 된다.

## 방법 2. 맨 앞 값만 매번 비교

각 목록은 정렬되어 있으므로, 전체에서 가장 작은 값은 **반드시 어느 목록의 맨 앞에 있다**. K개의 맨 앞 값만 비교해 가장 작은 것을 꺼내면 된다.

- **스트리밍: 가능**
- 시간: 한 건 꺼낼 때마다 K번 비교, O(N × K)
- 메모리: O(K)
- 장점: 구현이 단순하고 메모리를 거의 쓰지 않는다.
- 단점: K가 수백이면 비교가 많아진다.

## 방법 3. 최소 힙으로 병합

맨 앞 값 K개를 **최소 힙**(min heap)에 넣는다. 가장 작은 값을 꺼내고, 그 값이 나온 목록에서 다음 값을 하나 채운다.

![정렬된 목록 세 개의 맨 앞 값만 최소 힙에 두고, 가장 작은 값 1이 나가면 같은 목록의 다음 값 4가 그 자리를 채운다](./img-1.svg)

- **스트리밍: 가능**
- 시간: O(N log K)
- 메모리: O(K)
- 장점: K가 커져도 비교 횟수가 천천히 늘어난다.
- 단점: 입력이 정렬되어 있지 않으면 에러 없이 틀린 결과가 나온다.

```kotlin
import java.util.PriorityQueue

fun <T> mergeSorted(
    sources: List<Iterator<T>>,
    comparator: Comparator<in T>,
): Sequence<T> = sequence {
    class Head(val value: T, val source: Int)

    val heap = PriorityQueue<Head> { a, b ->
        val order = comparator.compare(a.value, b.value)
        if (order != 0) order else a.source.compareTo(b.source)
    }

    sources.forEachIndexed { index, source ->
        if (source.hasNext()) heap.add(Head(source.next(), index))
    }

    while (heap.isNotEmpty()) {
        val head = heap.poll()
        yield(head.value)
        val source = sources[head.source]
        if (source.hasNext()) heap.add(Head(source.next(), head.source))
    }
}
```

값이 같으면 목록 번호로 순서를 정한다. 이 처리가 없으면 `PriorityQueue`는 같은 값끼리의 순서를 보장하지 않는다.

`Sequence`라서 필요한 만큼만 계산한다. 이터레이터를 받으므로 한 번만 순회할 수 있다.

```kotlin
val sources = listOf(
    listOf(1, 4, 9).iterator(),
    listOf(2, 4, 8).iterator(),
    listOf(3, 5).iterator(),
)

mergeSorted(sources, naturalOrder<Int>()).take(5).toList()
// [1, 2, 3, 4, 4]
```

최신순처럼 내림차순으로 정렬된 목록이면 비교자도 `compareByDescending { it.createdAt }`처럼 같은 방향으로 넘긴다.

## 적용 1. 샤드에서 상위 N건 조회

샤드가 4개이고 20건이 필요하다고 해서 **샤드마다 5건씩 가져오면 틀린다**. 최신 주문 20건이 전부 한 샤드에 있을 수 있기 때문이다. 각 샤드에서 20건씩 가져와 병합한 뒤 앞의 20건을 쓴다.

`OFFSET`은 더 비싸진다. 전체 기준 10,000건을 건너뛰려면, 샤드마다 얼마나 건너뛸지 미리 알 수 없다. 샤드마다 `OFFSET + LIMIT`만큼 읽어야 한다. 정렬 키를 커서로 넘기는 [키셋 페이지네이션](../keyset-pagination/)을 쓰면 모든 샤드에 같은 조건을 걸고 N건씩만 읽으면 된다.

```sql
SELECT id, created_at
FROM orders
WHERE (created_at, id) < (:lastCreatedAt, :lastId)
ORDER BY created_at DESC, id DESC
LIMIT 20;
```

이때 `id`는 샤드 전체에서 유일해야 한다. 샤드별 자동 증가 값이면 서로 다른 주문이 같은 정렬 키를 가질 수 있다. [Snowflake ID 생성기](../snowflake-id/) 같은 방식이 필요한 이유다.

## 적용 2. 메모리보다 큰 파일 정렬

**외부 정렬**(external sort)도 같은 원리다.

1. 메모리에 들어갈 만큼 읽어 정렬하고, 임시 파일로 쓴다.
2. 정렬된 임시 파일들을 K-way 병합으로 합친다.

2단계에서는 파일마다 버퍼 하나씩만 메모리에 둔다. 리눅스 `sort -m`은 이미 정렬된 파일들을 병합만 하는 옵션이다.

```bash
LC_ALL=C sort -m part-1.txt part-2.txt part-3.txt > merged.txt
```

입력 파일도 같은 `LC_ALL=C` 기준으로 정렬되어 있어야 한다.

## 실무에서는

- **정렬 기준을 똑같이 맞춘다.** DB의 문자열 정렬 규칙(collation)과 애플리케이션의 비교 방식이 다르면 병합 결과가 조용히 틀린다. 시각이나 숫자 키가 안전하다.
- **NULL 위치를 확인한다.** DB마다 NULL을 앞에 두는지 뒤에 두는지가 다르다. 정렬 키는 `NOT NULL`로 두는 편이 낫다.
- **샤드 하나가 느리면 전체가 느리다.** 모든 샤드의 첫 값이 와야 첫 결과를 낼 수 있다. 샤드별 타임아웃과, 일부가 실패했을 때 에러로 볼지 정해야 한다.
- **작으면 다시 정렬한다.** 수십~수백 건이면 방법 1이 읽기 쉽고 충분하다.

## 정리

| 방법 | 시간 | 추가 메모리 | 스트리밍 | 맞는 상황 |
|---|---|---|---|---|
| 모아서 재정렬 | O(N log N) | O(N) | 불가 | 데이터가 적을 때 |
| 맨 앞 값 비교 | O(N × K) | O(K) | 가능 | K가 아주 작을 때 |
| 최소 힙 병합 | O(N log K) | O(K) | 가능 | 데이터가 크거나 K가 클 때 |

K-way 병합의 핵심은 **다음으로 작은 값은 언제나 K개의 맨 앞 값 중에 있다**는 것이다. 그래서 전체를 들고 있지 않아도 순서를 맞출 수 있다.
