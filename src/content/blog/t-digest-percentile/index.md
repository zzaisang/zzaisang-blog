---
title: "T-Digest 백분위 추정"
description: "서버마다 따로 잰 응답 시간의 p99를 하나로 합칠 때 T-Digest로 백분위를 추정하는 방법을 정리합니다."
pubDate: "2026-12-24T12:22:03+09:00"
category: "CS"
tags: ["algorithm", "t-digest", "percentile", "monitoring", "kotlin"]
---

서버가 여러 대면 응답 시간 p99도 서버마다 나온다. 전체 p99를 알고 싶어 이 값들을 평균 내면 틀린 숫자가 나온다. 그렇다고 모든 요청의 응답 시간을 한곳에 모으면 저장량이 부담이다.

이 글은 값을 다 저장하지 않고 백분위를 추정하고, 서버별 결과를 합칠 수도 있는 **T-Digest**를 정리한다. 예시는 Kotlin이다.

## 문제 상황

서버 A는 빠른 요청 90만 건을, 서버 B는 느린 요청 10만 건을 처리했다고 하자. 응답 시간은 로그 정규 분포 난수로 만들었다. 중앙값은 A가 25ms, B가 250ms다. p99는 이렇다.

| | p99 |
|---|---|
| 서버 A | 66.4ms |
| 서버 B | 664.5ms |
| 두 p99의 평균 | 365.5ms |
| **실제 전체 p99** | **426.4ms** |

평균은 요청 수도, 분포의 모양도 모른다. 요청 수로 가중 평균을 내도 마찬가지다. **백분위는 평균으로 합칠 수 없다.** 합치려면 백분위 값이 아니라 분포를 요약한 자료를 합쳐야 한다.

## 방법 1. 전부 저장하고 정렬

값을 모두 모아 정렬한 뒤 99% 위치의 값을 읽는다.

- **서버별 결과 합치기: 가능**
- 장점: 정확하다.
- 단점: 메모리가 요청 수에 비례한다.

## 방법 2. 고정 버킷 히스토그램

`~50ms`, `~100ms`, `~500ms`처럼 구간을 미리 정하고 개수만 센다.

- **서버별 결과 합치기: 가능** (구간이 같으면 개수를 더하면 된다)
- 장점: 메모리가 고정이고 구현이 단순하다.
- 단점: 정확도가 구간 설정에 달렸다. p99가 100~500ms 구간에 들어가면 그 안의 어디인지는 짐작할 뿐이다.

## 방법 3. T-Digest

구간을 미리 정하지 않고 **데이터를 보며 묶음을 만든다.** 묶음(centroid) 하나는 평균과 개수만 가진다. 핵심은 묶음의 크기 제한이 위치마다 다르다는 점이다.

- 가운데(p50 근처): 묶음이 커도 된다. 값이 촘촘해서 조금 뭉개도 오차가 작다.
- 양 끝(p1, p99 근처): 묶음을 작게 유지한다. 우리가 알고 싶은 꼬리 쪽을 자세히 남긴다.

![T-Digest는 가운데 묶음은 크게, 양 끝 묶음은 작게 유지해 꼬리 값을 자세히 남긴다](./img-1.svg)

특징은 이렇다.

- **서버별 결과 합치기: 가능** (묶음끼리 다시 합친다)
- 장점: 구간을 정할 필요가 없고, 묶음 수가 데이터 양에 비례해 늘지 않는다.
- 단점: 추정값이다. 꼬리로 갈수록 표본이 적어 오차가 커질 수 있다.

```kotlin
import kotlin.math.PI
import kotlin.math.asin

data class Centroid(val mean: Double, val count: Long)

class TDigest(private val compression: Double = 100.0) {
    private var centroids = listOf<Centroid>()
    private val buffer = ArrayList<Centroid>()
    private var min = Double.POSITIVE_INFINITY
    private var max = Double.NEGATIVE_INFINITY

    fun add(value: Double) {
        min = minOf(min, value)
        max = maxOf(max, value)
        buffer += Centroid(value, 1)
        if (buffer.size >= 1_000) compress()
    }

    fun merge(other: TDigest) {
        other.compress()
        min = minOf(min, other.min)
        max = maxOf(max, other.max)
        buffer += other.centroids
        compress()
    }

    fun size(): Int { compress(); return centroids.size }

    // 양 끝에서 가파르고 가운데에서 완만한 눈금
    private fun scale(q: Double): Double =
        compression / (2 * PI) * asin(2 * q.coerceIn(0.0, 1.0) - 1)

    private fun compress() {
        if (buffer.isEmpty()) return
        val sorted = (centroids + buffer).sortedBy { it.mean }
        buffer.clear()
        val total = sorted.sumOf { it.count }.toDouble()

        val merged = ArrayList<Centroid>()
        var current = sorted.first()
        var before = 0L // current 앞에 있는 값의 개수
        for (next in sorted.drop(1)) {
            val count = current.count + next.count
            val width = scale((before + count) / total) - scale(before / total)
            if (width <= 1.0) {
                val mean = current.mean + (next.mean - current.mean) * next.count / count
                current = Centroid(mean, count)
            } else {
                merged += current
                before += current.count
                current = next
            }
        }
        merged += current
        centroids = merged
    }

    fun quantile(q: Double): Double {
        compress()
        require(centroids.isNotEmpty()) { "값이 없다" }
        val target = q * centroids.sumOf { it.count }

        var prevRank = 0.0
        var prevMean = min
        var before = 0L
        for (c in centroids) {
            val rank = before + c.count / 2.0 // 묶음의 가운데 순위
            if (target < rank) {
                return prevMean + (c.mean - prevMean) * (target - prevRank) / (rank - prevRank)
            }
            prevRank = rank
            prevMean = c.mean
            before += c.count
        }
        val total = before.toDouble()
        if (total == prevRank) return max
        return prevMean + (max - prevMean) * (target - prevRank) / (total - prevRank)
    }
}
```

`scale`이 묶음 크기를 정한다. 백분위 `q`를 눈금으로 바꾸는 함수인데, 양 끝에서 가파르다. 묶음 하나가 **눈금 한 칸**을 넘지 못하게 하면, 가파른 양 끝에서는 적은 개수만으로 한 칸이 차서 묶음이 작아진다.

`compress`는 묶음을 평균 순으로 정렬하고, 옆 묶음과 합쳐도 한 칸을 넘지 않으면 합친다. `quantile`은 찾는 순위의 양옆 묶음 사이를 직선으로 이어 값을 추정한다. `merge`는 상대의 묶음을 버퍼에 넣고 다시 압축하는 것이 전부다.

## 얼마나 정확한가

서버 A와 B가 각자 만든 T-Digest를 합쳐 실제 값과 비교했다. 위 표와 같은 100만 건이다.

| 백분위 | 실제 | compression 100 | compression 200 | compression 500 |
|---|---|---|---|---|
| p50 | 26.5 | 26.5 | 26.5 | 26.5 |
| p95 | 249.6 | 250.0 | 249.7 | 249.6 |
| p99 | 426.4 | 429.3 | 427.7 | 426.8 |
| p99.9 | 664.5 | 726.1 | 673.5 | 664.4 |
| 묶음 수 | 1,000,000건 | 61개 | 127개 | 331개 |

묶음 61개로 p99 오차가 약 0.7%다. 반면 p99.9는 9.3% 벗어났다. `compression`을 200으로 올리면 1.4%로 줄어든다. **어느 백분위까지 볼지가 compression을 정한다.** 이 수치는 위 구현과 난수 데이터의 결과다. 분포가 다르면 오차도 달라진다.

## 실무에서는

- 직접 구현하기보다 검증된 라이브러리나 저장소 기능을 쓴다. 위 코드는 원리를 보기 위한 것이고, 스레드 안전하지도 않다.
- 대시보드에서 p99를 여러 서버로 묶을 때 `avg(p99)` 형태인지 먼저 확인한다. 이 경우 어떤 알고리즘을 쓰든 결과가 틀린다.
- 시간 축도 같다. 1분 단위 p99 60개를 평균 내도 1시간 p99가 아니다. 1분 단위 요약을 저장해 두고 합쳐야 한다.
- 전체 분포 대신 일부 표본만 남겨도 되면 [Reservoir Sampling](../reservoir-sampling/)이 더 단순하다. 다만 표본이 작으면 꼬리 값이 거의 남지 않는다.
- 많이 나온 항목을 찾는 문제라면 백분위가 아니라 [Space-Saving Top-K](../space-saving-top-k/)를 본다.

## 정리

| 방법 | 메모리 | 합치기 | 정확도 |
|---|---|---|---|
| 전부 저장 | 요청 수에 비례 | 가능 | 정확 |
| 고정 버킷 | 버킷 수만큼 고정 | 버킷이 같으면 가능 | 버킷 경계에 의존 |
| T-Digest | compression에 따라 제한 | 가능 | 추정, compression으로 조절 |
| 백분위 값만 저장 | 가장 작음 | **불가** | 합치는 순간 틀림 |

기억할 것은 하나다. **백분위는 합칠 수 없고, 분포 요약은 합칠 수 있다.**

## 참고

- [Ted Dunning, Otmar Ertl: Computing Extremely Accurate Quantiles Using t-Digests](https://arxiv.org/abs/1902.04023)
