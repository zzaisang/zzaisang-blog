// 본문 이미지의 alt 가 비어 있으면 "<글 제목> 그림 N" 을 채워 넣는 remark 플러그인.
// Tistory 에서 옮긴 글은 대부분 alt 가 비어 있어(![](./img-1.png)) 이미지 검색·스크린 리더가 내용을 알 수 없었습니다.
// 글 본문은 건드리지 않고 빌드 결과에만 적용되며, alt 를 직접 쓴 이미지는 그대로 둡니다.
export default function remarkImageAlt() {
	return (tree, file) => {
		const title = file.data?.astro?.frontmatter?.title;
		if (typeof title !== 'string' || !title.trim()) return;
		let index = 0;
		const walk = (node) => {
			if (node.type === 'image') {
				index += 1;
				if (!node.alt || !node.alt.trim()) node.alt = `${title.trim()} 그림 ${index}`;
			}
			if (Array.isArray(node.children)) node.children.forEach(walk);
		};
		walk(tree);
	};
}
