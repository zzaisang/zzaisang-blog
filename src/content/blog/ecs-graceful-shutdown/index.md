---
title: "ECS 태스크 무중단 종료"
description: "ECS 배포·스케일 인 때 태스크가 요청을 끊지 않고 내려가도록 SIGTERM 전달, Spring graceful shutdown, stopTimeout, ALB 등록 해제 지연을 맞추는 방법을 정리합니다."
pubDate: "2026-12-12T14:02:09+09:00"
category: "DevOps"
tags: ["aws-ecs", "graceful-shutdown", "spring-boot", "alb", "sigterm", "docker"]
---

배포할 때마다 몇 건씩 502가 찍히거나, 처리 중이던 요청이 끊기는 경우가 있다. 새 태스크는 잘 떴는데 **옛 태스크가 내려가는 방식**이 문제다. 이 글은 ECS 태스크가 요청을 끊지 않고 내려가도록 맞춰야 할 설정 네 가지를 정리한다.

예시는 ECS 서비스 + ALB, Spring Boot(Kotlin) 컨테이너 기준이다.

## 문제 상황

롤링 배포에서 ECS는 새 태스크가 정상이 되면 옛 태스크를 내린다. 옛 태스크에는 아직 처리 중인 요청이 있을 수 있다. 다음 중 하나라도 어긋나면 요청이 끊긴다.

- ALB가 내려가는 태스크로 계속 새 요청을 보낸다.
- 컨테이너가 SIGTERM을 받지 못해 정리 없이 SIGKILL로 죽는다.
- 앱이 SIGTERM을 받자마자 진행 중 요청을 버리고 종료한다.
- 앱이 정리하는 도중에 ECS의 대기 시간이 끝나 SIGKILL을 맞는다.

## 종료 순서

ALB 타깃 그룹에 붙은 서비스에서 태스크가 내려갈 때 순서는 이렇다(AWS 문서의 태스크 수명 주기 기준).

1. 태스크를 타깃 그룹에서 **등록 해제**한다. ALB는 새 요청을 이 태스크로 보내지 않는다. 태스크 상태는 `DEACTIVATING`이다.
2. 타깃 그룹의 **등록 해제 지연**(`deregistration_delay`) 동안 기존 연결이 끝나기를 기다린다.
3. 태스크가 `STOPPING`으로 넘어가고 컨테이너에 **SIGTERM**을 보낸다.
4. `stopTimeout`이 지나도 컨테이너가 살아 있으면 **SIGKILL**을 보낸다.

![ALB 등록 해제와 드레이닝이 끝난 뒤 SIGTERM이 가고, 앱의 graceful 종료는 stopTimeout이 끝나는 SIGKILL 시점보다 먼저 끝나야 한다](./img-1.svg)

아래 설정 네 가지는 이 순서의 각 단계를 맡는다. 핵심은 앱이 정상 종료하는 시점이 SIGKILL 선 안쪽에 들어오는 것이다.

## 설정 1. SIGTERM이 앱까지 가게 한다

**적용 위치: Dockerfile.**

SIGTERM은 컨테이너의 PID 1 프로세스로 간다. `ENTRYPOINT`를 셸 형식으로 쓰면 PID 1이 `/bin/sh`가 되고, 셸은 신호를 자바 프로세스로 넘기지 않는다. 앱은 정리 기회 없이 SIGKILL로 죽는다.

```dockerfile
# 신호가 java 로 가지 않는다 (PID 1 = sh)
ENTRYPOINT java -jar /app/app.jar

# 신호가 java 로 간다 (PID 1 = java)
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
```

환경 변수 치환 때문에 셸 스크립트가 꼭 필요하면 마지막 줄을 `exec java ...`로 써서 셸을 자바 프로세스로 바꾼다.

태스크 정의의 `linuxParameters.initProcessEnabled`를 켜면 신호 전달과 좀비 프로세스 정리를 맡는 init이 PID 1이 된다. 다만 init이 신호를 넘기는 대상은 바로 아래 자식이다. 셸 형식이면 그 자식이 셸이라 신호가 자바까지 가지 않는다. exec 형식과 함께 쓴다.

- 장점: 설정 한 줄로 나머지 설정이 의미를 갖게 된다.
- 단점: 없다. 이게 안 되면 아래 설정은 전부 효과가 없다.

## 설정 2. Spring Boot graceful shutdown을 켠다

**적용 위치: `application.yml`.**

```yaml
server:
  shutdown: graceful
spring:
  lifecycle:
    timeout-per-shutdown-phase: 20s
```

`server.shutdown: graceful`이면 SIGTERM을 받은 웹 서버는 새 요청을 받지 않고, 진행 중인 요청이 끝나기를 기다린다. 기다리는 한도가 `timeout-per-shutdown-phase`(기본 30초)다. Spring Boot 3.4부터는 graceful이 기본값이지만, 명시해 두면 버전에 상관없이 동작이 분명하다.

스케줄러나 비동기 작업도 같이 봐야 한다. 웹 요청만 기다리고 `@Scheduled` 잡은 끊길 수 있다. 스케줄러 쪽 설정은 [ShedLock 글](../shedlock-redis-scheduled-job-lock/)의 "스케줄러 스레드와 graceful shutdown" 절에 정리했다.

- 장점: 진행 중 요청을 마무리하고 내려간다.
- 단점: 대기 한도를 넘는 긴 요청은 여전히 끊긴다. 긴 작업은 요청 밖(큐, 배치)으로 빼는 편이 낫다.

## 설정 3. stopTimeout을 앱 대기 시간보다 길게 둔다

**적용 위치: 태스크 정의의 컨테이너 설정.**

`stopTimeout`은 SIGTERM과 SIGKILL 사이의 시간이다. 지정하지 않으면 30초다. 앱이 정리에 쓰는 시간보다 짧으면 정리 도중에 죽는다.

```json
{
  "name": "app",
  "stopTimeout": 40
}
```

기준은 단순하다. **앱의 graceful 대기 + 스케줄러 대기 + 여유 < stopTimeout**. 위 예시라면 웹 20초에 여유를 더해 40초로 잡았다. Fargate에서는 최댓값이 120초이므로 그 안에서 맞춘다. EC2 시작 유형에서 값을 비워 두면 컨테이너 에이전트의 `ECS_CONTAINER_STOP_TIMEOUT`을 따른다.

- 장점: 앱이 정해진 정리 절차를 끝까지 밟는다.
- 단점: 너무 길게 잡으면 멈춘 앱도 그만큼 늦게 죽고, 배포가 늘어진다.

## 설정 4. 등록 해제 지연을 요청 길이에 맞춘다

**적용 위치: ALB 타깃 그룹 속성.**

`deregistration_delay`는 기본 300초다. 대부분의 API는 요청이 몇 초 안에 끝나므로 5분을 다 기다릴 필요가 없다. 반대로 너무 짧으면 진행 중이던 요청이 끝나기 전에 SIGTERM이 간다.

- 기준: **가장 긴 정상 요청 시간보다 조금 길게.** API 서버라면 수십 초면 충분한 경우가 많다.
- 배포 시간: 이 값은 태스크를 내릴 때마다 그대로 더해진다. 배포가 왜 느린지 따질 때 먼저 의심받는 값이지만, 원인이 다른 곳에 있을 때도 있다. [ECS 배포 시간 단축 글](../ecs-deploy-waiter-backoff/)에서 그 과정을 다뤘다.

- 장점: 내려가는 태스크로 새 요청이 가지 않는 상태에서 SIGTERM을 받는다.
- 단점: 길게 잡을수록 배포와 스케일 인이 느려진다.

## 실무에서는

| 설정 | 위치 | 기준 |
|---|---|---|
| exec 형식 ENTRYPOINT | Dockerfile | PID 1이 java인지 확인 |
| `server.shutdown: graceful` | application.yml | 항상 켠다 |
| `timeout-per-shutdown-phase` | application.yml | 가장 긴 정상 요청 + 여유 |
| `stopTimeout` | 태스크 정의 | 앱 대기 합계 + 여유 |
| `deregistration_delay` | 타깃 그룹 | 가장 긴 정상 요청보다 조금 길게 |

확인은 로컬에서 먼저 한다. 컨테이너를 띄우고 긴 요청을 보낸 상태에서 `docker stop`(SIGTERM 후 기본 10초 뒤 SIGKILL)을 걸어 본다. 요청이 끝까지 응답하고 로그에 graceful shutdown 완료가 찍히면 신호 전달과 앱 설정은 맞다.

정리하면, 무중단 종료는 **ALB 드레이닝 → 신호 전달 → 앱 대기 → 컨테이너 한도** 네 단계의 시간이 서로 안쪽에 들어오게 맞추는 일이다. 하나라도 어긋나면 배포 때마다 몇 건씩 요청이 끊긴다.

## 참고

- [Amazon ECS task lifecycle](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-lifecycle-explanation.html) (AWS 문서)
- [ContainerDefinition: stopTimeout](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_ContainerDefinition.html) (AWS API 레퍼런스)
- [LinuxParameters: initProcessEnabled](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_LinuxParameters.html) (AWS API 레퍼런스)
- [Edit target group attributes: Deregistration delay](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/edit-target-group-attributes.html) (AWS 문서)
- [Graceful Shutdown](https://docs.spring.io/spring-boot/reference/web/graceful-shutdown.html) (Spring Boot 문서)
- [docker container stop](https://docs.docker.com/reference/cli/docker/container/stop/) (Docker 문서)
