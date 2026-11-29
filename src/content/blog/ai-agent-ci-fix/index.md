---
title: "AI 에이전트의 CI 자동 수정"
description: "실패한 CI 와 머지 충돌을 AI 에이전트가 고쳐 주는 기능이 나오면서, 초록불이 진짜 수정인지 확인하기 위해 팀이 정해 둘 규칙을 정리합니다."
pubDate: "2026-11-29T17:33:24+09:00"
category: "AI"
tags: ["ai", "coding-agent", "ci", "code-review", "github"]
---
AI 에이전트가 코드를 쓰는 것을 넘어, 빨간 CI 를 초록으로 만들어 주는 단계까지 왔다. 편하지만 질문 하나가 남는다. **초록불이 됐다는 것이 버그가 고쳐졌다는 뜻인가**. 이 글은 CI 자동 수정 에이전트를 팀에 들일 때 정해 둘 규칙을 정리한다.

## 문제 상황

2026년 11월 23일 Anthropic 은 Claude Ship 을 발표했다(Team·Enterprise 플랜, GitHub 저장소 대상). 그중 베타인 PR Steward 는 실패한 CI 체크, 머지 충돌, 리뷰 피드백을 처리한다. 수정을 푸시하면 무엇을 바꿨는지와 **되돌리는 방법**(revert 할 커밋)을 코멘트로 남긴다. `@claude` 로 방향을 주고 `@claude stop` 으로 멈출 수 있다. PR 을 승인하거나 머지하지 않도록 설계됐다(Anthropic 발표 글, Claude Code 문서).

도구가 무엇이든 CI 를 고치는 에이전트가 할 수 있는 수정은 크게 세 갈래다.

1. 실패 원인인 **제품 코드**를 고친다.
2. 실패한 **테스트**를 고친다(기대값 변경, assert 삭제, `@Disabled`).
3. **CI 설정**을 고친다(재시도 추가, 체크 제외, 타임아웃 증가).

![CI 실패를 에이전트가 고치는 세 갈래(제품 코드, 테스트, CI 설정) 모두 CI 통과로 끝난다. 제품 코드 수정은 일반 리뷰로, 테스트·CI 설정 수정은 사람 승인을 거치게 갈라 본다](./img-1.svg)

1번만 진짜 수정이다. 2·3번도 초록불을 만든다. 테스트가 틀렸을 때는 2번이 맞는 수정이기도 해서, 결과만 봐서는 구분이 안 된다. 앞서 [AI 코딩 에이전트와 코드 리뷰 병목](../ai-coding-review-bottleneck/)에서 본 것처럼 리뷰어가 diff 를 덜 꼼꼼히 볼수록 이 구분은 더 어려워진다.

## 규칙 1. 테스트·CI 설정 변경은 따로 승인받게 한다

- **적용: GitHub CODEOWNERS + branch protection 으로 가능**
- `src/test/**`, `.github/workflows/**`, 빌드 설정 파일의 소유자를 사람으로 지정하고, 해당 경로가 바뀌면 그 소유자 승인을 필수로 건다.
- 워크플로 파일도 대상에 넣어야 한다. PR Steward 문서에 따르면 github.com 에서는 설치 권한에 따라 워크플로 파일 변경까지 푸시할 수 있다.
- 에이전트가 "머지하지 않도록 설계"됐더라도 그것만 믿지 않는다. 문서도 머지를 막는 명령 검사는 우회될 수 있으니 필요한 승인은 branch protection 으로 요구하라고 안내한다.
- 장점: 에이전트가 테스트를 건드리는 순간 자동으로 사람 눈을 거친다.
- 단점: 테스트를 함께 고쳐야 하는 정상 수정도 승인을 기다린다.

## 규칙 2. 수정 커밋을 갈래별로 나눠 보이게 한다

- **적용: 에이전트 지시문(CLAUDE.md 등)에 규칙으로 명시**
- "제품 코드 수정과 테스트 수정은 다른 커밋으로", "테스트를 바꿨다면 왜 기존 기대값이 틀렸는지 커밋 본문에" 같은 규칙을 둔다.
- 장점: 리뷰어가 커밋 제목만 보고도 어느 갈래인지 안다.
- 단점: 지시문은 강제가 아니다. 규칙 1 같은 기계적 장치와 함께 써야 한다.

## 규칙 3. 실패를 지우는 변경은 CI 가 먼저 잡는다

- **적용: CI 단계에서 diff 검사 스크립트로 가능**
- 새로 추가된 `@Disabled`, `@Ignore`, `skip`, 줄어든 테스트 개수, `continue-on-error: true` 같은 패턴을 검사해 경고나 실패로 만든다.
- 장점: 사람이 놓쳐도 기계가 먼저 본다.
- 단점: 패턴 목록을 계속 관리해야 하고, 기대값 변경 같은 미묘한 수정은 못 잡는다.

## 규칙 4. 되돌리기와 멈추기를 팀이 알고 있게 한다

- PR Steward 가 남기는 "되돌리는 방법" 코멘트와 `@claude stop`(또는 `claude-pr-steward-watching` 라벨 제거)처럼, 에이전트를 멈추고 되돌리는 경로가 있다면 팀 전원이 알아야 한다.
- 에이전트에게 주는 권한 범위는 [AI 코딩 에이전트의 샌드박스와 권한 확인](../ai-agent-sandbox-vs-permission/)에서 정리한 원칙과 같다. 할 수 있는 일을 먼저 좁히고, 그 안에서 맡긴다.

## 실무에서는

- **CI 자동 수정은 "원인 수정"이 아니라 "초록불 생성기"로 보고 시작한다.** 1번 갈래인지 확인하는 장치를 먼저 깔고 나서 맡기는 범위를 넓힌다.
- 머지 충돌 해결과 린트·포맷 실패처럼 의미가 바뀌지 않는 수정부터 맡기는 것이 안전하다.
- Anthropic 은 Claude 리뷰를 프로세스의 한 층으로 쓰는 자사 Claude Code 팀에서 6월~9월 사이 머지된 PR 이 두 배 넘게 늘고, 되돌린 PR 비율이 40% 넘게 줄었다고 밝혔다(Anthropic 발표 글). CI 자동 수정이 아니라 코드 리뷰 쪽 수치이고, 회사가 직접 낸 수치라 조심해서 봐야 한다. 우리 팀에서 같은 결과가 나온다는 근거도 아니다.

## 정리

| 수정 갈래 | 초록불 | 진짜 수정 여부 | 장치 |
|---|---|---|---|
| 제품 코드 수정 | O | 대체로 맞음 | 일반 리뷰 |
| 테스트 수정 | O | 테스트가 틀렸을 때만 맞음 | CODEOWNERS 승인, 커밋 분리 |
| CI 설정 수정 | O | 대부분 실패를 숨김 | CODEOWNERS 승인, diff 검사 |

## 참고

- [Anthropic — Introducing Claude Ship](https://claude.com/resources/articles/introducing-claude-ship)
- [Claude Code 문서 — PR Steward 가 PR 에서 하는 일](https://code.claude.com/docs/en/pr-steward-pull-requests)
- [Claude Code 문서 — PR Steward 권한과 승인·머지 제한](https://code.claude.com/docs/en/pr-steward-security)
- [GitHub 문서 — About code owners](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners)
