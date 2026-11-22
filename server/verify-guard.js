// 발행 전 사실검증(/ai/verify)이 돌려준 수정문을 자동으로 본문에 넣어도 되는지 거른다.
// 검증 AI가 "고친다"며 원문에 없던 숫자·이름·인용·문장을 덧붙인 일이 여러 번 있었다(26호).
// 그런 수정은 자동 적용하지 않고 "확인만 필요"로 돌린다.

const 숫자 = /\d+(?:[.,]\d+)*/g;
const 영문 = /[A-Za-z][A-Za-z0-9&.\-]*/g;
const 인용 = /[「『"“'‘]([^」』"”'’]{2,})[」』"”'’]/g;

// 수정문에 있고 원문에 없는 숫자·영문 이름·인용구를 돌려준다. 길이가 크게 늘면 그것도 알린다.
// shortcut: 한글 고유명사(라비 바킬 같은 음역 이름)는 따로 못 잡고 길이 늘어남으로만 잡는다 — 다시 새면 형태소 분석으로.
export function 새로든것(원문, 수정문) {
  const 원 = String(원문 || "");
  const 수 = String(수정문 || "");
  const 원숫자 = new Set((원.match(숫자) || []).map((n) => n.replace(/,/g, "")));
  const 원소문자 = 원.toLowerCase();
  const 새것 = [];
  (수.match(숫자) || []).forEach((n) => {
    if (!원숫자.has(n.replace(/,/g, ""))) 새것.push(n);
  });
  (수.match(영문) || []).forEach((w) => {
    if (원소문자.indexOf(w.toLowerCase()) < 0) 새것.push(w);
  });
  for (const m of 수.matchAll(인용)) {
    if (원.indexOf(m[1]) < 0) 새것.push(m[0]);
  }
  // 고친 문장이 원문보다 30% 넘게(짧은 문장은 10자 여유) 길면 새 내용을 덧붙인 것으로 본다
  if (수.length > 원.length * 1.3 + 10) 새것.push(`${수.length - 원.length}자 늘어남`);
  return [...new Set(새것)];
}

// 재발행 때 바뀐 문단만 검증한다 — 지난 발행본에 글자 그대로 있던 문단은 이미 검증을 거쳤다.
// 돌려주는 값은 다시 검증할 블록 위치들이다.
export function 바뀐위치(본문, 지난문단) {
  const 지난 = new Set((지난문단 || []).map((x) => String(x)));
  return (본문 || []).map((b, i) => (지난.has(String((b && b.x) || "")) ? -1 : i)).filter((i) => i >= 0);
}
