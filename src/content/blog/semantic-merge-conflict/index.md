---
title: "git 이 잡지 못하는 의미 충돌"
description: "각각 CI 를 통과한 두 PR 이 합쳐지면 빌드가 깨지는 의미 충돌(semantic merge conflict)의 원인과 대응을 정리합니다."
pubDate: "2026-11-30T09:46:53+09:00"
category: "DevOps"
tags: ["git", "ci", "merge", "testing", "workflow"]
---
두 PR 이 모두 CI 를 통과했고, 텍스트 충돌도 없었다. 그런데 둘을 합치자 테스트가 깨졌다. git 은 줄 단위로만 충돌을 보기 때문에, 코드의 **의미**가 부딪히는 건 알려 주지 않는다. 이런 경우를 의미 충돌(semantic merge conflict)이라고 부른다.

이 글은 [메시지 브로커를 걷어내던](../remove-kafka-for-low-volume-events/) 중 실제로 겪은 경우를 일반화해, 원인과 대응 세 가지를 정리한다.

## 문제 상황

- PR A: `OrderService` 생성자에 새 의존성(`PointClient`)을 하나 추가했다.
- PR B: `OrderService` 를 직접 띄우는 새 테스트를 만들었다. 테스트 컨텍스트에 필요한 빈만 골라 등록하는 방식이었다.

```kotlin
// PR B 의 테스트: 필요한 빈만 골라 띄운다
@SpringBootTest(classes = [OrderService::class, OrderStore::class])
class OrderServiceTest { /* ... */ }
```

1. 두 브랜치가 같은 main 에서 갈라진다.
2. A 는 main 기준으로 초록이다. B 의 테스트는 아직 없다.
3. B 도 main 기준으로 초록이다. 생성자에 새 의존성이 아직 없다.
4. 둘을 합치면 B 의 테스트 컨텍스트에 `PointClient` 빈이 없다. 컨텍스트 로딩이 실패한다.
5. 두 PR 은 서로 다른 파일을 건드렸으니 git 은 아무 말도 하지 않는다.

![같은 main 에서 갈라진 브랜치 A 와 B 는 각각 CI 를 통과하지만, 둘을 합친 결과는 B 의 테스트에 A 가 추가한 의존성이 없어 실패한다](./img-1.svg)

## 방법 1. 합친 상태로 미리 빌드

**적용: 관련 PR 이 동시에 열려 있을 때.**

같은 저장소에 관련된 PR 이 동시에 열려 있으면, main + A + B 를 합친 임시 브랜치로 전체 빌드를 한 번 돌린다. 이번에도 이 단계에서 잡았다.

```bash
git switch -c tmp-integration origin/main
git merge --no-edit origin/feature-a origin/feature-b
./gradlew clean build
```

확인이 끝나면 임시 브랜치는 지운다(`git switch - && git branch -D tmp-integration`).

## 방법 2. 브랜치를 최신으로 유지하도록 강제

**적용: 팀 단위로 상시.**

GitHub 브랜치 보호의 "Require branches to be up to date before merging" 옵션을 켜면, main 보다 뒤처진 브랜치는 머지할 수 없다. 앞 PR 이 머지되면 나중 PR 은 최신 main 을 받아 CI 를 다시 돌려야 한다.

merge queue 는 이걸 자동으로 해 준다. 큐에 들어온 PR 을 최신 main 과 앞선 PR 들을 합친 상태로 검사한 뒤 머지한다. 어느 쪽이든 의미 충돌이 main 에 들어가기 전에 드러난다. 대신 CI 를 더 자주 돌린다.

## 방법 3. 나중 PR 에서 미리 대비

**적용: 머지 순서를 알 때.**

어느 쪽이 먼저 머지될지 알면, 나중 PR 이 앞 PR 의 변경까지 견디도록 미리 고친다. 이번에는 B 의 테스트 컨텍스트에 `PointClient` 를 미리 등록했다. 이미 main 에 있던 클래스라, A 가 없을 때는 쓰이지 않는 빈일 뿐이다. 어느 순서로 머지해도 통과한다.

## 실무에서는

- 관련 PR 을 동시에 올릴 때는 PR 본문에 머지 순서와 서로의 영향을 적는다.
- 필요한 빈만 골라 띄우는 테스트는 빠르지만, 생성자 변경에 민감하다. 의존성이 자주 바뀌는 클래스라면 그 점을 감안한다.
- 같은 구조의 문제는 마이그레이션 버전 번호에서도 생긴다. [병렬 브랜치 마이그레이션 버전 충돌을 CI 로 막기](../flyway-migration-version-ci-guard/)에서 다뤘다.

## 정리

| 대응 | 언제 | 비용 |
|---|---|---|
| 합친 상태로 로컬 빌드 | 관련 PR 이 동시에 열려 있을 때 | 낮음 |
| 최신 브랜치 강제·merge queue | 팀 단위 상시 | 중간(CI 재실행) |
| 나중 PR 에서 미리 대비 | 머지 순서를 알 때 | 낮음 |

## 참고

- [GitHub 문서 — About protected branches](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)
