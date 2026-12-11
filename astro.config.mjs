// @ts-check

import mdx from '@astrojs/mdx';
import sitemap from '@astrojs/sitemap';
import { defineConfig } from 'astro/config';
import { loadEnv } from 'vite';
import { contentDates } from './scripts/content-dates.mjs';
import remarkDemoteHeadings from './scripts/remark-demote-headings.mjs';
import remarkImageAlt from './scripts/remark-image-alt.mjs';

const { PUBLIC_SITE_URL, PUBLIC_BASE_PATH } = loadEnv(
	process.env.NODE_ENV ?? 'production',
	process.cwd(),
	'PUBLIC_',
);

// sitemap <lastmod>: 글·프로젝트 상세는 updatedDate(없으면 pubDate), 목록·홈 등은 가장 최근 글 날짜.
const postDates = contentDates('./src/content/blog');
const projectDates = contentDates('./src/content/projects');
const latestDate = new Date(
	Math.max(...[...postDates.values(), ...projectDates.values()].map((d) => d.valueOf()), 0),
);

/** @param {import('@astrojs/sitemap').SitemapItem} item */
function withLastmod(item) {
	const path = new URL(item.url).pathname;
	const detail = path.match(/\/(blog|projects)\/([^/]+)\/$/);
	const dates = detail?.[1] === 'blog' ? postDates : projectDates;
	const date = (detail && dates.get(decodeURIComponent(detail[2]).toLowerCase())) || latestDate;
	return { ...item, lastmod: date.toISOString() };
}

// https://astro.build/config
export default defineConfig({
	site: PUBLIC_SITE_URL || 'https://example.com',
	base: PUBLIC_BASE_PATH || '/',
	integrations: [mdx(), sitemap({ serialize: withLastmod })],
	// 코드블록 듀얼 테마 — 라이트는 github-light, 다크는 기존 github-dark.
	// 다크 전환은 global.css 의 prefers-color-scheme 규칙이 --shiki-dark 변수로 처리합니다.
	markdown: {
		remarkPlugins: [remarkDemoteHeadings, remarkImageAlt],
		shikiConfig: {
			themes: { light: 'github-light', dark: 'github-dark' },
		},
	},
});
