---
title: "무중단 컬럼 이름 변경"
description: "롤링 배포 중에 컬럼 이름을 바꾸면 생기는 오류와, expand-contract로 나눠 바꾸는 순서를 정리합니다."
pubDate: "2026-12-25T10:32:13+09:00"
category: "Database"
tags: ["postgresql", "migration", "expand-contract", "flyway", "zero-downtime", "trigger"]
---

컬럼 이름을 바꾸는 SQL은 한 줄이고 금방 끝난다. 그런데 롤링 배포 중에 실행하면 **그 순간부터 옛 버전 앱의 쿼리가 실패한다**. 문제는 DB가 아니라 두 버전의 앱이 함께 떠 있는 시간이다.

이 글은 컬럼 이름을 무중단으로 바꾸는 순서를 정리한다. 예시는 PostgreSQL, Flyway, Spring Data JPA, ECS 롤링 배포 기준이다.

## 문제 상황

`members.phone`을 `phone_number`로 바꾸려고 한다.

```sql
ALTER TABLE members RENAME COLUMN phone TO phone_number;
```

앱이 시작할 때 Flyway가 이 마이그레이션을 실행한다고 하자.

1. 새 태스크가 뜨면서 컬럼 이름을 바꾼다.
2. 옛 태스크는 아직 요청을 받고 있다. [ECS 롤링 배포](../ecs-rolling-deployment-percent/)는 새 태스크가 정상이 된 뒤에 옛 태스크를 내린다.
3. 옛 태스크의 쿼리가 실패한다.

```text
ERROR:  column "phone" does not exist
```

롤백도 막힌다. 옛 이미지로 되돌려도 컬럼 이름은 이미 바뀌어 있다.

## 방법 1. 한 번에 바꾸기

- **두 버전 공존: 불가**
- 장점: 마이그레이션 하나로 끝난다.
- 단점: 옛 버전 앱이 모두 내려갈 때까지 오류가 난다. 앱만 롤백할 수 없다.

점검 시간을 잡고 앱을 모두 내릴 수 있다면 이 방법이 가장 단순하다.

## 방법 2. 앱에서 양쪽에 쓰기

새 컬럼을 더하고, 옮기고, 옛 컬럼을 지운다. **확장 후 축소**(expand-contract)라고 부른다.

- **두 버전 공존: 가능**
- 장점: 단계마다 바로 앞 버전으로 롤백할 수 있다.
- 단점: 배포를 여러 번 나눠야 한다.

| 배포 | 마이그레이션 | 앱 쓰기 | 앱 읽기 |
|---|---|---|---|
| 1 | 새 컬럼 추가 | 둘 다 | 옛 컬럼 |
| 배포 1 완료 후 | 백필 | 둘 다 | 옛 컬럼 |
| 2 | 없음 | 둘 다 | 새 컬럼 |
| 3 | 옛 컬럼 `NOT NULL` 해제 | 새 컬럼 | 새 컬럼 |
| 4 | 옛 컬럼 삭제 | 새 컬럼 | 새 컬럼 |

![배포 1부터 양쪽에 쓰고, 백필이 끝난 뒤 배포 2에서 읽기를 새 컬럼으로 옮기고, 배포 3과 4에서 옛 컬럼을 정리한다](./img-1.svg)

### 배포 1. 추가하고 양쪽에 쓴다

```sql
ALTER TABLE members ADD COLUMN phone_number text;
```

```kotlin
@Entity
@Table(name = "members")
class Member(
    @Column(name = "phone", nullable = false)
    private var legacyPhone: String,
) {
    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    val id: Long = 0

    @Column(name = "phone_number")
    private var newPhone: String? = legacyPhone

    val phone: String get() = legacyPhone

    fun changePhone(value: String) {
        legacyPhone = value
        newPhone = value
    }
}
```

두 필드를 엔티티 안에 숨기고 변경은 `changePhone` 하나로만 받는다. 밖에서 한쪽만 바꾸는 실수를 막기 위해서다. 엔티티를 거치지 않는 JPQL `UPDATE`나 네이티브 쿼리가 있으면 그쪽도 따로 고쳐야 한다.

### 백필은 배포 1이 완전히 끝난 뒤에

옛 태스크가 하나라도 남아 있으면 `phone`에만 쓴다. 이때 백필하면 **이미 옮긴 행이 다시 어긋날 수 있다**. 옛 태스크가 모두 내려간 것을 확인하고 옮긴다.

```sql
UPDATE members
SET phone_number = phone
WHERE phone_number IS DISTINCT FROM phone;
```

조건을 `IS NULL`로 하지 않은 이유가 있다. 배포 중에 새 태스크가 양쪽에 쓴 행을 옛 태스크가 다시 고치면, 새 컬럼은 비어 있지 않은데 값이 다르다. `IS DISTINCT FROM`은 이런 행도 잡는다. 행이 많으면 [배치로 나눠](../postgres-batched-backfill/) 실행한다.

읽기를 옮기기 전에 어긋난 행이 없는지 확인한다.

```sql
SELECT count(*) FROM members WHERE phone_number IS DISTINCT FROM phone;
```

### 배포 2. 읽기를 옮긴다

새 컬럼에서 읽는다. **쓰기는 아직 양쪽에 한다.** 배포 중에 남아 있는 배포 1 태스크가 옛 컬럼을 읽고, 롤백해도 옛 컬럼을 읽기 때문이다.

이때 엔티티의 옛 필드는 **`null`을 받을 수 있게** 바꿔 둔다.

```kotlin
@Column(name = "phone")
private var legacyPhone: String?
```

배포 3이 만든 행은 `phone`이 비어 있다. 배포 2의 필드가 `nullable = false`로 남아 있으면 그런 행을 고칠 때 Hibernate가 `PropertyValueException`을 던진다. 배포 3이 진행되는 동안에도, 배포 2로 롤백했을 때도 생기는 문제다.

### 배포 3. 옛 컬럼에 쓰지 않는다

여기서 자주 놓치는 것이 옛 컬럼의 `NOT NULL`이다. 그대로 두고 새 컬럼에만 쓰면 `INSERT`가 실패한다.

```text
ERROR:  null value in column "phone" of relation "members" violates not-null constraint
```

그래서 제약을 먼저 푼다.

```sql
ALTER TABLE members ALTER COLUMN phone DROP NOT NULL;
```

새 컬럼에 `NOT NULL`이 필요하면 [NOT VALID 제약](../postgres-not-valid-constraint/)을 거쳐 붙인다.

### 배포 4. 옛 컬럼을 지운다

배포 3이 완전히 끝난 다음 배포에서 지운다. 배포 3에 `DROP COLUMN`을 같이 넣으면, 남아 있는 배포 2 태스크가 옛 컬럼에 쓰다가 실패한다.

```sql
ALTER TABLE members DROP COLUMN phone;
```

## 방법 3. 트리거로 양쪽 맞추기

양쪽 쓰기를 앱 대신 DB에 맡긴다.

- **두 버전 공존: 가능**
- 장점: 앱이 여러 개이거나 직접 실행하는 SQL이 있어도 빠지지 않는다. 앱은 옛 컬럼에서 새 컬럼으로 바로 넘어간다.
- 주의: 이미 있던 행은 트리거가 채우지 않는다. 트리거를 만든 뒤 방법 2와 같은 백필을 실행하고 앱을 바꾼다.
- 단점: 로직이 DB에 숨는다. 쓰기마다 비용이 붙고, 끝나면 지워야 한다.

```sql
CREATE FUNCTION sync_member_phone() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.phone_number := coalesce(NEW.phone_number, NEW.phone);
    NEW.phone := coalesce(NEW.phone, NEW.phone_number);
  ELSIF NEW.phone_number IS DISTINCT FROM OLD.phone_number THEN
    NEW.phone := NEW.phone_number;
  ELSIF NEW.phone IS DISTINCT FROM OLD.phone THEN
    NEW.phone_number := NEW.phone;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_sync_member_phone
BEFORE INSERT OR UPDATE ON members
FOR EACH ROW EXECUTE FUNCTION sync_member_phone();
```

PostgreSQL 17에서 확인하면 옛 컬럼에만 쓴 행과 새 컬럼에만 쓴 행이 모두 맞춰진다. 옛 컬럼의 `NOT NULL`도 걸리지 않는다. `BEFORE` 트리거가 값을 채운 뒤에 제약을 검사하기 때문이다.

## 실무에서는

- **정말 바꿔야 하는지** 먼저 따진다. 코드에서만 이름이 거슬린다면 `@Column(name = "phone")`으로 필드 이름만 바꾸면 된다. DB는 그대로다.
- 짧은 `ALTER TABLE`도 강한 락을 잡는다. 앞에 긴 트랜잭션이 있으면 뒤의 쿼리까지 줄을 서니 [lock_timeout](../postgres-migration-lock-timeout/)을 건다.
- 배포 4는 잊기 쉽다. 시작할 때 삭제 작업까지 이슈로 만들어 둔다.
- 지우기 전에 배치, 통계 쿼리, 뷰가 옛 컬럼을 쓰는지 확인한다. 앱 코드만 검색하면 빠진다.

## 정리

| | 한 번에 변경 | 앱에서 양쪽 쓰기 | 트리거 |
|---|---|---|---|
| 두 버전 공존 | 불가 | 가능 | 가능 |
| 앱만 롤백 | 불가 | 바로 앞 단계로 가능 | 트리거가 있는 동안 가능 |
| 맞는 상황 | 점검 시간 있음 | 쓰는 앱이 하나 | 쓰는 곳이 여러 개 |

원칙은 하나다. **스키마는 항상 지금 떠 있는 두 버전 모두와 맞아야 한다.** 이름 변경뿐 아니라 컬럼 삭제와 타입 변경도 이 기준으로 나누면 된다.

## 참고

- [PostgreSQL Documentation: ALTER TABLE](https://www.postgresql.org/docs/current/sql-altertable.html)
