---
title: "아호-코라식 금칙어 필터"
description: "금칙어가 수천 개일 때 본문을 한 번만 훑어 모든 금칙어를 찾는 아호-코라식 알고리즘을 Kotlin 코드로 정리합니다."
pubDate: "2026-12-15T08:22:11+09:00"
category: "CS"
tags: ["algorithm", "aho-corasick", "trie", "string-matching", "kotlin"]
---
게시판·채팅·리뷰에 금칙어 필터를 붙이면 처음엔 `contains` 반복으로 충분해 보인다. 금칙어가 수천 개로 늘면 글 하나 검사에 금칙어 수만큼 본문을 다시 훑게 된다. 이 글은 **본문을 한 번만 읽고 모든 금칙어를 찾는** 아호-코라식(Aho-Corasick) 알고리즘을 정리한다. 코드는 Kotlin 이다.

## 문제 상황

가장 단순한 구현은 이렇다.

```kotlin
fun findBannedWords(text: String, banned: List<String>): List<String> =
    banned.filter { text.contains(it) }
```

- 금칙어 `k` 개, 본문 길이 `n` 이면 대략 **O(n × k)** 만큼 문자를 비교한다.
- 금칙어가 늘수록 요청 하나의 비용이 같이 늘어난다.
- 정규식 하나로 `a|b|c|...` 를 묶어도, 엔진과 패턴에 따라 성능이 달라서 예측하기 어렵다.

원하는 것은 금칙어 개수와 상관없이 **본문 길이에 비례하는** 검사다.

## 1. 트라이로 금칙어를 한데 모은다

금칙어들을 트라이(trie)에 넣으면 공통 접두사를 한 번만 저장한다. 트라이 자체는 [트라이 자동완성](../trie-autocomplete/)에서 다뤘다.

트라이만으로는 부족하다. 본문의 각 위치에서 트라이를 처음부터 다시 타면 여전히 O(n × 최장 금칙어 길이)다. 아호-코라식은 여기에 **실패 링크**를 더한다.

## 2. 실패 링크: 틀렸을 때 처음으로 돌아가지 않는다

실패 링크는 "지금까지 읽은 문자열의 **가장 긴 접미사**이면서 트라이에 있는 접두사"로 가는 링크다.

예를 들어 금칙어가 `he`, `she`, `his`, `hers` 라고 하자. 본문에서 `she` 까지 읽었다면,

- `she` 의 접미사 `he` 도 트라이에 있다.
- 그래서 `she` 노드의 실패 링크는 `he` 노드를 가리킨다.
- `she` 를 찾는 순간 실패 링크를 따라 **`he` 도 함께 찾는다**.

다음 문자가 트라이에 없으면 처음으로 돌아가지 않고 실패 링크로 옮겨 가서 이어서 비교한다. 본문 문자는 **딱 한 번씩만** 읽는다.

![본문 ushers를 읽으며 she를 찾고, 실패 링크로 he를 함께 찾은 뒤, he 노드에서 이어서 hers까지 찾는 과정](./img-1.svg)

## 3. Kotlin 구현

```kotlin
class AhoCorasick(words: Collection<String>) {
    private class Node {
        val next = HashMap<Char, Node>()
        var fail: Node? = null
        val outputs = mutableListOf<String>()
    }

    private val root = Node()

    init {
        words.filter { it.isNotEmpty() }.forEach(::insert)
        buildFailureLinks()
    }

    private fun insert(word: String) {
        var node = root
        for (ch in word) node = node.next.getOrPut(ch) { Node() }
        node.outputs += word
    }

    // BFS 로 얕은 노드부터 실패 링크를 채운다.
    private fun buildFailureLinks() {
        val queue = ArrayDeque<Node>()
        for (child in root.next.values) {
            child.fail = root
            queue.addLast(child)
        }
        while (queue.isNotEmpty()) {
            val current = queue.removeFirst()
            for ((ch, child) in current.next) {
                var f = current.fail
                while (f != null && ch !in f.next) f = f.fail
                child.fail = f?.next?.get(ch) ?: root
                // 실패 링크 쪽에서 끝나는 단어도 여기서 함께 끝난다.
                child.outputs += child.fail!!.outputs
                queue.addLast(child)
            }
        }
    }

    data class Match(val word: String, val start: Int)

    fun search(text: String): List<Match> {
        val matches = mutableListOf<Match>()
        var node = root
        for ((i, ch) in text.withIndex()) {
            while (node !== root && ch !in node.next) node = node.fail!!
            node = node.next[ch] ?: root
            for (word in node.outputs) matches += Match(word, i - word.length + 1)
        }
        return matches
    }
}
```

```kotlin
val filter = AhoCorasick(listOf("he", "she", "his", "hers"))
println(filter.search("ushers"))
// [Match(word=she, start=1), Match(word=he, start=2), Match(word=hers, start=2)]
```

- **구축**: 금칙어 전체 길이 합에 비례한다. 서버 시작이나 금칙어 변경 시 한 번만 한다.
- **검색**: 본문 길이 `n` 과 찾은 개수 `z` 에 비례한다, **O(n + z)**. 금칙어가 1,000개든 10,000개든 본문을 한 번 읽는다.

## 4. 실무에서 붙일 때

- **불변 객체로 만들고 통째로 교체한다.** 금칙어가 바뀌면 새 오토마톤을 만들어 참조만 바꾼다(`AtomicReference` 나 `@Volatile` 필드). 검색 중인 요청은 이전 것을 그대로 쓴다.
- **정규화는 검색 전에 한다.** 대소문자, 전각·반각, 공백·특수문자 끼워 넣기(`금 칙 어`) 같은 우회는 오토마톤이 아니라 입력 정규화에서 막는다. 정규화하면 원문 위치가 달라지므로, 마스킹까지 하려면 위치 매핑을 같이 들고 다녀야 한다.
- **겹치는 매치를 어떻게 다룰지 정한다.** 위 예처럼 `she` 와 `he` 가 함께 나온다. 차단만 하면 상관없지만, `*` 로 가릴 때는 가장 긴 매치를 우선하는 식으로 규칙을 정한다.
- **오탐을 받아들일 수준을 정한다.** 부분 문자열 매칭이라 다른 단어 안에 금칙어가 들어 있으면 걸린다. 예외 단어 목록을 함께 두는 경우가 많다.

## 정리

| 방식 | 검색 비용 | 금칙어 증가 영향 | 비고 |
|---|---|---|---|
| `contains` 반복 | O(n × k) | 비례해서 느려짐 | 구현이 가장 쉬움 |
| 큰 정규식 하나 | 엔진·패턴에 따라 다름 | 예측 어려움 | 패턴 관리가 어려움 |
| 트라이만 | O(n × 최장 길이) | 작음 | 위치마다 처음부터 다시 탐색 |
| 아호-코라식 | **O(n + z)** | 거의 없음 | 구축 비용은 한 번 |

금칙어가 수십 개면 `contains` 로도 충분하다. 수백·수천 개로 늘고 요청마다 검사해야 한다면 **트라이 + 실패 링크**로 본문을 한 번만 읽는 것이 핵심이다. 면접에서는 "실패 링크가 무엇을 가리키는지"와 "왜 출력 목록을 실패 링크 쪽에서 이어받는지"를 설명할 수 있으면 된다.
