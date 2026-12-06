---
title: "머클 트리"
description: "두 저장소의 데이터가 같은지 전체를 비교하지 않고 다른 구간만 찾아내는 머클 트리를 Kotlin 코드와 함께 정리합니다."
pubDate: "2026-12-04T08:20:00+09:00"
category: "CS"
tags: ["merkle-tree", "hash", "data-sync", "reconciliation", "kotlin"]
---
원본 DB와 복제본, 또는 우리 DB와 외부 시스템의 데이터가 정말 같은지 확인해야 할 때가 있다. 행이 수백만 개면 전부 가져와 비교하는 건 느리고 네트워크도 많이 쓴다. 이 글은 **다른 구간만 골라내는 머클 트리**(Merkle tree)를 정리한다. 코드는 Kotlin이다.

## 문제 상황

주문 테이블을 매일 외부 정산 시스템과 맞춰 본다고 하자. 가장 단순한 방법은 양쪽 행을 전부 읽어 키별로 비교하는 것이다.

```kotlin
fun diffAll(local: Map<Long, String>, remote: Map<Long, String>): Set<Long> =
    (local.keys + remote.keys).filterTo(mutableSetOf()) { local[it] != remote[it] }
```

맞는 결과지만 **비용이 데이터 크기에 비례**한다. 실제로 다른 행은 몇 개뿐인데, 그걸 찾으려고 전체를 옮긴다. 원하는 것은 "다른 곳이 어디인지"를 적은 비교로 좁혀 가는 방법이다.

## 핵심 아이디어

1. 데이터를 키 순서로 정렬해 일정한 구간(리프)으로 나눈다.
2. 각 리프는 그 구간 행들의 해시를 가진다.
3. 부모 노드는 **두 자식 해시를 이어 붙여 다시 해시**한다. 이렇게 올라가면 루트 해시 하나가 남는다.

행 하나만 바뀌어도 그 리프부터 루트까지 경로의 해시가 전부 바뀐다. 그래서 비교는 이렇게 한다.

- 루트가 같으면 **전체가 같다**. 비교 끝.
- 다르면 두 자식을 비교하고, **다른 쪽으로만 내려간다**.

리프가 N개이고 다른 리프가 k개면, 비교하는 노드 수는 대략 k × log N이다. 다른 곳이 적을수록 이득이 크다.

![리프 8개 중 리프 4만 바뀌면 루트까지의 경로 해시가 바뀌고, 비교는 노드 7개만 보고 리프 4 구간을 찾아낸다](./img-1.svg)

리프가 8개일 때 리프 4만 다르면 루트, 두 번째 층 2개, 세 번째 층 2개, 리프 2개로 노드 7개만 비교한다. 같은 쪽 서브트리는 해시가 같으니 더 내려가지 않는다.

## 구현

리프 수를 2의 거듭제곱으로 맞춘 단순한 배열형 트리다. 인덱스 1이 루트, i의 자식은 2i, 2i+1이다.

```kotlin
import java.security.MessageDigest

class MerkleTree(leaves: List<ByteArray>) {
    private val leafCount: Int
    private val nodes: Array<ByteArray>

    init {
        require(leaves.isNotEmpty())
        var n = 1
        while (n < leaves.size) n *= 2
        leafCount = n
        nodes = Array(leafCount * 2) { EMPTY }
        leaves.forEachIndexed { i, data -> nodes[leafCount + i] = sha256(data) }
        for (i in leafCount - 1 downTo 1) {
            nodes[i] = sha256(nodes[2 * i] + nodes[2 * i + 1])
        }
    }

    val root: ByteArray get() = nodes[1]

    /** 다른 리프의 인덱스(0부터)를 돌려준다. 두 트리의 리프 수가 같아야 한다. */
    fun diff(other: MerkleTree): List<Int> {
        require(leafCount == other.leafCount)
        val result = mutableListOf<Int>()
        fun walk(i: Int) {
            if (nodes[i].contentEquals(other.nodes[i])) return
            if (i >= leafCount) { result += i - leafCount; return }
            walk(2 * i); walk(2 * i + 1)
        }
        walk(1)
        return result
    }

    companion object {
        private val EMPTY = ByteArray(0)
        private fun sha256(b: ByteArray) = MessageDigest.getInstance("SHA-256").digest(b)
    }
}
```

리프 데이터는 "키 범위 하나에 속한 행들을 정해진 순서로 직렬화한 값"이다. 예를 들어 주문 ID를 1,000개씩 묶어 한 리프로 만든다.

```kotlin
fun leavesOf(rows: Map<Long, String>, bucketSize: Long, bucketCount: Int): List<ByteArray> =
    List(bucketCount) { b ->
        rows.filterKeys { it / bucketSize == b.toLong() }
            .toSortedMap()
            .entries.joinToString("\n") { "${it.key}=${it.value}" }
            .toByteArray()
    }

fun main() {
    val local = (0L until 8_000L).associateWith { "PAID" }
    val remote = local + (4_321L to "CANCELED")

    val a = MerkleTree(leavesOf(local, 1_000, 8))
    val b = MerkleTree(leavesOf(remote, 1_000, 8))
    println(a.diff(b)) // [4] → 4,000~4,999 구간만 행 단위로 비교하면 된다
}
```

실행하면 `[4]`가 나온다. 8,000행 중 4,321번 하나만 바뀌었고, 그 행이 속한 리프 4만 걸러진다.

`leavesOf`는 설명용이라 리프마다 전체 행을 다시 훑는다. 실제로는 DB에서 구간별로 정렬해 읽으면서 바로 해시한다.

## 실무에서 쓸 때 정할 것

- **리프 크기**: 작게 나누면 다른 구간을 정확히 찾지만 트리가 커진다. 크게 나누면 트리는 작지만 리프 하나를 비교할 때 가져올 행이 많다.
- **구간 기준**: 양쪽이 같은 기준으로 나눠야 한다. 자동 증가 ID나 시간 범위처럼 **양쪽에서 똑같이 계산되는 키**를 쓴다.
- **직렬화 순서**: 같은 데이터면 같은 바이트가 나와야 한다. 정렬과 필드 순서를 고정한다.
- **트리를 어디서 만드나**: 각자 자기 쪽에서 트리를 만들고, **해시만 주고받는다**. 원본 행은 다른 리프에 대해서만 옮긴다.

## 어디에 쓰이나

| 사용처 | 무엇을 비교하나 |
|---|---|
| Git | 커밋·트리·블롭이 해시로 연결된 구조라, 같은 해시면 하위 내용도 같다 |
| Cassandra·Dynamo 계열 repair | 복제본 사이 키 범위별 해시를 비교해 어긋난 범위만 동기화 |
| 블록체인 | 블록 안 거래 목록의 루트 해시로 특정 거래 포함 여부 증명 |
| 데이터 대사 배치 | 원본과 복제본·외부 시스템의 차이 구간 찾기 |

## 정리

- 머클 트리는 **해시를 트리로 쌓아 "같은지"를 루트 하나로 판단**하는 구조다.
- 다르면 다른 자식으로만 내려가므로, 차이가 적을수록 비교량이 크게 준다.
- 실무에서는 **구간 나누는 기준과 직렬화 순서를 양쪽이 똑같이 맞추는 것**이 핵심이다. 여기가 어긋나면 데이터가 같아도 해시가 다르다.
