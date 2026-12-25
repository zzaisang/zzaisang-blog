---
title: "캐시의 확률적 조기 만료"
description: "인기 키가 만료되는 순간 요청이 DB로 몰리는 캐시 스탬피드를 락 없이 줄이는 XFetch 알고리즘을 정리합니다."
pubDate: "2026-12-25T10:32:02+09:00"
category: "CS"
tags: ["cache", "cache-stampede", "xfetch", "algorithm", "redis", "kotlin"]
---

인기 있는 캐시 키가 만료되면 그 순간의 요청이 전부 DB로 간다. 이것을 **캐시 스탬피드**(cache stampede)라고 한다. 락으로 막을 수도 있지만, 락 없이 확률만으로 줄이는 방법도 있다.

이 글은 만료 전에 요청 하나가 먼저 갱신하게 만드는 XFetch 알고리즘을 정리한다. 예시는 Kotlin과 Redis 같은 공용 캐시 기준이다.

## 문제 상황

```kotlin
fun getRanking(): Ranking {
    cache.get("ranking")?.let { return it }
    val ranking = repository.calculateRanking() // 500ms
    cache.set("ranking", ranking, Duration.ofSeconds(60))
    return ranking
}
```

평소에는 문제가 없다. 만료되는 순간이 문제다.

1. 키가 만료된다.
2. 첫 요청이 재계산을 시작한다. 500ms가 걸린다.
3. 그 500ms 동안 들어온 요청도 모두 캐시 미스다. 똑같은 재계산을 시작한다.

초당 1,000건이 들어오는 키라면 **같은 쿼리가 약 500번** 실행된다. DB가 느려지면 재계산도 길어지고, 몰리는 요청은 더 늘어난다.

## 방법 1. TTL에 지터 넣기

만료 시간을 조금씩 다르게 준다.

- **다중 서버: 가능**
- 장점: 한 줄이면 된다. 여러 키가 한꺼번에 만료되는 것을 막는다.
- 단점: **키 하나에 몰리는 문제는 그대로다.** 만료 시각이 바뀔 뿐, 만료된 순간의 동시 미스는 같다.

재시도 시각을 흩는 [지수 백오프와 지터](../exponential-backoff-jitter/)와 같은 발상이다.

## 방법 2. 락으로 한 요청만 재계산

캐시 미스가 나면 락을 얻은 요청만 재계산한다.

- **다중 서버: 가능** (분산 락 필요)
- 장점: 재계산이 사실상 한 번으로 줄어든다.
- 단점: 락을 못 얻은 요청이 기다릴지, 옛 값을 받을지 정해야 한다.
- 단점: 락을 쥔 서버가 죽거나 락이 먼저 만료되는 경우를 다뤄야 한다([분산 락과 펜싱 토큰](../distributed-lock-fencing-token/)).

## 방법 3. 확률적 조기 만료 (XFetch)

만료를 기다리지 않는다. 요청마다 **"내가 지금 미리 갱신할까?"를 확률로 정한다**. 만료가 가까울수록 확률이 오른다.

- **다중 서버: 가능** (서버끼리 조율이 필요 없다)
- 장점: 락이 없다. 만료 전에 갱신이 끝나면 나머지 요청은 모두 캐시 값을 바로 받는다.
- 단점: 재계산이 정확히 한 번이라는 보장은 없다.

2015년 VLDB 논문 "Optimal Probabilistic Cache Stampede Prevention"에서 제안한 방식이다. 판단식은 한 줄이다.

```text
now - delta * beta * ln(rand()) >= expiry  이면 갱신
```

- `delta`: 지난번 재계산에 걸린 시간
- `beta`: 얼마나 일찍 갱신할지 정하는 값. 기본은 1
- `rand()`: 0과 1 사이 난수. 로그가 음수라서 앞의 빼기와 만나 양수가 된다

뜻은 "현재 시각을 난수만큼 앞당겨 보고, 그때 이미 만료됐으면 지금 갱신한다"이다. **재계산이 오래 걸리는 키일수록 더 일찍 갱신한다**.

![만료가 가까워질수록 요청 하나가 미리 갱신할 확률이 오르고, 한 요청이 먼저 갱신하면 나머지는 만료를 겪지 않는다](./img-1.svg)

### Kotlin 구현

값과 함께 `delta`와 만료 시각을 저장한다.

```kotlin
data class CachedValue<T>(val value: T, val deltaMs: Long, val expiresAtMs: Long)

fun shouldRefresh(entry: CachedValue<*>, nowMs: Long, beta: Double = 1.0): Boolean {
    val random = 1.0 - ThreadLocalRandom.current().nextDouble() // (0, 1]
    val gap = -entry.deltaMs * beta * ln(random)
    return nowMs + gap >= entry.expiresAtMs
}
```

`nextDouble()`은 0을 돌려줄 수 있다. `ln(0)`은 음의 무한대라서 그대로 쓰면 무조건 갱신한다. `1.0 -`로 범위를 뒤집어 피한다.

읽는 쪽은 이렇게 된다.

```kotlin
class CachedLoader<T>(
    private val cache: CacheStore<T>, // get, set 만 있는 얇은 인터페이스
    private val ttl: Duration,
    private val clock: Clock,
) {
    fun get(key: String, load: () -> T): T {
        val entry = cache.get(key)
        if (entry != null && !shouldRefresh(entry, clock.millis())) return entry.value

        val start = System.nanoTime()
        val value = load()
        val deltaMs = (System.nanoTime() - start) / 1_000_000
        cache.set(key, CachedValue(value, deltaMs, clock.millis() + ttl.toMillis()), ttl)
        return value
    }
}
```

## 얼마나 줄어드나

재계산 500ms, TTL 60초로 두고 만료 주기를 1,000번 시뮬레이션했다. 요청이 일정한 간격으로 온다고 가정한 값이라 실제 트래픽과는 다를 수 있다. 재계산 수는 첫 갱신이 끝나기 전에 시작된 것까지 센 값이다.

| 초당 요청 | 방식 | 평균 재계산 수 | 평균 갱신 시점 |
|---|---|---|---|
| 1,000 | 일반 TTL | 500 | 만료 시각 |
| 1,000 | beta 0.5 | 7.5 | 만료 1.5초 전 |
| 1,000 | beta 1 | 2.6 | 만료 3.4초 전 |
| 1,000 | beta 2 | 1.6 | 만료 7.5초 전 |

`beta`를 올리면 중복 재계산이 줄고, 대신 더 일찍 갱신한다. TTL을 덜 쓰는 만큼 재계산이 잦아진다.

## 실무에서는

- **요청이 드문 키에는 효과가 없다.** 만료 직전에 들어오는 요청이 없으면 미리 갱신할 기회도 없다. 다만 그런 키는 스탬피드도 잘 나지 않는다.
- **캐시가 빈 상태는 막지 못한다.** 첫 배포나 캐시 재시작 직후, 메모리 부족으로 키가 쫓겨난 경우에는 값이 없으니 확률을 따질 수 없다. 이때는 락이나 미리 채우기가 필요하다.
- 재계산이 한 번만 일어나야 한다면 락을 쓴다. XFetch는 **몇 번 겹쳐도 괜찮은 조회**에 맞다.
- 갱신에 걸린 요청 하나는 재계산 시간만큼 느리다. 이것도 싫으면 옛 값을 먼저 돌려주고 갱신을 백그라운드로 넘긴다.
- 미리 갱신하다 실패하면 옛 값을 돌려줄 수 있다. 만료 전이라 값이 아직 살아 있기 때문이다. 위 코드는 예외를 그대로 던지므로 `load()`에 예외 처리를 더한다.

## 정리

| | TTL 지터 | 락 | 확률적 조기 만료 |
|---|---|---|---|
| 막는 것 | 여러 키의 동시 만료 | 키 하나의 동시 재계산 | 키 하나의 동시 재계산 |
| 재계산 횟수 | 그대로 | 사실상 1번 | 몇 번 |
| 서버 간 조율 | 없음 | 분산 락 | 없음 |
| 빈 캐시 대응 | 불가 | 가능 | 불가 |

핵심은 **만료를 기다리지 않고, 만료 전에 누군가 먼저 갱신하게 만드는 것**이다. 그 "누군가"를 락 대신 확률로 고른다.

## 참고

- [Optimal Probabilistic Cache Stampede Prevention (VLDB 2015)](https://cseweb.ucsd.edu/~avattani/papers/cache_stampede.pdf)
