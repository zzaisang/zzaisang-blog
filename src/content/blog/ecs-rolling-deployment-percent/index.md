---
title: "ECS 롤링 배포 비율 설정"
description: "ECS 롤링 배포의 minimumHealthyPercent·maximumPercent 가 배포 속도와 가용성을 어떻게 바꾸는지 정리합니다."
pubDate: "2026-12-19T18:06:42+09:00"
category: "DevOps"
tags: ["aws", "ecs", "rolling-deployment", "minimum-healthy-percent", "maximum-percent"]
---
ECS 배포가 유난히 오래 걸리거나, 반대로 배포 중에 잠깐 5xx 가 튄다. 둘 다 원인이 같은 곳에 있는 경우가 많다. 롤링 배포의 **minimumHealthyPercent 와 maximumPercent** 두 숫자다. 이 글은 두 값이 배포 순서를 어떻게 정하는지, 상황별로 어떻게 고르는지를 정리한다. 예시는 ECS 서비스(REPLICA, ALB 연결) + Fargate 기준이다.

## 문제 상황

`desiredCount = 2` 인 API 서비스를 배포한다.

```json
{
  "deploymentConfiguration": {
    "minimumHealthyPercent": 50,
    "maximumPercent": 100
  }
}
```

- maximumPercent 100 이면 태스크를 2개보다 많이 띄울 수 없다.
- 그래서 ECS 는 **기존 태스크 1개를 먼저 내리고** 새 태스크 1개를 띄운다.
- 그 사이 트래픽은 남은 1개가 전부 받는다. 평소 2개로 버티던 트래픽이면 지연이 튀거나 오류가 난다.
- 반대로 min 100 / max 100 으로 두면 내릴 수도, 더 띄울 수도 없어서 **배포가 진행되지 않는다.**

## 두 값의 의미

- **minimumHealthyPercent**: 배포 중 RUNNING·healthy 상태로 유지해야 하는 태스크의 하한. desiredCount 에 대한 비율이고 올림한다. ALB 에 연결된 서비스는 타깃 그룹 헬스 체크까지 통과해야 이 하한에 셈한다.
- **maximumPercent**: 배포 중 동시에 떠 있을 수 있는 태스크의 상한. PENDING·STOPPING 상태도 포함한다. desiredCount 에 대한 비율이고 내림한다.
- desiredCount 가 4 면 두 설정의 교체 순서는 아래처럼 갈린다. 차이는 새 태스크가 healthy 가 되기 전에 용량이 줄어드느냐다.

![min 50 / max 100 은 기존 태스크를 먼저 내려 용량이 2까지 줄고, min 100 / max 200 은 새 태스크가 healthy 가 된 뒤에 기존 태스크를 내려 용량 4를 유지한다](./img-1.svg)

- 새 태스크가 healthy 로 인정되는 시점은 [헬스 체크와 유예 기간](../ecs-health-check-grace-period/) 설정을 따른다.
- 기존 태스크가 내려갈 때 요청을 잃지 않는 건 [Graceful Shutdown](../ecs-graceful-shutdown/) 몫이다.

## 방법 1. 먼저 띄우고 나중에 내리기 (min 100 / max 200)

다중 태스크: 가능 (REPLICA 서비스 기본값)

- 새 태스크를 desiredCount 만큼 더 띄운다. 새 태스크가 healthy 가 되면 기존 태스크를 내린다.
- 장점: 배포 중 용량이 줄지 않는다. 트래픽에 가장 안전하다.
- 단점: 잠깐 태스크가 2배가 된다. Fargate 비용과 서브넷 IP, DB 커넥션 수도 2배 순간이 생긴다.
- 단점: 마이그레이션이 붙은 앱이면 옛 버전과 새 버전이 동시에 DB 를 쓴다.

## 방법 2. 내리고 띄우기 (min 50 / max 100)

다중 태스크: 가능, 단 태스크 수가 적으면 위험

- 기존 태스크 일부를 먼저 내리고 그 자리에 새 태스크를 띄운다.
- 장점: 리소스 상한을 넘지 않는다. IP·커넥션이 빠듯한 환경에 맞다.
- 단점: 배포 중 용량이 절반까지 줄어든다. desiredCount 가 2 이하면 체감이 크다.
- 단점: 새 태스크가 헬스 체크에 실패하면 줄어든 용량으로 오래 버틴다.

## 방법 3. 조금만 더 띄우기 (min 100 / max 125~150)

다중 태스크: 가능, desiredCount 가 클 때 의미 있음

- desiredCount 8, max 125 면 한 번에 2개씩 더 띄우고 교체한다.
- 장점: 용량을 유지하면서 순간 리소스 증가폭을 줄인다.
- 단점: 교체를 여러 번 반복하므로 배포가 길어진다. desiredCount 가 작으면 내림 때문에 추가 태스크가 0이 되어 배포가 멈출 수 있다.

## 실무에서는

- 먼저 **min 100 이 가능한지**부터 본다. 가능하면 max 는 desiredCount 에서 최소 1개는 더 띄울 수 있는 값으로 맞춘다.
- desiredCount 가 1~2 인 서비스에서 min 50 은 사실상 "한 대로 버티기"다. 트래픽이 있는 API 라면 피한다.
- 배포가 끝나기를 CI 에서 기다린다면, 배포 시간이 이 두 값에 따라 달라진다. [ECS 배포 대기와 백오프](../ecs-deploy-waiter-backoff/)의 대기 시간도 같이 조정한다.
- 순간 2배가 되는 DB 커넥션 수는 풀 크기 × 태스크 수로 미리 계산한다.

## 정리

| 설정 | 배포 중 용량 | 순간 리소스 | 배포 속도 | 맞는 상황 |
|---|---|---|---|---|
| min 100 / max 200 | 유지 | 최대 2배 | 빠름 | 기본값, 대부분의 API |
| min 50 / max 100 | 절반까지 감소 | 그대로 | 빠름 | 리소스 상한이 빡빡할 때 |
| min 100 / max 125~150 | 유지 | 일부 증가 | 느림 | 태스크 수가 많을 때 |
| min 100 / max 100 | 유지 | 그대로 | 진행 안 됨 | 쓰면 안 됨 |

- 핵심은 **"먼저 띄울 여유(max)가 있느냐, 먼저 내릴 여유(min)가 있느냐"** 다. 둘 다 없으면 배포는 멈춘다.

## 참고

- [AWS 문서: Amazon ECS service definition parameters](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/service_definition_parameters.html)
