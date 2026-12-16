---
title: "ECS 헬스 체크와 유예 기간"
description: "ECS 서비스에서 컨테이너 헬스 체크, ALB 타깃 그룹 헬스 체크, healthCheckGracePeriodSeconds 가 각각 무엇을 보는지와 Spring Boot 기동 시간에 맞춰 설정하는 방법을 정리합니다."
pubDate: "2026-12-16T23:11:31+09:00"
category: "DevOps"
tags: ["aws-ecs", "health-check", "alb", "spring-boot", "actuator", "deployment"]
---
배포하면 새 태스크가 떴다가 금방 죽고, 다시 떴다가 또 죽는 경우가 있다. 앱은 멀쩡한데 **기동이 끝나기 전에 헬스 체크가 실패로 판정한** 것이다. 이 글은 ECS 서비스에서 헬스 체크를 보는 세 곳과, 그 판정 시점을 맞추는 방법을 정리한다.

[ECS 태스크 무중단 종료](../ecs-graceful-shutdown/)가 태스크가 내려가는 쪽이었다면, 이 글은 올라오는 쪽이다. 예시는 ECS 서비스 + ALB, Spring Boot(Kotlin) 컨테이너 기준이다.

## 문제 상황

Spring Boot 앱은 JVM 기동, 빈 생성, DB 커넥션 풀 준비, Flyway 마이그레이션까지 끝나야 요청을 받을 수 있다. 이 시간이 헬스 체크가 기다려 주는 시간보다 길면 이렇게 된다.

1. 태스크가 시작된다.
2. 앱이 아직 기동 중인데 헬스 체크가 실패한다.
3. 실패가 쌓여 태스크가 **비정상**으로 판정되고, ECS 가 태스크를 내리고 새로 띄운다.
4. 새 태스크도 같은 이유로 죽는다.

![유예 기간이 기동 시간보다 짧으면 기동이 끝나기 전에 헬스 체크 실패가 쌓여 태스크가 교체되고, 기동 시간보다 길면 그 실패가 무시된 뒤 정상으로 판정된다](./img-1.svg)

헬스 체크는 한 곳이 아니라 세 곳에서 본다. 어디서 실패했는지 먼저 구분해야 한다.

## 1. 무엇이 보나: 헬스 체크 세 곳

| 위치 | 누가 판정 | 실패하면 |
|---|---|---|
| 컨테이너 헬스 체크 | ECS 에이전트(태스크 정의의 `healthCheck`) | 필수 컨테이너면 태스크가 비정상, 교체 |
| ALB 타깃 그룹 헬스 체크 | ALB | 트래픽을 안 보내고, ECS 가 태스크를 교체 |
| 유예 기간 | ECS 서비스(`healthCheckGracePeriodSeconds`) | 이 기간 안의 ALB·컨테이너 헬스 체크 실패는 교체 사유로 안 친다 |

앞의 둘은 **판정**이고, 마지막 하나는 판정을 **언제부터 믿을지**다.

## 2. 방법 1. Actuator 에 readiness 를 따로 둔다

**적용 위치**: `application.yml`

헬스 체크가 볼 엔드포인트부터 정한다. Spring Boot 는 liveness 와 readiness 를 나눠 준다.

```yaml
management:
  endpoint:
    health:
      probes:
        enabled: true
  endpoints:
    web:
      exposure:
        include: health
```

- `/actuator/health/liveness`: 프로세스가 살아 있는가. 외부 의존성을 보지 않는다.
- `/actuator/health/readiness`: 요청을 받을 준비가 됐는가. 기동이 끝나야 UP 이 된다.

ALB 타깃 그룹은 **readiness** 를 본다. 트래픽을 보낼지 말지의 문제이기 때문이다.

liveness 에 DB 체크를 넣지 않는 것이 중요하다. DB 가 잠깐 느려졌을 때 모든 태스크의 liveness 가 실패하면, ECS 가 멀쩡한 태스크를 한꺼번에 교체한다. DB 문제가 배포 장애로 번진다.

- 장점: "살아 있음"과 "받을 준비 됨"을 나눠 판정할 수 있다.
- 단점: 엔드포인트가 둘이라 어디에 무엇을 연결했는지 문서로 남겨야 한다.

## 3. 방법 2. 컨테이너 헬스 체크에 startPeriod 를 준다

**적용 위치**: 태스크 정의의 컨테이너 설정

```json
{
  "name": "app",
  "healthCheck": {
    "command": ["CMD-SHELL", "curl -fs http://localhost:8080/actuator/health/liveness || exit 1"],
    "interval": 15,
    "timeout": 5,
    "retries": 3,
    "startPeriod": 60
  }
}
```

`startPeriod` 동안의 실패는 `retries` 에 세지 않는다. 기본값은 0(꺼짐)이고 최대 300초까지 줄 수 있다. 기동 시간보다 길게 잡는다. 이 기간 안에 한 번이라도 성공하면 그때부터는 실패가 바로 세진다.

나머지 기본값은 `interval` 30초, `timeout` 5초, `retries` 3회다. 위 예시처럼 `interval` 을 줄이면 고장을 더 빨리 잡는다.

이미지에 `curl` 이 없으면 명령이 항상 실패한다. Alpine 계열이면 기본으로 들어 있는 `wget -q -O /dev/null` 로 바꿀 수 있다. distroless 이미지는 셸도 없어 `CMD-SHELL` 자체가 돌지 않는다. 이때는 컨테이너 헬스 체크를 빼고 ALB 헬스 체크에 맡기거나, 헬스 체크용 실행 파일을 이미지에 넣고 `CMD` 형식으로 부른다.

- 장점: ALB 없이도 컨테이너가 멈춘 상태(데드락, 응답 없음)를 잡는다.
- 단점: 명령이 컨테이너 안에서 돌아 이미지 구성에 의존한다. ALB 헬스 체크와 기준이 다르면 판정이 엇갈린다.

## 4. 방법 3. 서비스 유예 기간을 기동 시간보다 길게 둔다

**적용 위치**: ECS 서비스 설정

```json
{
  "serviceName": "app",
  "healthCheckGracePeriodSeconds": 90
}
```

태스크가 시작된 뒤 이 시간 동안은 ALB 헬스 체크와 컨테이너 헬스 체크가 실패해도 ECS 가 태스크를 내리지 않는다. 지정하지 않으면 0초라서, 기동 중 실패가 그대로 교체 사유가 된다. 기준은 **가장 느린 기동 시간 + 여유**다. 평소 기동 시간이 아니라, Flyway 마이그레이션이 길게 도는 배포처럼 느린 경우를 기준으로 잡는다. 운영 DB 에 Flyway 를 붙였다면 [Flyway 도입 글](../flyway-production-introduction/)에서 본 것처럼 마이그레이션 시간이 기동 시간에 그대로 더해진다.

- 장점: 느린 기동 때문에 생기는 교체 루프를 막는다.
- 단점: 길게 잡으면 **정말 고장 난 태스크도 그만큼 늦게** 교체된다. 무한정 늘리지 않는다.

## 5. 방법 4. 배포 서킷 브레이커로 루프를 끊는다

**적용 위치**: ECS 서비스의 배포 설정

```json
{
  "deploymentConfiguration": {
    "deploymentCircuitBreaker": { "enable": true, "rollback": true }
  }
}
```

새 태스크가 계속 정상에 이르지 못하면 배포를 실패로 보고 이전 버전으로 되돌린다. 유예 기간을 잘못 잡았을 때의 안전장치다. 헬스 체크를 고치는 설정이 아니라, 고장 난 배포가 끝없이 재시도되지 않게 하는 설정이다.

- 장점: 잘못된 배포가 서비스를 오래 붙잡지 않는다.
- 단점: 실패 판정까지 시간이 걸린다. 원인은 여전히 로그에서 찾아야 한다.

## 실무에서는

| 설정 | 위치 | 기준 |
|---|---|---|
| readiness / liveness 분리 | application.yml | ALB 는 readiness, 컨테이너는 liveness |
| liveness 에 외부 의존성 금지 | Actuator 그룹 설정 | DB·외부 API 체크는 readiness 쪽에만 |
| `startPeriod` | 태스크 정의 | 가장 느린 기동 시간 + 여유 |
| `healthCheckGracePeriodSeconds` | 서비스 | 가장 느린 기동 시간 + 여유 |
| 배포 서킷 브레이커 | 서비스 배포 설정 | 켜고 rollback 까지 |

확인은 로컬에서 먼저 한다. 컨테이너를 띄우고 `/actuator/health/readiness` 가 UP 이 되기까지 걸리는 시간을 재 본다. 그 시간이 유예 기간과 `startPeriod` 의 기준이 된다.

정리하면, 헬스 체크 문제는 **판정 기준**(무엇을 보나)과 **판정 시점**(언제부터 믿나) 두 가지다. 기준은 readiness 와 liveness 를 나눠 정하고, 시점은 가장 느린 기동 시간에 맞춘다.
