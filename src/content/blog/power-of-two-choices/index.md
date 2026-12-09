---
title: "Power of Two Choices 로드 밸런싱"
description: "무작위로 두 서버를 고르고 덜 바쁜 쪽에 보내는 Power of Two Choices 로드 밸런싱의 원리와 Kotlin 구현을 정리합니다."
pubDate: "2026-12-09T11:56:28+09:00"
category: "CS"
tags: ["algorithm", "load-balancing", "power-of-two-choices", "least-request", "kotlin"]
---

로드 밸런서가 "가장 한가한 서버"를 고르려면 모든 서버의 상태를 알아야 한다. 서버가 많고 밸런서가 여러 대면 그 정보는 늘 조금씩 늦다. 이 글은 **딱 두 대만 보고 고르는** Power of Two Choices(P2C) 방식이 왜 잘 동작하는지 정리한다.

[가중치 라운드 로빈](../smooth-weighted-round-robin/)이 "정해진 비율로 나눈다"였다면, 이번 글은 "지금 상태를 보고 나눈다"이다. 예시 코드는 Kotlin 이다.

## 문제 상황

서버 10대에 라운드 로빈으로 요청을 보낸다고 하자. 한 대가 GC 나 느린 쿼리로 잠깐 느려져도 라운드 로빈은 순서대로 계속 보낸다. 느린 서버의 큐만 길어진다.

그래서 처리 중인 요청 수(in-flight)가 가장 적은 서버를 고르는 **Least Request** 를 쓴다. 문제는 두 가지다.

- 매 요청마다 모든 서버를 훑어야 한다.
- 밸런서가 여러 대면 다들 같은 "가장 한가한 서버"를 보고 **한꺼번에 몰려간다**(herd behavior). 정보가 늦을수록 심하다.

## 방법 1. 완전 무작위

서버를 무작위로 하나 고른다.

- 다중 밸런서: 가능 (공유 상태 없음)
- 장점: 상태가 필요 없고 몰림이 없다.
- 단점: 운이 나쁘면 한 서버에 몰린다. 서버 n 대에 요청 n 개를 무작위로 던지면 가장 많이 받은 서버의 요청 수는 **ln n / ln ln n** 에 비례해 커진다.

## 방법 2. 전체 중 최소 (Least Request)

모든 서버의 in-flight 를 보고 최소인 서버를 고른다.

- 다중 밸런서: 가능하지만 몰림 위험
- 장점: 정보가 정확하면 가장 고르다.
- 단점: O(n) 탐색, 늦은 정보에 취약하다.

## 방법 3. Power of Two Choices

**무작위로 두 대를 고르고, 그중 덜 바쁜 쪽에 보낸다.** 이게 전부다.

![서버 8대 중 요청마다 다른 두 대를 무작위로 집고, 처리 중인 요청이 적은 쪽으로 보낸다](./img-1.svg)

- 다중 밸런서: 가능
- 장점: O(1). 무작위성이 남아 있어 밸런서들이 한 서버로 몰리지 않는다.
- 단점: 전체 최소보다는 덜 고르다. 서버 성능 차이(가중치)는 따로 반영해야 한다.

놀라운 점은 효과의 크기다. 같은 조건에서 최대 부하가 **ln ln n / ln 2 + O(1)** 수준으로 떨어진다(Mitzenmacher, "The Power of Two Choices in Randomized Load Balancing"). 하나 고르던 것을 둘로 늘리는 것만으로 지수적으로 좋아지고, 셋 이상으로 늘려도 이득은 상수배에 그친다.

## Kotlin 구현

```kotlin
import java.util.concurrent.ThreadLocalRandom
import java.util.concurrent.atomic.AtomicInteger

class Backend(val name: String) {
    val inFlight = AtomicInteger(0)
}

class PowerOfTwoChoicesBalancer(private val backends: List<Backend>) {

    init {
        require(backends.isNotEmpty()) { "backend 가 하나 이상 필요하다" }
    }

    fun pick(): Backend {
        if (backends.size == 1) return backends[0]
        val random = ThreadLocalRandom.current()
        val i = random.nextInt(backends.size)
        var j = random.nextInt(backends.size - 1)
        if (j >= i) j++ // 서로 다른 두 대를 고른다
        val a = backends[i]
        val b = backends[j]
        return if (a.inFlight.get() <= b.inFlight.get()) a else b
    }

    fun <T> call(block: (Backend) -> T): T {
        val backend = pick()
        backend.inFlight.incrementAndGet()
        try {
            return block(backend)
        } finally {
            backend.inFlight.decrementAndGet()
        }
    }
}
```

- 두 번째 인덱스를 `size - 1` 범위에서 뽑고 겹치면 하나 밀어서, **같은 서버를 두 번 집지 않는다.**
- 카운터 읽기와 증가 사이에 경쟁이 있지만 문제 되지 않는다. P2C 는 원래 "대략 맞는 정보"로도 잘 동작하는 방식이다.

## 직접 돌려 본 결과

위 코드로 서버 n 대에 요청 n 개를 보내고(요청은 끝나지 않고 쌓인다고 본다), 가장 많이 받은 서버의 요청 수를 쟀다. 각 20회 평균이다.

| 서버 수(n) | 완전 무작위 | Power of Two Choices |
|---|---|---|
| 1,000 | 5.3 | 3.0 |
| 100,000 | 7.75 | 3.45 |
| 1,000,000 | 8.75 | 4.0 |

무작위는 n 이 늘수록 계속 커진다. P2C 는 n 이 천 배 늘어도 3~4 에 머문다. ln ln n / ln 2 를 n = 1,000,000 에 넣으면 약 3.8 이다.

## 실무에서는

직접 구현할 일은 드물다. 이미 많은 곳이 기본값으로 쓴다.

- **Envoy**: `LEAST_REQUEST` 정책이 서버 가중치가 모두 같으면 무작위 두 대를 비교한다(`choice_count` 기본 2). 가중치가 다르면 다른 알고리즘을 쓴다.
- **NGINX**: `random two least_conn` 지시자로 켠다.
- **Finagle**: 클라이언트 기본 밸런서가 P2C + 최소 부하다. Linkerd 는 P2C 에 지연 시간 이동 평균(EWMA)을 섞는다.

직접 쓸 때 볼 것은 두 가지다.

- **무엇을 비교하나**: in-flight 수가 가장 단순하다. 서버마다 응답 시간이 크게 다르면 EWMA 를 섞는다.
- **가중치**: 인스턴스 크기가 다르면 in-flight 를 가중치로 나눈 값을 비교한다.

| 방식 | 선택 비용 | 상태 필요 | 몰림 위험 | 고르기 |
|---|---|---|---|---|
| 라운드 로빈 | O(1) | 순번 | 없음 | 느린 서버 못 피함 |
| 무작위 | O(1) | 없음 | 없음 | 운에 따라 쏠림 |
| Least Request (전체) | O(n) | 전체 부하 | 큼 | 정보가 정확하면 최고 |
| Power of Two Choices | O(1) | 두 대 부하 | 작음 | 전체 최소에 근접 |

정리하면 **"전부 보지 말고 둘만 봐라"** 다. 면접에서는 왜 하나가 아니라 둘인지(지수적 개선), 왜 전체 최소보다 분산 환경에서 나은지(늦은 정보와 몰림)가 핵심이다.

## 참고

- [Mitzenmacher, The Power of Two Choices in Randomized Load Balancing](https://www.eecs.harvard.edu/~michaelm/postscripts/tpds2001.pdf)
- [Envoy 문서: Supported load balancers](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/load_balancing/load_balancers)
- [NGINX 문서: ngx_http_upstream_module](https://nginx.org/en/docs/http/ngx_http_upstream_module.html)
- [Finagle 문서: Clients](https://twitter.github.io/finagle/guide/Clients.html)
- [Linkerd 문서: Load Balancing](https://linkerd.io/2-edge/features/load-balancing/)
