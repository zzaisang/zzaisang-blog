---
title: "PostgreSQL 쓰기 스큐"
description: "서로 다른 행을 고치는 두 트랜잭션이 함께 규칙을 깨는 쓰기 스큐를 PostgreSQL에서 재현하고 막는 방법을 정리합니다."
pubDate: "2026-12-24T12:23:03+09:00"
category: "Database"
tags: ["postgresql", "write-skew", "transaction", "isolation-level", "concurrency", "kotlin"]
---

[트랜잭션 격리 수준](../transaction-isolation-levels/)에서 PostgreSQL의 REPEATABLE READ는 갱신 유실을 에러로 막는다고 정리했다. 그런데 두 트랜잭션이 **서로 다른 행**을 고치면 REPEATABLE READ도 막지 못한다. 이 글은 이 문제, **쓰기 스큐**(write skew)를 정리한다.

예시는 PostgreSQL 17과 Spring Boot 4.2(Spring Data JPA) 기준이다.

## 문제 상황

당직자는 최소 한 명 남아야 한다. 당직에서 빠지려면 두 명 이상인지 먼저 확인한다.

```sql
CREATE TABLE shift (
    id bigint PRIMARY KEY
);

CREATE TABLE doctor_shift (
    doctor_id bigint PRIMARY KEY,
    shift_id  bigint  NOT NULL REFERENCES shift (id),
    on_call   boolean NOT NULL
);
```

```kotlin
@Transactional(isolation = Isolation.REPEATABLE_READ)
fun leave(shiftId: Long, doctorId: Long) {
    val onCall = doctorShiftRepository.countByShiftIdAndOnCallTrue(shiftId)
    check(onCall >= 2) { "당직자는 최소 한 명이어야 한다" }
    doctorShiftRepository.findByIdOrNull(doctorId)!!.onCall = false
}
```

당직자 두 명이 동시에 빠지면 이렇게 된다.

1. T1이 당직자를 센다. 2명이다.
2. T2도 센다. 역시 2명이다.
3. T1은 1번 의사를, T2는 2번 의사를 당직에서 뺀다.
4. 둘 다 커밋된다. **당직자는 0명이다.**

![두 트랜잭션이 똑같이 당직자 2명을 보고 서로 다른 행을 고쳐, 충돌 없이 둘 다 커밋되고 당직자가 0명이 된다](./img-1.svg)

갱신 유실은 같은 행을 덮어써서 생긴다. 여기서는 고친 행이 서로 달라 충돌이 없다. 각 트랜잭션만 보면 규칙을 지켰는데, 합치면 규칙이 깨진다. READ COMMITTED와 REPEATABLE READ 모두 두 세션으로 돌리면 에러 없이 0명이 된다.

`@Version`을 쓰는 낙관적 락도 도움이 되지 않는다. 버전은 행마다 따로 있고, 두 트랜잭션은 다른 행의 버전을 올린다.

## 방법 1. 판단에 쓴 행을 잠근다

세기만 하지 말고, 센 행을 모두 잠근다.

```kotlin
@Lock(LockModeType.PESSIMISTIC_WRITE)
@Query("select d from DoctorShift d where d.shiftId = :shiftId and d.onCall = true order by d.doctorId")
fun findOnCallForUpdate(shiftId: Long): List<DoctorShift>
```

개수는 애플리케이션에서 센다. PostgreSQL은 `count(*)`에 `FOR UPDATE`를 붙이면 `FOR UPDATE is not allowed with aggregate functions` 에러를 낸다.

- **다중 서버: 가능**
- 장점: 격리 수준을 바꾸지 않는다. READ COMMITTED에서 뒤에 온 트랜잭션은 앞 트랜잭션을 기다렸다가 1명만 읽는다.
- 단점: **없는 행은 잠글 수 없다.** "겹치는 예약이 없으면 추가"처럼 조회 결과가 비어 있는 규칙에는 쓸 수 없다.

`order by`로 잠그는 순서를 맞춰야 [데드락](../database-deadlock/) 위험이 줄어든다.

## 방법 2. 부모 행을 잠근다

규칙이 걸린 단위, 여기서는 근무(`shift`) 행 하나를 먼저 잠근다. 당직자 수를 바꾸는 코드는 모두 이 락을 거친다.

```kotlin
@Lock(LockModeType.PESSIMISTIC_WRITE)
@Query("select s from Shift s where s.id = :id")
fun findByIdForUpdate(id: Long): Shift?
```

```kotlin
@Transactional // READ COMMITTED
fun leave(shiftId: Long, doctorId: Long) {
    shiftRepository.findByIdForUpdate(shiftId)
    val onCall = doctorShiftRepository.countByShiftIdAndOnCallTrue(shiftId)
    check(onCall >= 2) { "당직자는 최소 한 명이어야 한다" }
    doctorShiftRepository.findByIdOrNull(doctorId)!!.onCall = false
}
```

- **다중 서버: 가능**
- 장점: 자식 행이 없어도 잠글 대상이 있다. 락이 하나라 순서 문제도 적다.
- 단점: 한 곳이라도 부모 락을 빼먹으면 규칙이 깨진다.

**격리 수준에 함정이 있다.** 같은 코드를 REPEATABLE READ로 돌리면 당직자가 다시 0명이 된다. T2는 락을 기다리지만 스냅숏은 기다리기 전에 이미 정해졌다. 락을 얻은 뒤에 세도 옛 스냅숏의 2명을 본다. 부모 행은 잠기기만 했고 값이 바뀌지 않아 직렬화 에러도 나지 않는다. 이 방법은 문장마다 스냅숏을 새로 잡는 **READ COMMITTED**에서 써야 한다.

부모로 삼을 행이 없으면 [PostgreSQL Advisory Lock](../postgres-advisory-lock/)으로 같은 구조를 만들 수 있다.

## 방법 3. 제약 조건으로 옮긴다

규칙을 DB 제약으로 표현할 수 있으면 가장 단단하다. 당직자 수는 어렵지만, 예약 겹침은 배타 제약(exclusion constraint)으로 막을 수 있다.

```sql
CREATE EXTENSION btree_gist;

CREATE TABLE reservation (
    id      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    room_id bigint    NOT NULL,
    during  tstzrange NOT NULL,
    EXCLUDE USING gist (room_id WITH =, during WITH &&)
);
```

같은 방에 10:00~11:00 예약이 있을 때 11:00~12:00은 들어가고, 10:30~11:30은 `conflicting key value violates exclusion constraint` 에러로 막힌다.

- **다중 서버: 가능**
- 장점: 어느 코드가 쓰든 규칙이 지켜진다.
- 단점: 제약으로 표현되는 규칙에만 쓸 수 있다.

## 방법 4. SERIALIZABLE과 재시도

격리 수준을 SERIALIZABLE로 올린다. PostgreSQL이 두 트랜잭션의 읽기와 쓰기 의존 관계를 추적하다가 위험한 패턴을 찾으면 한쪽을 실패시킨다.

```text
ERROR:  could not serialize access due to read/write dependencies among transactions
HINT:  The transaction might succeed if retried.
```

- **다중 서버: 가능**
- 장점: 무엇을 잠글지 고민하지 않아도 된다.
- 단점: 실패(SQLSTATE `40001`)한 트랜잭션을 처음부터 재시도해야 한다. 재시도는 [낙관적 락 재시도](../optimistic-lock-retry/)처럼 트랜잭션 바깥에 둔다. 관련된 다른 트랜잭션도 SERIALIZABLE이어야 보장이 성립한다.

## 실무에서는

- 코드 리뷰에서 "**조회 결과로 판단하고, 조회한 것과 다른 행을 쓰는가**"를 본다. 그렇다면 쓰기 스큐를 의심한다.
- 제약으로 표현되면 제약이 먼저다. 안 되면 부모 행 락을 쓴다. SERIALIZABLE은 재시도 구조가 갖춰졌을 때 고른다.
- 순차 테스트로는 드러나지 않는다. 두 트랜잭션이 모두 조회를 마친 뒤 쓰도록 맞춘 동시성 테스트가 필요하다.

## 정리

| 방법 | 없는 행도 보호 | 충돌 시 | 주의할 점 |
|---|---|---|---|
| 조회한 행 잠금 | 불가 | 대기 | 잠금 순서 |
| 부모 행 잠금 | 가능 | 대기 | READ COMMITTED에서 사용 |
| 제약 조건 | 가능 | 에러 | 표현할 수 있는 규칙만 |
| SERIALIZABLE | 가능 | 한쪽 실패 | 재시도 필수 |

갱신 유실은 **같은 행**의 문제이고, 쓰기 스큐는 **같은 규칙**의 문제다. 행이 아니라 규칙을 기준으로 무엇을 직렬화할지 정해야 한다.

## 참고

- [PostgreSQL Documentation: Transaction Isolation](https://www.postgresql.org/docs/current/transaction-iso.html)
