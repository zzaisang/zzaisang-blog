---
title: "분산 락과 펜싱 토큰"
description: "분산 락의 만료 시간이 지나 두 작업자가 동시에 락을 가졌다고 믿는 문제와, 단조 증가 토큰으로 늦게 온 쓰기를 저장소에서 거절하는 펜싱 토큰 방식을 정리합니다."
pubDate: "2026-12-13T16:55:00+09:00"
category: "Database"
tags: ["distributed-lock", "fencing-token", "redis", "postgresql", "concurrency", "shedlock"]
---
[ShedLock 으로 스케줄 잡을 한 번만 실행](../shedlock-redis-scheduled-job-lock/)하거나 [Advisory Lock](../postgres-advisory-lock/)으로 임계 구역을 막아도 남는 구멍이 있다. 락에는 만료 시간이 있고, 락을 쥔 프로세스는 **자기 락이 이미 만료됐다는 사실을 모른 채** 계속 일할 수 있다. 이 글은 그 문제와, 저장소가 늦게 온 쓰기를 거절하게 만드는 **펜싱 토큰**을 정리한다. 예시는 PostgreSQL 과 Spring Data JPA 기준이다.

## 문제 상황

Redis 에 TTL 30초짜리 락을 걸고 정산 작업을 돌린다고 하자.

```kotlin
if (lock.tryAcquire("settlement", ttl = Duration.ofSeconds(30))) {
    val result = calculate()          // 오래 걸릴 수 있다
    settlementRepository.save(result) // 락이 아직 내 것이라고 믿고 쓴다
    lock.release("settlement")
}
```

아래 순서가 생기면 결과가 틀린다.

1. 작업자 A 가 락을 얻는다.
2. A 가 `calculate()` 도중 오래 멈춘다. 긴 GC 멈춤, 컨테이너 CPU 스로틀링, 느린 외부 API 가 원인일 수 있다.
3. 30초가 지나 락이 만료된다.
4. 작업자 B 가 락을 얻고 계산해 저장한다.
5. A 가 깨어나 **오래된 계산 결과로 B 의 결과를 덮어쓴다.**

A 는 3번을 알 길이 없다. 쓰기 직전에 "락이 아직 내 것인가"를 확인해도 확인과 쓰기 사이에 다시 멈출 수 있다. **락을 쥔 쪽의 자기 확인으로는 이 문제를 못 막는다.** 막을 수 있는 곳은 쓰기를 받는 저장소뿐이다.

![작업자 A가 토큰 33으로 락을 얻고 멈춘 사이 락이 만료되고 B가 토큰 34로 쓴 뒤, 늦게 깨어난 A의 토큰 33 쓰기를 저장소가 거절한다](./img-1.svg)

## 1. 펜싱 토큰이란

락 서비스가 락을 줄 때마다 **단조 증가하는 번호**(토큰)를 같이 준다. 작업자는 쓰기 요청에 그 토큰을 붙이고, 저장소는 **지금까지 본 가장 큰 토큰보다 작은 토큰의 쓰기를 거절**한다. Martin Kleppmann 이 2016년 글 "How to do distributed locking"에서 정리한 방식이다.

위 시나리오에 적용하면 이렇다.

- A 는 토큰 33 을 받는다.
- 락이 만료된 뒤 B 는 토큰 34 를 받고, 저장소는 34 를 기록한다.
- A 가 33 으로 쓰려 하면 저장소가 34 > 33 이므로 거절한다.

락은 "대부분의 경우 한 명만 일하게" 하는 최적화로 남고, **정합성은 저장소의 토큰 비교가 책임진다.**

## 2. 토큰은 어디서 만드나

토큰은 락을 얻을 때마다 반드시 커져야 한다.

- **DB 시퀀스·카운터 행**: 락 획득과 같은 트랜잭션에서 `UPDATE lock_counter SET token = token + 1 ... RETURNING token`. 가장 단순하다.
- **ZooKeeper·etcd**: ZooKeeper 의 znode 버전이나 zxid, etcd 의 revision 처럼 단조 증가하는 값을 락과 함께 얻을 수 있다.
- **Redis 단일 인스턴스**: `INCR` 로 토큰을 만들고 락 키와 같이 저장할 수 있다. 다만 Redis 장애 조치 때 값이 유실되면 단조성이 깨질 수 있으니 조심해서 봐야 한다.

현재 시각(타임스탬프)은 토큰으로 쓰지 않는다. 서버마다 시계가 다르고 되돌아갈 수도 있다.

이제 저장소가 오래된 토큰을 거절하는 방법을 본다. 방법 1과 2는 쓰기 대상이 DB 일 때 쓸 수 있는 형태다.

## 방법 1. 조건부 UPDATE

**다중 서버: 가능.**

대상 행에 `fencing_token` 컬럼을 두고, 더 큰 토큰일 때만 갱신한다.

```sql
UPDATE settlement
SET amount = :amount,
    fencing_token = :token
WHERE id = :id
  AND fencing_token < :token;
```

영향받은 행이 0이면 내 토큰이 오래된 것이다. 작업을 버리고 끝낸다.

```kotlin
@Modifying
@Query(
    """
    UPDATE Settlement s
    SET s.amount = :amount, s.fencingToken = :token
    WHERE s.id = :id AND s.fencingToken < :token
    """
)
fun updateIfNewer(id: Long, amount: BigDecimal, token: Long): Int

// 호출부
val updated = settlementRepository.updateIfNewer(id, result.amount, token)
if (updated == 0) {
    log.warn("stale fencing token {} for settlement {}", token, id)
    return
}
```

- 장점: 스키마에 컬럼 하나, 쿼리에 조건 하나면 된다.
- 단점: 쓰기 대상마다 토큰 컬럼이 필요하다. 새 행을 INSERT 하는 작업은 별도 처리(아래 방법 2)가 필요하다.

## 방법 2. 작업 단위 토큰 테이블

**다중 서버: 가능.**

작업 이름별로 "마지막으로 쓴 토큰"을 저장하는 테이블을 두고, 실제 쓰기와 **같은 트랜잭션**에서 먼저 검사·갱신한다.

```sql
UPDATE job_fence
SET last_token = :token
WHERE job_name = 'settlement'
  AND last_token < :token;
-- 0행이면 롤백
```

- 장점: INSERT·DELETE 가 섞인 작업에도 쓸 수 있다. 대상 테이블을 바꾸지 않는다.
- 단점: 검사와 쓰기가 같은 DB, 같은 트랜잭션에 있어야 한다. 쓰기 대상이 외부 API 면 이 방법으로 못 막는다.

## 방법 3. 낙관적 락으로 대신하기

**다중 서버: 가능.** 단, 막는 범위가 좁다.

이미 `@Version` [낙관적 락](../optimistic-lock-retry/)을 쓰고 있다면, 읽은 버전으로만 쓸 수 있으니 "B 가 먼저 쓴 뒤 A 가 덮어쓰는" 상황은 A 의 버전 충돌로 막힌다.

- 장점: 추가 테이블이 없다.
- 단점: A 가 B 보다 **먼저 읽고 늦게 쓰는** 경우만 막는다. 토큰과 달리 "누가 더 최신 락 소유자인가"는 모른다. A 가 B 의 쓰기 이후에 다시 읽고 쓰면 통과한다.

## 외부 시스템이 토큰을 모를 때

결제 대행사나 메시지 발송 API 는 우리 토큰을 비교해 주지 않는다. 이때는 토큰 대신 [**멱등키**](../idempotency-key-api/)로 "같은 작업은 한 번만 반영"을 맞추고, 락은 중복 실행을 줄이는 용도로만 본다. 펜싱이 안 되는 쓰기에 락만 믿고 정합성을 기대하면 안 된다.

## Redlock 은 이 문제를 푸나

Redis 여러 대에 과반 락을 거는 Redlock 도 락이 만료된 뒤 이어지는 작업은 막지 못한다. Kleppmann 은 같은 글에서 Redlock 이 락을 줄 때마다 커지는 번호를 만들지 않아 펜싱 토큰으로 쓸 수 없다는 점을 지적했다. 락 서비스를 아무리 견고하게 해도 **마지막 방어선은 저장소의 토큰 검사**라는 결론은 같다.

## 실무에서는

- 락이 지키는 작업이 **DB 쓰기로 끝나면** 방법 1이나 2로 토큰 검사를 넣는다. 비용이 거의 없다.
- ShedLock 처럼 "중복 실행만 줄이면 되는" 배치는 락만으로 충분한 경우가 많다. 같은 작업이 두 번 돌아도 결과가 같게(멱등) 짜 두는 편이 먼저다.
- 락 TTL 을 길게 잡는 것은 해결책이 아니다. 멈춤이 TTL 보다 길면 같은 문제가 생기고, 프로세스가 죽었을 때 복구만 늦어진다.

면접에서는 "락 만료 후에도 일하는 작업자를 어떻게 막나"에 **저장소가 단조 증가 토큰으로 거절한다**고 답하는 것이 핵심이다.

## 정리

| 방법 | 다중 서버 | 막는 범위 | 비용 |
|---|---|---|---|
| 조건부 UPDATE | 가능 | 대상 행 갱신 | 컬럼 1개 |
| 작업 단위 토큰 테이블 | 가능 | 같은 트랜잭션의 모든 쓰기 | 테이블 1개 |
| 낙관적 락 | 가능 | 먼저 읽고 늦게 쓴 경우만 | 없음(이미 쓰면) |
| 멱등키 | 가능 | 외부 API 중복 반영 | 키 저장 |

## 참고

- [Martin Kleppmann, How to do distributed locking](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)
- [DB 락의 종류](../database-lock-types/)
