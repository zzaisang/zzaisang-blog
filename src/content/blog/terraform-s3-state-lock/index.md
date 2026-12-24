---
title: "Terraform S3 상태 잠금"
description: "Terraform 상태 파일의 동시 실행을 DynamoDB 없이 S3 잠금 파일로 막는 설정과 이전 방법을 정리합니다."
pubDate: "2026-12-24T12:25:03+09:00"
category: "DevOps"
tags: ["terraform", "aws", "s3", "state-lock", "github-actions"]
---

두 사람이 같은 Terraform 구성을 동시에 `apply`하면 상태 파일이 꼬일 수 있다. S3 백엔드에서는 이것을 막으려고 DynamoDB 테이블을 따로 만들어 왔다. 지금은 **S3만으로 잠글 수 있고**, DynamoDB 방식은 사용 중단 예정(deprecated)이다.

이 글은 S3 잠금의 동작과 설정, DynamoDB에서 옮기는 방법을 정리한다. Terraform 1.17 기준이다.

## 문제 상황

```hcl
terraform {
  backend "s3" {
    bucket = "example-tfstate"
    key    = "app/terraform.tfstate"
    region = "ap-northeast-2"
  }
}
```

이 설정에는 잠금이 없다. **S3 백엔드의 잠금은 기본으로 꺼져 있다**(Terraform 공식 문서). CI와 로컬에서 동시에 `apply`하면 이렇게 된다.

1. 둘 다 같은 상태 파일을 읽는다.
2. 각자 리소스를 만든다.
3. 나중에 쓴 쪽이 상태 파일을 덮어쓴다.
4. 먼저 만든 리소스는 AWS에는 있는데 상태 파일에는 없다.

DB의 갱신 유실과 같은 구조다([재고 동시성 처리 방법](../inventory-concurrency-control/)). 대상이 행이 아니라 상태 파일일 뿐이다.

## 방법 1. DynamoDB 잠금

`dynamodb_table`에 테이블 이름을 적는다. 테이블에는 문자열 파티션 키 `LockID`가 필요하다.

- **동시 실행 차단: 가능**
- 장점: 오래된 버전에서도 동작한다.
- 단점: 잠금만을 위한 테이블과 권한을 관리해야 한다. 1.11에서 사용 중단 예정이 됐고, 공식 문서는 이후 마이너 버전에서 제거한다고 적고 있다.

## 방법 2. S3 잠금 파일

`use_lockfile`을 켠다.

```hcl
terraform {
  required_version = ">= 1.11"

  backend "s3" {
    bucket       = "example-tfstate"
    key          = "app/terraform.tfstate"
    region       = "ap-northeast-2"
    encrypt      = true
    use_lockfile = true
  }
}
```

- **동시 실행 차단: 가능**
- 장점: 버킷 하나로 끝난다.
- 단점: 잠금 파일에 대한 권한을 추가해야 한다.

이 기능은 1.10에 처음 들어갔고 1.11에서 정식이 됐다(Terraform CHANGELOG).

## 어떻게 잠기나

Terraform은 상태 파일 옆에 `<key>.tflock` 객체를 만든다. 이때 **객체가 없을 때만 쓰는 조건부 쓰기**를 쓴다. 동시에 두 쪽이 만들려 해도 하나만 성공한다.

![apply A가 .tflock을 먼저 만들면 apply B의 같은 쓰기는 412로 거절되고, A가 끝나 파일을 지운 뒤에야 다음 실행이 잠글 수 있다](./img-1.svg)

S3 에뮬레이터에 두 개를 띄워 확인했다. 첫 번째에서 `apply`가 도는 동안 두 번째에서 `plan`을 실행하면 바로 실패한다. 일부를 줄여 옮기면 이렇다.

```text
Error: Error acquiring the state lock

Error message: operation error S3: PutObject, https response error
StatusCode: 412, ... api error PreconditionFailed
Lock Info:
  ID:        46b8a398-6e0f-7e22-32c4-af81267926a3
  Path:      example-tfstate/app/terraform.tfstate
  Operation: OperationTypeApply
  Version:   1.17.3
```

`Lock Info`에 누가 언제 어떤 작업으로 잠갔는지 나온다. `apply`가 끝나면 `.tflock` 객체는 사라진다.

바로 실패하는 대신 기다리게 할 수도 있다. 같은 상황에서 아래처럼 실행하면 앞 작업이 끝난 뒤 정상으로 이어진다.

```bash
terraform plan -lock-timeout=60s
```

## IAM 권한

잠금 파일에는 **삭제 권한**까지 필요하다. 상태 파일 권한만 있던 역할에 그대로 켜면 잠금 파일을 다루지 못해 실패한다.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::example-tfstate"
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject"],
      "Resource": "arn:aws:s3:::example-tfstate/app/terraform.tfstate"
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::example-tfstate/app/terraform.tfstate.tflock"
    }
  ]
}
```

상태 파일 자체에는 삭제 권한을 주지 않는다. 버킷 버전 관리도 켜 둔다. 공식 문서도 실수로 지우거나 잘못 쓴 상태를 되돌릴 수 있도록 권한다.

## DynamoDB에서 옮기기

두 설정은 **함께 켤 수 있다**. 이때 Terraform은 양쪽 잠금을 모두 얻는다. 그래서 한 번에 바꾸지 않고 두 단계로 옮긴다.

1. `.tflock` 권한을 추가하고, `dynamodb_table`을 둔 채 `use_lockfile = true`를 더한다.
2. 모든 사람과 CI가 새 설정을 쓰는지 확인한다.
3. `dynamodb_table`을 지우고, 마지막에 테이블을 삭제한다.

백엔드 설정이 바뀌므로 단계마다 다시 초기화한다.

```bash
terraform init -reconfigure
```

1단계를 건너뛰면 옛 설정은 DynamoDB만, 새 설정은 S3만 잠그는 시간이 생긴다. 서로의 잠금을 보지 못하니 **잠금이 없는 것과 같다**.

## 실무에서는

- CI에서는 상태 잠금에 더해 실행 자체를 줄 세운다. GitHub Actions라면 `concurrency`를 쓴다.

```yaml
concurrency:
  group: terraform-app-production
  cancel-in-progress: false
```

- 기본 설정에서 대기 자리는 하나뿐이다. 새 실행이 들어오면 먼저 기다리던 실행이 취소된다. 모두 차례로 실행하려면 `queue: max`를 더한다.
- `cancel-in-progress`는 끈다. `apply` 도중에 취소되면 잠금이 남거나 일부만 반영될 수 있다.
- 잠금이 남았으면 `Lock Info`를 보고 **그 작업이 정말 끝났는지** 먼저 확인한다. 그다음 `terraform force-unlock <LOCK_ID>`를 쓴다. 살아 있는 작업의 잠금을 풀면 두 작업이 동시에 쓴다.
- `-lock=false`는 습관적으로 붙이지 않는다. 에러는 사라지지만 막으려던 문제가 돌아온다.
- 상태 파일은 환경과 서비스별로 나눈다. 파일 하나에 모두 넣으면 상관없는 작업끼리도 서로 기다린다. 버킷과 키 이름은 [AWS 리소스 명명 규칙](../aws-resource-naming-conventions/)처럼 먼저 기준을 정해 둔다.

## 정리

| | 잠금 없음 | DynamoDB | S3 잠금 파일 |
|---|---|---|---|
| 설정 | 기본값 | `dynamodb_table` | `use_lockfile = true` |
| 추가 리소스 | 없음 | 테이블 | 없음 |
| 추가 권한 | 없음 | 테이블 읽기·쓰기·삭제 | `.tflock` 읽기·쓰기·삭제 |
| 상태 | 동시 실행 위험 | 사용 중단 예정 | 1.11부터 정식 |

새로 만든다면 S3 잠금 파일을 쓰면 된다. 이미 DynamoDB를 쓴다면 **둘 다 켠 기간을 두고** 옮기는 것이 핵심이다.

## 참고

- [Terraform Documentation: S3 Backend](https://developer.hashicorp.com/terraform/language/backend/s3)
- [Terraform Documentation: force-unlock](https://developer.hashicorp.com/terraform/cli/commands/force-unlock)
- [GitHub Docs: Control workflow concurrency](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)
- [Terraform 1.11 CHANGELOG](https://github.com/hashicorp/terraform/blob/v1.11/CHANGELOG.md)
