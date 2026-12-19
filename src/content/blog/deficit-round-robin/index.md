---
title: "Deficit Round Robin 공정 큐"
description: "테넌트마다 작업 크기가 다를 때 Deficit Round Robin으로 처리량을 공정하게 나누는 방법을 정리합니다."
pubDate: "2026-12-19T18:07:25+09:00"
category: "CS"
tags: ["algorithm", "fair-queuing", "deficit-round-robin", "multi-tenant", "kotlin"]
---
여러 테넌트가 작업 큐 하나를 같이 쓰면, 작업을 많이 넣는 테넌트가 큐를 차지한다. 테넌트마다 순서대로 하나씩 꺼내는 라운드 로빈으로 바꿔도 끝나지 않는다. 작업 **크기**가 다르면 큰 작업을 넣는 테넌트가 여전히 더 많은 처리 시간을 가져간다.

이 글은 작업 크기까지 따져서 처리량을 나누는 **Deficit Round Robin**(DRR)을 정리한다. 예시는 Kotlin 이다.

## 문제 상황

리포트 생성 작업을 워커 하나가 처리한다고 하자. 테넌트 A 는 1만 행짜리 리포트를, 테넌트 B 는 100행짜리 리포트를 넣는다.

- FIFO: A 가 작업을 100개 먼저 넣으면 B 는 A 의 작업이 다 끝날 때까지 기다린다.
- 단순 라운드 로빈: A 하나, B 하나씩 번갈아 꺼낸다. 횟수는 같지만 처리 시간은 A 가 100배 더 쓴다.

원하는 것은 "횟수"가 아니라 "일의 양"을 나누는 것이다.

## 방법 1. 단순 라운드 로빈

테넌트별 큐를 두고 차례대로 하나씩 꺼낸다.

- **크기 반영: 불가**
- 장점: 구현이 가장 단순하다.
- 단점: 큰 작업을 넣는 테넌트가 처리 시간을 더 가져간다.

## 방법 2. Deficit Round Robin

테넌트마다 **deficit 카운터**를 둔다. 라운드가 돌아올 때마다 카운터에 고정된 양(quantum)을 더한다. 큐 맨 앞 작업 크기가 카운터보다 작거나 같으면 꺼내고, 그 크기만큼 카운터를 뺀다. 카운터가 모자라면 다음 테넌트로 넘어가고, 남은 카운터는 다음 라운드로 이월한다.

- **크기 반영: 가능**
- 장점: 작업 하나 꺼낼 때 O(1)이다. 큰 작업도 카운터가 쌓이면 결국 처리되므로 굶지 않는다.
- 단점: 작업 크기를 미리 알거나 추정해야 한다. quantum 이 너무 작으면 빈 라운드가 많아진다.

```kotlin
data class Job(val tenantId: String, val cost: Int, val payload: String)

class DeficitRoundRobin(private val quantum: Int) {
    private val queues = LinkedHashMap<String, ArrayDeque<Job>>()
    private val deficits = HashMap<String, Int>()
    private val active = ArrayDeque<String>()

    fun enqueue(job: Job) {
        val queue = queues.getOrPut(job.tenantId) { ArrayDeque() }
        if (queue.isEmpty() && job.tenantId !in active) {
            active.addLast(job.tenantId)
            deficits[job.tenantId] = 0
        }
        queue.addLast(job)
    }

    fun nextRound(): List<Job> {
        val served = mutableListOf<Job>()
        repeat(active.size) {
            val tenant = active.removeFirst()
            val queue = queues.getValue(tenant)
            var deficit = deficits.getValue(tenant) + quantum

            while (queue.isNotEmpty() && queue.first().cost <= deficit) {
                val job = queue.removeFirst()
                deficit -= job.cost
                served += job
            }

            if (queue.isEmpty()) {
                deficits.remove(tenant)
            } else {
                deficits[tenant] = deficit
                active.addLast(tenant)
            }
        }
        return served
    }
}
```

quantum 500으로 A 에 크기 1000 작업 2개, B 에 크기 100 작업 8개를 넣고 라운드를 돌려 본다.

```kotlin
val drr = DeficitRoundRobin(quantum = 500)
repeat(2) { drr.enqueue(Job("A", 1000, "a$it")) }
repeat(8) { drr.enqueue(Job("B", 100, "b$it")) }
repeat(4) { round -> println("${round + 1}: " + drr.nextRound().joinToString { it.payload }) }
```

```text
1: b0, b1, b2, b3, b4
2: a0, b5, b6, b7
3:
4: a1
```

![quantum 500일 때 A는 두 라운드에 걸쳐 카운터를 모아 1000짜리 작업을 꺼내고, B는 라운드마다 100짜리 작업 다섯 개를 꺼내서 2라운드까지 처리량이 1000 대 800으로 비슷하게 나뉜다](./img-1.svg)

1. 1라운드: A 의 카운터는 500이다. 맨 앞 작업(1000)을 꺼내지 못하고 500을 이월한다. B 는 500으로 100짜리 다섯 개를 꺼낸다.
2. 2라운드: A 는 이월한 500에 500을 더해 1000이 된다. a0 를 꺼낸다. B 는 남은 세 개를 꺼내고 큐가 빈다.
3. 3라운드: B 는 빠졌다. A 는 다시 카운터만 쌓는다. 꺼낸 작업이 없는 빈 라운드다.
4. 4라운드: A 가 a1 을 꺼내고 끝난다.

2라운드까지 꺼낸 일의 양은 A 1000, B 800이다. 작업 개수는 1 대 8이지만 일의 양은 비슷하게 나뉜다.

큐가 비면 카운터를 버린다는 점이 중요하다. 다시 작업이 들어오면 0부터 시작한다. 쉬던 테넌트가 카운터를 모아 두었다가 한 번에 몰아 쓰는 것을 막는다.

## 방법 3. 가중치를 준 DRR

테넌트 등급마다 quantum 을 다르게 준다. 유료 등급은 quantum 2배, 무료 등급은 1배로 두면 처리량이 2:1 로 나뉜다.

- **크기 반영: 가능**
- 장점: 공정성과 등급 차등을 한 구조로 처리한다.
- 단점: 가중치 설정이 늘어나면 운영자가 결과를 예측하기 어렵다.

가중치 분배 자체는 [가중치 라운드 로빈](../smooth-weighted-round-robin/)과 비슷한 고민이다. 차이는 DRR 이 작업 크기를 함께 본다는 점이다.

## 실무에서는

- 작업 크기(cost)는 정확할 필요가 없다. 행 수, 파일 크기, 지난 실행 시간 같은 **추정치**로 충분하다.
- quantum 은 보통 작업 크기의 최댓값 근처로 잡는다. 그래야 한 라운드에 테넌트마다 최소 하나는 꺼낸다. 위 예시의 3라운드처럼 빈 라운드가 생기는 것은 quantum(500)이 최대 작업 크기(1000)보다 작아서다.
- 요청 자체를 막는 것은 [토큰 버킷](../token-bucket-rate-limiter/) 같은 레이트 리미터의 일이다. DRR 은 이미 들어온 작업의 **처리 순서**를 정한다. 둘은 같이 쓴다.

## 정리

| 방법 | 크기 반영 | 꺼내기 비용 | 공정성 |
|---|---|---|---|
| FIFO | 불가 | O(1) | 먼저 많이 넣은 테넌트가 막음 |
| 라운드 로빈 | 불가 | O(1) | 횟수만 공정, 처리 시간은 불공정 |
| DRR | 가능 | O(1) | 일의 양 기준으로 공정 |
| 가중 DRR | 가능 | O(1) | 일의 양 기준, 등급 차등 |
