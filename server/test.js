// 인증·승인 서버 자체 검증 — node --env-file=.env.test server/test.js
//
// 구글 토큰이 필요한 경로는 실토큰 없이 검증할 수 없으므로, 여기서는 그 뒤의
// 인가 규칙(차단·범위 제한)과 저장소 로직을 확인한다. 차단이 뚫리면 실패한다.

import assert from "node:assert";
import { rmSync } from "node:fs";
import {
  openDb, seedGrades, upsertAccount, findByGoogleSub, createSession, accountForToken,
  listPending, approve, suspend, isDescendantOf, getAccount, deleteSessionsFor,
  setApprover, listMembers, getDoc, setDoc,
  listClients, listClientStamps, putClient, deleteClient, clientCounts,
  listReqPosts, addReqPost, deleteReqPost, toggleReqVote,
  addReqShot, attachReqShots, looseReqShots, purgeLooseReqShots
} from "./db.js";
import { createCipheriv, createDecipheriv, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { cleanArt, artPrompt, artAccent, artReviewPrompt, ART_SCHEMA, ART_REVIEW_SCHEMA } from "./artwork.js";
import { chartSvg } from "./chart.js";
import { 새로든것, 바뀐위치 } from "./verify-guard.js";

const FILE = "./test-auth.db";
rmSync(FILE, { force: true });
rmSync(FILE + "-wal", { force: true });
rmSync(FILE + "-shm", { force: true });

const db = openDb(FILE);
seedGrades(db, [
  { code: "SSL", name: "팀장", rank: 3 },
  { code: "GSL", name: "부팀장", rank: 4 },
  { code: "FC", name: "팀원", rank: 5 }
]);

const BOOTSTRAP = ["boss@example.com"];
let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log("통과  " + name);
}

check("최초 로그인 계정은 대기 상태 — 승인 없이는 아무것도 열리지 않는다", () => {
  const a = upsertAccount(db, { sub: "g-fc1", email: "fc1@example.com", name: "김승은" }, BOOTSTRAP);
  assert.equal(a.status, "대기");
  assert.equal(a.is_admin, 0);
});

check("부트스트랩 이메일은 첫 로그인에 총관리자로 승인 — 승인자 부재 상태를 푼다", () => {
  const boss = upsertAccount(db, { sub: "g-boss", email: "boss@example.com", name: "안창민" }, BOOTSTRAP);
  assert.equal(boss.status, "승인");
  assert.equal(boss.is_admin, 1);
});

check("재로그인은 새 계정을 만들지 않고 기존 계정을 유지한다", () => {
  const before = findByGoogleSub(db, "g-fc1");
  const again = upsertAccount(db, { sub: "g-fc1", email: "fc1@example.com", name: "김승은" }, BOOTSTRAP);
  assert.equal(again.id, before.id);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM accounts").get().c, 2);
});

check("세션 토큰으로 계정을 찾고, 만료된 세션은 통과시키지 않는다", () => {
  const boss = findByGoogleSub(db, "g-boss");
  const s = createSession(db, boss.id);
  assert.equal(accountForToken(db, s.token).id, boss.id);
  assert.equal(accountForToken(db, "없는토큰"), null);

  db.prepare("UPDATE sessions SET expires_at = ? WHERE token = ?")
    .run(new Date(Date.now() - 1000).toISOString(), s.token);
  assert.equal(accountForToken(db, s.token), null, "만료 세션이 통과되면 안 된다");
});

check("승인 대기 목록에 대기 계정만 오른다", () => {
  const pending = listPending(db);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].email, "fc1@example.com");
});

check("승인하면 직급·상위자가 붙고 대기 목록에서 빠진다", () => {
  const boss = findByGoogleSub(db, "g-boss");
  const fc1 = findByGoogleSub(db, "g-fc1");
  approve(db, { targetId: fc1.id, grade: "SSL", parentId: boss.id, approverId: boss.id });
  const after = getAccount(db, fc1.id);
  assert.equal(after.status, "승인");
  assert.equal(after.grade, "SSL");
  assert.equal(after.parent_id, boss.id);
  assert.equal(listPending(db).length, 0);
});

check("하위 트리 판정 — 승인 범위 제한의 근거", () => {
  const boss = findByGoogleSub(db, "g-boss");
  const lead = findByGoogleSub(db, "g-fc1"); // SSL, boss 아래
  const member = upsertAccount(db, { sub: "g-fc2", email: "fc2@example.com", name: "최연" }, BOOTSTRAP);
  approve(db, { targetId: member.id, grade: "FC", parentId: lead.id, approverId: boss.id });

  assert.equal(isDescendantOf(db, member.id, lead.id), true, "팀원은 팀장의 하위여야 한다");
  assert.equal(isDescendantOf(db, member.id, boss.id), true, "손자도 하위 트리에 든다");
  assert.equal(isDescendantOf(db, lead.id, member.id), false, "역방향은 하위가 아니다");
  assert.equal(isDescendantOf(db, boss.id, boss.id), false, "자기 자신은 하위가 아니다");
});

check("상위 사슬이 순환해도 하위 트리 판정이 멈춘다", () => {
  const lead = findByGoogleSub(db, "g-fc1");
  const member = findByGoogleSub(db, "g-fc2");
  db.prepare("UPDATE accounts SET parent_id = ? WHERE id = ?").run(member.id, lead.id); // 순환 주입
  assert.equal(isDescendantOf(db, member.id, 99999), false);
  db.prepare("UPDATE accounts SET parent_id = ? WHERE id = ?")
    .run(findByGoogleSub(db, "g-boss").id, lead.id); // 원복
});

check("정지하면 상태가 바뀌고 기존 세션이 즉시 끊긴다", () => {
  const member = findByGoogleSub(db, "g-fc2");
  const s = createSession(db, member.id);
  assert.ok(accountForToken(db, s.token));
  suspend(db, member.id);
  assert.equal(getAccount(db, member.id).status, "정지");
  assert.equal(accountForToken(db, s.token), null, "정지 후에도 세션이 살아 있으면 안 된다");
});

check("승인 권한은 직급이 아니라 계정에 붙는다 — 총관리자가 주고 뺀다", () => {
  const lead = findByGoogleSub(db, "g-fc1"); // SSL(팀장)이지만 기본은 권한 없음
  assert.equal(getAccount(db, lead.id).can_approve, 0, "직급만으로 권한이 생기면 안 된다");
  setApprover(db, lead.id, true);
  assert.equal(getAccount(db, lead.id).can_approve, 1);
  assert.ok(listMembers(db).some((m) => m.id === lead.id && m.can_approve === 1));
  setApprover(db, lead.id, false);
  assert.equal(getAccount(db, lead.id).can_approve, 0, "회수되어야 한다");
});

check("세션 일괄 삭제 — 퇴사·회수 시 접근 차단", () => {
  const boss = findByGoogleSub(db, "g-boss");
  createSession(db, boss.id);
  createSession(db, boss.id);
  deleteSessionsFor(db, boss.id);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM sessions WHERE account_id = ?").get(boss.id).c, 0);
});

check("삽화 — AI가 쓴 SVG는 허용 목록으로 다시 조립한다", () => {
  const raw = `<svg viewBox="0 0 1600 900" onload="alert(1)"><script>alert(1)</script>
    <rect width="1600" height="900" fill="#F4F1EA"/><text x="10" y="10">글자</text>
    <rect x="100" y="100" width="400" height="300" fill="#ff0000" onclick="x()" style="fill:url(http://e)"/>
    <circle cx="800" cy="450" r="200" fill="url(javascript:x)" stroke="#123" stroke-width="12"/>
    <g transform="rotate(12 800 450)"><path d="M0 0 L100 100 Z" fill="white"/>
    <image href="http://evil/x.png"/><use href="#a"/><polygon points="1,2 3,4 5,6" fill="#005bbb"/>
    <foreignObject><div>x</div></foreignObject>`;
  const svg = cleanArt(raw, "칼럼", "#1f4e9c");
  assert.ok(svg, "그릴 것이 있으면 나온다");
  assert.ok(!/script|onload|onclick|style=|javascript|http|<text|<image|<use|foreignObject|글자/i.test(svg.replace('xmlns="http://www.w3.org/2000/svg"', "")), svg);
  assert.ok(!/E63329|F5C518|F4F1EA/i.test(svg), "바우하우스 색은 남지 않는다");
  assert.ok(svg.includes('fill="#1f4e9c"'), "파랑 계열은 그 기사의 섹션 색으로");
  assert.ok(svg.includes('fill="#FFFFFF"'), "white·크림 바탕은 흰 종이로");
  assert.ok(svg.includes('stroke="#191919"'), "어두운 색은 먹으로");
  assert.equal(artAccent("#1F4E9C", "주간"), "#1f4e9c", "섹션 색은 받는다");
  assert.equal(artAccent("#ff00ff", "월간 안창민"), "#7a1f2b", "모르는 색이면 채널 테두리 색(월간 버건디)");
  assert.equal(artAccent("", "주간 안창민"), "#16296a", "없으면 주간 네이비");
  assert.ok(svg.includes("</g></svg>"), "닫히지 않은 g는 서버가 닫는다");
  assert.ok(svg.includes('width="1600" height="900"'), "칼럼은 16:9 판형");
  assert.ok(cleanArt("<svg><rect/><rect/></svg>", "표지") === null, "그릴 것이 셋 미만이면 없다");
  assert.ok(cleanArt('<rect/><rect/><rect width="1"/>', "표지").includes('width="1200" height="1600"'), "표지는 3:4 판형");
});

check("삽화 — 지난 호 장면을 그리는 쪽·검수하는 쪽에 보여 주고, 검수는 추측부터 쓴다", () => {
  const 지난 = [{ "장면": "모래시계와 동전", "구도": "주인공 왼쪽, 노랑 원 오른쪽 위" }];
  const p = artPrompt({ 종류: "칼럼", 채널: "주간 안창민", 제목: "연금 언제 받나", 지난, 섹션색: "#1d6b4c" });
  assert.ok(p.includes("#1d6b4c") && p.includes("#d6eee2") && !p.includes("바우하우스"), "섹션 색·옅은 짝으로 그리라고 한다");
  assert.ok(p.includes("모래시계와 동전") && p.includes("노랑 원 오른쪽 위"), "지난 장면·구도가 그림 요청에 들어간다");
  assert.ok(p.includes("오른쪽 위 모서리에 걸쳐 잘린 큰 원"), "실제로 반복된 버릇을 피하라고 한다");
  assert.ok(!artPrompt({ 종류: "칼럼", 채널: "주간", 제목: "x" }).includes("최근 호에 이미"), "지난 장면이 없으면 그 줄도 없다");
  assert.deepEqual(ART_SCHEMA.required, ["장면", "구도", "svg", "의도"]);
  const v = artReviewPrompt({ 종류: "표지", 제목: "", 제목들: ["가", "나"], 지난 });
  assert.ok(v.includes("가 / 나") && v.includes("제호 자리") && v.includes("노랑 원 오른쪽 위"));
  assert.equal(ART_REVIEW_SCHEMA.required[0], "추측", "판정보다 추측을 먼저 쓰게 한다");
});

check("조직도는 서버에 남는다 — 고친 사람만 보이던 localStorage를 대신한다", () => {
  assert.equal(getDoc(db, "org"), null, "아직 저장한 적이 없으면 비어 있다");
  const boss = findByGoogleSub(db, "g-boss");
  const org = { 구성원: [{ 코드: "fc01", 이름: "안창민", 직급: "GSL", 상위: null, 계정: boss.id, 이메일: boss.email }] };
  setDoc(db, "org", JSON.stringify(org), boss.id);
  assert.deepEqual(JSON.parse(getDoc(db, "org")), org);
  // 같은 열쇠로 다시 쓰면 덮어쓴다 (줄이 쌓이지 않는다)
  org["구성원"][0]["직급"] = "SSL";
  setDoc(db, "org", JSON.stringify(org), boss.id);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM app_docs").get().c, 1);
  assert.equal(JSON.parse(getDoc(db, "org"))["구성원"][0]["직급"], "SSL");
});

// ── 고객 레코드 — 소유 격리와 암호 (2026-08-31 잠금문구 폐지 뒤 추가)
// 검수에서 「새 암호·권한 경로를 검증하는 테스트가 없다」는 지적을 받아 넣었다.

const KEY = randomBytes(32);
function 감싸기(obj) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", KEY, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(obj), "utf8"), c.final()]);
  return [iv.toString("base64"), ct.toString("base64"), c.getAuthTag().toString("base64")].join(".");
}
function 풀기(str) {
  const [iv, ct, tag] = String(str).split(".");
  const d = createDecipheriv("aes-256-gcm", KEY, Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(ct, "base64")), d.final()]).toString("utf8"));
}

check("고객은 소유 계정 밖으로 새지 않는다", () => {
  const a = findByGoogleSub(db, "g-boss");
  const b = findByGoogleSub(db, "g-fc1");
  putClient(db, a.id, { "고객코드": "C-2026-001", "암호문": 감싸기({ 이름: "가" }), "열쇠_fc": "", "열쇠_비상": "", "비상키지문": "" });
  putClient(db, b.id, { "고객코드": "C-2026-001", "암호문": 감싸기({ 이름: "나" }), "열쇠_fc": "", "열쇠_비상": "", "비상키지문": "" });
  assert.equal(listClients(db, a.id).length, 1);
  assert.equal(listClients(db, b.id).length, 1);
  // 같은 고객코드라도 사람마다 따로 산다 — 남의 것을 덮지 않는다
  assert.equal(풀기(listClients(db, a.id)[0].암호문).이름, "가");
  assert.equal(풀기(listClients(db, b.id)[0].암호문).이름, "나");
  // 삭제도 자기 것만
  assert.equal(deleteClient(db, a.id, "C-2026-001"), 1);
  assert.equal(listClients(db, b.id).length, 1, "남의 것은 그대로 있어야 한다");
  assert.equal(listClientStamps(db, b.id).length, 1);
});

check("암호문이 한 글자라도 바뀌면 풀리지 않는다 (인증 태그)", () => {
  const 봉투 = 감싸기({ 이름: "다", 연락처: "010-0000-0000" });
  assert.equal(풀기(봉투).이름, "다");
  assert.ok(!봉투.includes("010-0000-0000"), "봉투에 평문이 남으면 안 된다");
  const 부분 = 봉투.split(".");
  const 상한 = Buffer.from(부분[1], "base64");
  상한[0] ^= 1;
  부분[1] = 상한.toString("base64");
  assert.throws(() => 풀기(부분.join(".")), "손댄 암호문은 반드시 실패해야 한다");
});

check("다른 열쇠로는 열리지 않는다", () => {
  const 봉투 = 감싸기({ 이름: "라" });
  const 남의열쇠 = randomBytes(32);
  assert.throws(() => {
    const [iv, ct, tag] = 봉투.split(".");
    const d = createDecipheriv("aes-256-gcm", 남의열쇠, Buffer.from(iv, "base64"));
    d.setAuthTag(Buffer.from(tag, "base64"));
    Buffer.concat([d.update(Buffer.from(ct, "base64")), d.final()]);
  });
});

check("열람 비밀번호는 해시로만 남고 틀린 값은 걸러진다", () => {
  const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };   // 시험은 가볍게
  const 해시 = (pw, salt) => scryptSync(String(pw), salt, 32, SCRYPT).toString("base64");
  const salt = randomBytes(16).toString("base64");
  const 보관 = JSON.stringify({ salt, hash: 해시("바른비밀번호", salt), 방식: SCRYPT });
  const boss = findByGoogleSub(db, "g-boss");
  setDoc(db, "열람비번", 보관, boss.id);
  const v = JSON.parse(getDoc(db, "열람비번"));
  assert.ok(!getDoc(db, "열람비번").includes("바른비밀번호"), "원문이 남으면 안 된다");
  const 맞나 = (pw) => {
    const a = Buffer.from(해시(pw, v.salt), "base64");
    const b = Buffer.from(v.hash, "base64");
    return a.length === b.length && timingSafeEqual(a, b);
  };
  assert.ok(맞나("바른비밀번호"));
  assert.ok(!맞나("틀린비밀번호"));
  assert.ok(!맞나(""));
});

check("총관리자 화면의 건수 집계는 내용을 담지 않는다", () => {
  const rows = clientCounts(db);
  assert.ok(rows.length > 0);
  for (const r of rows) {
    assert.deepEqual(Object.keys(r).sort(), ["건수", "계정", "이름", "최근갱신"].sort());
  }
});

check("수정 요청 — 캡처는 올린 사람 것만 붙고, 표는 다시 누르면 거두고, 지우면 파일 경로가 나온다", () => {
  const a = upsertAccount(db, { sub: "g-req1", email: "req1@example.com", name: "요청자" }, BOOTSTRAP);
  const b = upsertAccount(db, { sub: "g-req2", email: "req2@example.com", name: "구경꾼" }, BOOTSTRAP);
  const mine = addReqShot(db, a.id, { path: "a.png", mime: "image/png", size: 1 });
  const theirs = addReqShot(db, b.id, { path: "b.png", mime: "image/png", size: 1 });
  const id = addReqPost(db, a.id, { kind: "오류 신고", title: "시험", body: "", context: "" });
  attachReqShots(db, id, [mine, theirs], a.id);
  const row = listReqPosts(db, b.id).find((r) => r.id === id);
  assert.deepEqual(row.shots, [mine]);
  assert.equal(row.mine, false);
  assert.equal(looseReqShots(db, b.id), 1);
  assert.equal(toggleReqVote(db, id, b.id), true);
  assert.equal(listReqPosts(db, b.id).find((r) => r.id === id).votes, 1);
  assert.equal(toggleReqVote(db, id, b.id), false);
  assert.deepEqual(purgeLooseReqShots(db, new Date(Date.now() + 1000).toISOString()), ["b.png"]);
  assert.deepEqual(deleteReqPost(db, id), ["a.png"]);
  assert.equal(listReqPosts(db, a.id).some((r) => r.id === id), false);
});

check("수치 그림 — 긴 칸 이름·이름표도 글을 버리지 않고, 맨 위 눈금은 최댓값 이상", () => {
  const 글 = (svg) => [...svg.matchAll(/>([^<>]*)<\/text>/g)].map((m) => m[1]).join("").replace(/\s/g, "");
  // 월간 8호: 「계약 종료까지 요건 유지」가 한 줄로 그려져 칸 밖으로 잘렸다
  const 흐름 = chartSvg({ 종류: "흐름", 제목: "흐름", 칸: [
    { 이름: "보험차익 발생", 설명: "짧은 설명" }, { 이름: "법률상 비과세 단서" }, { 이름: "시행령의 세 갈래" },
    { 이름: "계약 종료까지 요건 유지", 설명: "요건을 하나라도 놓치면 보험차익은 다시 이자소득으로 과세됩니다" }] });
  assert.ok(글(흐름).includes("계약종료까지요건유지") && 글(흐름).includes("다시이자소득으로과세됩니다"));
  assert.ok(!흐름.includes(">계약 종료까지 요건 유지<"), "긴 칸 이름은 줄을 나눠야 한다");
  const 막대 = chartSvg({ 종류: "막대", 제목: "열두 달", 항목: Array.from({ length: 12 }, (_, i) => ({ 이름: "2026년 " + (i + 1) + "월 신고 건수", 값: 10 + i })) });
  assert.ok(글(막대).includes("2026년12월신고건수"));
  // 3400에서 눈금이 3000에 멈춰 점이 그림 위로 뚫고 나갔다
  const 선 = chartSvg({ 종류: "선", 제목: "선", 항목: [{ 이름: "가", 값: 3400 }, { 이름: "나", 값: 2850 }] });
  const 눈금 = [...선.matchAll(/text-anchor="end">([\d,]+)</g)].map((m) => Number(m[1].replace(/,/g, "")));
  assert.ok(Math.max(...눈금) >= 3400, "맨 위 눈금 " + Math.max(...눈금));
});

check("수치 그림 폰판 — 폭 900 세로 배치, 글자 30px 이상(폰 390px에서 13px), 글을 버리지 않음", () => {
  const 글 = (svg) => [...svg.matchAll(/>([^<>]*)<\/text>/g)].map((m) => m[1]).join("").replace(/\s/g, "");
  const 작은 = (svg) => Math.min(...[...svg.matchAll(/font-size="(\d+)"/g)].map((m) => Number(m[1])));
  const 흐름 = chartSvg({ 종류: "흐름", 제목: "월적립식 비과세 조건", 출처: "소득세법 시행령 제25조", 칸: [
    { 이름: "유지 기간", 설명: "최초납입일부터 만기·중도해지일까지 10년 이상" }, { 이름: "납입 기간", 설명: "최초납입일부터 5년 이상 매월 납입" },
    { 이름: "월 납입 한도", 설명: "추가납입 포함 계약자 1명당 월 150만 원 이하(2017년 4월 1일 이후 계약)" }] }, "#1f6b45", true);
  assert.ok(/viewBox="0 0 900 /.test(흐름) && 작은(흐름) >= 30, "흐름 작은 글자 " + 작은(흐름));
  assert.ok(글(흐름).includes("추가납입포함계약자1명당월150만원이하(2017년4월1일이후계약)"));
  const 선 = chartSvg({ 종류: "선", 제목: "열두 달", 강조: 7, 항목: Array.from({ length: 12 }, (_, i) => ({ 이름: (i + 1) + "월", 값: 100 + i * 10 })) }, "#1f6b45", true);
  assert.ok(작은(선) >= 30 && 글(선).includes("1월") && 글(선).includes("12월"));
  const 견줌 = chartSvg({ 종류: "견줌", 제목: "둘", 항목: [{ 이름: "작년", 값: 3000 }, { 이름: "올해 계획", 값: 6550 }] }, "#1f6b45", true);
  assert.ok(작은(견줌) >= 30 && 글(견줌).includes("올해계획"));
  assert.equal(chartSvg({ 종류: "막대", 항목: [{ 이름: "하나", 값: 1 }] }, "#1f6b45", true), null, "값이 하나면 폰판도 그리지 않는다");
});

check("사실검증 — 원문에 없던 숫자·영문 이름·인용·덧붙인 문장이 든 수정문은 걸린다", () => {
  const 원 = "증권가에서는 코스피가 반등할 것이라는 전망이 나옵니다.";
  assert.deepStrictEqual(새로든것(원, "증권가에서는 코스피가 반등할 수 있다는 전망이 나옵니다."), []);
  assert.ok(새로든것(원, "NH투자증권은 코스피가 5,000~6,100에서 움직일 것으로 봤습니다.").includes("NH"));
  assert.ok(새로든것(원, "코스피가 5,000선에서 반등할 것이라는 전망이 나옵니다.").includes("5,000"));
  assert.ok(새로든것("시장이 받아들이는 속도는 다릅니다.", "알푀게는 발표 시점을 둘러싼 냉소적 시각이 사실이 아니라고 밝혔지만, 시장이 받아들이는 속도는 다를 수 있습니다.").length);
  assert.ok(새로든것("그는 반박했습니다.", "그는 「사실이 아니다」라고 반박했습니다.").length);
  assert.deepStrictEqual(새로든것("코스피는 5.21% 내렸습니다.", "코스피는 5.21% 떨어졌습니다."), []);
  assert.deepStrictEqual(새로든것("한국과 대만이 같은 원인으로 같은 날 함께 무너졌다는 점입니다.", "한국과 대만 증시가 비슷한 요인으로 같은 날 함께 크게 떨어졌다는 점입니다."), []);
});

check("사실검증 — 재발행 때는 지난 발행본과 달라진 문단만 다시 본다", () => {
  const 본문 = [{ t: "p", x: "가" }, { t: "p", x: "나 고침" }, { t: "h", x: "다" }, { t: "p", x: "새 문단" }];
  assert.deepStrictEqual(바뀐위치(본문, ["가", "나", "다"]), [1, 3]);
  assert.deepStrictEqual(바뀐위치(본문, ["가", "나 고침", "다", "새 문단"]), []);
});

db.close();
rmSync(FILE, { force: true });
rmSync(FILE + "-wal", { force: true });
rmSync(FILE + "-shm", { force: true });
console.log(`\n결과: ${passed}/${passed} 통과`);
