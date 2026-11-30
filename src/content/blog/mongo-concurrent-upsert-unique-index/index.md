---
title: "MongoDB 동시 upsert 와 unique 인덱스"
description: "findAndModify upsert 가 동시에 실행될 때 중복 문서가 생기는 이유와 unique 인덱스·중복 키 재조회로 막는 방법을 정리합니다."
pubDate: "2026-11-30T09:43:53+09:00"
category: "Database"
tags: ["mongodb", "upsert", "concurrency", "unique-index", "spring-data"]
---
"없으면 만들고 있으면 고친다"는 upsert 는 한 번에 끝나는 원자 연산처럼 보인다. 하지만 같은 키로 동시에 여러 번 실행되면 MongoDB 에서도 문서가 두 개 생길 수 있다.

이 글은 왜 그런지, 그리고 unique 인덱스와 중복 키 재조회로 어떻게 막는지를 정리한다. 예시는 Spring Data MongoDB(Kotlin) 기준이다.

## 문제 상황

[메시지 브로커를 걷어내면서](../remove-kafka-for-low-volume-events/) CDC 로 받던 조직 정보를, 조회할 때 upsert 하는 방식으로 바꿨다. CDC 는 파티션 하나에서 순서대로 처리했으니 경합이 없었다. 조회 시 upsert 는 다르다. 클라이언트는 로그인 직후 여러 API 를 병렬로 부르고, 그 요청들이 같은 조직을 동시에 upsert 한다.

```kotlin
fun upsertBySourceId(sourceId: String, name: String): Organization =
    mongoTemplate.findAndModify(
        Query(Criteria.where("sourceId").`is`(sourceId)),
        Update().set("name", name),
        FindAndModifyOptions.options().upsert(true).returnNew(true),
        Organization::class.java,
    )!!
```

1. 요청 A 와 B 가 같은 `sourceId` 로 동시에 들어온다.
2. 둘 다 조건에 맞는 문서를 찾지 못한다.
3. 둘 다 새 문서를 insert 한다.
4. 같은 키의 문서가 두 개가 된다.
5. 이후 "키로 한 건 조회"가 결과가 여러 건이라 예외로 깨진다.

로컬에서 같은 조직으로 동시 요청을 보내자 실제로 이렇게 됐다.

![인덱스가 없으면 동시에 없음을 본 두 요청이 모두 insert 해 문서가 두 개가 되고, unique 인덱스가 있으면 한쪽이 중복 키 오류를 받아 다시 조회해 문서는 한 개로 남는다](./img-1.svg)

## 방법 1. unique 인덱스

**다중 서버: 가능.**

MongoDB 문서는 unique 인덱스가 없으면 upsert 가 중복 문서를 만들 수 있다고 적고 있다. 조회 조건 필드에 unique 인덱스를 건다.

```javascript
db.organizations.createIndex({ sourceId: 1 }, { unique: true })
```

인덱스가 있으면 경합에서 진 쪽은 두 결과 중 하나가 된다.

- 서버가 방금 insert 된 문서를 대신 **update** 한다. 조건이 같음(equality) 비교뿐이고, 그 필드가 unique 인덱스 키와 맞고, update 가 키 필드를 바꾸지 않을 때다.
- 조건이 맞지 않으면 **중복 키 오류**(E11000)로 실패한다.

위 예시는 첫째 조건에 맞는다. 그래도 조건 하나만 어긋나면 둘째 경우가 되니, 애플리케이션은 오류를 받을 수 있다고 보고 대비한다.

이미 중복이 있으면 인덱스 생성이 실패한다. 먼저 중복을 찾아 정리한다.

```javascript
db.organizations.aggregate([
  { $group: { _id: "$sourceId", n: { $sum: 1 } } },
  { $match: { n: { $gt: 1 } } }
])
```

## 방법 2. 중복 키 예외 시 재조회

**다중 서버: 가능.**

Spring Data MongoDB 는 중복 키 오류를 `org.springframework.dao.DuplicateKeyException` 으로 바꿔 던진다(`MongoExceptionTranslator`). 이 예외는 "이미 누가 만들었다"는 뜻이니 다시 조회하면 된다.

```kotlin
import org.springframework.dao.DuplicateKeyException

fun upsert(sourceId: String, name: String): Organization =
    try {
        organizationStore.upsertBySourceId(sourceId, name)
    } catch (e: DuplicateKeyException) {
        organizationStore.findBySourceId(sourceId)!!   // 경합에서 진 쪽
    }
```

재조회한 문서의 이름은 이긴 쪽이 쓴 값이다. 같은 원본에서 온 값이라 대부분 같지만, 다르면 한 번 더 upsert 해도 된다.

이 처리를 서비스가 아니라 저장소(Store) 계층에 두면, 같은 컬렉션을 쓰는 다른 경로(기존 컨슈머 등)도 같이 보호된다.

## 방법 3. 테스트는 두 층으로

**다중 서버: 해당 없음.**

우리가 쓰던 인메모리 Mongo 대역에서는 unique 인덱스 동작은 확인할 수 있었지만, 실제 동시 경합은 재현되지 않았다. 그래서 두 층으로 나눴다.

- 슬라이스 테스트: "인덱스가 있을 때 같은 키로 upsert 두 번 → 1건"
- 실제 경합: 로컬 MongoDB 컨테이너나 dev 환경에 병렬 요청을 보내 중복이 없는지 확인

## 실무에서는

- 코드에 인덱스 선언이 없다고 DB 에 없는 것은 아니고, 그 반대도 마찬가지다. 배포 전에 dev·prod 모두 실제 인덱스와 중복 여부를 확인한다.
- 인덱스 생성은 DDL 성격이라 코드 배포보다 먼저, 별도 절차로 적용한다.
- 같은 문제는 RDB 에서도 생긴다. PostgreSQL 이라면 `INSERT ... ON CONFLICT` 로 한 문장에 묶는다([Postgres atomic upsert 로 채번하기](../postgres-atomic-upsert-sequence-numbering/)).

## 정리

| 상황 | 결과 | 대응 |
|---|---|---|
| 인덱스 없음 + 동시 upsert | 중복 문서 생성 | unique 인덱스 추가(중복 정리 먼저) |
| 인덱스 있음 + 동시 upsert | 서버가 update 로 처리하거나, 한쪽이 중복 키 오류 | 예외 시 재조회 |
| 테스트 | 인메모리 대역으로는 경합 재현이 안 됨 | 슬라이스 테스트 + 실제 병렬 요청 |

## 참고

- [MongoDB 문서 — db.collection.update(): Upsert with Duplicate Values](https://www.mongodb.com/docs/manual/reference/method/db.collection.update/)
- [Spring Data MongoDB — MongoExceptionTranslator](https://github.com/spring-projects/spring-data-mongodb/blob/main/spring-data-mongodb/src/main/java/org/springframework/data/mongodb/core/MongoExceptionTranslator.java)
