// 빌드 설정(astro.config.mjs)에서 쓰는 글·프로젝트 날짜 인덱스.
// astro:content 는 설정 단계에서 쓸 수 없으므로 frontmatter 의 pubDate/updatedDate 를 직접 읽습니다.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---/;

function readDate(frontmatter, key) {
	const match = frontmatter.match(new RegExp(`^${key}:\\s*["']?([^"'\\r\\n]+)["']?\\s*$`, 'm'));
	if (!match) return undefined;
	const date = new Date(match[1].trim());
	return Number.isNaN(date.valueOf()) ? undefined : date;
}

/** 컬렉션 폴더의 `<slug>.md(x)` 와 `<slug>/index.md(x)` 를 읽어 slug → 마지막 수정일 Map 을 돌려줍니다. */
export function contentDates(dir) {
	const dates = new Map();
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		let file;
		let slug;
		if (statSync(full).isDirectory()) {
			file = ['index.md', 'index.mdx'].map((f) => join(full, f)).find((f) => {
				try {
					return statSync(f).isFile();
				} catch {
					return false;
				}
			});
			slug = name;
		} else if (/\.mdx?$/.test(name)) {
			file = full;
			slug = name.replace(/\.mdx?$/, '');
		}
		if (!file) continue;
		const frontmatter = readFileSync(file, 'utf8').match(FRONTMATTER)?.[1];
		if (!frontmatter) continue;
		const date = readDate(frontmatter, 'updatedDate') ?? readDate(frontmatter, 'pubDate');
		if (date) dates.set(slug.toLowerCase(), date);
	}
	return dates;
}
