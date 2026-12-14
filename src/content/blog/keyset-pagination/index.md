---
title: "키셋 페이지네이션"
description: "OFFSET 페이지네이션이 뒤로 갈수록 느려지는 이유와, 마지막 키 기준으로 이어 읽는 키셋(커서) 페이지네이션 구현·인덱스 설계를 정리합니다."
pubDate: "2026-12-14T11:17:44+09:00"
category: "Database"
tags: ["postgresql", "pagination", "keyset-pagination", "index", "spring-data-jpa"]
---

목록 API 를 `LIMIT 20 OFFSET 100000` 으로 만들면 첫 페이지는 빠른데 뒤 페이지로 갈수록 느려진다. 페이지를 넘기는 사이 새 글이 들어오면 같은 행이 두 번 보이거나 빠지기도 한다. 이 글은 **마지막으로 읽은 키 다음부터** 읽는 **키셋 페이지네이션**(keyset, 커서 페이지네이션)을 정리한다. 예시는 PostgreSQL 과 Spring Data JPA 기준이다.

## 문제 상황

```sql
SELECT id, created_at, title
FROM post
ORDER BY created_at DESC, id DESC
LIMIT 20 OFFSET 100000;
```

- DB 는 **앞의 100,000 행을 실제로 읽고 버린 뒤** 20 행을 돌려준다. 인덱스가 있어도 건너뛸 행 수만큼 일을 한다.
- 1 페이지를 본 뒤 새 글 1개가 들어오면, 2 페이지 첫 행은 1 페이지 마지막 행과 같다(**중복**). 삭제가 일어나면 반대로 **누락**된다.

![OFFSET 은 페이지가 뒤로 갈수록 버리는 행이 길어지고, 키셋은 인덱스에서 커서 위치로 바로 이동해 20행만 읽는다](./img-1.svg)

배치로 전체를 훑을 때도 같다. [대량 백필을 나눠 처리할 때](../postgres-batched-backfill/) OFFSET 으로 나누면 뒤 배치일수록 느려진다.

## 방법 1. OFFSET 페이지네이션

- **임의 페이지 이동: 가능** ("37 페이지로 이동")
- 장점: 구현이 쉽다. 전체 페이지 수 표시와 잘 맞는다.
- 단점: 깊은 페이지가 느리다. 동시 쓰기에서 중복·누락이 생긴다.

## 방법 2. 키셋 페이지네이션

정렬 키의 마지막 값을 커서로 받아 그 **다음**부터 읽는다.

```sql
SELECT id, created_at, title
FROM post
WHERE (created_at, id) < (:lastCreatedAt, :lastId)
ORDER BY created_at DESC, id DESC
LIMIT 20;
```

- **임의 페이지 이동: 불가** (다음·이전만)
- 장점: 인덱스에서 커서 위치로 바로 찾아가므로 **몇 번째 페이지든 비용이 비슷**하다. 중간에 행이 추가·삭제돼도 중복이 없다.
- 단점: "N 페이지로 이동"이 안 된다. 정렬 기준이 바뀌면 커서 형식도 바뀐다.

### 핵심 1. 정렬 키는 유일해야 한다

`created_at` 만으로 정렬하면 같은 시각의 행 사이에서 경계가 흔들린다. **유일한 컬럼(`id`)을 꼬리에 붙여** 순서를 완전히 정한다.

### 핵심 2. 인덱스가 정렬과 같아야 한다

```sql
CREATE INDEX idx_post_created_id ON post (created_at DESC, id DESC);
```

PostgreSQL 은 `(created_at, id) < (...)` 같은 **행 비교**를 이 복합 인덱스의 `Index Cond` 로 처리한다. 목록에 필요한 컬럼까지 인덱스에 담으면 [인덱스 온리 스캔](../postgres-index-only-scan/)까지 노릴 수 있다.

### 핵심 3. 커서는 불투명하게 넘긴다

클라이언트에 `created_at`·`id` 를 그대로 노출하기보다 Base64 로 묶은 문자열 하나로 준다. 정렬 기준이 바뀌어도 API 형식은 유지된다.

## 직접 재본 실행 계획

로컬 PostgreSQL 15 에 `post` 100만 행을 넣고 위 인덱스를 만든 뒤 `EXPLAIN (ANALYZE, BUFFERS)` 로 쟀다. 시간은 캐시가 데워진 두 번째 실행 기준이다.

| 쿼리 | 인덱스에서 읽은 행 | 실행 시간 |
|---|---|---|
| `OFFSET 100000` | 100,020 | 약 10ms |
| `OFFSET 900000` | 900,020 | 약 93ms |
| 키셋 (행 비교, 900,000번째 키 다음) | 20 | 약 0.05ms |

OFFSET 은 건너뛴 행 수에 비례해 느려졌다. 키셋은 같은 위치를 읽는데도 20 행만 읽었다.

```text
Limit (actual time=0.020..0.023 rows=20 loops=1)
  ->  Index Scan using idx_post_created_id on post (actual ... rows=20 loops=1)
        Index Cond: (ROW(created_at, id) < ROW('2025-12-21 14:00:00+09'::timestamp with time zone, 900000))
```

### 함정. OR 로 풀어 쓰면 인덱스 조건이 사라진다

행 비교를 아래처럼 OR 로 풀어 써도 결과는 같다.

```sql
WHERE created_at < :c OR (created_at = :c AND id < :id)
```

그런데 같은 환경에서 이 형태는 인덱스를 **순서대로 훑으며 거르기만** 했다. 실행 시간은 약 75ms 로 OFFSET 과 비슷했다.

```text
Index Scan using idx_post_created_id on post (actual ... rows=20 loops=1)
  Filter: ((created_at < ...) OR ((created_at = ...) AND (id < 900000)))
  Rows Removed by Filter: 900000
```

OR 형태를 써야 한다면 앞에 `created_at <= :c` 를 하나 더 붙인다. 이 조건이 `Index Cond` 가 되어 커서 위치부터 읽기 시작한다. 같은 환경에서 약 0.03ms 였다.

```sql
WHERE created_at <= :c
  AND (created_at < :c OR (created_at = :c AND id < :id))
```

## Spring Data JPA 로 구현

```kotlin
interface PostRepository : JpaRepository<Post, Long> {
    // 첫 페이지: 커서 없이 최신순
    fun findAllByOrderByCreatedAtDescIdDesc(pageable: Pageable): List<Post>

    // 다음 페이지: 커서 다음부터
    @Query(
        """
        SELECT p FROM Post p
        WHERE p.createdAt <= :createdAt
          AND (p.createdAt < :createdAt
               OR (p.createdAt = :createdAt AND p.id < :id))
        ORDER BY p.createdAt DESC, p.id DESC
        """
    )
    fun findNext(createdAt: Instant, id: Long, pageable: Pageable): List<Post>
}

val first = postRepository.findAllByOrderByCreatedAtDescIdDesc(PageRequest.of(0, 20))
val next = postRepository.findNext(cursor.createdAt, cursor.id, PageRequest.of(0, 20))
```

JPQL 은 위 함정을 피한 형태로 썼다. `created_at <= :createdAt` 이 인덱스 범위를 정하고, 괄호 안 OR 이 경계 행을 정확히 거른다. 행 비교를 그대로 쓰고 싶다면 `nativeQuery = true` 로 앞의 SQL 을 쓰면 된다. 어느 쪽이든 실행 계획에 `Index Cond` 가 붙는지 확인한다.

`Pageable` 은 `LIMIT` 용으로만 쓰고 페이지 번호는 항상 0 이다. `Page` 대신 `List`(또는 `Slice`)를 돌려줘야 전체 개수를 세는 `count` 쿼리가 따로 나가지 않는다.

## 실무에서는

- 무한 스크롤·"더 보기"·외부 API 의 목록 동기화·배치 전체 순회는 **키셋**이 기본이다.
- 관리자 화면처럼 페이지 번호가 꼭 필요하고 데이터가 적으면 **OFFSET** 도 괜찮다.
- 둘을 섞을 수도 있다. 앞쪽 몇 페이지만 OFFSET 으로 열고, 그 뒤는 키셋으로 이어 간다.

## 정리

| 항목 | OFFSET | 키셋 |
|---|---|---|
| 깊은 페이지 비용 | 건너뛴 행만큼 커짐 | 거의 일정 |
| 임의 페이지 이동 | 가능 | 불가 |
| 동시 쓰기 중 중복·누락 | 생김 | 없음 |
| 필요한 인덱스 | 정렬 인덱스 | 정렬 키 + 유일 키 복합 인덱스 |

면접에서는 OFFSET 이 **앞 행을 읽고 버린다**는 점, 키셋은 **유일한 정렬 키와 같은 순서의 인덱스**가 있어야 성립한다는 점이 핵심이다.
