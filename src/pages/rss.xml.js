import { getCollection } from 'astro:content';
import rss from '@astrojs/rss';
import { SITE_DESCRIPTION, SITE_TITLE } from '../consts';
import { absoluteUrl } from '../utils/seo';

export async function GET() {
	const posts = (await getCollection('blog')).sort(
		(a, b) => b.data.pubDate.valueOf() - a.data.pubDate.valueOf(),
	);
	return rss({
		title: SITE_TITLE,
		description: SITE_DESCRIPTION,
		// 채널 링크는 호스트 루트가 아니라 블로그 홈(base 포함)을 가리켜야 합니다.
		site: absoluteUrl('/'),
		customData: '<language>ko-KR</language>',
		items: posts.map((post) => ({
			title: post.data.title,
			description: post.data.description,
			pubDate: post.data.pubDate,
			link: absoluteUrl(`/blog/${post.id}/`),
			...(post.data.category ? { categories: [post.data.category, ...(post.data.tags ?? [])] } : {}),
		})),
	});
}
