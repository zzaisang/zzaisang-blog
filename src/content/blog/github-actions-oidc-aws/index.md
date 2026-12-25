---
title: "GitHub Actions OIDC로 AWS 인증"
description: "GitHub Actions에 AWS 액세스 키를 저장하지 않고 OIDC로 임시 자격 증명을 받는 설정과 신뢰 정책 작성법을 정리합니다."
pubDate: "2026-12-25T10:32:23+09:00"
category: "DevOps"
tags: ["github-actions", "oidc", "aws", "iam", "ci-cd", "ecs"]
---

GitHub Actions에서 AWS에 배포하려고 액세스 키를 시크릿에 넣어 두는 경우가 많다. 이 키는 만료되지 않는다. 한 번 새면 누군가 지울 때까지 쓸 수 있다.

OIDC를 쓰면 **저장해 둘 키가 없어진다**. 이 글은 설정 방법과, 가장 틀리기 쉬운 신뢰 정책의 `sub` 조건을 정리한다. 2026년 7월에 바뀐 `sub` 형식도 함께 다룬다.

## 문제 상황

```yaml
- uses: aws-actions/configure-aws-credentials@v6
  with:
    aws-access-key-id: ${{ secrets.AWS_ACCESS_KEY_ID }}
    aws-secret-access-key: ${{ secrets.AWS_SECRET_ACCESS_KEY }}
    aws-region: ap-northeast-2
```

- 키에 만료가 없어 직접 교체해야 한다.
- 저장소가 늘면 같은 키를 여러 곳에 복사하게 된다.
- 어느 저장소, 어느 브랜치에서 쓰는지 AWS가 구분하지 못한다. 키만 맞으면 통과한다.

## 어떻게 동작하나

![작업이 GitHub에서 받은 JWT를 AWS STS에 보내면, STS가 서명과 신뢰 정책을 확인하고 임시 자격 증명을 돌려준다](./img-1.svg)

1. 워크플로 작업이 GitHub에 토큰을 요청한다.
2. GitHub이 서명된 토큰(JWT)을 준다. 토큰에는 저장소와 브랜치 정보가 들어 있다.
3. 토큰을 AWS STS에 보내 `AssumeRoleWithWebIdentity`를 호출한다.
4. AWS는 서명을 검증하고 역할의 **신뢰 정책**과 토큰 내용을 비교한다.
5. 맞으면 임시 자격 증명을 준다. `configure-aws-credentials`의 기본 유효 시간은 1시간이다.

## 1. OIDC 공급자 등록

AWS 계정에 한 번만 한다.

```bash
aws iam create-open-id-connect-provider \
  --url https://token.actions.githubusercontent.com \
  --client-id-list sts.amazonaws.com
```

예전 글에는 `--thumbprint-list`에 인증서 지문을 넣으라는 설명이 많다. 지금은 선택 항목이다(AWS CLI 문서).

## 2. 신뢰 정책

누가 이 역할을 맡을 수 있는지 정한다.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::111122223333:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": "repo:example-org/example-api:environment:production"
        }
      }
    }
  ]
}
```

`sub`가 핵심이다. 공급자 주소는 **GitHub의 모든 저장소가 함께 쓴다**. `sub`를 우리 조직이나 저장소로 제한하지 않으면 남의 저장소에서도 이 역할을 맡을 수 있다고 AWS 문서가 경고한다. 그래서 IAM은 `sub` 조건이 없거나 값이 와일드카드뿐인 신뢰 정책을 만들 때 거부한다.

### sub 값은 실행 조건마다 다르다

| 실행 조건 | `sub` |
|---|---|
| 브랜치 | `repo:ORG/REPO:ref:refs/heads/main` |
| 태그 | `repo:ORG/REPO:ref:refs/tags/v1.0.0` |
| PR 이벤트 | `repo:ORG/REPO:pull_request` |
| environment 지정 | `repo:ORG/REPO:environment:production` |

작업에 `environment`를 지정하면 **브랜치 정보 대신 environment가 들어간다**. 브랜치로 조건을 걸어 둔 상태에서 `environment: production`을 추가하면 인증이 실패한다.

### 새 저장소는 형식이 다르다

2026년 7월 15일 이후에 만든 저장소는 소유자 ID와 저장소 ID가 들어간 형식을 기본으로 쓴다(GitHub 문서).

```text
이전: repo:octo-org/octo-repo:ref:refs/heads/main
이후: repo:octo-org@123456/octo-repo@456789:ref:refs/heads/main
```

이름만 쓰면 조직이나 저장소 이름이 다른 사람에게 넘어갔을 때 같은 `sub`를 만들 수 있다. ID는 다시 쓰이지 않으니 이 문제가 없다.

- 그 전에 만든 저장소는 옛 형식을 유지한다. 원하면 설정에서 새 형식으로 바꿀 수 있다.
- **기존 저장소도 이름을 바꾸거나 이전하면 새 형식으로 넘어간다.** 저장소 이름을 바꾼 뒤 배포 인증이 깨졌다면 여기부터 본다.

ID는 `gh`로 확인한다.

```bash
gh api repos/example-org/example-api --jq '{owner: .owner.id, repo: .id}'
```

ID는 저장소 부분에만 붙고 뒤쪽 규칙은 그대로다. environment를 쓰는 새 저장소라면 조건은 이런 모양이 된다. GitHub 문서의 새 형식 예시는 브랜치뿐이라, 같은 규칙을 environment에 적용한 값이다.

```text
repo:example-org@123456/example-api@456789:environment:production
```

## 3. 워크플로

```yaml
name: deploy
on:
  push:
    branches: [main]

permissions:
  id-token: write
  contents: read

jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: production
    steps:
      - uses: aws-actions/configure-aws-credentials@v6
        with:
          role-to-assume: arn:aws:iam::111122223333:role/example-api-deploy
          aws-region: ap-northeast-2
      - run: aws sts get-caller-identity
      - run: |
          aws ecs update-service \
            --cluster example \
            --service example-api \
            --force-new-deployment
```

- `id-token: write`가 없으면 토큰을 받지 못한다. 이 권한은 **토큰을 요청할 권한**이지 저장소에 쓰는 권한이 아니다.
- `permissions`를 적으면 적지 않은 권한은 빠진다. `actions/checkout`을 쓴다면 `contents: read`를 함께 둔다.
- 계정 ID와 역할 이름은 비밀 값이 아니다. 시크릿이 아니라 변수로 두어도 된다.

## 범위를 어디까지 좁힐까

### 방법 1. 저장소 전체 허용

`StringLike`로 `repo:example-org/example-api:*`를 허용한다.

- **운영 배포용: 부적합**
- 장점: 브랜치나 environment가 바뀌어도 그대로 동작한다.
- 단점: 아무 브랜치에서나 역할을 맡을 수 있다. 브랜치에 푸시할 수 있는 사람은 모두 배포 권한을 가진 셈이다.

### 방법 2. 브랜치 지정

- **운영 배포용: 가능**
- 장점: `main`에 병합된 코드만 역할을 맡는다. 브랜치 보호 규칙과 잘 맞는다.
- 단점: 승인 단계를 따로 둘 수 없다.

### 방법 3. environment 지정

- **운영 배포용: 권장**
- 장점: 개발과 운영의 역할을 나누기 쉽다. environment에 승인자와 배포 가능 브랜치를 걸 수 있다.
- 단점: **보호 규칙을 걸지 않으면 의미가 없다.** 아무 브랜치의 워크플로나 `environment: production`이라고 적으면 되기 때문이다. AWS 문서도 보호 규칙을 함께 쓰라고 강하게 권한다.

## 실무에서는

- 옮길 때는 역할을 먼저 만들고 워크플로를 바꾼다. 배포가 되는지 확인한 뒤 액세스 키를 비활성화하고, 며칠 지켜본 다음 삭제한다.
- `Not authorized to perform sts:AssumeRoleWithWebIdentity`가 나오면 대부분 `sub`가 다른 것이다. environment 지정 여부와 새 형식 여부를 차례로 확인한다.
- 역할을 나눈다. PR에서 도는 `terraform plan`에는 읽기 위주의 역할을, `main`의 `apply`에는 쓰기 역할을 준다. 상태 파일을 잠그는 권한은 [Terraform S3 상태 잠금](../terraform-s3-state-lock/)에 정리했다.
- 신뢰 정책은 **누가** 맡는지만 정한다. 맡은 뒤 **무엇을** 할 수 있는지는 권한 정책이 정한다. OIDC로 바꿔도 `AdministratorAccess`를 붙여 두면 위험은 크게 줄지 않는다.

## 정리

| | 액세스 키 | OIDC |
|---|---|---|
| 저장하는 비밀 값 | 있음 | 없음 |
| 유효 기간 | 지울 때까지 | 기본 1시간 |
| 저장소·브랜치 제한 | 불가 | `sub` 조건으로 가능 |
| 자주 틀리는 곳 | 키 교체 누락 | `sub` 형식 |

설정은 공급자 등록, 신뢰 정책, `id-token: write` 세 가지다. 안전한지는 그중 **`sub`를 얼마나 좁게 적었는지**가 결정한다.

## 참고

- [GitHub Docs: Configuring OpenID Connect in Amazon Web Services](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws)
- [GitHub Docs: OpenID Connect reference](https://docs.github.com/en/actions/reference/security/oidc)
- [AWS IAM: Create a role for OpenID Connect federation](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_create_for-idp_oidc.html)
- [aws-actions/configure-aws-credentials](https://github.com/aws-actions/configure-aws-credentials)
