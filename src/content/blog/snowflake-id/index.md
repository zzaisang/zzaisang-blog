---
title: "Snowflake ID 생성기"
description: "시간·노드·시퀀스를 64비트에 나눠 담는 Snowflake ID의 구조와 Kotlin 구현, 시계 역행·노드 ID 할당 문제를 정리합니다."
pubDate: "2026-12-07T10:29:53+09:00"
category: "CS"
tags: ["snowflake-id", "distributed-id", "algorithm", "kotlin", "primary-key"]
---
PK 를 DB 시퀀스로 뽑으면 쓰기마다 DB 를 거친다. UUIDv4 는 DB 없이 만들 수 있지만 무작위라서 B-tree 인덱스에 흩어져 들어간다. 그 사이에 있는 선택지가 **Snowflake ID**다. 이 글은 Snowflake ID 의 구조, Kotlin 구현, 운영에서 부딪히는 두 문제(시계 역행, 노드 ID 할당)를 정리한다.

## 문제 상황

서버가 여러 대일 때 PK 를 만드는 흔한 방법은 셋이다.

- DB `AUTO_INCREMENT`/시퀀스: 단순하지만 ID 를 알려면 INSERT 를 먼저 해야 하고, 샤딩하면 겹친다.
- UUIDv4: 어디서나 만들 수 있지만 128비트이고 정렬되지 않는다. 인덱스 페이지 분할이 잦다.
- 시간 기반 정렬 ID: 앱에서 만들고, 대략 시간순으로 정렬되고, 64비트 `Long` 에 들어간다.

세 번째가 Snowflake 계열이다. 원래 Twitter 가 트윗 ID 용으로 공개한 방식이다.

## 1. 구조: 64비트를 세 칸으로 나눈다

![64비트 중 상위 41비트는 시간, 하위 12비트는 같은 밀리초 안에서만 오르는 시퀀스다](./img-1.svg)

- **타임스탬프 41비트**: 기준 시각(epoch)부터 흐른 밀리초. 2^41 ms 는 약 69년이다.
- **노드 ID 10비트**: 최대 1024개 생성기를 구분한다.
- **시퀀스 12비트**: 같은 밀리초 안에서 4096개까지 센다.

그래서 노드 하나가 밀리초당 4096개, 초당 약 400만 개를 만들 수 있다. 상위 비트가 시간이라 **ID 크기 순서 ≈ 생성 시간 순서**가 된다. 같은 밀리초 안의 노드 간 순서는 보장하지 않는다.

비트 배분은 고정이 아니다. 노드가 적으면 노드 칸을 줄이고 시퀀스를 늘려도 된다.

## 2. Kotlin 구현

```kotlin
class SnowflakeIdGenerator(
    private val nodeId: Long,
    private val epochMillis: Long = 1_767_225_600_000L, // 2026-01-01T00:00:00Z
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private var lastTimestamp = -1L
    private var sequence = 0L

    init {
        require(nodeId in 0..MAX_NODE_ID) { "nodeId must be 0..$MAX_NODE_ID" }
    }

    @Synchronized
    fun nextId(): Long {
        var now = clock()
        if (now < lastTimestamp) {
            throw IllegalStateException("clock moved backwards by ${lastTimestamp - now}ms")
        }
        if (now == lastTimestamp) {
            sequence = (sequence + 1) and MAX_SEQUENCE
            if (sequence == 0L) {
                while (now <= lastTimestamp) now = clock() // 이번 밀리초 소진, 다음 ms 대기
            }
        } else {
            sequence = 0L
        }
        lastTimestamp = now
        return ((now - epochMillis) shl TIMESTAMP_SHIFT) or
            (nodeId shl NODE_SHIFT) or
            sequence
    }

    companion object {
        private const val NODE_BITS = 10
        private const val SEQUENCE_BITS = 12
        const val MAX_NODE_ID = (1L shl NODE_BITS) - 1
        private const val MAX_SEQUENCE = (1L shl SEQUENCE_BITS) - 1
        private const val NODE_SHIFT = SEQUENCE_BITS
        private const val TIMESTAMP_SHIFT = NODE_BITS + SEQUENCE_BITS
    }
}
```

핵심은 세 줄이다.

- 같은 밀리초면 시퀀스를 올린다.
- 시퀀스가 4096 을 넘어 0 으로 돌면 **다음 밀리초까지 기다린다.**
- 밀리초가 바뀌면 시퀀스를 0 으로 되돌린다.

`clock` 을 주입받게 한 이유는 테스트다. 시계를 고정하거나 되돌리는 경우를 단위 테스트로 재현할 수 있다.

## 3. 함정 1. 시계가 뒤로 간다

NTP 보정이나 VM 일시 정지 후 시계가 과거로 돌아갈 수 있다. 그러면 이미 쓴 타임스탬프를 다시 쓰게 되고, **같은 노드에서 같은 ID** 가 나올 수 있다.

대응은 세 가지 중에서 고른다.

| 방법 | 동작 | 단점 |
|---|---|---|
| 예외 | 위 코드처럼 실패시킨다 | 보정 동안 쓰기가 실패한다 |
| 짧으면 대기 | 차이가 수 ms 면 `lastTimestamp` 까지 기다린다 | 큰 역행엔 못 쓴다 |
| 논리 시계 | 역행해도 `lastTimestamp` 를 계속 쓴다 | 시간과 ID 의 차이가 벌어진다 |

실무에서는 **짧은 역행은 대기, 큰 역행은 예외**로 나누는 경우가 많다. 기준값(예: 5ms)은 환경에 맞춰 정한다.

## 4. 함정 2. 노드 ID 를 누가 정하나

노드 ID 가 겹치면 같은 밀리초에 같은 ID 가 나온다. Snowflake 의 유일성은 **노드 ID 유일성**에 전부 기대고 있다.

- **설정값으로 고정**: 서버 대수가 고정일 때 가장 단순하다. 오토스케일 환경엔 맞지 않는다.
- **DB/Redis 에서 임대**: 부팅 시 빈 번호를 TTL 과 함께 잡고, 주기적으로 갱신한다. 태스크가 계속 바뀌는 ECS 같은 환경에 맞다.
- **IP·호스트 해시**: 간단하지만 1024 칸에 해시하면 충돌 가능성이 남는다. 권하지 않는다.

임대 방식은 [ShedLock + Redis 로 잡 한 번만 실행하기](../shedlock-redis-scheduled-job-lock/)에서 본 "TTL 로 잡고 갱신하는 락"과 같은 모양이다.

## 5. UUID 계열과 비교

| | DB 시퀀스 | UUIDv4 | UUIDv7 | Snowflake |
|---|---|---|---|---|
| 크기 | 64비트 | 128비트 | 128비트 | 64비트 |
| 시간 정렬 | O | X | O | O |
| 조정 필요 | DB | 없음 | 없음 | 노드 ID |
| 시계 의존 | X | X | O | O |

UUIDv7 은 시간 정렬을 가지면서 노드 ID 조정이 필요 없다. 대신 128비트다. UUID 버전 차이는 [UUID 버전 별 차이점](../uuid-versions/)에 정리했다. **`Long` PK 를 유지해야 하거나 ID 크기를 줄여야 하면 Snowflake, 조정 비용을 없애고 싶으면 UUIDv7** 이 기준이다.

## 정리

- Snowflake ID 는 시간 41 + 노드 10 + 시퀀스 12 비트로 64비트 정렬 ID 를 만든다.
- 유일성은 **노드 ID 가 겹치지 않는다**는 전제에 달려 있다. 동적 환경이면 임대 방식으로 준다.
- 시계 역행은 반드시 처리한다. 짧으면 대기, 길면 실패.
- 면접에서는 "왜 시퀀스가 0 으로 돌면 다음 밀리초를 기다리나", "노드 ID 를 어떻게 유일하게 주나"가 핵심 질문이다.

## 참고

- [twitter-archive/snowflake (2010) README](https://github.com/twitter-archive/snowflake/tree/snowflake-2010)
