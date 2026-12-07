---
title: "트라이 자동완성"
description: "접두사 검색을 빠르게 하는 트라이 자료구조의 구조와 Kotlin 구현, 노드별 상위 K개 캐시로 자동완성을 만드는 방법을 정리합니다."
pubDate: "2026-12-08T08:40:00+09:00"
category: "CS"
tags: ["trie", "autocomplete", "prefix-search", "algorithm", "kotlin"]
---
검색창에 "ap"까지 치면 "apple", "apply"가 바로 떠야 한다. 단어 목록을 매번 훑으면 단어 수에 비례해 느려진다. 이 글은 접두사 검색용 자료구조 **트라이**(Trie)의 구조와 Kotlin 구현, 그리고 자동완성에 맞게 노드마다 상위 K개를 캐시하는 방법을 정리한다.

## 문제 상황

가장 단순한 자동완성은 이렇다.

```kotlin
fun suggest(words: List<String>, prefix: String): List<String> =
    words.filter { it.startsWith(prefix) }.take(5)
```

단어가 N개면 키 입력 한 번마다 N개를 다 본다. DB 로 옮기면 `LIKE 'ap%'` 가 되고, 인덱스를 탈 수는 있지만 입력마다 DB 왕복이 생긴다. 키 입력마다 호출되는 기능이라 호출 수가 많다.

원하는 것은 **입력 길이에만 비례하는 탐색**이다.

## 1. 구조: 접두사를 공유하는 트리

트라이는 문자열을 한 글자씩 간선으로 쪼개 저장한다. 같은 접두사를 가진 단어는 같은 경로를 공유한다. 단어가 끝나는 노드에는 `isWord` 표시를 단다.

- **삽입**: 단어 길이 L 만큼 내려가며 없는 노드를 만든다. O(L).
- **접두사 찾기**: 접두사 길이 P 만큼 내려간다. O(P). 전체 단어 수와 무관하다.
- **자동완성**: 접두사 노드 아래 서브트리를 훑어 단어를 모은다. 서브트리 크기에 비례한다.

![입력 "ap"는 두 노드만 내려가고, 그 아래 서브트리에서 apple·apply·apt를 모은다](./img-1.svg)

## 2. Kotlin 구현

```kotlin
class Trie {
    private class Node {
        val children = HashMap<Char, Node>()
        var isWord = false
    }

    private val root = Node()

    fun insert(word: String) {
        var node = root
        for (ch in word) node = node.children.getOrPut(ch) { Node() }
        node.isWord = true
    }

    fun startsWith(prefix: String, limit: Int = 5): List<String> {
        var node = root
        for (ch in prefix) node = node.children[ch] ?: return emptyList()
        val result = mutableListOf<String>()
        collect(node, StringBuilder(prefix), result, limit)
        return result
    }

    private fun collect(node: Node, path: StringBuilder, out: MutableList<String>, limit: Int) {
        if (out.size >= limit) return
        if (node.isWord) out += path.toString()
        for ((ch, child) in node.children.toSortedMap()) {
            path.append(ch)
            collect(child, path, out, limit)
            path.deleteCharAt(path.length - 1)
            if (out.size >= limit) return
        }
    }
}

fun main() {
    val trie = Trie()
    listOf("apple", "apply", "apt", "banana").forEach(trie::insert)
    println(trie.startsWith("ap")) // [apple, apply, apt]
}
```

자식을 `HashMap<Char, Node>` 로 둔 이유는 한글처럼 알파벳이 큰 문자 집합에서도 메모리를 낭비하지 않기 위해서다. 영문 소문자만 다룬다면 크기 26 배열이 더 빠르다.

## 3. 자동완성용 개선: 노드마다 상위 K개를 저장

위 구현은 사전순으로 5개를 준다. 실제 자동완성은 **많이 검색된 순**이어야 한다. 접두사가 짧으면("a") 서브트리가 거의 전체라서 매번 훑으면 느리다.

해결책은 **삽입할 때 경로 위 모든 노드에 상위 K개를 미리 저장**하는 것이다. 조회는 접두사 노드까지 내려가서 저장된 목록을 그대로 돌려준다.

```kotlin
class TopKTrie(private val k: Int = 5) {
    private class Node {
        val children = HashMap<Char, Node>()
        val top = mutableListOf<Pair<String, Long>>() // (단어, 점수)
    }

    private val root = Node()

    fun upsert(word: String, score: Long) {
        var node = root
        update(node, word, score)
        for (ch in word) {
            node = node.children.getOrPut(ch) { Node() }
            update(node, word, score)
        }
    }

    private fun update(node: Node, word: String, score: Long) {
        node.top.removeIf { it.first == word }
        node.top += word to score
        node.top.sortByDescending { it.second }
        if (node.top.size > k) node.top.removeAt(node.top.lastIndex)
    }

    fun suggest(prefix: String): List<String> {
        var node = root
        for (ch in prefix) node = node.children[ch] ?: return emptyList()
        return node.top.map { it.first }
    }
}

fun main() {
    val trie = TopKTrie(k = 2)
    trie.upsert("apple", 10)
    trie.upsert("apply", 30)
    trie.upsert("apt", 20)
    println(trie.suggest("ap"))  // [apply, apt]
    println(trie.suggest("app")) // [apply, apple]
}
```

- 조회: O(P). 서브트리를 훑지 않는다.
- 갱신: O(L × K log K). 단어 길이만큼 노드를 고친다.
- 메모리: 노드마다 K개를 들고 있으니 K 를 크게 잡으면 늘어난다.

주의할 점이 하나 있다. 이 구현은 **점수가 내려가는 경우**를 정확히 처리하지 못한다. 상위 K개에서 밀려난 단어가 다시 올라와야 할 때, 노드에 그 단어가 없으니 서브트리를 다시 훑어 채워야 한다. 그래서 실무에서는 점수를 실시간으로 바꾸기보다 **주기적으로 트라이를 새로 만들어 교체**하는 쪽이 단순하다.

## 실무에서는

- 단어 목록이 수십만 개 이하이고 자주 안 바뀌면, 앱 메모리에 트라이를 올리고 배치로 다시 만드는 것으로 충분하다.
- 서버가 여러 대면 각자 같은 데이터로 트라이를 만든다. 쓰기가 없으니 동기화 문제가 없다.
- 오타 보정, 형태소, 초성 검색까지 필요하면 Elasticsearch 의 completion suggester 같은 전용 도구를 검토한다.
- 인기 검색어 점수 자체는 [Space-Saving Top-K](../space-saving-top-k/) 같은 스트리밍 집계로 모으고, 그 결과로 트라이를 만드는 조합도 가능하다.

## 정리

| 방법 | 조회 비용 | 갱신 비용 | 순서 |
|---|---|---|---|
| 리스트 `startsWith` | O(N × P) | O(1) | 임의 |
| DB `LIKE 'p%'` | 인덱스 범위 스캔 + 왕복 | INSERT | 정렬 쿼리 |
| 트라이 | O(P + 서브트리) | O(L) | 사전순 |
| 트라이 + 노드별 Top-K | O(P) | O(L × K log K) | 점수순 |

면접에서는 "트라이 조회가 왜 단어 수와 무관한가"와 "짧은 접두사에서 서브트리 탐색이 느려지는 문제를 어떻게 푸는가"가 핵심이다.
