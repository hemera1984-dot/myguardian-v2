// 고객관리 화면 스크립트 — index.html 에서 떼어 냄(2026-10-10, 105KB 한 파일이 고치기 위험해서). 화면 마크업·스타일은 index.html.
    (function () {
      "use strict";
      var CODE_RE = /^C-\d{4}-\d{3}$/;
      var CAT = { transfer: "이관", valueup: "밸류업", contract: "계약", referral: "지인" };
      // 진행상태 — 전화·미팅 결과를 목록에서 바로 읽기 위한 분류 (2026-07-20 사용자 요구).
      // v1 파이프라인 단계(영업 퍼널)와 다르다: 순서 없는 결과 태그이며, 값은 profile.json 최상위에 저장한다
      var STATUS = ["다시 전화", "미팅 예정", "미팅 완료", "보류", "거절", "일정 취소"];
      var ST_CLASS = {
        "다시 전화": "st-recall", "미팅 예정": "st-meet", "미팅 완료": "st-met",
        "보류": "st-hold", "거절": "st-reject", "일정 취소": "st-cancel"
      };
      function custStatus(c) { return c.profile["진행상태"] || ""; }
      // 상품명에서 사례 검색용 담보 키워드 추출 — 매칭 없으면 링크를 만들지 않는다
      var CASE_KEYWORDS = ["암", "실손", "종신", "정기", "치매", "간병", "운전자", "치아", "어린이", "상해", "연금", "저축", "변액", "화재", "유병", "뇌", "심장", "건강"];
      function caseKeyword(name) {
        for (var i = 0; i < CASE_KEYWORDS.length; i++) {
          if (String(name).indexOf(CASE_KEYWORDS[i]) >= 0) return CASE_KEYWORDS[i];
        }
        return null;
      }
      var ALL = [];
      // 지금 목록이 어디서 왔는가 — "폴더" 또는 "서버". 저장 경로와 편집 가능 여부가 갈린다.
      var SOURCE = "폴더";
      var state = { q: "", cat: "", st: "", view: "all", sort: "meet", sel: null };
      var picked = {};   // 목록에서 체크한 고객 코드 — 분류를 한 번에 바꾼다(2026-10-22 팀원 건의)
      var $ = function (id) { return document.getElementById(id); };

      var esc = window.mg.esc;

      var ROOT_HANDLE = null; // 쓰기 가능 연결일 때만 설정 (메모 저장·신규 등록)

      // 폴더 연결 — File System Access API 우선(쓰기 포함), 미지원 시 디렉터리 입력(읽기 전용)
      $("btn-connect").addEventListener("click", function () {
        if (window.showDirectoryPicker) {
          window.showDirectoryPicker({ mode: "readwrite" }).then(function (root) {
            ROOT_HANDLE = root;
            scanHandle(root);
          }).catch(function () {});
        } else {
          $("dir-input").click();
        }
      });
      $("dir-input").addEventListener("change", function (e) {
        scanFileList(Array.prototype.slice.call(e.target.files));
      });

      var CAN_CREATE = false; // 연결 루트가 단일 고객 저장소일 때만 신규 등록 허용

      function scanHandle(root) {
        var rootHasCodes = false;
        // 각 호출이 자기 하위 결과만 반환하는 순수 재귀 — 공유 배열 누적 금지 (중복 적재 버그 방지)
        async function walk(dir, depth) {
          var out = [];
          for await (var entry of dir.values()) {
            if (entry.kind !== "directory") continue;
            if (CODE_RE.test(entry.name)) {
              if (depth === 0) rootHasCodes = true;
              var c = await readCustomer(entry, dir);
              if (c) out.push(c);
            } else if (depth < 2) {
              out = out.concat(await walk(entry, depth + 1));
            }
          }
          return out;
        }
        async function readCustomer(dirHandle, parentHandle) {
          try {
            var fh = await dirHandle.getFileHandle("profile.json");
            var profile = JSON.parse(await (await fh.getFile()).text());
            var policies = { policies: [] };
            try {
              var ph = await dirHandle.getFileHandle("policies.json");
              policies = JSON.parse(await (await ph.getFile()).text());
            } catch (e) {}
            var memoText = null;
            try {
              var mh = await dirHandle.getFileHandle("memo.md");
              memoText = await (await mh.getFile()).text();
            } catch (e) {}
            return { code: dirHandle.name, profile: profile, policies: policies, handle: dirHandle, parent: parentHandle, memoText: memoText };
          } catch (e) { return null; }
        }
        walk(root, 0).then(function (found) {
          CAN_CREATE = !!ROOT_HANDLE && (rootHasCodes || found.length === 0);
          $("btn-new").hidden = !CAN_CREATE;
          onLoaded(found, root.name);
        });
      }

      function scanFileList(files) {
        var byFolder = {};
        files.forEach(function (f) {
          var parts = (f.webkitRelativePath || "").split("/");
          for (var i = 0; i < parts.length - 1; i++) {
            if (CODE_RE.test(parts[i])) {
              var key = parts.slice(0, i + 1).join("/");
              byFolder[key] = byFolder[key] || {};
              byFolder[key][parts[parts.length - 1]] = f;
            }
          }
        });
        var jobs = Object.keys(byFolder).map(function (key) {
          var group = byFolder[key];
          if (!group["profile.json"]) return Promise.resolve(null);
          var code = key.split("/").pop();
          return group["profile.json"].text().then(function (t) {
            var profile = JSON.parse(t);
            if (group["policies.json"]) {
              return group["policies.json"].text().then(function (pt) {
                return { code: code, profile: profile, policies: JSON.parse(pt) };
              });
            }
            return { code: code, profile: profile, policies: { policies: [] } };
          }).catch(function () { return null; });
        });
        Promise.all(jobs).then(function (list) {
          onLoaded(list.filter(Boolean), "선택한 폴더");
        });
      }

      function onLoaded(list, rootName) {
        // 고객코드 중복 검출 — 조용히 덮어쓰지 않고 알린다
        var seen = {};
        var dupCodes = [];
        var unique = [];
        list.forEach(function (c) {
          if (seen[c.code]) {
            if (dupCodes.indexOf(c.code) < 0) dupCodes.push(c.code);
            return;
          }
          seen[c.code] = true;
          unique.push(c);
        });
        var dupNote = dupCodes.length
          ? " 중복 코드 " + dupCodes.length + "건은 첫 폴더만 표시: " + dupCodes.join(", ") + "."
          : "";
        ALL = unique.sort(function (a, b) { return a.code < b.code ? -1 : 1; });
        $("connect-box").innerHTML = "<div><strong>연결됨: " + esc(rootName) + "</strong><span>고객 " + ALL.length + "명을 불러왔습니다. "
          + (SOURCE === "서버" ? "서버가 서버 열쇠로 풀어 내 고객만 보냈습니다."
              : SOURCE === "남" ? "총관리자 열람으로 열었습니다. 읽기 전용입니다."
              : "아직 이 PC 안에만 있습니다.")
          + esc(dupNote) + "</span></div>";
        $("work-block").hidden = false;
        renderList();
      }

      function v1(c) { return c.profile["v1원본"] || c.profile; }
      function nameOf(c) { return v1(c).customerName || "이름 미기재"; }
      function catOf(c) { var o = v1(c); return o.category || o["카테고리"] || ""; }

      // ── 날짜 — 오늘 기준 며칠 (+ 앞으로, - 지남)
      var DAYS = "일월화수목금토";
      function dayDiff(iso) {
        var t = new Date(localDate() + "T00:00:00");
        return Math.round((new Date(String(iso).slice(0, 10) + "T00:00:00") - t) / 864e5);
      }
      function md(iso) { var x = new Date(String(iso).slice(0, 10) + "T00:00:00"); return (x.getMonth() + 1) + "." + x.getDate() + " " + DAYS.charAt(x.getDay()); }

      // ── 기록 — profile.기록 = [{일자, 방법, 내용, 무효?}]. 지우지 않고 무효로 긋는다(해외 CRM 공통).
      // 메모 한 칸(memoText)은 「이전 메모」로 남겨 둔다 — 옛 고객의 상담 내용이 사라지지 않게
      function records(c) { return c.profile["기록"] || []; }
      function pins(c) { return c.profile["고정메모"] || []; }
      // 다음 할 일 — 날짜는 v1원본.nextContactDate(홈이 읽는 자리), 내용은 profile.다음할일. 끝낼 때까지 남는다
      function todoText(c) { return c.profile["다음할일"] || ""; }
      function cycleOf(c) { return Number(c.profile["연락주기"]) || 60; }
      function upMeeting(c) {
        return meetings(c).filter(function (m) { return m && m["상태"] === "예정" && m["일자"]; })
          .sort(function (a, b) { return a["일자"] < b["일자"] ? -1 : 1; })[0] || null;
      }
      function lastDone(c) {
        var best = null;
        meetings(c).forEach(function (m) { if (m && m["상태"] === "완료" && m["일자"] && (!best || m["일자"] > best)) best = m["일자"]; });
        return best;
      }
      // 마지막 연락 — 무효가 아닌 기록과 완료한 미팅 중 가장 늦은 날
      function lastContact(c) {
        var best = lastDone(c);
        records(c).forEach(function (r) { if (r && !r["무효"] && r["일자"] && (!best || r["일자"] > best)) best = r["일자"]; });
        return best;
      }
      function agoText(a) { return a === null ? "연락 기록 없음" : a <= 0 ? "오늘 연락" : "마지막 연락 " + a + "일 전"; }
      // 연락할 고객 — 규칙은 assets/mg-today.js 한 곳(홈 「오늘」의 연락 줄과 같다)
      function callReason(c) { var r = window.mgToday.callReason(c.profile); return r ? r.text : ""; }
      function isQuiet(c) {
        if (custStatus(c) === "거절") return false;
        var l = lastContact(c);
        return l !== null && -dayDiff(l) > cycleOf(c);
      }

      // ── 보기 단추 — 숫자는 지금 목록 기준
      var VIEWS = [
        ["all", "전체", function () { return true; }],
        ["call", "연락할 고객", function (c) { return !!callReason(c); }],
        ["week", "이번 주 미팅", function (c) { var m = upMeeting(c); return m && dayDiff(m["일자"]) >= 0 && dayDiff(m["일자"]) <= 6; }],
        ["late", "정리 안 한 미팅", function (c) { var m = upMeeting(c); return m && dayDiff(m["일자"]) < 0; }],
        ["quiet", "연락 끊김", isQuiet],
        ["none", "미분류", function (c) { return !custStatus(c); }]
      ];
      function renderViews() {
        $("views").innerHTML = VIEWS.map(function (v) {
          var n = ALL.filter(v[2]).length;
          return '<button type="button" data-view="' + v[0] + '" class="' + (state.view === v[0] ? "on" : "") + (v[0] !== "all" && v[0] !== "none" && n ? " alert" : "") + '">'
            + esc(v[1]) + ' <b>' + n + "</b></button>";
        }).join("");
      }

      // 진행상태 거르기 — 거절만, 다시 전화만 … 「기계약」은 보유보험이 한 건이라도 있는 고객(2026-10-22 팀원 건의)
      function polCount(c) { return ((c.policies && c.policies.policies) || []).length; }
      function stMatch(c, st) {
        if (st === "__none") return !custStatus(c);
        if (st === "__holder") return polCount(c) > 0;
        return custStatus(c) === st;
      }
      function renderStFilter() {
        var n = function (st) { return ALL.filter(function (c) { return stMatch(c, st); }).length; };
        $("f-st").innerHTML = '<option value="">상태 전체</option>'
          + STATUS.map(function (s) { return '<option value="' + esc(s) + '">' + esc(s) + " " + n(s) + "</option>"; }).join("")
          + '<option value="__none">미분류 ' + n("__none") + "</option>"
          + '<option value="__holder">기계약(보유보험 있음) ' + n("__holder") + "</option>";
        $("f-st").value = state.st;
      }

      // 초성 검색 — 「ㄱㅁㅅ」로 김민수를 찾는다(국내 설계사 앱 공통)
      var CHO = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ";
      function choseong(s) {
        return String(s).replace(/[가-힣]/g, function (ch) { return CHO.charAt(Math.floor((ch.charCodeAt(0) - 0xac00) / 588)); });
      }
      function filtered() {
        var q = state.q.toLowerCase().replace(/\s+/g, "");
        var view = (VIEWS.find(function (v) { return v[0] === state.view; }) || VIEWS[0])[2];
        var list = ALL.filter(function (c) {
          var o = v1(c);
          if (state.cat && (state.cat === "__none" ? !!catOf(c) : catOf(c) !== state.cat)) return false;
          if (state.st && !stMatch(c, state.st)) return false;
          if (!view(c)) return false;
          if (q) {
            var name = String(o.customerName || "").replace(/\s+/g, "");
            var hay = (c.code + " " + name + " " + choseong(name) + " " + String(o.phone || "").replace(/\D/g, "") + " "
              + (o.memo || "") + " " + records(c).map(function (r) { return r["내용"]; }).join(" ")).toLowerCase();
            if (hay.indexOf(q) < 0) return false;
          }
          return true;
        });
        var by = {
          meet: function (c) { var m = upMeeting(c); return m ? "0" + m["일자"] : "1" + nameOf(c); },
          quiet: function (c) { return lastContact(c) || "0000"; },
          name: nameOf,
          code: function (c) { return c.code; }
        }[state.sort] || nameOf;
        return list.sort(function (a, b) { var x = by(a), y = by(b); return x < y ? -1 : x > y ? 1 : (a.code < b.code ? -1 : 1); });
      }

      var DETAIL_EMPTY = '<div style="padding:26px 0"><img class="empty-illust" src="../assets/img/empty-client.svg" alt=""><strong>고객을 선택하세요</strong><p>목록에서 고객을 누르면 기록·미팅·보유보험이 열립니다.</p></div>';

      function rowHtml(c) {
        var st = custStatus(c), m = upMeeting(c), why = callReason(c), l = lastContact(c);
        var sub = [];
        if (m) sub.push('<span class="' + (dayDiff(m["일자"]) < 0 ? "cu-late" : "cu-next") + '">' + (dayDiff(m["일자"]) < 0 ? "정리 안 함 · " : "") + esc(String(m["차수"])) + "차 " + md(m["일자"]) + "</span>");
        var nc = v1(c).nextContactDate;
        if (nc) sub.push('<span class="' + (dayDiff(nc) <= 0 ? "cu-due" : "cu-next") + '">' + md(nc) + " · " + esc(todoText(c) || "다음 연락") + "</span>");
        else if (why) sub.push("<span>" + esc(why) + "</span>");
        sub.push('<span class="' + (isQuiet(c) ? "cu-late" : "") + '">' + agoText(l === null ? null : -dayDiff(l)) + "</span>");
        var pick = 쓸수있나(c)
          ? '<label class="cu-pick" title="골라서 분류 바꾸기"><input type="checkbox" data-pick="' + esc(c.code) + '"' + (picked[c.code] ? " checked" : "") + ' aria-label="' + esc(nameOf(c)) + ' 고르기"></label>'
          : "<span></span>";
        return '<div class="case-row' + (c.code === state.sel ? " active" : "") + (picked[c.code] ? " picked" : "") + '" tabindex="0" role="button" data-code="' + esc(c.code) + '">'
          + pick + '<div class="cu-n">' + esc(nameOf(c)) + "<small>" + esc(CAT[catOf(c)] || catOf(c) || "미분류") + "</small></div>"
          + '<div class="cu-st' + (st === "다시 전화" ? " call" : "") + '">' + esc(st || "미분류") + "</div>"
          + '<div class="cu-sub">' + sub.join("") + "</div></div>";
      }

      function renderList() {
        renderViews();
        renderStFilter();
        renderCatFilter();
        var list = filtered();
        $("result-count").textContent = list.length + "명";
        // 선택 고객이 현재 결과에 없으면 상세도 함께 비운다 (목록-상세 상태 일치)
        if (state.sel && !list.some(function (c) { return c.code === state.sel; })) {
          state.sel = null;
          $("detail").innerHTML = DETAIL_EMPTY;
          $("work-grid").classList.remove("show-detail");
          $("work-block").classList.remove("reading");
        }
        $("rows").innerHTML = list.length ? list.map(rowHtml).join("") : '<div class="list-empty">이 보기에 해당하는 고객이 없습니다.</div>';
        renderBulk(list);
        if (!$("board").hidden) renderBoard();
      }

      // 단계 보기 — 진행상태 칸반. 옮기기는 상세의 진행상태로 한다(끌어 놓기는 폰에서 손이 많이 간다)
      function renderBoard() {
        var list = filtered();
        $("board").innerHTML = STATUS.concat([""]).map(function (s) {
          var cs = list.filter(function (c) { return custStatus(c) === s; });
          return '<div class="cu-col"><h3>' + esc(s || "미분류") + "<b>" + cs.length + "</b></h3>"
            + cs.map(function (c) {
                var m = upMeeting(c);
                return '<button type="button" class="cu-card" data-code="' + esc(c.code) + '"><b>' + esc(nameOf(c)) + "</b>"
                  + esc(m ? m["차수"] + "차 " + md(m["일자"]) : callReason(c) || CAT[catOf(c)] || "") + "</button>";
              }).join("") + "</div>";
        }).join("");
      }

      var ICON = {
        tel: '<svg viewBox="0 0 24 24"><path d="M6.5 4h3l1.5 4-2 1.5a11 11 0 0 0 5.5 5.5l1.5-2 4 1.5v3a2 2 0 0 1-2 2A15 15 0 0 1 4.5 6a2 2 0 0 1 2-2z"/></svg>',
        sms: '<svg viewBox="0 0 24 24"><path d="M5 5h14v11h-8l-4 3.5V16H5z"/></svg>',
        cal: '<svg viewBox="0 0 24 24"><rect x="4" y="5" width="16" height="15" rx="1"/><path d="M4 10h16M9 3v4M15 3v4"/></svg>'
      };
      var PIN_KEYS = ["호칭", "연락 시간", "주의", "소개", "관심사", "기타"];
      var WAYS = ["전화", "문자", "대면", "기타"];
      var ui = { tab: "log", way: "전화", kind: "", pinOpen: false };

      function renderDetail(c) {
        var o = v1(c), w = 쓸수있나(c), cd = esc(c.code);
        var pols = c.policies.policies || [];
        var st = custStatus(c), m = upMeeting(c), l = lastContact(c), nc = o.nextContactDate;
        // 같은 고객을 다시 그릴 때(저장 뒤) 쓰던 글을 살린다
        var 초안 = {};
        ["memo-edit", "rec-note", "rec-todo", "pin-val"].forEach(function (id) { var el = $(id); if (el && el.dataset.code === c.code) 초안[id] = el.value; });
        var gender = o.gender === "male" ? "남" : o.gender === "female" ? "여" : o.gender;

        var head = '<button class="btn cu-back" type="button" id="cu-back">← 고객 목록</button>'
          + '<div class="cu-head"><div class="cu-head-top"><div><h2>' + esc(nameOf(c)) + "<small>" + cd + "</small></h2>"
          + '<div class="cu-meta">' + esc([CAT[catOf(c)] || catOf(c), o.age ? o.age + "세" : "", gender, o.address].filter(Boolean).join(" · ")) + "</div></div>"
          + (w ? '<div class="cu-sels"><select class="cu-sel" id="cat-sel" data-code="' + cd + '" aria-label="분류">' + catOptions(catOf(c), true) + "</select>"
                + '<select class="cu-sel" id="st-sel" data-code="' + cd + '" aria-label="진행상태"><option value="">미분류</option>'
                + STATUS.map(function (s) { return "<option" + (s === st ? " selected" : "") + ">" + esc(s) + "</option>"; }).join("") + "</select></div>"
              : '<span class="cu-meta">' + esc(st || "미분류") + "</span>")
          + "</div>"
          + '<div class="cu-facts">'
          + '<div class="cu-fact"><div class="k">다음 미팅</div><div class="v' + (m && dayDiff(m["일자"]) < 0 ? " cu-late" : "") + '">' + (m ? (dayDiff(m["일자"]) < 0 ? "정리 안 함 · " : "") + esc(String(m["차수"])) + "차 " + md(m["일자"]) : "없음") + "</div></div>"
          + '<div class="cu-fact"><div class="k">마지막 연락</div><div class="v' + (isQuiet(c) ? " cu-late" : "") + '">' + (l === null ? "기록 없음" : -dayDiff(l) <= 0 ? "오늘" : -dayDiff(l) + "일 전") + "</div></div>"
          + '<div class="cu-fact"><div class="k">다음 할 일' + (w && (nc || todoText(c)) ? ' <button class="cu-link" type="button" id="todo-done" style="padding:0 0 0 6px;font-size:11px">끝냄</button>' : "") + '</div><div class="v' + (nc && dayDiff(nc) <= 0 ? " cu-due" : "") + '">' + (nc ? md(nc) : todoText(c) ? "날짜 없음" : "없음") + (todoText(c) ? "<small>" + esc(todoText(c)) + "</small>" : "") + "</div></div>"
          + '<div class="cu-fact"><div class="k">보유보험</div><div class="v">' + pols.length + "건</div></div></div>"
          + '<div class="cu-acts">'
          + (o.phone ? '<a class="btn" href="tel:' + esc(String(o.phone).replace(/\D/g, "")) + '">' + ICON.tel + "전화</a>"
              + '<a class="btn" href="sms:' + esc(String(o.phone).replace(/\D/g, "")) + '">' + ICON.sms + "문자</a>" : "")
          + (w ? '<button class="btn" type="button" data-go="meet">' + ICON.cal + "미팅 잡기</button>"
              + '<button class="btn btn-primary" type="button" data-go="log">기록 남기기</button>' : "")
          + '<span class="cu-msg" id="status-msg"></span></div></div>';

        var ps = pins(c);
        var pinHtml = '<div class="cu-pins-h"><span>꼭 알 것</span>' + (w ? '<button class="cu-link" type="button" id="pin-toggle">' + (ui.pinOpen ? "닫기" : "+ 추가") + "</button>" : "") + "</div>"
          + '<div class="cu-pins">'
          + (ps.length ? ps.map(function (p, i) {
                return '<div class="cu-pin"><b>' + esc(p["항목"]) + "</b><span>" + esc(p["내용"]) + "</span>"
                  + (w ? '<button class="cu-link" type="button" data-pin-del="' + i + '" aria-label="' + esc(p["항목"]) + ' 지우기">지우기</button>' : "") + "</div>";
              }).join("")
            : '<div class="cu-pin"><span style="color:var(--platform-faint)">호칭·연락 가능한 시간·주의할 점을 적어 두면 여기 늘 보입니다.</span></div>')
          + (w && ui.pinOpen ? '<div class="cu-pin-add"><select class="cu-sel" id="pin-key" aria-label="항목">' + PIN_KEYS.map(function (k) { return "<option>" + k + "</option>"; }).join("") + "</select>"
              + '<input id="pin-val" data-code="' + cd + '" placeholder="예: 평일 저녁 7시 이후" aria-label="내용"><button class="btn" type="button" id="pin-add">추가</button></div>' : "")
          + '<span class="cu-msg" id="pin-msg"></span></div>';

        var recs = records(c);
        var tabs = [["log", "기록", recs.filter(function (r) { return !r["무효"]; }).length], ["meet", "미팅", meetings(c).length], ["pol", "보유보험", pols.length], ["info", "정보·관리", ""]];
        var tabHtml = '<div class="cu-tabs" role="tablist">' + tabs.map(function (t) {
          return '<button type="button" role="tab" aria-selected="' + (ui.tab === t[0]) + '" data-tab="' + t[0] + '" class="' + (ui.tab === t[0] ? "on" : "") + '">' + t[1] + (t[2] !== "" ? "<b>" + t[2] + "</b>" : "") + "</button>";
        }).join("") + "</div>";

        var body = "";
        if (ui.tab === "log") body = logTab(c, w);
        else if (ui.tab === "meet") body = meetingSection(c).replace("<h3>미팅 일정</h3>", "");
        else if (ui.tab === "pol") body = pols.length ? pols.map(function (p) {
            var name = p.productName || p.insuranceProduct || "상품명 미기재", kw = caseKeyword(name);
            return '<div class="cu-pol"><div><b>' + esc(name) + "</b><br><span>"
              + esc([p.monthlyPremium ? "월 " + Number(p.monthlyPremium).toLocaleString() + "원" : "", p.contractDate ? String(p.contractDate).slice(0, 10) + " 계약" : ""].filter(Boolean).join(" · ") || "세부 미기재")
              + "</span></div>" + (kw ? '<a class="cu-link" href="../cases/?q=' + encodeURIComponent(kw) + '">관련 사례</a>' : "<span></span>") + "</div>";
          }).join("") : '<p class="cu-empty">등록된 보유보험이 없습니다.</p>';
        else body = infoTab(c, o, w, gender);

        $("detail").innerHTML = '<div class="case-detail-body">' + head + pinHtml + tabHtml + body + "</div>";
        Object.keys(초안).forEach(function (id) { if ($(id)) $(id).value = 초안[id]; });
      }

      function logTab(c, w) {
        var cd = esc(c.code);
        var items = records(c).map(function (r, i) { return { at: r["일자"] || "", way: r["방법"] || "기타", text: r["내용"] || "", void: !!r["무효"], i: i }; });
        meetings(c).forEach(function (m) {
          if (m && m["일자"] && m["상태"] !== "예정") items.push({ at: m["일자"], way: "미팅", text: m["차수"] + "차 미팅 " + m["상태"], meet: true });
        });
        items.sort(function (a, b) { return a.at < b.at ? 1 : a.at > b.at ? -1 : 0; });
        var shown = items.filter(function (it) { return !ui.kind || it.way === ui.kind; });
        var h = "";
        if (w) {
          h += '<div class="cu-composer"><div class="cu-ways" role="group" aria-label="연락 방법">' + WAYS.map(function (x) {
              return '<button type="button" data-way="' + x + '" class="' + (ui.way === x ? "on" : "") + '" aria-pressed="' + (ui.way === x) + '">' + x + "</button>";
            }).join("") + "</div>"
            + '<textarea id="rec-note" data-code="' + cd + '" aria-label="기록 내용" placeholder="무슨 이야기를 했나요 — 예: 다음 주 수요일 저녁 가능, 자녀 보험 비교안 요청"></textarea>'
            + '<div class="cu-foot"><span>다음 할 일</span><input id="rec-todo" data-code="' + cd + '" style="flex:1;min-width:150px" placeholder="예: 자녀 보험 비교안 전달" aria-label="다음 할 일"><input type="date" id="rec-next" aria-label="다음 할 일 날짜">'
            + '<span class="cu-msg" id="rec-msg"></span><button class="btn btn-primary" type="button" id="rec-save" data-code="' + cd + '">기록</button></div></div>';
        }
        if (items.length) {
          h += '<div class="cu-filter" role="group" aria-label="기록 종류">' + [["", "전부"]].concat(WAYS.concat(["미팅"]).map(function (x) { return [x, x]; })).map(function (k) {
            return '<button type="button" data-kind="' + k[0] + '" class="' + (ui.kind === k[0] ? "on" : "") + '">' + k[1] + "</button>";
          }).join("") + "</div>";
        }
        h += '<ul class="cu-tl">' + shown.map(function (it) {
          var ago = -dayDiff(it.at);
          return '<li class="' + (it.void ? "void" : "") + '"><time>' + (it.at ? md(it.at) : "") + "<small>" + (it.at ? (ago <= 0 ? "오늘" : ago + "일 전") : "") + "</small></time>"
            + '<div class="what"><span class="tag' + (it.meet || it.way === "대면" ? " meet" : "") + '">' + esc(it.way) + "</span>" + esc(it.text) + (it.void ? " (무효)" : "") + "</div>"
            + (w && it.i !== undefined ? '<button type="button" class="cu-link" data-rec-void="' + it.i + '">' + (it.void ? "되살리기" : "무효") + "</button>" : "<span></span>") + "</li>";
        }).join("") + "</ul>";
        if (!shown.length) h += '<p class="cu-empty">' + (items.length ? "이 종류의 기록이 없습니다." : "아직 기록이 없습니다. 통화나 미팅이 끝나면 한 줄 남기세요.") + "</p>";
        // 예전 메모 한 칸 — 기록이 생기기 전 상담 내용. 지우지 않고 접어 둔다
        var memo = memoSection(c, v1(c));
        if (memo) h += '<details class="cu-old"' + (records(c).length ? "" : " open") + "><summary>이전 메모</summary>" + memo.replace("<h3>메모</h3>", "") + "</details>";
        return h;
      }

      function infoTab(c, o, w, gender) {
        var cd = esc(c.code);
        var fields = [
          ["고객코드", c.code],
          ["카테고리", CAT[catOf(c)] || catOf(c) || "미분류"],
          ["연락처", o.phone],
          ["나이·성별", [o.age, gender].filter(Boolean).join(" · ")],
          ["주소", o.address]
        ].filter(function (f) { return f[1]; });
        var cyc = cycleOf(c);
        return '<dl class="cu-info">' + fields.map(function (f) { return "<dt>" + esc(f[0]) + "</dt><dd>" + esc(f[1]) + "</dd>"; }).join("")
          + "<dt>다음 할 일</dt><dd>" + (w ? '<input id="nc-todo" style="width:min(100%,260px)" value="' + esc(todoText(c)) + '" placeholder="내용" aria-label="다음 할 일 내용"> <input type="date" id="nc-date" value="' + esc(o.nextContactDate || "") + '" aria-label="다음 할 일 날짜">' : esc([o.nextContactDate, todoText(c)].filter(Boolean).join(" · ") || "없음")) + "</dd>"
          + "<dt>연락 주기</dt><dd>" + (w ? '<select id="cycle-sel" data-code="' + cd + '" aria-label="연락 주기">' + [30, 60, 90, 180].map(function (n) { return '<option value="' + n + '"' + (n === cyc ? " selected" : "") + ">" + n + "일마다</option>"; }).join("") + "</select>"
              + ' <span class="cu-msg">넘기면 「연락 끊김」에 뜹니다</span>' : cyc + "일마다") + "</dd></dl>"
          + '<p class="cu-msg" id="info-msg"></p>'
          + mgmtSection(c, o).replace("<h3>관리</h3>", '<h3 class="cu-sec">관리</h3>');
      }

      // 고객 관리 — 이관(사본 생성)·삭제. 쓰기 연결일 때만 노출된다.
      // 이관은 사본 생성·검증까지만 한다. 원본 정리는 반드시 별도의 삭제 절차로 —
      // FSA에는 잠금이 없어 검증과 자동 삭제를 잇는 어떤 구현도 경합 창이 생긴다 (Codex 6차)
      function mgmtSection(c, o) {
        // 서버 고객은 삭제만 — 이관은 폴더 사본이라 서버 고객에는 해당하지 않는다
        if (!c.handle && SOURCE === "서버") {
          return "<h3>관리</h3>"
            + '<div id="mgmt-box" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">'
            + '<button class="btn btn-danger" type="button" id="cust-del" data-code="' + esc(c.code) + '">고객 삭제</button>'
            + '<span id="mgmt-msg" style="font-size:0.83rem;color:var(--platform-muted)"></span>'
            + "</div>";
        }
        if (!c.handle || !c.parent) return "";
        return "<h3>관리</h3>"
          + '<div id="mgmt-box" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">'
          + '<button class="btn" type="button" id="cust-move" data-code="' + esc(c.code) + '">다른 FC 저장소로 이관 (사본 생성)</button>'
          + '<button class="btn btn-danger" type="button" id="cust-del" data-code="' + esc(c.code) + '">고객 삭제</button>'
          + '<span id="mgmt-msg" style="font-size:0.83rem;color:var(--platform-muted)"></span>'
          + "</div>";
      }

      async function copyDir(srcDir, dstDir) {
        for await (var entry of srcDir.values()) {
          if (entry.kind === "file") {
            var f = await entry.getFile();
            var nfh = await dstDir.getFileHandle(entry.name, { create: true });
            var w = await nfh.createWritable();
            await w.write(f);
            await w.close();
          } else {
            var nd = await dstDir.getDirectoryHandle(entry.name, { create: true });
            await copyDir(entry, nd);
          }
        }
      }

      // 이관 검증 도구 — 원본 매니페스트(경로·크기·해시)와 사본을 전건 대조한다
      async function fileSha256(file) {
        var buf = await file.arrayBuffer();
        var hash = await crypto.subtle.digest("SHA-256", buf);
        return Array.prototype.map.call(new Uint8Array(hash), function (b) {
          return b.toString(16).padStart(2, "0");
        }).join("");
      }

      async function buildManifest(dir, prefix) {
        var out = [];
        for await (var entry of dir.values()) {
          var path = (prefix ? prefix + "/" : "") + entry.name;
          if (entry.kind === "file") {
            var f = await entry.getFile();
            out.push({ path: path, size: f.size, hash: await fileSha256(f) });
          } else {
            out = out.concat(await buildManifest(entry, path));
          }
        }
        return out;
      }

      async function verifyCopy(manifest, dstRoot) {
        for (var i = 0; i < manifest.length; i++) {
          var m = manifest[i];
          var fh;
          try {
            var parts = m.path.split("/");
            var dir = dstRoot;
            for (var j = 0; j < parts.length - 1; j++) dir = await dir.getDirectoryHandle(parts[j]);
            fh = await dir.getFileHandle(parts[parts.length - 1]);
          } catch (e) {
            return m.path + " 누락";
          }
          var f = await fh.getFile();
          if (f.size !== m.size) return m.path + " 크기 불일치";
          if ((await fileSha256(f)) !== m.hash) return m.path + " 내용 불일치";
        }
        return null;
      }

      // handle이 dir 자신이거나 dir 트리 안에 있는지 — 자기 트리로의 이관을 막는다.
      // 깊이 제한 없이 전체를 순회한다 (제한이 있으면 깊은 하위 폴더가 차단을 우회한다)
      async function containsHandle(dir, handle) {
        if (await dir.isSameEntry(handle)) return true;
        for await (var entry of dir.values()) {
          if (entry.kind === "directory" && (await containsHandle(entry, handle))) return true;
        }
        return false;
      }

      function removeFromList(code, notice) {
        ALL = ALL.filter(function (x) { return x.code !== code; });
        state.sel = null;
        $("detail").innerHTML = DETAIL_EMPTY;
        renderList();
        $("connect-box").querySelector("span").textContent = "고객 " + ALL.length + "명. " + notice;
      }

      // 삭제 — 2단계 확인 후 폴더째 제거. 되돌릴 수 없으므로 고객코드를 명시해 확인한다
      function confirmDelete(c) {
        var box = $("mgmt-box");
        var o = v1(c);
        box.innerHTML = '<span style="font-size:0.88rem;color:var(--platform-denied);font-weight:600">'
          + esc(c.code) + " " + esc(o.customerName || "")
          + (c.handle ? " 폴더를 통째로 삭제합니다." : " 고객을 서버에서 삭제합니다.") + " 되돌릴 수 없습니다.</span>"
          + '<button class="btn btn-danger" type="button" id="cust-del-yes" data-code="' + esc(c.code) + '">삭제 확정</button>'
          + '<button class="btn" type="button" id="cust-del-no" data-code="' + esc(c.code) + '">취소</button>';
      }

      async function doDelete(c, btn) {
        if (btn.disabled) return;
        btn.disabled = true;
        try {
          if (c.handle) await c.parent.removeEntry(c.code, { recursive: true });
          else await window.mgVaultUI.지우기(c.code);
          // 지운 고객의 예정 미팅이 하랑지점 달력에 남지 않게 취소로 보낸다
          meetings(c).forEach(function (mt) {
            if (mt && mt["상태"] === "예정") branchPush(c, mt["차수"], mt["일자"], "취소");
          });
          removeFromList(c.code, c.code + (c.handle ? " 삭제됨." : " 서버에서 삭제됨."));
        } catch (e) {
          if (!c.handle && e && e.status === 404) return removeFromList(c.code, c.code + " 서버에 이미 없어 목록에서 뺐습니다.");
          btn.disabled = false;
          btn.textContent = c.handle ? "삭제 실패 - 권한 확인" : 저장실패문구(c, e, "삭제 실패");
        }
      }

      // 이관 — 복사 → 매니페스트 전건 검증까지. 원본은 어떤 경로로도 자동 삭제하지 않는다
      async function doMove(c, btn) {
        if (btn.disabled) return;
        var msg = $("mgmt-msg");
        var target = null;
        try {
          target = await window.showDirectoryPicker({ mode: "readwrite" });
        } catch (e) { return; } // 선택 취소
        btn.disabled = true;
        try {
          // 자기 트리 차단: 연결 저장소 안(원본 자신·하위·형제·루트 포함)으로는 이관 불가
          if (await containsHandle(ROOT_HANDLE || c.parent, target)) {
            msg.textContent = "연결된 저장소 안으로는 이관할 수 없습니다. 대상 FC의 저장소 루트를 선택하세요.";
            btn.disabled = false;
            return;
          }
          // 대상이 고객 저장소로 보이는지: mg-clients 이름이거나, 비어 있거나, C-코드 폴더 보유
          var looksStore = /^mg-clients/.test(target.name || "");
          if (!looksStore) {
            var empty = true, hasCode = false;
            for await (var te of target.values()) {
              empty = false;
              if (te.kind === "directory" && CODE_RE.test(te.name)) { hasCode = true; break; }
            }
            looksStore = empty || hasCode;
          }
          if (!looksStore) {
            msg.textContent = "대상이 고객 저장소로 보이지 않습니다. mg-clients 폴더나 고객코드 폴더가 있는 저장소 루트를 선택하세요.";
            btn.disabled = false;
            return;
          }
          var exists = true;
          try { await target.getDirectoryHandle(c.code); } catch (e) { exists = false; }
          if (exists) {
            msg.textContent = "대상 저장소에 " + c.code + " 폴더가 이미 있습니다. 정리 후 다시 시도하세요.";
            btn.disabled = false;
            return;
          }
          msg.textContent = "복사 중";
          var manifest = await buildManifest(c.handle, "");
          var dst = await target.getDirectoryHandle(c.code, { create: true });
          try {
            await copyDir(c.handle, dst);
            msg.textContent = "사본 검증 중";
            var bad = await verifyCopy(manifest, dst);
            if (bad) throw new Error("사본 검증 실패 — " + bad);
          } catch (copyErr) {
            var cleaned = true;
            try { await target.removeEntry(c.code, { recursive: true }); } catch (e2) { cleaned = false; }
            msg.textContent = "이관 실패 (" + (copyErr && copyErr.message ? copyErr.message : "복사 오류") + "). 원본은 그대로 있습니다."
              + (cleaned ? "" : " 대상 저장소의 불완전 사본 " + (target.name || "대상") + "/" + c.code + " 폴더를 수동으로 삭제하세요.");
            btn.disabled = false;
            return;
          }
          // 검증 통과 — 여기서 끝난다. 원본 정리는 별도의 삭제 절차로만 한다
          msg.textContent = "이관 사본 검증 완료 — 파일 " + manifest.length + "개 전건 일치 ("
            + (target.name || "대상 저장소") + "/" + c.code + "). 원본은 보존되어 있습니다. "
            + "대상 FC의 인수 확인 후, 이 화면의 고객 삭제로 원본을 정리하세요.";
          btn.disabled = false;
        } catch (e) {
          msg.textContent = "이관 실패: 원본은 그대로 있습니다. 폴더 권한을 확인하세요.";
          btn.disabled = false;
        }
      }

      // 진행상태 선택 — 쓰기 연결이면 버튼으로 즉시 변경, 같은 상태를 다시 누르면 해제(미분류).
      // 값은 profile.json 최상위 "진행상태"에 저장한다 (v1 이관 프로필도 동일 — v1원본은 건드리지 않는다)
      // 쓸 수 있는가 — 폴더 손잡이가 있거나(파일로 씀), 서버 금고에서 왔거나(서버로 씀).
      // 둘 다 아니면 읽기 전용 연결(디렉터리 입력)이라 편집을 열지 않는다.
      function 쓸수있나(c) { return !!c.handle || SOURCE === "서버"; }   // 남의 것은 SOURCE가 "남"이라 잠긴다

      // 미팅 차수 일정 — 빠른 일정 잡기 (2026-07-20 사용자 요구).
      // 차수 자동 제안: 취소가 아닌 미팅의 최대 차수 + 1 (1차가 취소면 다시 1차를 제안).
      // 등록/완료/취소가 진행상태를 함께 갱신한다 (미팅 예정/미팅 완료/일정 취소).
      function meetings(c) { return c.profile["미팅"] || []; }

      function nextRound(c) {
        var max = 0;
        meetings(c).forEach(function (m) {
          if (m["상태"] !== "취소") max = Math.max(max, m["차수"] || 0);
        });
        return max + 1;
      }

      var MT_BADGE = { "예정": "st-meet", "완료": "st-met", "취소": "st-cancel" };

      function meetingSection(c) {
        var list = meetings(c).map(function (m, i) { return { m: m, i: i }; })
          .sort(function (a, b) {
            return (a.m["차수"] - b.m["차수"]) || ((a.m["일자"] || "") < (b.m["일자"] || "") ? -1 : 1);
          });
        var h = ["<h3>미팅 일정</h3>"];
        if (!list.length) {
          h.push('<p style="margin:0;color:var(--platform-faint);font-size:12px">기록된 미팅이 없습니다.</p>');
        } else {
          h.push('<div class="meeting-list">');
          list.forEach(function (it) {
            var m = it.m;
            h.push('<div class="meeting-row">'
              + '<span class="badge-grade">' + esc(String(m["차수"])) + "차</span>");
            if (쓸수있나(c) && m["상태"] === "예정") {
              h.push('<input type="date" class="mt-date" value="' + esc(m["일자"] || "") + '" data-mt-idx="' + it.i + '" data-code="' + esc(c.code) + '" aria-label="' + esc(String(m["차수"])) + '차 미팅 일자 변경">');
            } else {
              h.push("<span>" + esc(m["일자"] || "") + "</span>");
            }
            h.push('<span class="badge-status ' + MT_BADGE[m["상태"]] + '">' + esc(m["상태"]) + "</span>");
            if (쓸수있나(c) && m["상태"] === "예정") {
              h.push('<button type="button" class="status-btn st-met" data-mt-act="완료" data-mt-idx="' + it.i + '" data-code="' + esc(c.code) + '">완료</button>'
                + '<button type="button" class="status-btn st-cancel" data-mt-act="취소" data-mt-idx="' + it.i + '" data-code="' + esc(c.code) + '">취소</button>');
            }
            h.push("</div>");
          });
          h.push("</div>");
        }
        if (쓸수있나(c)) {
          h.push('<div class="meeting-add">'
            + '<span class="badge-grade">' + esc(String(nextRound(c))) + "차</span>"
            + '<input type="date" id="mt-new-date" value="' + localDate() + '" aria-label="새 미팅 일자">'
            + '<button type="button" class="status-btn st-meet" id="mt-add" data-code="' + esc(c.code) + '">일정 추가</button>'
            + '<span id="mt-msg" style="font-size:0.8rem;color:var(--platform-muted)"></span>'
            + "</div>");
        }
        return h.join("");
      }

      // 프로필 쓰기 직렬화 (Codex 3차 중요1) — 같은 고객 profile.json에 동시 createWritable이
      // 열리지 않게 고객코드별 Promise 체인으로 줄 세운다. 진행상태·미팅이 이 경로를 공유한다.
      var writeChains = {};
      function queueProfileWrite(code, task) {
        var prev = writeChains[code] || Promise.resolve();
        var run = prev.catch(function () {}).then(task);
        writeChains[code] = run.catch(function () {});
        return run;
      }

      // 변경은 현재 객체가 아니라 복제본에 적용하고, 파일 커밋이 성공한 뒤에만 c.profile을 교체한다.
      // 실패 시 메모리는 손대지 않으므로 다른 성공 쓰기를 되돌리지 않는다.
      // 서버 저장 — 불러올 때 받은 갱신시각(c.stamp)을 「기준시각」으로 같이 보낸다(2026-10-10).
      // 다른 기기가 먼저 고쳤으면 서버가 409와 최신본을 준다 → 최신본으로 c를 바꾸고 make(c)로 다시 지어 한 번 더.
      // 그래서 폰에서 남긴 기록을 PC 저장이 지우지 않는다. 다른 기기에서 지워진 고객이면 그대로 실패로 넘긴다.
      async function 서버저장(c, make) {
        for (var 번 = 0; ; 번++) {
          var rec = make(c);
          if (c.stamp) rec["기준시각"] = c.stamp;
          try {
            var r = await window.mgVaultUI.올리기([rec]);
            if (r && r["시각"] && r["시각"][c.code]) c.stamp = r["시각"][c.code];
            return 번;
          } catch (e) {
            var 최신 = e.status === 409 && e.data && e.data["충돌"] && e.data["충돌"][0];
            if (!최신 || !최신["레코드"] || 번 > 0) throw e;
            c.profile = 최신["레코드"].profile || {};
            c.policies = 최신["레코드"].policies;
            c.memoText = 최신["레코드"].memoText;
            c.stamp = 최신["갱신시각"];
          }
        }
      }

      function commitProfile(c, change, msgId) {
        return queueProfileWrite(c.code, async function () {
          var draft = JSON.parse(JSON.stringify(c.profile)), 다시 = 0;
          change(draft);
          // 폴더에서 온 고객은 파일로, 서버 금고에서 온 고객은 서버로 쓴다.
          // 손잡이가 없다고 저장을 막으면 폰·태블릿에서는 아무것도 고칠 수 없다.
          if (c.handle) {
            var fh = await c.handle.getFileHandle("profile.json", { create: true });
            var w = await fh.createWritable();
            await w.write(JSON.stringify(draft, null, 1));
            await w.close();
          } else {
            다시 = await 서버저장(c, function (cc) {
              draft = JSON.parse(JSON.stringify(cc.profile));   // 최신본을 받았으면 그 위에 같은 변경을 다시 얹는다
              change(draft);
              return { "고객코드": cc.code, "profile": draft,
                "policies": cc.policies || { policies: [] },
                "memoText": cc.memoText == null ? null : cc.memoText };
            });
          }
          c.profile = draft;
          if (state.sel === c.code) renderDetail(c);   // 그 사이 다른 고객을 열었으면 그 화면을 덮지 않는다
          renderList();
          if (다시) { var 알림 = $(msgId); if (알림) 알림.textContent = "다른 기기에서 고친 내용 위에 저장했습니다."; }
          return true;
        }).catch(function (e) {
          var m = $(msgId);
          if (m) m.textContent = 저장실패문구(c, e, "저장 실패");
          return false;
        });
      }

      // 실패 문구 — 폴더 고객은 권한, 서버 고객은 서버가 준 사유, 세션이 풀렸으면 다시 로그인.
      function 저장실패문구(c, e, 머리) {
        if (c.handle) return 머리 + " - 폴더 쓰기 권한을 확인하세요.";
        if (e && e.status === 401) { 로그인붙이기(); return 머리 + " - 로그인이 풀렸습니다. 위에서 다시 로그인하세요."; }
        return 머리 + " - " + ((e && e.message) || "서버에 저장하지 못했습니다.");
      }

      // ── 하랑지점 일정 연동 (C:\projects\ourbranch\docs\myguardian-schedule-interop.md 계약) ──
      // 서버에는 고객코드 + 마스킹 표기(안*민, 010-****-3016)만 — 원본 이름·번호는 이 기기 로컬에만.
      // 로컬 우선: 전송 실패는 미팅 저장을 막지 않고 큐(localStorage)에 쌓였다가 재전송된다.
      // 하랑지점은 별도 도메인이 아니라 같은 서버의 /branch/ 밑에 붙어 있다(Caddy).
      // branch-api.insurguard.life는 다른 IP를 가리키므로 쓰지 않는다(2026-08-31 확인).
      // 로그인 토큰은 마이가디언 것을 그대로 쓴다 — 하랑지점이 같은 인증 DB를 읽는다.
      var BRANCH_API = (function () {
        var h = location.hostname;
        if (h === "localhost" || h === "127.0.0.1") return "http://localhost:8788";
        return "https://api.insurguard.life/branch";
      })();
      function maskPhone(p) {
        var d = String(p || "").replace(/\D/g, "");
        if (d.length < 8) return "";
        return d.slice(0, 3) + "-****-" + d.slice(-4);
      }
      function branchPush(c, round, date, status) {
        var o = v1(c);
        var key = "mg:" + c.code + ":" + round;
        var q;
        try { q = JSON.parse(localStorage.getItem("mg_event_queue") || "{}"); } catch (e) { q = {}; }
        q[key] = { "출처": "myguardian", "출처키": key, "종류": "고객미팅", "고객코드": c.code,
          // 이름은 그대로 보낸다 — 코드로는 부지점장이 누구를 만나는지 모른다(2026-09-27 사용자).
          // 연락처는 가린 채로만 간다(하랑지점은 쓰지 않는다).
          "표시명": String(o.customerName || "").trim(), "연락처": maskPhone(o.phone),
          "차수": round, "일시": date, "상태": status };
        try { localStorage.setItem("mg_event_queue", JSON.stringify(q)); } catch (e) {}
        branchFlush();
      }
      function branchFlush() {
        if (!BRANCH_API) return;
        var token; try { token = localStorage.getItem("mg_session"); } catch (e) {}
        if (!token) return;
        var q;
        try { q = JSON.parse(localStorage.getItem("mg_event_queue") || "{}"); } catch (e) { return; }
        Object.keys(q).forEach(function (key) {
          fetch(BRANCH_API + "/events/upsert", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": "Bearer " + token },
            body: JSON.stringify(q[key])
          }).then(function (r) {
            if (!r.ok) return; // 실패분은 큐에 남긴다
            var cur;
            try { cur = JSON.parse(localStorage.getItem("mg_event_queue") || "{}"); } catch (e) { return; }
            delete cur[key];
            try { localStorage.setItem("mg_event_queue", JSON.stringify(cur)); } catch (e) {}
          }).catch(function () {});
        });
      }
      branchFlush(); // 화면 진입 시 밀린 전송 재시도

      // mutate(draft): 복제본을 받아 미팅 배열 등을 변경한다. statusAfter는 진행상태 동기화.
      function mutateMeetings(c, mutate, statusAfter) {
        return commitProfile(c, function (draft) {
          mutate(draft);
          if (statusAfter) draft["진행상태"] = statusAfter;
        }, "mt-msg");
      }

      function saveStatus(c, value) {
        return commitProfile(c, function (draft) {
          if (value) draft["진행상태"] = value;
          else delete draft["진행상태"];
        }, "status-msg");
      }
      // 다음 연락일은 v1원본 안에 산다(홈 「오늘」이 같은 자리를 읽는다)
      function setNext(draft, d) {
        var t = draft["v1원본"] || draft;
        if (d) t.nextContactDate = d; else delete t.nextContactDate;
      }

      // 메모: 쓰기 연결(FSA)이면 편집·저장, 아니면 읽기 전용 표시. 저장 대상은 memo.md
      function memoSection(c, o) {
        var memoVal = c.memoText != null ? c.memoText : (o.memo || "");
        if (쓸수있나(c)) {
          return "<h3>메모</h3>"
            + '<textarea id="memo-edit" data-code="' + esc(c.code) + '" aria-label="상담 메모" style="width:100%;min-height:130px;font:inherit;font-size:0.93rem;line-height:1.6;border:1px solid var(--platform-line-strong);border-radius:4px;padding:10px 12px;resize:vertical">' + esc(memoVal) + "</textarea>"
            + '<p style="margin:8px 0 0"><button class="btn" type="button" id="memo-save" data-code="' + esc(c.code) + '">메모 저장</button></p>';
        }
        return memoVal ? "<h3>메모</h3><div class='detail-summary' style='margin:0'>" + esc(memoVal) + "</div>" : "";
      }

      async function saveMemo(c, text, btn) {
        if (btn.disabled) return; // 연속 클릭 시 동일 파일 다중 쓰기 방지
        btn.disabled = true;
        try {
          if (c.handle) {
            var fh = await c.handle.getFileHandle("memo.md", { create: true });
            var w = await fh.createWritable();
            await w.write(text);
            await w.close();
          } else {
            // 서버는 레코드 통째로 덮는다 — 진행상태·미팅 저장과 같은 줄에 세워야 서로의 변경을 지우지 않는다
            await queueProfileWrite(c.code, function () {
              return 서버저장(c, function (cc) {
                return { "고객코드": cc.code, "profile": cc.profile,
                  "policies": cc.policies || { policies: [] }, "memoText": text };
              }).then(function () { c.memoText = text; });
            });
          }
          c.memoText = text;
          btn.textContent = "저장됨";
          setTimeout(function () { btn.textContent = "메모 저장"; }, 1500);
        } catch (e) {
          btn.textContent = 저장실패문구(c, e, "저장 실패");
        } finally {
          btn.disabled = false;
        }
      }

      $("detail").addEventListener("click", function (e) {
        var btn = e.target.closest("button");
        if (!btn) return;
        var c = ALL.find(function (x) { return x.code === btn.dataset.code; });
        var cur = ALL.find(function (x) { return x.code === state.sel; });
        if (btn.id === "cu-back") {
          $("work-grid").classList.remove("show-detail");
          $("work-block").classList.remove("reading");
          var row = document.querySelector('#rows .case-row[data-code="' + state.sel + '"]');
          if (row) row.scrollIntoView({ block: "center" });
          return;
        }
        if (!cur) return;
        if (btn.dataset.tab || btn.dataset.go) {
          ui.tab = btn.dataset.tab || btn.dataset.go;
          renderDetail(cur);
          if (btn.dataset.go) { var f = $(ui.tab === "log" ? "rec-note" : "mt-new-date"); if (f) f.focus(); }
        }
        else if (btn.dataset.way) {
          ui.way = btn.dataset.way;
          btn.parentNode.querySelectorAll("button").forEach(function (b) { b.classList.toggle("on", b === btn); b.setAttribute("aria-pressed", b === btn); });
        }
        else if (btn.dataset.kind !== undefined) { ui.kind = btn.dataset.kind; renderDetail(cur); }
        else if (btn.id === "pin-toggle") { ui.pinOpen = !ui.pinOpen; renderDetail(cur); if (ui.pinOpen && $("pin-val")) $("pin-val").focus(); }
        else if (btn.id === "pin-add") {
          var key = $("pin-key").value, val = $("pin-val").value.trim();
          if (!val) { $("pin-val").focus(); return; }
          $("pin-val").value = "";
          commitProfile(cur, function (draft) {
            draft["고정메모"] = (draft["고정메모"] || []).concat([{ "항목": key, "내용": val }]);
          }, "pin-msg").then(function (ok) {
            if (!ok) { if ($("pin-val")) $("pin-val").value = val; return; }
            ui.pinOpen = false;
            if (state.sel === cur.code) renderDetail(cur);
          });
        }
        else if (btn.dataset.pinDel !== undefined) {
          var pi = Number(btn.dataset.pinDel);
          commitProfile(cur, function (draft) { (draft["고정메모"] || []).splice(pi, 1); }, "pin-msg");
        }
        else if (btn.id === "rec-save") {
          var note = $("rec-note").value.trim(), next = $("rec-next").value, todo = $("rec-todo").value.trim();
          if (!note) { $("rec-note").focus(); $("rec-msg").textContent = "무슨 이야기를 했는지 적어 주세요."; return; }
          $("rec-note").value = ""; $("rec-todo").value = "";   // 다시 그릴 때 초안으로 되살아나지 않게 먼저 비운다
          var way = ui.way;
          commitProfile(cur, function (draft) {
            draft["기록"] = [{ "일자": localDate(), "방법": way, "내용": note }].concat(draft["기록"] || []);
            // 새 할 일을 적으면 앞의 할 일을 갈아 끼운다 — 할 일은 한 고객에 하나
            if (next || todo) { setNext(draft, next); if (todo) draft["다음할일"] = todo; else delete draft["다음할일"]; }
          }, "rec-msg").then(function (ok) { if (!ok && $("rec-note")) { $("rec-note").value = note; $("rec-todo").value = todo; } });
        }
        else if (btn.id === "todo-done") {
          var doneText = todoText(cur);
          commitProfile(cur, function (draft) {
            setNext(draft, null); delete draft["다음할일"];
            if (doneText) draft["기록"] = [{ "일자": localDate(), "방법": "기타", "내용": "할 일 끝냄 — " + doneText }].concat(draft["기록"] || []);
          }, "status-msg");
        }
        else if (btn.dataset.recVoid !== undefined) {
          var ri = Number(btn.dataset.recVoid);
          commitProfile(cur, function (draft) {
            var r = (draft["기록"] || [])[ri];
            if (!r) return;
            if (r["무효"]) delete r["무효"]; else r["무효"] = true;
          }, "rec-msg");
        }
        else if (btn.id === "mt-add" && c) {
          var d = $("mt-new-date").value;
          if (!d) { $("mt-msg").textContent = "일자를 선택하세요."; return; }
          var round = nextRound(c);
          // 하랑지점 전송은 저장이 성공한 뒤에만 — 저장 안 된 미팅이 팀 캘린더에 뜨지 않게
          mutateMeetings(c, function (draft) {
            if (!draft["미팅"]) draft["미팅"] = [];
            draft["미팅"].push({ "차수": round, "일자": d, "상태": "예정" });
          }, "미팅 예정").then(function (ok) { if (ok) branchPush(c, round, d, "예정"); });
        }
        else if (btn.dataset.mtAct && c) {
          var idx = Number(btn.dataset.mtIdx);
          var act = btn.dataset.mtAct;
          var mt = meetings(c)[idx];
          mutateMeetings(c, function (draft) {
            if (draft["미팅"] && draft["미팅"][idx]) draft["미팅"][idx]["상태"] = act;
          }, act === "완료" ? "미팅 완료" : "일정 취소").then(function (ok) {
            if (ok && mt) branchPush(c, mt["차수"], mt["일자"], act);
          });
        }
        else if (btn.id === "memo-save" && c) saveMemo(c, $("memo-edit").value, btn);
        else if (btn.id === "cust-del" && c) confirmDelete(c);
        else if (btn.id === "cust-del-yes" && c) doDelete(c, btn);
        else if (btn.id === "cust-del-no" && c) renderDetail(c);
        else if (btn.id === "cust-move" && c) doMove(c, btn);
      });

      // 예정 미팅의 일자 변경 — 날짜 입력을 바꾸면 즉시 저장 (일정 변경)
      $("detail").addEventListener("change", function (e) {
        var cur = ALL.find(function (x) { return x.code === state.sel; });
        if (cur && e.target.id === "st-sel") { saveStatus(cur, e.target.value); return; }
        if (cur && e.target.id === "cat-sel") {
          var cv = 그룹이름(e.target.value);
          if (cv === null) { renderDetail(cur); return; }
          commitProfile(cur, function (draft) { setCat(draft, cv); }, "status-msg");
          return;
        }
        if (cur && e.target.id === "nc-date") { var nd = e.target.value; commitProfile(cur, function (draft) { setNext(draft, nd); }, "info-msg"); return; }
        if (cur && e.target.id === "nc-todo") { var tv = e.target.value.trim(); commitProfile(cur, function (draft) { if (tv) draft["다음할일"] = tv; else delete draft["다음할일"]; }, "info-msg"); return; }
        if (cur && e.target.id === "cycle-sel") { var cy = Number(e.target.value); commitProfile(cur, function (draft) { draft["연락주기"] = cy; }, "info-msg"); return; }
        var input = e.target.closest("input.mt-date");
        if (!input || !input.value) return;
        var c = ALL.find(function (x) { return x.code === input.dataset.code; });
        if (!c) return;
        var idx = Number(input.dataset.mtIdx);
        var newDate = input.value;
        var mt = meetings(c)[idx];
        mutateMeetings(c, function (draft) {
          if (draft["미팅"] && draft["미팅"][idx]) draft["미팅"][idx]["일자"] = newDate;
        }, null).then(function (ok) {
          if (ok && mt) branchPush(c, mt["차수"], newDate, "예정");
        });
      });

      // 신규 고객 등록 — 폴더 생성이 곧 등록 (폴더명 = 고객코드)
      function nextCode() {
        var year = new Date().getFullYear();
        var max = 0;
        ALL.forEach(function (c) {
          var m = c.code.match(new RegExp("^C-" + year + "-(\\d{3})$"));
          if (m) max = Math.max(max, Number(m[1]));
        });
        return "C-" + year + "-" + String(max + 1).padStart(3, "0");
      }
      function 다음번호(code) {
        var m = code.match(/^(C-\d{4}-)(\d{3})$/);
        return m[1] + String(Number(m[2]) + 1).padStart(3, "0");
      }

      // 담당 FC — 로그인 계정 이름이 먼저, 없으면 카톡 서명, 둘 다 없으면 비워 둔다(남의 이름으로 채우지 않는다)
      function 담당FC() {
        if (내이름) return 내이름.replace(/\s*FC$/, "") + " FC";
        try {
          var s = JSON.parse(localStorage.getItem("mg_care_sender") || "{}");
          if (s && s["이름"]) return String(s["이름"]);
        } catch (e) {}   // 깨진 값이면 무시한다 — 등록 버튼이 막히지 않게
        return "";
      }
      function 새프로필(code, name) {
        return {
          "고객코드": code,
          "담당FC": 담당FC(),
          "카테고리": $("new-cat").value,
          "등록일": localDate(),
          "customerName": name,
          "phone": $("new-phone").value.trim() || null
        };
      }

      $("btn-new").addEventListener("click", function () {
        $("new-form").hidden = !$("new-form").hidden;
      });
      $("new-cancel").addEventListener("click", function () {
        $("new-form").hidden = true;
      });
      function localDate() {
        var d = new Date();
        return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
      }

      // 고객 한 명 등록 — 서버 고객이면 서버로, 폴더면 폴더에 넣고 만든 고객 코드를 돌려준다.
      // makeProfile(code) → profile. 신규 등록 칸과 DB 사진 등록이 같이 쓴다(2026-10-22).
      async function 등록하나(makeProfile) {
        // 서버 고객이면 서버에 바로 넣는다 — 폰·태블릿·다른 PC 어디서든 새 고객을 만들 수 있어야
        // 팀 플랫폼이다(2026-09-10 사용자: 「기존 고객 말고 새로 고객 추가해서 관리할 수 있게」).
        // 코드는 이 화면이 아는 목록 기준 다음 번호다. 신규로 올리면 서버는 같은 코드를 덮지 않고
        // 409로 돌려준다 — 그러면 서버 목록을 다시 받아 다음 번호로 한 번 더 시도한다.
        if (SOURCE === "서버") {
          var 새코드 = nextCode();
          var 새레코드 = function (code) {
            return { "고객코드": code, "profile": makeProfile(code), "policies": { policies: [] },
              "memoText": "# 상담 메모 — " + code + "\n\n" };
          };
          var 보낸것 = 새레코드(새코드), 응답;
          try {
            응답 = await window.mgVaultUI.신규올리기(보낸것);
          } catch (e1) {
            if (!e1 || e1.status !== 409) throw e1;
            // 다른 기기에서 같은 번호를 먼저 썼다 — 서버 목록으로 맞추고 다음 번호로 한 번만 더
            var 최신 = await window.mgVaultUI.내려받기();
            ALL = 최신.고객.map(받은모양).sort(function (a, b) { return a.code < b.code ? -1 : 1; });
            var 겹친코드 = 새코드;
            새코드 = nextCode();
            if (새코드 <= 겹친코드) 새코드 = 다음번호(겹친코드);   // 못 푼 건이 그 번호를 쥐고 있을 때
            보낸것 = 새레코드(새코드);
            응답 = await window.mgVaultUI.신규올리기(보낸것);
          }
          ALL.push({ code: 새코드, profile: 보낸것.profile, policies: { policies: [] }, memoText: 보낸것.memoText,
            stamp: 응답 && 응답["시각"] && 응답["시각"][새코드] });
          ALL.sort(function (a, b) { return a.code < b.code ? -1 : 1; });
          $("vault-note").hidden = true;       // 「올라간 고객이 없습니다」가 남지 않게
          return 새코드;
        }
        // 코드 충돌 방지: 화면에 안 보이는 폴더(profile 손상 등)가 있어도 덮어쓰지 않는다
        var code = nextCode();
        for (var guard = 0; guard < 999; guard++) {
          try {
            await ROOT_HANDLE.getDirectoryHandle(code); // create 없이 — 존재하면 다음 번호
            code = 다음번호(code);
          } catch (e) { break; }
        }
        var dir = await ROOT_HANDLE.getDirectoryHandle(code, { create: true });
        var profile = makeProfile(code);
        var memoInit = "# 상담 메모 — " + code + "\n\n";
        try {
          var pf = await dir.getFileHandle("profile.json", { create: true });
          var w = await pf.createWritable();
          await w.write(JSON.stringify(profile, null, 1));
          await w.close();
          var mf = await dir.getFileHandle("memo.md", { create: true });
          var mw = await mf.createWritable();
          await mw.write(memoInit);
          await mw.close();
        } catch (writeErr) {
          // 부분 생성물 정리 — 불완전 고객 폴더를 남기지 않는다
          try { await ROOT_HANDLE.removeEntry(code, { recursive: true }); } catch (e2) {}
          throw writeErr;
        }
        ALL.push({ code: code, profile: profile, policies: { policies: [] }, handle: dir, memoText: memoInit });
        ALL.sort(function (a, b) { return a.code < b.code ? -1 : 1; });
        return code;
      }
      function 등록막힘() {
        if (SOURCE === "남") return "팀원 고객을 열어 둔 중에는 등록하지 않습니다.";
        if (SOURCE !== "서버" && (!ROOT_HANDLE || !CAN_CREATE)) return "쓰기 가능한 고객 저장소 폴더를 연결하세요.";
        return "";
      }
      function 등록실패(e) { return SOURCE === "서버" ? 저장실패문구({}, e, "등록 실패") : "등록 실패: 폴더 쓰기 권한을 확인하세요."; }

      $("new-save").addEventListener("click", async function () {
        var saveBtn = this;
        if (saveBtn.disabled) return;
        var name = $("new-name").value.trim();
        if (!name) { $("new-msg").textContent = "이름을 입력하세요."; return; }
        var 막힘 = 등록막힘();
        if (막힘) { $("new-msg").textContent = 막힘; return; }
        saveBtn.disabled = true;
        try {
          var code = await 등록하나(function (cd) { return 새프로필(cd, name); });
          $("new-form").hidden = true;
          $("new-name").value = ""; $("new-phone").value = "";
          $("new-msg").textContent = "";
          renderList();
          $("connect-box").querySelector("span").textContent = "고객 " + ALL.length + "명. " + code + (SOURCE === "서버" ? " 서버에 등록됨." : " 등록됨.");
        } catch (e) {
          $("new-msg").textContent = 등록실패(e);
        } finally {
          saveBtn.disabled = false;
        }
      });

      // ── DB 사진으로 여러 명 등록 — 사진을 AI가 읽어 표로, 사람이 고치고 골라 등록(2026-10-22 팀원 건의)
      var DB칸 = ["이름", "나이", "성별", "전화", "유입일시", "희망시간", "월보험료", "메모"];
      var db줄 = [];
      // 사진은 긴 변 1800px JPEG로 줄여 보낸다 — 폰 원본(10MB 안팎)을 그대로 올리지 않게
      function 사진줄이기(file) {
        return new Promise(function (ok, fail) {
          var url = URL.createObjectURL(file), img = new Image();
          img.onload = function () {
            var k = Math.min(1, 1800 / Math.max(img.naturalWidth, img.naturalHeight));
            var cv = document.createElement("canvas");
            cv.width = Math.round(img.naturalWidth * k); cv.height = Math.round(img.naturalHeight * k);
            cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
            URL.revokeObjectURL(url);
            ok(cv.toDataURL("image/jpeg", 0.85).split(",")[1]);
          };
          img.onerror = function () { URL.revokeObjectURL(url); fail(new Error(file.name + "을(를) 열지 못했습니다.")); };
          img.src = url;
        });
      }
      function DB프로필(code, r, cat) {
        var p = { "고객코드": code, "담당FC": 담당FC(), "카테고리": cat, "등록일": localDate(),
          "customerName": r["이름"] || "이름 미기재", "phone": r["전화"] || null };
        if (r["나이"]) p.age = Number(r["나이"]) || r["나이"];
        if (r["성별"]) p.gender = r["성별"] === "남" ? "male" : r["성별"] === "여" ? "female" : r["성별"];
        if (r["희망시간"]) p["고정메모"] = [{ "항목": "연락 시간", "내용": r["희망시간"] }];
        var 줄 = [r["유입일시"] && "유입 " + r["유입일시"], r["월보험료"] && "월보험료 " + r["월보험료"], r["메모"]].filter(Boolean).join(" · ");
        p["기록"] = [{ "일자": localDate(), "방법": "기타", "내용": "DB 사진으로 등록" + (줄 ? " — " + 줄 : "") }];
        return p;
      }
      function renderDb() {
        $("db-rows").innerHTML = db줄.map(function (r, i) {
          return '<tr class="' + (r.unsure ? "unsure" : "") + '"><td><input type="checkbox" data-db-pick="' + i + '"' + (r.pick ? " checked" : "") + ' aria-label="' + esc(r["이름"] || "이름 없음") + ' 등록"></td>'
            + DB칸.map(function (k) {
                return '<td class="' + (k === "메모" ? "memo" : "") + '"><input type="text" data-db="' + i + '" data-k="' + k + '" value="' + esc(r[k]) + '" aria-label="' + k + '"></td>';
              }).join("") + "</tr>"
            + (r.note ? '<tr><td></td><td colspan="8" class="note">확인 필요 — ' + esc(r.note) + "</td></tr>" : "");
        }).join("");
        $("db-cat").innerHTML = catOptions($("db-cat").value && $("db-cat").value !== 새그룹 ? $("db-cat").value : "valueup", false);
        $("db-all").checked = db줄.length > 0 && db줄.every(function (r) { return r.pick; });
      }
      $("db-photo-btn").addEventListener("click", function () {
        var 막힘 = 등록막힘();
        if (막힘) { $("new-msg").textContent = 막힘; return; }
        $("db-photo-input").click();
      });
      $("db-photo-input").addEventListener("change", async function (e) {
        var files = Array.prototype.slice.call(e.target.files || []).slice(0, 4);
        e.target.value = "";
        if (!files.length) return;
        $("db-panel").hidden = false;
        $("db-rows").innerHTML = "";
        $("db-msg").textContent = "사진 " + files.length + "장을 읽는 중입니다. 30초~1분 걸립니다.";
        $("db-save").disabled = true;
        try {
          var images = [];
          for (var i = 0; i < files.length; i++) images.push(await 사진줄이기(files[i]));
          var d = await window.mgAuth.api("/ai/dbphoto", { method: "POST", body: { images: images } });
          db줄 = (d.rows || []).map(function (r) { return Object.assign({ pick: !!r["이름"] }, r); });
          $("db-msg").textContent = (d.reply || db줄.length + "명을 읽었습니다.") + " 칸을 고친 뒤 고른 고객만 등록합니다. 노란 줄은 다시 확인하세요.";
          renderDb();
        } catch (err) {
          $("db-msg").textContent = (err && err.message) || "사진을 읽지 못했습니다.";
        } finally {
          $("db-save").disabled = false;
        }
      });
      $("db-rows").addEventListener("input", function (e) {
        var t = e.target.closest("[data-db]");
        if (t) db줄[Number(t.dataset.db)][t.dataset.k] = t.value.trim();
      });
      $("db-rows").addEventListener("change", function (e) {
        var t = e.target.closest("[data-db-pick]");
        if (t) { db줄[Number(t.dataset.dbPick)].pick = t.checked; $("db-all").checked = db줄.every(function (r) { return r.pick; }); }
      });
      $("db-all").addEventListener("change", function (e) { db줄.forEach(function (r) { r.pick = e.target.checked; }); renderDb(); });
      $("db-close").addEventListener("click", function () { $("db-panel").hidden = true; db줄 = []; });
      $("db-save").addEventListener("click", async function () {
        var 고른 = db줄.filter(function (r) { return r.pick && (r["이름"] || r["전화"]); });
        if (!고른.length) { $("db-msg").textContent = "등록할 고객을 고르세요."; return; }
        var cat = 그룹이름($("db-cat").value);
        if (cat === null) { renderDb(); return; }
        var 막힘 = 등록막힘();
        if (막힘) { $("db-msg").textContent = 막힘; return; }
        var btn = $("db-save"), 된것 = 0, 실패 = "";
        btn.disabled = true;
        for (var i = 0; i < 고른.length; i++) {
          $("db-msg").textContent = "등록하는 중 " + (i + 1) + "/" + 고른.length;
          try {
            await 등록하나(function (cd) { return DB프로필(cd, 고른[i], cat); });
            고른[i].pick = false; 고른[i].done = true; 된것 += 1;
          } catch (err) { 실패 = 등록실패(err); break; }   // 한 명이 막히면 나머지도 같은 이유로 막힌다 — 멈추고 알린다
        }
        db줄 = db줄.filter(function (r) { return !r.done; });
        btn.disabled = false;
        renderList();
        $("connect-box").querySelector("span").textContent = "고객 " + ALL.length + "명.";
        $("db-msg").textContent = 된것 + "명을 「" + (CAT[cat] || cat) + "」 분류로 등록했습니다." + (실패 ? " 나머지는 멈췄습니다 — " + 실패 : "");
        if (db줄.length) renderDb(); else $("db-rows").innerHTML = "";
      });

      // 키보드 접근: 목록 행 Enter/Space 선택
      $("rows").addEventListener("keydown", function (e) {
        if (e.key !== "Enter" && e.key !== " ") return;
        var row = e.target.closest(".case-row");
        if (row) { e.preventDefault(); row.click(); }
      });

      $("q").addEventListener("input", function (e) { state.q = e.target.value.trim(); renderList(); });
      $("f-cat").addEventListener("change", function (e) { state.cat = e.target.value; renderList(); });
      $("f-st").addEventListener("change", function (e) { state.st = e.target.value; renderList(); });
      $("f-sort").addEventListener("change", function (e) { state.sort = e.target.value; renderList(); });
      $("views").addEventListener("click", function (e) {
        var b = e.target.closest("[data-view]");
        if (b) { state.view = b.dataset.view; renderList(); }
      });
      // 목록 / 단계 — 단계에서 고객을 누르면 목록으로 돌아와 그 고객을 연다
      document.querySelectorAll(".cu-seg button").forEach(function (b) {
        b.addEventListener("click", function () { setMode(b.dataset.mode); });
      });
      function setMode(mode) {
        document.querySelectorAll(".cu-seg button").forEach(function (x) { x.classList.toggle("on", x.dataset.mode === mode); });
        $("board").hidden = mode !== "board";
        $("work-grid").hidden = mode === "board";
        if (mode === "board") renderBoard();
      }
      function openCustomer(code) {
        var c = ALL.find(function (x) { return x.code === code; });
        if (!c) return;
        if (state.sel !== code) { ui.tab = "log"; ui.kind = ""; ui.pinOpen = false; }
        state.sel = code;
        document.querySelectorAll("#rows .case-row").forEach(function (r) { r.classList.toggle("active", r.dataset.code === code); });
        renderDetail(c);
        // 목록 대신 상세가 뜬다 — 맨 위로 올려 머리부터 보이게
        $("work-grid").classList.add("show-detail");
        $("work-block").classList.add("reading");
        var d = $("detail");
        if (d.getBoundingClientRect().top < 0 || d.getBoundingClientRect().top > window.innerHeight * 0.6) {
          d.scrollIntoView({ block: "start", behavior: "auto" });
        }
      }
      $("board").addEventListener("click", function (e) {
        var b = e.target.closest(".cu-card");
        if (!b) return;
        setMode("list");
        if (!ALL.some(function (c) { return c.code === b.dataset.code; })) return;
        if (!filtered().some(function (c) { return c.code === b.dataset.code; })) { state.view = "all"; renderList(); }
        openCustomer(b.dataset.code);
      });
      $("rows").addEventListener("click", function (e) {
        if (e.target.closest(".cu-pick")) return;   // 체크 칸은 고르기만 — 상세를 열지 않는다
        var row = e.target.closest(".case-row");
        if (row) openCustomer(row.dataset.code);
      });
      $("rows").addEventListener("change", function (e) {
        var box = e.target.closest("[data-pick]");
        if (!box) return;
        if (box.checked) picked[box.dataset.pick] = true; else delete picked[box.dataset.pick];
        box.closest(".case-row").classList.toggle("picked", box.checked);
        renderBulk(filtered());
      });

      // ── 여러 명 분류 바꾸기 — 고른 고객마다 프로필을 한 번씩 저장한다(commitProfile)
      // 분류 = 기본 넷(지인·이관·밸류업·계약) + 각자 만든 그룹(2026-10-22 팀원 건의: DB 종류·누가 준 DB인지 가르게).
      // 그룹 목록을 따로 두지 않는다 — 내 고객에게 붙은 이름이 곧 목록이라 어느 기기에서 열어도 같다.
      // 아무 고객에게도 안 붙은 그룹은 목록에서 사라진다.
      function catChoices() {
        var out = Object.keys(CAT).map(function (k) { return [k, CAT[k]]; }), seen = {};
        Object.keys(CAT).forEach(function (k) { seen[k] = 1; });
        ALL.map(catOf).filter(function (v) { return v && !seen[v] && (seen[v] = 1); })
          .sort(function (a, b) { return a.localeCompare(b, "ko"); })
          .forEach(function (v) { out.push([v, v]); });
        return out;
      }
      var 새그룹 = "__new";
      function catOptions(sel, 미분류) {
        return (미분류 ? '<option value="">미분류</option>' : "")
          + catChoices().map(function (x) { return '<option value="' + esc(x[0]) + '"' + (x[0] === sel ? " selected" : "") + ">" + esc(x[1]) + "</option>"; }).join("")
          + '<option value="' + 새그룹 + '">+ 새 그룹 만들기</option>';
      }
      // 「+ 새 그룹 만들기」를 고르면 이름을 묻는다. 취소하면 null
      function 그룹이름(v) {
        if (v !== 새그룹) return v;
        var n = window.prompt("새 그룹 이름 — 예: 10월 ○○ DB, 김 팀장 소개");
        n = String(n || "").replace(/\s+/g, " ").trim().slice(0, 20);
        if (!n) return null;
        var 같은것 = catChoices().find(function (x) { return x[1] === n; });
        return 같은것 ? 같은것[0] : n;
      }
      function renderCatFilter() {
        var n = function (v) { return ALL.filter(function (c) { return v === "__none" ? !catOf(c) : catOf(c) === v; }).length; };
        $("f-cat").innerHTML = '<option value="">분류 전체</option>'
          + catChoices().map(function (x) { return '<option value="' + esc(x[0]) + '">' + esc(x[1]) + " " + n(x[0]) + "</option>"; }).join("")
          + '<option value="__none">미분류 ' + n("__none") + "</option>";
        $("f-cat").value = state.cat;
        if ($("f-cat").value !== state.cat) { state.cat = ""; $("f-cat").value = ""; }   // 고른 그룹이 사라졌으면 전체로
      }
      function setCat(draft, v) {
        var o = draft["v1원본"] || draft;   // catOf가 읽는 자리에 쓴다 — 옛 고객은 v1원본.category
        if (o.category) o.category = v; else o["카테고리"] = v;
      }
      function renderBulk(list) {
        var 쓸것 = list.filter(쓸수있나);
        $("bulk").hidden = !쓸것.length;
        if (!쓸것.length) return;
        var n = Object.keys(picked).length;
        $("bulk-n").textContent = n;
        $("bulk").classList.toggle("has", n > 0);   // 폰은 고른 사람이 있을 때만 단추를 보인다
        $("bulk-go").disabled = !n;
        $("bulk-clear").disabled = !n;
        var all = $("bulk-all");
        var 보이는고른것 = 쓸것.filter(function (c) { return picked[c.code]; }).length;
        all.checked = 보이는고른것 > 0 && 보이는고른것 === 쓸것.length;
        all.indeterminate = 보이는고른것 > 0 && 보이는고른것 < 쓸것.length;
        var 고른분류 = $("bulk-cat").value;
        $("bulk-cat").innerHTML = catOptions(고른분류 && 고른분류 !== 새그룹 ? 고른분류 : "valueup", false);
      }
      $("bulk-all").addEventListener("change", function (e) {
        filtered().filter(쓸수있나).forEach(function (c) { if (e.target.checked) picked[c.code] = true; else delete picked[c.code]; });
        renderList();
      });
      $("bulk-clear").addEventListener("click", function () { picked = {}; $("bulk-msg").textContent = ""; renderList(); });
      $("bulk-go").addEventListener("click", async function () {
        var v = 그룹이름($("bulk-cat").value);
        if (v === null) { renderList(); return; }
        var 이름 = CAT[v] || v;
        var 대상 = ALL.filter(function (c) { return picked[c.code] && 쓸수있나(c); });
        if (!대상.length || !window.confirm(대상.length + "명을 「" + 이름 + "」 분류로 옮길까요?")) { renderList(); return; }
        var btn = $("bulk-go"), msg = $("bulk-msg"), 실패 = 0;
        btn.disabled = true;
        for (var i = 0; i < 대상.length; i++) {
          msg.textContent = "옮기는 중 " + (i + 1) + "/" + 대상.length;
          if (catOf(대상[i]) === v) continue;
          var ok = await commitProfile(대상[i], function (d) { setCat(d, v); }, "bulk-msg");
          if (!ok) 실패 += 1;
        }
        picked = {};
        renderList();
        // 받침이 있으면 「으로」(ㄹ 받침은 「로」) — 「이관로」가 되지 않게
        var 끝 = 이름.charCodeAt(이름.length - 1) - 0xac00, 받침 = 끝 >= 0 && 끝 < 11172 ? 끝 % 28 : 0;
        var 로 = 받침 && 받침 !== 8 ? "으로" : "로";
        msg.textContent = 실패 ? (대상.length - 실패) + "명 옮겼고 " + 실패 + "명은 저장하지 못했습니다." : 대상.length + "명을 「" + 이름 + "」" + 로 + " 옮겼습니다.";
      });

      // ── 서버 고객 (2026-08-31 — 잠금문구 폐지)
      // 감싸고 푸는 일은 서버가 한다. 여기서는 평문을 주고받는다.
      var UI = window.mgVaultUI;

      function 금고알림(m, 나쁨) {
        var box = $("vault-note");
        box.hidden = false;
        box.textContent = m;
        box.style.color = 나쁨 ? "var(--platform-blue)" : "var(--platform-muted)";
      }
      function 관리알림(m, 나쁨) {
        var box = $("admin-note");
        box.hidden = false;
        box.textContent = m;
        box.style.color = 나쁨 ? "var(--platform-blue)" : "var(--platform-muted)";
      }
      function 로그인필요(e) {
        var m = String((e && e.message) || "");
        return (e && e.status === 401) || m.indexOf("로그인") >= 0 || m.indexOf("401") >= 0;
      }
      function 로그인붙이기() {
        var box = $("vault-login");
        if (!box || box.dataset.done) return;
        box.dataset.done = "1";
        box.hidden = false;
        window.mgAuth.renderButton($("vault-gbtn"), function () { location.reload(); },
          function (e) { 금고알림(e.message || "로그인하지 못했습니다.", true); });
      }

      // 폴더에서 읽은 것을 서버가 받을 모양으로. 폴더 손잡이는 뺀다.
      function 보낼모양(c) {
        return {
          "고객코드": c.code, "profile": c.profile,
          "policies": c.policies || { policies: [] },
          "memoText": c.memoText == null ? null : c.memoText
        };
      }
      function 받은모양(o) {
        return { code: o["고객코드"], profile: o.profile, policies: o.policies, memoText: o.memoText, stamp: o["갱신시각"] };
      }
      function 올리기단추(보임) { $("btn-vault-put").hidden = !보임; }

      $("btn-vault-get").addEventListener("click", function () {
        var btn = this;
        btn.disabled = true;
        금고알림("불러오는 중입니다.");
        UI.내려받기().then(function (r) {
          // 폴더 목록을 보고 있는데 서버가 비었으면 폴더 목록을 두고 올리기를 권한다
          if (!r.고객.length && SOURCE === "폴더" && ALL.length) {
            금고알림("서버에 올라간 고객이 없습니다. 「지금 목록을 서버에 올리기」로 올리세요.");
            return;
          }
          // 0명이어도 서버 모드로 들어간다 — 폰에서 첫 고객을 등록할 수 있어야 한다
          onLoaded(r.고객.map(받은모양), "서버 고객");
          var 말 = r.고객.length || r.못푼건수 ? "고객 " + r.고객.length + "명을 불러왔습니다."
            : "서버에 올라간 고객이 없습니다. 「신규 고객 등록」으로 첫 고객을 넣을 수 있습니다.";
          if (r.못푼건수) 말 += " " + r.못푼건수 + "건은 읽지 못해 건너뛰었습니다.";
          금고알림(말, !!r.못푼건수);
        }).catch(function (e) {
          금고알림(e.message || "불러오지 못했습니다.", true);
          if (로그인필요(e)) 로그인붙이기();
        }).finally(function () { btn.disabled = false; });
      });

      $("btn-vault-put").addEventListener("click", function () {
        var btn = this;
        if (!ALL.length) return 금고알림("올릴 고객이 없습니다.", true);
        btn.disabled = true;
        금고알림("서버 목록과 겹치는 고객코드를 확인하는 중입니다.");
        var 보낼것 = ALL.map(보낼모양);
        // 올리기 전에 서버 목록과 대조한다 — 같은 코드의 서버 고객을 조용히 덮지 않는다
        UI.내려받기().then(function (r) {
          var 폴더코드 = {};
          보낼것.forEach(function (x) { 폴더코드[x["고객코드"]] = true; });
          var 겹침 = r.고객.map(function (o) { return o["고객코드"]; }).filter(function (k) { return 폴더코드[k]; });
          var 줄 = String.fromCharCode(10, 10);
          var 말 = "고객 " + 보낼것.length + "명을 서버에 올립니다.";
          if (겹침.length) {
            말 += 줄 + 겹침.length + "건(" + 겹침.slice(0, 10).join(", ") + (겹침.length > 10 ? " 외" : "")
              + ")이 폴더 판으로 바뀝니다. 서버에서 고친 내용은 사라집니다.";
          }
          if (r.못푼건수) 말 += 줄 + "서버에 읽지 못한 고객 " + r.못푼건수 + "건이 있어 그 코드는 대조하지 못했습니다.";
          if (!confirm(말)) { 금고알림("올리지 않았습니다."); return; }
          금고알림("올리는 중입니다.");
          return UI.올리기(보낼것).then(function (res) {
            금고알림("고객 " + (res["건수"] || 보낼것.length) + "명을 올렸습니다. 이제 다른 기기에서도 열립니다.");
          });
        }).catch(function (e) {
          금고알림(e.message || "올리지 못했습니다.", true);
          if (로그인필요(e)) 로그인붙이기();
        }).finally(function () { btn.disabled = false; });
      });

      // ── 팀원 고객 보기 (총관리자 전용)
      var 관리자다 = false;
      var 내이름 = "";   // 신규 고객의 담당FC 기본값 — /me가 오면 채운다
      window.mgAuth.me().then(function (info) {
        var 나 = (info && info["계정"]) || {};
        내이름 = 나["이름"] || "";
        if (나["상태"] && 나["상태"] !== "승인") {
          금고알림("계정이 아직 승인되지 않았습니다. 총관리자에게 승인을 요청하세요.", true);
        }
        if (!나["총관리자"]) return;
        관리자다 = true;
        return window.mgAuth.api("/admin/pending").then(function (d) {
          var 사람 = (d["구성원"] || []).filter(function (m) { return m.status === "승인" && m.id !== 나.id; });
          if (!사람.length) return;
          $("admin-who").innerHTML = 사람.map(function (m) {
            return '<option value="' + m.id + '">' + esc(m.name || m.email) + "</option>";
          }).join("");
          $("admin-box").hidden = false;
          return UI.열람비번상태().then(function (st) {
            if (!st["정해짐"]) 관리알림("열람 비밀번호가 아직 없습니다. 먼저 「열람 비밀번호 정하기」를 누르세요.", true);
          });
        });
      }).catch(function (e) { if (로그인필요(e)) 로그인붙이기(); });

      $("btn-admin-view").addEventListener("click", function () {
        var btn = this, sel = $("admin-who");
        var opt = sel.options[sel.selectedIndex];
        if (!opt) return 관리알림("볼 사람을 고르세요.", true);
        var pw = $("admin-pw").value;
        if (!pw) return 관리알림("열람 비밀번호를 넣으세요.", true);
        btn.disabled = true;
        관리알림("여는 중입니다.");
        UI.남의것보기(Number(opt.value), pw).then(function (r) {
          $("admin-pw").value = "";     // 열어 둔 채로 자리를 뜨지 않게 지운다
          var 이름 = (r["대상"] || {})["이름"] || opt.textContent;
          if (!r.고객.length) return 관리알림(이름 + " 님은 서버에 올린 고객이 없습니다.");
          onLoaded(r.고객.map(받은모양), 이름 + " 님 고객");
          관리알림(이름 + " 님 고객 " + r.고객.length + "명을 열었습니다. 읽기 전용이며 5분 뒤 자동으로 닫힙니다.");
          if (남의것타이머) clearTimeout(남의것타이머);
          남의것타이머 = setTimeout(function () { 남의것닫기("5분이 지나 팀원 고객을 닫았습니다."); }, 300000);
        }).catch(function (e) {
          관리알림(e.message || "열지 못했습니다.", true);
        }).finally(function () { btn.disabled = false; });
      });

      // 열람 비밀번호는 prompt로 받지 않는다 — 글자가 그대로 보이고 확인 입력도 없다.
      // 오타로 한 번 정하면 그 오타가 있어야 바꿀 수 있어 화면에서 되돌릴 수 없게 된다.
      function 비번상자(처음) {
        return new Promise(function (resolve, reject) {
          var w = document.createElement("div");
          w.className = "vault-veil";
          w.innerHTML = '<form class="vault-box"><h2>열람 비밀번호 ' + (처음 ? "정하기" : "바꾸기") + "</h2>"
            + '<p class="vault-why">팀원 고객을 볼 때 묻는 비밀번호입니다. 서버에는 해시로만 저장됩니다.</p>'
            + (처음 ? "" : '<label for="vp-old">지금 쓰는 비밀번호</label><input type="password" id="vp-old" autocomplete="current-password" required>')
            + '<label for="vp-new">새 비밀번호 (8자 이상)</label><input type="password" id="vp-new" autocomplete="new-password" required>'
            + '<label for="vp-new2">한 번 더</label><input type="password" id="vp-new2" autocomplete="new-password" required>'
            + '<p class="vault-err" hidden></p>'
            + '<div class="vault-row"><button type="submit" class="btn btn-primary">정하기</button>'
            + '<button type="button" class="btn" data-close>취소</button></div></form>';
          document.body.appendChild(w);
          var err = w.querySelector(".vault-err");
          w.querySelector("#vp-new").focus();
          w.querySelector("[data-close]").addEventListener("click", function () { w.remove(); reject(new Error("취소")); });
          w.querySelector("form").addEventListener("submit", function (e) {
            e.preventDefault();
            var n = w.querySelector("#vp-new").value, n2 = w.querySelector("#vp-new2").value;
            var o = 처음 ? "" : w.querySelector("#vp-old").value;
            function 알림(m) { err.hidden = false; err.textContent = m; }
            if (n.length < 8) return 알림("8자 이상으로 정하세요.");
            if (n !== n2) return 알림("두 번 넣은 값이 다릅니다.");
            if (!처음 && !o) return 알림("지금 쓰는 비밀번호를 넣으세요.");
            w.remove();
            resolve({ 새것: n, 지금것: o });
          });
        });
      }

      $("btn-admin-setpw").addEventListener("click", function () {
        var btn = this;
        btn.disabled = true;
        UI.열람비번상태().then(function (st) {
          return 비번상자(!st["정해짐"]);
        }).then(function (v) {
          return UI.열람비번정하기(v.새것, v.지금것);
        }).then(function () {
          관리알림("열람 비밀번호를 정했습니다.");
        }).catch(function (e) {
          if (e.message !== "취소") 관리알림(e.message || "정하지 못했습니다.", true);
        }).finally(function () { btn.disabled = false; });
      });

      // 남의 고객은 열어 둔 채로 두지 않는다 — 닫기 단추와 5분 자동 잠금
      var 남의것타이머 = null;
      function 남의것닫기(말) {
        if (남의것타이머) { clearTimeout(남의것타이머); 남의것타이머 = null; }
        if (SOURCE !== "남") return;
        ALL = [];
        SOURCE = "폴더";
        $("work-block").hidden = true;
        $("connect-block").classList.remove("is-connected");
        $("btn-vault-get").textContent = "내 고객 불러오기";
        $("connect-box").innerHTML = "<div><strong>연결된 저장소 없음</strong><span>팀원 고객을 닫았습니다.</span></div>";
        $("btn-admin-close").hidden = true;
        관리알림(말 || "팀원 고객을 닫았습니다.");
      }
      $("btn-admin-close").addEventListener("click", function () { 남의것닫기(); });

      // 폴더를 연결하면 올리기 버튼이 열린다 — onLoaded 뒤에 상태를 맞춘다
      var 원래onLoaded = onLoaded;
      onLoaded = function (list, rootName) {
        SOURCE = rootName === "서버 고객" ? "서버" : (/님 고객$/.test(rootName) ? "남" : "폴더");
        // 서버 고객은 폴더 없이도 새 고객을 만든다. 남의 고객(총관리자 열람)을 열어 둔 중에는
        // 폴더가 연결돼 있어도 등록을 숨긴다 — 보이는 목록과 저장될 곳이 어긋난다.
        $("btn-new").hidden = SOURCE === "남" || !(CAN_CREATE || SOURCE === "서버");
        if ($("btn-new").hidden) $("new-form").hidden = true;
        올리기단추(SOURCE === "폴더" && list.length > 0);
        원래onLoaded(list, rootName);
        $("btn-admin-close").hidden = SOURCE !== "남";
        // 목록이 열리면 저장소 설명을 접는다. 팀원 고객을 열어 둔 동안은 닫기 단추가 보이게 그 칸을 편다.
        $("connect-block").classList.add("is-connected");
        $("btn-vault-get").textContent = "다시 불러오기";
        // 단추를 한 줄로 모은다 — 목록이 열린 뒤 가장 자주 누르는 것은 신규 등록이다
        var 단추줄 = $("btn-connect").parentNode;
        단추줄.insertBefore($("btn-new"), 단추줄.firstChild);
        단추줄.appendChild($("btn-vault-get"));
        $("btn-new").classList.add("btn-primary");
        $("btn-connect").classList.remove("btn-primary");
        $("btn-vault-get").classList.remove("btn-primary");
        if (SOURCE === "남") $("admin-box").open = true;
        // 홈에서 넘어온 주소 — ?code= 이면 그 고객을 열고, ?new=1 이면 등록 칸을 연다(한 번만)
        if (!주소처리됨) {
          주소처리됨 = true;
          var u = new URLSearchParams(location.search);
          var 코드 = u.get("code");
          var 줄 = 코드 && document.querySelector('.case-row[data-code="' + 코드.replace(/[^A-Za-z0-9-]/g, "") + '"]');
          if (줄) 줄.click();
          if (u.get("new") === "1" && !$("btn-new").hidden) $("btn-new").click();
        }
      };
      var 주소처리됨 = false;

      // 폰·아이패드는 PC 폴더를 열 수 없다(showDirectoryPicker 없음) — 폴더 단추를 치우고,
      // 로그인돼 있으면 서버 고객을 바로 연다. 단추를 한 번 더 누르게 하지 않는다(2026-09-28 사용자).
      if (!window.showDirectoryPicker) {
        $("btn-connect").hidden = true;
        $("connect-box").innerHTML = "<div><strong>서버 고객</strong><span>이 기기에서는 서버에 올라간 내 고객을 엽니다.</span></div>";
      }
      if (window.mgAuth && window.mgAuth.token() && !ALL.length) $("btn-vault-get").click();
      // ── AI 입력 (2026-10-13 사용자: 「하랑지점 AI 입력을 마이가디언에 — 고객관리에 굉장히 쓸만하다」) ──
      // 말 → 서버 /ai/input(제안만, 저장 안 함) → 표 → 사람이 골라 「저장」 → 고객마다 commitProfile 한 번(기존 저장 길 그대로).
      // 고객 명단은 서버·AI로 보내지 않는다. AI가 돌려준 이름을 여기서 내 고객 목록과 맞춘다 — 하나면 고르고, 여럿·없음이면 사람이 고른다.
      var AI = { history: [], last: null, busy: false };
      // 답이 가리키는 화면 — 서버 go 키(guides.js 화면 키와 같다)
      var AI_GO = { home: ["홈", "../"], customers: ["고객관리", "./"], claims: ["청구·지급", "../claims/"], cases: ["사례·판례", "../cases/"],
        learn: ["학습", "../learn/"], brief: ["브리핑", "../brief/"], desk: ["발행 데스크", "../care/desk.html"], shelf: ["케어센터 서재", "../care/shelf.html"],
        requests: ["수정 요청", "../requests/"], admin: ["관리", "../admin/"], install: ["앱 설치", "../install.html"] };
      var AI_KIND = { "기록": "기록", "미팅": "미팅 잡기", "할일": "다음 할 일", "꼭알것": "꼭 알 것", "상태": "진행 상태" };
      function aiNorm(s) { return String(s || "").replace(/\s+/g, "").replace(/(고객님|고객|님|씨)$/, ""); }
      function aiMatch(name) {
        var n = aiNorm(name);
        if (!n) return [];
        var mine = ALL.filter(쓸수있나);
        var exact = mine.filter(function (c) { return aiNorm(nameOf(c)) === n; });
        if (exact.length) return exact;
        return n.length < 2 ? [] : mine.filter(function (c) { return aiNorm(nameOf(c)).indexOf(n) >= 0; });
      }
      function aiSummary(acts, saved) {
        return "[제안 — " + (saved ? "저장함" : "아직 저장 안 함") + "] " + acts.map(function (a) {
          return a.kind + " · " + (a.customer || "고객 없음") + (a.date ? " · " + a.date : "") + (a.way ? " · " + a.way : "")
            + (a.label ? " · " + a.label : "") + (a.status ? " · " + a.status : "") + (a.text ? " · " + a.text : "");
        }).join(" / ");
      }
      function aiDetail(a) {
        var bits = [];
        if (a.date) bits.push(md(a.date));
        if (a.kind === "기록" && a.way) bits.push(a.way);
        if (a.kind === "꼭알것" && a.label) bits.push(a.label);
        if (a.kind === "상태") bits.push(a.status || "");
        if (a.text) bits.push(a.text);
        return bits.filter(Boolean).join(" · ");
      }
      // 저장할 수 있는 줄인가 — 고객이 골라졌고, 미팅은 날짜, 상태는 값, 나머지는 내용이 있어야 한다
      function aiReady(a) {
        if (!a.code) return false;
        if (a.kind === "미팅") return !!a.date;
        if (a.kind === "상태") return STATUS.indexOf(a.status) >= 0;
        return !!a.text;
      }
      function aiRender(card, acts) {
        var mine = ALL.filter(쓸수있나).slice().sort(function (x, y) { return nameOf(x) < nameOf(y) ? -1 : 1; });
        card.innerHTML = '<div class="ai-rows">' + acts.map(function (a, i) {
          var cands = a.cands.length ? a.cands : mine;
          var sel = '<select class="ai-cust" data-ai-i="' + i + '" aria-label="고객">'
            + (a.code ? "" : '<option value="">' + (a.cands.length > 1 ? "같은 이름이 여럿 — 고르세요" : a.customer ? "「" + esc(a.customer) + "」 못 찾음 — 고르세요" : "고객을 고르세요") + "</option>")
            + cands.map(function (c) { return '<option value="' + esc(c.code) + '"' + (c.code === a.code ? " selected" : "") + ">" + esc(nameOf(c)) + " · " + esc(c.code) + "</option>"; }).join("")
            + "</select>";
          return '<div class="ai-row' + (a.unsure ? " unsure" : "") + '"><input type="checkbox" aria-label="이 줄 저장" data-ai-i="' + i + '"' + (aiReady(a) ? " checked" : " disabled") + ">"
            + '<span class="ai-kind">' + esc(AI_KIND[a.kind] || a.kind) + "</span>" + sel
            + '<span class="ai-what">' + esc(aiDetail(a) || (a.kind === "미팅" ? "날짜를 말해 주세요" : "")) + "</span>"
            + (a.unsure && a.note ? '<span class="ai-note">짐작: ' + esc(a.note) + "</span>" : "") + "</div>";
        }).join("") + "</div>"
          + '<div class="ai-acts"><button type="button" class="btn btn-primary" data-ai-save>고른 것 저장</button><span class="ai-msg" id="ai-msg" role="status"></span></div>';
      }
      function aiSay(who, html) {
        var p = document.createElement("div");
        p.className = "ai-say " + who;
        p.innerHTML = html;
        $("ai-log").appendChild(p);
        $("ai-log").scrollTop = $("ai-log").scrollHeight;
        return p;
      }
      function aiOpen(on) {
        $("ai-dock").hidden = !on;
        $("ai-pill").hidden = on;
        try { localStorage.setItem("mg_ai_open", on ? "1" : ""); } catch (e) {}
        if (on) $("ai-text").focus();
      }
      async function aiSend(text) {
        if (AI.busy || !text) return;
        AI.busy = true;
        aiSay("me", esc(text));
        var wait = aiSay("bot", "표를 만드는 중입니다…");
        try {
          var d = await window.mgAuth.api("/ai/input", { method: "POST", body: { text: text, history: AI.history } });
          AI.history.push({ role: "user", text: text });
          if (AI.last) AI.last.card.classList.add("old");
          var acts = (d.actions || []).map(function (a) {
            var cands = aiMatch(a.customer);
            return Object.assign({}, a, { cands: cands, code: cands.length === 1 ? cands[0].code : "" });
          });
          var go = AI_GO[d.go];
          wait.innerHTML = esc(d.reply || "")
            + (go && d.go !== "customers" ? ' <a class="ai-go" href="' + go[1] + '">' + esc(go[0]) + " 화면 열기</a>" : "")
            + (typeof d["남은횟수"] === "number" && d["남은횟수"] <= 10 ? " <small>오늘 남은 횟수 " + d["남은횟수"] + "</small>" : "");
          AI.history.push({ role: "assistant", text: (d.reply || "") + (acts.length ? "\n" + aiSummary(acts, false) : "") });
          if (acts.length && !ALL.length) { aiSay("bot", "표를 저장하려면 먼저 「내 고객 불러오기」로 고객을 불러와 주세요. 이름을 내 고객 목록과 맞춰야 합니다."); }
          if (acts.length) {
            var card = aiSay("bot card", "");
            AI.last = { acts: acts, card: card };
            aiRender(card, acts);
          } else AI.last = null;
        } catch (e) {
          wait.textContent = (e && e.message) || "AI 입력을 쓰지 못했습니다.";
        } finally { AI.busy = false; }
      }
      async function aiSave(card) {
        if (!AI.last || AI.last.card !== card) return;
        var acts = AI.last.acts, picked = [];
        card.querySelectorAll('input[type="checkbox"][data-ai-i]').forEach(function (b) { if (b.checked) picked.push(acts[Number(b.dataset.aiI)]); });
        if (!picked.length) { $("ai-msg").textContent = "저장할 줄을 고르세요."; return; }
        var byCode = {};
        picked.forEach(function (a) { (byCode[a.code] = byCode[a.code] || []).push(a); });
        var 끝 = [], 실패 = [];
        for (var code in byCode) {
          var c = ALL.filter(function (x) { return x.code === code; })[0];
          if (!c || !쓸수있나(c)) { 실패.push(code); continue; }
          var list = byCode[code], 새미팅 = [];
          var ok = await commitProfile(c, function (draft) {
            새미팅 = [];   // 다른 기기 저장과 겹쳐 다시 지을 때 두 번 쌓이지 않게
            list.forEach(function (a) {
              if (a.kind === "기록") draft["기록"] = [{ "일자": a.date || localDate(), "방법": a.way || "기타", "내용": a.text }].concat(draft["기록"] || []);
              else if (a.kind === "할일") { setNext(draft, a.date || null); draft["다음할일"] = a.text; }
              else if (a.kind === "꼭알것") draft["고정메모"] = (draft["고정메모"] || []).concat([{ "항목": PIN_KEYS.indexOf(a.label) >= 0 ? a.label : "기타", "내용": a.text }]);
              else if (a.kind === "상태") draft["진행상태"] = a.status;
              else if (a.kind === "미팅") {
                var max = (draft["미팅"] || []).reduce(function (n, m) { return m && m["상태"] !== "취소" ? Math.max(n, Number(m["차수"]) || 0) : n; }, 0);
                var round = max + 1;
                draft["미팅"] = (draft["미팅"] || []).concat([{ "차수": round, "일자": a.date, "상태": "예정" }]);
                if (!list.some(function (x) { return x.kind === "상태"; })) draft["진행상태"] = "미팅 예정";
                새미팅.push({ round: round, date: a.date });
              }
            });
          }, "ai-msg");
          // 하랑지점 일정 보내기는 저장이 된 뒤에만 — 미팅 잡기 단추와 같다
          if (ok) { 새미팅.forEach(function (m) { branchPush(c, m.round, m.date, "예정"); }); 끝.push(nameOf(c) + " " + list.length + "건"); }
          else 실패.push(nameOf(c));
        }
        card.classList.add("old");
        AI.history.push({ role: "assistant", text: aiSummary(picked, true) });
        AI.last = null;
        aiSay("bot", (끝.length ? "저장했습니다 — " + esc(끝.join(", ")) + "." : "") + (실패.length ? " 저장하지 못한 고객: " + esc(실패.join(", ")) + "." : ""));
      }
      (function aiMount() {
        if (!$("ai-dock")) return;
        $("ai-pill").addEventListener("click", function () { aiOpen(true); });
        $("ai-close").addEventListener("click", function () { aiOpen(false); });
        $("ai-form").addEventListener("submit", function (e) {
          e.preventDefault();
          var t = $("ai-text").value.trim();
          $("ai-text").value = "";
          aiSend(t);
        });
        $("ai-text").addEventListener("keydown", function (e) {
          if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("ai-form").requestSubmit(); }
        });
        $("ai-log").addEventListener("change", function (e) {
          var s = e.target.closest(".ai-cust");
          if (!s || !AI.last) return;
          var a = AI.last.acts[Number(s.dataset.aiI)];
          a.code = s.value;
          var box = s.closest(".ai-row").querySelector('input[type="checkbox"]');
          box.disabled = !aiReady(a);
          box.checked = aiReady(a);
        });
        $("ai-log").addEventListener("click", function (e) {
          var b = e.target.closest("[data-ai-save]");
          if (b) aiSave(b.closest(".ai-say"));
        });
        var was = "";
        try { was = localStorage.getItem("mg_ai_open") || ""; } catch (e) {}
        aiOpen(was === "1" || new URLSearchParams(location.search).get("ai") === "1");
      })();

    })();
  