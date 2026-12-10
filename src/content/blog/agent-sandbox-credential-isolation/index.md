---
title: "에이전트 샌드박스의 자격 증명 격리"
description: "AI 코딩 에이전트 샌드박스가 SSH 키·클라우드 로그인을 기본으로 읽지 못하게 바뀌는 흐름과, 필요한 자격 증명만 열어 주는 방법을 정리합니다."
pubDate: "2026-12-11T08:40:50+09:00"
category: "AI"
tags: ["ai-agent", "claude-code", "codex", "sandbox", "security", "credentials"]
---
[AI 코딩 에이전트의 샌드박스와 권한 확인](../ai-agent-sandbox-vs-permission/)에서 샌드박스는 "에이전트가 실행하는 명령이 닿을 수 있는 범위"를 정한다고 정리했다. 그런데 범위 안에 **홈 디렉터리의 SSH 키와 클라우드 로그인**이 들어 있으면, 파일 쓰기를 막아도 자격 증명은 그대로 읽힌다. 최근 도구 업데이트가 이 기본값을 바꾸고 있다. 이 글은 그 흐름과 실무에서 자격 증명을 여는 방법을 정리한다.

## 문제 상황

에이전트에게 테스트를 돌리라고 시켰다. 샌드박스는 프로젝트 폴더 밖 쓰기를 막는다. 하지만 읽기는 열려 있다.

```bash
# 에이전트가 실행할 수 있는 명령 (샌드박스 안)
cat ~/.ssh/id_ed25519
aws sts get-caller-identity
```

첫 줄은 개인 키를 읽는다. 둘째 줄은 저장된 AWS 로그인으로 실제 계정에 요청한다. 에이전트가 검색 결과나 의존성 README에 섞인 지시를 따르면, 이 자격 증명으로 **사람이 한 것과 구별되지 않는 요청**이 나간다. 쓰기를 막는 샌드박스만으로는 이 경로가 닫히지 않는다.

## 1. 무엇이 바뀌었나: 자격 증명은 기본으로 닫는다

Claude Code 2.1.341(2026-12-09)부터 샌드박스 안에서 실행되는 명령은 **저장된 SSH·클라우드 로그인을 기본으로 읽지 못한다**(Claude Code changelog).

공식 샌드박스 문서가 밝힌 기본 숨김 위치는 다음과 같다(macOS, Linux, WSL2).

- SSH: `~/.ssh` (공개 키 `*.pub`, `known_hosts`, `allowed_signers` 는 제외)
- 클라우드: `~/.aws`, `~/.config/gcloud`, `~/.azure`
- 그 밖에 Okta(`~/.okta`), Vault(`~/.vault-token`), Terraform, GnuPG(`~/.gnupg`), Claude Code 로그인 토큰

![샌드박스 안 명령이 ~/.ssh와 ~/.config/gcloud를 읽으려다 막히고, allowRead에 적은 ~/.aws만 통과한다](./img-1.svg)

반대로 npm, GitHub CLI, HTTPS Git, Docker, Kubernetes 자격 증명은 일상 명령이 쓰므로 계속 읽힌다. 환경 변수와 macOS 키체인도 이 목록에 없다. 또 이 목록은 샌드박스 안 명령에만 적용된다. 에이전트의 파일 읽기 도구는 따로 권한 규칙(`Read(~/.aws/**)` 거부 등)으로 막아야 한다.

다시 열 때는 사용자 설정에서 한 위치만 `sandbox.filesystem.allowRead` 에 적는다.

```json
{
  "sandbox": {
    "filesystem": {
      "allowRead": ["~/.aws"]
    }
  }
}
```

목록 전체를 끄려면 `sandbox.credentials.preset` 을 `"none"` 으로 둔다. 두 설정 모두 저장소의 `.claude/settings.json` 이 아니라 사용자 설정·관리 설정·`--settings` 플래그에서만 적용된다. 저장소가 스스로 자격 증명을 열 수 없게 한 것이다.

같은 달 관리 기능도 늘었다. 2.1.335(2026-12-03)부터 Enterprise Admin Console로 관리하는 조직에서 "Allow local MCP servers"가 꺼져 있으면, 관리자 허용 목록에 없는 로컬 MCP 서버는 멈춘다(Claude Code changelog). 2.1.336(2026-12-03)은 콘솔에서 관리하는 hooks와 status line을 적용한다.

방향은 하나다. **에이전트가 손에 쥐는 것을 "다 열고 막기"에서 "다 닫고 열기"로** 바꾸고 있다.

## 2. 자격 증명이 필요한 작업은 어떻게 하나

닫으면 SSH로 하는 `git push`, `aws` 명령처럼 정말 자격 증명이 필요한 작업이 실패한다. 선택지는 세 가지다.

**방법 1. 필요한 것만 연다.**
- 장점: 로컬에서 바로 쓴다.
- 단점: 연 범위는 다시 에이전트 손에 들어간다. 프로젝트별로 최소한만 연다.

**방법 2. 자격 증명이 필요한 단계는 사람이 한다.**
- 장점: 가장 단순하다. 에이전트는 커밋까지, push와 배포는 사람이 한다.
- 단점: 자리를 비운 동안의 실행([자리를 비운 동안의 에이전트 실행](../unattended-agent-runs/))과 맞지 않는다.

**방법 3. 클라우드 실행으로 넘긴다.**
- 장점: 로컬 키를 아예 건드리지 않는다. 클라우드 환경에 그 작업용 권한만 둔다.
- 단점: 환경을 따로 설정해야 한다.

방법 3을 쓰기 쉽게 하는 업데이트도 나왔다. Codex CLI 0.174.0(2026-12-04)은 `codex --cloud` 로 클라우드 대화를 시작하고 `--env` 로 환경을 고르게 했다. 0.175.0(2026-12-09)은 `codex exec --cloud` 로 스크립트에서 클라우드 작업을 돌린다(ChatGPT & Codex changelog). 로컬 터미널에서 시작하되, 권한은 **클라우드 환경에 묶어 둔** 쪽에서 쓰는 구조다.

## 3. 토큰을 줄 때의 원칙

어느 방법이든 에이전트에게 주는 자격 증명은 같은 원칙을 따른다.

- **범위가 좁은 토큰**: 저장소 하나, 읽기/쓰기 중 필요한 것만. 개인 SSH 키를 그대로 주지 않는다.
- **짧은 수명**: 만료가 있는 토큰을 쓴다.
- **파일 대신 주입**: 홈 디렉터리에 평문으로 두지 않고 실행할 때 환경 변수로 넣는다. 다만 환경 변수는 기본 숨김 대상이 아니므로, 샌드박스 명령에서 감추려면 `sandbox.credentials` 에 따로 적어야 한다. macOS 키체인을 쓰는 방법은 [AI 에이전트에 GitHub 토큰을 안전하게 물리기](../github-pat-macos-keychain/)에 정리했다.

## 정리

| 방식 | 로컬 키 노출 | 무인 실행 | 설정 부담 |
|---|---|---|---|
| 필요한 것만 연다 | 연 범위만 | 가능 | 낮음 |
| 사람이 한다 | 없음 | 불가 | 없음 |
| 클라우드 실행 | 없음 | 가능 | 중간 |

실무에서는 **기본은 닫아 두고**, 자격 증명이 필요한 단계를 목록으로 뽑아 하나씩 방법을 정한다. 샌드박스가 막는 것은 쓰기만이 아니라 **에이전트가 누구의 이름으로 요청을 보낼 수 있는가**다.

## 참고

- [Claude Code changelog](https://code.claude.com/docs/en/changelog) — 2.1.335, 2.1.336, 2.1.341
- [Claude Code 샌드박스 문서](https://code.claude.com/docs/en/sandboxing) — Credentials hidden by default
- [ChatGPT & Codex changelog](https://learn.chatgpt.com/docs/changelog) — Codex CLI 0.174.0, 0.175.0
