---
title: "ALB 502와 keep-alive 타임아웃"
description: "배포도 장애도 없는데 ALB가 가끔 502를 내는 원인인 유휴 타임아웃 역전과, Spring Boot·ALB 설정을 맞추는 방법을 정리합니다."
pubDate: "2026-12-23T08:14:34+09:00"
category: "DevOps"
tags: ["aws", "alb", "ecs", "keep-alive", "tomcat", "spring-boot"]
---

배포도 없고 CPU도 여유롭다. 애플리케이션 로그에는 에러가 하나도 없다. 그런데 ALB 지표에는 **502가 하루에 몇 건씩** 찍힌다.

이런 502의 흔한 원인이 **유휴 타임아웃 역전**이다. 애플리케이션이 ALB보다 먼저 연결을 닫는 경우다. 이 글은 원인을 확인하고 설정을 맞추는 방법을 정리한다. 예시는 AWS ALB, ECS, Spring Boot(내장 Tomcat) 기준이다.

## 문제 상황

ALB는 요청마다 연결을 새로 맺지 않는다. 애플리케이션과 맺은 연결을 남겨 뒀다가 다음 요청에 다시 쓴다. 이것이 **keep-alive**다. 한동안 요청이 없으면 어느 한쪽이 연결을 닫는다.

문제는 애플리케이션이 먼저 닫을 때 생긴다.

1. 연결이 한동안 비어 있다.
2. 앱이 유휴 시간이 지나 연결을 닫는다. 닫는다는 신호(FIN)가 ALB로 가는 중이다.
3. ALB는 아직 신호를 받지 못해 그 연결로 요청을 보낸다.
4. 앱은 이미 닫은 연결이라 요청을 처리하지 않는다.
5. ALB가 클라이언트에 502를 돌려준다.

![앱이 연결을 닫는 FIN과 ALB가 보낸 요청이 도중에 엇갈려, 앱은 요청을 처리하지 못하고 ALB가 502를 돌려준다](./img-1.svg)

요청이 애플리케이션 코드까지 오지 못했으니 **애플리케이션 로그에는 아무것도 남지 않는다**. 2번과 3번이 겹치는 짧은 순간에만 생겨서 재현도 어렵다.

AWS 문서도 애플리케이션의 유휴 타임아웃을 로드 밸런서보다 **크게** 두라고 권한다. 그렇지 않으면 연결이 닫혔다는 패킷을 받기 전에 요청을 보내 502가 날 수 있다고 설명한다.

## 기본값이 왜 위험한가

| 위치 | 설정 | 기본값 |
|---|---|---|
| ALB | `idle_timeout.timeout_seconds` | 60초 |
| Tomcat | `keepAliveTimeout` | `connectionTimeout` 값을 따름 |
| Tomcat | `connectionTimeout` | 60초 (배포판의 `server.xml`은 20초) |

Spring Boot의 내장 Tomcat은 배포판의 `server.xml`을 쓰지 않는다. 따로 설정하지 않았다면 **ALB와 애플리케이션이 둘 다 60초**다. 누가 먼저 닫을지 알 수 없는 상태다. Spring Boot 3.5(Tomcat 10.1)와 4.2(Tomcat 11)를 기본 설정으로 띄워 재 보니 둘 다 유휴 연결을 60초에 닫았다.

`server.tomcat.connection-timeout`을 줄여 둔 서비스는 더 위험하다. keep-alive 타임아웃을 따로 정하지 않으면 **그 값도 함께 줄어든다**. 느린 연결을 막으려고 5초로 줄였다면, 유휴 연결도 5초 만에 닫힌다. 같은 방법으로 재서 확인한 동작이다.

## 1. 원인 확인하기

502가 전부 이 문제는 아니다. 먼저 **누가 502를 만들었는지** 가른다.

| CloudWatch 지표 | 의미 |
|---|---|
| `HTTPCode_ELB_502_Count` | ALB가 만든 502 |
| `HTTPCode_Target_5XX_Count` | 애플리케이션이 응답한 5xx |

ALB 액세스 로그에서는 `elb_status_code`가 `502`이고 `target_status_code`가 `-`이면 ALB가 만든 응답이다(AWS Knowledge Center). 그다음 시점을 본다.

| 502가 몰리는 때 | 의심할 것 |
|---|---|
| 배포 중 | 종료 처리. [ECS 태스크 무중단 종료](../ecs-graceful-shutdown/) |
| 태스크가 재시작될 때 | 메모리 부족, 프로세스 비정상 종료 |
| 특정 API에서만 | 잘못된 응답 헤더, 처리 중 연결 종료 |
| 시점과 API가 제각각 | **유휴 타임아웃 역전** |

## 2. 애플리케이션 타임아웃 늘리기

- **적용 위치: 애플리케이션**
- 장점: ALB 설정을 바꾸지 않으므로 다른 서비스에 영향이 없다.
- 단점: ALB 뒤의 서비스마다 적용해야 한다.

```yaml
server:
  tomcat:
    keep-alive-timeout: 75s
```

ALB의 60초보다 크게 잡는다. 정답이 정해진 숫자는 아니다. 여유를 조금 두면 된다.

`connection-timeout`은 건드리지 않아도 된다. 두 값은 역할이 다르다.

- `connection-timeout`: 연결된 뒤 **요청이 오기를** 기다리는 시간
- `keep-alive-timeout`: 응답한 뒤 **다음 요청을** 기다리는 시간

컨테이너 안에 Nginx 같은 프록시가 있으면 **ALB와 직접 연결된 쪽**의 설정을 바꿔야 한다. 프록시와 애플리케이션 사이에도 같은 규칙이 한 번 더 적용된다.

## 3. ALB 타임아웃 줄이기

- **적용 위치: ALB**
- 장점: 애플리케이션을 배포하지 않아도 된다.
- 단점: 그 ALB를 쓰는 **모든 서비스**에 적용된다. 응답이 오래 걸리는 API가 끊길 수 있다.

```bash
aws elbv2 modify-load-balancer-attributes \
  --load-balancer-arn "$ALB_ARN" \
  --attributes Key=idle_timeout.timeout_seconds,Value=50
```

ALB의 유휴 타임아웃은 요청 사이의 빈 시간에만 적용되지 않는다. 요청을 보내고 **응답을 기다리는 동안** 데이터가 오가지 않아도 적용된다. 50초로 줄이면 첫 바이트까지 50초가 넘는 API는 504가 된다.

반대 경우도 조심한다. 느린 API 때문에 ALB 값을 120초로 올리면 **애플리케이션의 75초가 다시 더 짧아진다**. 두 값은 항상 함께 바꿔야 한다.

현재 값은 이렇게 확인한다.

```bash
aws elbv2 describe-load-balancer-attributes \
  --load-balancer-arn "$ALB_ARN" \
  --query "Attributes[?Key=='idle_timeout.timeout_seconds'].Value" \
  --output text
```

## 4. 적용 확인

애플리케이션에 직접 연결해 요청을 한 번 보내고, 연결이 언제 닫히는지 잰다. ALB를 거치면 ALB와의 연결을 재게 되므로 로컬이나 Python이 있는 컨테이너 안에서 실행한다.

```bash
python3 - <<'PY'
import socket, time

s = socket.create_connection(("localhost", 8080))
s.settimeout(120)
s.sendall(b"GET /actuator/health HTTP/1.1\r\nHost: localhost\r\n\r\n")

start = time.monotonic()
while s.recv(4096):
    start = time.monotonic()
print(f"closed after {time.monotonic() - start:.1f}s idle")
PY
```

75초 근처가 나와야 한다. 로컬의 Spring Boot 4.2에서는 `closed after 75.1s idle`이 나왔다. 바로 닫힌다면 응답에 `Connection: close`가 있는지 본다.

배포한 뒤에는 `HTTPCode_ELB_502_Count`를 며칠 비교한다. 원래 드물게 나던 에러라서 한두 시간으로는 판단하기 어렵다.

## 실무에서는

- 규칙은 하나다. **요청을 보내는 쪽이 연결을 먼저 닫게 한다.** 보내는 쪽이 닫으면 닫힌 연결로 요청을 보낼 일이 없다.
- 서비스가 다른 서비스를 호출할 때도 같다. HTTP 클라이언트 커넥션 풀의 최대 유휴 시간을 상대 서버나 ALB의 유휴 타임아웃보다 **짧게** 둔다.
- 502를 받은 클라이언트가 무조건 재시도하면 안 된다. 다른 원인의 502라면 애플리케이션이 이미 요청을 처리했을 수도 있다. 결제 같은 요청은 [멱등키를 받는 API 설계](../idempotency-key-api/)가 먼저다.
- 두 값을 Terraform이나 설정 파일에 적을 때 서로를 가리키는 주석을 남긴다. 한쪽만 바꾸는 실수가 가장 흔한 재발 경로다.

## 정리

| 연결 구간 | 먼저 닫아야 하는 쪽 | 설정 관계 |
|---|---|---|
| ALB와 애플리케이션 | ALB | ALB 60초 < 애플리케이션 75초 |
| 프록시와 애플리케이션 | 프록시 | 프록시 유휴 시간 < 애플리케이션 |
| HTTP 클라이언트와 ALB | HTTP 클라이언트 | 풀 유휴 시간 < ALB |

애플리케이션 로그가 깨끗한데 502가 난다면 코드보다 **타임아웃의 순서**를 먼저 본다. 값의 크기보다 어느 쪽이 더 큰지가 중요하다.

## 참고

- [AWS 문서: Edit attributes for your Application Load Balancer](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/edit-load-balancer-attributes.html)
- [AWS Knowledge Center: Troubleshoot Application Load Balancer HTTP 502 errors](https://repost.aws/knowledge-center/elb-alb-troubleshoot-502-errors)
- [Apache Tomcat 10.1: The HTTP Connector](https://tomcat.apache.org/tomcat-10.1-doc/config/http.html)
- [Spring Boot: Common Application Properties](https://docs.spring.io/spring-boot/appendix/application-properties/index.html)
