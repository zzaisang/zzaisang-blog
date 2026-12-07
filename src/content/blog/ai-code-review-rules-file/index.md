---
title: "AI 코드 리뷰 규칙 파일"
description: "Claude Code /code-review 가 따르는 REVIEW.md 의 역할과 읽는 위치, CLAUDE.md 와 나눠 쓰는 방법을 정리합니다."
pubDate: "2026-12-08T08:50:00+09:00"
category: "AI"
tags: ["ai-coding-agent", "code-review", "claude-code", "review-md", "developer-workflow"]
---
AI 에게 코드 리뷰를 맡기면 지적이 너무 많거나, 팀이 신경 쓰지 않는 것만 짚는 경우가 많다. 그렇다고 프로젝트 지침 파일(CLAUDE.md)에 리뷰 규칙까지 넣으면 코드를 쓸 때도 그 규칙이 끼어든다. Claude Code 는 11월 말 업데이트(2.1.333)로 **리뷰 전용 규칙 파일 REVIEW.md** 를 로컬 `/code-review` 에서도 읽게 했다. 이 글은 REVIEW.md 가 무엇이고 어디서 읽히는지, CLAUDE.md 와 어떻게 나눠 쓰는지 정리한다.

## 문제 상황

[AI 코딩 시대의 리뷰 병목](../ai-coding-review-bottleneck/)에서 정리했듯, 코드는 빨리 늘고 리뷰는 사람 손에 남는다. AI 리뷰가 이 병목을 덜어 주려면 **팀이 원하는 것만, 팀이 정한 심각도로** 짚어야 한다.

그런데 리뷰 기준을 어디에 적을지가 애매했다.

- CLAUDE.md 에 적으면: 코드를 쓰는 세션에도 리뷰 규칙이 들어간다.
- 리뷰할 때마다 프롬프트로 주면: 사람마다 다르고 남지 않는다.

## 1. REVIEW.md 는 무엇인가

Claude Code 문서는 REVIEW.md 를 이렇게 설명한다. "instructions for reviews alone. Use it to say what your team wants flagged, at what severity, and what to skip." (code.claude.com, Code Review 사용자 지정 문서)

즉 **리뷰할 때만 쓰는 지침**이다. CLAUDE.md 는 리뷰 때도 프로젝트 맥락으로 읽히지만, REVIEW.md 는 코드를 쓰는 세션에는 들어가지 않는다.

![CLAUDE.md 는 코드 작성과 리뷰 모두에 들어가고, REVIEW.md 는 기본 브랜치의 파일이 리뷰에만 들어간다](./img-1.svg)

형식은 자유 마크다운이다. 문서 예시는 "Cap the nits", "Do not report" 같은 제목 아래 불릿으로 규칙을 적는다.

```markdown
## 반드시 짚을 것
- 트랜잭션 안에서 외부 API 를 호출하는 코드
- Flyway 마이그레이션에서 기존 버전 파일을 수정한 경우

## 사소한 지적은 줄인다
- 변수명·포맷 지적은 한 리뷰에 3개까지

## 보고하지 않는다
- 생성된 코드(build/generated) 안의 문제
```

위 예시는 이 블로그에서 다룬 주제로 만든 가상의 규칙이다.

## 2. 어디서 읽나: 기본 브랜치 기준

문서와 변경 기록에서 확인한 내용은 이렇다(Claude Code CHANGELOG, 2026-12-08 확인).

- **2.1.333**: 로컬 `/code-review` 가 저장소 기본 브랜치의 **루트 REVIEW.md** 를 따른다.
- **2.1.334**: 변경이 있는 하위 폴더의 REVIEW.md 도 따른다. 커밋 범위를 주거나 대상 없이 실행할 때 적용된다.
- **2.1.337**: 150,000바이트를 넘거나 괄호가 들어간 폴더에서 일부 규칙을 건너뛰던 문제를 고쳤다.

여기서 중요한 점은 **PR 브랜치가 아니라 기본 브랜치에서 읽는다**는 것이다. 로컬 리뷰는 `origin` 의 기본 브랜치를 마지막 fetch 시점 기준으로 읽고, GitHub 의 관리형 Code Review 는 PR 의 base 브랜치 또는 기본 브랜치에서 읽는다고 문서에 적혀 있다.

이렇게 하는 이유는 추측할 수 있다. PR 안에서 REVIEW.md 를 고쳐 "이 문제는 보고하지 마"라고 적으면 리뷰를 스스로 끌 수 있기 때문이다. 리뷰 기준은 **리뷰받는 변경과 분리**되어야 한다. 이 부분은 문서가 이유를 밝힌 것은 아니니 해석으로 봐야 한다.

## 3. 파일 나누기

REVIEW.md 가 길어지면 다른 파일을 끌어올 수 있다. 루트에 `@review-security.md` 처럼 `@` 와 파일 이름만 있는 줄을 두면 그 파일이 포함된다. 포함할 파일은 저장소 루트에 있어야 하고, 문서 기준 제한은 포함 파일 8개, REVIEW.md 와 합쳐 150,000바이트다.

팀이 이미 스킬 파일로 정리해 둔 규칙이 있으면 `@.claude/skills/<폴더>/SKILL.md` 로 포함할 수도 있다. 스킬 파일은 따로 30,000바이트 제한이 있다.

관리형 Code Review 는 기본 브랜치가 **보호 브랜치**일 때만 이 포함 줄을 실제 파일 내용으로 바꾼다. 보호되지 않은 브랜치에서는 `@` 줄이 그냥 글자로 남는다.

## 4. CLAUDE.md 와 나누는 기준

| 내용 | 둘 곳 |
|---|---|
| 빌드·테스트 명령, 코드 스타일, 디렉터리 구조 | CLAUDE.md |
| 무엇을 버그로 볼지, 심각도 기준 | REVIEW.md |
| 리뷰에서 무시할 경로·지적 유형 | REVIEW.md |
| 코드를 쓸 때도, 리뷰할 때도 지켜야 할 규칙 | CLAUDE.md |

판단 기준은 하나다. **코드를 쓰는 에이전트가 알아야 하는가?** 그렇다면 CLAUDE.md, 리뷰어만 알면 되면 REVIEW.md 다.

## 실무에서는

- REVIEW.md 는 기본 브랜치에 머지되어야 효과가 있다. 규칙을 바꾸는 PR 과 그 규칙으로 리뷰받을 PR 을 분리한다.
- 기본 브랜치를 보호 브랜치로 설정한다. 문서에 따르면 관리형 Code Review 는 보호된 기본 브랜치의 REVIEW.md 를 읽을 때만 심각도 낮추기, 경로 제외, Nit 상한 지시를 따른다.
- 처음부터 길게 쓰지 않는다. 리뷰에서 반복해서 나오는 "이건 신경 안 써도 된다" 지적부터 "보고하지 않는다"에 옮긴다.
- 변경 기록에는 `/code-review` 가 지적을 Important, Pre-existing, Nit 으로 나눈다는 항목도 있다(2.1.328). REVIEW.md 에서 심각도 기준을 적어 두면 이 분류와 맞물린다.

## 정리

- REVIEW.md 는 **리뷰할 때만** 읽히는 팀 규칙 파일이다.
- 로컬·관리형 리뷰 모두 **PR 이 아닌 기본(base) 브랜치**의 파일을 읽는다.
- CLAUDE.md 는 작업 맥락, REVIEW.md 는 리뷰 기준으로 나눈다.

## 참고

- [Claude Code CHANGELOG](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)
- [Customize Code Review](https://code.claude.com/docs/en/code-review-customize)
- [Review locally with /code-review](https://code.claude.com/docs/en/code-review-local)
