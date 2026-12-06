---
title: "위상 정렬"
description: "의존 관계가 있는 작업의 실행 순서를 정하는 위상 정렬(Kahn 알고리즘)과 순환 의존 검출을 Kotlin 코드로 정리합니다."
pubDate: "2026-12-05T08:20:00+09:00"
category: "CS"
tags: ["algorithm", "topological-sort", "graph", "dag", "kotlin"]
---
작업 사이에 "A가 끝나야 B를 할 수 있다"는 조건이 있으면 실행 순서를 정해야 한다. 작업이 몇 개일 땐 손으로 줄 세우면 되지만, 수십 개가 되고 서로 얽히면 사람이 순서를 관리하기 어렵다. 이 글은 이런 순서를 자동으로 정하는 **위상 정렬**(topological sort)과 순환 의존을 잡아내는 방법을 정리한다.

예시 코드는 Kotlin이다.

## 문제 상황

배치 작업 다섯 개가 있다고 하자.

- `loadUsers`, `loadProducts`는 아무 의존이 없다.
- `loadOrders`는 `loadUsers`, `loadProducts`가 끝나야 한다.
- `buildReport`는 `loadOrders`가 끝나야 한다.
- `sendMail`은 `buildReport`가 끝나야 한다.

등록 순서대로 실행하면 `loadOrders`가 `loadUsers`보다 먼저 돌 수 있다. 그러면 빈 데이터로 집계하고, 오류 없이 **틀린 결과**가 나온다.

더 나쁜 경우도 있다. 누군가 `loadUsers`가 `sendMail`에 의존하게 바꾸면 의존이 **순환**한다. 이때는 어떤 순서로도 실행할 수 없다. 실행 전에 이걸 알려 줘야 한다.

실무에서 같은 문제가 나오는 곳은 많다.

- 배치·워크플로 작업의 실행 순서
- 빌드 도구의 모듈 빌드 순서
- Spring 빈 생성 순서, 테이블 생성·삭제 순서(외래 키)
- 패키지 매니저의 설치 순서

## 개념: 방향 그래프와 진입 차수

작업을 노드, "A 다음에 B"를 A → B 화살표로 그리면 방향 그래프가 된다. 순환이 없는 방향 그래프를 **DAG**(Directed Acyclic Graph)라고 한다. 위상 정렬은 DAG의 모든 화살표가 앞에서 뒤로 향하도록 노드를 한 줄로 세우는 것이다.

핵심 개념은 **진입 차수**(in-degree)다. 노드로 들어오는 화살표 수, 즉 아직 끝나지 않은 선행 작업 수다. 진입 차수가 0이면 지금 바로 실행할 수 있다.

## 방법 1. Kahn 알고리즘 (큐)

- **순환 검출: 가능.** 결과 길이로 판단한다.
- 장점: 반복문이라 깊은 그래프에서도 스택 오버플로가 없다. "지금 실행 가능한 작업"이 큐에 그대로 드러나 병렬 실행으로 넓히기 쉽다.
- 단점: 진입 차수 맵을 따로 관리해야 한다.

절차는 이렇다.

1. 모든 노드의 진입 차수를 센다.
2. 진입 차수가 0인 노드를 큐에 넣는다.
3. 큐에서 하나 꺼내 결과에 붙이고, 그 노드가 가리키는 이웃의 진입 차수를 1씩 줄인다. 0이 된 이웃은 큐에 넣는다.
4. 큐가 빌 때까지 반복한다.
5. 결과 길이가 노드 수보다 짧으면 **순환**이 있다. 순환에 걸린 노드는 진입 차수가 끝내 0이 되지 않기 때문이다.

![진입 차수가 0인 작업부터 꺼내고, 꺼낼 때마다 다음 작업의 차수가 줄어 0이 되면 큐에 들어가 다섯 작업이 모두 결과에 담긴다](./img-1.svg)

```kotlin
class CyclicDependencyException(val remaining: Set<String>) :
    IllegalStateException("순환 의존이 있습니다: $remaining")

fun topologicalSort(dependencies: Map<String, List<String>>): List<String> {
    // dependencies: 작업 -> 그 작업이 먼저 끝나야 하는 선행 작업 목록
    val nodes = dependencies.keys + dependencies.values.flatten()
    val inDegree = nodes.associateWith { 0 }.toMutableMap()
    val next = mutableMapOf<String, MutableList<String>>()

    for ((task, prerequisites) in dependencies) {
        for (prerequisite in prerequisites) {
            next.getOrPut(prerequisite) { mutableListOf() }.add(task)
            inDegree[task] = inDegree.getValue(task) + 1
        }
    }

    val ready = ArrayDeque(nodes.filter { inDegree.getValue(it) == 0 })
    val order = mutableListOf<String>()

    while (ready.isNotEmpty()) {
        val current = ready.removeFirst()
        order += current
        for (neighbor in next[current].orEmpty()) {
            inDegree[neighbor] = inDegree.getValue(neighbor) - 1
            if (inDegree.getValue(neighbor) == 0) ready.addLast(neighbor)
        }
    }

    if (order.size < nodes.size) {
        throw CyclicDependencyException(nodes - order.toSet())
    }
    return order
}

fun main() {
    val jobs = mapOf(
        "loadUsers" to emptyList(),
        "loadProducts" to emptyList(),
        "loadOrders" to listOf("loadUsers", "loadProducts"),
        "buildReport" to listOf("loadOrders"),
        "sendMail" to listOf("buildReport"),
    )
    println(topologicalSort(jobs))
    // [loadUsers, loadProducts, loadOrders, buildReport, sendMail]
}
```

시간 복잡도는 노드 수 V, 화살표 수 E일 때 O(V + E)다. **노드와 화살표를 한 번씩만** 보기 때문이다.

Kotlin 2.x로 실행해 보면 주석의 순서가 그대로 나온다. 여기에 `loadUsers`가 `sendMail`에 의존하도록 한 줄을 바꾸면 이렇게 실패한다.

```text
순환 의존이 있습니다: [loadUsers, loadOrders, buildReport, sendMail]
```

예외에 남은 노드를 담아 둔 이유가 있다. "순환이 있다"만으로는 고치기 어렵다. 남은 노드에는 순환에 걸린 노드와 그 뒤에 매달린 노드가 함께 들어 있어서, 어디부터 봐야 할지 범위를 좁혀 준다.

## 방법 2. DFS 후위 순회

- **순환 검출: 가능.** 방문 상태 3단계로 판단한다.
- 장점: 진입 차수를 세지 않는다. 순환이 있으면 **순환 경로 자체**를 바로 뽑을 수 있다.
- 단점: 재귀라 그래프가 아주 깊으면 스택 오버플로 위험이 있다.

각 노드를 깊이 우선으로 방문하고, 선행 작업을 모두 방문한 뒤 자기 자신을 결과에 붙인다. 방문 상태를 "방문 전 / 방문 중 / 완료" 셋으로 나누고, **방문 중인 노드를 다시 만나면 순환**이다.

```kotlin
fun topologicalSortDfs(dependencies: Map<String, List<String>>): List<String> {
    val visiting = mutableSetOf<String>()
    val done = mutableSetOf<String>()
    val order = mutableListOf<String>()

    fun visit(task: String, path: List<String>) {
        if (task in done) return
        check(task !in visiting) { "순환 의존: ${(path + task).joinToString(" -> ")}" }
        visiting += task
        for (prerequisite in dependencies[task].orEmpty()) {
            visit(prerequisite, path + task)
        }
        visiting -= task
        done += task
        order += task
    }

    dependencies.keys.forEach { visit(it, emptyList()) }
    return order
}
```

같은 작업 목록이면 결과는 Kahn과 같다. 순환을 넣으면 경로가 그대로 찍힌다. 화살표는 "먼저 끝나야 하는 작업" 방향이다.

```text
순환 의존: loadUsers -> sendMail -> buildReport -> loadOrders -> loadUsers
```

## 비교

| 기준 | Kahn (큐) | DFS 후위 순회 |
| --- | --- | --- |
| 시간 복잡도 | O(V + E) | O(V + E) |
| 구현 방식 | 반복문 | 재귀 |
| 순환 검출 | 결과 길이로 판단 | 방문 중 노드 재방문 |
| 순환 경로 출력 | 따로 추적 필요 | 쉽다 |
| 병렬 실행으로 확장 | 쉽다 (큐 = 실행 가능 목록) | 어렵다 |

## 실무에서는

- 작업 순서를 코드에 하드코딩하지 말고, **의존 관계만 선언**하게 한다. 순서는 위상 정렬이 계산한다. 작업을 추가할 때 전체 순서를 다시 생각할 필요가 없다.
- 순환 검사는 **실행 전에, 가능하면 CI에서** 한다. 새벽 배치가 돌다가 순환으로 멈추는 것보다 PR 단계에서 막는 편이 싸다.
- 위상 정렬 결과는 하나가 아닐 수 있다. 위 예시에서 `loadUsers`와 `loadProducts`는 어느 쪽이 먼저여도 맞다. 결과가 실행마다 달라지면 로그 비교가 어려우니, 같은 차수 안에서는 이름순처럼 **정렬 기준을 고정**하는 게 좋다(큐 대신 `PriorityQueue`).
- Kahn 알고리즘에서 같은 시점에 큐에 있는 작업들은 서로 의존이 없다. 이 성질을 쓰면 단계별 **병렬 실행**으로 넓힐 수 있다.

## 정리

| 항목 | 내용 |
| --- | --- |
| 쓰는 곳 | 작업·빌드·설치·테이블 생성 순서처럼 의존이 있는 순서 결정 |
| 전제 | 순환이 없는 방향 그래프(DAG) |
| 기본 선택 | Kahn 알고리즘 (반복문, 병렬 확장 쉬움) |
| 순환 경로가 필요하면 | DFS 후위 순회 |
| 복잡도 | O(V + E) |
