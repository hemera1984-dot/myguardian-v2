// 마이가디언 공용 스크립트 — 전 화면 공유 유틸리티
// (사이드바 토글, HTML 이스케이프, 클립보드 복사)
(function () {
  "use strict";

  // 도움말 파일(guides.js)은 이 파일 옆에 있다 — 화면 HTML 열 개를 고치지 않으려고 여기서 불러온다
  var ASSET_BASE = (document.currentScript && document.currentScript.src || "").replace(/platform\.js[^/]*$/, "");

  window.mg = {
    // HTML 이스케이프 — innerHTML 조립 전 필수
    esc: function (s) {
      return String(s == null ? "" : s).replace(/[&<>"']/g, function (ch) {
        return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch];
      });
    },

    // JSON·수집 데이터에서 온 링크의 스킴 제한 (Codex 3차 제안) — http(s)만 허용.
    // javascript:·data: 등은 빈 링크(#)로 무력화한다. href에 넣기 전에 통과시킨다.
    safeUrl: function (u) {
      try {
        var p = new URL(String(u), window.location.href);
        return (p.protocol === "https:" || p.protocol === "http:") ? p.href : "#";
      } catch (e) {
        return "#";
      }
    },

    // 클립보드 복사 + 버튼 피드백
    copy: function (text, button) {
      function done() {
        if (!button) return;
        var original = button.textContent;
        button.textContent = "복사됨";
        setTimeout(function () { button.textContent = original; }, 1500);
      }
      function legacy() {
        var ta = document.createElement("textarea");
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
        done();
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done).catch(legacy); // 권한 거부 시 구식 복사로 폴백
      } else {
        legacy();
      }
    }
  };

  // 모바일 사이드바 토글 (+ Escape 닫기, 닫힘 시 inert로 탭 순서에서 제외 — Codex 3차 중요4)
  document.addEventListener("DOMContentLoaded", function () {
    var button = document.getElementById("mobile-menu");
    var sidebar = document.getElementById("platform-sidebar");
    var overlay = document.getElementById("platform-overlay");
    if (!button || !sidebar || !overlay) return;
    var mobile = window.matchMedia("(max-width: 767px)");

    // 데스크톱: 사이드바는 항상 보이고 접근 가능. 모바일: 닫혀 있으면 화면 밖이므로
    // inert·aria-hidden으로 키보드 탭 순서와 스크린리더에서 제외한다.
    function syncInert() {
      var hideFromA11y = mobile.matches && !sidebar.classList.contains("open");
      sidebar.inert = hideFromA11y;
      if (hideFromA11y) sidebar.setAttribute("aria-hidden", "true");
      else sidebar.removeAttribute("aria-hidden");
    }
    function closeMenu(focusButton) {
      sidebar.classList.remove("open");
      overlay.classList.remove("show");
      button.setAttribute("aria-expanded", "false");
      // inert를 걸기 전에 포커스를 먼저 햄버거로 옮긴다 — inert 적용 순간
      // 사이드바 안에 있던 포커스가 body로 튕겨 나가지 않도록.
      if (focusButton) button.focus();
      syncInert();
    }
    button.addEventListener("click", function () {
      var open = sidebar.classList.toggle("open");
      overlay.classList.toggle("show", open);
      button.setAttribute("aria-expanded", String(open));
      if (open) {
        syncInert(); // 먼저 inert 해제해야 포커스가 들어간다
        // 첫 포커스는 브랜드 로고가 아니라 첫 실제 메뉴 항목으로
        var firstMenu = sidebar.querySelector(".platform-nav a, .platform-nav button");
        if (firstMenu) firstMenu.focus();
      } else {
        closeMenu(true);
      }
    });
    overlay.addEventListener("click", function () { closeMenu(true); });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && sidebar.classList.contains("open")) closeMenu(true);
    });
    mobile.addEventListener("change", syncInert);
    syncInert();
  });

  // ---------- 설치 안내 ----------
  // 사이드바 하단의 업무공간 표시를 설치 버튼으로 대체한다. 설치는 화면을 떠나지 않고
  // 겹쳐서 띄운다 — 하던 일을 잃지 않게. (설치 전용 화면 install.html은 그대로 둔다:
  // 카톡으로 주소만 받은 팀원이 바로 여는 경로다.)

  var GUIDE = [
    ["아이폰·아이패드", ["사파리로 엽니다", "하단 공유 버튼을 누릅니다", '"홈 화면에 추가"를 선택합니다']],
    ["안드로이드", ["크롬으로 엽니다", '"이 기기에 바로 설치"를 누릅니다', "안내 창에서 설치를 확인합니다"]],
    ["데스크톱·노트북", ["크롬 또는 엣지로 엽니다", '"이 기기에 바로 설치"를 누르거나', "주소창 오른쪽 설치 아이콘을 누릅니다"]]
  ];

  function buildInstallModal(prompt) {
    var back = document.createElement("div");
    back.className = "install-modal-back";
    back.hidden = true;

    var box = document.createElement("div");
    box.className = "install-modal";
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    box.setAttribute("aria-labelledby", "install-modal-title");

    var head = document.createElement("div");
    head.className = "install-modal-head";
    var h = document.createElement("h2");
    h.id = "install-modal-title";
    h.textContent = "홈 화면에 바로가기 설치";
    var x = document.createElement("button");
    x.type = "button";
    x.className = "install-modal-x";
    x.setAttribute("aria-label", "닫기");
    x.textContent = "×";
    head.appendChild(h);
    head.appendChild(x);

    var desc = document.createElement("p");
    desc.className = "install-modal-desc";
    desc.textContent = "브라우저 주소 입력 없이 한 번에 열립니다. 새 계정이나 별도 데이터가 생기지 않습니다.";

    var actions = document.createElement("div");
    actions.className = "install-modal-actions";
    var go = document.createElement("button");
    go.type = "button";
    go.className = "install-primary";
    go.textContent = "이 기기에 바로 설치";
    var copy = document.createElement("button");
    copy.type = "button";
    copy.className = "install-secondary";
    copy.textContent = "앱 주소 복사";
    actions.appendChild(go);
    actions.appendChild(copy);

    var grid = document.createElement("div");
    grid.className = "install-modal-grid";
    GUIDE.forEach(function (g) {
      var card = document.createElement("div");
      var t = document.createElement("h3");
      t.textContent = g[0];
      var ol = document.createElement("ol");
      g[1].forEach(function (step) {
        var li = document.createElement("li");
        li.textContent = step;
        ol.appendChild(li);
      });
      card.appendChild(t);
      card.appendChild(ol);
      grid.appendChild(card);
    });

    var note = document.createElement("p");
    note.className = "install-modal-note";

    box.appendChild(head);
    box.appendChild(desc);
    box.appendChild(actions);
    box.appendChild(grid);
    box.appendChild(note);
    back.appendChild(box);
    document.body.appendChild(back);

    var lastFocus = null;
    function open() {
      lastFocus = document.activeElement;
      back.hidden = false;
      note.textContent = prompt.event
        ? "" : "이 브라우저에서는 자동 설치가 지원되지 않습니다. 위 기기별 안내를 따라 주세요.";
      go.disabled = !prompt.event;
      x.focus();
    }
    function close() {
      back.hidden = true;
      if (lastFocus && lastFocus.focus) lastFocus.focus();
    }

    x.addEventListener("click", close);
    back.addEventListener("click", function (e) { if (e.target === back) close(); });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && !back.hidden) close();
    });
    go.addEventListener("click", function () {
      if (!prompt.event) return;
      prompt.event.prompt();
      prompt.event = null;
      go.disabled = true;
      note.textContent = "설치 안내 창에서 확인을 눌러 주세요.";
    });
    copy.addEventListener("click", function () {
      window.mg.copy(new URL("intro.html", window.location.href).href, copy);
    });

    return open;
  }

  document.addEventListener("DOMContentLoaded", function () {
    var sidebar = document.getElementById("platform-sidebar");
    if (!sidebar) return;

    // 설치 화면 자신에게는 붙이지 않는다
    if (/install\.html$/.test(window.location.pathname)) return;

    var prompt = { event: null };
    window.addEventListener("beforeinstallprompt", function (e) {
      e.preventDefault();
      prompt.event = e;
    });

    addRequestMenu(sidebar);
    addAdminMenu(sidebar);
    buildRail(sidebar);
    fillTopbar();
    buildTabs(sidebar);

    var status = sidebar.querySelector(".sidebar-status");
    var existing = sidebar.querySelector("#btn-install");
    if (existing) existing.remove();

    // 초대는 누구나 할 수 있다. 승인은 총관리자·팀장급만 (서버가 판정).
    var invite = document.createElement("button");
    invite.type = "button";
    invite.id = "btn-invite";
    invite.className = "install-btn invite-btn";
    invite.innerHTML = '<span class="u-full">팀원 초대하기</span><span class="u-short">초대</span>';
    invite.addEventListener("click", function () {
      window.mg.copy(inviteText(), invite);
    });

    var btn = document.createElement("button");
    btn.type = "button";
    btn.id = "btn-install";
    btn.className = "install-btn";
    btn.innerHTML = '<span class="u-full">홈 화면에 바로가기 설치</span><span class="u-short">설치</span>';

    // 업무공간 표시를 걷어내고 그 자리(하단)에 초대·설치 버튼을 둔다
    if (status) status.replaceWith(invite);
    else sidebar.appendChild(invite);
    invite.after(btn);

    var open = buildInstallModal(prompt);
    btn.addEventListener("click", open);
  });


  // ── 아이콘 레일 (안B 채택, 2026-08-02) ────────────────────────────────
  // 메뉴 이름으로 스트로크 아이콘을 주입한다. 16개 화면 HTML을 고치지 않기 위해
  // 여기 한 곳에서만 처리한다. 이름이 목록에 없으면 아이콘 없이 라벨만 남는다.
  var RAIL_ICONS = {
    "홈": "M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1v-9z",
    "고객관리": "M9 11.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4zM3.5 19c.7-3 2.9-4.5 5.5-4.5s4.8 1.5 5.5 4.5M17 8h4M19 6v4",
    "청구·지급": "M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM3 10h18M8 15h3",
    "사례·판례": "M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 17h6",
    "학습": "M4 6.5A2.5 2.5 0 0 1 6.5 4H20v15H6.5A2.5 2.5 0 0 0 4 21.5zM9 9h7",
    "브리핑": "M3 5h18v12H3zM8 21h8M12 17v4",
    "보이스코칭": "M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7",
    "케어센터": "M4 5h8v15H6a2 2 0 0 1-2-2zM12 5h8v13a2 2 0 0 1-2 2h-6zM7 9h3M7 13h3",
    "보장분석": "M6 3h8l4 4v6M6 3v18h6M9 8h4M9 12h2M16.5 17.5a3 3 0 1 0-6 0 3 3 0 0 0 6 0zM18.6 19.6 21 22",
    "발행 데스크": "M4 4h16v5H4zM4 12h7v8H4zM13 12h7v8h-7z",
    "서재": "M5 4h3v16H5zM10 4h3v16h-3zM16.5 4.6l2.9.8-3.2 15.5-2.9-.8z",
    "마이가디언 홈": "M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1v-9z",
    "수정 요청": "M4 5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-7l-4 4v-4H5a1 1 0 0 1-1-1zM8 8.5h8M8 11.5h5",
    "관리자 설정": "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 13.5l1.4 1-1.5 2.6-1.7-.5-1.5.9-.4 1.7h-3l-.4-1.7-1.5-.9-1.7.5-1.5-2.6 1.4-1v-3l-1.4-1 1.5-2.6 1.7.5 1.5-.9.4-1.7h3l.4 1.7 1.5.9 1.7-.5 1.5 2.6-1.4 1z"
  };
  function railIcon(name) {
    var d = RAIL_ICONS[name];
    if (!d) return null;
    var svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("class", "nav-icon");
    svg.setAttribute("aria-hidden", "true");
    var path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
    return svg;
  }
  function buildRail(sidebar) {
    var links = sidebar.querySelectorAll(".platform-nav a");
    Array.prototype.forEach.call(links, function (a) {
      if (a.querySelector(".nav-icon")) return;
      var name = (a.textContent || "").trim();
      var icon = railIcon(name);
      var label = document.createElement("span");
      label.className = "nav-label";
      label.textContent = name;
      var 바깥 = a.classList.contains("nav-ext") || a.getAttribute("target") === "_blank";
      a.textContent = "";
      if (icon) a.appendChild(icon);
      a.appendChild(label);
      if (바깥) a.classList.add("nav-ext");   // 레일에서도 바깥 도구임을 표시로 남긴다
      a.setAttribute("title", name);
      if (a.classList.contains("active")) a.setAttribute("aria-current", "page");
    });
  }
  // 폰 하단 탭 (2026-10-04) — 햄버거에 메뉴를 숨기면 찾는 비율이 절반으로 떨어진다(NN/g).
  // 레일의 링크를 그대로 가져다 네 칸을 만들고(화면마다 경로가 달라도 맞는다), 다섯째 「더보기」는 기존 메뉴 서랍을 연다.
  // 탭은 이동만 한다 — 동작 단추는 화면 안에 둔다. 767px 이하에서만 보인다(platform.css).
  function buildTabs(sidebar) {
    if (document.querySelector(".mobile-tabs")) return;
    var links = Array.prototype.slice.call(sidebar.querySelectorAll(".platform-nav a"));
    var want = ["홈", "고객관리", "브리핑", "케어센터"];
    var pick = want.map(function (n) {
      return links.filter(function (a) { return (a.getAttribute("title") || a.textContent).trim() === n; })[0];
    }).filter(Boolean);
    if (pick.length < 3) pick = links.filter(function (a) { return a.getAttribute("target") !== "_blank"; }).slice(0, 4);
    var nav = document.createElement("nav");
    nav.className = "mobile-tabs";
    nav.setAttribute("aria-label", "주 메뉴");
    pick.forEach(function (a) {
      var t = document.createElement("a");
      t.href = a.getAttribute("href");
      var name = (a.getAttribute("title") || a.textContent).trim();
      var icon = a.querySelector(".nav-icon");
      if (icon) t.appendChild(icon.cloneNode(true));
      var label = document.createElement("span");
      label.textContent = name === "고객관리" ? "고객" : name;
      t.appendChild(label);
      if (a.classList.contains("active")) { t.className = "on"; t.setAttribute("aria-current", "page"); }
      nav.appendChild(t);
    });
    var more = document.createElement("button");
    more.type = "button";
    more.innerHTML = '<svg class="nav-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M5 12h14M5 17h14"/></svg><span>더보기</span>';
    more.addEventListener("click", function () { var m = document.getElementById("mobile-menu"); if (m) m.click(); });
    nav.appendChild(more);
    document.body.appendChild(nav);
    document.body.classList.add("has-tabs");
  }
  // 상단바에 현재 위치와 브랜드를 둔다 — 레일은 탐색만 맡는다 (역할 분리)
  function fillTopbar() {
    var bar = document.querySelector(".platform-topbar");
    if (!bar || bar.querySelector(".topbar-brand")) return;
    var brand = document.createElement("span");
    brand.className = "topbar-brand";
    brand.textContent = "마이가디언";
    var ctx = bar.querySelector(".topbar-context");
    if (ctx) bar.insertBefore(brand, ctx);
    else bar.appendChild(brand);
  }

  // 수정 요청 메뉴 — 로그인한 계정 전원에게 보인다(2026-09-20 사용자: 「팀원들이 프로그램
  // 수정요청 등을 올릴 메뉴」). 화면 HTML 16개를 고치지 않으려고 여기 한 곳에서 붙인다.
  // 보이스코칭(2026-10-29)까지 메뉴 아홉 개로 상한이 찼다 — 더 늘리려면 헌법의 상한부터 다시 본다.
  function addRequestMenu(sidebar) {
    var loggedIn = false;
    try { loggedIn = !!localStorage.getItem("mg_session"); } catch (e) {}
    if (!loggedIn) return;
    var nav = sidebar.querySelector(".platform-nav");
    if (!nav || nav.querySelector("[data-request-link]")) return;

    var here = window.location.pathname;
    var depth = (here.replace(/\/[^/]*$/, "/").split("/web/")[1] || "").split("/").filter(Boolean).length;
    var prefix = depth ? new Array(depth + 1).join("../") : "";

    var label = document.createElement("p");
    label.className = "nav-group-label";
    label.textContent = "함께";
    var link = document.createElement("a");
    link.href = prefix + "requests/";
    link.textContent = "수정 요청";
    link.setAttribute("data-request-link", "");
    if (/\/requests\//.test(here)) link.className = "active";
    nav.appendChild(label);
    nav.appendChild(link);
  }

  // 관리자 메뉴 — 승인 권한이 있는 계정에만 보인다.
  // 화면을 가리는 것일 뿐 차단이 아니다. 주소를 직접 열어도 서버가 데이터를 주지 않는다.
  function addAdminMenu(sidebar) {
    var isAdmin = false;
    try { isAdmin = localStorage.getItem("mg_is_admin") === "1"; } catch (e) {}
    if (!isAdmin) return;
    var nav = sidebar.querySelector(".platform-nav");
    if (!nav || nav.querySelector('[data-admin-link]')) return;

    // 화면 위치에 상관없이 맞는 경로를 만든다 (web/ 아래 어느 깊이에서든)
    var here = window.location.pathname;
    var depth = (here.replace(/\/[^/]*$/, "/").split("/web/")[1] || "").split("/").filter(Boolean).length;
    var prefix = depth ? new Array(depth + 1).join("../") : "";

    var label = document.createElement("p");
    label.className = "nav-group-label";
    label.textContent = "관리";
    var link = document.createElement("a");
    link.href = prefix + "admin/";
    link.textContent = "관리자 설정";
    link.setAttribute("data-admin-link", "");
    if (/\/admin\//.test(here)) link.className = "active";
    nav.appendChild(label);
    nav.appendChild(link);
  }

  // 초대 주소는 언제나 진입 화면(web/intro.html)을 가리켜야 한다. 사이드바 초대 버튼은
  // 모든 화면에 있으므로, 현재 페이지 기준으로 상대 해석하면 케어센터에서 누를 때
  // web/care/intro.html이 되어 받는 사람에게 404가 뜬다 (2026-08-05 교정).
  function introUrl() {
    var path = window.location.href.split(/[?#]/)[0];
    var at = path.lastIndexOf("/web/");
    if (at >= 0) return path.slice(0, at + 5) + "intro.html";
    return new URL("/intro.html", window.location.origin).href;
  }

  // 초대 문구 — 받는 사람이 주소를 열고 구글로 로그인하면 승인 대기로 잡힌다
  function inviteText() {
    var sender = "";
    try {
      var s = JSON.parse(localStorage.getItem("mg_care_sender") || "{}");
      if (s["이름"]) sender = s["이름"];
    } catch (e) {}
    var url = introUrl();
    return [
      "[마이가디언 초대]",
      "",
      "안녕하세요" + (sender ? ", " + sender + "입니다" : "") + ".",
      "우리 팀 업무 플랫폼 마이가디언에 초대합니다.",
      "",
      "아래 주소를 열고 구글 계정으로 로그인해 주세요.",
      url,
      "",
      "로그인하면 승인 대기 상태가 됩니다.",
      "관리자가 승인하면 바로 이용할 수 있습니다."
    ].join("\n");
  }

  // ── 화면별 「?」 도움말 (2026-10-11, 하랑지점·모션보드와 같은 방식) ─────────
  // 제목 옆 「?」를 누르면 guides.js 에서 그 화면 몫만 접힌 목록으로 연다. 도움말이 있으면 설명 한 줄은 숨긴다.
  // 홈에는 업데이트 뒤 처음 한 번 「이번에 바뀐 것」을 띄운다 — 확인하면 다음 날짜까지 안 뜬다.
  function guideKey(p) {
    if (/install\.html$/.test(p)) return "install";
    if (/\/care\/desk\.html$/.test(p)) return "desk";
    if (/\/care\/shelf\.html$/.test(p)) return "shelf";
    var m = p.match(/\/(customers|claims|cases|learn|brief|coach|requests|admin)\/(index\.html)?$/);
    if (m) return m[1];
    return /^\/(web\/)?(index\.html)?$/.test(p) ? "home" : "";
  }
  window.mg.guideKey = guideKey;

  function mountGuide() {
    var G = window.MG_GUIDE, key = guideKey(window.location.pathname);
    var items = G && G.screens[key];
    var h1 = document.querySelector(".page-heading h1, #h-date, .shelf-hero__title");
    if (!items || !items.length || !h1 || document.querySelector(".mg-help-btn")) return;
    var esc = window.mg.esc;
    var head = h1.closest(".page-heading, .h-mast, header, section") || h1.parentNode;
    var box = document.createElement("div");
    box.className = "mg-help";
    box.hidden = true;
    box.innerHTML = items.map(function (it, i) {
      return '<details class="mg-help-item"' + (i ? "" : " open") + "><summary>" + esc(it.t)
        + (it.sub ? " <small>" + esc(it.sub) + "</small>" : "") + '</summary><div class="mg-help-body">' + it.body + "</div></details>";
    }).join("");
    head.after(box);
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mg-help-btn";
    btn.textContent = "?";
    btn.setAttribute("aria-label", "이 화면 도움말");
    btn.setAttribute("aria-expanded", "false");
    btn.addEventListener("click", function () {
      box.hidden = !box.hidden;
      btn.setAttribute("aria-expanded", String(!box.hidden));
    });
    h1.after(btn);
    var desc = head.classList.contains("page-heading") && head.querySelector("p:not(.eyebrow)");
    if (desc) desc.hidden = true;

    if (key === "home" && G.news) {
      var seen = "";
      try { seen = localStorage.getItem("mg_news_seen") || ""; } catch (e) {}
      if (seen === G.news.date) return;
      var card = document.createElement("section");
      card.className = "mg-news";
      card.setAttribute("aria-label", "이번에 바뀐 것");
      card.innerHTML = '<p class="mg-news-h">이번에 바뀐 것 · ' + Number(G.news.date.slice(5, 7)) + "월 " + Number(G.news.date.slice(8)) + "일</p>"
        + G.news.body + '<button type="button" class="h-btn">확인</button>';
      // 최근 3개를 두 줄씩만 보이고 나머지는 접는다(펼치면 전문) — 30줄이 홈의 오늘 일정을 화면 밖으로 밀어냈다(2026-12-19)
      var ul = card.querySelector("ul"), 지난것 = ul ? [].slice.call(ul.children, 3) : [];
      if (지난것.length) {
        var more = document.createElement("details");
        more.innerHTML = "<summary>" + ul.children.length + "개 모두 보기</summary><ul></ul>";
        지난것.forEach(function (li) { more.lastChild.appendChild(li); });
        [].forEach.call(ul.children, function (li) { li.innerHTML = "<div>" + li.innerHTML + "</div>"; }); // 줄임은 안쪽 칸에 — li에 걸면 글머리 점이 사라진다
        ul.after(more);
      }
      card.querySelector("button").addEventListener("click", function () {
        try { localStorage.setItem("mg_news_seen", G.news.date); } catch (e) {}
        card.remove();
      });
      box.after(card);
    }
  }

  document.addEventListener("DOMContentLoaded", function () {
    if (!guideKey(window.location.pathname) || !ASSET_BASE) return;
    if (window.MG_GUIDE) return mountGuide();
    var s = document.createElement("script");
    s.src = ASSET_BASE + "guides.js";
    s.onload = mountGuide;
    document.head.appendChild(s);
  });
})();
