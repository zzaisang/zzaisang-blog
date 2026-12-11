import type { APIRoute } from 'astro';
import { withBase } from '../utils/url';

// 검색·AI 답변 엔진 크롤러. 글이 생성형 검색(GEO)·답변 엔진(AEO)에 인용되도록 명시적으로 허용합니다.
// 학습용(GPTBot·ClaudeBot·Google-Extended 등)과 검색/사용자 요청용(OAI-SearchBot·Claude-SearchBot 등)을 함께 둡니다.
const AI_CRAWLERS = [
	'GPTBot',
	'OAI-SearchBot',
	'ChatGPT-User',
	'ClaudeBot',
	'Claude-SearchBot',
	'Claude-User',
	'anthropic-ai',
	'PerplexityBot',
	'Perplexity-User',
	'Google-Extended',
	'Applebot-Extended',
	'Bingbot',
	'Yeti',
];

// robots.txt — 사이트맵 위치를 포함해 자동 생성됩니다.
// 주의: 크롤러는 호스트 루트(https://<user>.github.io/robots.txt)만 읽습니다. 프로젝트 사이트에서
// 이 파일(/<repo>/robots.txt)은 참고용이며, 실제 규칙은 루트 저장소의 robots.txt 에 같은 내용을 두어야 합니다.
export const GET: APIRoute = ({ site }) => {
	const sitemapUrl = new URL(withBase('/sitemap-index.xml'), site).toString();
	const aiRules = AI_CRAWLERS.map((agent) => `User-agent: ${agent}\nAllow: /`).join('\n\n');
	const body = `User-agent: *
Allow: /

${aiRules}

Sitemap: ${sitemapUrl}
`;
	return new Response(body, {
		headers: { 'Content-Type': 'text/plain; charset=utf-8' },
	});
};
