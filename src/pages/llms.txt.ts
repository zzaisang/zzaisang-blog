import type { APIRoute } from 'astro';
import { getCollection } from 'astro:content';
import { SITE_AUTHOR, SITE_DESCRIPTION, SITE_TITLE } from '../consts';
import { CATEGORY_DESCRIPTIONS, categoryToSlug, sortCategories } from '../utils/categories';
import { sortProjects } from '../utils/projects';
import { absoluteUrl } from '../utils/seo';

// /llms.txt (https://llmstxt.org) — 생성형 검색·답변 엔진이 사이트 구조와 글 목록을 한 번에 읽도록
// 빌드 때 자동으로 만듭니다. 글이 추가되면 따로 손대지 않아도 목록에 들어갑니다.
const UNCATEGORIZED = '기타';

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

export const GET: APIRoute = async () => {
	const posts = (await getCollection('blog')).sort(
		(a, b) => b.data.pubDate.valueOf() - a.data.pubDate.valueOf(),
	);
	const projects = sortProjects(await getCollection('projects'));

	const byCategory = new Map<string, typeof posts>();
	for (const post of posts) {
		const category = post.data.category ?? UNCATEGORIZED;
		byCategory.set(category, [...(byCategory.get(category) ?? []), post]);
	}
	const categories = sortCategories([...byCategory.keys()]);

	const lines: string[] = [
		`# ${SITE_TITLE}`,
		'',
		`> ${SITE_DESCRIPTION}`,
		'',
		`${SITE_AUTHOR}의 한국어 기술 블로그입니다. 글은 실제로 겪은 문제와 해결 방법을 중심으로 쓰며, 각 글 제목 바로 아래의 요약 문단(description)이 그 글의 핵심 답입니다.`,
		`글 전체 RSS: ${absoluteUrl('/rss.xml')} · 사이트맵: ${absoluteUrl('/sitemap-index.xml')}`,
		'',
		'## 사이트',
		'',
		`- [홈](${absoluteUrl('/')}): 소개와 최근 글`,
		`- [글 전체](${absoluteUrl('/blog/')}): 최신순 전체 글 목록 (${posts.length}개)`,
		`- [카테고리](${absoluteUrl('/categories/')}): 주제별 글 목록`,
		...(projects.length ? [`- [프로젝트](${absoluteUrl('/projects/')}): 만든 것 모음`] : []),
		`- [소개](${absoluteUrl('/about/')}): 사이트 주인과 연락처`,
	];

	for (const category of categories) {
		const description = CATEGORY_DESCRIPTIONS[category];
		lines.push('', `## ${category}`, '');
		if (description) lines.push(`${description} — [카테고리 페이지](${absoluteUrl(`/categories/${categoryToSlug(category)}/`)})`, '');
		for (const post of byCategory.get(category) ?? []) {
			lines.push(`- [${oneLine(post.data.title)}](${absoluteUrl(`/blog/${post.id}/`)}): ${oneLine(post.data.description)}`);
		}
	}

	if (projects.length) {
		lines.push('', '## 프로젝트', '');
		for (const project of projects) {
			lines.push(`- [${oneLine(project.data.title)}](${absoluteUrl(`/projects/${project.id}/`)}): ${oneLine(project.data.summary)}`);
		}
	}

	return new Response(`${lines.join('\n')}\n`, {
		headers: { 'Content-Type': 'text/plain; charset=utf-8' },
	});
};
