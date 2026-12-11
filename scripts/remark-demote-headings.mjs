// 본문에 h1(# 제목)이 있으면 모든 제목을 한 단계씩 내리는 remark 플러그인.
// 페이지 제목(h1)은 레이아웃이 이미 그리므로 본문 h1 은 h1 중복이 되어 문서 개요가 깨집니다.
// Tistory 에서 옮긴 글 다수가 # 부터 시작해 본문을 고치지 않고 빌드 때만 맞춥니다. 앵커(id)는 바뀌지 않습니다.
export default function remarkDemoteHeadings() {
	return (tree) => {
		const headings = [];
		const walk = (node) => {
			if (node.type === 'heading') headings.push(node);
			if (Array.isArray(node.children)) node.children.forEach(walk);
		};
		walk(tree);
		if (!headings.some((h) => h.depth === 1)) return;
		for (const heading of headings) heading.depth = Math.min(heading.depth + 1, 6);
	};
}
