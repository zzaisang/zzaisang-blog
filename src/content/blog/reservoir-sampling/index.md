---
title: "Reservoir Sampling"
description: "전체 개수를 모르는 스트림에서 k개를 균등한 확률로 뽑는 Reservoir Sampling의 동작과 로그·트레이스 샘플링 활용을 정리합니다."
pubDate: "2026-12-03T08:20:00+09:00"
category: "CS"
tags: ["reservoir-sampling", "sampling", "streaming", "kotlin", "algorithm"]
---
"오늘 난 에러 중 예시 100건만 보여 줘"라는 요구가 있다고 하자. 처음 100건만 저장하면 아침 에러만 남는다. 전부 저장했다가 무작위로 고르면 메모리가 전체 개수만큼 든다. 이 글은 **전체 개수를 모르는 스트림에서 k개를 균등하게 뽑는** Reservoir Sampling을 정리한다.

예시 코드는 Kotlin이다.

## 문제 상황

```kotlin
val samples = mutableListOf<ErrorEvent>()

fun record(event: ErrorEvent) {
    if (samples.size < 100) samples += event
}
```

이 코드는 **앞쪽 100건**만 남긴다. 새벽에 배포가 깨져 에러가 몰렸다면 표본은 전부 새벽 에러다. 오후에 생긴 다른 종류의 에러는 한 건도 안 보인다.

원하는 건 "지금까지 들어온 n건 중 어느 것이든 뽑힐 확률이 똑같이 k/n"인 표본이다. 그런데 n은 스트림이 끝나야 안다.

## 1. 동작

저장소(reservoir) k칸을 둔다. i번째 원소(1부터 센다)가 들어올 때마다 다음 중 하나다.

1. **i ≤ k**: 그냥 저장소에 넣는다.
2. **i > k**: 0 이상 i 미만의 난수 j를 뽑는다. **j < k 이면** 저장소의 j번 칸을 새 원소로 바꾼다. 아니면 버린다.

결국 i번째 원소는 **k/i 확률로** 들어오고, 들어올 때 기존 원소 하나를 무작위로 밀어낸다. 뒤로 갈수록 들어오기 어려워지고, 앞에서 들어온 원소는 밀려날 기회가 많아진다. 이 둘이 정확히 상쇄된다.

![저장소 4칸이 찬 뒤 i번째 원소가 들어올 확률은 4/i로 줄어들고, 들어올 때는 무작위 칸 하나를 교체한다](./img-1.svg)

## 2. 왜 균등한가

원소 하나가 끝까지 남을 확률을 보면 된다. k=1, 스트림 길이 n으로 줄여 보자.

- i번째 원소가 들어올 확률: 1/i
- 그 뒤 (i+1)번째가 밀어내지 않을 확률: i/(i+1)
- … n번째가 밀어내지 않을 확률: (n−1)/n

곱하면 1/i × i/(i+1) × … × (n−1)/n = **1/n** 이다. 분자와 분모가 연쇄로 지워진다. k칸일 때도 같은 방식으로 k/n이 나온다.

## 3. 구현

```kotlin
import java.util.concurrent.ThreadLocalRandom

class Reservoir<T>(private val capacity: Int) {
    private val items = ArrayList<T>(capacity)
    private var seen = 0L

    fun add(item: T) {
        seen++
        if (items.size < capacity) {
            items += item
            return
        }
        val j = ThreadLocalRandom.current().nextLong(seen)
        if (j < capacity) items[j.toInt()] = item
    }

    fun snapshot(): List<T> = items.toList()
}
```

메모리는 **k칸 + 카운터 하나**다. 스트림 길이와 상관없다. 원소마다 난수 한 번, 상수 시간이다.

정말 균등한지 돌려 봤다. 1부터 100까지를 k=10으로 10만 번 뽑고, 각 숫자가 뽑힌 비율을 셌다.

```kotlin
val trials = 100_000
val hits = IntArray(101)
repeat(trials) {
    val r = Reservoir<Int>(10)
    for (x in 1..100) r.add(x)
    for (x in r.snapshot()) hits[x]++
}
val ratios = (1..100).map { hits[it].toDouble() / trials }
check(ratios.all { it in 0.095..0.105 })
```

100개 숫자 모두 0.098~0.102 사이였다. 기대값 k/n = 10/100 = 0.1이다. 맨 앞 숫자(1)와 맨 뒤 숫자(100)도 각각 0.1004, 0.1009로 차이가 없었다.

이 클래스는 스레드 안전하지 않다. 여러 스레드가 기록하면 `add`를 동기화하거나, 스레드별 저장소를 두고 나중에 합친다.

## 4. 실무에서 쓰는 곳

- **에러·슬로 쿼리 예시 수집**: 하루 동안 시간대 편향 없이 대표 예시 k건을 남긴다.
- **트레이스·로그 샘플링**: "초당 최대 N건만 내보내기"를 구간마다 저장소를 비우는 방식으로 구현할 수 있다. 앞쪽 N건만 보내는 방식보다 구간 전체를 고르게 대표한다.
- **대용량 파일·테이블 표본**: 전체 행 수를 미리 세지 않고 한 번 훑으면서 k행을 뽑는다.

## 5. 주의할 점

- **가중치가 있으면 다른 알고리즘이다.** "느린 요청일수록 더 자주 뽑기"처럼 가중치가 필요하면 가중 Reservoir Sampling(Efraimidis–Spirakis 방식 등)을 써야 한다.
- **원소가 아주 많으면 난수 비용이 보인다.** 뒤로 갈수록 대부분 버려지므로, 다음에 들어갈 위치까지 한 번에 건너뛰는 변형(Li의 Algorithm L)이 있다.
- **합치기**: 서버마다 따로 뽑은 저장소를 합칠 때는 각 서버가 본 개수(seen)로 가중해서 다시 뽑아야 균등이 유지된다. 그냥 이어 붙이면 트래픽이 적은 서버가 과대 대표된다.

## 정리

| 항목 | 내용 |
|---|---|
| 목적 | 길이를 모르는 스트림에서 k개 균등 표본 |
| 메모리 | O(k) |
| 원소당 비용 | 난수 1회, O(1) |
| 핵심 규칙 | i번째 원소를 k/i 확률로 넣고 무작위 칸을 교체 |
| 한계 | 가중 표본·분산 병합은 변형이 필요 |

[Space-Saving Top-K](../space-saving-top-k/) 같은 빈도 추정이 "무엇이 많이 나왔나"를 요약한다면, Reservoir Sampling은 "무엇이 나왔는지 대표 예시"를 요약한다. 면접에서는 **왜 k/n이 되는지 연쇄 곱으로 설명**할 수 있는지가 핵심이다.

## 참고

- Jeffrey S. Vitter, [Random Sampling with a Reservoir](https://doi.org/10.1145/3147.3165), ACM Transactions on Mathematical Software, 1985
- Kim-Hung Li, [Reservoir-Sampling Algorithms of Time Complexity O(n(1 + log(N/n)))](https://doi.org/10.1145/198429.198435), ACM Transactions on Mathematical Software, 1994
- Pavlos S. Efraimidis, Paul G. Spirakis, [Weighted Random Sampling with a Reservoir](https://doi.org/10.1016/j.ipl.2005.11.003), Information Processing Letters, 2006
