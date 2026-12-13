---
title: "스킵 리스트"
description: "정렬된 데이터를 확률적 층으로 쌓아 검색·삽입·삭제를 평균 O(log n)에 처리하는 스킵 리스트의 원리와 Kotlin 구현, Redis Sorted Set 같은 실무 쓰임을 정리합니다."
pubDate: "2026-12-13T16:50:00+09:00"
category: "CS"
tags: ["algorithm", "skip-list", "data-structure", "redis", "sorted-set", "kotlin"]
---
정렬된 목록에서 빨리 찾으려면 보통 균형 이진 트리를 떠올린다. 그런데 트리는 회전 같은 재균형 코드가 복잡하고, 동시성까지 붙이면 더 어렵다. **스킵 리스트**는 연결 리스트 위에 동전 던지기로 "급행 층"을 쌓아 같은 문제를 더 단순하게 푼다. 이 글은 스킵 리스트의 원리와 Kotlin 구현, 그리고 Redis Sorted Set 같은 실무 쓰임을 정리한다.

## 문제 상황

게임 랭킹이나 지연 작업 큐처럼 **점수 순으로 정렬된 상태를 유지**하면서 자주 넣고 빼야 하는 데이터가 있다.

- 정렬된 배열: 이진 탐색은 O(log n)이지만 삽입·삭제가 O(n)이다. 중간에 넣으려면 뒤를 전부 민다.
- 연결 리스트: 삽입·삭제 자체는 O(1)이지만 넣을 자리를 찾는 데 O(n)이 든다.
- 균형 트리(레드-블랙 트리 등): 전부 O(log n)이지만 재균형 로직이 길고, 범위 순회 코드도 번거롭다.

필요한 것은 "연결 리스트처럼 단순하게 끼워 넣으면서, 찾을 때는 건너뛰는" 구조다.

## 1. 원리: 층을 쌓아 건너뛴다

맨 아래 0층은 모든 원소를 정렬해 이은 연결 리스트다. 그 위 1층에는 원소의 절반쯤만, 2층에는 다시 그 절반쯤만 올라간다. 지하철의 완행과 급행을 생각하면 된다.

- **검색**: 가장 높은 층의 머리에서 시작한다. 다음 노드 값이 찾는 값보다 작으면 오른쪽으로 가고, 크거나 같으면 한 층 내려간다. 0층에서도 더 갈 수 없으면 바로 오른쪽 노드가 답이다.
- **층 결정**: 새 원소를 넣을 때 동전을 던져 앞면이 나오는 동안 한 층씩 올린다. 확률 p=1/2이면 k층 이상 올라갈 확률은 1/2^k다.
- **결과**: 층 수의 기댓값이 log n 근처가 되고, 각 층에서 오른쪽으로 가는 횟수의 기댓값은 상수다. 그래서 검색·삽입·삭제가 모두 **평균 O(log n)**.

![4층 스킵 리스트에서 17을 찾을 때 3층에서 9로 건너뛴 뒤 세 번 내려가고 0층에서 한 칸만 더 가면 된다](./img-1.svg)

핵심은 **재균형이 없다**는 점이다. 균형은 규칙이 아니라 확률이 맞춘다. 최악은 O(n)이지만 그럴 확률은 n이 커질수록 무시할 만큼 작아진다.

## 2. Kotlin 구현

정수 키와 값을 담는 최소 구현이다. 같은 키가 들어오면 값을 갱신한다.

```kotlin
import kotlin.random.Random

class SkipList<V>(
    private val maxLevel: Int = 16,
    private val p: Double = 0.5,
    private val random: Random = Random.Default,
) {
    private class Node<V>(val key: Int, var value: V?, level: Int) {
        val next = arrayOfNulls<Node<V>>(level)
    }

    private val head = Node<V>(Int.MIN_VALUE, null, maxLevel)
    private var level = 1

    private fun randomLevel(): Int {
        var lvl = 1
        while (lvl < maxLevel && random.nextDouble() < p) lvl++
        return lvl
    }

    fun get(key: Int): V? {
        var cur = head
        for (i in level - 1 downTo 0) {
            while (true) {
                val nxt = cur.next[i] ?: break
                if (nxt.key >= key) break
                cur = nxt
            }
        }
        val candidate = cur.next[0]
        return if (candidate?.key == key) candidate.value else null
    }

    fun put(key: Int, value: V) {
        val update = arrayOfNulls<Node<V>>(maxLevel)
        var cur = head
        for (i in level - 1 downTo 0) {
            while (true) {
                val nxt = cur.next[i] ?: break
                if (nxt.key >= key) break
                cur = nxt
            }
            update[i] = cur
        }
        val existing = cur.next[0]
        if (existing?.key == key) {
            existing.value = value
            return
        }
        val newLevel = randomLevel()
        if (newLevel > level) {
            for (i in level until newLevel) update[i] = head
            level = newLevel
        }
        val node = Node(key, value, newLevel)
        for (i in 0 until newLevel) {
            node.next[i] = update[i]!!.next[i]
            update[i]!!.next[i] = node
        }
    }

    fun remove(key: Int): Boolean {
        val update = arrayOfNulls<Node<V>>(maxLevel)
        var cur = head
        for (i in level - 1 downTo 0) {
            while (true) {
                val nxt = cur.next[i] ?: break
                if (nxt.key >= key) break
                cur = nxt
            }
            update[i] = cur
        }
        val target = cur.next[0] ?: return false
        if (target.key != key) return false
        for (i in 0 until level) {
            if (update[i]!!.next[i] !== target) break
            update[i]!!.next[i] = target.next[i]
        }
        while (level > 1 && head.next[level - 1] == null) level--
        return true
    }

    /** from 이상 to 미만 범위를 키 순서대로 돌려준다. */
    fun range(from: Int, to: Int): List<Pair<Int, V?>> {
        var cur = head
        for (i in level - 1 downTo 0) {
            while (true) {
                val nxt = cur.next[i] ?: break
                if (nxt.key >= from) break
                cur = nxt
            }
        }
        val result = mutableListOf<Pair<Int, V?>>()
        var node = cur.next[0]
        while (node != null && node.key < to) {
            result += node.key to node.value
            node = node.next[0]
        }
        return result
    }
}
```

`update` 배열이 핵심이다. 내려오면서 층마다 "마지막으로 멈춘 노드"를 기억해 두면, 삽입·삭제는 그 노드들의 포인터만 바꾸면 된다. 범위 조회는 시작점을 O(log n)에 찾은 뒤 0층을 따라 걷기만 한다.

## 3. 균형 트리와 비교

| 항목 | 스킵 리스트 | 균형 이진 트리 |
|---|---|---|
| 검색·삽입·삭제 | 평균 O(log n) | 최악 O(log n) |
| 재균형 | 없음(확률) | 회전 필요 |
| 범위 조회 | 0층 순회로 단순 | 중위 순회 |
| 메모리 | 노드당 포인터 평균 1/(1-p)개 | 노드당 포인터 2~3개 |
| 동시성 | 지역적 포인터 변경이라 락 없는 구현이 비교적 쉬움 | 회전이 넓은 범위를 건드림 |

최악 보장이 꼭 필요하면 트리가 낫다. 구현 단순성과 범위 조회, 동시성이 중요하면 스킵 리스트가 유리하다.

## 4. 실무에서 만나는 곳

- **Redis Sorted Set**: `ZADD`, `ZRANGE`, `ZRANK` 뒤에 스킵 리스트가 있다. 원소 수가 적을 때는 압축된 listpack 형식으로 저장하다가, 기본 설정(`zset-max-listpack-entries 128`, `zset-max-listpack-value 64`)을 넘으면 스킵 리스트와 해시 테이블 조합으로 바꾼다. 해시 테이블은 멤버로 점수를 O(1)에 찾고, 스킵 리스트는 점수 순서와 순위를 맡는다.
- **Java `ConcurrentSkipListMap`**: 정렬된 동시성 맵이 필요할 때 쓰는 표준 라이브러리 구현이다. `TreeMap`을 `synchronized`로 감싸는 것보다 읽기·쓰기 경합에 강하다.
- **LSM 트리 저장소의 memtable**: 쓰기를 먼저 메모리의 정렬 구조에 쌓는 저장소들이 스킵 리스트를 자주 쓴다. LevelDB 의 memtable 과 RocksDB 의 기본 memtable 이 스킵 리스트다.

예를 들어 Redis 로 랭킹을 만들면 이렇다.

```bash
ZADD ranking 1200 user:1 980 user:2 1530 user:3
ZRANGE ranking 0 9 REV WITHSCORES  # 상위 10명
ZREVRANK ranking user:2            # user:2 의 순위
```

지연 작업 큐도 같은 구조다. 실행 시각을 점수로 넣고 `ZRANGE queue -inf <now> BYSCORE`로 실행할 작업을 꺼낸다.

## 실무에서는

직접 스킵 리스트를 짤 일은 드물다. 대신 **Redis ZSET 이나 `ConcurrentSkipListMap` 의 비용이 왜 O(log n)인지** 알면 설계 판단이 빨라진다. 순위 조회가 잦은 랭킹, 시각 순으로 꺼내는 지연 큐, 범위 조회가 많은 정렬 캐시가 스킵 리스트가 잘 맞는 자리다. 면접에서는 "재균형 없이 확률로 균형을 맞춘다"와 "범위 조회가 쉽다" 두 가지가 핵심이다.

## 정리

| 질문 | 답 |
|---|---|
| 무엇인가 | 정렬된 연결 리스트 위에 확률적으로 급행 층을 쌓은 구조 |
| 비용 | 검색·삽입·삭제 평균 O(log n), 최악 O(n) |
| 장점 | 재균형 없음, 범위 조회 단순, 동시성 구현이 비교적 쉬움 |
| 어디서 쓰나 | Redis Sorted Set, Java ConcurrentSkipListMap, LSM 저장소 memtable |

## 참고

- [Redis sorted sets](https://redis.io/docs/latest/develop/data-types/sorted-sets/)
- [Redis ZRANGE](https://redis.io/docs/latest/commands/zrange/)
- [Java ConcurrentSkipListMap](https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/concurrent/ConcurrentSkipListMap.html)
