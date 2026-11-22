// 마이가디언 인증·승인 서버 (2차 공사 STEP 1)
//
// 원칙: 차단은 서버가 한다. 승인되지 않은 계정에는 데이터를 주지 않는다.
// 브라우저가 "로그인했다"고 주장하는 값은 신뢰하지 않는다 — 구글이 발급한 토큰을
// 구글에게 다시 물어 검증한 뒤에만 세션을 만든다.
//
// 외부 패키지를 쓰지 않는다 (Node 22+ 내장 http·sqlite·crypto·fetch).
// 서버에서 npm install 할 일이 없어 배포가 단순하다.

import { createServer } from "node:http";
import { mkdirSync, writeFileSync, readFileSync, renameSync, existsSync, unlinkSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, createCipheriv, createDecipheriv, scryptSync, timingSafeEqual } from "node:crypto";
import {
  openDb, seedGrades, upsertAccount, createSession, accountForToken, deleteSession,
  listGrades, listPending, listMembers, getAccount, approve, suspend, resume, setAdmin,
  setApprover, isDescendantOf, setDisplayName, getDoc, setDoc,
  listClients, listClientStamps, putClient, deleteClient, clientCounts,
  listReqPosts, getReqPost, addReqPost, editReqPost, answerReqPost, deleteReqPost, toggleReqVote,
  addReqShot, getReqShot, looseReqShots, attachReqShots, purgeLooseReqShots
} from "./db.js";
import { cleanArt, artPrompt, artAccent, ART_SCHEMA, svgToPng, artReviewPrompt, ART_REVIEW_SCHEMA } from "./artwork.js";
import { chartSvg } from "./chart.js";
import { 번호가리기 } from "./mask.js";
import { 안전받기, 대표그림, 공용사진, 금지된곳, 그림인가 } from "./photo.js";
import { 새로든것, 바뀐위치 } from "./verify-guard.js";
import vm from "node:vm";

const PORT = Number(process.env.PORT || 8787);
const DB_FILE = process.env.DB_FILE || "./myguardian.db";
const CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const ORIGINS = (process.env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
const BOOTSTRAP = (process.env.BOOTSTRAP_ADMINS || "").split(",")
  .map((s) => s.trim().toLowerCase()).filter(Boolean);
// 기사 제목 다듬기 중계 — API 키는 서버에만 두고 브라우저에 노출하지 않는다.
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY || "";
// 2026-09-26 Opus 5.5 로 교체. 생물 분야 분류기가 새로 붙어 거절되면 fallbacks 가 대체 모델로 다시 돌린다
const TITLE_MODEL = process.env.TITLE_MODEL || "claude-opus-5-5";
// AI 입력 「묻기」의 근거 — 화면 「?」 도움말 글(web/assets/guides.js) 한 곳. 도움말을 고치면 답도 따라 바뀐다(파일 시각이 바뀌면 다시 읽는다).
const 도움말파일 = new URL("../web/assets/guides.js", import.meta.url);
const 화면이름 = { home: "홈", customers: "고객관리", claims: "청구·지급", cases: "사례·판례", learn: "학습", brief: "브리핑",
  desk: "발행 데스크", shelf: "케어센터 서재", requests: "수정 요청", admin: "관리(팀원 초대·조직)", install: "앱 설치" };
let 도움말기억 = { 시각: 0, 글: "" };
function 도움말글() {
  try {
    const 시각 = statSync(도움말파일).mtimeMs;
    if (시각 !== 도움말기억.시각) {
      const 창 = {};
      vm.runInNewContext(readFileSync(도움말파일, "utf8"), { window: 창 });
      const 벗기기 = (h) => String(h || "").replace(/<li>/g, "- ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      const 글 = Object.entries(창.MG_GUIDE.screens).map(([키, 항목]) => "[" + (화면이름[키] || 키) + " · " + 키 + "]\n"
        + 항목.map((x) => "· " + x.t + (x.sub ? "(" + x.sub + ")" : "") + ": " + 벗기기(x.body)).join("\n")).join("\n\n");
      도움말기억 = { 시각, 글 };
    }
  } catch (e) { console.error("도움말 읽기 실패:", e.message); }
  return 도움말기억.글;
}
const 코칭횟수 = new Map();     // 보이스코칭 하루 횟수(계정|날짜) — 대화 한 마디가 한 번이라 AI 입력과 따로 센다
const 목소리횟수 = new Map();   // 네이버 목소리 하루 횟수(계정|날짜) — 요금이 글자 수로 나가므로 따로 막는다
// 네이버 CLOVA Voice Premium(2026-10-29 발표자: 진짜 사람 같은 목소리) — 키가 있으면 켜지고 없으면 화면이 브라우저 목소리를 쓴다
const TTS_ID = process.env.NCP_TTS_ID || "";
const TTS_SECRET = process.env.NCP_TTS_SECRET || "";
const AI입력횟수 = new Map();   // AI 입력 하루 횟수(계정|날짜) — 메모리, 서버를 다시 켜면 비워진다

const MEDIA_DIR = process.env.MEDIA_DIR || "./media";
const MEDIA_BASE = process.env.MEDIA_BASE || "";  // 예: https://api.insurguard.life/media

// 케어센터 발행물 저장소 — 발행 버튼이 올린 호를 여기 둔다.
// 정적 저장소(data/care)는 그대로 두고, 서버 발행분만 이 디렉토리에 쌓인다.
// 서재·지면은 서버 목록을 우선 읽고 정적 목록과 병합한다.
const CARE_DIR = process.env.CARE_DIR || "./care";
const CARE_ISSUES_DIR = join(CARE_DIR, "issues");
const CARE_LIST = join(CARE_DIR, "issues.json");
// 네이버 뉴스 검색 (NAVER API HUB). 앤트로픽 웹 검색은 색인이 늦어 당일 한국 기사를
// 못 물어온다 — 오늘 나온 기사로 칼럼을 쓰려면 이쪽이 필요하다(2026-08-23).
// 고객 레코드 보관 열쇠 (2026-08-31 — 잠금문구 폐지). 서버가 감싸고 푼다.
// 이 열쇠는 .env에만 있다 — DB 파일·백업·디스크 이미지가 통째로 새도 그것만으로는 안 읽힌다.
// 서버를 장악한 사람은 읽을 수 있다. 그 대가는 docs/decisions.md에 적어 두었다.
const DATA_KEY = (() => {
  const hex = process.env.MG_DATA_KEY || "";
  return /^[0-9a-fA-F]{64}$/.test(hex) ? Buffer.from(hex, "hex") : null;
})();

// 레코드 하나를 감싼다 — iv.암호문.태그 (모두 base64)
function 레코드감싸기(obj) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", DATA_KEY, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(obj), "utf8"), c.final()]);
  return [iv.toString("base64"), ct.toString("base64"), c.getAuthTag().toString("base64")].join(".");
}

function 레코드풀기(str) {
  const [iv, ct, tag] = String(str).split(".");
  if (!iv || !ct || !tag) throw new Error("레코드 형식 오류");
  const d = createDecipheriv("aes-256-gcm", DATA_KEY, Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(ct, "base64")), d.final()]).toString("utf8"));
}

// 총관리자 열람 비밀번호 — 남의 고객을 볼 때만 묻는다. 원문은 저장하지 않는다.
// OWASP 권고선(N=2^17). Node 기본 N=2^14보다 8배 무겁다. 메모리 상한을 함께 올려야 돈다.
const SCRYPT = { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
function 비번해시(pw, salt, opt) {
  const o = opt || SCRYPT;
  return scryptSync(String(pw), salt, 32, o).toString("base64");
}

// 열람 비밀번호 틀린 횟수 (계정별). 서버가 사는 동안만 기억한다.
const 열람실패 = new Map();

const NAVER_ID = process.env.NAVER_CLIENT_ID || "";
const NAVER_SECRET = process.env.NAVER_CLIENT_SECRET || "";

// 독자가 지면을 읽는 곳. 호별 표지 페이지(/r/<id>)가 여기로 넘긴다.
const SITE = (process.env.SITE_BASE || "https://app.insurguard.life").replace(/\/$/, "");

// ---------- 하랑지점(ourbranch) 가입 ----------
// 계정은 하나(마이가디언 구글 로그인)지만 팀·직급 명단은 하랑지점이 갖는다. 여기서 승인하면
// 그쪽 명단에도 넣는다. 조직도를 이름으로 미리 적어 둔 자리(@미등록.local)가 있으면 그 자리를
// 이어받아 팀·직급·도입자를 물려받는다 — 어느 자리인지는 승인자가 화면에서 고른다(자리).
// 안 고르면(undefined) 그 이름의 자리가 하나뿐일 때만 잇고, 아니면 상위자의 팀에 새로 넣는다.
// 자리가 ""이면 잇지 않고 새로 넣는다. 하랑지점 쪽 권한 검사(팀·직급)는 그 서버가 한다.
const BRANCH_API = (process.env.BRANCH_API || "https://api.insurguard.life/branch").replace(/\/$/, "");
const ROLE_OF_GRADE = { BM: "지점장", ESL: "부지점장", SSL: "팀장", GSL: "부팀장", FC: "팀원" };
async function 하랑지점가입(auth, target, grade, parent, 자리) {
  if (!auth || !target) return;
  const call = async (path, body) => {
    const r = await fetch(BRANCH_API + path, {
      method: body ? "POST" : "GET",
      headers: { Authorization: auth, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(path + " " + r.status + " " + (j.error || ""));
    return j;
  };
  const 소문자 = (v) => String(v || "").toLowerCase();
  const 붙여 = (v) => String(v || "").replace(/ /g, "");
  const email = 소문자(target.email);
  const name = String(target.display_name || target.name || "").trim();
  const members = ((await call("/bootstrap")).members || []).filter((m) => m.active !== 0);
  if (members.some((m) => 소문자(m.email) === email)) return;              // 이미 명단에 있다
  const seats = members.filter((m) => String(m.email).includes("@미등록.local"));
  let seat = null;
  if (자리) seat = seats.find((m) => 소문자(m.email) === 소문자(자리)) || null;
  else if (자리 === undefined) {
    const same = seats.filter((m) => 붙여(m.name) === 붙여(name));
    if (same.length === 1) seat = same[0];
  }
  if (seat) {
    await call("/admin/members/link", { seatEmail: seat.email, accountEmail: email });
    console.log(`하랑지점 자리 이어받음: ${name} ← ${seat.name} (${seat.role})`);
    return;
  }
  const pm = parent ? members.find((m) => 소문자(m.email) === 소문자(parent.email)) : null;
  const body = { email, name, role: ROLE_OF_GRADE[grade] || "팀원", teamId: pm ? pm.team_id : null };
  if (pm) body.recruiterEmail = pm.email;
  await call("/admin/members", body);
  console.log(`하랑지점 가입: ${name} (${body.role}${pm ? ", 도입자 " + pm.name : ""})`);
}

// 지면 사진 업로드 — 받아들일 형식과 크기. 확장자는 서버가 정한다(파일명을 믿지 않는다).
const IMAGE_TYPES = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif"
};
const MAX_IMAGE = 12 * 1024 * 1024;

// 사진 찾기 후보(2026-11-01) — 받을 주소는 브라우저에 맡기지 않고 서버가 토큰으로 쥔다(아무 주소나 받아 오는 창구가 되지 않게). 메모리, 한 시간
const 사진후보 = new Map();
const 사진찾기횟수 = new Map();   // 계정|날짜 — 소재 가르기에 웹 검색이 붙어 따로 센다
const PHOTO_LOG = () => join(CARE_DIR, "photo-sources.json");
const PHOTO_SCHEMA = {
  type: "object",
  properties: {
    소재: { type: "string", enum: ["제품", "현장", "개념"] },
    이유: { type: "string" },
    제작사: { type: "string" },
    공식페이지: { type: "array", items: { type: "string" } },
    검색어: { type: "array", items: { type: "string" } },
    인물이름: { type: "string" },
    인물검색어: { type: "array", items: { type: "string" } }
  },
  required: ["소재", "이유", "제작사", "공식페이지", "검색어", "인물이름", "인물검색어"],
  additionalProperties: false
};

// 강의 자료 라이브러리 — 팀이 함께 쓰는 발표 자료 목차(2026-08-05).
// 파일은 웹서버가 서빙하지 않는 전용 폴더에 둔다(2026-08-11 교정). 종전에는 사진과 같은
// /media/에 두어 주소만 알면 인증 없이 받아 갈 수 있었다 — 파일명 난수는 접근 권한이 아니다.
// 고객 개인정보가 담기는 상담 자료는 여기 올리지 않는다(화면이 강의 모드에서만 탑재를 연다).
const BRIEF_DIR = process.env.BRIEF_DIR || "./brief";
const BRIEF_LIST = join(BRIEF_DIR, "library.json");
const BRIEF_FILES = join(BRIEF_DIR, "files");
// 수정 요청의 화면 캡처 — 웹서버가 서빙하지 않는 폴더. 로그인한 계정만 경로로 받아 간다.
const REQ_DIR = process.env.REQ_DIR || join(BRIEF_DIR, "..", "request-shots");
const BRIEF_TYPES = {
  "text/html": ".html",
  "application/pdf": ".pdf",
  "application/json": ".json",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif"
};
const MAX_BRIEF = 100 * 1024 * 1024;
// 총량·인당 상한 — 파일당 제한만 두면 반복 업로드로 디스크를 소진할 수 있다
const MAX_BRIEF_TOTAL = 4 * 1024 * 1024 * 1024;
const MAX_BRIEF_PER_ACCOUNT = 800 * 1024 * 1024;

// 형식별 시그니처 — 올린 쪽이 말하는 Content-Type만 믿지 않는다.
// 임의 바이트를 PDF·PNG로 위장해 두면 나중에 그 형식으로 다루는 코드가 오작동한다.
function 형식일치(ext, b) {
  if (!b.length) return false;
  if (ext === ".pdf") return b.slice(0, 5).toString("latin1") === "%PDF-";
  if (ext === ".png") return b.slice(0, 8).toString("hex") === "89504e470d0a1a0a";
  if (ext === ".jpg") return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (ext === ".gif") return b.slice(0, 6).toString("latin1").startsWith("GIF8");
  if (ext === ".webp") return b.slice(0, 4).toString("latin1") === "RIFF"
    && b.slice(8, 12).toString("latin1") === "WEBP";
  if (ext === ".json") {
    try { JSON.parse(b.toString("utf8")); return true; } catch (e) { return false; }
  }
  return true;  // html은 시그니처가 없다 — 대신 브라우저가 격리해서 연다
}

// 목록이 깨졌는데 빈 목록으로 여기면 다음 탑재가 기존 목차를 통째로 덮는다.
// 아직 안 만들어진 것과 깨진 것을 구분한다 — 깨졌으면 막는 쪽으로 실패한다.
function readBriefLibrary() {
  if (!existsSync(BRIEF_LIST)) return [];
  const list = JSON.parse(readFileSync(BRIEF_LIST, "utf8"));
  if (!Array.isArray(list)) throw new Error("강의 자료 목록이 손상됐습니다.");
  return list;
}

// 자료 파일 저장 — 파일명은 서버가 만든다(올린 이름을 믿지 않는다)
function saveBriefFile(bytes, ext, email) {
  const name = new Date().toISOString().slice(0, 10).replace(/-/g, "")
    + "-" + randomBytes(6).toString("hex") + ext;
  writeFileSync(join(BRIEF_FILES, name), bytes);
  const owners = readOwners();
  owners[name] = email;
  writeOwners(owners);
  return { 파일명: name, 주소: "/brief/file/" + name, 크기: bytes.length };
}

// 목록에 실을 주소는 이 서버가 내준 것만 받는다.
// 접두사만 보면 /brief/file/%2e%2e/... 같은 것이 통과하므로 파일명 형식까지 확인한다.
const BRIEF_NAME = /^\d{8}-[0-9a-f]{12}\.[a-z]{3,4}$/;
function briefFileName(url) {
  const s = String(url || "");
  const at = s.lastIndexOf("/brief/file/");
  if (at < 0) return "";
  const name = s.slice(at + "/brief/file/".length);
  return BRIEF_NAME.test(name) ? name : "";
}

// 파일 장부 — 어떤 파일을 누가 올렸는지 적어 둔다.
// 목록(library.json)만 보고 판단하면 목록에 오르지 않은 파일이 셈에서 빠지고,
// 남의 파일 주소를 자기 항목에 적어 넣어 남의 파일을 지우는 것도 막을 수 없다.
const BRIEF_OWNERS = join(BRIEF_DIR, "files.json");

// 장부를 못 읽으면 빈 장부로 여기지 않는다. 빈 장부로 여기면 모든 파일이 주인 미상이 되어
// 아무나 지울 수 있고 계정별 용량도 0이 된다 — 막는 쪽으로 실패해야 한다.
function readOwners() {
  if (!existsSync(BRIEF_OWNERS)) return {};       // 아직 한 번도 안 만들어졌다
  const m = JSON.parse(readFileSync(BRIEF_OWNERS, "utf8"));  // 깨졌으면 여기서 던진다
  if (!m || typeof m !== "object" || Array.isArray(m)) throw new Error("파일 장부가 손상됐습니다.");
  return m;
}

function writeOwners(m) {
  atomicWrite(BRIEF_OWNERS, JSON.stringify(m, null, 1));
}

// 쌓인 용량 — 실제 디스크를 센다. 클라이언트가 보낸 크기나 목록 등재 여부를 믿지 않는다.
function briefUsage(email) {
  const owners = readOwners();
  let 전체 = 0, 내것 = 0;
  let names = [];
  try { names = readdirSync(BRIEF_FILES); } catch (e) { return { 전체: 0, 내것: 0 }; }
  for (const name of names) {
    let size = 0;
    try { size = statSync(join(BRIEF_FILES, name)).size; } catch (e) { continue; }
    전체 += size;
    if (email && owners[name] === email) 내것 += size;
  }
  return { 전체, 내것 };
}

// 파일 하나를 지운다. 올린 본인이거나 승인 권한자만 지울 수 있다 —
// 남의 파일 주소를 자기 항목에 적어 넣고 그 항목을 지우는 수법을 막는다.
function 파일지우기(name, db, me) {
  const owners = readOwners();
  const 주인 = owners[name];
  // 주인을 모르는 파일도 아무나 지우게 두지 않는다 — 승인 권한자만 정리할 수 있다
  if (주인 !== me.email && !canApprove(db, me)) return false;
  try {
    unlinkSync(join(BRIEF_FILES, name));
  } catch (e) {
    // 파일이 이미 없으면 장부만 정리하면 되지만, 권한·디스크 오류면 파일이 남는다.
    // 그 경우 장부를 지우면 주인 없는 파일이 되므로 장부를 그대로 둔다.
    if (e && e.code !== "ENOENT") return false;
  }
  delete owners[name];
  writeOwners(owners);
  return true;
}

// 항목에 딸린 파일 이름들 — 지울 대상을 고를 때 쓴다
function 딸린파일(item) {
  const out = [];
  const 주소 = [];
  if (item && Array.isArray(item["쪽주소"])) 주소.push(...item["쪽주소"]);
  for (const k of ["슬라이드주소", "스크립트주소"]) if (item && item[k]) 주소.push(item[k]);
  for (const v of 주소) {
    const name = briefFileName(v);
    if (name && out.indexOf(name) < 0) out.push(name);
  }
  return out;
}

// 다른 항목이 아직 쓰고 있는 파일인가 — 쓰고 있으면 지우지 않는다
function 딴데서쓰나(name, list, 제외id) {
  return list.some((x) => x && String(x.id) !== 제외id && 딸린파일(x).indexOf(name) >= 0);
}

// 자료를 고치거나 지울 수 있는 사람 — 올린 본인, 또는 승인 권한을 가진 관리자
function canEditBrief(db, me, item) {
  if (!item) return true;
  if (item["올린이메일"] && item["올린이메일"] === me.email) return true;
  return canApprove(db, me);
}

// 미디어 파일 저장 — 파일명은 서버가 만든다(올린 이름을 믿지 않는다)
// 최근에 그린 삽화의 장면·구도 — 같은 사물·같은 배치를 되풀이하지 않게 다음 그림에 보여 준다(2026-10-19)
const ART_SCENES = join(CARE_DIR, "art-scenes.json");
function 지난장면(채널) {
  try { return JSON.parse(readFileSync(ART_SCENES, "utf8")).filter((x) => x["채널"] === 채널).slice(-8); }
  catch { return []; }
}
function 장면남기기(기록) {
  let 전부 = [];
  try { 전부 = JSON.parse(readFileSync(ART_SCENES, "utf8")); } catch { /* 처음 */ }
  전부.push({ ...기록, 날: new Date().toISOString().slice(0, 10) });
  try { writeFileSync(ART_SCENES, JSON.stringify(전부.slice(-80))); } catch (e) { console.warn("삽화 장면 기록 실패:", e.message); }
}

function saveMedia(bytes, ext) {
  const name = new Date().toISOString().slice(0, 10).replace(/-/g, "")
    + "-" + randomBytes(6).toString("hex") + ext;
  writeFileSync(join(MEDIA_DIR, name), bytes);
  return {
    파일명: name,
    주소: (MEDIA_BASE ? MEDIA_BASE.replace(/\/$/, "") + "/" : "/media/") + name,
    크기: bytes.length
  };
}

mkdirSync(MEDIA_DIR, { recursive: true });
mkdirSync(CARE_ISSUES_DIR, { recursive: true });
mkdirSync(BRIEF_DIR, { recursive: true });
mkdirSync(BRIEF_FILES, { recursive: true });

if (!CLIENT_ID) {
  console.error("GOOGLE_CLIENT_ID가 없습니다. .env를 확인하세요.");
  process.exit(1);
}

// 직급표 — 이름·구조를 코드에 박지 않는다는 원칙에 따라 여기서 주입하고 DB에 싣는다.
// 승인 권한은 직급이 아니라 계정에 붙는다(accounts.can_approve). 총관리자가 화면에서 준다.
const GRADES = [
  { code: "BM", name: "지점장", rank: 1 },
  { code: "ESL", name: "부지점장", rank: 2 },
  { code: "SSL", name: "팀장", rank: 3 },
  { code: "GSL", name: "부팀장", rank: 4 },
  { code: "FC", name: "팀원", rank: 5 }
];

const db = openDb(DB_FILE);
seedGrades(db, GRADES);

// ---------- HTTP 도우미 ----------

function cors(req, res) {
  const origin = req.headers.origin;
  if (origin && ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.setHeader("Access-Control-Max-Age", "86400");
  }
}

// 네이버 뉴스 검색 — 제목으로 실제 기사를 찾는다. 키가 없으면 조용히 빈 배열을 돌려주고
// 앤트로픽 웹 검색만으로 간다(기능이 통째로 멈추지 않게).
async function naverNews(query, display = 5) {
  if (!NAVER_ID || !NAVER_SECRET) return [];
  const url = "https://naverapihub.apigw.ntruss.com/search/v1/news?"
    + new URLSearchParams({ query: String(query).slice(0, 200), display: String(display), sort: "date", format: "json" });
  try {
    const r = await fetch(url, {
      headers: { "X-NCP-APIGW-API-KEY-ID": NAVER_ID, "X-NCP-APIGW-API-KEY": NAVER_SECRET },
      signal: AbortSignal.timeout(10000)
    });
    if (!r.ok) { console.error("네이버 검색 실패:", r.status); return []; }
    const d = await r.json();
    // 네이버는 검색어를 <b>로 감싸 돌려주고 HTML 엔티티도 섞여 온다 — 벗겨서 넘긴다
    const 벗기기 = (t) => String(t || "").replace(/<[^>]*>/g, "")
      .replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">").replace(/&#39;/g, "'").trim();
    return (d.items || []).map((it) => ({
      제목: 벗기기(it.title).slice(0, 200),
      요약: 벗기기(it.description).slice(0, 400),
      링크: String(it.originallink || it.link || "").slice(0, 400),
      발행: String(it.pubDate || "").slice(0, 40)
    }));
  } catch (e) {
    console.error("네이버 검색 오류:", e.message);
    return [];
  }
}

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(text);
}

// 사용자에게 그대로 보여 줄 오류 — 최상위 catch가 이 상태 코드로 내보낸다
function 상태오류(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// AI 응답에서 JSON을 꺼낸다. 끝에 이어진 글 블록들을 붙여 읽는다 — 출력 도중 대체 모델로
// 넘어가면(fallbacks) 앞 모델의 부분 출력과 이어 쓴 조각이 다른 블록으로 온다.
// 붙인 것이 안 읽히면 마지막 블록 하나로 한 번 더 본다.
function 응답JSON(content) {
  const bs = content || [];
  const tail = [];
  for (let i = bs.length - 1; i >= 0; i--) {
    const t = String(bs[i] && bs[i].type || "");
    if (t === "text") tail.unshift(bs[i].text || "");
    else if (/fallback/.test(t)) continue;
    else break;
  }
  for (const cand of [tail.join(""), tail[tail.length - 1]]) {
    if (!cand) continue;
    try { return JSON.parse(cand); } catch { /* 다음 후보 */ }
  }
  return undefined;
}

function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { req.removeAllListeners("data"); req.resume(); reject(상태오류(413, "본문이 너무 큽니다.")); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      let v;
      try { v = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { return reject(상태오류(400, "보낸 내용의 형식이 올바르지 않습니다.")); }
      resolve(v == null ? {} : v);    // 본문이 null이면 구조분해에서 터진다
    });
    req.on("error", reject);
  });
}

// 사진은 원시 바이트로 받는다 — multipart를 직접 파싱하지 않는다(코드가 길고 사고가 잦다).
// 브라우저가 File 객체를 그대로 본문에 실으면 되고, 형식은 Content-Type으로 판단한다.
function readBytes(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { req.removeAllListeners("data"); req.resume(); reject(상태오류(413, "파일이 너무 큽니다.")); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// ---------- 케어센터 발행물 저장 ----------

// 발행 목록이 깨졌는데 빈 목록으로 여기면 다음 발행이 지난 호를 통째로 지운다.
// 아직 없는 것과 깨진 것을 구분한다.
function readCareList() {
  if (!existsSync(CARE_LIST)) return [];
  const list = JSON.parse(readFileSync(CARE_LIST, "utf8"));
  if (!Array.isArray(list)) throw new Error("발행 목록이 손상됐습니다.");
  return list;
}

// 임시 파일에 쓴 뒤 원자적으로 교체한다 — 절반만 쓰인 파일을 남기지 않는다 (pipeline과 같은 원칙)
function atomicWrite(file, text) {
  const tmp = file + ".tmp";
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

function bearer(req) {
  const h = req.headers.authorization || "";
  return h.startsWith("Bearer ") ? h.slice(7) : null;
}

// ---------- 구글 ID 토큰 검증 ----------
// 구글의 tokeninfo 엔드포인트로 검증한다. 서명·발급자·만료를 구글이 직접 확인해 주므로
// JWT 검증을 직접 구현하지 않는다(직접 구현은 alg 혼동 등 사고가 잦다).
// 반환된 aud가 우리 클라이언트 ID인지는 반드시 여기서 확인한다 — 다른 앱의 토큰 차단.

async function verifyGoogleToken(credential) {
  if (typeof credential !== "string" || credential.length < 20 || credential.length > 8192) {
    throw new Error("토큰 형식 오류");
  }
  const url = "https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(credential);
  const resp = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!resp.ok) throw new Error("구글 토큰 검증 실패");
  const info = await resp.json();

  if (info.aud !== CLIENT_ID) throw new Error("다른 앱의 토큰입니다.");
  if (info.iss !== "accounts.google.com" && info.iss !== "https://accounts.google.com") {
    throw new Error("발급자가 올바르지 않습니다.");
  }
  if (Number(info.exp) * 1000 < Date.now()) throw new Error("만료된 토큰입니다.");
  if (info.email_verified !== "true" && info.email_verified !== true) {
    throw new Error("이메일 미인증 계정입니다.");
  }
  if (!info.sub || !info.email) throw new Error("토큰에 계정 정보가 없습니다.");
  return { sub: info.sub, email: String(info.email).toLowerCase(), name: info.name || "" };
}

// ---------- 인가 ----------

function publicAccount(db, a) {
  return {
    id: a.id,
    이메일: a.email,
    이름: a.name,
    상태: a.status,
    직급: a.grade,
    상위: a.parent_id,
    총관리자: !!a.is_admin
  };
}

// 승인 권한: 총관리자이거나, 총관리자가 승인 권한을 준 승인 계정.
function canApprove(db, me) {
  if (me.status !== "승인") return false;
  return !!(me.is_admin || me.can_approve);
}

// 총관리자는 전 범위. 팀장급은 자기 자신 또는 자기 하위 트리 아래로만 붙일 수 있다.
function canAssignUnder(db, me, parentId) {
  if (me.is_admin) return true;
  if (parentId == null) return false; // 최상위 배치는 총관리자만
  if (parentId === me.id) return true;
  return isDescendantOf(db, parentId, me.id);
}

// 팀 표준 대본 목록 — app_docs 「coach-scripts」 한 칸에 배열로 둔다(팀 수십 개 규모)
function 팀대본들() {
  try { return JSON.parse(getDoc(db, "coach-scripts") || "[]"); } catch (e) { return []; }
}

// 팀원의 기록(발표·연습)을 볼 수 있는가 — 본인 · 총관리자 · 그 사람 위의 팀장급(직급 rank 3 이하, 하위 트리).
function 위에서볼수있나(db, me, ownerId) {
  if (ownerId === me.id || me.is_admin) return true;
  const g = listGrades(db).find((x) => x.code === me.grade);
  return !!g && g.rank <= 3 && isDescendantOf(db, ownerId, me.id);
}
// 팀장급(대본 올리기 등) — 총관리자, 승인 권한, 직급 rank 3 이하
function 팀장급인가(db, me) {
  if (me.is_admin || me.can_approve) return true;
  const g = listGrades(db).find((x) => x.code === me.grade);
  return !!g && g.rank <= 3;
}

// ---------- 라우트 ----------

async function route(req, res, url) {
  const path = url.pathname;

  if (req.method === "POST" && path === "/auth/google") {
    const body = await readJson(req);
    const info = await verifyGoogleToken(body.credential);
    const account = upsertAccount(db, info, BOOTSTRAP);
    if (account.status === "정지") {
      return send(res, 403, { error: "정지된 계정입니다. 관리자에게 문의하세요." });
    }
    const session = createSession(db, account.id);
    return send(res, 200, {
      토큰: session.token,
      만료: session.expires,
      계정: publicAccount(db, account)
    });
  }

  if (req.method === "POST" && path === "/auth/logout") {
    const t = bearer(req);
    if (t) deleteSession(db, t);
    return send(res, 200, { ok: true });
  }

  // 케어센터 발행물 읽기 — 공개 경로. 독자는 고객이라 로그인이 없다.
  // 서재·지면이 이 목록을 정적 목록과 병합해 보여준다.
  if (req.method === "GET" && path === "/care/issues") {
    return send(res, 200, readCareList().map((i) => {
      if (!i || typeof i !== "object") return i;
      const { "올린계정": _뗌, ...rest } = i;
      return rest;
    }));
  }
  const careBody = req.method === "GET" && /^\/care\/issues\/([a-z0-9-]{1,64})$/.exec(path);
  if (careBody) {
    const file = join(CARE_ISSUES_DIR, careBody[1] + ".json");
    if (!existsSync(file)) return send(res, 404, { error: "없는 발행물입니다." });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(readFileSync(file));
  }

  // 호별 표지 페이지 — 카톡에 붙일 주소다.
  // 카톡 미리보기 로봇은 자바스크립트를 실행하지 않으므로 issue.html?id=X 를 보내면
  // 정적으로 박힌 기본 표지만 읽는다. 그래서 호마다 다른 og 태그를 서버가 직접 그려 주고,
  // 사람은 곧바로 지면으로 넘긴다. 로그인 없는 공개 경로다(독자가 고객이다).
  const 표지 = req.method === "GET" && /^\/r\/([a-z0-9-]{1,64})$/.exec(path);
  if (표지) {
    // 옛 호는 정적 저장소(data/care)에만 있어 서버 목록에 없다. 404로 막으면 링크가 죽으므로
    // 미리보기만 기본 표지로 두고 지면으로는 그대로 넘긴다.
    const 호 = readCareList().find((i) => i && i.id === 표지[1]) || { id: 표지[1], "채널": "안창민" };
    const h = (s) => String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const 제목 = 호["호수"]
      ? `『${호["채널"]} ${호["발행인"] || "안창민"}』 `
          + (호["주차라벨"] ? 호["주차라벨"] + " " : "") + `통권 ${호["호수"]}호`
      : "안창민 케어센터";
    const 설명 = String(호["요약"] || (호["꼭지"] || []).map((t) => t && t["제목"]).filter(Boolean).join(" · ")
      || "보험·경제·상속을 쉽게 풀어 전하는 발행물입니다.").slice(0, 150);
    // 카톡은 SVG를 미리보기로 그리지 않는다 — 삽화 표지인 호는 기본 이미지로 돌린다
    const 커버 = String(호["커버이미지"] || "");
    const 그림 = (커버 && !/\.svg$/i.test(커버))
      ? (/^https?:/i.test(커버) ? 커버 : SITE + "/" + 커버.replace(/^\//, ""))
      : SITE + "/web/assets/img/share-care.png";
    const 지면 = SITE + "/web/care/issue.html?id=" + encodeURIComponent(호.id);
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300" });
    return res.end('<!DOCTYPE html>\n<html lang="ko">\n<head>\n<meta charset="UTF-8">\n'
      + '<meta name="viewport" content="width=device-width, initial-scale=1.0">\n'
      + `<title>${h(제목)}</title>\n`
      + `<meta name="description" content="${h(설명)}">\n`
      + '<meta property="og:type" content="article">\n'
      + '<meta property="og:site_name" content="안창민 케어센터">\n'
      + `<meta property="og:title" content="${h(제목)}">\n`
      + `<meta property="og:description" content="${h(설명)}">\n`
      + `<meta property="og:image" content="${h(그림)}">\n`
      + `<meta property="og:url" content="${h(지면)}">\n`
      + '<meta name="twitter:card" content="summary_large_image">\n'
      + `<meta http-equiv="refresh" content="0; url=${h(지면)}">\n`
      + `<script>location.replace(${JSON.stringify(지면)});</script>\n`
      + `</head>\n<body>\n<p><a href="${h(지면)}">${h(제목)}</a> 를 여는 중입니다.</p>\n</body>\n</html>\n`);
  }

  // 발표 자료를 띄우는 빈 틀. 자료는 앱(app.insurguard.life)이 아니라 이 출처에서 돈다.
  // 왜 나눠야 하나: 하이퍼프레임처럼 자기 안에 다시 iframe을 세우는 자료는, 출처를 통째로
  // 끊으면(sandbox allow-scripts만) 그 안쪽 틀을 열지 못해 검은 화면이 된다(2026-09-09 10회차).
  // 그렇다고 앱과 같은 출처에서 돌리면 자료의 스크립트가 앱의 로그인 토큰에 닿는다.
  // 그래서 출처를 주되 앱의 것이 아닌 출처를 준다 — 자료는 여기서 제 기능을 다 쓰고,
  // 앱의 저장소에는 닿지 못한다. 자료는 상위 창이 postMessage로 넣어 준다(서버에 안 남는다).
  // 담기는 내용이 없으므로 이 틀 자체는 로그인을 요구하지 않는다.
  if (req.method === "GET" && path === "/brief/frame") {
    console.log("자료 틀 요청 — " + (req.headers["referer"] || "출처없음") + " · " + String(req.headers["user-agent"] || "").slice(0, 60));
    const 틀 = `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="UTF-8">
<title>발표 자료</title>
<style>html,body{margin:0;width:100%;height:100%;background:#000;overflow:hidden}</style>
</head>
<body>
<script>
(function () {
  var 허용 = ${JSON.stringify(ORIGINS)};
  var 썼다 = false;
  window.addEventListener("message", function (e) {
    if (썼다 || 허용.indexOf(e.origin) < 0) return;
    var d = e.data;
    if (!d || d["틀"] !== "자료" || typeof d.html !== "string") return;
    썼다 = true;
    // document.write로 찍으면 자료가 절반만 살아난다(겉은 서되 플레이어가 안 뜬다).
    // 파일을 열 때와 같은 길로 간다 — 이 출처에서 blob을 만들어 그 문서로 넘어간다.
    // blob은 만든 출처를 물려받으므로 여기서도 api 출처이고, 상위 창은 그대로 앱이라
    // 자료에 붙인 다리(postMessage)가 끊기지 않는다.
    location.replace(URL.createObjectURL(new Blob([d.html], { type: "text/html;charset=utf-8" })));
  });
  try { parent.postMessage({ "틀": "준비" }, "*"); } catch (x) {}
})();
</script>
</body>
</html>
`;
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      // 우리 앱 말고는 이 틀을 끼워 넣지 못한다
      "Content-Security-Policy": "frame-ancestors " + (ORIGINS.length ? ORIGINS.join(" ") : "'none'"),
      "X-Content-Type-Options": "nosniff",
      // 틀은 작다. 캐시로 굳혀 두면 고친 것이 몇 분간 안 나타난다(오늘 이미 한 번 겪었다).
      "Cache-Control": "no-cache"
    });
    return res.end(틀);
  }

  // 이 아래는 세션 필요
  const me = accountForToken(db, bearer(req));
  if (!me) return send(res, 401, { error: "로그인이 필요합니다." });
  if (me.status === "정지") return send(res, 403, { error: "정지된 계정입니다." });

  if (req.method === "GET" && path === "/me") {
    return send(res, 200, {
      계정: publicAccount(db, me),
      승인권한: canApprove(db, me),
      직급표: listGrades(db).map((g) => ({ 코드: g.code, 이름: g.name }))
    });
  }

  // 승인 대기 상태에서는 여기까지만 — 데이터 경로는 열지 않는다
  if (me.status !== "승인") return send(res, 403, { error: "승인 대기 중입니다." });

  // 내 표시 이름 — 본인 것만(2026-10-10 하랑지점 「내 정보」 저장이 같은 세션으로 부른다. 구글 이름이 그대로 보이던 것).
  // 정지·대기는 위에서 이미 막힌다. 빈 값이면 구글 이름으로 되돌린다. 남의 이름은 /admin/set-name(승인권자).
  if (req.method === "POST" && path === "/me/name") {
    const { 이름 } = await readJson(req);
    const v = String(이름 || "").trim();
    if (v.length > 40) return send(res, 400, { error: "이름이 너무 깁니다." });
    setDisplayName(db, me.id, v);
    console.log(`내 이름 고침: ${me.email} → ${v || "(구글 이름으로 되돌림)"}`);
    const 지금 = getAccount(db, me.id);
    return send(res, 200, { ok: true, "이름": (지금 && (지금.display_name || 지금.name)) || v });
  }

  // ── 고객 레코드 ────────────────────────────────────────────────────────────
  // 감싸고 푸는 일은 서버가 한다(2026-08-31 잠금문구 폐지). 설계사는 아무것도 넣지 않는다.
  // FC는 자기 것만 본다. 남의 것은 총관리자가 열람 비밀번호를 넣을 때만 열린다.

  // 틀린 횟수를 센다. 총관리자 세션이 털렸을 때 비밀번호를 무한정 두드리지 못하게 한다.
  // 서버가 살아 있는 동안만 유지되면 충분하다 — 재시작이 잦은 서비스가 아니다.
  function 비번맞나(pw) {
    const v = getDoc(db, "열람비번");
    if (!v) return false;
    const { salt, hash, 방식 } = JSON.parse(v);
    const a = Buffer.from(비번해시(pw, salt, 방식), "base64");
    const b = Buffer.from(hash, "base64");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  function 너무많이틀렸나() {
    const r = 열람실패.get(me.id);
    if (!r) return 0;
    if (Date.now() - r.last > 86400e3) { 열람실패.delete(me.id); return 0; }
    return r.n >= 5 && Date.now() < r.until ? Math.ceil((r.until - Date.now()) / 1000) : 0;
  }
  // 다섯 번까지는 그냥 두고, 그 뒤로는 틀릴 때마다 잠금이 두 배로 늘어 15분에서 멈춘다.
  // 횟수는 마지막으로 틀린 뒤 하루가 지나야 지운다 — 잠금이 풀렸다고 0으로 돌리지 않는다.
  function 틀림() {
    const r = 열람실패.get(me.id) || { n: 0, until: 0, last: 0 };
    r.n++;
    r.last = Date.now();
    if (r.n >= 5) r.until = r.last + Math.min(15 * 60000, 30000 * Math.pow(2, r.n - 5));
    열람실패.set(me.id, r);
  }

  // 못 푸는 레코드 하나 때문에 목록 전체가 죽으면 안 된다 — 그 건만 세고 넘긴다
  function 목록풀기(행들) {
    let 못푼것 = 0;
    const 고객 = [];
    for (const r of 행들) {
      try { 고객.push({ ...레코드풀기(r.암호문), "고객코드": r.고객코드, "갱신시각": r.갱신시각 }); }
      catch { 못푼것++; }
    }
    return { 고객, 못푼건수: 못푼것 };
  }

  if (path.indexOf("/clients") === 0 && !DATA_KEY) {
    return send(res, 503, { error: "서버에 보관 열쇠가 설정되지 않았습니다(MG_DATA_KEY)." });
  }

  if (req.method === "GET" && path === "/clients") {
    return send(res, 200, 목록풀기(listClients(db, me.id)));
  }

  if (req.method === "GET" && path === "/clients/stamps") {
    return send(res, 200, listClientStamps(db, me.id));
  }

  // 어느 FC가 몇 명인가 — 총관리자 화면의 목록. 내용은 여기 없다.
  if (req.method === "GET" && path === "/clients/counts") {
    if (!me.is_admin) return send(res, 403, { error: "총관리자만 볼 수 있습니다." });
    return send(res, 200, clientCounts(db));
  }

  // 남의 고객 보기 — 총관리자 + 열람 비밀번호. 퇴사·인수인계·점검이 여기서 끝난다.
  // 누를 때마다 묻는다: 한 번 열고 자리를 뜨면 그대로 열려 있게 두지 않는다.
  const 남의것 = req.method === "POST" && /^\/clients\/of\/(\d+)$/.exec(path);
  if (남의것) {
    if (!me.is_admin) return send(res, 403, { error: "총관리자만 볼 수 있습니다." });
    const { 비밀번호 } = await readJson(req);
    if (!getDoc(db, "열람비번")) {
      return send(res, 409, { error: "열람 비밀번호가 아직 정해지지 않았습니다. 먼저 정하세요." });
    }
    const 남은 = 너무많이틀렸나();
    if (남은) return send(res, 429, { error: `여러 번 틀렸습니다. ${남은}초 뒤에 다시 시도하세요.` });
    if (!비번맞나(비밀번호)) {
      틀림();
      console.log(`열람 비밀번호 실패 — ${me.email}`);
      return send(res, 403, { error: "열람 비밀번호가 맞지 않습니다." });
    }
    열람실패.delete(me.id);
    const 대상 = getAccount(db, Number(남의것[1]));
    if (!대상) return send(res, 404, { error: "없는 계정입니다." });
    console.log(`남의 고객 열람: 계정 ${대상.id} — ${me.email}`);
    return send(res, 200, {
      "대상": { "계정": 대상.id, "이름": 대상.display_name || 대상.name },
      ...목록풀기(listClients(db, 대상.id))
    });
  }

  if (req.method === "GET" && path === "/admin/viewpw") {
    if (!me.is_admin) return send(res, 403, { error: "총관리자만 볼 수 있습니다." });
    return send(res, 200, { "정해짐": !!getDoc(db, "열람비번") });
  }

  // 열람 비밀번호 정하기 — 원문은 저장하지 않는다(scrypt 해시).
  if (req.method === "PUT" && path === "/admin/viewpw") {
    if (!me.is_admin) return send(res, 403, { error: "총관리자만 정할 수 있습니다." });
    const { 비밀번호, 지금것 } = await readJson(req);
    if (String(비밀번호 || "").length < 8) {
      return send(res, 400, { error: "열람 비밀번호는 8자 이상으로 정하세요." });
    }
    // 이미 있으면 지금 것을 함께 넣어야 바꾼다 — 자리를 비운 사이 바뀌지 않게
    if (getDoc(db, "열람비번")) {
      const 남은 = 너무많이틀렸나();
      if (남은) return send(res, 429, { error: `여러 번 틀렸습니다. ${남은}초 뒤에 다시 시도하세요.` });
      if (!비번맞나(지금것)) { 틀림(); return send(res, 403, { error: "지금 쓰는 열람 비밀번호가 맞지 않습니다." }); }
      열람실패.delete(me.id);
    }
    const salt = randomBytes(16).toString("base64");
    // 파라미터를 함께 남긴다 — 나중에 더 올려도 옛 해시를 그대로 검증할 수 있다
    setDoc(db, "열람비번", JSON.stringify({ salt, hash: 비번해시(비밀번호, salt), 방식: SCRYPT }), me.id);
    console.log(`열람 비밀번호 설정 — ${me.email}`);
    return send(res, 200, { ok: true });
  }

  if (req.method === "PUT" && path === "/clients") {
    const body = await readJson(req, 8 * 1024 * 1024);
    const 배열 = Array.isArray(body) ? body : (body && Array.isArray(body["레코드"]) ? body["레코드"] : [body]);
    const 신규 = !Array.isArray(body) && body["신규"] === true;
    let 주인 = me.id;
    if (!Array.isArray(body) && body && body["소유"] != null) {
      if (!me.is_admin) return send(res, 403, { error: "다른 사람 몫으로 올리는 것은 총관리자만 할 수 있습니다." });
      // 읽기만 막고 쓰기를 열어 두면 세션이 털렸을 때 남의 고객이 통째로 덮인다.
      // 남의 것에 손대는 일은 읽든 쓰든 열람 비밀번호를 요구한다(2026-08-31 검수 지적).
      const 남은2 = 너무많이틀렸나();
      if (남은2) return send(res, 429, { error: `여러 번 틀렸습니다. ${남은2}초 뒤에 다시 시도하세요.` });
      if (!getDoc(db, "열람비번")) return send(res, 409, { error: "열람 비밀번호를 먼저 정하세요." });
      if (!비번맞나(body["비밀번호"])) { 틀림(); return send(res, 403, { error: "열람 비밀번호가 맞지 않습니다." }); }
      열람실패.delete(me.id);
      const 대상 = getAccount(db, Number(body["소유"]));
      if (!대상 || 대상.status !== "승인") return send(res, 400, { error: "승인된 계정이 아닙니다." });
      주인 = 대상.id;
    }
    if (!배열.length) return send(res, 400, { error: "올릴 레코드가 없습니다." });
    if (배열.length > 500) return send(res, 400, { error: "한 번에 500건까지 올릴 수 있습니다." });
    for (const r of 배열) {
      if (!r || typeof r !== "object" || Array.isArray(r)) {
        return send(res, 400, { error: "레코드 형식 오류입니다." });
      }
      // 고객코드는 기본키가 된다 — 형식을 좁혀 둔다(헌법: 고객은 코드로만 표기)
      if (!/^[A-Za-z0-9-]{1,40}$/.test(String(r["고객코드"] || ""))) {
        return send(res, 400, { error: "고객코드 형식 오류: 영문·숫자·하이픈 1~40자." });
      }
    }
    if (신규) {
      const 있는것 = new Set(listClientStamps(db, 주인).map((x) => x["고객코드"]));
      const 겹침 = 배열.map((r) => String(r["고객코드"])).filter((c) => 있는것.has(c));
      if (겹침.length) return send(res, 409, { error: `이미 있는 고객코드입니다: ${겹침.join(", ")}`, 겹침 });
    }
    // 두 기기 동시 저장 막기(2026-10-10) — 레코드에 「기준시각」(불러올 때 받은 갱신시각)이 있으면
    // 지금 서버 것과 맞을 때만 덮는다. 다르면 아무것도 쓰지 않고 409 + 최신본을 돌려준다.
    // 기준시각이 없는 옛 경로(폴더 일괄 올리기·신규)는 예전처럼 덮는다.
    const 기준있음 = 배열.filter((r) => typeof r["기준시각"] === "string");
    if (기준있음.length) {
      const 지금 = new Map(listClients(db, 주인).map((x) => [x.고객코드, x]));
      const 충돌 = [];
      for (const r of 기준있음) {
        const 행 = 지금.get(String(r["고객코드"]));
        if (!행 || 행.갱신시각 !== r["기준시각"]) {
          let 레코드 = null;
          if (행) { try { 레코드 = { ...레코드풀기(행.암호문), "고객코드": 행.고객코드, "갱신시각": 행.갱신시각 }; } catch { 레코드 = null; } }
          충돌.push({ "고객코드": String(r["고객코드"]), "갱신시각": 행 ? 행.갱신시각 : null, 레코드 });
        }
      }
      if (충돌.length) {
        console.log(`고객 저장 충돌: ${충돌.map((x) => x.고객코드).join(", ")} — ${me.email}`);
        return send(res, 409, { error: "다른 기기에서 먼저 고쳤습니다. 최신 내용을 다시 불러왔습니다.", 충돌 });
      }
    }
    const 시각 = {};
    for (const r of 배열) {
      const { "갱신시각": _버림, "기준시각": _기준, ...알맹이 } = r;
      시각[r["고객코드"]] = putClient(db, 주인, {
        "고객코드": r["고객코드"], "암호문": 레코드감싸기(알맹이),
        "열쇠_fc": "", "열쇠_비상": "", "비상키지문": ""
      });
    }
    console.log(`고객 저장: ${배열.length}건 — ${me.email}`
      + (주인 === me.id ? "" : ` (대신 올림 → 계정 ${주인})`));
    return send(res, 200, { ok: true, 건수: 배열.length, 소유: 주인, 시각 });
  }

  const 고객삭제 = req.method === "DELETE" && /^\/clients\/([A-Za-z0-9-]{1,40})$/.exec(path);
  if (고객삭제) {
    const n = deleteClient(db, me.id, 고객삭제[1]);
    if (!n) return send(res, 404, { error: "없는 고객입니다." });
    console.log(`고객 삭제: ${고객삭제[1]} — ${me.email}`);
    return send(res, 200, { ok: true });
  }

  // AI 입력(2026-10-13 사용자: 「하랑지점 AI 입력을 마이가디언에도 — 고객관리에 쓸만하다」).
  // 말로 적은 한 줄을 고객 기록·미팅·할 일·꼭 알 것·진행 상태 「제안」으로 바꿔 돌려준다. 저장하지 않는다 — 사람이 표를 보고 누른다.
  // 고객 명단·고객 자료는 AI에 보내지 않는다. 고객은 사용자가 쓴 이름 그대로 돌려주고, 맞추기는 화면이 내 고객 목록에서 한다.
  // AI로 보내기 전에 전화·주민·계좌 같은 긴 번호를 가린다(mask.js). 대화는 남기지 않는다.
  if (req.method === "POST" && path === "/ai/input") {
    if (!ANTHROPIC_KEY) return send(res, 503, { error: "AI 입력이 아직 켜져 있지 않습니다." });
    const b = await readJson(req);
    const text = 번호가리기(b.text).trim().slice(0, 1500);
    if (!text) return send(res, 400, { error: "보낼 말이 없습니다." });
    const 오늘 = new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 10);
    const 키 = me.id + "|" + 오늘;
    const 쓴 = (AI입력횟수.get(키) || 0);
    if (쓴 >= 80) return send(res, 429, { error: "오늘 AI 입력 횟수(80번)를 다 썼습니다." });
    AI입력횟수.set(키, 쓴 + 1);
    const 요일 = "일월화수목금토".charAt(new Date(오늘 + "T00:00:00Z").getUTCDay());
    const history = (Array.isArray(b.history) ? b.history : []).slice(-6)
      .filter((m) => m && (m.role === "user" || m.role === "assistant") && m.text)
      .map((m) => (m.role === "user" ? "사용자: " : "도우미: ") + 번호가리기(m.text).slice(0, 800));
    const prompt = [
      "당신은 보험 설계사의 고객관리 앱 안에 있는 입력 도우미다. 설계사가 말로 적은 것을 앱에 넣을 제안으로 바꾼다.",
      "제안은 설계사가 표로 확인한 뒤 직접 저장한다. 당신이 저장하지 않는다.",
      `오늘은 ${오늘} ${요일}요일이다. 주는 월요일에 시작한다. 「다음 주 화요일」은 다음 주 월~일 안의 화요일이다.`,
      "",
      "할 수 있는 것(kind):",
      "- 기록: 고객과 있었던 일(통화·문자·만남). way는 전화·문자·대면·기타 중 하나. text는 무슨 이야기였는지 한두 문장.",
      "- 미팅: 고객과 만날 약속. date에 날짜. 시간·장소는 text에 짧게.",
      "- 할일: 그 고객에게 다음에 할 일. text에 할 일, date에 그 날짜(말하지 않았으면 빈 문자열).",
      "- 꼭알것: 그 고객에 대해 늘 기억할 것. label은 호칭·연락 시간·주의·소개·관심사·기타 중 하나.",
      "- 상태: 진행 상태 바꾸기. status는 다시 전화·미팅 예정·미팅 완료·보류·거절·일정 취소 중 하나.",
      "한 문장에 여러 개가 있으면 각각 한 줄씩. 예: 「김민수 통화했고 다음 주 수요일 미팅, 자녀 보험 비교안 가져가기」",
      "→ 기록(전화) + 미팅(다음 주 수요일) + 할일(자녀 보험 비교안 가져가기, 그 미팅 날).",
      "",
      "규칙:",
      "- customer에는 설계사가 쓴 고객 이름(또는 부른 말)을 그대로 적는다. 고치거나 성만 바꾸지 않는다. 고객이 안 나오면 빈 문자열.",
      "- 설계사가 말한 것만 옮긴다. 말하지 않은 날짜·내용을 지어내지 않는다. 짐작했으면 unsure를 true로 하고 note에 무엇을 짐작했는지 적는다.",
      "- 날짜는 YYYY-MM-DD. 「오늘 통화했다」의 기록 날짜는 오늘.",
      "- 주민번호·계좌·카드번호·병명 상세 같은 민감한 것은 text에 옮기지 않는다. [번호]는 가린 번호다 — 그대로 둔다.",
      "- **앱 사용법을 묻는 말**(「발행은 어떻게 해?」「미팅 잡은 건 어디서 봐?」「이거 뭐 하는 거야?」)에는 맨 아래 「앱 도움말」에 있는 것으로만 답한다.",
      "  두세 문장, 어느 화면의 어떤 단추인지 짚는다. 도움말에 없으면 지어내지 말고 「도움말에 없는 내용입니다. 수정 요청에 남겨 주세요」라고 답한다.",
      "  답이 가리키는 화면이 있으면 go에 그 화면 키(대괄호 안 영어 키)를, 없으면 빈 문자열. 묻는 말에는 actions를 비운다.",
      "  AI 입력 자체를 물으면: 고객 이름과 한 일을 말로 적으면 기록·미팅·다음 할 일·꼭 알 것·진행 상태 표를 만들고, 표를 보고 「고른 것 저장」을 눌러야 들어간다고 알린다.",
      "- 앱 설정·화면을 바꾸라는 말, 고객을 지우라는 말은 할 수 없다. 고객 정보를 묻는 말(「이번 주 미팅 누구야?」)도 답하지 않는다 — 고객 자료를 받지 않기 때문이다.",
      "  그때는 reply에서 「고객 자료는 볼 수 없습니다. 고객관리의 보기 단추(이번 주 미팅·연락할 고객)에서 보세요」처럼 어디서 보는지 알린다.",
      "- 앞 대화의 [제안 — 아직 저장 안 함]을 바꾸라고 하면(「3시로」「그건 빼」) 고친 표 전체를 다시 만든다.",
      "- reply는 한두 문장, 존댓말, 이모지·「~해 드릴게요」 같은 말투 없이.",
      "",
      ...(history.length ? ["앞 대화:", ...history, ""] : []),
      "설계사가 지금 적은 말:",
      text,
      "",
      "앱 도움말(사용법을 물을 때만 근거로 쓴다):",
      도움말글()
    ].join("\n");
    const r = await claude(prompt, {
      type: "object",
      properties: {
        reply: { type: "string" },
        actions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["기록", "미팅", "할일", "꼭알것", "상태"] },
              customer: { type: "string" },
              date: { type: "string" },
              way: { type: "string", enum: ["전화", "문자", "대면", "기타", ""] },
              label: { type: "string", enum: ["호칭", "연락 시간", "주의", "소개", "관심사", "기타", ""] },
              status: { type: "string", enum: ["다시 전화", "미팅 예정", "미팅 완료", "보류", "거절", "일정 취소", ""] },
              text: { type: "string" },
              unsure: { type: "boolean" },
              note: { type: "string" }
            },
            required: ["kind", "customer", "date", "way", "label", "status", "text", "unsure", "note"],
            additionalProperties: false
          }
        },
        go: { type: "string", enum: ["", ...Object.keys(화면이름)] }
      },
      required: ["reply", "actions", "go"],
      additionalProperties: false
    }, { effort: "low", timeout: 60000 });
    if (r.error === 422) return send(res, 422, { error: "이 말로는 제안을 만들 수 없습니다." });
    if (r.error) return send(res, 502, { error: "AI 응답을 받지 못했습니다. 잠시 후 다시 시도하세요." });
    const 날짜 = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "") ? d : "";
    const actions = (r.value.actions || []).slice(0, 20).map((x) => ({ ...x, date: 날짜(x.date),
      text: String(x.text || "").slice(0, 500), customer: String(x.customer || "").slice(0, 40) }));
    const go = Object.prototype.hasOwnProperty.call(화면이름, r.value.go) ? r.value.go : "";
    return send(res, 200, { reply: String(r.value.reply || "").slice(0, 600), actions, go, 남은횟수: 80 - 쓴 - 1 });
  }

  // DB 사진 읽기 — DB 업체 화면·명단을 찍은 사진에서 고객 줄을 뽑는다(2026-10-22 팀원 건의).
  // 고객 자료를 AI로 보내지 않는다는 원칙의 예외다 — 발표자 결정: DB 업체에 이미 올라가 있던 정보이고
  // 서버는 사진도 결과도 저장하지 않는다. 결과는 화면이 표로 보여 주고 사람이 골라 등록한다.
  if (req.method === "POST" && path === "/ai/dbphoto") {
    if (!ANTHROPIC_KEY) return send(res, 503, { error: "AI 입력이 아직 켜져 있지 않습니다." });
    const b = await readJson(req, 8 * 1024 * 1024);
    const 사진 = (Array.isArray(b.images) ? b.images : []).slice(0, 4)
      .map((s) => String(s || "")).filter((s) => /^[A-Za-z0-9+/=]{100,}$/.test(s));
    if (!사진.length) return send(res, 400, { error: "사진이 없습니다." });
    const 오늘 = new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 10);
    const 키 = me.id + "|" + 오늘;
    const 쓴 = (AI입력횟수.get(키) || 0);
    if (쓴 + 사진.length > 80) return send(res, 429, { error: "오늘 AI 입력 횟수(80번)를 다 썼습니다." });
    AI입력횟수.set(키, 쓴 + 사진.length);
    const 칸 = ["이름", "나이", "성별", "전화", "유입일시", "희망시간", "월보험료", "메모"];
    const r = await claude([
      ...사진.map((data) => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data } })),
      { type: "text", text: [
        "보험 설계사가 DB 업체 화면이나 고객 명단을 찍은 사진이다. 사진에 있는 고객을 한 사람에 한 줄로 옮긴다.",
        `오늘은 ${오늘}이다.`,
        "칸: 이름 · 나이(숫자만, 「45세」면 45) · 성별(남·여, 모르면 빈 칸) · 전화(보이는 그대로, 하이픈 포함) · 유입일시(DB가 들어온 날짜·시각) · 희망시간(상담·통화 희망 시간) · 월보험료(지금 내는 보험료, 단위까지) · 메모(그 밖에 적힌 참고 내용).",
        "규칙:",
        "- 사진에 보이는 것만 옮긴다. 안 보이거나 안 읽히는 칸은 빈 문자열이다. 짐작해서 채우지 않는다.",
        "- 글자가 흐리거나 잘려서 확실하지 않은 칸이 있으면 unsure를 true로 하고 note에 어느 칸이 불확실한지 적는다.",
        "- 같은 사람이 사진 두 장에 나오면 한 줄로 합친다.",
        "- 주민번호·계좌·카드번호는 옮기지 않는다.",
        "- 고객 줄이 없는 사진이면 rows를 비우고 reply에 무엇이 찍혔는지 한 줄로 적는다.",
        "- reply는 한 문장, 존댓말. 예: 「7명을 읽었습니다. 2명은 전화번호가 흐립니다.」"
      ].join("\n") }
    ], {
      type: "object",
      properties: {
        reply: { type: "string" },
        rows: {
          type: "array",
          items: {
            type: "object",
            properties: { ...Object.fromEntries(칸.map((k) => [k, { type: "string" }])), unsure: { type: "boolean" }, note: { type: "string" } },
            required: [...칸, "unsure", "note"],
            additionalProperties: false
          }
        }
      },
      required: ["reply", "rows"],
      additionalProperties: false
    }, { effort: "medium", maxTokens: 16000, timeout: 150000 });
    if (r.error === 422) return send(res, 422, { error: "이 사진으로는 읽을 수 없습니다." });
    if (r.error) return send(res, 502, { error: "사진을 읽지 못했습니다. 잠시 후 다시 시도하세요." });
    const rows = (r.value.rows || []).slice(0, 60).map((x) => {
      const o = {};
      for (const k of 칸) o[k] = String(x[k] || "").replace(/\s+/g, " ").trim().slice(0, k === "메모" ? 300 : 60);
      o["성별"] = o["성별"] === "남" || o["성별"] === "여" ? o["성별"] : "";
      o["나이"] = /^\d{1,3}$/.test(o["나이"]) ? o["나이"] : "";
      return { ...o, unsure: !!x.unsure, note: String(x.note || "").slice(0, 200) };
    }).filter((x) => x["이름"] || x["전화"]);
    console.log(`DB 사진 읽기: 사진 ${사진.length}장 → ${rows.length}명 — ${me.email}`);
    return send(res, 200, { reply: String(r.value.reply || "").slice(0, 300), rows, 남은횟수: 80 - 쓴 - 사진.length });
  }

  // 기사 제목 다듬기 — 가제를 넣으면 다듬은 제목 3안을 준다.
  // 승인된 계정이면 누구나. 키는 서버에만 있고 응답에 실리지 않는다.
  if (req.method === "POST" && path === "/ai/title") {
    if (!ANTHROPIC_KEY) return send(res, 503, { error: "AI 기능이 설정되지 않았습니다." });
    const { 가제, 카테고리, 채널 } = await readJson(req);
    const draft = String(가제 || "").trim();
    if (!draft) return send(res, 400, { error: "가제를 입력하세요." });
    if (draft.length > 200) return send(res, 400, { error: "가제가 너무 깁니다." });

    const prompt = [
      `보험 설계사가 고객에게 보내는 ${채널 || "주간"} 뉴스레터의 ${카테고리 || ""} 기사 제목을 다듬는다.`,
      `가제: ${draft}`,
      "",
      "조건:",
      "- 경제지 기사 제목 문법. 사실 전달이 우선이고 과장·낚시는 쓰지 않는다.",
      "- 30자 안팎. 이모지·영문 장식 표기 금지.",
      "- 가제의 사실관계를 바꾸지 않는다. 없는 내용을 지어내지 않는다.",
      "- 서로 다른 각도로 3개를 제시한다."
    ].join("\n");

    // 외부 패키지를 쓰지 않는 서버라 공식 SDK 대신 원시 HTTP로 호출한다
    // (서버에서 npm install 하지 않는 배포 방식을 유지하기 위한 선택).
    const upstream = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": ANTHROPIC_KEY,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "server-side-fallback-2026-07-01",
        "content-type": "application/json"
      },
      body: JSON.stringify({
        model: TITLE_MODEL,
        fallbacks: "default",
        max_tokens: 8000,
        output_config: {
          effort: "low",
          format: {
            type: "json_schema",
            schema: {
              type: "object",
              properties: {
                후보: { type: "array", items: { type: "string" } }
              },
              required: ["후보"],
              additionalProperties: false
            }
          }
        },
        messages: [{ role: "user", content: prompt }]
      }),
      signal: AbortSignal.timeout(60000)
    });

    if (!upstream.ok) {
      const detail = await upstream.text().catch(() => "");
      console.error("제목 다듬기 실패:", upstream.status, detail.slice(0, 300));
      return send(res, 502, { error: "제목을 다듬지 못했습니다. 잠시 후 다시 시도하세요." });
    }
    const data = await upstream.json();
    if (data.stop_reason === "refusal") {
      return send(res, 422, { error: "이 내용으로는 제목을 만들 수 없습니다." });
    }
    const 읽음 = 응답JSON(data.content);
    const 후보 = (읽음 && Array.isArray(읽음["후보"])) ? 읽음["후보"] : [];
    if (!후보.length) console.error("제목 응답을 읽지 못했다 — stop_reason:", data.stop_reason);
    if (!후보.length) return send(res, 502, { error: "결과를 읽지 못했습니다." });
    return send(res, 200, { 후보: 후보.slice(0, 3) });
  }

  // ── 케어 발행 AI (2026-08-02, v1 기능 복구) ─────────────────────────────
  // 공통 호출부. 외부 패키지를 쓰지 않는 서버라 공식 SDK 대신 원시 HTTP를 쓴다.
  // 망이 한 번 끊겼다고 쓰던 것이 날아가면 안 된다. 잠깐 쉬고 한 번 더 걸어 본다.
  // 다시 걸어도 될 실패만 다시 건다 — 거절·형식 오류는 다시 걸어도 같은 결과다.
  async function 다시걸기(부르기, 횟수 = 3) {
    let 마지막;
    for (let i = 0; i < 횟수; i++) {
      try {
        const r = await 부르기();
        if (r && [429, 500, 502, 503, 504, 529].includes(r.status) && i < 횟수 - 1) {
          console.warn(`AI 호출이 ${r.status}로 돌아왔다 — ${i + 1}번째, 다시 건다`);
          try { await r.body?.cancel(); } catch { /* 버린다 */ }
          await new Promise((ok) => setTimeout(ok, 2000 * (i + 1)));
          continue;
        }
        return r;
      }
      catch (e) {
        마지막 = e;
        const 망문제 = e && (e.name === "TypeError" || e.name === "TimeoutError"
          || /fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket|network/i.test(String(e.message)));
        if (!망문제 || i === 횟수 - 1) throw e;
        console.warn(`AI 호출이 끊겼다 — ${i + 1}번째, 다시 건다: ${e.message}`);
        await new Promise((r) => setTimeout(r, 1200 * (i + 1)));
      }
    }
    throw 마지막;
  }

  // SSE를 읽어 응답을 복원한다. 흘려받지 않으면 5분 넘는 요청은 아무것도 안 흐르는 사이
  // 중간 장비가 연결을 끊어 버린다(2026-09-07 /ai/column 실패 원인). 글자가 계속 흐르면 안 끊긴다.
  // content_block_start/delta/stop을 모아 블록을 되살린다 — pause_turn 재개에 그 블록이 필요하다.
  async function 흘려받기(upstream, 조각마다) {
    const reader = upstream.body.getReader();
    const dec = new TextDecoder();
    const blocks = [];
    let buf = "", stop_reason = null, 남은 = "";

    const 먹기 = (line) => {
      if (!line.startsWith("data:")) return;
      let d;
      try { d = JSON.parse(line.slice(5).trim()); } catch { return; }
      if (d.type === "content_block_start") {
        blocks[d.index] = JSON.parse(JSON.stringify(d.content_block));
        if (blocks[d.index].type === "tool_use" || blocks[d.index].type === "server_tool_use") {
          blocks[d.index]._json = "";        // input은 조각으로 온다
        }
      } else if (d.type === "content_block_delta") {
        const b = blocks[d.index];
        if (!b) return;
        if (d.delta.type === "text_delta") { b.text = (b.text || "") + d.delta.text; if (조각마다) 조각마다(d.delta.text); }
        else if (d.delta.type === "thinking_delta") b.thinking = (b.thinking || "") + d.delta.thinking;
        else if (d.delta.type === "signature_delta") b.signature = (b.signature || "") + d.delta.signature;
        else if (d.delta.type === "input_json_delta") b._json += d.delta.partial_json;
      } else if (d.type === "content_block_stop") {
        const b = blocks[d.index];
        if (b && b._json !== undefined) {
          try { b.input = b._json ? JSON.parse(b._json) : {}; } catch { b.input = {}; }
          delete b._json;
        }
      } else if (d.type === "message_delta") {
        if (d.delta && d.delta.stop_reason) stop_reason = d.delta.stop_reason;
      } else if (d.type === "error") {
        throw new Error("스트림 오류: " + ((d.error && d.error.message) || "알 수 없음"));
      }
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop();                      // 마지막 조각은 다음 덩어리와 이어 붙인다
      for (const l of lines) 먹기(l.trim());
    }
    if (buf.trim()) 먹기(buf.trim());
    void 남은;
    return { content: blocks.filter(Boolean), stop_reason };
  }

  async function claude(prompt, schema, opts) {
    const o = opts || {};
    const upstream = await 다시걸기(() => fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": ANTHROPIC_KEY,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "server-side-fallback-2026-07-01",
        "content-type": "application/json"
      },
      body: JSON.stringify({
        model: TITLE_MODEL,
        fallbacks: "default",
        max_tokens: Math.max(o.maxTokens || 0, 8000),
        stream: true,
        output_config: {
          effort: o.effort || "low",
          format: { type: "json_schema", schema: schema }
        },
        messages: [{ role: "user", content: prompt }]
      }),
      signal: AbortSignal.timeout(o.timeout || 60000)
    }));
    if (!upstream.ok) {
      const detail = await upstream.text().catch(() => "");
      console.error("AI 호출 실패:", upstream.status, detail.slice(0, 300));
      return { error: 502 };
    }
    const data = await 흘려받기(upstream);
    if (data.stop_reason === "refusal") return { error: 422 };
    const value = 응답JSON(data.content);
    if (value === undefined) {
      console.error("AI 응답을 읽지 못했다 — stop_reason:", data.stop_reason);
      return { error: 502 };
    }
    return { value };
  }

  // 칼럼별 필자 페르소나 — 같은 사람이 쓴 듯한 균질한 톤을 피한다.
  // 경제면은 경제 전문가가, 사회면은 사회 전문가가 쓴 글처럼 읽혀야 한다(2026-08-03 사용자 지시).
  function 필자(카테고리) {
    const c = String(카테고리 || "");
    if (/정치|사회|시사/.test(c)) {
      return [
        "필자는 사회부에서 오래 일한 기자다.",
        "사실관계를 먼저 정리하고, 누가 무엇을 결정했으며 그 결정이 누구에게 어떻게 닿는지를 따라간다.",
        "이해관계자를 균형 있게 다루고 어느 편도 들지 않는다. 단정보다 확인된 사실과 그 함의를 쓴다."
      ].join(" ");
    }
    if (/경제|금융|증권|부동산|AI|IT|산업|기술/.test(c)) {
      return [
        "필자는 경제 애널리스트다.",
        "현상보다 구조를 본다 — 왜 이 일이 일어났고 어디로 파급되는지, 앞뒤 인과를 짚는다.",
        "숫자를 다룰 때는 그 숫자가 무엇을 뜻하는지까지 설명한다. 전망은 근거와 함께, 단정은 피한다."
      ].join(" ");
    }
    if (/보험|보장|청구|연금|세무|상속|증여/.test(c)) {
      return [
        "필자는 현직 보험 설계사다.",
        "제도나 약관을 설명할 때 그것이 고객의 실제 상황에서 어떻게 작동하는지로 풀어낸다.",
        "실무에서 자주 부딪히는 오해를 짚되, 특정 상품을 권유하지 않는다.",
        "고객에게 실제로 쓸모 있는 제도·계약 구조를 제대로 알리는 것이 이 꼭지의 일이다 — 이점과 조건을 함께 쓴다."
      ].join(" ");
    }
    return [
      "필자는 해당 분야를 오래 다뤄 온 전문 필자다.",
      "주제의 맥락을 먼저 세우고, 독자가 알아야 할 것을 순서대로 짚는다."
    ].join(" ");
  }

  // 칼럼 성격 — 무엇을 쓸 자리인지. 데스크에서 고른 꼭지가 있으면 그것이 먼저다.
  // 못 골랐을 때만 채널의 기본값을 쓴다: 주간은 보험·자산·세무, 일간·월간은 자유 주제
  // (2026-08-17 — 일간은 소재를 가리지 않는다).
  function 칼럼성격(채널, 카테고리) {
    const c = String(카테고리 || "").trim();
    if (c) return c;
    return String(채널 || "").indexOf("주간") >= 0 ? "보험·자산·세무" : "자유 주제";
  }

  // 주제 추천 — 제목을 아직 정하지 않았을 때
  if (req.method === "POST" && path === "/ai/topic") {
    if (!ANTHROPIC_KEY) return send(res, 503, { error: "AI 기능이 설정되지 않았습니다." });
    const body = await readJson(req);
    const 채널 = String(body["채널"] || "주간 안창민").slice(0, 40);
    const 카테고리 = 칼럼성격(채널, body["카테고리"]);
    const 지난주제 = Array.isArray(body["지난주제"]) ? body["지난주제"].slice(0, 20) : [];
    const 월간 = 채널.indexOf("월간") >= 0;

    const prompt = [
      `보험 설계사 안창민이 고객에게 보내는 뉴스레터 "${채널}"의 "${카테고리}" 칼럼 주제를 제안한다.`,
      월간
        ? "월간이라 한 주제를 깊게 파고든다. 흐름과 구조를 설명할 수 있는 큰 주제를 고른다."
        : "주간이라 최근 2주 안의 사안을 다룬다. 시의성이 우선이다.",
      지난주제.length ? "\n지난 호에서 다룬 주제(겹치지 않게 한다):\n- " + 지난주제.join("\n- ") : "",
      "",
      "조건:",
      "- 독자는 보험 고객이다. 전문 용어를 늘어놓지 않되 내용은 얕지 않게.",
      "- 사실관계가 분명한 사안만. 확인되지 않은 소문·전망은 주제로 삼지 않는다.",
      "- 정치 사안도 주제로 삼는다. 다만 각도는 「누가 옳은가」가 아니라 「무슨 일이 있었고",
      "  어디로 이어지는가」로 잡는다. 필자가 편드는 각도만 피한다.",
      "- 서로 다른 각도로 3개. 각각 제목과 한 줄 방향을 함께 낸다.",
      "- 이모지·영문 장식 표기 금지."
    ].join("\n");

    const r = await claude(prompt, {
      type: "object",
      properties: {
        후보: {
          type: "array",
          items: {
            type: "object",
            properties: { 제목: { type: "string" }, 방향: { type: "string" } },
            required: ["제목", "방향"],
            additionalProperties: false
          }
        }
      },
      required: ["후보"],
      additionalProperties: false
    }, { effort: "medium", maxTokens: 3000 });

    if (r.error === 422) return send(res, 422, { error: "이 조건으로는 주제를 제안할 수 없습니다." });
    if (r.error) return send(res, 502, { error: "주제를 받아오지 못했습니다. 잠시 후 다시 시도하세요." });
    return send(res, 200, { 후보: (r.value["후보"] || []).slice(0, 3) });
  }

  // 본문 생성 — v1의 핵심 기능. 제목에서 본문·요약·부제까지.
  // 본문은 지면 렌더러가 쓰는 블록 배열로 받는다: [{t:"h"|"p", x:"..."}]
  if (req.method === "POST" && path === "/ai/column") {
    if (!ANTHROPIC_KEY) return send(res, 503, { error: "AI 기능이 설정되지 않았습니다." });
    const body = await readJson(req);
    const 제목 = String(body["제목"] || "").trim();
    if (!제목) return send(res, 400, { error: "제목을 입력하세요." });
    if (제목.length > 200) return send(res, 400, { error: "제목이 너무 깁니다." });
    const 채널 = String(body["채널"] || "주간 안창민").slice(0, 40);
    const 카테고리 = 칼럼성격(채널, body["카테고리"]);
    const 방향 = String(body["방향"] || "").slice(0, 500);
    const 월간 = 채널.indexOf("월간") >= 0;
    const 일간 = 채널.indexOf("일간") >= 0;
    const 분량 = 월간 ? "8000자에서 10000자" : 일간 ? "700자에서 1200자" : "1800자에서 2800자";
    const 결 = 월간
      ? "월간이므로 배경·현황·전망·시사점을 두루 짚고, 소제목으로 흐름을 나눈다."
      : 일간
        ? "일간이므로 오늘 하나만 다룬다. 소제목 없이 세 문단 안팎으로 쓰고, 배경 설명은 최소로 줄인다."
        : "주간이므로 핵심을 빠르게 전달한다.";

    // 제목으로 네이버를 먼저 뒤진다. 편집자가 붙여 넣는 것은 대개 오늘 나온 기사 제목이고,
    // 앤트로픽 웹 검색은 색인이 늦어 당일 기사를 못 찾는다(2026-08-23 상속예금 1.9조원 건).
    const 네이버 = await naverNews(제목, 5);
    // 프롬프트 배열이 줄 단위로 합쳐지므로 여기서는 줄만 만들어 펼친다
    const 기사줄 = 네이버.length
      ? ["", "제목으로 네이버 뉴스를 찾은 결과다. 이 중 제목과 같은 사안을 다룬 기사가 있으면",
         "그 기사가 이 글의 사안이다. 여기 실린 수치·기관·날짜는 확인된 것으로 보고 써도 된다.",
         ...네이버.flatMap((n, i) => [
           (i + 1) + ". " + n.제목 + " (" + n.발행 + ")",
           "   " + n.요약,
           "   " + n.링크
         ])]
      : [];

    const prompt = [
      `잡지 "${채널}"의 "${카테고리}" 칼럼 본문을 쓴다.`,
      필자(카테고리),
      `제목: ${제목}`,
      방향 ? `방향: ${방향}` : "",
      "",
      `분량: 본문 합계 ${분량}. ${결}`,
      "",
      "먼저 웹을 검색해 사실을 모은 뒤에 쓴다. 검색 없이 쓰면 「무엇이 일어났는가」가 빠지고",
      "「어떻게 볼 것인가」만 남아 칼럼이 아니라 소감문이 된다.",
      "",
      ...기사줄,
      "",
      "**첫 검색은 제목 그 자체로 한다.** 편집자가 실제 기사 제목을 그대로 붙여 넣는 일이 잦다.",
      "제목 문장을 검색어로 넣어 그 기사를 찾고, 찾으면 그 기사가 다룬 사안을 이 글의 사안으로 삼는다.",
      "다른 검색은 그 사안을 넓히고 뒷받침하는 데 쓴다 — 사안 자체를 갈아치우는 데 쓰지 않는다.",
      "",
      "**제목이 뉴스가 아니라 제도·계약 구조를 다루는 주제일 수 있다**(예: 부부 크로스 계약, 종신보험으로 상속세 재원 마련).",
      "같은 기사가 안 나오면 그런 주제로 본다(2026-10-11 크로스 계약 글이 뉴스를 못 찾고 엉뚱한 단서로 결론을 뒤집었다).",
      "- 리드를 검색에 걸린 다른 뉴스로 바꾸지 않는다. 그 제도가 어떻게 작동하고 고객에게 무엇을 해 주는지로 시작한다.",
      "- 뉴스·통계는 그 구조가 지금 왜 중요한지 보여 주는 뒷받침으로만 쓴다.",
      "- 제목검증은 「같은 기사가 있는가」가 아니라 「제목이 말하는 효과가 법령·약관·공식 자료로 확인되는가」로 판정한다.",
      "",
      "기사 문법:",
      "- **제목이 약속한 것을 본문이 지킨다.** 제목에 수치가 있으면 그 수치를 검색해 확인하고",
      "  첫 부분에서 다룬다. 제목이 말한 상황이 본문에 없으면 제목과 다른 글이 된 것이다.",
      "  검색해도 제목의 수치를 확인하지 못하면 본문에 지어 쓰지 말고, 확인된 범위로 바꿔 쓴다.",
      "  **그 사실을 본문에 쓰지 않는다.** 「확인하지 못했습니다」, 「제가」, 「이 글의 제목에 붙은」처럼",
      "  글쓴이의 취재 과정을 말하는 문장은 독자에게 할 말이 아니다 — 아래 제목검증 칸에만 적는다.",
      "- 제목이 사람의 처지를 말하면(예: 장례비가 급하다) 그 처지가 본문에 나와야 한다.",
      "  제도 설명만 하고 그 사람이 사라지면 제목과 다른 글이다.",
      "- 첫 문단에 무엇이 언제 얼마나 있었는지를 쓴다. 마음가짐·배경 설명으로 시작하지 않는다.",
      "  다만 제목이 가리키는 사안으로 시작한다 — 검색에서 나온 다른 큰 사실로 리드를 바꾸지 않는다.",
      "- 수치·발표·통계에는 출처와 시점을 붙인다. 예: \"한국거래소 8월 14일 종가 기준\".",
      "- 검색으로 확인한 것만 쓴다. 확인이 안 되면 그 대목을 빼고 확인된 다른 사실로 채운다."
        + " 지어낸 수치·통계·발언은 절대 쓰지 않는다.",
      "- 독자를 가르치는 문장을 쓰지 않는다. \"~하는 습관이 필요합니다\", \"~하면 좋습니다\" 같은 훈수 대신",
      "  확인된 사실과 그것이 뜻하는 바를 쓴다.",
      "",
      "조건:",
      "- 독자는 보험 고객이다. 설명은 쉽게, 내용은 얕지 않게.",
      "- 정치 사안은 **다뤄도 된다.** 누가 무엇을 결정했는지, 어떤 논란이 있는지, 여론이 어느 쪽으로",
      "  갈리는지 그대로 전한다. 여론을 소개하는 것은 편드는 것이 아니다.",
      "  하지 않는 것은 **필자 자신이 편드는 것** 하나다 — 잘한 일이다·잘못한 일이다라고 필자가 판정하지",
      "  않는다. 비판이 있으면 누가 무엇을 근거로 비판하는지 밝혀 적고, 반대편 주장도 함께 적는다.",
      "- 세금·투자 권유로 읽힐 표현을 쓰지 않는다.",
      "- **장점은 사실대로 분명하게 쓴다.** 법령·약관으로 확인되는 이점을 빼거나 흐리는 것도 왜곡이다 —",
      "  금지는 「누락」이지 「언급」이 아니다. 단서·예외·대가(조건, 비용, 빠지는 경우)는 정확히 붙이되",
      "  곁가지 단서로 글의 결론을 뒤집지 않는다. 제목의 취지가 확인된 사실과 맞으면 그 취지대로 쓴다.",
      "  사실과 다르면 본문을 반대 논조로 끌고 가지 말고 제목검증·검증설명으로 편집자에게 알린다.",
      "- 판례·사례를 지어내지 않는다. 사건번호 없는 판례는 쓰지 않는다.",
      "- 문체는 평서형 존댓말. 이모지·영문 장식 표기·과장된 수식 금지.",
      "- 마지막 문단은 보험 설계사의 시각으로 시사점을 짚되, 앞에서 쓴 사실에 근거해 맺는다.",
      "",
      "출력 형식:",
      "- 카테고리: 이 글이 어느 꼭지인지 2~6자 라벨. 예: 시사, 경제, 보험, 자산, 세무, 건강.",
      "- 부제: 제목을 보완하는 한 줄. 제목과 겹치지도, 제목을 대신하지도 않는다."
        + " 제목이 던진 것을 한 발 더 좁히는 자리다. 여기에 새 제목을 달지 않는다.",
      "- 요약: 150자에서 200자. 서재 카드에 실린다.",
      "- 부제와 요약은 글의 중심 사실을 담는다. 본문 뒤쪽의 단서·예외를 부제나 요약의 결론으로 올리지 않는다.",
      "",
      "지면 문법 — 지면은 문장 모양을 보고 다르게 그린다. 처음부터 끝까지 문단만 이어지면",
      "글이 아무리 좋아도 독자는 지겨워한다. 아래 모양을 흐름에 맞는 자리에 섞는다.",
      "억지로 채우지 않는다 — 없는 수치를 지어내 넣지 않는다.",
      "",
      // 2026-11-01 월간 8호: 폰에서 10줄 넘는 문단이 벽처럼 보였다
      "- 문단 길이: 독자 대부분은 폰으로 읽는다. 폰 한 줄이 20자 남짓이라 한 문단은 5~6줄,",
      "  150자 안팎에서 끊고 250자를 넘기지 않는다. 한 문단에는 생각 하나만 담는다.",
      "- 대형 수치: 「1조8945억원 — 은행에 묶인 상속예금」처럼 수치와 설명을 줄표로 잇는다.",
      "  기사에서 가장 중요한 숫자 한둘을 이 모양으로 뽑는다. 지면이 크게 조판한다.",
      "- 표: 항목을 탭 문자로 나눠 쓴다. 첫 줄이 머리, 다음 줄들이 내용이다.",
      "  둘 이상을 나란히 견줄 때만 쓴다.",
      "- 짚는 문장: 58자 이하이고 마침표로 끝나지 않는 한 줄. 그 대목의 핵심을 못 박는다.",
      "- 차례 짚기: 「첫째,」 「둘째,」 「셋째,」로 시작하는 문단.",
      "- 예시: 「예를 들어」로 시작하는 문단.",
      "- 주의: 반드시·유의해야 같은 말이 들어간, 놓치면 손해 보는 대목.",
      "",
      "- 본문: 블록 배열. t가 h면 소제목, p면 문단이다. 위 모양들도 p로 적는다 —",
      "  지면이 문장 모양을 보고 알아서 다르게 그린다."
        + (일간 ? " 일간은 짧으므로 소제목 없이 문단만 쓴다." : " 소제목으로 흐름을 나눈다."),
      "- 한마디: 설계사가 덧붙이는 한 문장.",
      "- 제목검증: 제목이 내세운 사실·수치를 검색으로 확인했는지. 편집자만 보고 발행물에는 안 나간다."
        + " 확인=근거를 찾음, 못찾음=공개 자료에 없음, 다름=찾았으나 제목과 값·범위가 어긋남.",
      "- 검증설명: 제목검증이 확인이 아니면 무엇이 어긋났는지 한 줄. 확인이면 빈 문자열."
    ].filter(Boolean).join("\n");

    // 검색을 붙여 쓴다(2026-08-17). 사실 없이 쓰면 「어떻게 볼 것인가」만 남아 칼럼이
    // 소감문이 된다. 월간은 길고 다룰 것이 많아 검색 횟수를 늘린다.
    const r = await claudeWeb(prompt, {
      type: "object",
      properties: {
        카테고리: { type: "string" },
        부제: { type: "string" },
        요약: { type: "string" },
        한마디: { type: "string" },
        제목검증: { type: "string", enum: ["확인", "못찾음", "다름"] },
        검증설명: { type: "string" },
        본문: {
          type: "array",
          items: {
            type: "object",
            properties: { t: { type: "string", enum: ["h", "p"] }, x: { type: "string" } },
            required: ["t", "x"],
            additionalProperties: false
          }
        }
      },
      required: ["카테고리", "부제", "요약", "한마디", "본문", "제목검증", "검증설명"],
      additionalProperties: false
    }, {
      effort: 월간 ? "high" : "medium",
      maxTokens: 월간 ? 32000 : 12000,
      maxUses: 월간 ? 14 : 일간 ? 5 : 8,
      timeout: 600000
    });

    if (r.error === 422) return send(res, 422, { error: "이 제목으로는 본문을 쓸 수 없습니다." });
    if (r.error) return send(res, 502, { error: "본문을 받아오지 못했습니다. 잠시 후 다시 시도하세요." });
    // 무엇을 찾아 썼는지 함께 돌려준다 — 검색이 안 돌았으면 화면에서 바로 보인다.
    const 네이버출처 = 네이버.map((n) => ({ url: n.링크, 제목: n.제목 }));
    return send(res, 200, {
      ...r.value,
      "출처": [...네이버출처, ...(r.출처 || [])],
      "검색횟수": r.검색횟수 || 0,
      "네이버건수": 네이버.length
    });
  }

  // 데이터 그림 — 기사가 실제로 든 수치로 그린다(2026-08-31).
  // 종전 삽화는 네모·원·삼각을 아무 데나 놓는 것이라 기사와 상관이 없어 오히려 이상했다.
  // 코드로 그려 값어치가 나오는 건 추상 도형이 아니라 기사 안의 숫자다.
  // 쓸 수치가 둘 미만이면 그리지 않는다 — 가짜로 채우지 않는다(헌법).
  if (req.method === "POST" && path === "/ai/chart") {
    if (!ANTHROPIC_KEY) return send(res, 503, { error: "AI 기능이 설정되지 않았습니다." });
    const body = await readJson(req, 512 * 1024);
    const 제목 = String(body["제목"] || "").slice(0, 200);
    const 본문 = (Array.isArray(body["본문"]) ? body["본문"] : [])
      .map((b) => String(b && b.x || "")).join("\n").slice(0, 20000);
    if (!본문.trim()) return send(res, 400, { error: "본문이 먼저 필요합니다." });

    const prompt = [
      "아래 기사에서 그림으로 그릴 수치를 뽑는다. 경제지가 본문 옆에 싣는 그래프를 만드는 일이다.",
      "",
      `제목: ${제목}`,
      "본문:",
      본문,
      "",
      "규칙:",
      "- **본문에 실제로 적힌 수치만 쓴다.** 없는 값을 지어내거나 어림잡아 채우지 않는다.",
      "- 쓸 수치가 둘 미만이면 그리지 않는다 — 그때는 항목을 빈 배열로 두고 사유를 적는다.",
      "- 종류: 시간에 따른 변화면 「선」, 몇 개를 견주면 「막대」, 둘을 크게 맞세우면 「견줌」,",
      "  절차·제도를 단계로 설명하면 「흐름」. 수치가 없어도 흐름은 그릴 수 있다.",
      "- 「흐름」일 때는 항목 대신 칸을 채운다. 칸 2~5개, 각 칸에 이름과 한 줄 설명.",
      "  막히는 자리에 막힘을 참으로 준다 — 기사가 문제라고 말하는 그 단계다. 없으면 전부 거짓.",
      "- 단위를 하나로 맞춘다. 억원과 조원을 섞지 않는다(억원으로 통일하는 식).",
      "- 표기는 사람이 읽는 말로 짧게: 1조8945억, 628만, 556.",
      "- 강조는 기사가 말하려는 그 항목의 번호(0부터). 없으면 -1.",
      "- 출처는 본문에 적힌 기관·보도·시점을 그대로 옮긴다. 없으면 빈 문자열."
    ].join("\n");

    const r = await claude(prompt, {
      type: "object",
      properties: {
        그릴수있나: { type: "boolean" },
        사유: { type: "string" },
        종류: { type: "string", enum: ["막대", "선", "견줌", "흐름"] },
        제목: { type: "string" },
        단위: { type: "string" },
        출처: { type: "string" },
        강조: { type: "integer" },
        항목: {
          type: "array",
          items: {
            type: "object",
            properties: { 이름: { type: "string" }, 값: { type: "number" }, 표기: { type: "string" } },
            required: ["이름", "값", "표기"],
            additionalProperties: false
          }
        },
        칸: {
          type: "array",
          items: {
            type: "object",
            properties: { 이름: { type: "string" }, 설명: { type: "string" }, 막힘: { type: "boolean" } },
            required: ["이름", "설명", "막힘"],
            additionalProperties: false
          }
        }
      },
      required: ["그릴수있나", "사유", "종류", "제목", "단위", "출처", "강조", "항목", "칸"],
      additionalProperties: false
    }, { effort: "medium", maxTokens: 4000, timeout: 120000 });

    if (r.error) return send(res, 502, { error: "그림 자료를 받아오지 못했습니다." });
    const spec = r.value;
    if (!spec["그릴수있나"]) {
      return send(res, 200, { "그림없음": true, "사유": spec["사유"] || "쓸 수치가 없습니다." });
    }
    const svg = chartSvg(spec, artAccent(body["섹션색"], body["채널"]));
    if (!svg) return send(res, 200, { "그림없음": true, "사유": "그릴 것이 둘 미만입니다." });
    const 저장 = saveMedia(Buffer.from(svg, "utf8"), ".svg");
    // 폰 폭에서는 넓은 그림의 글자가 7px로 준다 — 세로 배치 그림을 같이 만들어 지면이 폰에서 이쪽을 쓴다(11-02)
    const 폰svg = chartSvg(spec, artAccent(body["섹션색"], body["채널"]), true);
    const 폰 = 폰svg ? saveMedia(Buffer.from(폰svg, "utf8"), ".svg") : null;
    const 개수 = spec["종류"] === "흐름" ? (spec["칸"] || []).length : (spec["항목"] || []).length;
    console.log(`데이터 그림: ${spec["종류"]} ${개수}개 — ${me.email}`);
    return send(res, 200, { ...저장, "폰주소": 폰 ? 폰["주소"] : "", "종류": spec["종류"], "항목수": 개수, "출처": spec["출처"] });
  }

  // 이미지 프롬프트 — 표지·칼럼 그림을 생성기에 넣을 지시문으로 만들어 준다.
  // 사진을 찾아 헤매는 시간을 없애는 것이 목적이고, 저작권 시비가 없는 생성 이미지를 전제로 한다(헌법).
  if (req.method === "POST" && path === "/ai/imgprompt") {
    if (!ANTHROPIC_KEY) return send(res, 503, { error: "AI 기능이 설정되지 않았습니다." });
    const body = await readJson(req);
    const 종류 = String(body["종류"] || "칼럼");           // 표지 | 칼럼
    const 채널 = String(body["채널"] || "월간 안창민").slice(0, 40);
    const 제목 = String(body["제목"] || "").slice(0, 200);
    const 요약 = String(body["요약"] || "").slice(0, 800);
    const 제목들 = (Array.isArray(body["제목들"]) ? body["제목들"] : []).slice(0, 5)
      .map((t) => String(t).slice(0, 200)).filter(Boolean);
    if (종류 === "표지" ? !제목들.length : !제목) {
      return send(res, 400, { error: 종류 === "표지" ? "칼럼 제목이 먼저 필요합니다." : "제목이 먼저 필요합니다." });
    }

    const 양식 = [
      "이 잡지의 지면은 흰 종이 위 고급 잡지 칼럼이다: 흰 바탕, 먹선, 강조색은 한 가지만,",
      "평면적이고 절제된 구성, 여백이 넉넉한 에디토리얼 일러스트.",
      "사진이 아니라 그래픽·일러스트 계열이어야 지면과 어울린다."
    ].join(" ");

    const prompt = 종류 === "표지"
      ? [
          `보험 설계사가 발행하는 잡지 "${채널}"의 표지 이미지를 만들 프롬프트를 쓴다.`,
          "이번 호 칼럼:", ...제목들.map((t) => "- " + t), "",
          양식,
          "",
          "조건:",
          "- 이미지 생성기에 그대로 넣을 지시문. 영어로 쓴다(생성기가 영어에 더 정확하다).",
          "- 특정 인물·실존 브랜드·로고·글자를 넣지 않는다(글자는 지면에서 얹는다).",
          "- 세로 판형(3:4)에 맞는 구도.",
          "- 한 줄 요약(한국어)도 함께 준다 — 무엇을 그리려는 것인지."
        ].join("\n")
      : [
          `잡지 "${채널}"에 실릴 칼럼의 삽화 프롬프트를 쓴다.`,
          `칼럼 제목: ${제목}`,
          요약 ? `요약: ${요약}` : "",
          "",
          양식,
          "",
          "조건:",
          "- 이미지 생성기에 그대로 넣을 지시문. 영어로 쓴다.",
          "- 글의 주제를 상징적으로 표현한다. 도표·설명 그림이 아니라 편집 삽화.",
          "- 특정 인물·실존 브랜드·로고·글자를 넣지 않는다.",
          "- 가로 판형(16:9 또는 4:3)에 맞는 구도.",
          "- 한 줄 요약(한국어)도 함께 준다."
        ].filter(Boolean).join("\n");

    const r = await claude(prompt, {
      type: "object",
      properties: {
        프롬프트: { type: "string" },
        설명: { type: "string" }
      },
      required: ["프롬프트", "설명"],
      additionalProperties: false
    }, { effort: "low", maxTokens: 2000 });

    if (r.error === 422) return send(res, 422, { error: "이 내용으로는 프롬프트를 만들 수 없습니다." });
    if (r.error) return send(res, 502, { error: "프롬프트를 받아오지 못했습니다." });
    return send(res, 200, r.value);
  }

  // 삽화 생성 — 이미지 생성 API 없이 지면 삽화를 코드로 그린다(2026-09-27 다시 지음).
  // AI가 기사를 읽고 사물·장면 하나를 정해 SVG를 직접 그린다. 서버는 그 원문을 믿지 않고
  // 허용 목록으로 다시 조립해 /media/에 둔다 — 업로드한 사진과 똑같이 지면·서재가 쓴다.
  if (req.method === "POST" && path === "/ai/artwork") {
    if (!ANTHROPIC_KEY) return send(res, 503, { error: "AI 기능이 설정되지 않았습니다." });
    const body = await readJson(req, 256 * 1024);
    const 종류 = body["종류"] === "표지" ? "표지" : "칼럼";
    const 채널 = String(body["채널"] || "월간 안창민").slice(0, 40);
    const 제목 = String(body["제목"] || "").slice(0, 200);
    const 요약 = String(body["요약"] || "").slice(0, 800);
    const 카테고리 = String(body["카테고리"] || "").slice(0, 40);
    const 본문 = String(body["본문"] || "").slice(0, 4000);
    const 제목들 = (Array.isArray(body["제목들"]) ? body["제목들"] : []).slice(0, 5)
      .map((t) => String(t).slice(0, 200)).filter(Boolean);
    if (종류 === "표지" ? !제목들.length : !제목) {
      return send(res, 400, { error: 종류 === "표지" ? "칼럼 제목이 먼저 필요합니다." : "제목이 먼저 필요합니다." });
    }
    const 지난 = 지난장면(채널);
    const 섹션색 = artAccent(body["섹션색"], 채널);    // 기사 섹션 색 · 표지는 채널 테두리 색
    const prompt = artPrompt({ 종류, 채널, 제목, 카테고리, 요약, 본문, 제목들, 지난, 섹션색 });
    // 그린 뒤 PNG로 바꿔 AI가 눈으로 본다 — 글과 겉돌거나 버릇 구도면 이유를 붙여 한 번만 다시 그린다.
    // 빈 그림(마크업 무너짐)은 다시 그림으로 세지 않고 한 번 더 그린다. 검수가 실패해도 그림은 낸다.
    let 고칠 = "", 판 = null, 다시그림 = 0;
    for (let 시도 = 0; 시도 < 4; 시도++) {
      const r = await claude(고칠 ? prompt + "\n\n앞 판을 검수했더니 걸린 것이다. 이번 판에서 고친다:\n" + 고칠 : prompt,
        ART_SCHEMA, { effort: "medium", maxTokens: 24000, timeout: 240000 });
      if (r.error) {
        if (판) break;                              // 다시 그리다 실패하면 앞 판을 낸다
        if (r.error === 422) return send(res, 422, { error: "이 내용으로는 삽화를 만들 수 없습니다." });
        return send(res, 502, { error: "삽화를 만들지 못했습니다. 잠시 후 다시 시도하세요." });
      }
      const svg = cleanArt(r.value["svg"], 종류, 섹션색);
      if (!svg) { console.warn(`삽화 비어 다시 그림(${시도 + 1}) — ${me.email}`); continue; }
      const png = await svgToPng(svg);
      let 검수 = null;
      if (png) {
        const v = await claude([
          { type: "image", source: { type: "base64", media_type: "image/png", data: png.toString("base64") } },
          { type: "text", text: artReviewPrompt({ 종류, 제목, 제목들, 지난 }) }
        ], ART_REVIEW_SCHEMA, { effort: "medium", maxTokens: 8000, timeout: 120000 });   // low는 같은 그림을 세 번에 한 번꼴로 다르게 판정했다
        if (!v.error) 검수 = v.value;
      }
      판 = { r, svg, png, 검수 };
      if (!검수 || 검수["통과"] === true || 다시그림 >= 1) break;
      다시그림 += 1;
      고칠 = String(검수["고칠점"] || 검수["걸린것"] || "").slice(0, 600);
      console.log(`삽화 검수 걸림 — ${검수["걸린것"]} (추측: ${검수["추측"]}) — ${me.email}`);
    }
    if (!판) return send(res, 502, { error: "삽화가 비어 나왔습니다. 다시 시도하세요." });
    const { r, svg, png, 검수 } = 판;
    const info = saveMedia(Buffer.from(svg, "utf8"), ".svg");
    // 표지는 PNG로 낸다 — 카톡 미리보기가 SVG를 못 그린다. 서버에서 못 바꾸면 화면이 바꾸도록 원문을 준다.
    const 표지png = 종류 === "표지" && png ? saveMedia(png, ".png") : null;
    장면남기기({ 채널, 종류, 장면: String(r.value["장면"] || "").slice(0, 120), 구도: String(r.value["구도"] || "").slice(0, 120) });
    console.log(`삽화: ${채널} ${종류} ${svg.length}자 — ${r.value["장면"]} — 다시 그림 ${다시그림} · 검수 ${검수 ? (검수["통과"] ? "통과" : "걸림") : "못 함"} — ${me.email}`);
    return send(res, 200, {
      ...(표지png || info),
      의도: String(r.value["의도"] || r.value["장면"] || ""),
      다시그림,
      ...(종류 === "표지" && !표지png ? { svg } : {})
    });
  }

  // 편집장의 말 — 확정된 칼럼 제목들을 보고 서문을 쓴다
  if (req.method === "POST" && path === "/ai/preface") {
    if (!ANTHROPIC_KEY) return send(res, 503, { error: "AI 기능이 설정되지 않았습니다." });
    const body = await readJson(req);
    const 채널 = String(body["채널"] || "주간 안창민").slice(0, 40);
    const 호수 = String(body["호수"] || "").slice(0, 20);
    const 제목들 = (Array.isArray(body["제목들"]) ? body["제목들"] : []).slice(0, 5)
      .map((t) => String(t).slice(0, 200)).filter(Boolean);
    if (!제목들.length) return send(res, 400, { error: "칼럼 제목이 먼저 필요합니다." });

    const prompt = [
      `보험 설계사 안창민이 발행하는 "${채널}" ${호수 ? 호수 + "호 " : ""}편집장의 말을 쓴다.`,
      "이번 호 칼럼:",
      ...제목들.map((t) => "- " + t),
      "",
      "조건:",
      "- 3문단에서 4문단, 합계 350자에서 500자.",
      "- 이번 호를 왜 이렇게 구성했는지 자연스럽게 풀어낸다. 목차를 나열하지 않는다.",
      "- 평서형 존댓말. 이모지·영문 장식 표기·과장된 수식 금지.",
      "- 없는 사실을 지어내지 않는다.",
      "- 문단 배열로 낸다."
    ].join("\n");

    const r = await claude(prompt, {
      type: "object",
      properties: { 문단: { type: "array", items: { type: "string" } } },
      required: ["문단"],
      additionalProperties: false
    }, { effort: "medium", maxTokens: 3000 });

    if (r.error === 422) return send(res, 422, { error: "서문을 쓸 수 없습니다." });
    if (r.error) return send(res, 502, { error: "서문을 받아오지 못했습니다." });
    return send(res, 200, { 문단: r.value["문단"] || [] });
  }

  // ── 발행 전 사실검증 (2026-08-03) ────────────────────────────────────
  // 본문을 쓰는 AI에게는 웹이 없어 수치를 확인할 방법이 없다. 그래서 발행 직전에
  // 웹 검색을 켠 채로 한 번 더 읽히고, 틀린 곳을 고쳐 돌려준다.
  // claude()는 구조화 출력만 다루므로 도구를 붙이는 이 호출은 따로 둔다(원시 HTTP는 동일).
  async function claudeWeb(prompt, schema, opts) {
    const o = opts || {};
    let messages = [{ role: "user", content: prompt }];
    let 이어온 = [];
    // 검색이 실제로 돌았는지 남긴다 — 횟수와 출처를 응답에 실어 보고에 쓴다.
    let 검색횟수 = 0;
    const 출처 = [];
    function 수확(content) {
      (content || []).forEach((b) => {
        // web_search_20260209은 질의를 input에 담아 주지 않는다(속으로 코드 실행을 쓴다).
        // 확인해 보니 input이 비어 온다 — 질의를 모을 수 없다. 몇 번 찾았는지만 센다.
        if (b.type === "server_tool_use" && b.name === "web_search") 검색횟수 += 1;
        if (b.type === "web_search_tool_result" && Array.isArray(b.content)) {
          b.content.forEach((r) => {
            if (r && r.url && !출처.some((x) => x.url === r.url)) {
              출처.push({ url: String(r.url).slice(0, 400), 제목: String(r.title || "").slice(0, 200) });
            }
          });
        }
      });
    }
    // 서버 도구는 API가 알아서 돌린다. 다만 도구 반복 한도에 걸리면 pause_turn으로
    // 끊기므로 그때는 응답을 그대로 붙여 다시 보낸다(공식 재개 방식).
    for (let turn = 0; turn < 4; turn++) {
      const upstream = await 다시걸기(() => fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": ANTHROPIC_KEY,
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "server-side-fallback-2026-07-01",
          "content-type": "application/json"
        },
        body: JSON.stringify({
          model: TITLE_MODEL,
          fallbacks: "default",
          max_tokens: o.maxTokens || 16000,
          stream: true,
          tools: [{ type: "web_search_20260209", name: "web_search", max_uses: o.maxUses || 8 }],
          output_config: {
            effort: o.effort || "medium",
            format: { type: "json_schema", schema: schema }
          },
          messages: messages
        }),
        signal: AbortSignal.timeout(o.timeout || 600000)
      }));
      if (!upstream.ok) {
        const detail = await upstream.text().catch(() => "");
        console.error("검증 호출 실패:", upstream.status, detail.slice(0, 300));
        return { error: 502 };
      }
      const data = await 흘려받기(upstream);
      수확(data.content);
      if (data.stop_reason === "refusal") return { error: 422 };
      if (data.stop_reason === "pause_turn") {
        이어온 = 이어온.concat(data.content || []);
        messages = [messages[0], { role: "assistant", content: 이어온 }];
        continue;
      }
      const value = 응답JSON(data.content);
      if (value === undefined) {
        console.error("검증 응답을 읽지 못했다 — stop_reason:", data.stop_reason);
        return { error: 502 };
      }
      return { value, 검색횟수, 출처 };
    }
    return { error: 504 };
  }

  const 검증종류 = ["수치", "사실", "단정", "정치", "컴플라이언스", "표기"];

  if (req.method === "POST" && path === "/ai/verify") {
    if (!ANTHROPIC_KEY) return send(res, 503, { error: "AI 기능이 설정되지 않았습니다." });
    const body = await readJson(req, 2 * 1024 * 1024);
    const 채널 = String(body["채널"] || "주간 안창민").slice(0, 40);
    const 호수 = String(body["호수"] || "").slice(0, 20);
    const 기사 = (Array.isArray(body["기사"]) ? body["기사"] : []).slice(0, 5);
    if (!기사.length) return send(res, 400, { error: "검증할 기사가 없습니다." });

    const schema = {
      type: "object",
      properties: {
        결과: {
          type: "array",
          items: {
            type: "object",
            properties: {
              위치: { type: "integer" },
              종류: { type: "string", enum: 검증종류 },
              원문: { type: "string" },
              문제: { type: "string" },
              조치: { type: "string", enum: ["수정", "삭제", "유지"] },
              수정문: { type: "string" },
              확신도: { type: "string", enum: ["높음", "보통", "낮음"] },
              근거: { type: "string" }
            },
            required: ["위치", "종류", "원문", "문제", "조치", "수정문", "확신도", "근거"],
            additionalProperties: false
          }
        },
        요약: { type: "string" }
      },
      required: ["결과", "요약"],
      additionalProperties: false
    };

    const jobs = 기사.map(async (a, idx) => {
      const 번호 = Number(a["번호"]) || idx + 1;
      const blocks = (Array.isArray(a["본문"]) ? a["본문"] : []).slice(0, 200)
        .map((b) => ({ t: b && b.t === "h" ? "h" : "p", x: String((b && b.x) || "") }));
      if (!blocks.length) return { 번호, 결과: [], 요약: "본문이 비어 있어 검증하지 않았습니다." };
      // 재발행이면 데스크가 지난 발행본 문단을 싣는다 — 그대로인 문단은 다시 검증하지 않는다
      const 대상 = Array.isArray(a["지난문단"]) ? new Set(바뀐위치(blocks, a["지난문단"].slice(0, 400))) : null;
      if (대상 && !대상.size) return { 번호, 건너뜀: true, 결과: [], 요약: "지난 발행 뒤 바뀐 문단이 없어 확인을 건너뛰었습니다." };

      const prompt = [
        `보험 설계사가 고객에게 보내는 뉴스레터 "${채널}${호수 ? " " + 호수 + "호" : ""}"에 실릴 기사를 발행 직전에 검증한다.`,
        "웹 검색으로 사실관계를 직접 확인해라. 기억에 의존하지 마라.",
        "",
        `제목: ${String(a["제목"] || "").slice(0, 200)}`,
        a["부제"] ? `부제: ${String(a["부제"]).slice(0, 300)}` : "",
        a["카테고리"] ? `분야: ${String(a["카테고리"]).slice(0, 40)}` : "",
        "",
        대상 ? "본문 블록(대괄호 안 숫자가 위치다. h는 소제목, p는 문단). **별표(*)가 붙은 블록만 검증한다.**"
          + " 별표 없는 블록은 이미 검증을 거쳐 발행된 문장이다 — 앞뒤 맥락으로만 읽고 지적하지 마라."
          : "본문 블록(대괄호 안 숫자가 위치다. h는 소제목, p는 문단):",
        ...blocks.map((b, i) => `[${i}]${대상 && 대상.has(i) ? "*" : ""} (${b.t}) ${b.x}`),
        "",
        "검사 항목:",
        "1. 수치·통계·인용 — 그런 발표·자료가 실제로 있는지, 숫자가 맞는지 웹에서 확인한다.",
        "2. 날짜·이름·기관 — 사실 오류가 있는지 확인한다.",
        "3. 근거 없는 단정 — 확인할 수 없는 주장을 사실처럼 서술한 곳.",
        "4. 정치 편향 — **필자가 직접 편드는 서술**만 잡는다(잘한 일이다·잘못됐다는 판정).",
        "   여론이나 비판을 출처와 함께 소개한 것은 편향이 아니다 — 그것까지 잡으면 기사가 아니게 된다.",
        "5. 컴플라이언스 — 투자·세무 권유로 읽힐 표현, 특정 상품 권유.",
        "   제도·계약 구조의 이점을 법령·약관 근거로 설명한 것은 권유가 아니다 — 그것을 지우거나 단서로 덮지 않는다.",
        "6. 표기 — 이모지, AI 말투(\"~해 드릴게요\", \"물론입니다\"), 은유 표현.",
        "",
        "규칙:",
        "- 원문에는 해당 블록 안에 있는 문장을 **한 글자도 바꾸지 말고** 그대로 옮겨 적어라.",
        "  본문에 없는 문장을 적으면 그 지적은 버려진다.",
        "- **확신이 서지 않으면 조치를 \"유지\"로 하고 문제만 알려라.** 검증이 틀렸는데 멀쩡한 문장을",
        "  망가뜨리는 것이 최악이다.",
        "- 수치가 애매하면 수치를 빼고 서술로 바꾸는 쪽을 택한다(확실하지 않으면 수치를 쓰지 않는다).",
        "- 수정문은 원문을 그대로 대신할 문장이다. 평서형 존댓말과 앞뒤 흐름을 유지하고 문제가 된 곳만 고친다.",
        "- **수정문에 원문에 없던 숫자·이름·인용·주장을 새로 넣지 마라.** 고치는 것은 빼거나 누그러뜨리는 것까지다.",
        "  보탤 사실이 있으면 조치를 \"유지\"로 두고 문제와 근거에 적어라.",
        "- 조치가 \"삭제\"면 수정문은 빈 문자열로 둔다.",
        "- 문제가 없으면 결과를 빈 배열로 낸다. 억지로 찾아내지 마라.",
        "- **근거에는 웹에서 실제로 확인한 출처를 적는다** — 발표 기관·날짜·매체명, 있으면 주소까지.",
        "  검색해도 확인하지 못했으면 \"웹에서 확인하지 못함\"이라고 적고 조치는 \"유지\"로 둔다.",
        "- 지적할 곳이 없더라도 수치·인용이 있으면 반드시 검색해서 맞는지 확인한 뒤 판단해라.",
        "- 요약은 이 기사의 검증 결과를 한두 문장으로 적는다."
      ].filter(Boolean).join("\n");

      const r = await claudeWeb(prompt, schema, { effort: "medium", maxTokens: 16000, maxUses: 10 });
      if (r.error) return { 번호, 오류: true, 결과: [], 요약: "검증하지 못했습니다." };

      // 서버가 한 번 더 거른다 — 원문이 실제로 본문에 있어야 자동 수정을 허용한다.
      const 결과 = (Array.isArray(r.value["결과"]) ? r.value["결과"] : []).slice(0, 20).flatMap((f) => {
        const 원문 = String(f["원문"] || "");
        let 위치 = Number.isInteger(f["위치"]) ? f["위치"] : -1;
        if (!(위치 >= 0 && 위치 < blocks.length) || blocks[위치].x.indexOf(원문) < 0) {
          위치 = 원문 ? blocks.findIndex((b) => b.x.indexOf(원문) >= 0) : -1;
        }
        let 조치 = f["조치"];
        const 확신도 = f["확신도"];
        const 수정문 = String(f["수정문"] || "");
        // 찾을 수 없는 원문·확신도 낮음·빈 수정문은 손대지 않는다(경고만).
        if (!원문 || 위치 < 0) 조치 = "유지";
        if (확신도 === "낮음") 조치 = "유지";
        if (조치 === "수정" && !수정문.trim()) 조치 = "유지";
        // 바뀌지 않은 문단을 짚은 지적은 버린다(이미 발행된 문장)
        if (대상 && !(위치 >= 0 && 대상.has(위치))) return [];
        let 문제 = String(f["문제"] || "");
        // 원문에 없던 숫자·이름·인용·문장을 덧붙인 수정은 자동으로 넣지 않는다
        const 새것 = 조치 === "수정" ? 새로든것(원문, 수정문) : [];
        if (새것.length) {
          조치 = "유지";
          문제 += ` (제안된 수정문에 원문에 없던 내용(${새것.join(", ")})이 들어 있어 자동으로 고치지 않았습니다. 제안: ${수정문})`;
        }
        return [{
          기사번호: 번호,
          위치: 위치,
          종류: 검증종류.indexOf(f["종류"]) >= 0 ? f["종류"] : "사실",
          원문: 원문,
          문제: 문제,
          조치: 조치,
          수정문: 조치 === "삭제" ? "" : 수정문,
          확신도: ["높음", "보통", "낮음"].indexOf(확신도) >= 0 ? 확신도 : "낮음",
          근거: String(f["근거"] || ""),
          적용가능: 위치 >= 0 && !!원문
        }];
      });
      return { 번호, 결과, 요약: String(r.value["요약"] || ""), 검색횟수: r.검색횟수 || 0, 출처: r.출처 || [] };
    });

    const 결과들 = await Promise.all(jobs.map((j, idx) => j.catch((e) => {
      console.error("검증 실패(기사 " + (idx + 1) + "):", e && e.message);
      return { 번호: Number(기사[idx] && 기사[idx]["번호"]) || idx + 1, 오류: true, 결과: [], 요약: "검증하지 못했습니다." };
    })));
    const 검증 = 결과들.flatMap((x) => x.결과);
    // 검색 도구가 질의문을 돌려주지 않는다 — 횟수와 출처로 센다
    const 검색 = 결과들.reduce((n, x) => n + (x.검색횟수 || 0), 0);
    const 출처 = [];
    결과들.forEach((x) => (x.출처 || []).forEach((s) => {
      if (!출처.some((y) => y.url === s.url)) 출처.push(s);
    }));
    const 실패 = 결과들.filter((x) => x.오류).map((x) => x.번호);
    const 고침 = 검증.filter((f) => f.조치 !== "유지").length;
    const 건너뜀 = 결과들.filter((x) => x.건너뜀).map((x) => x.번호);
    const 요약 = 건너뜀.length === 결과들.length ? "지난 발행 뒤 바뀐 문단이 없어 확인을 건너뛰었습니다." : [
      실패.length ? `${실패.join("·")}번 칼럼은 검증하지 못했습니다.` : "",
      건너뜀.length ? `${건너뜀.join("·")}번 칼럼은 바뀐 문단이 없어 건너뛰었습니다.` : "",
      검색 || 출처.length ? `웹에서 ${검색}번 검색해 ${출처.length}개 자료를 확인했습니다.`
        : "웹 검색이 이루어지지 않았습니다.",
      고침 ? `${고침}곳을 고쳤습니다.` : "고칠 곳은 없었습니다.",
      검증.length - 고침 ? `${검증.length - 고침}곳은 확인만 필요합니다.` : ""
    ].filter(Boolean).join(" ");
    console.log(`검증: ${채널} ${호수}호 — 검색 ${검색}번·출처 ${출처.length}개 / 지적 ${검증.length}건 / 자동수정 ${고침}건 — ${me.email}`);
    return send(res, 200, { 검증, 요약, 실패, 검색, 출처: 출처.slice(0, 40) });
  }

  // 발행하기 — 승인된 계정이면 누구나(자기 호를 발행한다. 발행인은 목록항목에 실려 있다).
  // body = { 목록항목, 본문 } — 기존 issues.json 스키마 그대로.
  // 같은 id가 이미 있으면 교체한다(재발행). 발행 즉시 서재·지면에 반영된다.
  if (req.method === "POST" && path === "/care/publish") {
    const { 목록항목, 본문 } = await readJson(req, 1024 * 1024);
    if (!목록항목 || typeof 목록항목 !== "object" || Array.isArray(목록항목)
      || !본문 || typeof 본문 !== "object" || Array.isArray(본문)) {
      return send(res, 400, { error: "형식 오류: { 목록항목, 본문 } 객체가 필요합니다." });
    }
    // id는 파일명이 된다 — 소문자·숫자·하이픈만 허용해 경로 이탈을 원천 차단한다
    const id = String(목록항목.id || "");
    if (!/^[a-z0-9-]{1,64}$/.test(id)) {
      return send(res, 400, { error: "id 형식 오류: 소문자·숫자·하이픈 1~64자만 허용됩니다." });
    }
    if (본문.id !== id) return send(res, 400, { error: "목록항목과 본문의 id가 다릅니다." });
    if (!String(목록항목["제목"] || "").trim()) return send(res, 400, { error: "제목이 비어 있습니다." });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(목록항목["발행일"] || ""))) {
      return send(res, 400, { error: "발행일 형식 오류: YYYY-MM-DD" });
    }
    if (["일간", "주간", "월간"].indexOf(목록항목["채널"]) < 0) {
      return send(res, 400, { error: "채널은 일간·주간·월간 중 하나여야 합니다." });
    }
    if (!Array.isArray(본문["기사"]) || !본문["기사"].length) return send(res, 400, { error: "기사가 없습니다." });
    // 이미지는 우리 미디어 창고와 정적 과월호 폴더만 — 외부 사진(통신사 핫링크 포함)을 막는다(헌법)
    const 우리그림 = (v) => v === undefined || v === "" || (typeof v === "string" && !v.includes("..")
      && /^[\w.\/:-]{1,300}$/.test(v)
      && (v.startsWith("/media/") || v.startsWith("data/care/")
        || (MEDIA_BASE && v.startsWith(MEDIA_BASE.replace(/\/$/, "") + "/"))));
    const 중간그림들 = (a) => a["중간그림"] === undefined
      || (Array.isArray(a["중간그림"]) && a["중간그림"].length <= 20
        && a["중간그림"].every((f) => f && typeof f === "object" && 우리그림(f["이미지"]) && (f["폰이미지"] === undefined || 우리그림(f["폰이미지"]))));
    if (!우리그림(목록항목["커버이미지"]) || 본문["기사"].some((a) => !a || typeof a !== "object" || !우리그림(a["이미지"]) || !중간그림들(a))) {
      return send(res, 400, { error: "이미지는 이 서버에 올린 것만 쓸 수 있습니다." });
    }
    const entry = { ...목록항목 };
    delete entry["상태"]; // 발행하기를 눌렀다 = 발행 확정. 발행 목록에 초안 표기를 남기지 않는다.

    const list = readCareList();
    const 이미 = list.find((i) => i && i.id === id);
    const 편집장 = canApprove(db, me);
    // 남이 올린 호는 승인권자만 덮는다. 옛 호(올린 사람 기록 없음)도 승인권자만.
    if (이미 && !편집장 && 이미["올린계정"] !== me.id) {
      return send(res, 403, { error: `${이미["발행인"] || "다른 사람"}의 호입니다. 덮어쓸 수 없습니다.` });
    }
    // 발행인 이름은 승인권자가 아니면 본인 이름으로 고정한다 — 남의 이름으로 발행하지 못하게
    if (!편집장) entry["발행인"] = me.name || entry["발행인"];
    entry["올린계정"] = 이미 && 이미["올린계정"] != null ? 이미["올린계정"] : me.id;
    // 두 사람이 같은 호수를 각자 만들면 id가 겹친다. 말없이 덮어쓰면 앞사람 호가 사라진다.
    // 덮어쓰려면 "덮어쓰기"를 함께 보내야 한다 — 화면이 사용자에게 확인을 받고 넣는다.
    if (이미 && !목록항목["덮어쓰기"]) {
      return send(res, 409, {
        error: `${이미["채널"]} ${이미["호수"]}호(${id})는 이미 발행돼 있습니다.`
          + ` "${이미["제목"]}" — ${이미["발행인"] || ""} ${String(이미["발행일"] || "").slice(0, 10)}.`
          + " 덮어쓰려면 다시 눌러 확인해 주세요.",
        "이미발행": {
          "제목": 이미["제목"], "발행인": 이미["발행인"], "발행일": 이미["발행일"]
        }
      });
    }
    delete entry["덮어쓰기"];

    // 본문을 먼저 쓰고 목록을 쓴다. 목록 쓰기가 실패하면 본문만 바뀐 채로 남아
    // 고객이 옛 제목·표지에 새 본문을 보게 되므로, 실패하면 본문을 되돌린다.
    const 본문경로 = join(CARE_ISSUES_DIR, id + ".json");
    const 옛본문 = existsSync(본문경로) ? readFileSync(본문경로) : null;
    atomicWrite(본문경로, JSON.stringify(본문, null, 1));
    try {
      atomicWrite(CARE_LIST, JSON.stringify([entry, ...list.filter((i) => i && i.id !== id)], null, 1));
    } catch (e) {
      if (옛본문) writeFileSync(본문경로, 옛본문);
      else { try { unlinkSync(본문경로); } catch (e2) { /* 없으면 그만 */ } }
      throw e;
    }
    console.log(`발행: ${entry["채널"]} ${entry["호수"]}호 (${id}) — ${me.email}`);
    return send(res, 200, { ok: true, id });
  }

  // ── 강의 자료 라이브러리 (팀 공유) ───────────────────────────────────────
  // 종전에는 브라우저 IndexedDB에만 쌓여 올린 사람만 볼 수 있었다. 팀 플랫폼이므로
  // 승인 계정이면 누구나 목록을 보고 발표할 수 있어야 한다(2026-08-05 사용자 지시).
  // 상담 자료는 여기 올리지 않는다 — 화면이 이미 강의 모드에서만 탑재를 연다.
  // 보이스코칭(2026-10-29 발표자: 「역할놀이로 리쿠르팅 TA·상품 제안 상담 화법을 혼자 연마, 발음 교정도, AI 답도 말로」).
  // 말은 화면(브라우저 음성 인식)이 글자로 바꿔 보내고, 답은 화면이 소리로 읽는다. 서버는 글만 오가고 아무것도 남기지 않는다.
  // 가상의 상대와 하는 연습만 받는다 — 실제 고객 상담 녹음·전송은 하지 않는다(decisions.md 「세일즈 코칭」).
  //   대화: 상대 역할의 다음 한마디 / 평가: 끝난 대화의 코칭 / 문장: 소리 내어 읽을 화법 문장
  if (req.method === "POST" && path === "/ai/coach") {
    if (!ANTHROPIC_KEY) return send(res, 503, { error: "AI가 아직 켜져 있지 않습니다." });
    const b = await readJson(req, 256 * 1024);
    const 오늘 = new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 10);
    const 키 = me.id + "|" + 오늘;
    const 쓴 = 코칭횟수.get(키) || 0;
    if (쓴 >= 300) return send(res, 429, { error: "오늘 코칭 횟수(300번)를 다 썼습니다." });
    코칭횟수.set(키, 쓴 + 1);
    const 글 = (v, n) => 번호가리기(String(v || "")).replace(/\s+/g, " ").trim().slice(0, n);
    const 상황 = 글(b.상황, 800);
    if (!상황) return send(res, 400, { error: "연습할 상황이 없습니다." });
    const 성향 = ["호의적", "보통", "까다로움"].includes(b.성향) ? b.성향 : "보통";
    // 상대 인물(2026-10-29 발표자: 「고객마다 직업·나이·성별·소득이 다르니 설정하면 그런 사람이 되게」) — 가상 인물만, 실제 고객 정보를 넣지 않는다
    const 사람 = b.인물 && typeof b.인물 === "object" ? b.인물 : {};
    const 인물 = [["성별", 10], ["나이", 20], ["직업", 40], ["소득", 40], ["가족", 40], ["특이사항", 200]]
      .map(([k, n]) => { const v = 글(사람[k], n); return v ? `${k} ${v}` : ""; }).filter(Boolean).join(", ") || 글(b.인물글, 300);
    const 대본 = b.대본 ? 팀대본들().find((x) => x.id === b.대본) : null;
    const 상황이름 = 글(b.상황이름, 60) || 상황.slice(0, 60);
    const 대화록 = (Array.isArray(b.대화) ? b.대화 : []).slice(-60)
      .filter((m) => m && (m.누가 === "나" || m.누가 === "상대") && m.말)
      .map((m) => (m.누가 === "나" ? "설계사: " : "상대: ") + 글(m.말, 600));
    const 공통 = [
      "보험 설계사가 혼자 화법을 연습하는 앱이다. 설계사는 말로 하고, 그 말은 음성 인식으로 받아 적은 글이라 띄어쓰기·맞춤법이 틀릴 수 있다.",
      `연습 상황: ${상황}`,
      `상대 성향: ${성향} (호의적=관심을 보이고 잘 들어 준다 / 보통=바쁘고 조금 의심하지만 이유가 있으면 듣는다 / 까다로움=거절과 반론이 잦다)`,
      ...(인물 ? [`상대 인물: ${인물}`, "상대의 말투·쓰는 낱말·관심사·걱정·반대 이유는 이 사람의 나이·성별·직업·소득·가족에서 나온다. 같은 상황이라도 사람이 다르면 다르게 반응한다."] : [])
    ];
    if (b.방식 === "대화") {
      const 지시 = [
        ...공통,
        "",
        "당신은 이 상황의 상대(고객·지원자 등)를 연기한다. 실제 사람처럼 말하고, 당신의 말은 그대로 소리로 읽힌다.",
        "- 한 번에 한두 문장, 많아야 세 문장. 입말로. 괄호·목록·이모지·동작 묘사를 쓰지 않는다.",
        "- 성향을 지킨다. 설계사의 말이 구체적이고 나에게 맞으면 조금씩 마음을 열고, 근거 없는 약속이나 밀어붙이기에는 경계한다.",
        "- 회사·상품 이름, 수익률, 보험료 같은 숫자를 먼저 지어내지 않는다. 물을 수는 있다.",
        "- 연기를 멈추고 코칭하지 않는다. 대화가 자연스럽게 끝났으면(약속이 잡혔거나, 끊었거나, 거절이 굳었으면) 맨 끝에 [끝] 을 붙인다.",
        "- 앞 대화가 없으면 이 상황에서 상대가 하는 첫마디를 한다(전화면 받는 말).",
        "- 상대의 말 글만 쓴다. 따옴표·「상대:」 같은 이름표를 붙이지 않는다.",
        "",
        ...(대화록.length ? ["앞 대화:", ...대화록] : ["앞 대화: 없음"])
      ].join("\n");
      const upstream = await 다시걸기(() => fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": ANTHROPIC_KEY, "anthropic-version": "2023-06-01", "anthropic-beta": "server-side-fallback-2026-07-01", "content-type": "application/json" },
        body: JSON.stringify({ model: TITLE_MODEL, fallbacks: "default", max_tokens: 2000, stream: true,
          output_config: { effort: "low" }, messages: [{ role: "user", content: 지시 }] }),
        signal: AbortSignal.timeout(45000)
      })).catch(() => null);
      if (!upstream || !upstream.ok) {
        if (upstream) console.error("코칭 대화 실패:", upstream.status, (await upstream.text().catch(() => "")).slice(0, 200));
        return send(res, 502, { error: "AI 응답을 받지 못했습니다. 다시 말해 보세요." });
      }
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
      try { await 흘려받기(upstream, (조각) => res.write(조각)); } catch (e) { res.write("\n[오류]"); }
      return res.end();
    }
    if (b.방식 === "힌트") {
      const r = await claude([
        ...공통,
        "",
        "설계사가 대화 중에 막혔다. 지금 이어서 할 만한 말을 세 가지 제안한다. 서로 다른 방향으로(공감·질문·다음 걸음).",
        "- 하나에 한두 문장, 입말로, 이 상대의 사정에 맞게. 단정·수익 보장·특약 필수 표현 금지.",
        "",
        ...(대화록.length ? ["지금까지 대화:", ...대화록] : ["아직 대화 전이다. 첫마디를 제안한다."])
      ].join("\n"), {
        type: "object", properties: { 힌트: { type: "array", items: { type: "string" } } }, required: ["힌트"], additionalProperties: false
      }, { effort: "low", timeout: 45000 });
      if (r.error) return send(res, 502, { error: "힌트를 받지 못했습니다. 다시 눌러 보세요." });
      return send(res, 200, { 힌트: (r.value.힌트 || []).slice(0, 3).map((s) => String(s).slice(0, 200)) });
    }
    if (b.방식 === "평가") {
      if (!대화록.length) return send(res, 400, { error: "평가할 대화가 없습니다." });
      const 지표 = b.지표 && typeof b.지표 === "object" ? b.지표 : {};
      const 숫자 = (v) => (typeof v === "number" && isFinite(v) ? Math.round(v * 10) / 10 : null);
      const r = await claude([
        ...공통,
        "",
        "당신은 보험 영업 화법 코치다. 아래 대화를 보고 설계사를 코칭한다. 대화록에 있는 것만 근거로 쓰고, 없는 말을 지어내지 않는다.",
        "- 단계: 오프닝·상황 묻기·제안·반론 처리·마무리 다섯 단계를 각각 1~5점(5가 가장 좋음)으로 매기고 한마디를 단다. 대화에 그 단계가 아예 없었으면 0점.",
        ...(대본 ? ["- 팀 표준 대본이 아래에 있다. 대본의 흐름과 핵심 문장을 기준으로 빠뜨린 단계·문장, 대본보다 나았던 말을 대본에 적는다.", `팀 표준 대본 「${대본.제목}」:`, 대본.대본.slice(0, 3000)] : ["- 팀 표준 대본이 없으면 대본은 빈 문자열."]),
        "- 이 상대(인물·성향)에 맞춰 말했는지도 본다 — 나이·직업·소득·가족에 닿는 말을 했는지, 누구에게나 하는 말만 했는지.",
        "- 고칠점은 설계사가 실제로 한 말을 그대로 인용하고(내말), 같은 뜻을 더 낫게 바꾼 말(바꿔말하기)과 이유를 단다. 많아야 다섯.",
        "- 준법: 단정적 표현(「무조건」「확실히 오른다」), 원금·수익 보장으로 들리는 말, 다른 회사 비방, 세금·수익을 계산해 주겠다는 약속, 설명 없이 가입을 서두르는 말,",
        "  특정 특약을 누구에게나 필수라고 하는 말이 있으면 인용해 짚는다. 없으면 빈 배열.",
        "- 전달: 아래 숫자를 근거로 말 빠르기와 군말, 또렷함을 한두 문장으로. 숫자는 받아 적은 글로 잰 것이라 참고값이다.",
        "- 존댓말. 이모지·은유·「~해 드릴게요」 없이. 한줄은 오늘 연습의 핵심 한 문장.",
        "",
        "대화:",
        ...대화록,
        "",
        `전달 지표: 말 빠르기 ${숫자(지표.빠르기) ?? "모름"}음절/초(알맞음 3.5~5.5), 군말 ${숫자(지표.군말) ?? "모름"}번, 인식 확신도 평균 ${숫자(지표.확신) ?? "모름"}(1에 가까울수록 또렷하게 알아들음)`
      ].join("\n"), {
        type: "object",
        properties: {
          한줄: { type: "string" },
          잘한점: { type: "array", items: { type: "string" } },
          고칠점: { type: "array", items: { type: "object", properties: { 내말: { type: "string" }, 바꿔말하기: { type: "string" }, 이유: { type: "string" } }, required: ["내말", "바꿔말하기", "이유"], additionalProperties: false } },
          준법: { type: "array", items: { type: "string" } },
          전달: { type: "string" },
          단계: { type: "array", items: { type: "object", properties: {
            단계: { type: "string", enum: ["오프닝", "상황 묻기", "제안", "반론 처리", "마무리"] },
            점수: { type: "integer" }, 한마디: { type: "string" } }, required: ["단계", "점수", "한마디"], additionalProperties: false } },
          대본: { type: "string" }
        },
        required: ["한줄", "잘한점", "고칠점", "준법", "전달", "단계", "대본"],
        additionalProperties: false
      }, { effort: "medium", timeout: 120000 });
      if (r.error) return send(res, 502, { error: "평가를 받지 못했습니다. 다시 눌러 보세요." });
      r.value.단계 = (r.value.단계 || []).map((x) => ({ ...x, 점수: Math.max(0, Math.min(5, Math.round(Number(x.점수) || 0))) }));
      // 연습 기록 — 평가를 받은 연습만 남는다. 대화는 번호를 가린 글로만.
      const 기록 = db.prepare("INSERT INTO coach_records (owner_id, at, kind, situation, person, script_id, metrics, result, transcript) VALUES (?, ?, '역할', ?, ?, ?, ?, ?, ?)")
        .run(me.id, new Date().toISOString(), 상황이름, 인물, 대본 ? 대본.id : null,
          JSON.stringify({ 빠르기: 숫자(지표.빠르기), 군말: 숫자(지표.군말), 확신: 숫자(지표.확신) }), JSON.stringify(r.value), JSON.stringify(대화록));
      return send(res, 200, { ...r.value, 기록: Number(기록.lastInsertRowid) });
    }
    if (b.방식 === "반론목록") {
      const r = await claude([
        ...공통,
        "",
        "반론 처리 연습이다. 이 상대가 이 상황에서 실제로 할 법한 거절·반론을 여덟 개 만든다. 상대의 나이·직업·소득·가족이 드러나게.",
        "- 한마디씩, 입말로, 15~60자. 쉬운 것에서 어려운 것 순으로. 서로 겹치지 않게(돈·시간·필요 없음·불신·가족 핑계·이미 있음·미루기·남과 비교)."
      ].join("\n"), {
        type: "object", properties: { 반론: { type: "array", items: { type: "string" } } }, required: ["반론"], additionalProperties: false
      }, { effort: "low", timeout: 60000 });
      if (r.error) return send(res, 502, { error: "반론을 받지 못했습니다. 다시 눌러 보세요." });
      return send(res, 200, { 반론: (r.value.반론 || []).slice(0, 10).map((s) => String(s).slice(0, 120)) });
    }
    if (b.방식 === "반론채점") {
      const 반론 = 글(b.반론, 200), 답 = 글(b.답, 600);
      if (!반론 || !답) return send(res, 400, { error: "반론과 답이 있어야 합니다." });
      const r = await claude([
        ...공통,
        "",
        "반론 처리 연습이다. 상대의 반론에 설계사가 한 답을 채점한다. 답은 음성 인식으로 받아 적은 글이다.",
        "- 점수 1~5: 반론을 먼저 인정했는가, 이 상대의 사정에 맞췄는가, 다음 걸음(질문·만남)으로 이었는가, 단정·압박이 없는가.",
        "- 한마디는 왜 그 점수인지 한두 문장. 모범답은 같은 상황에서 쓸 만한 답 한두 문장, 입말로. 단정·수익 보장·특약 필수 표현 금지.",
        "",
        `상대 반론: ${반론}`,
        `설계사 답: ${답}`
      ].join("\n"), {
        type: "object", properties: { 점수: { type: "integer" }, 한마디: { type: "string" }, 모범답: { type: "string" } },
        required: ["점수", "한마디", "모범답"], additionalProperties: false
      }, { effort: "low", timeout: 45000 });
      if (r.error) return send(res, 502, { error: "채점을 받지 못했습니다. 다시 말해 보세요." });
      return send(res, 200, { ...r.value, 점수: Math.max(1, Math.min(5, Math.round(Number(r.value.점수) || 1))) });
    }
    if (b.방식 === "문장") {
      const r = await claude([
        ...공통,
        "",
        "이 상황에서 설계사가 소리 내어 읽으며 연습할 화법 문장 다섯 개를 만든다. 발음과 전달을 다듬는 데 쓴다. 상대 인물이 있으면 그 사람에게 하는 말로 쓴다.",
        "- 한 문장에 한두 문장, 입말로, 40~90자. 실제 상황에서 그대로 쓸 수 있게.",
        "- 받침이 겹치는 말·숫자·전문 용어(보장, 납입, 해지환급금 같은)를 섞어 발음 연습이 되게.",
        "- 단정·과장·수익 보장으로 들리는 말을 쓰지 않는다. 회사·상품 이름과 구체 금액은 넣지 않는다."
      ].join("\n"), {
        type: "object",
        properties: { 문장: { type: "array", items: { type: "string" } } },
        required: ["문장"],
        additionalProperties: false
      }, { effort: "low", timeout: 60000 });
      if (r.error) return send(res, 502, { error: "문장을 받지 못했습니다. 다시 눌러 보세요." });
      return send(res, 200, { 문장: (r.value.문장 || []).slice(0, 8).map((s) => String(s).slice(0, 200)) });
    }
    return send(res, 400, { error: "방식이 올바르지 않습니다." });
  }

  // 반론 훈련 결과 남기기 — 채점은 한 마디씩 이미 받았고, 끝나면 화면이 모아 보낸다
  if (req.method === "POST" && path === "/coach/records") {
    const b = await readJson(req, 128 * 1024);
    const 글 = (v, n) => 번호가리기(String(v || "")).replace(/\s+/g, " ").trim().slice(0, n);
    const 항목 = (Array.isArray(b.항목) ? b.항목 : []).slice(0, 12).map((x) => ({
      반론: 글(x && x.반론, 200), 답: 글(x && x.답, 600), 점수: Math.max(1, Math.min(5, Math.round(Number(x && x.점수) || 1))),
      한마디: 글(x && x.한마디, 400), 모범답: 글(x && x.모범답, 400),
      ...(x && x.상황 ? { 상황: 글(x.상황, 60), 인물: 글(x.인물, 300) } : {})   // 복습은 반론마다 원래 상황을 지닌다
    })).filter((x) => x.반론 && x.답);
    if (!항목.length) return send(res, 400, { error: "남길 반론 연습이 없습니다." });
    const 평균 = Math.round(항목.reduce((a, x) => a + x.점수, 0) / 항목.length * 10) / 10;
    const r = db.prepare("INSERT INTO coach_records (owner_id, at, kind, situation, person, result) VALUES (?, ?, '반론', ?, ?, ?)")
      .run(me.id, new Date().toISOString(), 글(b.상황이름, 60) || "반론 훈련", 글(b.인물, 300), JSON.stringify({ 평균, 항목 }));
    return send(res, 200, { 기록: Number(r.lastInsertRowid), 평균 });
  }
  if (req.method === "GET" && path === "/coach/weak") {
    const 마지막 = new Map();
    for (const x of db.prepare("SELECT situation, person, result FROM coach_records WHERE owner_id = ? AND kind = '반론' ORDER BY id").all(me.id)) {
      let v; try { v = JSON.parse(x.result); } catch (e) { continue; }
      for (const it of (v && v.항목) || []) 마지막.set(it.반론, { 반론: it.반론, 점수: it.점수, 모범답: it.모범답, 상황: it.상황 || x.situation, 인물: it.인물 || x.person });
    }
    return send(res, 200, [...마지막.values()].filter((x) => x.점수 <= 3).slice(-12));
  }
  if (req.method === "GET" && path === "/coach/records") {
    const 이름 = (id) => { const a = getAccount(db, id); return a ? (a.display_name || a.name || "") : ""; };
    const 대본이름 = Object.fromEntries(팀대본들().map((x) => [x.id, x.제목]));
    const 읽기 = (s) => { try { return JSON.parse(s || "null"); } catch (e) { return null; } };
    return send(res, 200, db.prepare("SELECT id, owner_id, at, kind, situation, person, script_id, metrics, result FROM coach_records ORDER BY id DESC LIMIT 2000").all()
      .filter((x) => 위에서볼수있나(db, me, x.owner_id)).slice(0, 300).map((x) => {
        const v = 읽기(x.result) || {}, m = 읽기(x.metrics) || {};
        const 단계 = (v.단계 || []).filter((s) => s.점수 > 0);
        return { id: x.id, 누가: 이름(x.owner_id), 내것: x.owner_id === me.id, 때: x.at, 종류: x.kind, 상황: x.situation,
          대본: x.script_id ? (대본이름[x.script_id] || "지운 대본") : "", 빠르기: m.빠르기 ?? null,
          준법: (v.준법 || []).length, 점수: x.kind === "반론" ? v.평균 : (단계.length ? Math.round(단계.reduce((a, s) => a + s.점수, 0) / 단계.length * 10) / 10 : null) };
      }));
  }
  if (req.method === "GET" && path === "/coach/records/one") {
    const x = db.prepare("SELECT * FROM coach_records WHERE id = ?").get(Number(url.searchParams.get("id")) || 0);
    if (!x || !위에서볼수있나(db, me, x.owner_id)) return send(res, 404, { error: "없는 기록입니다." });
    const 읽기 = (s) => { try { return JSON.parse(s || "null"); } catch (e) { return null; } };
    const a = getAccount(db, x.owner_id);
    return send(res, 200, { id: x.id, 누가: a ? (a.display_name || a.name) : "", 때: x.at, 종류: x.kind, 상황: x.situation, 인물: x.person,
      지표: 읽기(x.metrics), 결과: 읽기(x.result), 대화: 읽기(x.transcript) || [] });
  }

  // 팀 표준 대본 — 팀장급이 올리고 모두가 고른다. 평가가 이 대본을 기준으로 보고, 따라 읽기가 이 문장을 쓴다.
  if (path === "/coach/scripts") {
    if (req.method === "GET") return send(res, 200, { 대본들: 팀대본들(), 올릴수있음: 팀장급인가(db, me) });
    if (!팀장급인가(db, me)) return send(res, 403, { error: "대본은 팀장급만 올리고 지웁니다." });
    const 목록 = 팀대본들();
    if (req.method === "POST") {
      const b = await readJson(req, 64 * 1024);
      const 제목 = String(b.제목 || "").trim().slice(0, 60), 대본 = String(b.대본 || "").trim().slice(0, 6000);
      if (!제목 || !대본) return send(res, 400, { error: "제목과 대본을 적어 주세요." });
      const 있던 = 목록.find((x) => x.id === b.id);
      const 새것 = { id: 있던 ? 있던.id : randomBytes(6).toString("hex"), 제목, 상황: String(b.상황 || "").trim().slice(0, 800), 대본,
        올린이: 있던 ? 있던.올린이 : (me.display_name || me.name), 날짜: new Date().toISOString().slice(0, 10) };
      setDoc(db, "coach-scripts", JSON.stringify(있던 ? 목록.map((x) => (x.id === 새것.id ? 새것 : x)) : [...목록, 새것].slice(-50)), me.id);
      return send(res, 200, { id: 새것.id });
    }
    if (req.method === "DELETE") {
      setDoc(db, "coach-scripts", JSON.stringify(목록.filter((x) => x.id !== url.searchParams.get("id"))), me.id);
      return send(res, 200, { ok: true });
    }
  }

  // 네이버 목소리 — 글 한 덩어리를 mp3로. 키가 없으면 켜짐 false라 화면이 브라우저 목소리를 쓴다.
  // 화자는 성별로 고르고 나이는 높낮이·빠르기로 맞춘다(화자 목록에 나이 구분이 없다 — 들어 보고 바꾼다).
  if (path === "/ai/voice") {
    if (req.method === "GET") return send(res, 200, { 켜짐: !!(TTS_ID && TTS_SECRET) });
    if (req.method !== "POST") return send(res, 405, { error: "허용되지 않은 방식입니다." });
    if (!TTS_ID || !TTS_SECRET) return send(res, 503, { error: "네이버 목소리가 켜져 있지 않습니다." });
    const b = await readJson(req);
    const 말 = 번호가리기(String(b.말 || "")).replace(/\s+/g, " ").trim().slice(0, 400);
    if (!말) return send(res, 400, { error: "읽을 글이 없습니다." });
    const 오늘 = new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 10);
    const 키 = me.id + "|" + 오늘, 쓴 = 목소리횟수.get(키) || 0;
    if (쓴 >= 600) return send(res, 429, { error: "오늘 목소리 횟수를 다 썼습니다. 브라우저 목소리로 읽습니다." });
    목소리횟수.set(키, 쓴 + 1);
    const 나이 = parseInt(String(b.나이 || ""), 10) || 40;
    const 남 = b.성별 === "남성";
    const form = new URLSearchParams({
      speaker: 남 ? (나이 < 35 ? "njihun" : "nminsang") : (나이 < 35 ? "nyejin" : "nara"),
      text: 말, format: "mp3",
      pitch: String(나이 < 30 ? -1 : 나이 < 50 ? 0 : 나이 < 60 ? 1 : 2),     // 양수가 낮다
      speed: String(나이 >= 60 ? 1 : 0)                                       // 양수가 느리다
    });
    const r = await fetch("https://naveropenapi.apigw.ntruss.com/tts-premium/v1/tts", {
      method: "POST",
      headers: { "X-NCP-APIGW-API-KEY-ID": TTS_ID, "X-NCP-APIGW-API-KEY": TTS_SECRET, "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(), signal: AbortSignal.timeout(20000)
    }).catch(() => null);
    if (!r || !r.ok) {
      console.error("네이버 목소리 실패:", r && r.status, r ? (await r.text().catch(() => "")).slice(0, 200) : "연결 안 됨");
      return send(res, 502, { error: "네이버 목소리를 받지 못했습니다." });
    }
    const buf = Buffer.from(await r.arrayBuffer());
    res.writeHead(200, { "Content-Type": "audio/mpeg", "Content-Length": buf.length, "Cache-Control": "no-store" });
    return res.end(buf);
  }

  // ── 발표 기록·피드백(2026-10-29 발표자: 「실시간으로 피드백, 끝나면 브리핑」 — 실시간·사후 둘 다, 팀장급도 보고, AI 정리).
  // 발표자가 「시작」을 누르면 기록이 열리고, 로그인한 팀원은 브리핑 「지금 발표 중」에서 지금 장에 피드백을 남긴다.
  // 「끝내기」면 장마다 머문 시간이 붙고 AI가 정리한다. 보는 사람: 발표자 본인 · 총관리자 · 발표자 위의 팀장급(하위 트리).
  // 상담 모드는 받지 않는다 — 고객 자료가 기록·AI로 가지 않게.
  if (path.startsWith("/brief/talks")) {
    const 이름 = (id) => { const a = getAccount(db, id); return a ? (a.display_name || a.name || "") : ""; };
    const 볼수있나 = (t) => 위에서볼수있나(db, me, t.owner_id);
    const 하나 = (id) => db.prepare("SELECT * FROM brief_talks WHERE id = ?").get(String(id || "").slice(0, 32));
    const 지금 = () => new Date().toISOString();
    const 쪽 = (v, max) => Math.max(1, Math.min(max || 5000, Math.round(Number(v) || 1)));
    const 피드백들 = (id, after) => db.prepare(
      "SELECT id, author_id, page, kind, text, at FROM brief_notes WHERE talk_id = ? AND id > ? ORDER BY id"
    ).all(id, Number(after) || 0).map((n) => ({ id: n.id, 장: n.page, 종류: n.kind, 글: n.text, 누가: 이름(n.author_id), 시각: n.at }));
    const 읽기 = (s) => { try { return JSON.parse(s || "null"); } catch (e) { return null; } };

    if (req.method === "POST" && path === "/brief/talks") {
      const b = await readJson(req);
      if (b.모드 === "상담") return send(res, 400, { error: "상담 자료는 기록하지 않습니다." });
      const 제목 = String(b.제목 || "").trim().slice(0, 120);
      if (!제목) return send(res, 400, { error: "자료 제목이 없습니다." });
      const t = 지금();
      db.prepare("UPDATE brief_talks SET ended_at = ? WHERE owner_id = ? AND ended_at IS NULL").run(t, me.id);   // 발표는 한 번에 하나
      const id = randomBytes(8).toString("hex");
      db.prepare("INSERT INTO brief_talks (id, owner_id, title, mode, pages, page, started_at, seen_at, doc_key) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)")
        .run(id, me.id, 제목, b.리허설 ? "리허설" : String(b.모드 || "").slice(0, 10), Math.max(0, Math.min(5000, Number(b.장수) || 0)), t, t,
          String(b.자료 || "").slice(0, 120) || null);
      return send(res, 200, { id });
    }

    // 발표자 화면이 장을 넘길 때와 몇 초마다 알린다 — 「지금 발표 중」 목록과 피드백이 붙을 장이 이것으로 정해진다
    if (req.method === "POST" && path === "/brief/talks/now") {
      const b = await readJson(req);
      const t = 하나(b.id);
      if (!t || t.owner_id !== me.id || t.ended_at) return send(res, 404, { error: "진행 중인 발표가 아닙니다." });
      db.prepare("UPDATE brief_talks SET page = ?, seen_at = ? WHERE id = ?").run(쪽(b.장), 지금(), t.id);
      return send(res, 200, { ok: true });
    }

    // 지금 발표 중 — 3분 넘게 소식이 없으면 끝난 것으로 본다(창을 그냥 닫은 경우)
    if (req.method === "GET" && path === "/brief/talks/live") {
      const 기준 = new Date(Date.now() - 3 * 60e3).toISOString();
      return send(res, 200, db.prepare("SELECT * FROM brief_talks WHERE ended_at IS NULL AND seen_at > ? AND mode != '리허설' ORDER BY started_at DESC").all(기준)
        .map((t) => ({ id: t.id, 제목: t.title, 발표자: 이름(t.owner_id), 장: t.page, 장수: t.pages, 시작: t.started_at, 내것: t.owner_id === me.id })));
    }

    if (req.method === "GET" && path === "/brief/talks/plan") {
      const 자료 = String(url.searchParams.get("doc") || "").slice(0, 120);
      const t = 자료 && db.prepare("SELECT * FROM brief_talks WHERE owner_id = ? AND doc_key = ? AND ended_at IS NOT NULL AND timeline IS NOT NULL AND timeline != '[]' ORDER BY started_at DESC LIMIT 1").get(me.id, 자료);
      if (!t) return send(res, 200, { 장: null });
      const 장 = {};
      (읽기(t.timeline) || []).forEach((x) => { 장[x.장] = (장[x.장] || 0) + x.초; });
      return send(res, 200, { 장, 출처: (t.mode === "리허설" ? "리허설" : "발표") + " " + t.started_at.slice(5, 10).replace("-", "/") });
    }

    if (req.method === "POST" && path === "/brief/talks/note") {
      const b = await readJson(req);
      const t = 하나(b.id);
      if (!t || t.ended_at || t.mode === "리허설") return send(res, 404, { error: "끝났거나 없는 발표입니다." });
      const 종류 = ["좋음", "어려움", "빠름", "느림", "메모"].includes(b.종류) ? b.종류 : "";
      const 글 = 번호가리기(String(b.글 || "")).replace(/\s+/g, " ").trim().slice(0, 200);
      if (!종류 || (종류 === "메모" && !글)) return send(res, 400, { error: "남길 피드백이 없습니다." });
      if (db.prepare("SELECT COUNT(*) n FROM brief_notes WHERE talk_id = ?").get(t.id).n >= 1000) {
        return send(res, 429, { error: "이 발표에 남길 수 있는 피드백을 다 채웠습니다." });
      }
      db.prepare("INSERT INTO brief_notes (talk_id, author_id, page, kind, text, at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(t.id, me.id, t.page, 종류, 글, 지금());
      return send(res, 200, { ok: true, 장: t.page });
    }

    if (req.method === "GET" && path === "/brief/talks/notes") {
      const t = 하나(url.searchParams.get("id"));
      if (!t || !볼수있나(t)) return send(res, 404, { error: "없는 발표입니다." });
      return send(res, 200, 피드백들(t.id, url.searchParams.get("after")));
    }

    // 끝내기 — 장마다 머문 시간을 붙이고 AI가 정리한다. 정리가 실패해도 기록은 남는다(「다시 정리」로 다시 부른다).
    // 스크립트는 정리할 때만 쓰고 저장하지 않는다.
    if (req.method === "POST" && (path === "/brief/talks/end" || path === "/brief/talks/summary")) {
      const b = await readJson(req, 512 * 1024);
      const t = 하나(b.id);
      if (!t || t.owner_id !== me.id) return send(res, 404, { error: "없는 발표입니다." });
      let 장시간 = 읽기(t.timeline);
      if (path === "/brief/talks/end") {
        if (t.ended_at && t.timeline) return send(res, 400, { error: "이미 끝낸 발표입니다." });
        장시간 = (Array.isArray(b.장시간) ? b.장시간 : []).slice(0, 5000)
          .map((x) => ({ 장: 쪽(x && x.장), 초: Math.max(0, Math.min(36000, Math.round(Number(x && x.초) || 0))) }))
          .filter((x) => x.초 > 0);
        const 분석 = (Array.isArray(b.분석) ? b.분석 : []).slice(0, 1000).map((x) => ({
          장: 쪽(x && x.장), 빠르기: Number.isFinite(Number(x && x.빠르기)) ? Math.round(Number(x.빠르기) * 10) / 10 : null,
          덮음: Number.isFinite(Number(x && x.덮음)) ? Math.max(0, Math.min(1, Math.round(Number(x.덮음) * 100) / 100)) : null,
          빠뜨림: (Array.isArray(x && x.빠뜨림) ? x.빠뜨림 : []).slice(0, 6).map((s) => 번호가리기(String(s)).slice(0, 160))
        }));
        db.prepare("UPDATE brief_talks SET ended_at = ?, timeline = ?, extra = ? WHERE id = ?")
          .run(t.ended_at || 지금(), JSON.stringify(장시간), 분석.length ? JSON.stringify({ 분석 }) : null, t.id);
        t.extra = 분석.length ? JSON.stringify({ 분석 }) : null;
      }
      const 분석 = ((읽기(t.extra) || {}).분석) || [];
      if (!ANTHROPIC_KEY) return send(res, 200, { ok: true, 요약: null });
      const 스크립트 = b.스크립트 && typeof b.스크립트 === "object" ? b.스크립트 : {};
      const 장별 = {};
      (장시간 || []).forEach((x) => { 장별[x.장] = (장별[x.장] || 0) + x.초; });
      const 노트 = 피드백들(t.id, 0);
      const 총초 = Object.values(장별).reduce((a, c) => a + c, 0);
      const 분초 = (s) => Math.floor(s / 60) + "분 " + (s % 60) + "초";
      const 장번호 = [...new Set([...Object.keys(장별).map(Number), ...노트.map((n) => n.장)])].sort((a, c) => a - c);
      const prompt = [
        t.mode === "리허설"
          ? "보험 설계사가 발표를 앞두고 혼자 스크립트를 소리 내어 읽은 리허설 기록을 정리한다. 청중 피드백은 없다. 장마다 머문 시간, 말 빠르기(알맞음 3.5~5.5음절/초), 스크립트를 실제로 말한 비율, 빠뜨린 문장을 근거로 짚는다."
          : "보험 설계사가 팀 교육·강의에서 발표한 기록을 정리한다. 발표자 본인과 팀장이 읽고 다음 발표를 고치는 데 쓴다.",
        "아래 기록에 있는 것만 근거로 쓴다. 기록에 없는 반응·장면을 지어내지 않는다. 피드백이 적으면 적다고 쓴다.",
        "장마다 머문 시간과 스크립트 길이를 견주어 너무 오래 끈 장, 너무 빨리 넘긴 장을 짚는다. 「어려움」「빠름」이 몰린 장은 꼭 짚는다.",
        "존댓말, 이모지·은유·「~해 드릴게요」 없이, 항목마다 한두 문장.",
        "",
        `발표: ${t.title} (${t.mode || "모드 없음"}, 전체 ${t.pages || "?"}장)`,
        `총 발표 시간: ${분초(총초)}`,
        "",
        "장별 기록:",
        ...장번호.map((n) => {
          const s = String(스크립트[n] || "").replace(/\s+/g, " ").trim();
          const ns = 노트.filter((x) => x.장 === n);
          const a = 분석.find((x) => x.장 === n);
          return [`- ${n}장: ${분초(장별[n] || 0)} 머묾, 스크립트 ${s.length}자${s ? " — " + 번호가리기(s.slice(0, 300)) : ""}`,
            ...(a ? [`  · 리허설: 빠르기 ${a.빠르기 ?? "모름"}음절/초, 스크립트를 말한 비율 ${a.덮음 != null ? Math.round(a.덮음 * 100) + "%" : "모름"}${a.빠뜨림.length ? ", 빠뜨린 문장: " + a.빠뜨림.join(" / ") : ""}`] : []),
            ...ns.map((x) => `  · 피드백 ${x.종류}${x.글 ? ": " + x.글 : ""}`)].join("\n");
        }),
        "",
        `피드백 모두 ${노트.length}건.`
      ].join("\n");
      const r = await claude(prompt, {
        type: "object",
        properties: {
          한줄: { type: "string" },
          잘된점: { type: "array", items: { type: "string" } },
          고칠점: { type: "array", items: { type: "object", properties: { 장: { type: "integer" }, 내용: { type: "string" } }, required: ["장", "내용"], additionalProperties: false } },
          시간: { type: "string" },
          다음연습: { type: "array", items: { type: "string" } }
        },
        required: ["한줄", "잘된점", "고칠점", "시간", "다음연습"],
        additionalProperties: false
      }, { effort: "medium", timeout: 120000 });
      if (r.error) return send(res, 200, { ok: true, 요약: null, error: "AI 정리를 받지 못했습니다. 기록에서 「다시 정리」를 누르세요." });
      db.prepare("UPDATE brief_talks SET summary = ? WHERE id = ?").run(JSON.stringify(r.value), t.id);
      return send(res, 200, { ok: true, 요약: r.value });
    }

    if (req.method === "GET" && path === "/brief/talks") {
      return send(res, 200, db.prepare("SELECT * FROM brief_talks WHERE ended_at IS NOT NULL ORDER BY started_at DESC LIMIT 500").all()
        .filter(볼수있나).slice(0, 100).map((t) => ({
          id: t.id, 제목: t.title, 모드: t.mode, 발표자: 이름(t.owner_id), 내것: t.owner_id === me.id, 시작: t.started_at,
          총초: (읽기(t.timeline) || []).reduce((a, x) => a + x.초, 0),
          피드백: db.prepare("SELECT COUNT(*) n FROM brief_notes WHERE talk_id = ?").get(t.id).n,
          정리됨: !!t.summary
        })));
    }

    if (req.method === "GET" && path === "/brief/talks/one") {
      const t = 하나(url.searchParams.get("id"));
      if (!t || !볼수있나(t)) return send(res, 404, { error: "없는 발표입니다." });
      return send(res, 200, {
        id: t.id, 제목: t.title, 모드: t.mode, 장수: t.pages, 발표자: 이름(t.owner_id), 내것: t.owner_id === me.id,
        시작: t.started_at, 끝: t.ended_at, 장시간: 읽기(t.timeline) || [], 요약: 읽기(t.summary), 피드백: 피드백들(t.id, 0),
        분석: ((읽기(t.extra) || {}).분석) || []
      });
    }
    return send(res, 404, { error: "없는 경로입니다." });
  }

  // 내 대본 — 팀 라이브러리 자료의 대본을 내 것만 고쳐 둔다. 팀 원본과 다른 팀원 대본은 그대로다.
  // 목록에서 그 자료를 열면 화면이 내 대본을 받아 원본 대신 쓴다. 스크립트를 null로 보내면 지워 원본으로 돌아간다.
  if (path === "/brief/my-script") {
    const 자료 = String((req.method === "GET" ? url.searchParams.get("id") : null) || "").slice(0, 80);
    if (req.method === "GET") {
      const r = db.prepare("SELECT script, updated FROM brief_my_scripts WHERE owner_id = ? AND item_id = ?").get(me.id, 자료);
      return send(res, 200, r ? { 스크립트: JSON.parse(r.script), 고친날: r.updated } : { 스크립트: null });
    }
    if (req.method !== "POST") return send(res, 405, { error: "허용되지 않은 방식입니다." });
    const b = await readJson(req, 1024 * 1024);
    const id = String(b.id || "").slice(0, 80);
    if (!id) return send(res, 400, { error: "자료가 없습니다." });
    if (b.스크립트 === null) {
      db.prepare("DELETE FROM brief_my_scripts WHERE owner_id = ? AND item_id = ?").run(me.id, id);
      return send(res, 200, { ok: true });
    }
    if (!Array.isArray(b.스크립트) || b.스크립트.length > 500 || b.스크립트.some((s) => typeof s !== "string" || s.length > 20000)) {
      return send(res, 400, { error: "대본 형식이 올바르지 않습니다." });
    }
    db.prepare("INSERT INTO brief_my_scripts (owner_id, item_id, script, updated) VALUES (?, ?, ?, ?) ON CONFLICT(owner_id, item_id) DO UPDATE SET script = excluded.script, updated = excluded.updated")
      .run(me.id, id, JSON.stringify(b.스크립트), new Date().toISOString());
    return send(res, 200, { ok: true });
  }

  if (req.method === "GET" && path === "/brief/library") {
    // 소유 판정용 메일은 서버 안에서만 쓴다. 목록에는 이름만 내보내고,
    // 화면이 "내가 올린 것"을 가릴 수 있게 그 여부만 알려 준다.
    const 지울수있음 = canApprove(db, me);
    return send(res, 200, readBriefLibrary().map((it) => {
      const { 올린이메일, ...rest } = it || {};
      return {
        ...rest,
        "내가올림": 올린이메일 === me.email,
        "지울수있음": 올린이메일 === me.email || 지울수있음
      };
    }));
  }

  // 자료 파일 내려받기. 파일은 웹서버가 서빙하지 않는 폴더에 있으므로 이 경로가 유일한 출구다.
  // 승인 계정만 받아 갈 수 있고, CORS도 여기서 붙는다.
  const briefFile = req.method === "GET" && /^\/brief\/file\/([A-Za-z0-9._-]+)$/.exec(path);
  if (briefFile) {
    const name = briefFile[1];
    if (!BRIEF_NAME.test(name)) return send(res, 400, { error: "잘못된 파일명입니다." });
    let bytes;
    try {
      bytes = readFileSync(join(BRIEF_FILES, name));
    } catch (e) {
      return send(res, 404, { error: "없는 파일입니다." });
    }
    const ext = "." + name.split(".").pop().toLowerCase();
    const type = Object.keys(BRIEF_TYPES).find((k) => BRIEF_TYPES[k] === ext) || "application/octet-stream";
    // 다른 기기에서 자료가 안 열릴 때 어디서 끊겼는지 보려면 이 줄이 필요하다
    console.log(`강의자료 내려받기: ${name} (${bytes.length}바이트) — ${me.email}`);
    res.writeHead(200, {
      "Content-Type": type,
      "Content-Length": bytes.length,
      // 브라우저가 이 응답을 스스로 해석해 실행하지 않게 한다. 화면은 blob으로 다시 만들어 연다.
      "Content-Disposition": "attachment",
      "X-Content-Type-Options": "nosniff"
    });
    return res.end(bytes);
  }

  // 자료 파일 업로드. 슬라이드·스크립트를 각각 올리고 받은 주소를 레코드에 싣는다.
  if (req.method === "POST" && path === "/brief/file") {
    const type = String(req.headers["content-type"] || "").split(";")[0].trim();
    const ext = BRIEF_TYPES[type];
    if (!ext) return send(res, 400, { error: "지원하지 않는 형식입니다. (HTML·PDF·JSON·이미지)" });
    // 크기는 받기 전에 본다. 다 받고 나서 끊으면 브라우저는 "연결 실패"만 보고,
    // 발표 자료가 왜 안 올라갔는지 알 길이 없다(2026-09-09 10회차 48MB 건).
    const 길이 = Number(req.headers["content-length"] || 0);
    if (길이 > MAX_BRIEF) {
      req.resume();
      const mb = (n) => Math.round(n / (1024 * 1024));
      return send(res, 413, { error: `파일이 너무 큽니다 — ${mb(길이)}MB. ${mb(MAX_BRIEF)}MB까지 올릴 수 있습니다.` });
    }
    const bytes = await readBytes(req, MAX_BRIEF);
    if (!bytes.length) return send(res, 400, { error: "빈 파일입니다." });
    if (!형식일치(ext, bytes)) return send(res, 400, { error: "파일 내용이 형식과 맞지 않습니다." });
    // 받은 뒤에 센다 — 이 파일 크기까지 더해야 상한이 실제로 지켜진다
    const 쓴양 = briefUsage(me.email);
    if (쓴양.전체 + bytes.length > MAX_BRIEF_TOTAL) {
      return send(res, 507, { error: "저장 공간이 가득 찼습니다. 지난 자료를 지우고 다시 시도하세요." });
    }
    if (쓴양.내것 + bytes.length > MAX_BRIEF_PER_ACCOUNT) {
      return send(res, 507, { error: "올릴 수 있는 용량을 넘었습니다. 올린 자료를 지우고 다시 시도하세요." });
    }
    return send(res, 200, saveBriefFile(bytes, ext, me.email));
  }

  if (req.method === "POST" && path === "/brief/library") {
    const 항목 = await readJson(req, 256 * 1024);
    if (!항목 || typeof 항목 !== "object" || Array.isArray(항목)) {
      return send(res, 400, { error: "형식 오류: 자료 항목 객체가 필요합니다." });
    }
    const id = String(항목.id || "");
    if (!/^[A-Za-z0-9가-힣ㄱ-ㅎㅏ-ㅣ_-]{1,80}$/.test(id)) {
      return send(res, 400, { error: "id 형식 오류입니다." });
    }
    if (!String(항목["제목"] || "").trim()) return send(res, 400, { error: "제목이 비어 있습니다." });
    // 주소는 이 서버가 내준 것만 받는다. 접두사만 보면 %2e%2e 같은 것이 통과하므로
    // 파일명 형식까지 확인하고, 목록에는 검증된 이름으로 다시 지어 넣는다.
    const owners = readOwners();
    const 주소 = {};
    // 주소는 이 서버가 내준 것이면서, 내가 올린 파일이어야 한다.
    // 안 그러면 남의 파일 주소를 자기 항목에 붙여 놓고 지워 버릴 수 있다.
    function 확인(v, 이름표) {
      const name = briefFileName(v);
      if (!name) { throw new Error(이름표 + "가 이 서버의 자료 주소가 아닙니다."); }
      if (!existsSync(join(BRIEF_FILES, name))) { throw new Error(이름표 + "의 파일이 서버에 없습니다."); }
      if (owners[name] !== me.email && !canApprove(db, me)) {
        throw new Error(이름표 + "는 다른 사람이 올린 파일입니다.");
      }
      return "/brief/file/" + name;
    }
    try {
      for (const k of ["슬라이드주소", "스크립트주소"]) {
        if (항목[k] !== undefined) 주소[k] = 확인(항목[k], k);
      }
      if (Array.isArray(항목["쪽주소"])) {
        주소["쪽주소"] = 항목["쪽주소"].map((v, n) => 확인(v, "쪽주소 " + (n + 1)));
      }
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
    const list = readBriefLibrary();
    const 기존 = list.find((x) => x && String(x.id) === id);
    // 남의 자료를 말없이 덮어쓰지 못하게 한다. 올린 본인이거나 승인 권한이 있어야 한다.
    if (기존 && !canEditBrief(db, me, 기존)) {
      return send(res, 403, { error: "다른 사람이 올린 자료입니다. 올린 사람만 바꿀 수 있습니다." });
    }
    // 목록에는 사람 이름을 보이고, 소유 판정에 쓸 메일은 따로 둔다.
    const entry = {
      ...항목,
      ...주소,
      id,  // 검사한 문자열로 통일한다 — 숫자로 들어오면 이후 비교가 어긋난다
      "올린이": (me.name || "").trim() || String(me.email).split("@")[0],
      "올린이메일": me.email,
      "등록일": new Date().toISOString()
    };
    const 남길것 = list.filter((x) => x && String(x.id) !== id);
    남길것.unshift(entry);
    // 목록을 먼저 쓴다. 파일부터 지우면 목록 쓰기가 실패했을 때 파일만 사라진다.
    atomicWrite(BRIEF_LIST, JSON.stringify(남길것, null, 1));
    // 덮어쓰면서 더 이상 쓰이지 않게 된 파일만 지운다. 같은 주소를 그대로 두면 건드리지 않는다.
    // 목록은 이미 저장됐다. 여기서 사고가 나도 그 사실을 뒤집지 않는다 —
    // 지우지 못한 파일은 남을 뿐이고, 그건 목록이 틀리는 것보다 가볍다.
    let 못지운것 = 0;
    if (기존) {
      const 새것 = 딸린파일(entry);
      for (const name of 딸린파일(기존)) {
        if (새것.indexOf(name) >= 0) continue;
        if (딴데서쓰나(name, 남길것, id)) continue;   // 다른 항목이 아직 쓴다
        try {
          if (!파일지우기(name, db, me)) 못지운것 += 1;
        } catch (e) { 못지운것 += 1; }
      }
    }
    if (못지운것) console.warn(`강의자료 교체 중 파일 ${못지운것}개를 정리하지 못했습니다 (${id})`);
    console.log(`강의자료 탑재: ${entry["제목"]} (${id}) — ${me.email}`);
    return send(res, 200, { ok: true, id });
  }

  const briefDel = req.method === "DELETE" && /^\/brief\/library\/(.+)$/.exec(path);
  if (briefDel) {
    let id;
    try { id = decodeURIComponent(briefDel[1]); } catch { return send(res, 400, { error: "자료 번호 형식 오류입니다." }); }
    const list = readBriefLibrary();
    const gone = list.find((x) => x && String(x.id) === id);
    if (!gone) return send(res, 404, { error: "없는 자료입니다." });
    if (!canEditBrief(db, me, gone)) {
      return send(res, 403, { error: "다른 사람이 올린 자료입니다. 올린 사람만 지울 수 있습니다." });
    }
    atomicWrite(BRIEF_LIST, JSON.stringify(list.filter((x) => x && String(x.id) !== id), null, 1));
    // 목록을 먼저 쓴 뒤 파일을 지운다. 남의 파일과 다른 항목이 쓰는 파일은 건너뛴다.
    const 남은목록 = list.filter((x) => x && String(x.id) !== id);
    let 남은파일 = 0;
    for (const name of 딸린파일(gone)) {
      if (딴데서쓰나(name, 남은목록, id)) continue;
      try {
        if (!파일지우기(name, db, me)) 남은파일 += 1;
      } catch (e) { 남은파일 += 1; }
    }
    if (남은파일) console.warn(`강의자료 삭제 중 파일 ${남은파일}개를 지우지 못했습니다 (${id})`);
    console.log(`강의자료 삭제: ${gone["제목"]} (${id}) — ${me.email}`);
    return send(res, 200, { ok: true });
  }

  // 지면 사진 업로드 — 승인된 계정이면 누구나(자기 호에 쓸 사진이다)
  if (req.method === "POST" && path === "/media/upload") {
    const type = String(req.headers["content-type"] || "").split(";")[0].trim();
    const ext = IMAGE_TYPES[type];
    if (!ext) return send(res, 400, { error: "지원하지 않는 형식입니다. (JPG·PNG·WebP·GIF)" });
    if (Number(req.headers["content-length"] || 0) > MAX_IMAGE) {
      req.resume();
      return send(res, 413, { error: `사진은 ${Math.round(MAX_IMAGE / 1048576)}MB까지 올릴 수 있습니다.` });
    }
    const bytes = await readBytes(req, MAX_IMAGE);
    if (!bytes.length) return send(res, 400, { error: "빈 파일입니다." });
    return send(res, 200, saveMedia(bytes, ext));
  }

  // ── 지면 사진 찾기 (2026-11-01 케어센터 고도화 3단계 — 「실제 이미지 자동으로 찾아서」) ──
  // 소재를 먼저 가른다(헌법 「지면 이미지」): 제품·작품 → 제작사 공식 홍보 이미지 / 현장·사건 → 상업 이용·수정 허용 공용 사진 / 제도·개념 → 삽화.
  // 고르는 것은 편집장이다 — 여기는 후보만 낸다. 받기(/care/photo-get)는 여기서 낸 토큰만 받는다.
  // 후보 미리보기를 받아 AI에게 보여 주고, 기사 첫 사진으로 맞는 것만 맞는 순서로 남긴다.
  // 미리보기를 못 받은 후보는 빠진다. AI 호출이 실패하면 거르지 않고 그대로 낸다(찾기 자체를 막지 않게).
  async function 눈으로고르기(후보, { 제목, 요약, 카테고리, 인물 = "" }) {
    const 받은 = (await Promise.allSettled(후보.slice(0, 12).map(async (h) => {
      const r = await 안전받기(h.미리보기, 3 * 1048576, (t) => /^image\/(jpeg|png|webp|gif)$/.test(t));
      if (!그림인가(r.bytes, r.형식)) throw new Error("그림 아님");
      return { h, r };
    }))).filter((x) => x.status === "fulfilled").map((x) => x.value);
    if (!받은.length) return 인물 ? [] : 후보;   // 인물은 눈으로 못 가리면 내지 않는다 — 다른 사람 얼굴이 실리는 것보다 빈 자리가 낫다
    const 내용 = [];
    받은.forEach(({ r }, i) => {
      내용.push({ type: "text", text: `사진 ${i + 1}` });
      내용.push({ type: "image", source: { type: "base64", media_type: r.형식, data: r.bytes.toString("base64") } });
    });
    내용.push({ type: "text", text: [
      "위 사진들은 고객에게 보내는 잡지 기사의 첫 사진 후보다. 기사:",
      "섹션: " + 카테고리, "제목: " + 제목, 요약 ? "요약: " + 요약 : "",
      "",
      ...(인물 ? [
        "이 기사는 실존 인물 「" + 인물 + "」 이야기다. 파일 제목(아래 목록)과 사진을 함께 보고 그 사람이 찍힌 사진만 고른다.",
        "다른 사람(동명이인 포함)·누가 그 사람인지 모르는 단체 사진·흐린 사진은 뺀다. 얼굴이 크게 나온 사진도 된다.",
        ...받은.map(({ h }, i) => `사진 ${i + 1} 제목: ${h.제목}`)
      ] : [
        "사진마다 실제로 무엇이 찍혔는지 보고, 이 기사 첫 사진으로 독자가 보자마자 기사 내용과 이어지는 것만 고른다.",
        "낱말만 겹치고 내용이 다른 사진(예: 시위 기사에 조각상·건물만 나온 사진), 흐리거나 작은 사진, 지도·문서 스캔·로고, 한 사람 얼굴이 크게 나온 사진은 뺀다."
      ]),
      "고른것 칸에 맞는 순서(가장 좋은 것 먼저)로 번호와, 사진에 보이는 것을 한국어 짧은 구(15자 안팎)로 적는다. 맞는 것이 없으면 빈 배열."
    ].filter(Boolean).join("\n") });
    const v = await claude(내용, {
      type: "object",
      properties: { 고른것: { type: "array", items: { type: "object",
        properties: { 번호: { type: "integer" }, 보인것: { type: "string" } }, required: ["번호", "보인것"], additionalProperties: false } } },
      required: ["고른것"], additionalProperties: false
    }, { effort: "low", maxTokens: 4000, timeout: 120000 });
    if (v.error) { console.warn("사진 눈 확인 실패 — " + (인물 ? "인물 후보는 내지 않는다" : "거르지 않고 낸다")); return 인물 ? [] : 후보; }
    const 남김 = [];
    for (const g of v.value["고른것"] || []) {
      const x = 받은[Number(g["번호"]) - 1];
      if (x && !남김.includes(x.h)) { x.h.보인것 = String(g["보인것"] || "").slice(0, 40); 남김.push(x.h); }
    }
    return 남김;
  }

  if (req.method === "POST" && path === "/care/photo-find") {
    if (!ANTHROPIC_KEY) return send(res, 503, { error: "AI 기능이 설정되지 않았습니다." });
    const b = await readJson(req);
    const 제목 = String(b["제목"] || "").slice(0, 200).trim();
    const 요약 = String(b["요약"] || "").slice(0, 800);
    const 카테고리 = String(b["카테고리"] || "").slice(0, 40);
    const 본문 = String(b["본문"] || "").slice(0, 1500);
    if (!제목) return send(res, 400, { error: "제목이 먼저 필요합니다." });
    const 키 = me.id + "|" + new Date(Date.now() + 9 * 36e5).toISOString().slice(0, 10);
    const 쓴 = 사진찾기횟수.get(키) || 0;
    if (쓴 >= 40) return send(res, 429, { error: "오늘 사진 찾기 횟수(40번)를 다 썼습니다." });
    사진찾기횟수.set(키, 쓴 + 1);
    const prompt = [
      "너는 잡지 사진 데스크다. 아래 기사의 첫 사진을 어느 갈래에서 구할지 정한다.",
      "- 제품: 기사 소재가 게임·영화·드라마·책·자동차·전자제품·앱처럼 만든 회사가 있는 특정 작품·제품이면. 웹 검색으로 그 제작사(또는 배급사)를 찾고,",
      "  제작사 자기 도메인의 공식 페이지 주소(그 작품 전용 페이지·공식 뉴스룸·보도자료) 최대 4개를 적는다.",
      "  게임 매체·언론사·위키·팬 사이트·쇼핑몰·동영상 사이트 주소는 적지 않는다. 확인하지 못한 주소를 지어내지 않는다.",
      "  검색어 칸에는 그 제품을 위키미디어 공용에서 찾을 영어 이름 1~2개(공식 그림을 못 받을 때 쓴다).",
      "- 현장: 실제 장소·사건·사람들의 현장(시위·재난·도시·병원·시장·행사 등)이 소재면.",
      "- 개념: 제도·세금·보험 구조·법·통계처럼 그 자체로는 찍을 대상이 없으면. 그래도 사진을 쓴다 — 글의 핵심을",
      "  실제로 찍을 수 있는 장면 하나로 바꾼다(예: 상속 → 서류에 서명하는 노부부의 손, 실손 청구 → 병원 접수 창구, 연금 → 은퇴한 노부부의 산책).",
      "현장·개념의 검색어: 위키미디어 공용·Pixabay에서 찾을 영어 검색어 2~3개. 본문에 나온 사건 이름·도시·연도가 든 구체적인 것을 먼저,",
      "  마지막에 장면을 묘사하는 일반어 하나(예: 2026 Paris pension reform protest / Paris protest crowd). 현장·개념은 웹 검색을 쓰지 않는다.",
      "인물(소재와 따로 정한다): 제목에 이름이 나온 실존 인물(연예인·운동선수·기업인·정치인 등)이 있으면, 글이 제도 설명 중심이어도",
      "  인물이름 칸에 그 사람 한국어 이름, 인물검색어 칸에 위키미디어 공용에서 찾을 영어 표기 1~2개(웹 검색으로 확인, 동명이인을 가르는 말을 붙여서,",
      "  예: Kim Dong-hyun fighter). 제목에 실존 인물 이름이 없으면 둘 다 비운다. 독자는 그 사람 얼굴을 보고 싶어 한다.",
      "해당하지 않는 칸은 빈 문자열·빈 배열로 둔다. 이유는 한 문장, 한국어로.",
      "",
      "섹션: " + 카테고리,
      "제목: " + 제목,
      "요약: " + 요약,
      본문 ? "본문(앞부분):\n" + 본문 : ""
    ].join("\n");
    const r = await claudeWeb(prompt, PHOTO_SCHEMA, { effort: "low", maxTokens: 4000, maxUses: 4, timeout: 180000 });
    if (r.error) return send(res, r.error, { error: "소재를 가르지 못했습니다. 잠시 뒤 다시 눌러 주세요." });
    const v = r.value;
    let 후보 = [], 안내 = "", 페이지 = [];
    if (v["소재"] === "제품") {
      const 제작사 = String(v["제작사"] || "").slice(0, 40) || "제작사";
      페이지 = (v["공식페이지"] || []).map(String).filter((u) => /^https:\/\//.test(u) && !금지된곳(u)).slice(0, 4);
      const 받음 = await Promise.allSettled(페이지.map((u) => 안전받기(u, 3 * 1048576, (t) => /html/.test(t))));
      받음.forEach((x) => {
        if (x.status !== "fulfilled") return;
        대표그림(x.value.bytes.toString("utf8"), x.value.주소).slice(0, 2).forEach((그림) => {
          if (금지된곳(그림) || 후보.some((h) => h.받을주소 === 그림)) return;
          후보.push({ 받을주소: 그림, 미리보기: 그림, 원본: x.value.주소, 라이선스: "공식", 제목: new URL(x.value.주소).hostname,
            출처문구: `이미지 ${제작사} · 공식 홍보 이미지` });
        });
      });
    }
    // 기사에 이름이 나온 실존 인물 — 위키미디어에서 그 사람 사진을 따로 찾아 맨 앞에 둔다(11-01 「김동현 얘기면 김동현 얼굴은 있어야」)
    const 인물 = String(v["인물이름"] || "").slice(0, 40);
    let 인물후보 = [];
    if (인물) {
      for (const q of (v["인물검색어"] || []).slice(0, 2)) {
        try { 인물후보 = 인물후보.concat(await 공용사진(q, { 인물: true })); } catch (e) { console.warn("인물 사진 검색 실패:", e.message); }
      }
      인물후보 = 인물후보.filter((h, i) => 인물후보.findIndex((x) => x.받을주소 === h.받을주소) === i).slice(0, 12);
      if (인물후보.length) 인물후보 = await 눈으로고르기(인물후보, { 제목, 요약, 카테고리, 인물 });
    }
    // 공식 그림이 없으면(제품) · 현장 · 개념 — 상업 이용이 되는 공용 사진
    if (!후보.length) {
      for (const q of (v["검색어"] || []).slice(0, 3)) {
        try { 후보 = 후보.concat(await 공용사진(q)); } catch (e) { console.warn("공용 사진 검색 실패:", e.message); }
        if (후보.length >= 16) break;
      }
      후보 = 후보.filter((h, i) => 후보.findIndex((x) => x.받을주소 === h.받을주소) === i).slice(0, 16);
    }
    // 검색이 맞힌 것은 낱말이지 사진이 아니다 — AI가 미리보기를 직접 보고 기사와 맞는 것만 남긴다(로댕 조각이 시위 기사에 뜬 일, 11-01)
    const 본수 = 후보.length;
    if (후보.length) 후보 = await 눈으로고르기(후보, { 제목, 요약, 카테고리 });
    후보 = 인물후보.concat(후보.filter((h) => !인물후보.some((x) => x.받을주소 === h.받을주소)));
    if (!후보.length) {
      안내 = v["소재"] === "제품" && 페이지.length
        ? "공식 페이지에서 대표 그림을 받지 못했습니다. 아래 페이지를 열어 홍보 이미지를 받은 뒤 「사진 올리기」로 넣어 주세요."
        : 본수 ? `사진 ${본수}장을 찾았지만 기사와 맞는 것이 없었습니다. 다시 누르거나 직접 올려 주세요.`
        : "상업 이용이 되는 사진을 찾지 못했습니다. 다시 누르거나 직접 올려 주세요.";
    }
    const 지금 = Date.now();
    if (사진후보.size > 500) for (const [k, h] of 사진후보) if (h.만료 < 지금) 사진후보.delete(k);
    const 낼것 = 후보.map((h) => {
      const 토큰 = randomBytes(9).toString("hex");
      사진후보.set(토큰, { ...h, 계정: me.id, 만료: 지금 + 36e5 });
      return { 토큰, 미리보기: h.미리보기, 제목: h.제목, 출처문구: h.출처문구, 원본: h.원본, 라이선스: h.라이선스, 가로: h.가로, 세로: h.세로, 보인것: h.보인것 || "" };
    });
    console.log(`사진 찾기: 「${제목.slice(0, 30)}」 ${v["소재"]}${인물 ? " · 인물 " + 인물 + " " + 인물후보.length + "장" : ""} — 찾음 ${본수} · 남김 ${낼것.length}장 — ${me.email}`);
    return send(res, 200, { 소재: v["소재"], 이유: v["이유"], 안내, 후보: 낼것, 페이지 });
  }

  // 고른 후보 받기 — 우리 미디어 창고에 넣고(발행 검사 「우리그림」을 통과하게) 어디서 왔는지 기록에 남긴다
  if (req.method === "POST" && path === "/care/photo-get") {
    const b = await readJson(req);
    const h = 사진후보.get(String(b["토큰"] || ""));
    if (!h || h.계정 !== me.id || h.만료 < Date.now()) return send(res, 404, { error: "후보가 만료됐습니다. 「사진 찾기」를 다시 눌러 주세요." });
    let 받음;
    try {
      받음 = await 안전받기(h.받을주소, MAX_IMAGE, (t) => !!IMAGE_TYPES[t]);
    } catch (e) {
      return send(res, 502, { error: "사진을 받지 못했습니다 — " + e.message });
    }
    if (!그림인가(받음.bytes, 받음.형식)) return send(res, 502, { error: "받은 파일이 그림이 아닙니다. 다른 후보를 고르거나 직접 올려 주세요." });
    const 저장 = saveMedia(받음.bytes, IMAGE_TYPES[받음.형식]);
    let 기록 = [];
    try { 기록 = JSON.parse(readFileSync(PHOTO_LOG(), "utf8")); } catch { /* 처음 */ }
    기록.push({ 날: new Date().toISOString(), 파일: 저장.파일명, 원본: h.원본, 받은주소: 받음.주소, 라이선스: h.라이선스, 출처문구: h.출처문구, 계정: me.id });
    try { writeFileSync(PHOTO_LOG(), JSON.stringify(기록.slice(-3000), null, 1)); } catch (e) { console.warn("사진 출처 기록 실패:", e.message); }
    사진후보.delete(String(b["토큰"]));
    console.log(`사진 받기: ${저장.파일명} ← ${h.원본} (${h.라이선스}) — ${me.email}`);
    return send(res, 200, { 주소: 저장.주소, 출처문구: h.출처문구, 원본: h.원본 });
  }

  // ── 조직도 ──
  // 자리마다 계정 번호·이메일이 붙는다. 저장소(공개)가 아니라 여기 둔다.
  // 열람은 로그인한 사람 전원 — 조직도는 원래 다 같이 보는 것이다.
  // 조직도(/org)는 걷어냈다 — 하랑지점이 원본이다(2026-09-10). 관리자 화면이 그쪽을 읽는다.

  // ── 수정 요청 (2026-09-20 사용자) ──────────────────────────────────────────
  // 하랑지점의 같은 메뉴와 모양·기능·응답 모양을 맞췄다. 게시판은 따로다 — 마이가디언에 바라는
  // 것은 마이가디언에 쌓인다. 누구나 쓰고 누구나 본다. 상태와 답변은 총관리자만 단다.
  const REQ_KINDS = ["프로그램 수정", "기능 제안", "오류 신고", "기타"];
  const REQ_STATUS = ["접수", "진행 중", "완료", "보류"];
  const SHOT_EXT = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp" };
  const MAX_SHOT = 5 * 1024 * 1024, MAX_SHOTS = 4;

  if (req.method === "GET" && path === "/requests") {
    return send(res, 200, listReqPosts(db, me.id).map(({ account_id, ...r }) => ({ ...r, admin: !!me.is_admin })));
  }

  if (req.method === "POST" && path === "/requests") {
    const b = (await readJson(req, 64 * 1024)) || {};
    const title = String(b.title || "").trim().slice(0, 100);
    if (!title) return send(res, 400, { error: "제목을 적어 주세요." });
    const id = addReqPost(db, me.id, {
      kind: REQ_KINDS.includes(b.kind) ? b.kind : "프로그램 수정", title,
      body: String(b.body || "").trim().slice(0, 2000), context: String(b.context || "").slice(0, 200)
    });
    const ids = (Array.isArray(b.shots) ? b.shots : []).map(Number).filter(Number.isInteger).slice(0, MAX_SHOTS);
    attachReqShots(db, id, ids, me.id);
    console.log(`수정 요청 등록: #${id} ${title} — ${me.email}`);
    return send(res, 200, { id });
  }

  // 화면 캡처 올리기 — 본문이 곧 파일이다. 돌려준 번호를 요청에 실어 보낸다.
  if (req.method === "POST" && path === "/requests/shots") {
    const mime = String(req.headers["content-type"] || "").split(";")[0].trim();
    const ext = SHOT_EXT[mime];
    if (!ext) return send(res, 400, { error: "사진(PNG·JPG·WEBP)만 붙일 수 있습니다." });
    if (Number(req.headers["content-length"] || 0) > MAX_SHOT) {
      req.resume();
      return send(res, 413, { error: "캡처 한 장은 5MB까지입니다." });
    }
    if (looseReqShots(db, me.id) >= MAX_SHOTS * 3) return send(res, 429, { error: "붙이지 않은 캡처가 너무 많습니다. 잠시 뒤 다시 해 주세요." });
    const bytes = await readBytes(req, MAX_SHOT);
    if (!bytes.length) return send(res, 400, { error: "빈 파일입니다." });
    if (!형식일치(ext, bytes)) return send(res, 400, { error: "내용이 그 형식이 아닙니다." });
    const rel = randomBytes(12).toString("hex") + ext;
    mkdirSync(REQ_DIR, { recursive: true });
    writeFileSync(join(REQ_DIR, rel), bytes);
    return send(res, 200, { id: addReqShot(db, me.id, { path: rel, mime, size: bytes.length }) });
  }

  // 캡처 보기 — 요청이 전원 열람이라 붙은 캡처도 같다. 아직 안 붙은 것은 올린 사람만 본다.
  const 캡처보기 = req.method === "GET" && /^\/requests\/shots\/(\d{1,9})$/.exec(path);
  if (캡처보기) {
    const f = getReqShot(db, Number(캡처보기[1]));
    if (!f || (f.post_id == null && f.account_id !== me.id)) return send(res, 404, { error: "없는 캡처입니다." });
    if (!/^[0-9a-f]{24}\.(png|jpg|webp)$/.test(f.path)) return send(res, 404, { error: "없는 캡처입니다." });
    let bytes;
    try { bytes = readFileSync(join(REQ_DIR, f.path)); } catch (e) { return send(res, 404, { error: "파일이 없습니다." }); }
    res.writeHead(200, {
      "Content-Type": f.mime, "Content-Length": bytes.length,
      "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=3600"
    });
    return res.end(bytes);
  }

  const 요청표 = req.method === "POST" && /^\/requests\/(\d{1,9})\/vote$/.exec(path);
  if (요청표) {
    const r = getReqPost(db, Number(요청표[1]));
    if (!r) return send(res, 404, { error: "없는 요청입니다." });
    if (r.account_id === me.id) return send(res, 400, { error: "본인 요청입니다." });     // 이미 한 표다
    return send(res, 200, { voted: toggleReqVote(db, r.id, me.id) });
  }

  const 요청고침 = req.method === "POST" && /^\/requests\/(\d{1,9})$/.exec(path);
  if (요청고침) {
    const r = getReqPost(db, Number(요청고침[1]));
    if (!r) return send(res, 404, { error: "없는 요청입니다." });
    const b = (await readJson(req, 64 * 1024)) || {};
    if (b.status !== undefined || b.answer !== undefined) {
      if (!me.is_admin) return send(res, 403, { error: "상태·답변은 총관리자만 답니다." });
      if (b.status !== undefined && !REQ_STATUS.includes(b.status)) return send(res, 400, { error: "상태 값이 올바르지 않습니다." });
      const who = getAccount(db, me.id);
      answerReqPost(db, r.id, {
        status: b.status ?? r.status, answer: String(b.answer ?? r.answer).slice(0, 2000),
        by: (who && (who.display_name || who.name)) || ""
      });
      console.log(`수정 요청 처리: #${r.id} → ${b.status ?? r.status} — ${me.email}`);
      return send(res, 200, { ok: true });
    }
    // 글은 쓴 사람만, 아직 「접수」일 때만 고친다 — 진행 중에 내용이 바뀌면 무엇을 고치던 것인지 흐려진다
    if (r.account_id !== me.id) return send(res, 403, { error: "본인 요청만 고칠 수 있습니다." });
    if (r.status !== "접수") return send(res, 403, { error: "이미 처리 중인 요청입니다." });
    const title = b.title !== undefined ? String(b.title).trim().slice(0, 100) : r.title;
    if (!title) return send(res, 400, { error: "제목을 적어 주세요." });
    editReqPost(db, r.id, {
      kind: REQ_KINDS.includes(b.kind) ? b.kind : r.kind, title,
      body: b.body !== undefined ? String(b.body).trim().slice(0, 2000) : r.body
    });
    return send(res, 200, { ok: true });
  }

  const 요청삭제 = req.method === "DELETE" && /^\/requests\/(\d{1,9})$/.exec(path);
  if (요청삭제) {
    const r = getReqPost(db, Number(요청삭제[1]));
    if (!r) return send(res, 404, { error: "없는 요청입니다." });
    if (r.account_id !== me.id && !me.is_admin) return send(res, 403, { error: "본인 요청만 지울 수 있습니다." });
    for (const rel of deleteReqPost(db, r.id)) { try { unlinkSync(join(REQ_DIR, rel)); } catch (e) { /* 이미 없음 */ } }
    return send(res, 200, { ok: true });
  }

  // ── 상담 스크립트 (FC 개인)
  // 고객 이름을 끼워 넣을 틀이다. 고객 정보가 아니므로 암호화하지 않는다 — 사람마다
  // 자기 것만 쓰고 읽는다. 기본 틀은 화면이 들고 있고, 여기에는 고친 것만 쌓인다.
  if (req.method === "GET" && path === "/scripts") {
    const v = getDoc(db, "scripts:" + me.id);
    return send(res, 200, v ? JSON.parse(v) : null);
  }

  if (req.method === "PUT" && path === "/scripts") {
    const body = await readJson(req, 512 * 1024);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return send(res, 400, { error: "스크립트 묶음 형식 오류입니다." });
    }
    // 카테고리마다 배열 하나. 너무 길면 화면이 못 감당하므로 여기서 자른다.
    for (const [k, v] of Object.entries(body)) {
      if (!Array.isArray(v)) return send(res, 400, { error: `${k}가 배열이 아닙니다.` });
      if (v.length > 50) return send(res, 400, { error: `${k}는 50개까지 넣을 수 있습니다.` });
      for (const it of v) {
        if (!it || typeof it !== "object") return send(res, 400, { error: "항목 형식 오류입니다." });
        if (String(it["제목"] || "").length > 100 || String(it["본문"] || "").length > 5000) {
          return send(res, 400, { error: "제목 100자·본문 5000자를 넘을 수 없습니다." });
        }
      }
    }
    setDoc(db, "scripts:" + me.id, JSON.stringify(body), me.id);
    return send(res, 200, { ok: true });
  }

  if (req.method === "GET" && path === "/admin/pending") {
    if (!canApprove(db, me)) return send(res, 403, { error: "승인 권한이 없습니다." });
    return send(res, 200, { 대기: listPending(db), 구성원: listMembers(db) });
  }

  // rank는 작을수록 높다(BM 먼저). 총관리자는 누구에게나 준다.
  function 직급이높나(code) {
    if (me.is_admin) return false;
    const gs = listGrades(db);
    const g = gs.find((x) => x.code === code), mine = gs.find((x) => x.code === me.grade);
    return !!g && (!mine || g.rank < mine.rank);
  }

  if (req.method === "POST" && path === "/admin/approve") {
    if (!canApprove(db, me)) return send(res, 403, { error: "승인 권한이 없습니다." });
    const { 대상, 직급, 상위, 자리 } = await readJson(req);
    const target = getAccount(db, Number(대상));
    if (!target) return send(res, 404, { error: "대상 계정을 찾을 수 없습니다." });
    if (target.status !== "대기") return send(res, 409, { error: "이미 처리된 계정입니다." });
    if (!listGrades(db).some((g) => g.code === 직급)) {
      return send(res, 400, { error: "직급 코드가 올바르지 않습니다." });
    }
    const parentId = 상위 == null ? null : Number(상위);
    if (parentId != null && !getAccount(db, parentId)) {
      return send(res, 400, { error: "상위자를 찾을 수 없습니다." });
    }
    if (!canAssignUnder(db, me, parentId)) {
      return send(res, 403, { error: "자기 하위 조직으로만 승인할 수 있습니다." });
    }
    if (직급이높나(직급)) return send(res, 403, { error: "자기보다 높은 직급은 총관리자만 줄 수 있습니다." });
    approve(db, { targetId: target.id, grade: 직급, parentId, approverId: me.id });
    // 하랑지점에도 같은 사람을 넣는다(2026-09-10 사용자: 「어느 쪽으로 초대받아 로그인하든 둘 다 가입」).
    // 승인자의 세션을 그대로 넘긴다 — 하랑지점도 같은 세션을 읽으니 권한은 그쪽 규칙이 가른다.
    // 실패해도 여기 승인은 되돌리지 않는다(기록만 남긴다).
    하랑지점가입(req.headers.authorization, getAccount(db, target.id), 직급,
              parentId == null ? null : getAccount(db, parentId), 자리)
      .catch((e) => console.error("하랑지점 가입 실패:", target.email, e && e.message));
    return send(res, 200, { ok: true });
  }

  if (req.method === "POST" && path === "/admin/suspend") {
    if (!canApprove(db, me)) return send(res, 403, { error: "승인 권한이 없습니다." });
    const { 대상 } = await readJson(req);
    const target = getAccount(db, Number(대상));
    if (!target) return send(res, 404, { error: "대상 계정을 찾을 수 없습니다." });
    if (target.id === me.id) return send(res, 400, { error: "자기 계정은 정지할 수 없습니다." });
    // 총관리자는 전원, 팀장급은 자기 하위 트리만
    if (!me.is_admin && !isDescendantOf(db, target.id, me.id)) {
      return send(res, 403, { error: "권한 범위 밖의 계정입니다." });
    }
    if (target.is_admin && !me.is_admin) return send(res, 403, { error: "권한이 없습니다." });
    suspend(db, target.id);
    return send(res, 200, { ok: true });
  }

  // 정지 풀기 — 정지와 같은 권한(승인권자, 총관리자가 아니면 자기 하위 트리만).
  // 잘못 누른 정지를 DB를 직접 고치지 않고 되돌린다(2026-09-28 사용자).
  if (req.method === "POST" && path === "/admin/resume") {
    if (!canApprove(db, me)) return send(res, 403, { error: "승인 권한이 없습니다." });
    const { 대상 } = await readJson(req);
    const target = getAccount(db, Number(대상));
    if (!target) return send(res, 404, { error: "대상 계정을 찾을 수 없습니다." });
    if (target.status !== "정지") return send(res, 409, { error: "정지된 계정이 아닙니다." });
    if (!me.is_admin && (target.is_admin || !isDescendantOf(db, target.id, me.id))) {
      return send(res, 403, { error: "권한 범위 밖의 계정입니다." });
    }
    resume(db, target.id);
    console.log(`정지 풀기: ${target.email} — ${me.email}`);
    return send(res, 200, { ok: true });
  }

  // 승인 권한 부여·회수 — 총관리자 전용. 직급과 무관하게 사람에게 붙인다.
  if (req.method === "POST" && path === "/admin/set-approver") {
    if (!me.is_admin) return send(res, 403, { error: "총관리자만 가능합니다." });
    const { 대상, 부여 } = await readJson(req);
    const target = getAccount(db, Number(대상));
    if (!target) return send(res, 404, { error: "대상 계정을 찾을 수 없습니다." });
    if (target.status !== "승인") return send(res, 400, { error: "승인된 계정에만 줄 수 있습니다." });
    setApprover(db, target.id, !!부여);
    return send(res, 200, { ok: true });
  }

  // 이름 고치기 — 구글 계정의 표시 이름이 실제 이름과 다른 사람이 있다(별명·오기·영문).
  // 승인 권한을 가진 사람이면 고칠 수 있다. 빈 값으로 보내면 구글 이름으로 되돌린다.
  if (req.method === "POST" && path === "/admin/set-name") {
    if (!canApprove(db, me)) return send(res, 403, { error: "승인 권한이 없습니다." });
    const { 대상, 이름 } = await readJson(req);
    const target = getAccount(db, Number(대상));
    if (!target) return send(res, 404, { error: "대상 계정을 찾을 수 없습니다." });
    if (!me.is_admin && (target.is_admin || (target.id !== me.id && !isDescendantOf(db, target.id, me.id)))) {
      return send(res, 403, { error: "권한 범위 밖의 계정입니다." });
    }
    const v = String(이름 || "").trim();
    if (v.length > 40) return send(res, 400, { error: "이름이 너무 깁니다." });
    setDisplayName(db, target.id, v);
    console.log(`이름 고침: ${target.email} → ${v || "(구글 이름으로 되돌림)"} — ${me.email}`);
    return send(res, 200, { ok: true, "이름": v || target.name });
  }

  // 이미 승인된 계정을 하랑지점 명단에 넣는다 — 양방향 연결 전에 승인된 사람들 몫.
  // 승인 때와 같은 길(자리 이어받기 또는 상위자 팀에 새로)이고, 결과를 기다려 화면에 알린다.
  if (req.method === "POST" && path === "/admin/branch-join") {
    if (!canApprove(db, me)) return send(res, 403, { error: "승인 권한이 없습니다." });
    const { 대상, 자리 } = await readJson(req);
    const target = getAccount(db, Number(대상));
    if (!target) return send(res, 404, { error: "대상 계정을 찾을 수 없습니다." });
    if (target.status !== "승인") return send(res, 400, { error: "승인된 계정만 넣을 수 있습니다." });
    if (!me.is_admin && !isDescendantOf(db, target.id, me.id)) return send(res, 403, { error: "권한 범위 밖의 계정입니다." });
    try {
      await 하랑지점가입(req.headers.authorization, target, target.grade,
                    target.parent_id == null ? null : getAccount(db, target.parent_id), 자리);
    } catch (e) {
      return send(res, 502, { error: "하랑지점에 넣지 못했습니다 — " + (e && e.message ? e.message : "") });
    }
    return send(res, 200, { ok: true });
  }

  // 직급 바꾸기 — 승인 때 잘못 고른 직급을 고친다(2026-09-10 사용자: 「BM으로 실수로 했는데」).
  // 총관리자는 전원, 그 밖의 승인권자는 자기 하위 트리만. 총관리자의 직급은 총관리자만 건드린다.
  // 하랑지점 명단의 직급도 같이 맞춘다(승인자 세션으로, 실패는 기록만) — 두 곳이 어긋나지 않게.
  if (req.method === "POST" && path === "/admin/set-grade") {
    if (!canApprove(db, me)) return send(res, 403, { error: "승인 권한이 없습니다." });
    const { 대상, 직급 } = await readJson(req);
    const target = getAccount(db, Number(대상));
    if (!target) return send(res, 404, { error: "대상 계정을 찾을 수 없습니다." });
    if (target.status !== "승인") return send(res, 400, { error: "승인된 계정만 직급을 바꿀 수 있습니다." });
    if (!listGrades(db).some((g) => g.code === 직급)) return send(res, 400, { error: "직급 코드가 올바르지 않습니다." });
    if (!me.is_admin && (target.is_admin || !isDescendantOf(db, target.id, me.id))) {
      return send(res, 403, { error: "권한 범위 밖의 계정입니다." });
    }
    if (직급이높나(직급)) return send(res, 403, { error: "자기보다 높은 직급은 총관리자만 줄 수 있습니다." });
    db.prepare("UPDATE accounts SET grade = ? WHERE id = ?").run(직급, target.id);
    console.log(`직급 고침: ${target.email} ${target.grade || "-"} → ${직급} — ${me.email}`);
    const auth = req.headers.authorization;
    if (auth) {
      fetch(BRANCH_API + "/admin/members", {
        method: "POST",
        headers: { Authorization: auth, "Content-Type": "application/json" },
        body: JSON.stringify({ email: String(target.email).toLowerCase(), role: ROLE_OF_GRADE[직급] || "팀원" })
      }).then(async (r) => {
        if (!r.ok) throw new Error(r.status + " " + ((await r.json().catch(() => ({}))).error || ""));
      }).catch((e) => console.error("하랑지점 직급 맞추기 실패:", target.email, e && e.message));
    }
    return send(res, 200, { ok: true });
  }

  // 관리자 임명·회수는 총관리자 전용 (기존 결정 유지)
  if (req.method === "POST" && path === "/admin/set-admin") {
    if (!me.is_admin) return send(res, 403, { error: "총관리자만 가능합니다." });
    const { 대상, 임명 } = await readJson(req);
    const target = getAccount(db, Number(대상));
    if (!target) return send(res, 404, { error: "대상 계정을 찾을 수 없습니다." });
    if (target.id === me.id) return send(res, 400, { error: "자기 권한은 바꿀 수 없습니다." });
    setAdmin(db, target.id, !!임명);
    return send(res, 200, { ok: true });
  }

  return send(res, 404, { error: "없는 경로입니다." });
}

const server = createServer((req, res) => {
  cors(req, res);
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  let url;
  try { url = new URL(req.url, "http://localhost"); }
  catch { return send(res, 400, { error: "주소 형식이 올바르지 않습니다." }); }
  route(req, res, url).catch((err) => {
    if (res.headersSent) { res.destroy(); return; }
    const msg = err && err.message ? err.message : "처리 중 오류가 발생했습니다.";
    if (err && err.status) return send(res, err.status, { error: msg });
    // 구글 토큰 검증 실패는 사용자 쪽 문제이므로 400, 나머지는 500
    // (「JSON」은 뺐다 — 서버 파일이 깨진 것까지 입력 오류로 보이고 속사정이 화면에 새었다)
    if (/토큰|형식|앱의|발급자|만료|미인증/.test(msg)) return send(res, 400, { error: msg });
    // 속사정을 그대로 내보내면 사용자는 "fetch failed" 같은 말을 보고 자기 입력을 고치려 든다.
    // 로그에는 원문을 남기고 화면에는 무엇을 하면 되는지만 알린다(2026-09-06).
    console.error("처리 실패:", url.pathname, msg);
    const 망 = /fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket|network|timeout|aborted/i.test(msg);
    send(res, 망 ? 503 : 500, {
      error: 망
        ? "서버가 외부와 연결되지 않았습니다. 입력은 그대로 두고 잠시 뒤 다시 눌러 주세요."
        : "서버에서 처리하지 못했습니다. 잠시 뒤 다시 시도해 주세요."
    });
  });
});

// 올려만 놓고 안 붙인 캡처는 하루 뒤 지운다
function 캡처청소() {
  for (const rel of purgeLooseReqShots(db, new Date(Date.now() - 86400e3).toISOString())) {
    try { unlinkSync(join(REQ_DIR, rel)); } catch (e) { /* 이미 없음 */ }
  }
}
setInterval(캡처청소, 86400e3).unref();

server.listen(PORT, () => {
  캡처청소();
  console.log(`마이가디언 인증 서버 :${PORT} — DB ${DB_FILE}`);
  if (!ORIGINS.length) console.warn("ALLOWED_ORIGINS가 비어 있어 브라우저 호출이 차단됩니다.");
  if (!BOOTSTRAP.length) console.warn("BOOTSTRAP_ADMINS가 비어 있어 첫 총관리자를 만들 수 없습니다.");
});

export { server, db };
