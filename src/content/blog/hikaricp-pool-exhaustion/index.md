---
title: "HikariCP 커넥션 풀 고갈 진단"
description: "HikariCP 커넥션 풀이 마를 때 나오는 신호와 원인을 찾는 순서, 풀 크기와 누수 감지 설정을 정리합니다."
pubDate: "2026-12-01T09:09:38+09:00"
category: "Spring"
tags: ["spring", "hikaricp", "connection-pool", "jpa", "open-in-view", "micrometer"]
---
[트랜잭션 안의 외부 API 호출](../transactional-external-api-call/)에서 커넥션을 오래 쥐면 풀이 마른다고 했다. 실제로 풀이 마르면 로그에는 "커넥션을 못 얻었다"는 결과만 남고 원인은 보이지 않는다. 이 글은 HikariCP 풀 고갈을 어떤 신호로 알아채고 어떤 순서로 원인을 찾는지 정리한다.

예시는 Spring Boot + Spring Data JPA + HikariCP 기준이다.

## 문제 상황

트래픽이 평소와 비슷한데 요청이 한꺼번에 느려지다가 다음 예외가 쏟아진다.

```text
HikariPool-1 - Connection is not available, request timed out after 30000ms (total=10, active=10, idle=0, waiting=3)
```

`connectionTimeout`(기본 30초) 동안 풀에서 커넥션을 얻지 못했다는 뜻이다. 괄호 안은 그 순간의 풀 상태다. HikariCP 5.1.0부터 붙고, 그 전 버전은 `30000ms.`로 끝난다. 이 메시지는 **결과**다. DB가 느린지, 커넥션을 오래 쥐는 코드가 있는지, 반납을 안 하는지는 따로 봐야 한다.

![커넥션 10개가 모두 외부 API 응답을 기다리며 묶여 있어, 11번째 요청은 30초 동안 대기하다 예외로 끝난다](./img-1.svg)

## 1. 신호: 무엇을 봐야 하나

Spring Boot Actuator와 Micrometer를 쓰면 HikariCP 지표가 자동으로 나온다.

- `hikaricp.connections.active`: 지금 빌려 간 커넥션 수
- `hikaricp.connections.pending`: 커넥션을 기다리는 스레드 수
- `hikaricp.connections.acquire`: 커넥션을 얻는 데 걸린 시간
- `hikaricp.connections.usage`: 빌린 뒤 반납까지 걸린 시간

**active가 최대치에 붙고 pending이 쌓이면** 풀 고갈이다. 이때 usage가 길면 "오래 쥐는 코드", usage는 짧은데 active가 꽉 차면 "요청 자체가 많거나 풀이 작음"을 의심한다.

## 2. 원인 1. 커넥션을 쥔 채 다른 일을 기다린다

가장 흔하다. 트랜잭션 안에서 외부 API, 파일 업로드, 다른 서비스 호출을 기다리는 동안 커넥션은 반납되지 않는다. 해법은 앞 글처럼 트랜잭션 밖으로 빼는 것이다. PostgreSQL에서는 이런 커넥션이 `idle in transaction` 상태로 보인다([PostgreSQL idle in transaction 타임아웃](../postgres-idle-in-transaction-timeout/)).

- **찾는 법**: usage 지표가 길고, 스레드 덤프에서 커넥션을 쥔 스레드가 HTTP 클라이언트 대기 상태다.

## 3. 원인 2. Open Session In View

Spring Boot는 `spring.jpa.open-in-view`가 기본 `true`이고, 시작할 때 이를 경고 로그로 알린다. 켜져 있으면 영속성 컨텍스트가 요청 끝까지 열려 있다. 컨트롤러에서 지연 로딩이 한 번이라도 일어나면 그때 잡은 커넥션이 **응답을 다 쓸 때까지** 묶인다.

```yaml
spring:
  jpa:
    open-in-view: false
```

- **찾는 법**: 트랜잭션은 짧은데 usage가 요청 전체 시간과 비슷하다.
- **주의**: 끄면 컨트롤러·뷰의 지연 로딩이 `LazyInitializationException`으로 바뀐다. 필요한 데이터는 서비스 계층에서 미리 읽어 DTO로 넘긴다.

## 4. 원인 3. 커넥션을 반납하지 않는다

`DataSource`에서 직접 커넥션을 꺼내고 `close()`를 빠뜨리면 그 커넥션은 풀로 돌아오지 않는다. 시간이 지날수록 쓸 수 있는 커넥션이 줄어든다.

```yaml
spring:
  datasource:
    hikari:
      leak-detection-threshold: 10000
```

`leakDetectionThreshold`는 기본 0(꺼짐)이다. 값을 주면 그 시간보다 오래 반납되지 않은 커넥션에 대해 **빌려 간 위치의 스택 트레이스**를 경고로 남긴다. 누수뿐 아니라 원인 1·2처럼 오래 쥐는 코드도 같이 잡힌다.

- **찾는 법**: 트래픽이 없어도 active가 0으로 돌아오지 않는다.

## 5. 풀을 키우면 되나

풀을 키우는 건 마지막이다. 원인 1~3이 있으면 풀을 늘려도 조금 늦게 마를 뿐이다. DB 쪽 커넥션 한도도 서버 대수 × 풀 크기만큼 소모한다. ECS 태스크가 10개, 풀이 20이면 DB는 200개를 버텨야 한다.

HikariCP 위키(About Pool Sizing)는 출발점으로 `코어 수 × 2 + 유효 디스크 수`를 제안하고, 큰 풀보다 작은 풀이 대개 낫다고 설명한다. 한 요청이 커넥션을 동시에 여러 개 잡는 코드라면 풀 안에서 서로 기다리는 교착이 생길 수 있어, 이 경우 위키는 `스레드 수 × (요청당 동시 커넥션 수 − 1) + 1` 이상을 권한다. 다만 이 공식은 출발점이고 실제 값은 부하 테스트로 정한다.

## 정리

| 신호 | 의심할 원인 | 대응 |
|---|---|---|
| usage 길고 HTTP 대기 스레드 | 트랜잭션 안 외부 호출 | 트랜잭션 분리 |
| 트랜잭션 짧은데 usage가 요청 길이 | Open Session In View | `open-in-view: false` |
| 한가할 때도 active가 안 내려감 | 커넥션 누수 | `leak-detection-threshold`로 위치 찾기 |
| usage 짧은데 active 꽉 참 | 풀이 작음, 트래픽 증가 | 부하 테스트 후 풀 조정 |

실무에서는 **`open-in-view: false`와 `leak-detection-threshold`를 기본으로 켜 두고**, active·pending 지표에 알림을 거는 것만으로 대부분의 고갈을 미리 볼 수 있다. 예외 메시지만 보고 풀 크기부터 늘리지 않는 게 핵심이다.
