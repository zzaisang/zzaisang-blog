// 검색엔진·답변 엔진용 공통 값(절대 URL·JSON-LD 조각)을 한 곳에서 만듭니다.
import { SITE_AUTHOR, SITE_DESCRIPTION, SITE_TITLE, SOCIAL_LINKS } from '../consts';
import { withBase } from './url';

/** 기본 OG 이미지(public/og-default.png, 1200x630). 글에 heroImage 가 없을 때 씁니다. */
export const DEFAULT_OG_IMAGE = { path: '/og-default.png', width: 1200, height: 630 };

/** 사이트 내부 경로(base 미포함)를 배포 도메인 기준 절대 URL 로 바꿉니다. */
export function absoluteUrl(path = '/'): string {
	return new URL(withBase(path), import.meta.env.SITE).toString();
}

/** 이미 base 가 붙은 경로(예: Astro 이미지 src, Astro.url.pathname)를 절대 URL 로 바꿉니다. */
export function absoluteFromPathname(pathname: string): string {
	return new URL(pathname, import.meta.env.SITE).toString();
}

export const SITE_URL = absoluteUrl('/');
export const WEBSITE_ID = `${SITE_URL}#website`;
export const PERSON_ID = `${SITE_URL}#person`;

const sameAs = SOCIAL_LINKS.filter((l) => l.href && !l.href.startsWith('mailto:')).map((l) => l.href);

/** 사이트 주인. 다른 JSON-LD 는 @id 로 이 엔티티를 가리킵니다. */
export const personJsonLd = {
	'@type': 'Person',
	'@id': PERSON_ID,
	name: SITE_AUTHOR,
	url: SITE_URL,
	description: '백엔드를 주로 하는 풀스택 엔지니어',
	...(sameAs.length ? { sameAs } : {}),
};

/** 다른 페이지의 JSON-LD 에서 저자·게시자로 넣는 참조. 검증기가 페이지 단독으로 읽어도 이름이 보이도록 name·url 을 함께 둡니다. */
export const personRef = { '@type': 'Person', '@id': PERSON_ID, name: SITE_AUTHOR, url: SITE_URL };
export const websiteRef = { '@type': 'WebSite', '@id': WEBSITE_ID, name: SITE_TITLE, url: SITE_URL };

export const websiteJsonLd = {
	'@type': 'WebSite',
	'@id': WEBSITE_ID,
	name: SITE_TITLE,
	url: SITE_URL,
	description: SITE_DESCRIPTION,
	inLanguage: 'ko-KR',
	author: { '@id': PERSON_ID },
	publisher: { '@id': PERSON_ID },
};

/** 홈 → … → 현재 페이지 경로. name/path 는 화면의 메뉴 이름과 base 미포함 경로입니다. */
export function breadcrumbJsonLd(items: { name: string; path: string }[]) {
	const trail = [{ name: SITE_TITLE, path: '/' }, ...items];
	return {
		'@type': 'BreadcrumbList',
		itemListElement: trail.map((item, i) => ({
			'@type': 'ListItem',
			position: i + 1,
			name: item.name,
			item: absoluteUrl(item.path),
		})),
	};
}

/** 여러 엔티티를 하나의 <script type="application/ld+json"> 로 묶습니다. '<' 는 이스케이프해 script 가 끊기지 않게 합니다. */
export function jsonLdGraph(...nodes: object[]) {
	return JSON.stringify({ '@context': 'https://schema.org', '@graph': nodes }).replace(/</g, '\\u003c');
}
