// 화면 디자인 (2026-11-23 적용, 시안 D): 위쪽 탭·작은 탭을 모두 왼쪽 사이드바로, 위쪽에는 지금 페이지 위치만 표시
// 기존 탭 버튼은 숨겨 두고 그대로 눌러서 화면을 바꿈 (app.js의 화면 전환 로직은 그대로 사용)
(function () {
  // 채운(솔리드) 아이콘
  const ICON = {
    home: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M11.3 2.7a1 1 0 0 1 1.4 0l8.5 8a1 1 0 0 1-.7 1.7H19V20a2 2 0 0 1-2 2h-3v-6h-4v6H7a2 2 0 0 1-2-2v-7.6H3.5a1 1 0 0 1-.7-1.7z"/></svg>',
    employee: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 10.4 3.2 1.9a1 1 0 1 1-1 1.7l-3.7-2.2A1 1 0 0 1 11 13V7a1 1 0 1 1 2 0z"/></svg>',
    admin: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 2a1 1 0 0 1 1 1v1h8V3a1 1 0 1 1 2 0v1h1a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3h1V3a1 1 0 0 1 1-1zM4 10v9a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-9zm3 3h4v4H7z"/></svg>',
    hq: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="9" cy="7.5" r="3.5"/><path d="M2 19.5C2 15.9 5.1 13 9 13s7 2.9 7 6.5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z"/><path d="M17.5 8a1 1 0 0 1 1 1v1.5H20a1 1 0 1 1 0 2h-1.5V14a1 1 0 1 1-2 0v-1.5H15a1 1 0 1 1 0-2h1.5V9a1 1 0 0 1 1-1z"/></svg>',
    notice: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M18 3.5a1 1 0 0 1 1.6.8v15.4a1 1 0 0 1-1.6.8L13.6 17H11l.9 3.3a1 1 0 0 1-1 1.3H9.3a1 1 0 0 1-1-.8L7.2 17H6a4 4 0 0 1 0-8h7.6z"/><path d="M21 10.5a1.5 1.5 0 0 1 0 3z"/></svg>',
  };
  const SHORT = { home: '홈', employee: '나의 근무', admin: '근태', hq: '관리', notice: '공지' };  const ORDER = ['home', 'employee', 'admin', 'hq', 'notice']; // 공지사항은 맨 아래
  const CHEV = '<svg class="dchev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>';
  // 접은 그룹 (이 기기에 기억)
  let collapsed = new Set();
  try { collapsed = new Set(JSON.parse(localStorage.getItem('dnavCollapsed') || '[]')); } catch (_) {}
  const topTab = (v) => document.querySelector(`.topbar .tab[data-view="${v}"]`);
  const subRow = (v) => document.querySelector(`#admin-view .subtabs[data-for="${v}"]`);
  const cleanText = (el) => [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim() || el.textContent.trim();
  const badgeOf = (el) => { const b = el.querySelector('.ot-badge:not([hidden])'); return b && b.textContent.trim() ? b.textContent.trim() : ''; };

  function current() {
    const t = document.querySelector('.topbar .tab.active');
    const v = t?.dataset.view || 'employee';
    const row = subRow(v);
    const s = row?.querySelector('[data-sub].active');
    return { v, title: t ? cleanText(t) : '', sub: s ? s.dataset.sub : null, subTitle: s ? cleanText(s) : '' };
  }

  function build() {
    const nav = document.getElementById('dnav');
    if (!nav) return;
    const cur = current();
    let html = '<div class="dhead"><span class="dlogo"><img src="icons/icon-192.png" alt="Adecco"></span><b>아데코코리아</b><button class="dclose" aria-label="닫기">✕</button></div><div class="dmenu">';
    ORDER.forEach((v) => {
      const t = topTab(v);
      if (!t || t.hidden) return;
      const row = subRow(v);
      const subs = row ? [...row.querySelectorAll('[data-sub]')].filter((b) => !b.hidden && getComputedStyle(b).display !== 'none') : [];
      const groupOn = cur.v === v;
      const folded = subs.length && collapsed.has(v);
      // 접힌 그룹은 세부 메뉴의 배지를 합쳐서 그룹 줄에 표시
      const sum = folded ? subs.map(badgeOf).reduce((a, x) => a + (Number(x) || 0), 0) : 0;
      const tb = badgeOf(t) || (sum ? String(sum) : '');
      html += `<div class="dgroup ${groupOn ? 'on' : ''} ${subs.length ? 'has-subs' : ''} ${folded ? 'folded' : ''}">`;
      html += `<button class="dtop" data-v="${v}" ${subs.length ? 'data-fold="1"' : ''}>${ICON[v] || ''}<span>${cleanText(t)}</span>${tb ? `<i class="dbadge">${tb}</i>` : ''}${subs.length ? CHEV : ''}</button>`;
      if (subs.length && !folded) {
        html += '<div class="dsubs">' + subs.map((b) => {
          const bd = badgeOf(b);
          return `<button class="dsub ${groupOn && cur.sub === b.dataset.sub ? 'on' : ''}" data-v="${v}" data-s="${b.dataset.sub}"><span>${cleanText(b)}</span>${bd ? `<i class="dbadge">${bd}</i>` : ''}</button>`;
        }).join('') + '</div>';
      }
      html += '</div>';
    });
    nav.innerHTML = html + '</div>';
    // 휴대폰 아래 탭바 (큰 메뉴만)
    const bb = document.getElementById('dbottom');
    if (bb) bb.innerHTML = ORDER.map((v) => { const t = topTab(v); if (!t || t.hidden) return ''; const b = badgeOf(t) || [...(subRow(v)?.querySelectorAll('[data-sub]') || [])].map(badgeOf).find(Boolean) || ''; return `<button data-v="${v}" class="${cur.v === v ? 'on' : ''}">${ICON[v]}<span>${SHORT[v]}</span>${b ? `<i class="dbadge">${b}</i>` : ''}</button>`; }).join('');
    // 위쪽: 지금 페이지 위치
    const crumb = document.getElementById('dcrumb');
    if (crumb) crumb.innerHTML = cur.subTitle ? `<span class="dc-group">${cur.title}</span><span class="dc-sep">›</span><b>${cur.subTitle}</b>` : `<b>${cur.title}</b>`;
  }

  function setup() {
    if (document.getElementById('dnav')) return;
    const nav = document.createElement('nav'); nav.id = 'dnav';
    document.body.appendChild(nav);
    const bd = document.createElement('div'); bd.id = 'dbackdrop'; document.body.appendChild(bd);
    document.body.classList.add('dlayout');
    const bar = document.querySelector('.topbar');
    const menuBtn = document.createElement('button'); menuBtn.id = 'dmenu-btn'; menuBtn.innerHTML = '☰'; menuBtn.setAttribute('aria-label', '메뉴');
    const crumb = document.createElement('div'); crumb.id = 'dcrumb';
    bar.insertBefore(menuBtn, bar.firstChild);
    bar.insertBefore(crumb, bar.querySelector('.tabs'));
    const mlogo = document.createElement('img'); mlogo.id = 'dmlogo'; mlogo.src = 'icons/icon-192.png'; mlogo.alt = 'Adecco'; bar.insertBefore(mlogo, crumb);
    const rbtn = document.createElement('button'); rbtn.id = 'drefresh'; rbtn.setAttribute('aria-label', '새로고침'); rbtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M20 12a8 8 0 1 1-2.3-5.7"/><path d="M20 4v5h-5"/></svg>'; rbtn.addEventListener('click', () => location.reload()); bar.appendChild(rbtn);
    const bottom = document.createElement('nav'); bottom.id = 'dbottom'; document.body.appendChild(bottom);
    bottom.addEventListener('click', (e) => { const b = e.target.closest('button[data-v]'); if (!b) return; const t = topTab(b.dataset.v); if (!t.classList.contains('active')) t.click(); window.scrollTo(0, 0); });
    const note = document.getElementById('manager-note'); const av = document.getElementById('admin-view'); if (note && av) av.insertBefore(note, av.firstChild);
    const cc = document.querySelector('.clock-card'); if (cc && !cc.querySelector('.dtoday') && !document.getElementById('dgreet')) { const h = document.createElement('h2'); h.className = 'dtoday'; h.textContent = '오늘 근무'; cc.insertBefore(h, cc.firstChild); }
    const close = () => document.body.classList.remove('dnav-open');
    menuBtn.addEventListener('click', () => document.body.classList.add('dnav-open'));
    bd.addEventListener('click', close);
    nav.addEventListener('click', (e) => {
      if (e.target.closest('.dclose')) return close();
      if (e.target.closest('.dlogo, .dhead b')) return goHome(); // 서랍 위 로고·회사명 → 홈
      const b = e.target.closest('button[data-v]'); if (!b) return;
      if (b.dataset.fold) { // 세부 메뉴가 있는 그룹 줄 → 접기/펼치기만
        if (collapsed.has(b.dataset.v)) collapsed.delete(b.dataset.v); else collapsed.add(b.dataset.v);
        try { localStorage.setItem('dnavCollapsed', JSON.stringify([...collapsed])); } catch (_) {}
        return build();
      }
      const t = topTab(b.dataset.v);
      if (!t.classList.contains('active')) t.click();
      if (b.dataset.s) subRow(b.dataset.v)?.querySelector(`[data-sub="${b.dataset.s}"]`)?.click();
      close();
      window.scrollTo(0, 0);
    });
    // 탭 상태(활성·숨김·배지)가 바뀌면 사이드바·위치 표시를 다시 그림
    const obs = new MutationObserver(() => { clearTimeout(obs.t); obs.t = setTimeout(build, 30); });
    [document.querySelector('.topbar .tabs'), ...document.querySelectorAll('#admin-view .subtabs')].forEach((el) => el && obs.observe(el, { subtree: true, attributes: true, attributeFilter: ['class', 'hidden'], childList: true, characterData: true }));
    build();
  }

  // 로그인 화면: 왼쪽(휴대폰은 위쪽) 남색 브랜드 영역 + 오른쪽 로그인 카드
  function setupLogin() {
    const lv = document.getElementById('login-view');
    if (!lv || lv.querySelector('.dlogin-brand')) return;
    // 흰 바탕 로그인 (시프티 로그인 화면 느낌): 왼쪽 위 CI·회사명, 오른쪽 위 문의 안내,
    // 가운데 큰 '로그인' 제목 + 막대형 입력칸·버튼, 맨 아래 저작권 표시
    const brand = document.createElement('header');
    brand.className = 'dlogin-brand';
    brand.innerHTML = '<span class="dlogin-logo"><img src="icons/icon-192.png" alt="Adecco"></span><b>아데코코리아</b>'
      + '<span class="dlogin-ask">계정 관련 사항은 <b>담당 매니저</b>에게 문의해 주세요</span>';
    lv.insertBefore(brand, lv.firstChild);
    const form = document.getElementById('login-form');
    if (form && !form.querySelector('.dlogin-title')) {
      const t = document.createElement('div');
      t.className = 'dlogin-title';
      t.innerHTML = '<span class="dlogin-mci"><img src="icons/icon-192.png" alt="Adecco"></span><h2>로그인</h2>';
      form.insertBefore(t, form.firstChild);
    }
  }
  // 샤플형 (2026-11-25): 출퇴근 카드의 날짜·시계·출퇴근 칸·버튼을 파란 카드로 묶음 (요소·id는 옮기기만 함),
  // 점포별 출근 현황의 숫자 카드를 맨 위로, '퇴근 미기록' 숫자 카드를 누르면 아래 목록을 펼침
  function setupShopl() {
    const cc = document.querySelector('.clock-card');
    if (cc && !cc.querySelector('.sclock')) {
      const box = document.createElement('div'); box.className = 'sclock';
      ['now-date', 'now-time', 'status-row', 'status-badge', 'clock-buttons', 'qr-clock-buttons'].forEach((k) => {
        const el = document.getElementById(k) || cc.querySelector('.' + k);
        if (el) box.appendChild(el);
      });
      cc.insertBefore(box, cc.querySelector('#gps-box'));
      // 인사말·오늘 스케줄 카드(index.html)에 특정일·지원 안내 문구를 옮김
      const sc = cc.querySelector('.ssched'); const wh = document.getElementById('work-hours'); if (sc && wh) sc.appendChild(wh);
      cc.classList.add('sflat');
    }
    const kpi = document.getElementById('today-kpi'); const mo = document.getElementById('missout-box');
    if (kpi && mo) mo.parentNode.insertBefore(kpi, mo);
    document.getElementById('kpi-miss-btn')?.addEventListener('click', () => {
      const d = document.getElementById('missout-box'); if (!d || d.hidden) return;
      d.open = true; d.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }
  // PC 위쪽 메뉴 (2026-11-25): 위쪽 띠에 CI + 큰 메뉴, 작은 탭은 원래 탭 버튼을 알약 모양으로 보여 줌(CSS).
  // 휴대폰(≤900px)에서는 CSS가 이 메뉴를 숨기고 ☰ 서랍(#dnav)을 씀
  function buildTopNav() {
    const nav = document.getElementById('ntop');
    if (!nav) return;
    nav.innerHTML = ORDER.map((v) => {
      const t = topTab(v);
      if (!t || t.hidden) return '';
      const bd = badgeOf(t);
      return `<button type="button" data-v="${v}" class="${t.classList.contains('active') ? 'on' : ''}">${cleanText(t)}${bd ? `<i class="nbadge">${bd}</i>` : ''}</button>`;
    }).join('');
  }
  // 로고·회사명 누르면 홈으로 (홈 탭이 없는 화면이면 아무 일 없음)
  function goHome() {
    const t = topTab('home');
    if (!t || t.hidden) return;
    document.body.classList.remove('dnav-open');
    if (!t.classList.contains('active')) t.click();
    window.scrollTo(0, 0);
  }
  function setupTopNav() {
    const bar = document.querySelector('.topbar');
    if (!bar || document.getElementById('ntop')) return;
    document.body.classList.add('ntop');
    const brand = document.createElement('div'); brand.id = 'nbrand';
    brand.innerHTML = '<span class="nlogo"><img src="icons/icon-192.png" alt="Adecco"></span><b>아데코코리아</b>';
    const nav = document.createElement('nav'); nav.id = 'ntop';
    const crumb = document.getElementById('dcrumb');
    bar.insertBefore(brand, crumb); bar.insertBefore(nav, crumb);
    brand.title = '홈으로'; brand.addEventListener('click', goHome); // 로고·회사명 누르면 홈 (2026-12-01)
    nav.addEventListener('click', (e) => {
      const b = e.target.closest('[data-v]'); if (!b) return;
      const t = topTab(b.dataset.v);
      if (t && !t.classList.contains('active')) t.click();
      window.scrollTo(0, 0);
    });
    const obs = new MutationObserver(() => { clearTimeout(obs.t); obs.t = setTimeout(buildTopNav, 30); });
    const tabs = document.querySelector('.topbar .tabs');
    if (tabs) obs.observe(tabs, { subtree: true, attributes: true, attributeFilter: ['class', 'hidden'], childList: true, characterData: true });
    buildTopNav();
  }
  // 휴대폰 작은 탭 줄 (2026-12-03): 옆으로 밀지 않고 여러 줄로. 첫 줄만 보이고, 아래 ▾ 를 누르면 나머지 줄이 펼쳐짐 (PC는 그대로)
  //  고른 탭이 첫 줄에 없으면 펼친 채로 보여 줌
  function setupSubToggle() {
    const mobile = () => window.matchMedia('(max-width: 900px)').matches;
    const rows = [...document.querySelectorAll('#admin-view .subtabs')];
    const update = (row, b) => {
      if (row.hidden || !mobile()) { b.hidden = true; return; }
      const tabs = [...row.querySelectorAll('.subtab')].filter((t) => !t.hidden && getComputedStyle(t).display !== 'none');
      const top0 = tabs[0]?.offsetTop ?? 0;
      const extra = tabs.filter((t) => t.offsetTop > top0 + 4);
      b.hidden = !extra.length;
      if (!row.classList.contains('open') && extra.some((t) => t.classList.contains('active'))) row.classList.add('open');
      b.classList.toggle('on', row.classList.contains('open'));
      b.classList.toggle('dot', !row.classList.contains('open') && extra.some((t) => { const g = t.querySelector('.ot-badge'); return g && !g.hidden && !g.classList.contains('muted-badge'); }));
    };
    rows.forEach((row) => {
      if (row.nextElementSibling?.classList.contains('st-toggle')) return;
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'st-toggle'; b.setAttribute('aria-label', '메뉴 더 보기'); b.hidden = true;
      b.innerHTML = '<span>▾</span>';
      row.after(b);
      b.addEventListener('click', () => { row.classList.toggle('open'); update(row, b); });
      const run = () => requestAnimationFrame(() => update(row, b));
      new MutationObserver(run).observe(row, { subtree: true, attributes: true, attributeFilter: ['class', 'hidden'], childList: true, characterData: true });
      window.addEventListener('resize', run);
      run();
    });
  }
  const init = () => { setup(); setupLogin(); setupShopl(); setupTopNav(); setupSubToggle(); };
  if (document.readyState !== 'loading') init(); else document.addEventListener('DOMContentLoaded', init);
})();

// ---- 날짜·시간·월 선택 창 (2026-12-04 사용자: 브라우저 기본 선택 창 대신 테마에 맞춘 창) ----
// input[type=date|time|month|datetime-local]을 누르면 기본 창 대신 이 창을 띄우고, 고른 값을 input에 넣은 뒤 input·change 이벤트를 보냄 (app.js 그대로)
(() => {
  const TYPES = ['date', 'time', 'month', 'datetime-local'];
  const pad = (n) => String(n).padStart(2, '0');
  const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const WD = ['일', '월', '화', '수', '목', '금', '토'];
  let box; let back; let cur = null;
  const isSheet = () => window.innerWidth <= 600;
  const target = (el) => (el && el.tagName === 'INPUT' && TYPES.includes(el.type) && !el.disabled && !el.readOnly ? el : null);

  function build() {
    box = document.createElement('div'); box.className = 'dpk'; box.hidden = true;
    back = document.createElement('div'); back.className = 'dpk-back'; back.hidden = true;
    back.addEventListener('pointerdown', (e) => { e.preventDefault(); close(); });
    box.addEventListener('pointerdown', (e) => { if (!e.target.closest('.dpk-col')) e.preventDefault(); });
    box.addEventListener('click', onClick);
  }
  function open(inp) {
    if (!box) build();
    const type = inp.type; const v = inp.value || '';
    let date = ''; let h = null; let mi = null;
    if (type === 'date') date = v;
    else if (type === 'month') date = v ? `${v}-01` : '';
    else if (type === 'time') { if (v) [h, mi] = v.slice(0, 5).split(':').map(Number); }
    else if (v) { date = v.slice(0, 10); [h, mi] = v.slice(11, 16).split(':').map(Number); }
    let base = date || todayStr();
    const mn = (inp.min || '').slice(0, 10); const mx = (inp.max || '').slice(0, 10);
    if (!date && type !== 'month') { if (mn && base < mn) base = mn; if (mx && base > mx) base = mx; }
    cur = { inp, type, y: +base.slice(0, 4), m: +base.slice(5, 7), date, h, mi };
    const host = inp.closest('dialog[open]') || document.body;
    host.append(back, box);
    box.hidden = false; back.hidden = false;
    render(); place();
    box.querySelectorAll('.dpk-col .sel').forEach((el) => { el.parentNode.scrollTop = el.offsetTop - el.parentNode.clientHeight / 2 + el.offsetHeight / 2; });
  }
  function close() { if (!box) return; box.hidden = true; back.hidden = true; cur = null; }
  function commit(val) {
    const inp = cur.inp; close();
    inp.value = val;
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  }
  const okDay = (ds) => { const mn = (cur.inp.min || '').slice(0, 10); const mx = (cur.inp.max || '').slice(0, 10); return !(mn && ds < mn) && !(mx && ds > mx); };
  const okMonth = (ym) => { const mn = (cur.inp.min || '').slice(0, 7); const mx = (cur.inp.max || '').slice(0, 7); return !(mn && ym < mn) && !(mx && ym > mx); };
  function calHtml() {
    const { y, m } = cur; const first = new Date(y, m - 1, 1).getDay(); const days = new Date(y, m, 0).getDate();
    const t = todayStr(); let cells = '';
    for (let i = 0; i < first; i++) cells += '<span></span>';
    for (let d = 1; d <= days; d++) {
      const ds = `${y}-${pad(m)}-${pad(d)}`; const wd = (first + d - 1) % 7;
      cells += `<button type="button" data-day="${ds}" class="${ds === t ? 'today' : ''}${ds === cur.date ? ' sel' : ''}${wd === 0 ? ' sun' : ''}" ${okDay(ds) ? '' : 'disabled'}>${d}</button>`;
    }
    return `<div class="dpk-cal"><div class="dpk-head"><button type="button" class="dpk-nav" data-nav="-1" aria-label="이전 달">‹</button><b>${y}년 ${m}월</b><button type="button" class="dpk-nav" data-nav="1" aria-label="다음 달">›</button></div>
      <div class="dpk-wd">${WD.map((w, i) => `<span class="${i === 0 ? 'sun' : ''}">${w}</span>`).join('')}</div><div class="dpk-days">${cells}</div></div>`;
  }
  function monHtml() {
    const { y } = cur; const sel = cur.date.slice(0, 7); const t = todayStr().slice(0, 7);
    return `<div class="dpk-cal"><div class="dpk-head"><button type="button" class="dpk-nav" data-ynav="-1" aria-label="이전 해">‹</button><b>${y}년</b><button type="button" class="dpk-nav" data-ynav="1" aria-label="다음 해">›</button></div>
      <div class="dpk-months">${[...Array(12)].map((_, i) => { const ym = `${y}-${pad(i + 1)}`; return `<button type="button" data-mon="${ym}" class="${ym === t ? 'today' : ''}${ym === sel ? ' sel' : ''}" ${okMonth(ym) ? '' : 'disabled'}>${i + 1}월</button>`; }).join('')}</div></div>`;
  }
  function timeHtml() {
    const col = (n, key, val) => `<div class="dpk-col">${[...Array(n)].map((_, i) => `<button type="button" data-${key}="${i}" class="${i === val ? 'sel' : ''}">${pad(i)}</button>`).join('')}</div>`;
    return `<div class="dpk-time"><div class="dpk-thead"><span>시</span><span>분</span></div><div class="dpk-cols">${col(24, 'h', cur.h)}${col(60, 'mi', cur.mi)}</div></div>`;
  }
  function render() {
    const { type, inp } = cur;
    const hasTime = type === 'time' || type === 'datetime-local';
    const body = type === 'month' ? monHtml() : type === 'time' ? timeHtml() : type === 'date' ? calHtml() : calHtml() + timeHtml();
    const nowLbl = type === 'time' ? '지금' : type === 'month' ? '이번 달' : '오늘';
    box.className = `dpk${type === 'datetime-local' ? ' dt' : ''}${type === 'time' ? ' tm' : ''}${isSheet() ? ' sheet' : ''}`;
    back.className = `dpk-back${isSheet() ? ' sheet' : ''}`;
    box.innerHTML = `${isSheet() ? '<i class="dpk-grip"></i>' : ''}<div class="dpk-body">${body}</div>
      <div class="dpk-foot"><button type="button" class="dpk-b" data-act="now">${nowLbl}</button>${inp.required ? '' : '<button type="button" class="dpk-b" data-act="clear">지우기</button>'}<span></span>${hasTime ? '<button type="button" class="dpk-b ok" data-act="ok">확인</button>' : '<button type="button" class="dpk-b" data-act="close">닫기</button>'}</div>`;
  }
  function place() {
    if (!cur) return;
    if (isSheet()) { box.style.left = box.style.top = ''; return; }
    const r = cur.inp.getBoundingClientRect(); const w = box.offsetWidth; const h = box.offsetHeight;
    let left = Math.min(Math.max(8, r.left), window.innerWidth - w - 8);
    let top = r.bottom + 6; if (top + h > window.innerHeight - 8 && r.top - h - 6 > 8) top = r.top - h - 6;
    box.style.left = `${left}px`; box.style.top = `${Math.max(8, top)}px`;
  }
  function onClick(e) {
    const b = e.target.closest('button'); if (!b || b.disabled || !cur) return;
    const { type } = cur; const d = b.dataset;
    if (d.nav) { cur.m += Number(d.nav); if (cur.m < 1) { cur.m = 12; cur.y -= 1; } if (cur.m > 12) { cur.m = 1; cur.y += 1; } return keep(); }
    if (d.ynav) { cur.y += Number(d.ynav); return keep(); }
    if (d.mon) return commit(d.mon);
    if (d.day) { if (type === 'date') return commit(d.day); cur.date = d.day; return keep(); }
    if (d.h !== undefined) { cur.h = Number(d.h); if (cur.mi === null) cur.mi = 0; return mark(b); }
    if (d.mi !== undefined) { cur.mi = Number(d.mi); if (cur.h === null) cur.h = new Date().getHours(); return mark(b); }
    if (d.act === 'close') return close();
    if (d.act === 'clear') return commit('');
    if (d.act === 'now') {
      const n = new Date(); const t = todayStr();
      if (type === 'date') return commit(t);
      if (type === 'month') return commit(t.slice(0, 7));
      cur.h = n.getHours(); cur.mi = n.getMinutes(); if (type === 'datetime-local') { cur.date = t; cur.y = +t.slice(0, 4); cur.m = +t.slice(5, 7); }
      return keep(true);
    }
    if (d.act === 'ok') {
      if (cur.h === null) cur.h = 0; if (cur.mi === null) cur.mi = 0;
      const hm = `${pad(cur.h)}:${pad(cur.mi)}`;
      if (type === 'time') return commit(hm);
      if (!cur.date) { box.querySelector('.dpk-days')?.classList.add('need'); return; }
      return commit(`${cur.date}T${hm}`);
    }
  }
  function mark(b) { b.parentNode.querySelectorAll('.sel').forEach((x) => x.classList.remove('sel')); b.classList.add('sel'); }
  function keep(scroll) {
    const tops = [...box.querySelectorAll('.dpk-col')].map((c) => c.scrollTop);
    render(); place();
    box.querySelectorAll('.dpk-col').forEach((c, i) => { if (scroll) { const s = c.querySelector('.sel'); if (s) c.scrollTop = s.offsetTop - c.clientHeight / 2 + s.offsetHeight / 2; } else c.scrollTop = tops[i] || 0; });
  }
  // 기본 선택 창이 뜨지 않게 누르기를 가로챔
  // 마우스는 누르는 순간, 손가락은 떼는 순간(화면을 밀면 열지 않음)
  let tStart = null;
  document.addEventListener('pointerdown', (e) => { const inp = target(e.target); if (!inp || e.pointerType === 'touch') return; e.preventDefault(); if (!cur || cur.inp !== inp) open(inp); }, true);
  document.addEventListener('touchstart', (e) => { const p = e.touches[0]; tStart = target(e.target) ? { x: p.clientX, y: p.clientY } : null; }, { capture: true, passive: true });
  document.addEventListener('touchend', (e) => {
    const inp = target(e.target); if (!inp || !tStart) return;
    const p = e.changedTouches[0]; if (Math.abs(p.clientX - tStart.x) > 10 || Math.abs(p.clientY - tStart.y) > 10) return;
    e.preventDefault(); if (!cur || cur.inp !== inp) open(inp);
  }, { capture: true, passive: false });
  document.addEventListener('click', (e) => { if (target(e.target)) e.preventDefault(); }, true);
  document.addEventListener('keydown', (e) => {
    if (cur && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
    const inp = target(e.target); if (inp && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); open(inp); }
  }, true);
  window.addEventListener('resize', () => { if (cur) { render(); place(); } });
  document.addEventListener('scroll', (e) => { if (cur && !box.contains(e.target)) place(); }, true);
  document.addEventListener('close', (e) => { if (box && e.target.contains?.(box)) close(); }, true); // 팝업 창이 닫히면 같이 닫음
})();

// ---- 드롭다운(select) 목록 창 (2026-12-04 사용자: 기본 목록 대신 테마에 맞춘 창) ----
// select를 누르면 기본 목록 대신 이 창을 띄우고, 고르면 select 값을 바꾼 뒤 input·change 이벤트를 보냄 (app.js 그대로)
(() => {
  let box; let back; let cur = null;
  const isSheet = () => window.innerWidth <= 600;
  const target = (el) => { const s = el && el.closest ? el.closest('select') : null; return s && !s.disabled && !s.multiple && !(s.size > 1) ? s : null; };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const labelOf = (sel) => { const l = sel.closest('label'); if (!l) return sel.getAttribute('aria-label') || ''; const c = l.cloneNode(true); c.querySelectorAll('select, input, button, span, div').forEach((x) => x.remove()); return c.textContent.trim(); };
  function build() {
    box = document.createElement('div'); box.className = 'dsel'; box.hidden = true;
    back = document.createElement('div'); back.className = 'dpk-back'; back.hidden = true;
    back.addEventListener('pointerdown', (e) => { e.preventDefault(); close(); });
    box.addEventListener('pointerdown', (e) => { if (!e.target.closest('.dsel-list')) e.preventDefault(); });
    box.addEventListener('click', (e) => {
      const b = e.target.closest('[data-i]'); if (!b || b.disabled || !cur) return;
      const sel = cur.sel; const i = Number(b.dataset.i); close();
      if (sel.selectedIndex === i) return;
      sel.selectedIndex = i;
      sel.dispatchEvent(new Event('input', { bubbles: true }));
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }
  function open(sel) {
    if (!box) build();
    cur = { sel, act: sel.selectedIndex };
    (sel.closest('dialog[open]') || document.body).append(back, box);
    render(); box.hidden = false; back.hidden = false; place();
    const s = box.querySelector('.sel'); const list = box.querySelector('.dsel-list');
    if (s) list.scrollTop = s.offsetTop - list.clientHeight / 2 + s.offsetHeight / 2;
  }
  function close() { if (!box) return; box.hidden = true; back.hidden = true; cur = null; }
  function render() {
    const { sel } = cur; const sheet = isSheet(); const title = labelOf(sel);
    box.className = `dsel${sheet ? ' sheet' : ''}`; back.className = `dpk-back${sheet ? ' sheet' : ''}`;
    const items = [...sel.options].map((o, i) => (o.hidden ? '' : `<button type="button" data-i="${i}" class="${i === sel.selectedIndex ? 'sel' : ''}${i === cur.act ? ' act' : ''}" ${o.disabled ? 'disabled' : ''}><span>${esc(o.textContent)}</span><i>✓</i></button>`)).join('');
    box.innerHTML = `${sheet ? `<i class="dpk-grip"></i>${title ? `<b class="dsel-title">${esc(title)}</b>` : ''}` : ''}<div class="dsel-list">${items || '<p class="dsel-empty">고를 항목이 없습니다.</p>'}</div>`;
  }
  function place() {
    if (!cur || isSheet()) { if (box) box.style.left = box.style.top = box.style.minWidth = ''; return; }
    const r = cur.sel.getBoundingClientRect();
    box.style.minWidth = `${Math.max(r.width, 140)}px`;
    const w = box.offsetWidth; const h = box.offsetHeight;
    const left = Math.min(Math.max(8, r.left), window.innerWidth - w - 8);
    let top = r.bottom + 6; if (top + h > window.innerHeight - 8 && r.top - h - 6 > 8) top = r.top - h - 6;
    box.style.left = `${left}px`; box.style.top = `${Math.max(8, top)}px`;
  }
  // 마우스는 누르는 순간, 손가락은 떼는 순간(화면을 밀면 열지 않음)
  let tStart = null;
  document.addEventListener('pointerdown', (e) => { const s = target(e.target); if (!s || e.pointerType === 'touch') return; e.preventDefault(); if (cur && cur.sel === s) close(); else open(s); }, true);
  document.addEventListener('touchstart', (e) => { const p = e.touches[0]; tStart = target(e.target) ? { x: p.clientX, y: p.clientY } : null; }, { capture: true, passive: true });
  document.addEventListener('touchend', (e) => {
    const s = target(e.target); if (!s || !tStart) return;
    const p = e.changedTouches[0]; if (Math.abs(p.clientX - tStart.x) > 10 || Math.abs(p.clientY - tStart.y) > 10) return;
    e.preventDefault(); if (!cur || cur.sel !== s) open(s);
  }, { capture: true, passive: false });
  document.addEventListener('mousedown', (e) => { if (target(e.target)) e.preventDefault(); }, true);
  document.addEventListener('click', (e) => { if (target(e.target)) e.preventDefault(); }, true);
  document.addEventListener('keydown', (e) => {
    if (cur) {
      const btns = [...box.querySelectorAll('[data-i]:not(:disabled)')];
      const k = btns.findIndex((b) => Number(b.dataset.i) === cur.act);
      if (e.key === 'Escape' || e.key === 'Tab') { if (e.key === 'Escape') e.preventDefault(); close(); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault(); const n = btns[Math.max(0, Math.min(btns.length - 1, k + (e.key === 'ArrowDown' ? 1 : -1)))]; if (!n) return;
        cur.act = Number(n.dataset.i); btns.forEach((b) => b.classList.toggle('act', b === n)); n.scrollIntoView({ block: 'nearest' }); return;
      }
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); box.querySelector(`[data-i="${cur.act}"]`)?.click(); }
      return;
    }
    const s = target(e.target); if (s && (e.key === 'Enter' || e.key === ' ' || (e.altKey && e.key === 'ArrowDown'))) { e.preventDefault(); open(s); }
  }, true);
  window.addEventListener('resize', () => { if (cur) { render(); place(); } });
  document.addEventListener('scroll', (e) => { if (cur && !box.contains(e.target)) place(); }, true);
  document.addEventListener('close', (e) => { if (box && e.target.contains?.(box)) close(); }, true);
})();