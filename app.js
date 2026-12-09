/* =====================================================================
 *  근태 시스템 프론트엔드 (Supabase + 정적 호스팅)
 * ===================================================================== */
(() => {
  'use strict';

  const CFG = window.CONFIG || {};
  const TZ = 'Asia/Seoul';
  const $ = (id) => document.getElementById(id);

  // ⚠ 직원 분류(근무조/직무) 기능 스위치 — 아직 적용 보류 중 (DB에 job_groups 표·칸이 없음)
  //   적용할 때: schema.sql 16절 마이그레이션 + manage-staff 배포 후 true 로 바꿈
  // 매니저 직접 관리 직원 (2026-12-04): 'position' = 권한을 환급요원·점포관리요원으로 나눔 (**사이트 적용 방식**, DB 32절)
  //   점포관리요원은 슈퍼바이저에게 아예 안 보이고 그 점포 담당 권역 매니저·총괄 매니저만 관리 (DB 규칙 sv_sees)
  //   'staff'(직원마다 관리 담당)·'group'(직원 분류마다)은 시연용 다른 안 — 미리보기(?direct=staff|group)에서만, DB 칸 없음
  const MGR_DIRECT_MODE = window.__PREVIEW_MGR_DIRECT || 'position';
  const FEATURE_JOB_GROUPS = false || MGR_DIRECT_MODE === 'group';
  if (!FEATURE_JOB_GROUPS) document.querySelectorAll('.feat-job').forEach((el) => { el.hidden = true; });
  if (!MGR_DIRECT_MODE || MGR_DIRECT_MODE === 'position') document.querySelectorAll('.feat-direct').forEach((el) => { el.hidden = true; });
  if (MGR_DIRECT_MODE !== 'staff') document.querySelectorAll('.feat-direct-staff').forEach((el) => { el.hidden = true; });

  if (!CFG.SUPABASE_URL || CFG.SUPABASE_URL.includes('YOUR-PROJECT')) {
    $('config-warning').hidden = false;
  }

  const sb = window.supabase.createClient(CFG.SUPABASE_URL || 'https://invalid.supabase.co', CFG.SUPABASE_ANON_KEY || 'invalid');

  let me = null;          // 로그인한 사용자 profile
  let staff = [];         // (관리자) 직원 목록
  const KO = new Intl.Collator('ko'); // 이름 정렬용 (localeCompare(…, 'ko')와 같은 순서, 수천 명 정렬 때 훨씬 빠름)
  let branches = [];      // 점포 목록
  let editingId = null;   // 수정 중인 기록 id (null 이면 신규)

  // ---------------------------------------------------------------
  //  유틸
  // ---------------------------------------------------------------
  const partsFmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const weekdayFmt = new Intl.DateTimeFormat('ko-KR', { timeZone: TZ, weekday: 'short' });

  function kst(d) {
    const o = {};
    partsFmt.formatToParts(new Date(d)).forEach((p) => { o[p.type] = p.value; });
    return o;
  }
  const ymd = (d) => { const o = kst(d); return `${o.year}-${o.month}-${o.day}`; };
  const hm = (d) => { if (!d) return '-'; const o = kst(d); return `${o.hour}:${o.minute}`; };
  const toInput = (d) => { if (!d) return ''; const o = kst(d); return `${o.year}-${o.month}-${o.day}T${o.hour}:${o.minute}`; };
  const fromInput = (v) => (v ? new Date(`${v}:00+09:00`).toISOString() : null);
  const dateLabel = (dateStr) => {
    const [, m, d] = dateStr.split('-');
    const wd = weekdayFmt.format(new Date(`${dateStr}T12:00:00+09:00`));
    return `${m}/${d} (${wd})`;
  };

  function durMs(row) {
    if (!row.clock_in) return 0;
    const end = row.clock_out ? new Date(row.clock_out) : null;
    return end ? end - new Date(row.clock_in) : 0;
  }

  // ---- 근무시간 집계: 정규(점포 근무시간 안) + 승인된 초과근무(실제 근무와 겹치는 부분) ----
  const kstAt = (dateStr, time) => new Date(`${dateStr}T${String(time).slice(0, 5)}:00+09:00`).getTime();
  const overlapMs = (s1, e1, s2, e2) => Math.max(0, Math.min(e1, e2) - Math.max(s1, s2));
  const tmLabel = (t) => (t ? String(t).slice(0, 5) : '');

  // 지원 근무 (support_assignments): 직원이 기간 동안 다른 점포에서 근무. 직원은 본인 것만 받아 옴
  let supports = [];
  async function loadSupports() {
    if (!me) return;
    const since = shiftDate(ymd(new Date()), -60);
    const { data, error } = await fetchAll(() => sb.from('support_assignments')
      .select('*, to_branch:branches!support_assignments_to_branch_id_fkey(id, name, lat, lng, radius_m), from_branch:branches!support_assignments_from_branch_id_fkey(name), person:profiles!support_assignments_user_id_fkey(name)')
      .gte('end_date', since).order('start_date').order('id'));
    if (error) return;
    supports = data;
  }
  const supportOn = (uid, date) => supports.find((s) => s.user_id === uid && s.start_date <= date && date <= s.end_date) || null;
  // 그날 내가 근무하는 점포 (지원 근무면 지원 점포). { id, name, lat, lng, radius_m, support }
  function myBranchOn(date) {
    const s = me ? supportOn(me.id, date) : null;
    if (s?.to_branch) return { ...s.to_branch, id: s.to_branch_id, support: s };
    return me?.branch ? { ...me.branch, id: me.branch_id, support: null } : null;
  }
  const supportLabel = (s) => `${s.start_date === s.end_date ? dateLabel(s.start_date) : `${dateLabel(s.start_date)}~${dateLabel(s.end_date)}`}`;

  // ---- 근무 일정 기준 정규 근무 (2026-12-04: 점포 정규시간·단축근무일 대신 직원별 근무 일정) ----
  // `${user_id}|${날짜}` → 일정 행 또는 null(일정 없음 = 휴무)
  const schedCache = new Map();
  async function ensureSched(rows) {
    const need = rows.filter((r) => r.user_id && r.work_date && !schedCache.has(`${r.user_id}|${r.work_date}`));
    if (!need.length) return;
    const users = [...new Set(need.map((r) => r.user_id))];
    const dates = need.map((r) => r.work_date).sort();
    for (let i = 0; i < users.length; i += 150) {
      const { data, error } = await fetchAll(() => sb.from('work_schedules').select('user_id, work_date, shift_name, start_time, end_time, is_off')
        .in('user_id', users.slice(i, i + 150)).gte('work_date', dates[0]).lte('work_date', dates[dates.length - 1])
        .order('work_date').order('user_id'));
      if (error) return;
      data.forEach((s) => schedCache.set(`${s.user_id}|${s.work_date}`, s));
    }
    need.forEach((r) => { const k = `${r.user_id}|${r.work_date}`; if (!schedCache.has(k)) schedCache.set(k, null); });
  }
  // 그날 그 직원의 근무 시간 { start, end, off, name } (일정 없음·휴무 = off)
  function hoursFor(uid, date) {
    const sc = schedCache.get(`${uid}|${date}`);
    if (!sc || sc.is_off || !sc.start_time || !sc.end_time) return { start: null, end: null, off: true, name: sc?.shift_name || '' };
    return { start: sc.start_time, end: sc.end_time, off: false, name: sc.shift_name || '' };
  }

  // 정규 근무시간: 그날 근무 일정 시간 안에서 실제로 근무한 시간 (일정 없음·휴무 = 0)
  function regularMs(row) {
    if (!row.clock_in || !row.clock_out) return 0;
    const h = hoursFor(row.user_id, row.work_date);
    if (h.off) return 0;
    let ee = kstAt(row.work_date, h.end);
    const ss = kstAt(row.work_date, h.start);
    if (ee <= ss) ee += 86400000; // 자정 넘는 일정
    return overlapMs(+new Date(row.clock_in), +new Date(row.clock_out), ss, ee);
  }
  // 이 출근 기록과 겹치는 승인 초과근무 시간
  function approvedOtMsForRow(row, reqs) {
    if (!row.clock_out) return 0;
    const s = +new Date(row.clock_in);
    const e = +new Date(row.clock_out);
    return reqs.filter((q) => q.status === 'approved' && q.user_id === row.user_id)
      .reduce((t, q) => t + overlapMs(s, e, +new Date(q.start_at), +new Date(q.end_at)), 0);
  }
  // 정규시간 밖 미승인 근무는 10분 이상일 때만 화면에 표시 (조금 일찍 출근한 경우 등은 생략)
  const UNAPPROVED_SHOW_MS = 10 * 60 * 1000;
  // 정규시간 밖에서 근무했지만 승인되지 않은 시간 (관리자 확인용)
  const unapprovedMsForRow = (row, reqs) =>
    Math.max(0, durMs(row) - regularMs(row) - approvedOtMsForRow(row, reqs));
  // 초과근무 신청 1건의 인정 시간 (실제 근무와 겹치는 부분)
  function recognizedOtMs(req, attRows) {
    if (req.status !== 'approved') return 0;
    const rs = +new Date(req.start_at);
    const re = +new Date(req.end_at);
    return attRows.filter((a) => a.user_id === req.user_id && a.clock_out)
      .reduce((t, a) => t + overlapMs(rs, re, +new Date(a.clock_in), +new Date(a.clock_out)), 0);
  }
  const OT_STATUS = {
    pending: ['대기', 'st-pending'], approved: ['승인', 'st-approved'],
    rejected: ['반려', 'st-rejected'], cancelled: ['취소', 'st-cancelled'],
  };
  const otStatusTag = (s) => `<span class="st ${OT_STATUS[s]?.[1] || ''}">${OT_STATUS[s]?.[0] || s}</span>`;
  // 샤플형 화면: 표 위 숫자 카드 + 이름 앞 동그라미 (2026-11-25 샤플형 디자인)
  const SHOPL = true;
  const QR_ICON = '<svg class="qi" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M3 3h7v7H3zM5 5v3h3V5zM14 3h7v7h-7zM16 5v3h3V5zM3 14h7v7H3zM5 16v3h3v-3z"/><rect x="14" y="14" width="3" height="3"/><rect x="18" y="14" width="3" height="3"/><rect x="14" y="18" width="3" height="3"/><rect x="18" y="18" width="3" height="3"/><rect x="16" y="16" width="3" height="3"/></svg>';
  const AVC = ['#3182f6', '#f04452', '#00b386', '#ff9f1a', '#8b5cf6', '#14b8c4'];
  const avName = (n) => {
    n = n || '';
    if (!SHOPL) return esc(n);
    const c = AVC[[...(n || '?')].reduce((a, ch) => a + ch.charCodeAt(0), 0) % AVC.length];
    return `<span class="nm"><span class="av" style="background:${c}">${esc(n.slice(0, 1))}</span>${esc(n)}</span>`;
  };
  function kpiFill(tbodyId, items) {
    if (!SHOPL) return;
    const wrap = document.getElementById(tbodyId)?.closest('.table-wrap');
    if (!wrap) return;
    let box = document.getElementById(`kpi-${tbodyId}`);
    if (!box) {
      box = document.createElement('div'); box.id = `kpi-${tbodyId}`; box.className = 'kpi-row auto';
      const pv = wrap.closest('.pview'); // 근무현황: 보기(직원별·날짜별)마다 자기 숫자 카드
      const f = wrap.closest('.card')?.querySelector(':scope > form.filters, :scope > div.filters');
      if (pv) pv.prepend(box); else if (f) f.after(box); else wrap.before(box);
    }
    box.hidden = !items;
    if (items) box.innerHTML = items.map(([l, v, c]) => `<div class="kpi ${c || ''}"><span>${l}</span><b>${v}</b></div>`).join('');
  }
  const otTimeLabel = (q) => {
    const nextDay = ymd(q.end_at) !== ymd(q.start_at) ? '(익일)' : '';
    return `${hm(q.start_at)}~${nextDay}${hm(q.end_at)}`;
  };
  const shiftDate = (dateStr, days) => {
    const d = new Date(`${dateStr}T12:00:00+09:00`);
    d.setUTCDate(d.getUTCDate() + days);
    return ymd(d);
  };
  function fmtDur(ms) {
    if (!ms || ms < 0) return '-';
    const min = Math.floor(ms / 60000);
    return `${Math.floor(min / 60)}시간 ${String(min % 60).padStart(2, '0')}분`;
  }
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function errMsg(error) {
    const m = error?.message || String(error);
    if (/Invalid login credentials/i.test(m)) return '아이디 또는 비밀번호가 올바르지 않습니다.';
    if (/attendance_user_day_unique/.test(m)) return '해당 직원은 그 날짜에 이미 기록이 있습니다.';
    if (/attendance_time_order/.test(m)) return '퇴근 시간이 출근 시간보다 빠릅니다.';
    if (/branches_name_key/.test(m)) return '같은 이름의 점포가 이미 있습니다.';
    if (/foreign key/i.test(m) && /branch/i.test(m)) return '소속 직원이나 출퇴근 기록이 있는 점포는 삭제할 수 없습니다. 대신 "사용"을 해제하세요.';
    if (/Failed to fetch|NetworkError/i.test(m)) return '서버에 연결할 수 없습니다. 네트워크 상태를 확인하세요.';
    if (error?.status === 429 || /rate limit/i.test(m)) return '접속이 원활하지 않습니다.\n1~2분 뒤 다시 시도해 주세요.';
    if (/should be different/i.test(m)) return '기존 비밀번호와 다른 비밀번호를 입력하세요.';
    return m;
  }
  // Supabase는 한 번에 최대 1,000건만 돌려주므로, 1,000건씩 나눠서 전부 가져옴
  // build: 매번 새 쿼리를 만들어 반환하는 함수 (정렬 기준에 고유 컬럼 포함 필요)
  const PAGE_SIZE = 1000;
  async function fetchAll(build) {
    let all = [];
    for (let from = 0; ; from += PAGE_SIZE) {
      const { data, error } = await build().range(from, from + PAGE_SIZE - 1);
      if (error) return { data: null, error };
      all = all.concat(data);
      if (data.length < PAGE_SIZE) return { data: all, error: null };
    }
  }

  // 엑셀(.xlsx) 파일 만들기 (SheetJS는 처음 다운로드할 때만 불러옴)
  //  lines: 첫 줄은 제목, 숫자는 숫자 칸·글자는 텍스트 칸으로 저장
  //  textCols: 항상 텍스트로 둘 칸 번호 (0으로 시작하는 사번·비밀번호가 숫자로 바뀌지 않게)
  //  blankRows: 빈 입력 줄 수 (양식용, textCols 칸을 미리 텍스트 서식으로)
  //  sheets: 추가 시트 [{ name, lines }]
  // 엑셀 칸 서식
  const XB = { style: 'thin', color: { rgb: 'A6A6A6' } };
  const XS = {
    border: { top: XB, bottom: XB, left: XB, right: XB },
    get head() { return { font: { bold: true, sz: 10 }, fill: { fgColor: { rgb: 'DDE6F4' } }, alignment: { horizontal: 'center', vertical: 'center', wrapText: true }, border: this.border }; },
  };
  function makeSheet(X, lines, { textCols = [], blankRows = 0, filter = true } = {}) {
    const ws = X.utils.aoa_to_sheet(lines.map((l) => l.map((v) => (v == null ? '' : v))));
    const strW = (v) => [...String(v ?? '')].reduce((w, ch) => w + (ch.charCodeAt(0) > 255 ? 2 : 1), 0);
    const nCols = Math.max(...lines.map((l) => l.length));
    ws['!cols'] = Array.from({ length: nCols }, (_, c) => ({ wch: Math.min(50, Math.max(8, ...lines.map((l) => strW(l[c]) + 2))) }));
    const lastRow = lines.length - 1 + blankRows;
    textCols.forEach((c) => {
      for (let r = 1; r <= lastRow; r++) {
        const ref = X.utils.encode_cell({ r, c });
        const cell = ws[ref] || (ws[ref] = { t: 's', v: '' });
        if (cell.t === 'n') { cell.t = 's'; cell.v = String(cell.v); }
        cell.z = '@';
      }
    });
    if (blankRows) ws['!ref'] = X.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: lastRow, c: nCols - 1 } });
    // 제목 줄: 굵게 + 배경색 + 테두리
    for (let c = 0; c < nCols; c++) {
      const cell = ws[X.utils.encode_cell({ r: 0, c })];
      if (cell) cell.s = XS.head;
    }
    if (filter && lines.length > 1) ws['!autofilter'] = { ref: X.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: lines.length - 1, c: nCols - 1 } }) };
    return ws;
  }
  //  lists: 첫 시트의 칸 선택 목록(엑셀 '데이터 유효성 검사' 드롭다운) [{ sqref: 'A2:A500', src: "'점포 목록'!$A$2:$A$9", strict }]
  //         strict=false면 목록에 없는 값도 적을 수 있음 (예: '오픈 08:30-15:00')
  async function downloadXlsx(filename, lines, { sheetName = '목록', sheets = [], lists = [], ...opts } = {}) {
    try { await loadXlsx(); } catch (e) { uiAlert(e.message); return; }
    const X = window.XLSX;
    const wb = X.utils.book_new();
    X.utils.book_append_sheet(wb, makeSheet(X, lines, opts), sheetName);
    sheets.forEach((s) => X.utils.book_append_sheet(wb, makeSheet(X, s.lines, { filter: false }), s.name));
    if (!lists.length) { X.writeFile(wb, filename, { compression: true }); return; }
    // SheetJS(무료판)는 드롭다운을 못 써서, 만든 파일의 첫 시트 XML에 직접 넣음
    const cfb = X.CFB.read(new Uint8Array(X.write(wb, { type: 'array', bookType: 'xlsx', compression: true })), { type: 'array' });
    const f = X.CFB.find(cfb, '/xl/worksheets/sheet1.xml');
    const xe = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const dv = `<dataValidations count="${lists.length}">${lists.map((l) => `<dataValidation type="list" allowBlank="1" showInputMessage="1" showErrorMessage="${l.strict ? 1 : 0}" sqref="${l.sqref}"><formula1>${xe(l.src)}</formula1></dataValidation>`).join('')}</dataValidations>`;
    let xml = new TextDecoder().decode(f.content);
    // 엑셀은 칸 순서를 엄격히 따짐: dataValidations는 아래 항목들보다 앞에 와야 함 (ignoredErrors 뒤에 두면 파일이 안 열림)
    const at = xml.search(/<(hyperlinks|printOptions|pageMargins|pageSetup|headerFooter|rowBreaks|colBreaks|customProperties|cellWatches|ignoredErrors|smartTags|drawing|legacyDrawing|legacyDrawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)\b/);
    xml = at >= 0 ? xml.slice(0, at) + dv + xml.slice(at) : xml.replace('</worksheet>', `${dv}</worksheet>`);
    f.content = new TextEncoder().encode(xml); f.size = f.content.length;
    const out = X.CFB.write(cfb, { fileType: 'zip', type: 'array', compression: true });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([out], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    a.download = filename; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  function showError(el, msg) { el.textContent = msg; el.hidden = !msg; }
  // 브라우저 기본 알림창(alert·confirm·prompt) 대신 화면 디자인에 맞춘 창 (2026-12-01)
  //  uiAlert(메시지) / await uiConfirm(메시지) → true·false / await uiPrompt(메시지, 기본값) → 글자 또는 null(취소)
  function uiModal(msg, input = null, cancel = true, label = '') {
    return new Promise((resolve) => {
      const d = $('ui-dialog');
      if (d.open) d.close(); // 이미 떠 있는 알림이 있으면 새 것으로 바꿈
      const inp = $('ui-input');
      $('ui-msg').textContent = String(msg ?? '');
      inp.hidden = input === null; inp.value = input ?? '';
      $('ui-label').textContent = label; $('ui-label').hidden = input === null || !label;
      $('ui-cancel').hidden = !cancel;
      let settled = false;
      const done = (v) => { if (settled) return; settled = true; d.close(); resolve(v); };
      $('ui-form').onsubmit = (e) => { e.preventDefault(); done(input === null ? true : inp.value); };
      $('ui-cancel').onclick = () => done(input === null ? false : null);
      d.oncancel = (e) => { e.preventDefault(); done(input === null ? !cancel : null); };
      d.showModal();
      (input === null ? $('ui-ok') : inp).focus();
    });
  }
  const uiAlert = (msg) => uiModal(msg, null, false);
  const uiConfirm = (msg) => uiModal(msg);
  const uiPrompt = (msg, def = '', label = '') => uiModal(msg, def ?? '', true, label);
  function monthRange(ym) {
    const [y, m] = ym.split('-').map(Number);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return [`${ym}-01`, `${ym}-${String(last).padStart(2, '0')}`];
  }

  // 휴대폰에서 넓은 표를 카드 모양으로 보여 주기 위해, 각 칸에 제목(data-label)을 붙임 (표 내용이 바뀔 때마다 자동)
  function labelTable(table) {
    const heads = [...(table.tHead?.rows[0]?.cells || [])].filter((c) => !c.hidden).map((c) => c.textContent.trim());
    [...table.tBodies[0].rows].forEach((tr) => {
      let i = 0;
      [...tr.cells].forEach((td) => {
        const label = td.colSpan > 1 ? '' : (heads[i] || '');
        if (td.dataset.label !== label) td.dataset.label = label;
        i += td.colSpan;
      });
    });
  }
  document.querySelectorAll('table.stack').forEach((t) => {
    new MutationObserver(() => labelTable(t)).observe(t.tBodies[0], { childList: true });
  });

  document.querySelectorAll('.company-name, #company-name').forEach((el) => { el.textContent = CFG.COMPANY_NAME || ''; });
  document.querySelectorAll('.email-domain').forEach((el) => { el.textContent = CFG.EMAIL_DOMAIN || 'mycompany.com'; });

  // 앱 설치 조건(안드로이드 '설치')용 서비스 워커 — sw.js는 파일을 저장하지 않음
  try { if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {}); } catch (_) {}

  // ---------------------------------------------------------------
  //  화면 전환 / 인증
  // ---------------------------------------------------------------
  // 첫 접속 화면(Your Business / Your Career / Your Life · Adecco Korea)은 앱을 열 때 최소 2.3초 보여 줌(문구가 다 나타날 시간)
  //  (같은 창에서 새로고침할 때는 다시 기다리지 않음)
  let splashUntil = 0;
  try { if (!sessionStorage.getItem('splashSeen')) { splashUntil = performance.now() + 2300; sessionStorage.setItem('splashSeen', '1'); } } catch (_) { splashUntil = performance.now() + 2300; }
  let splashView = null;
  let splashTimer = 0;
  function showView(name) {
    const wait = splashUntil - performance.now();
    if (name !== 'loading' && wait > 0) {
      splashView = name; // 기다리는 동안 마지막으로 요청된 화면으로 넘어감
      if (!splashTimer) splashTimer = setTimeout(() => { splashTimer = 0; splashUntil = 0; showView(splashView); }, wait);
      return;
    }
    $('loading-view').hidden = name !== 'loading';
    $('login-view').hidden = name !== 'login';
    $('app-view').hidden = name !== 'app';
  }

  async function enterApp(user) {
    const { data, error } = await sb.from('profiles').select('*, branch:branches!profiles_branch_id_fkey(name, lat, lng, radius_m)') /* 소속 점포 연결을 명시 (담당 점포 표 manager_branches와 구분) */.eq('id', user.id).single();
    if (error || !data) {
      await sb.auth.signOut({ scope: 'local' });
      showView('login');
      showError($('login-error'), '사용자 정보를 불러오지 못했습니다. 매니저에게 문의하세요.');
      return;
    }
    me = data;
    adminLoaded = false; otLoaded = false; authStatus = new Map(); baseP = null; homeOnce = false; workLoaded = false; // 다른 계정으로 다시 로그인한 경우 대비
    setUserLabel();
    // 접속 속도: 서로 기다릴 필요 없는 조회는 한꺼번에 보냄 (서버 왕복 1번 ≈ 0.2초)
    const scopeP = loadMyScope(); // 권역 매니저: 담당 점포
    const extraP = Promise.all([loadSupports(), loadMySchedules(), loadClosed()]); // 지원 근무 (GPS에 필요) · 본인 근무 일정 (정규 근무 계산·출근 버튼) · 근태 마감 날짜
    if (me.is_admin || me.is_region_manager || me.is_branch_manager) scopeP.then(() => loadBase()); // 관리 화면용 점포·직원 목록 (미리 시작)
    noticesP = loadNotices(); // 공지사항 (새 공지 수 표시, 홈에서도 이 결과를 씀)
    await scopeP;
    // 관리 화면: 총괄·권역 매니저 또는 슈퍼바이저(담당 점포만)
    $('admin-tab').hidden = !(isMgr() || isManager());
    $('logout-btn').hidden = !isMgr(); // 로그아웃 버튼: 총괄·권역 매니저만 (일반 사용자·슈퍼바이저는 숨김, 2026-12-01)
    $('home-tab').hidden = false; // 홈: 모두 (매니저류는 관리 홈, 일반 사용자는 내 근무 홈 — 2026-11-30)
    document.querySelectorAll('.hq-only').forEach((el) => { el.hidden = !isMgr(); });     // '관리자 메뉴' 탭: 총괄·권역 매니저
    document.querySelectorAll('.hq-total').forEach((el) => { el.hidden = !isHQ(); });     // 총괄 매니저만 (점포 추가 등)
    $('manager-note').hidden = true; // 슈퍼바이저·권역 매니저 안내 문구는 표시하지 않음 (2026-12-02 사용자 요청)
    // '점포별 출근 현황' 화면 이름 (2026-12-03 사용자): 제목은 총괄=점포 현황 / 권역=나의 권역 현황 / 슈퍼바이저=우리 점포 현황,
    //  작은 탭 이름은 '나의'·'우리'를 뺀 점포 현황 / 권역 현황 / 점포 현황
    const todayTitle = isHQ() ? '점포 현황' : isRegion() ? '나의 권역 현황' : '우리 점포 현황';
    document.querySelector('#admin-view [data-sub="today"]').textContent = isRegion() ? '권역 현황' : '점포 현황';
    document.querySelector('#sub-today h2').textContent = todayTitle;
    await extraP;
    // 총괄·권역 매니저는 출퇴근 등록 대상이 아님 → '나의 근무'(출·퇴근 등록) 탭을 숨기고 근태 관리부터 보여 줌 (위치 확인도 안 함)
    const worker = !isMgr();
    document.querySelector('.tab[data-view="employee"]').hidden = !worker;
    // 일반 사용자: 출퇴근(시계·출근/퇴근 버튼) 카드를 홈 '오늘 출퇴근' 칸으로 옮김 (슈퍼바이저는 나의 근무 화면에 그대로)
    const cc = document.querySelector('.clock-card');
    // 슈퍼바이저: 홈 '내 출퇴근' 칸에 같은 출퇴근 카드 (2026-12-03, 칸을 눌러도 이동하지 않음)
    const meCard = $('h-me-card');
    if (worker && !isManager()) $('s-clock-slot').append(cc);
    else if (isManager()) { $('h-clock-slot').append(cc); meCard.classList.add('has-clock'); meCard.removeAttribute('data-go'); }
    else $('employee-view').prepend(cc);
    // 슈퍼바이저 홈 배너 오른쪽: QR 아이콘 + 점포명 버튼 (2026-12-03, 아이콘형 2026-12-04)
    // 총괄·권역 매니저도 같은 자리 버튼 → 점포 드롭다운에서 고르면 그 점포 QR (2026-12-07, 담당 점포 1곳이면 바로)
    $('h-qr-btn').hidden = !(isManager() || isMgr());
    if (isMgr()) fillQrSel();
    // 총괄 홈 배너: 작은 '근태 마감' 버튼 (가끔 쓰는 기능이라 눈에 덜 띄게, 2026-12-07)
    $('h-close-btn').hidden = !isHQ();
    if (isHQ()) extraP.then(renderCloseBtn);
    if (isManager()) {
      const bn = me.branch?.name || '점포';
      $('h-qr-btn').innerHTML = `${QR_ICON}<span class="qn">${esc(bn)}</span>`;
      $('h-qr-btn').setAttribute('aria-label', `${bn} QR 열기`);
      $('h-qr-btn').title = `${bn} QR`;
    }
    switchTab(!$('home-tab').hidden ? 'home' : worker ? 'employee' : 'admin');
    showView('app');
    checkSession();
    pushSync(false); // 앱 푸시 알림: 허용한 기기는 구독을 서버에 다시 맞춤, 아직이면 홈에 '알림 받기'
    if (!worker) return;
    startGps();
    refreshToday();
    setupOvertimeForm();
    loadMyRecords();
    loadMyOvertime();
    // 알림을 눌러 열었을 때 (?go=ot 초과근무 / ?go=records 내 근무 기록) → 나의 근무의 그 칸으로
    const go = new URLSearchParams(location.search).get('go');
    if (go === 'ot' || go === 'records') {
      history.replaceState(history.state, '', location.pathname);
      document.querySelector('.tab[data-view="employee"]')?.click();
      setTimeout(() => (go === 'ot' ? $('ot-form') : $('my-records')).closest('.card')?.scrollIntoView({ block: 'start' }), 300);
    }
  }

  // ---- 앱 푸시 알림 (2026-12-02, DB 25절 · Edge Function send-push) ----
  //  대상: 일반 사용자·슈퍼바이저 본인 (총괄·권역 매니저는 없음). 알림: 출근 기록 없음 / 초과근무·근태 수정 요청 승인·반려
  const pushOk = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && location.protocol === 'https:';
  const b64u = (s) => { const r = atob((s + '='.repeat((4 - (s.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from([...r].map((c) => c.charCodeAt(0))); };
  async function pushSync(ask) {
    const card = $('push-card');
    if (!me || !isWorker(me) || !pushOk() || Notification.permission === 'denied') { card.hidden = true; return; }
    if (Notification.permission !== 'granted' && !ask) { card.hidden = false; return; }
    try {
      if (Notification.permission !== 'granted') {
        const p = await Notification.requestPermission();
        if (p !== 'granted') { card.hidden = true; return; }
      }
      const reg = await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        const { data: key, error: ke } = await sb.rpc('push_public_key');
        if (ke || !key) throw ke || new Error('알림 준비가 아직 되지 않았습니다.');
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64u(key) });
      }
      const j = sub.toJSON();
      const { error } = await sb.rpc('push_subscribe', { p_endpoint: j.endpoint, p_p256dh: j.keys.p256dh, p_auth: j.keys.auth });
      if (error) throw error;
      card.hidden = true;
    } catch (e) {
      if (ask) uiAlert(`알림을 켜지 못했습니다.\n${errMsg(e)}`);
    }
  }
  $('push-on').addEventListener('click', () => pushSync(true));

  // 권한: 총괄 매니저(is_admin, 전체) / 권역 매니저(is_region_manager, 총괄이 지정한 담당 점포) / 슈퍼바이저(is_branch_manager, 소속 점포 1곳) / 일반
  // 슈퍼바이저(점포 관리자): 총괄·권역 매니저가 아니고 소속 점포가 있는 경우만 유효
  const isManager = () => !!(me && !me.is_admin && !me.is_region_manager && me.is_branch_manager && me.branch_id);
  // 근태 마감 (2026-12-07): 이 날짜까지의 기록은 서버가 수정·요청·승인을 막음 → 화면도 그 버튼을 숨김
  let closedUntil = null;
  async function loadClosed() {
    const { data, error } = await sb.rpc('closed_until');
    closedUntil = error ? null : data || null;
  }
  const isClosed = (d) => !!(closedUntil && d && d <= closedUntil);
  const CLOSED_TAG = '<span class="tag-closed">마감</span>';
  const isHQ = () => !!me?.is_admin;                                  // 총괄 매니저
  const isRegion = () => !!(me && !me.is_admin && me.is_region_manager); // 권역 매니저
  const isMgr = () => isHQ() || isRegion();                           // 관리자 메뉴 사용
  const noSelf = () => isManager() || isRegion();                     // 본인 기록·초과근무는 총괄이 처리
  // 출퇴근 대상 직원인지: 총괄·권역 매니저는 출퇴근을 하지 않음 (근무현황·엑셀·직원 선택 목록에서 제외)
  const isWorker = (s) => !s.is_admin && !s.is_region_manager;
  let myScope = new Set();                                            // 권역 매니저의 담당 점포 id
  const scopeBranches = () => (isRegion() ? branches.filter((b) => myScope.has(b.id)) : branches);
  async function loadMyScope() {
    myScope = new Set();
    if (!isRegion()) return;
    const { data } = await sb.from('manager_branches').select('branch_id').eq('user_id', me.id);
    myScope = new Set((data || []).map((r) => Number(r.branch_id)));
  }

  function setUserLabel() {
    $('user-name').textContent = me.branch?.name ? `${me.branch.name} · ${me.name}님` : `${me.name}님`;
  }

  $('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    showError($('login-error'), '');
    let id = $('login-id').value.trim().toLowerCase();
    if (!id.includes('@') && CFG.EMAIL_DOMAIN) id = `${id}@${CFG.EMAIL_DOMAIN}`;
    const btn = e.submitter; btn.disabled = true;
    const pw = $('login-pw').value;
    const MAX = 6;
    let data = null;
    let error = null;
    showBusy('로그인 중', '접속이 지연되고 있습니다.\n화면을 닫거나 다시 누르지 말고\n기다려 주세요.');
    try {
      for (let attempt = 1; attempt <= MAX; attempt++) {
        let res;
        try { res = await sb.auth.signInWithPassword({ email: id, password: pw }); }
        catch (err) { res = { data: null, error: err }; }
        if (!res.error) { data = res.data; error = null; break; }
        error = res.error;
        const st = error.status || 0;
        const busy = st === 429 || /rate limit/i.test(error.message || '');
        if (attempt === MAX || !(busy || retryable({ error, status: st }))) break;
        $('busy-text').dataset.retry = '1';
        $('busy-text').textContent = busy
          ? `접속자가 많아 순서를 기다리고 있습니다.\n자동으로 다시 시도합니다. (${attempt}/${MAX - 1})`
          : `접속이 원활하지 않아\n자동으로 다시 시도합니다. (${attempt}/${MAX - 1})`;
        // 접속 제한(429)은 조금 길게, 사람마다 다르게 기다렸다가 재시도
        await sleep(busy ? 5000 + Math.random() * 10000 : 1000 * attempt + Math.random() * 2000);
      }
      if (!error) {
        $('busy-text').dataset.retry = '1';
        $('busy-text').textContent = '내 정보를 불러오는 중입니다...';
        $('login-pw').value = '';
        // 이중 로그인 방지: 같은 아이디로 로그인되어 있던 다른 기기를 끊음 (매니저는 서버에서 예외 처리)
        try { await sb.rpc('claim_single_session'); } catch (_) { /* 실패해도 로그인은 계속 */ }
        await enterApp(data.user);
      }
    } finally {
      hideBusy();
      btn.disabled = false;
    }
    if (error) showError($('login-error'), errMsg(error));
    // 아이디·비밀번호가 3번 이상 틀리면 담당 매니저 문의 안내 팝업 (2026-12-01)
    if (!error) loginFails = 0;
    else if (/Invalid login credentials/i.test(error.message || '') && ++loginFails >= 3) {
      uiAlert('로그인에 실패했습니다.\n담당 매니저에게 문의해 주세요.');
    }
  });
  let loginFails = 0;

  $('logout-btn').addEventListener('click', async () => {
    // 'local': 이 기기에서만 로그아웃 (다른 기기의 로그인은 유지)
    await sb.auth.signOut({ scope: 'local' });
    me = null;
    stopGps();
    showView('login');
  });

  // ---- 강제 로그아웃 확인: 매니저가 이 기기의 로그인을 끊었으면 로그인 화면으로 ----
  //  1분마다(화면이 보일 때만) + 앱을 다시 열 때 확인. 통신 오류일 때는 그냥 넘어감
  const SESSION_CHECK_MS = 60 * 1000;
  let sessionChecking = false;
  async function kickedOut(msg) {
    await sb.auth.signOut({ scope: 'local' });
    me = null;
    stopGps();
    hideBusy();
    showView('login');
    showError($('login-error'), msg || '다른 기기에서 로그인이 확인되어 로그아웃되었습니다.\n다시 로그인해 주세요.');
  }
  async function checkSession() {
    if (!me || sessionChecking || document.hidden) return;
    sessionChecking = true;
    try {
      const { data, error } = await sb.rpc('session_valid');
      if (!error && data === false && me) await kickedOut();
    } catch (_) { /* 통신 오류는 다음 확인 때 다시 */ }
    finally { sessionChecking = false; }
  }
  setInterval(checkSession, SESSION_CHECK_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkSession(); });

  sb.auth.onAuthStateChange((event) => {
    if (event === 'SIGNED_OUT') { me = null; showView('login'); }
  });

  // ---------------------------------------------------------------
  //  탭
  // ---------------------------------------------------------------
  function switchTab(view) {
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
    $('employee-view').hidden = view !== 'employee';
    $('notice-view').hidden = view !== 'notice';
    $('home-view').hidden = view !== 'home';
    if (view === 'home') loadHome();
    // 근태 관리 / 관리자 메뉴: 같은 화면, 위 탭에 맞는 작은 탭 줄만 보이고 마지막으로 보던 작은 탭을 다시 엶
    const adm = view === 'admin' || view === 'hq';
    $('admin-view').hidden = !adm;
    if (adm) {
      document.querySelectorAll('#admin-view .subtabs[data-for]').forEach((r) => { r.hidden = r.dataset.for !== view; });
      const row = document.querySelector(`#admin-view .subtabs[data-for="${view}"]`);
      (row.querySelector('[data-sub].active') || row.querySelector('[data-sub]')).click();
    }
    if (view === 'notice') {
      renderNotices();
      // 매니저는 '읽음 N / 전체 M명'을 보려고 직원 수가 필요
      Promise.all([loadNotices(), me?.is_admin && !staff.length ? loadStaff() : null]).then(renderNotices);
    }
    navRecord();
  }

  // ---- 뒤로 가기: 화면(위 탭·작은 탭)을 옮길 때마다 브라우저 기록에 남겨, 뒤로 가기(휴대폰 뒤로 버튼)로 이전 화면(예: 홈)으로 돌아감 ----
  //  주소는 바꾸지 않고 기록만 남김. 첫 화면에서 더 뒤로 가면 원래처럼 사이트를 나감
  let navRestoring = false;
  let navTimer = 0;
  function navState() {
    const v = document.querySelector('.topbar .tab.active')?.dataset.view || null;
    const row = v ? document.querySelector(`#admin-view .subtabs[data-for="${v}"]`) : null;
    return { v, s: row?.querySelector('[data-sub].active')?.dataset.sub || null };
  }
  function navRecord() {
    clearTimeout(navTimer);
    navTimer = setTimeout(() => { // 위 탭 + 작은 탭이 같이 바뀌는 경우 한 번만 기록
      const restoring = navRestoring;
      navRestoring = false;
      if (!me) return;
      const st = navState();
      const cur = history.state;
      if (cur?.app && cur.v === st.v && cur.s === st.s) return;
      if (restoring || !cur?.app) history.replaceState({ app: 1, ...st }, '');
      else history.pushState({ app: 1, ...st }, '');
    }, 0);
  }
  window.addEventListener('popstate', (e) => {
    const st = e.state;
    if (!me || !st?.app) return;
    const t = document.querySelector(`.topbar .tab[data-view="${st.v}"]`);
    if (!t || t.hidden) return;
    navRestoring = true;
    document.body.classList.remove('dnav-open'); // 휴대폰 메뉴 서랍이 열려 있으면 닫음
    if (!t.classList.contains('active')) switchTab(st.v);
    if (st.s) document.querySelector(`#admin-view .subtabs[data-for="${st.v}"] [data-sub="${st.s}"]`)?.click();
    navRecord();
    window.scrollTo(0, 0);
  });

  // ---------------------------------------------------------------
  //  공지사항: 매니저만 작성·수정·삭제, 모두 읽기. 펼쳐 보면 '읽음'으로 기록
  // ---------------------------------------------------------------
  let notices = [];
  let noticeRead = new Set();   // 내가 읽은 공지 id
  let noticeReaders = new Map(); // (매니저) 공지 id → 읽은 사람 수
  const noticeOpen = new Set();  // 화면에서 펼친 공지
  async function loadNotices() {
    if (!me) return;
    const [n, r, c] = await Promise.all([
      sb.from('notices').select('*, author:profiles!notices_created_by_fkey(name)').order('pinned', { ascending: false }).order('created_at', { ascending: false }).limit(200),
      sb.from('notice_reads').select('notice_id').eq('user_id', me.id),
      me.is_admin ? sb.rpc('notice_read_counts') : Promise.resolve({ data: [] }),
    ]);
    if (n.error) return;
    notices = n.data;
    noticeRead = new Set((r.data || []).map((x) => x.notice_id));
    notices.forEach((x) => { if (x.created_by === me.id) noticeRead.add(x.id); }); // 내가 쓴 공지는 읽은 것으로
    noticeReaders = new Map((c.data || []).map((x) => [x.notice_id, x.readers]));
    updateNoticeBadge();
  }
  function updateNoticeBadge() {
    const unread = notices.filter((x) => !noticeRead.has(x.id)).length;
    $('notice-badge').textContent = unread;
    $('notice-badge').hidden = !unread;
  }
  const fmtDateTime = (d) => `${ymd(d)} ${hm(d)}`;
  // 공지 본문: 글은 그대로(줄바꿈 유지), [[홈화면안내:아이폰]] / [[홈화면안내:안드로이드]] 자리에는 단계별 그림 안내를 넣음
  const NOTICE_GUIDES = { '홈화면안내:아이폰': 'ios', '홈화면안내:안드로이드': 'android' };
  function noticeBodyHtml(body) {
    return String(body || '').split(/\[\[([^\]]+)\]\]/).map((part, i) => {
      if (i % 2 === 0) return part.trim() ? `<div class="notice-text">${esc(part.replace(/^\n+|\n+$/g, ''))}</div>` : '';
      const os = NOTICE_GUIDES[part.trim()];
      if (!os || !STEPS[os]) return `<div class="notice-text">${esc(`[[${part}]]`)}</div>`;
      return `<div class="notice-guide">${STEPS[os].map((s, k) => `
        <div class="a2hs-step">
          <p><span class="a2hs-num">${k + 1}</span>${s.text}</p>
          ${s.svg}
          ${s.sub ? `<p class="sub">${s.sub}</p>` : ''}
        </div>`).join('')}</div>`;
    }).join('');
  }
  function renderNotices() {
    $('notice-new').hidden = !me?.is_admin;
    const total = staff.filter((s) => !s.deleted_at).length;
    $('notice-list').innerHTML = notices.map((x) => {
      const open = noticeOpen.has(x.id);
      const isNew = !noticeRead.has(x.id);
      const readers = noticeReaders.get(x.id) || 0;
      return `<article class="notice ${x.pinned ? 'pinned' : ''} ${open ? 'open' : ''}" data-id="${x.id}">
        <button type="button" class="notice-head" data-notice-toggle aria-expanded="${open}">
          <span class="notice-title">${x.pinned ? '<span class="pin">📌 중요</span>' : ''}${isNew ? '<span class="new">NEW</span>' : ''}${esc(x.title)}</span>
          <span class="notice-meta">${fmtDateTime(x.created_at)}${x.author?.name ? ` · ${esc(x.author.name)}` : ''}</span>
        </button>
        ${open ? `<div class="notice-body">${noticeBodyHtml(x.body) || '<span class="muted">(내용 없음)</span>'}</div>
          ${x.updated_at ? `<p class="muted small notice-edited">수정됨 ${fmtDateTime(x.updated_at)}</p>` : ''}
          ${me?.is_admin ? `<div class="notice-admin">
            <span class="muted small">읽음 ${readers}${total ? ` / ${total}명` : '명'}</span>
            <span class="spacer"></span>
            <button type="button" class="btn small" data-notice-edit>수정</button>
            <button type="button" class="btn small danger-outline" data-notice-del>삭제</button>
          </div>` : ''}` : ''}
      </article>`;
    }).join('') || '<p class="muted empty-note">등록된 공지사항이 없습니다.</p>';
  }
  $('notice-list').addEventListener('click', async (e) => {
    const art = e.target.closest('.notice');
    if (!art) return;
    const x = notices.find((n) => n.id === Number(art.dataset.id));
    if (!x) return;
    if (e.target.closest('[data-notice-toggle]')) {
      if (noticeOpen.has(x.id)) noticeOpen.delete(x.id); else noticeOpen.add(x.id);
      if (!noticeRead.has(x.id)) {
        noticeRead.add(x.id);
        noticeReaders.set(x.id, (noticeReaders.get(x.id) || 0) + 1);
        updateNoticeBadge();
        sb.from('notice_reads').upsert({ notice_id: x.id, user_id: me.id }, { onConflict: 'notice_id,user_id', ignoreDuplicates: true }).then(() => {});
      }
      renderNotices();
    } else if (e.target.matches('[data-notice-edit]')) {
      openNoticeDialog(x);
    } else if (e.target.matches('[data-notice-del]')) {
      if (!await uiConfirm(`'${x.title}' 공지를 삭제할까요?\n삭제하면 되돌릴 수 없습니다.`)) return;
      const { error } = await sb.from('notices').delete().eq('id', x.id);
      if (error) return uiAlert(errMsg(error));
      noticeOpen.delete(x.id);
      await loadNotices(); renderNotices();
    }
  });
  let noticeEditing = null;
  function openNoticeDialog(x) {
    noticeEditing = x || null;
    $('notice-dlg-title').textContent = x ? '공지 수정' : '새 공지 작성';
    $('notice-title').value = x?.title || '';
    $('notice-body').value = x?.body || '';
    $('notice-pinned').checked = !!x?.pinned;
    showError($('notice-error'), '');
    $('notice-dialog').showModal();
  }
  $('notice-new').addEventListener('click', () => openNoticeDialog(null));
  $('notice-cancel').addEventListener('click', () => $('notice-dialog').close());
  $('notice-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const row = { title: $('notice-title').value.trim(), body: $('notice-body').value.trim(), pinned: $('notice-pinned').checked };
    if (!row.title) return showError($('notice-error'), '제목을 입력하세요.');
    const btn = e.submitter; btn.disabled = true;
    const { error } = noticeEditing
      ? await sb.from('notices').update(row).eq('id', noticeEditing.id)
      : await sb.from('notices').insert(row);
    btn.disabled = false;
    if (error) return showError($('notice-error'), errMsg(error));
    $('notice-dialog').close();
    await loadNotices(); renderNotices();
  });
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.view)));

  // 작은 탭: 근태 관리(출퇴근 기록·초과근무 승인) / 관리자 메뉴(직원 목록~점포 관리)
  const STAFF_SUBS = ['staff', 'staff-add', 'support', 'job'];
  document.querySelectorAll('#admin-view [data-sub]').forEach((t) => t.addEventListener('click', () => {
    const sub = t.dataset.sub;
    t.parentElement.querySelectorAll('[data-sub]').forEach((x) => x.classList.toggle('active', x === t)); // 각 줄이 따로 기억
    document.querySelectorAll('#admin-view [data-group]').forEach((el) => { el.hidden = el.dataset.group !== sub; });
    navRecord(); // 뒤로 가기 기록
    if (sub === 'today' || sub === 'personal') initAdmin(); // 연 탭의 데이터만 불러옴 (처음이면 바로, 이후엔 조용히 갱신)
    if (sub === 'schedule') schOpen();       // 근무 일정
    if (sub === 'overtime') {
      // 이미 한 번 불러왔으면 화면은 그대로 두고 조용히 갱신, 처음이면 바로 조회
      if (adminLoaded) { loadOvertimeAdmin(otLoaded); loadOtBadge(); }
      else initAdmin().then(() => loadOvertimeAdmin());
      otLoaded = true;
    }
    // 이미 불러온 데이터로 먼저 바로 그리고, 최신 데이터가 오는 대로 다시 그림
    // 표 안에서 입력 중이면 다시 그리지 않음 (입력 내용이 지워지지 않도록)
    const later = (listId, render) => () => { if (!$(listId).contains(document.activeElement)) render(); };
    if (STAFF_SUBS.includes(sub)) {
      renderStaff();
      loadBase('soft').then(later('staff-list', renderStaff)); // 점포·직원 목록: 받은 지 5분 지났을 때만 새로 (2026-12-07)
      loadAuthStatus().then(later('staff-list', renderStaff)); // 계정 상태(Edge Function)는 느려서 따로
      loadSessions().then(later('staff-list', renderStaff)); // 로그인 중인 기기 수
      loadSupports().then(later('sp-form', renderStaff)); // 지원 근무
    }
    if (sub === 'branches') {
      renderBranches();
      loadBase('soft').then(later('branch-list', renderBranches));
    }
    if (sub === 'archive') { arOpen(); clOpen(); } // 프로젝트 기록 다운로드 · 근태 마감
    if (sub === 'retired') {
      renderRetired();
      Promise.all([loadBase('soft'), loadRetiredSummary()]).then(renderRetired);
    }
  }));

  // ---------------------------------------------------------------
  //  직원: 시계 / 오늘 상태 / 출퇴근
  // ---------------------------------------------------------------
  let todayRow = null;

  function tick() {
    const now = new Date();
    const o = kst(now);
    $('now-date').textContent = SHOPL ? `오늘은 ${Number(o.month)}월 ${Number(o.day)}일 ${weekdayFmt.format(now)}요일이에요 :)` : `${o.year}년 ${Number(o.month)}월 ${Number(o.day)}일 (${weekdayFmt.format(now)})`;
    $('now-time').textContent = `${o.hour}:${o.minute}:${o.second}`;
    if (todayRow && todayRow.clock_in && !todayRow.clock_out) {
      $('today-dur').textContent = fmtDur(now - new Date(todayRow.clock_in));
    }
  }
  setInterval(tick, 1000);
  tick();

  async function refreshToday() {
    if (!me) return;
    const { data, error } = await sb.from('attendance')
      .select('*').eq('user_id', me.id)
      .order('clock_in', { ascending: false }).limit(1);
    if (error) return setMsg(errMsg(error), 'err');

    const latest = data[0] || null;
    const today = ymd(new Date());
    const isOpen = latest && !latest.clock_out && (Date.now() - new Date(latest.clock_in)) < 24 * 3600 * 1000;
    const doneToday = latest && latest.work_date === today && latest.clock_out;

    todayRow = (isOpen || (latest && latest.work_date === today)) ? latest : null;
    $('today-in').textContent = todayRow ? hm(todayRow.clock_in) : '-';
    $('today-out').textContent = todayRow ? hm(todayRow.clock_out) : '-';
    $('today-dur').textContent = todayRow ? fmtDur(todayRow.clock_out ? durMs(todayRow) : Date.now() - new Date(todayRow.clock_in)) : '-';

    const badge = $('status-badge');
    if (isOpen) { badge.textContent = '근무 중'; badge.className = 'badge working'; }
    else if (doneToday) { badge.textContent = '오늘 근무 완료'; badge.className = 'badge done'; }
    else { badge.textContent = '출근 전'; badge.className = 'badge'; }

    canIn = !(isOpen || (latest && latest.work_date === today));
    canOut = !!isOpen;
    if (canIn) { // 오늘 승인된 초과근무 (근무 시작보다 이르면 그 시각부터 출근 가능)
      const { data: ots } = await sb.from('overtime_requests').select('start_at').eq('user_id', me.id).eq('work_date', today).eq('status', 'approved');
      myOtToday = ots || [];
    }
    applyClockButtons();
  }

  // 근무 상태로 가능한지(canIn/canOut) + GPS 반경 안인지 둘 다 만족해야 버튼 활성화
  let canIn = false;
  let canOut = false;
  function applyClockButtons() {
    const ok = gpsAllowed();
    // 출근은 그날 근무 시작 2분 전부터 (2026-12-03, 서버 clock_in 도 같은 규칙)
    const openAt = canIn ? clockInOpenAt() : null;
    const early = openAt != null && Date.now() < openAt;
    // 근무 일정이 '휴무'이거나 일정이 없는 날은 출근 버튼을 끔 (2026-12-04: 일정 없음 = 휴무). 승인된 초과근무가 있으면 그 시작부터 가능
    const off = myDayOff();
    $('clock-in-btn').disabled = !(canIn && ok) || early || off;
    $('clock-out-btn').disabled = !(canOut && ok);
    // QR 출퇴근 버튼은 항상 보임 (위치와 무관, 2026-12-03 사용자) — 출근 가능 시각·휴무 규칙은 같음
    $('qr-in-btn').disabled = !canIn || early || off;
    $('qr-out-btn').disabled = !canOut;
    // 안내 문구는 띄우지 않음 (2026-12-03 사용자) — #clock-early 는 숨긴 채 '대기 중' 표시로만 씀
    const el = $('clock-early');
    if (el) { el.hidden = true; el.dataset.wait = early ? '1' : ''; }
  }
  // 출근 가능 시각(ms): 근무 시작 - 2분. 시작 = 그날 근무 일정 시작, 승인된 초과근무가 더 이르면 그 시작
  // 일정 없음·휴무인 날은 초과근무가 있어도 출근 불가 (2026-12-04 사용자)
  const CLOCKIN_EARLY_MS = 2 * 60000;
  let myOtToday = [];
  const mySchedOff = (d) => { const sc = mySched.get(d); return !sc || sc.is_off || !sc.start_time; };
  const myDayOff = () => mySchedOff(ymd(new Date()));
  function clockInOpenAt() {
    const today = ymd(new Date());
    if (mySchedOff(today)) return null;
    let start = kstAt(today, mySched.get(today).start_time);
    myOtToday.forEach((q) => { const s = +new Date(q.start_at); if (s < start) start = s; });
    return start - CLOCKIN_EARLY_MS;
  }
  // 1초마다 시계가 돌 때 출근 가능 시각이 되면 버튼을 켬
  setInterval(() => { if (canIn && $('clock-early')?.dataset.wait === '1') applyClockButtons(); }, 1000);

  // ---------------------------------------------------------------
  //  GPS: 소속 점포 반경 안에서만 출퇴근 (서버에서도 다시 검사함)
  // ---------------------------------------------------------------
  let geo = { status: 'idle' }; // idle | locating | ok | denied | error | unsupported
  let geoWatch = null;

  // 오늘 근무하는 점포(지원 근무면 지원 점포)에 위치가 등록되어 있으면 GPS 확인 대상
  const branchLoc = () => {
    const b = myBranchOn(ymd(new Date()));
    return b && b.lat != null && b.lng != null ? b : null;
  };
  function distanceM(lat1, lng1, lat2, lng2) {
    const R = 6371000;
    const rad = (d) => (d * Math.PI) / 180;
    const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 +
      Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }
  const fmtDist = (m) => (m < 1000 ? `${Math.round(m)}m` : `${(m / 1000).toFixed(1)}km`);
  const currentDist = () => {
    const b = branchLoc();
    return b && geo.status === 'ok' ? distanceM(b.lat, b.lng, geo.lat, geo.lng) : null;
  };
  function gpsAllowed() {
    const b = branchLoc();
    if (!b) return true; // 위치 미설정 점포 → 확인 안 함
    const d = currentDist();
    return d != null && d <= b.radius_m;
  }

  function stopGps() {
    if (geoWatch != null && navigator.geolocation) navigator.geolocation.clearWatch(geoWatch);
    geoWatch = null;
  }
  function startGps() {
    stopGps();
    if (!branchLoc()) { geo = { status: 'idle' }; renderGps(); return; }
    if (!navigator.geolocation || !window.isSecureContext) { geo = { status: 'unsupported' }; renderGps(); return; }
    if (geo.status !== 'ok') geo = { status: 'locating' };
    renderGps();
    geoWatch = navigator.geolocation.watchPosition(
      (p) => {
        geo = { status: 'ok', lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy, at: Date.now() };
        renderGps();
      },
      (err) => {
        geo = { status: err.code === 1 ? 'denied' : 'error' };
        renderGps();
      },
      { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 },
    );
  }

  function renderGps() {
    const b = branchLoc();
    $('gps-box').hidden = !b;
    if (b) {
      const el = $('gps-status');
      let text = '';
      let kind = '';
      if (geo.status === 'locating' || geo.status === 'idle') text = '📍 현재 위치를 확인하는 중입니다...';
      else if (geo.status === 'denied') { text = '위치 권한이 꺼져 있습니다. 휴대폰 설정에서 이 사이트의 위치 권한을 허용한 뒤 [위치 다시 확인]을 눌러주세요.'; kind = 'err'; }
      else if (geo.status === 'unsupported') { text = '이 브라우저에서는 위치를 확인할 수 없습니다. 휴대폰의 기본 브라우저(크롬·사파리)로 접속해 주세요.'; kind = 'err'; }
      else if (geo.status === 'error') { text = '위치를 확인하지 못했습니다. GPS(위치 서비스)를 켜고 [위치 다시 확인]을 눌러주세요.'; kind = 'err'; }
      else {
        const d = currentDist();
        const accText = geo.acc > 50 ? ` (GPS 오차 약 ±${Math.round(geo.acc)}m)` : '';
        if (d <= b.radius_m) { text = `📍 ${b.name}에서 약 ${fmtDist(d)} · 출퇴근 가능${accText}`; kind = 'ok'; }
        else { text = `📍 ${b.name}에서 약 ${fmtDist(d)} 떨어져 있습니다. 점포 반경 ${b.radius_m}m 안에서만 출퇴근할 수 있습니다.${accText}`; kind = 'err'; }
      }
      el.textContent = text;
      el.className = `gps-status ${kind}`;
    }
    applyClockButtons();
  }
  $('gps-retry').addEventListener('click', () => { geo = { status: 'locating' }; startGps(); });

  function setMsg(text, kind) {
    const el = $('clock-msg');
    el.textContent = text; el.className = `msg ${kind || ''}`; el.hidden = !text;
  }

  // 출퇴근 처리 중 전체 화면 로딩 (접속이 몰려 늦어질 때 안내 + 자동 재시도)
  let busyTimer = null;
  const preventLeave = (e) => { e.preventDefault(); e.returnValue = ''; };
  function showBusy(title, slowText) {
    const start = Date.now();
    $('busy-title').textContent = title;
    $('busy-text').textContent = '잠시만 기다려 주세요.';
    $('busy-sec').textContent = '';
    $('busy-overlay').hidden = false;
    window.addEventListener('beforeunload', preventLeave);
    clearInterval(busyTimer);
    busyTimer = setInterval(() => {
      const sec = Math.floor((Date.now() - start) / 1000);
      if (sec >= 3 && !$('busy-text').dataset.retry) {
        $('busy-text').textContent = slowText;
      }
      $('busy-sec').textContent = sec >= 3 ? `${sec}초 경과` : '';
    }, 500);
  }
  function hideBusy() {
    clearInterval(busyTimer);
    delete $('busy-text').dataset.retry;
    $('busy-overlay').hidden = true;
    window.removeEventListener('beforeunload', preventLeave);
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // 통신 끊김·시간 초과·서버 혼잡이면 다시 시도할 가치가 있음
  const retryable = (res) => [0, 408, 429, 500, 502, 503, 504, 520, 522, 524].includes(res.status || 0)
    || /Failed to fetch|NetworkError|Load failed|network|timeout|abort/i.test(res.error?.message || '');
  // 앞선 시도가 실제로는 서버에 반영된 경우 (응답만 못 받음)
  const alreadyDone = (fn, error) => (fn === 'clock_in'
    ? /이미 출근 등록/.test(error?.message || '')
    : /출근 기록이 없습니다/.test(error?.message || ''));

  // qr: QR로 찍은 경우 그 값 (위치 확인 대신 서버가 오늘 점포 QR인지 검사)
  async function doClock(fn, label, qr) {
    if (!qr) {
      if (!gpsAllowed()) return setMsg('위치 정보가 올바르지 않습니다.', 'err');
      if (!await uiConfirm(`${label} 하시겠습니까?`)) return;
    }
    ['clock-in-btn', 'clock-out-btn', 'qr-in-btn', 'qr-out-btn'].forEach((id) => { $(id).disabled = true; });
    setMsg('');
    const args = qr ? { p_qr: qr } : branchLoc() && geo.status === 'ok' ? { p_lat: geo.lat, p_lng: geo.lng } : {};
    const MAX = 4;
    let data = null;
    let error = null;
    let errStatus = 0; // 서버가 거절한 이유(반경 밖·휴무 등)를 통신 오류로 착각하지 않도록 응답 코드를 같이 보관
    let done = false;
    showBusy(`${label} 처리 중`, '처리가 지연되고 있습니다.\n화면을 닫거나 다시 누르지 말고\n기다려 주세요.');
    try {
      for (let attempt = 1; attempt <= MAX; attempt++) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 45000);
        let res;
        try { res = await sb.rpc(fn, args).abortSignal(ctrl.signal); }
        catch (e) { res = { error: e, status: 0 }; }
        finally { clearTimeout(timer); }
        if (!res.error) { data = res.data; done = true; break; }
        if (attempt > 1 && alreadyDone(fn, res.error)) { done = true; break; }
        if (attempt === MAX || !retryable(res)) { error = res.error; errStatus = res.status || 0; break; }
        $('busy-text').dataset.retry = '1';
        $('busy-text').textContent = `접속이 원활하지 않아\n자동으로 다시 시도합니다. (${attempt}/${MAX - 1})\n화면을 닫지 말고 기다려 주세요.`;
        await sleep(1000 * attempt + Math.random() * 2000); // 동시에 몰리지 않도록 조금씩 흩어서 재시도
      }
    } finally {
      hideBusy();
    }
    await refreshToday();
    if (done) {
      const t = data ? (fn === 'clock_in' ? data.clock_in : data.clock_out)
        : (fn === 'clock_in' ? todayRow?.clock_in : todayRow?.clock_out);
      setMsg(`${label} 완료${t ? ` (${hm(t)})` : ''}`, 'ok');
    } else if (/로그아웃된 기기/.test(error?.message || '')) {
      return kickedOut();
    } else if (/^출근은 .*부터 할 수 있습니다/.test(error?.message || '')) {
      // 근무 시작 2분 전: 문구 없이 버튼만 꺼진 상태로 (2026-12-03 사용자)
      setMsg('');
    } else {
      setMsg(retryable({ error, status: errStatus }) ? `${label}이 처리되지 않았습니다.\n인터넷 연결을 확인한 뒤 다시 눌러 주세요.` : errMsg(error), 'err');
    }
    loadMyRecords();
    loadMyOvertime();
  }
  $('clock-in-btn').addEventListener('click', () => doClock('clock_in', '출근'));
  $('clock-out-btn').addEventListener('click', () => doClock('clock_out', '퇴근'));

  // ---------------------------------------------------------------
  //  점포 QR 출퇴근 (2026-12-03)
  //   슈퍼바이저 홈 [OO점 QR] → 그날(KST) 점포 QR 전체 화면 (00시에 모든 점포가 함께 바뀜, 서버 my_branch_qr)
  //   직원 [QR로 출근]·[QR로 퇴근] → 앱 안 카메라로만 인식 (저장된 사진을 고르는 기능 없음)
  // ---------------------------------------------------------------
  const scriptOnce = {};
  function loadScriptOnce(src, test, failMsg) {
    if (test()) return Promise.resolve();
    if (scriptOnce[src]) return scriptOnce[src];
    scriptOnce[src] = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = () => resolve();
      s.onerror = () => { delete scriptOnce[src]; reject(new Error(failMsg)); };
      document.head.appendChild(s);
    });
    return scriptOnce[src];
  }
  const loadJsQR = () => loadScriptOnce('https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.min.js', () => !!window.jsQR, 'QR 인식 도구를 불러오지 못했습니다. 인터넷 연결을 확인하세요.');
  const loadQrGen = () => loadScriptOnce('https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.min.js', () => !!window.qrcode, 'QR을 만들지 못했습니다. 인터넷 연결을 확인하세요.');

  // ---- 직원: 카메라로 QR 찍기 ----
  let scan = null; // { stream, raf, fn, label }
  function stopScan() {
    if (!scan) return;
    cancelAnimationFrame(scan.raf);
    scan.stream?.getTracks().forEach((t) => t.stop());
    $('qr-video').srcObject = null;
    $('qr-scan').hidden = true;
    scan = null;
  }
  async function openScan(fn, label) {
    if (!navigator.mediaDevices?.getUserMedia) return uiAlert('이 브라우저에서는 카메라를 쓸 수 없습니다. 휴대폰의 기본 브라우저(크롬·사파리)로 접속해 주세요.');
    $('qr-scan-title').textContent = `QR ${label}`;
    if (scan) stopScan();
    $('qr-scan').hidden = false;
    const me1 = { fn, label, raf: 0, stream: null };
    scan = me1;
    // QR 인식 도구를 먼저 받고 카메라를 켬 (도구를 못 받았을 때 카메라가 켜진 채 남지 않도록)
    try { await loadJsQR(); } catch (e) { if (scan === me1) stopScan(); return uiAlert(e.message); }
    if (scan !== me1) return; // 그사이 닫음
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
    } catch (e) {
      if (scan === me1) stopScan();
      return uiAlert(/NotAllowed|Permission|Security/i.test(e?.name || e?.message || '')
        ? '카메라 권한이 꺼져 있습니다. 휴대폰 설정에서 이 사이트의 카메라 권한을 허용해 주세요.'
        : '카메라를 켜지 못했습니다.');
    }
    if (scan !== me1) { stream.getTracks().forEach((t) => t.stop()); return; } // 그사이 닫았거나 다시 엶
    scan.stream = stream;
    const v = $('qr-video');
    v.srcObject = stream;
    try { await v.play(); } catch (e) { /* 자동 재생 실패해도 프레임은 읽힘 */ }
    const cv = document.createElement('canvas');
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    const tick = () => {
      if (scan !== me1) return;
      if (v.readyState >= 2 && v.videoWidth) {
        const w = Math.min(640, v.videoWidth);
        const h = Math.round(v.videoHeight * (w / v.videoWidth));
        cv.width = w; cv.height = h;
        ctx.drawImage(v, 0, 0, w, h);
        const code = window.jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' });
        if (code?.data && code.data.startsWith('ADQR:')) {
          const { fn: f, label: l } = scan;
          stopScan();
          doClock(f, l, code.data);
          return;
        }
      }
      scan.raf = requestAnimationFrame(tick);
    };
    scan.raf = requestAnimationFrame(tick);
  }
  $('qr-in-btn').addEventListener('click', () => openScan('clock_in', '출근'));
  $('qr-out-btn').addEventListener('click', () => openScan('clock_out', '퇴근'));
  $('qr-scan-close').addEventListener('click', stopScan);
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopScan(); });

  // ---- 슈퍼바이저: 점포 QR 띄우기 ----
  // 총괄·권역 매니저: 관리자 메뉴 › 점포 관리 상세의 [QR]로 그 점포 QR (2026-12-07, DB 39절 branch_qr, 값은 슈퍼바이저와 같음)
  let qrShow = null; // { date, timer, lock, bid }
  async function drawStoreQr() {
    const bid = qrShow?.bid;
    const [{ data, error }] = await Promise.all([bid ? sb.rpc('branch_qr', { p_branch: bid }) : sb.rpc('my_branch_qr'), loadQrGen()]);
    if (error) throw error;
    const q = window.qrcode(0, 'M');
    q.addData(data.token);
    q.make();
    $('qr-show-name').textContent = data.name || '';
    $('qr-show-img').innerHTML = q.createSvgTag({ cellSize: 8, margin: 2, scalable: true });
    return data.date;
  }
  async function keepAwake() {
    try { if (qrShow && navigator.wakeLock) qrShow.lock = await navigator.wakeLock.request('screen'); } catch (e) { /* 지원 안 하면 무시 */ }
  }
  function closeStoreQr() {
    if (!qrShow) return;
    clearInterval(qrShow.timer);
    qrShow.lock?.release?.().catch(() => {});
    qrShow = null;
    $('qr-show').hidden = true;
    $('qr-show-img').innerHTML = '';
  }
  async function openStoreQr(bid) {
    $('qr-show-name').textContent = '';
    $('qr-show-img').innerHTML = '';
    $('qr-show').hidden = false;
    qrShow = { date: null, timer: 0, lock: null, bid: typeof bid === 'number' ? bid : null };
    try {
      qrShow.date = await drawStoreQr();
    } catch (e) {
      closeStoreQr();
      if (/로그아웃된 기기/.test(e?.message || '')) return kickedOut();
      return uiAlert(errMsg(e));
    }
    if (!qrShow) return;
    keepAwake();
    // 띄워 둔 채 00시(KST)가 지나면 새 QR로
    qrShow.timer = setInterval(async () => {
      if (!qrShow || ymd(new Date()) === qrShow.date) return;
      try { qrShow.date = await drawStoreQr(); } catch (e) { /* 다음에 다시 */ }
    }, 30000);
  }
  $('h-qr-btn').addEventListener('click', () => {
    if (!isMgr()) return openStoreQr();
    const one = qrBranches(); if (one.length === 1) openStoreQr(one[0].id); // 담당 점포 1곳 (2곳 이상이면 위에 겹친 드롭다운이 받음)
  });
  // 매니저 홈 QR: 사용 중인 담당 점포 (총괄=전체)
  const qrBranches = () => (isMgr() ? scopeBranches().filter((b) => b.is_active) : []);
  function fillQrSel() {
    const sel = $('h-qr-sel'); if (!sel || !me || !isMgr()) return;
    const list = qrBranches();
    sel.innerHTML = '<option value="" hidden>점포 QR</option>' + list.map((b) => `<option value="${b.id}">${esc(b.name)}</option>`).join('');
    sel.hidden = list.length < 2;
    $('h-qr-btn').hidden = !list.length; // 사용 중인 담당 점포가 없으면 버튼도 숨김
    const label = list.length === 1 ? list[0].name : '점포 QR';
    $('h-qr-btn').innerHTML = `${QR_ICON}<span class="qn">${esc(label)}</span>`;
    $('h-qr-btn').setAttribute('aria-label', `${label} 열기`);
  }
  $('h-qr-sel').addEventListener('change', (e) => {
    const id = Number(e.target.value); e.target.selectedIndex = 0; // 같은 점포를 다시 골라도 열리도록
    if (id) openStoreQr(id);
  });
  $('qr-show-close').addEventListener('click', closeStoreQr);
  // 화면을 내렸다 다시 열면 화면 꺼짐 방지가 풀리므로 다시 요청
  document.addEventListener('visibilitychange', () => { if (!document.hidden && qrShow) keepAwake(); });

  // 화면이 다시 보일 때 상태·위치 갱신, 숨겨지면 GPS 중지(배터리 절약)
  document.addEventListener('visibilitychange', () => {
    if (!me || isMgr()) return; // 매니저는 출퇴근 화면이 없음
    if (document.visibilityState === 'visible') { refreshToday(); startGps(); }
    else stopGps();
  });

  // ---------------------------------------------------------------
  //  직원: 내 기록
  // ---------------------------------------------------------------
  $('my-month').value = ymd(new Date()).slice(0, 7);
  $('my-month').addEventListener('change', loadMyRecords);

  async function loadMyRecords() {
    if (!me || !$('my-month').value) return;
    const [from, to] = monthRange($('my-month').value);
    const today = ymd(new Date());
    const [att, ot, fx] = await Promise.all([
      sb.from('attendance')
        .select('*, branch:branches!attendance_branch_id_fkey(name)').eq('user_id', me.id)
        .gte('work_date', from).lte('work_date', to)
        .order('work_date', { ascending: false }),
      sb.from('overtime_requests').select('*').eq('user_id', me.id).eq('status', 'approved')
        .gte('work_date', shiftDate(from, -1)).lte('work_date', to),
      sb.from('attendance_fix_requests').select('*').eq('user_id', me.id)
        .gte('work_date', shiftDate(today, -30)).order('created_at', { ascending: false }).limit(20),
    ]);
    myFix = fx.error ? [] : fx.data; // 수정 요청 (최근 30일)
    renderMyFix();
    const tbody = $('my-records');
    const error = att.error || ot.error;
    if (error) { tbody.innerHTML = `<tr><td colspan="6" class="empty">${esc(errMsg(error))}</td></tr>`; return; }
    const data = att.data;
    myRecs = data;
    const reqs = ot.data;
    if (!data.length) { tbody.innerHTML = '<tr><td colspan="6" class="empty">기록이 없습니다.</td></tr>'; $('my-summary').textContent = ''; return; }
    await ensureSched(data);
    let regSum = 0;
    let otSum = 0;
    tbody.innerHTML = data.map((r) => {
      const reg = regularMs(r);
      const otMs = approvedOtMsForRow(r, reqs);
      const extra = unapprovedMsForRow(r, reqs);
      regSum += reg;
      otSum += otMs;
      return `
      <tr>
        <td>${dateLabel(r.work_date)}</td>
        <td>${hm(r.clock_in)}</td>
        <td>${r.clock_out ? hm(r.clock_out) : '<span class="tag-open">미퇴근</span>'}</td>
        <td>${fmtDur(otMs)}${extra >= UNAPPROVED_SHOW_MS ? `<span class="tag-warn">미승인 ${fmtDur(extra)}</span>` : ''}</td>
        <td class="note">${esc(r.note)}${r.updated_at ? ' <span class="edited">(수정됨)</span>' : ''}</td>
        <td>${myFix.some((f) => f.status === 'pending' && f.attendance_id === r.id) ? '<span class="tag-open">수정 요청 중</span>'
          : isClosed(r.work_date) ? CLOSED_TAG
          : r.work_date >= shiftDate(today, -7) ? `<button type="button" class="btn small" data-fix="${r.id}">수정 요청</button>` : ''}</td>
      </tr>`;
    }).join('');
    $('my-summary').textContent = `근무일 ${data.length}일 · 초과근무 ${fmtDur(otSum)} · 총 근무시간 ${fmtDur(regSum + otSum)}`;
  }

  // ---------------------------------------------------------------
  //  직원: 출퇴근 기록 수정·추가 요청 (최근 7일, 승인되면 기록에 바로 반영 — 2026-12-01)
  // ---------------------------------------------------------------
  let myRecs = [];
  let myFix = [];
  let fixTarget = null;
  function renderMyFix() {
    const rows = myFix.filter((f) => f.status !== 'cancelled').slice(0, 5);
    $('my-fix').hidden = !rows.length;
    $('my-fix').innerHTML = rows.length ? '<b class="fixlist-h">수정 요청 내역</b>' + rows.map((f) => `<div class="fixrow">
        <span>${dateLabel(f.work_date)} · ${f.kind === 'add' ? '누락 신청' : '수정'} · 출근 ${hm(f.req_in)} · 퇴근 ${hm(f.req_out)}</span>
        ${otStatusTag(f.status)}${f.status === 'pending' ? `<button type="button" class="btn small" data-fix-cancel="${f.id}">취소</button>` : ''}
        ${f.status === 'rejected' && f.review_note ? `<small>반려 사유: ${esc(f.review_note)}</small>` : ''}
      </div>`).join('') : '';
  }
  function openFix(rec) {
    fixTarget = rec || null;
    const today = ymd(new Date());
    const date = rec ? rec.work_date : today;
    const hrs = hoursFor(me.id, date);
    $('fix-title').textContent = rec ? '근태 수정 요청' : '출퇴근 누락 신청';
    $('fix-old').textContent = rec ? '' : '출근·퇴근을 모두 찍지 못한 날의 근무 시간을 신청합니다.';
    $('fix-old').hidden = !!rec;
    $('fix-date').value = date; $('fix-date').disabled = !!rec;
    $('fix-date').min = closedUntil && shiftDate(closedUntil, 1) > shiftDate(today, -7) ? shiftDate(closedUntil, 1) : shiftDate(today, -7); $('fix-date').max = today;
    $('fix-in').value = rec ? hm(rec.clock_in) : (tmLabel(hrs.start) || '09:00');
    $('fix-out').value = rec?.clock_out ? hm(rec.clock_out) : (tmLabel(hrs.end) || '18:00');
    $('fix-reason').value = '';
    showError($('fix-error'), '');
    $('fix-dialog').showModal();
  }
  $('fix-add-btn').addEventListener('click', () => openFix(null));
  $('fix-cancel').addEventListener('click', () => $('fix-dialog').close());
  $('my-records').addEventListener('click', (e) => {
    const id = e.target.closest('[data-fix]')?.dataset.fix;
    if (id) openFix(myRecs.find((r) => String(r.id) === id));
  });
  $('my-fix').addEventListener('click', async (e) => {
    const id = e.target.closest('[data-fix-cancel]')?.dataset.fixCancel;
    if (!id || !await uiConfirm('이 수정 요청을 취소하시겠습니까?')) return;
    const { error } = await sb.rpc('cancel_attendance_fix', { p_id: Number(id) });
    if (error) return uiAlert(errMsg(error));
    loadMyRecords();
  });
  $('fix-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const date = fixTarget ? fixTarget.work_date : $('fix-date').value;
    const pin = new Date(`${date}T${$('fix-in').value}:00+09:00`);
    let pout = new Date(`${date}T${$('fix-out').value}:00+09:00`);
    if (pout <= pin) pout = new Date(pout.getTime() + 864e5); // 다음 날 퇴근
    const btn = e.submitter; btn.disabled = true;
    const { error } = await sb.rpc('request_attendance_fix', {
      p_att: fixTarget?.id ?? null, p_date: date, p_in: pin.toISOString(), p_out: pout.toISOString(), p_reason: $('fix-reason').value.trim(),
    });
    btn.disabled = false;
    if (error) return showError($('fix-error'), errMsg(error));
    $('fix-dialog').close();
    $('my-month').value = date.slice(0, 7);
    loadMyRecords();
    if (!$('home-view').hidden) loadStaffFix();
  });

  // ---- 일반 사용자 홈 '근태 수정 요청' 칸 (2026-12-03): 최근 기록 [수정 요청] · [+ 출퇴근 누락 신청] · 최근 신청 상태 ----
  let sFixRecs = [];
  async function loadStaffFix() {
    if (!me || isMgr()) return;
    if (isManager()) return loadSupFix(); // 슈퍼바이저는 홈 '내 출퇴근' 칸 아래 작은 목록
    const today = ymd(new Date());
    const [att, fx] = await Promise.all([
      sb.from('attendance').select('id, work_date, clock_in, clock_out').eq('user_id', me.id)
        .gte('work_date', shiftDate(today, -7)).lte('work_date', today).order('work_date', { ascending: false }).order('id'),
      sb.from('attendance_fix_requests').select('*').eq('user_id', me.id)
        .gte('work_date', shiftDate(today, -30)).order('created_at', { ascending: false }).limit(20),
    ]);
    sFixRecs = att.data || [];
    const fixes = fx.error ? [] : fx.data || [];
    const pend = fixes.filter((f) => f.status === 'pending');
    $('s-fix-n').textContent = pend.length ? `대기 ${pend.length}건` : '';
    $('s-fix-recs').innerHTML = sFixRecs.slice(0, 3).map((r) => `<div class="hot">
        <div class="hot-i"><b>${dateLabel(r.work_date)}</b><span>출근 ${hm(r.clock_in)} · 퇴근 ${r.clock_out ? hm(r.clock_out) : '없음'}</span></div>
        <div class="hot-b">${pend.some((f) => f.attendance_id === r.id) ? '<span class="tag-open">수정 요청 중</span>' : isClosed(r.work_date) ? CLOSED_TAG : `<button type="button" class="hbtn" data-sfix="${r.id}">수정 요청</button>`}</div>
      </div>`).join('') || '<p class="hempty">최근 7일 출퇴근 기록이 없습니다.</p>';
    const shown = fixes.filter((f) => f.status !== 'cancelled').slice(0, 3);
    $('s-fix-list').innerHTML = shown.length ? '<b class="fixlist-h">신청 내역</b>' + shown.map((f) => `<div class="hot">
        <div class="hot-i"><b>${dateLabel(f.work_date)} · ${f.kind === 'add' ? '누락 신청' : '수정'}</b><span>출근 ${hm(f.req_in)} · 퇴근 ${hm(f.req_out)}${f.status === 'rejected' && f.review_note ? ` · 반려 사유: ${esc(f.review_note)}` : ''}</span></div>
        <div class="hot-b">${otStatusTag(f.status)}</div>
      </div>`).join('') : '';
  }
  // 슈퍼바이저 홈 '내 출퇴근' 칸 아래: 본인 최근 기록 [수정 요청] · [+ 출퇴근 누락 신청] (2026-12-03)
  async function loadSupFix() {
    const box = $('h-myfix');
    box.hidden = false;
    const today = ymd(new Date());
    const [att, fx] = await Promise.all([
      sb.from('attendance').select('id, work_date, clock_in, clock_out').eq('user_id', me.id)
        .gte('work_date', shiftDate(today, -7)).lte('work_date', today).order('work_date', { ascending: false }).order('id'),
      sb.from('attendance_fix_requests').select('id, attendance_id, status').eq('user_id', me.id).eq('status', 'pending'),
    ]);
    sFixRecs = att.data || [];
    const pend = fx.error ? [] : fx.data || [];
    $('h-myfix-n').textContent = pend.length ? `대기 ${pend.length}건` : '';
    $('h-myfix-recs').innerHTML = sFixRecs.slice(0, 3).map((r) => `<div class="hot">
        <div class="hot-i"><b>${dateLabel(r.work_date)}</b><span>출근 ${hm(r.clock_in)} · 퇴근 ${r.clock_out ? hm(r.clock_out) : '없음'}</span></div>
        <div class="hot-b">${pend.some((f) => f.attendance_id === r.id) ? '<span class="tag-open">수정 요청 중</span>' : isClosed(r.work_date) ? CLOSED_TAG : `<button type="button" class="hbtn" data-sfix="${r.id}">수정 요청</button>`}</div>
      </div>`).join('') || '<p class="hempty">최근 7일 출퇴근 기록이 없습니다.</p>';
  }
  $('h-myfix').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    e.stopPropagation();
    if (b.id === 'h-myfix-add') return openFix(null);
    const id = b.dataset.sfix;
    if (id) openFix(sFixRecs.find((r) => String(r.id) === id));
  });
  $('s-fix-card').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    e.stopPropagation(); // 칸 이동(나의 근무)보다 버튼 동작이 먼저
    if (b.id === 's-fix-add') return openFix(null);
    const id = b.dataset.sfix;
    if (id) openFix(sFixRecs.find((r) => String(r.id) === id));
  });

  // ---------------------------------------------------------------
  //  직원: 초과근무 신청
  // ---------------------------------------------------------------
  $('ot-month').value = ymd(new Date()).slice(0, 7);
  $('ot-month').addEventListener('change', loadMyOvertime);

  // 정규 근무시간 안내 + 신청 기본값(정규 퇴근 ~ +2시간)
  function setupOvertimeForm() {
    const today = ymd(new Date());
    const b = myBranchOn(today);
    // 출퇴근 화면 안내: 지원 근무처럼 '평소와 다른 날'만 알림
    const note = b?.support ? `오늘은 ${b.name} 지원 근무입니다${b.support.note ? ` (${b.support.note})` : ''}.` : '';
    // 출퇴근 화면 맨 위: 이름 + 오늘 근무 점포 (지원 근무면 '지원' 표시)
    $('me-name').textContent = me?.name ? `${me.name}님` : '';
    $('me-branch').textContent = b?.name ? (b.support ? `${b.name} (지원)` : b.name) : '';
    $('me-branch').hidden = !b?.name;
    $('work-hours').hidden = !note;
    $('work-hours').textContent = note;
    $('work-hours').classList.toggle('support-note', !!note);
    // 샤플형: 인사말 + 오늘 스케줄 카드 (근무 시간 · 점포)
    if ($('dgreet')) $('dgreet').textContent = me?.name ? `${me.name}님, 반가워요!` : '';
    // 오늘 근무 일정 (일정이 없으면 휴무, 2026-12-04)
    const sc = mySched.get(today);
    const off = mySchedOff(today);
    if ($('sched-line')) {
      $('sched-pill').textContent = off ? '휴무' : b?.support ? `${sc.shift_name} · 지원` : sc.shift_name;
      $('sched-line').textContent = !b?.name ? '소속 점포가 없습니다.'
        : off ? `오늘은 휴무입니다 (${b.name})` : `${sc.shift_name} ${tmLabel(sc.start_time)}~${tmLabel(sc.end_time)} (${b.name})`;
    }
    $('ot-date').value = today;
    $('ot-start').value = (off ? '' : tmLabel(sc.end_time)) || '18:00';
    const [h, m] = ($('ot-start').value).split(':').map(Number);
    $('ot-end').value = `${String((h + 2) % 24).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    // 홈 '내 초과근무' 칸의 신청 양식도 같은 기본값
    $('s-ot-date').value = $('ot-date').value; $('s-ot-start').value = $('ot-start').value; $('s-ot-end').value = $('ot-end').value;
    // 초과근무 신청 안내 문구는 표시하지 않음 (정규시간과 겹치면 신청할 때 안내)
    $('ot-help').textContent = '';
    $('ot-help').hidden = true;
  }

  function showOtMsg(text, kind) {
    const el = $('ot-msg');
    el.textContent = text; el.className = `msg ${kind || ''}`; el.hidden = !text;
  }

  // 초과근무 신청 (나의 근무 화면 양식과 일반 사용자 홈 양식이 같이 씀). p = 'ot' 또는 's-ot' (입력칸 id 앞부분)
  async function submitOt(e, p, show) {
    e.preventDefault();
    const date = $(`${p}-date`).value;
    const start = new Date(`${date}T${$(`${p}-start`).value}:00+09:00`);
    let end = new Date(`${date}T${$(`${p}-end`).value}:00+09:00`);
    if (end <= start) end = new Date(end.getTime() + 24 * 3600 * 1000); // 자정 넘김
    const hrs = hoursFor(me.id, date); // 그날 근무 일정 (없음·휴무면 겹침 검사 없음)
    if (!hrs.off) {
      const ws = kstAt(date, hrs.start);
      let we = kstAt(date, hrs.end);
      if (we <= ws) we += 86400000;
      if (start < we && end > ws) return show(`근무 일정 시간(${tmLabel(hrs.start)} ~ ${tmLabel(hrs.end)})과 겹칩니다. 근무 일정 밖에서만 신청할 수 있습니다.`, 'err');
    }
    const btn = e.submitter || e.target.querySelector('[type=submit]'); btn.disabled = true;
    const { error } = await sb.rpc('request_overtime', {
      p_start: start.toISOString(), p_end: end.toISOString(), p_reason: $(`${p}-reason`).value.trim(),
    });
    btn.disabled = false;
    if (error) return show(errMsg(error), 'err');
    show(`초과근무를 신청했습니다 (${date} ${hm(start)}~${hm(end)}, ${fmtDur(end - start)}). 매니저·슈퍼바이저의 승인을 기다려 주세요.`, 'ok');
    $(`${p}-reason`).value = '';
    $('ot-month').value = date.slice(0, 7);
    loadMyOvertime();
    if (p === 's-ot') loadHome(); // 홈의 최근 신청 목록도 새로
  }
  $('ot-form').addEventListener('submit', (e) => submitOt(e, 'ot', showOtMsg));
  $('s-ot-form').addEventListener('submit', (e) => submitOt(e, 's-ot', (text, kind) => {
    const el = $('s-ot-msg');
    el.textContent = text; el.className = `msg ${kind || ''}`; el.hidden = !text;
  }));

  let myOtRows = [];
  async function loadMyOvertime() {
    if (!me || !$('ot-month').value) return;
    const [from, to] = monthRange($('ot-month').value);
    const [ot, att] = await Promise.all([
      sb.from('overtime_requests').select('*').eq('user_id', me.id)
        .gte('work_date', from).lte('work_date', to)
        .order('work_date', { ascending: false }).order('start_at', { ascending: false }),
      sb.from('attendance').select('user_id, clock_in, clock_out, work_date').eq('user_id', me.id)
        .gte('work_date', from).lte('work_date', shiftDate(to, 1)),
    ]);
    const tbody = $('my-ot');
    const error = ot.error || att.error;
    if (error) { tbody.innerHTML = `<tr><td colspan="8" class="empty">${esc(errMsg(error))}</td></tr>`; return; }
    myOtRows = ot.data;
    if (!myOtRows.length) { tbody.innerHTML = '<tr><td colspan="8" class="empty">신청 내역이 없습니다.</td></tr>'; return; }
    tbody.innerHTML = myOtRows.map((q) => {
      const rec = recognizedOtMs(q, att.data);
      return `
      <tr>
        <td>${dateLabel(q.work_date)}</td>
        <td>${otTimeLabel(q)} <span class="dist">${fmtDur(new Date(q.end_at) - new Date(q.start_at))}</span></td>
        <td>${q.is_after ? '사후' : '사전'}</td>
        <td class="note">${esc(q.reason)}</td>
        <td>${otStatusTag(q.status)}</td>
        <td>${q.status === 'approved' ? fmtDur(rec) : '-'}</td>
        <td class="note">${esc(q.review_note || '')}</td>
        <td>${q.status === 'pending' ? `<button class="btn small" data-ot-cancel="${q.id}">취소</button>` : ''}</td>
      </tr>`;
    }).join('');
  }

  $('my-ot').addEventListener('click', async (e) => {
    const id = e.target.closest('[data-ot-cancel]')?.dataset.otCancel;
    if (!id || !await uiConfirm('이 초과근무 신청을 취소하시겠습니까?')) return;
    const { error } = await sb.rpc('cancel_overtime', { p_id: Number(id) });
    if (error) return uiAlert(errMsg(error));
    loadMyOvertime();
  });

  // ※ 직원 본인의 비밀번호 변경 기능은 없음 (매니저가 직원 관리 → [비밀번호 초기화]로만 변경)

  // ---------------------------------------------------------------
  //  관리자
  // ---------------------------------------------------------------
  let adminReady = false;
  let adminLoaded = false; // 관리자 화면 데이터를 한 번이라도 불러왔는지 (로그인할 때마다 초기화)
  let otLoaded = false;    // 초과근무 승인 목록을 한 번이라도 불러왔는지

  const branchName = (id) => branches.find((b) => b.id === id)?.name || '미지정';

  // 점포 select 옵션. includeAll: '전체'/'미지정' 포함(필터용), onlyActive: 사용 중 점포만(+ 현재값)
  //  권역 매니저는 담당 점포만, '점포 미지정'은 없음 (미지정 직원은 총괄만 관리)
  function branchOptions({ includeAll = false, current = null, onlyActive = false } = {}) {
    let html = includeAll ? (isRegion() ? '<option value="">전체 (담당 점포)</option>' : '<option value="">전체 점포</option><option value="none">점포 미지정</option>')
      : (isRegion() ? '' : '<option value="">(미지정)</option>');
    scopeBranches().forEach((b) => {
      if (onlyActive && !b.is_active && b.id !== current) return;
      html += `<option value="${b.id}" ${b.id === current ? 'selected' : ''}>${esc(b.name)}${b.is_active ? '' : ' (미사용)'}</option>`;
    });
    return html;
  }

  async function loadBranches() {
    const { data, error } = await sb.from('branches').select('*').order('name');
    if (error) { uiAlert(errMsg(error)); return; }
    branches = data;
    fillQrSel();
    await loadJobGroups();
    ['p-branch', 'd-branch', 'o-branch', 's-branch', 'r-branch'].forEach((id) => {
      const cur = $(id).value;
      $(id).innerHTML = branchOptions({ includeAll: true });
      $(id).value = cur;
    });
    // 점포 관리자는 담당 점포로 고정
    if (isManager()) {
      ['p-branch', 'd-branch', 'o-branch'].forEach((id) => {
        $(id).value = String(me.branch_id);
        $(id).disabled = true;
      });
    }
  }

  // ---- 직원 분류(근무조/직무): 모든 점포 공통 목록 ----
  let jobGroups = [];
  async function loadJobGroups() {
    if (!FEATURE_JOB_GROUPS) { jobGroups = []; return; }
    const { data, error } = await sb.from('job_groups').select('*').order('sort').order('name');
    if (error) return;
    jobGroups = data;
    ['p-job', 'd-job', 'o-job', 's-job'].forEach((id) => {
      const el = $(id); if (!el) return;
      const cur = el.value;
      el.innerHTML = `<option value="">전체</option><option value="none">미지정</option>${jobGroups.map((g) => `<option value="${g.id}">${esc(g.name)}</option>`).join('')}`;
      el.value = [...el.options].some((o) => o.value === cur) ? cur : '';
    });
    const na = $('na-job');
    if (na) { const cur = na.value; na.innerHTML = jobOptions(null); na.value = cur; }
  }
  const jobName = (id) => jobGroups.find((g) => g.id === id)?.name || '';
  // 매니저 직접 관리 직원인지 (MGR_DIRECT_MODE)
  const isDirect = (s) => (MGR_DIRECT_MODE === 'position' ? s.position === 'store' && !s.is_admin && !s.is_region_manager && !s.is_branch_manager
    : MGR_DIRECT_MODE === 'staff' ? !!s.mgr_direct
    : MGR_DIRECT_MODE === 'group' ? !!jobGroups.find((g) => g.id === s.job_group_id)?.mgr_direct : false);
  const jobOptions = (cur) => `<option value="">(미지정)</option>${jobGroups.map((g) => `<option value="${g.id}" ${g.id === cur ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}`;
  // 분류 필터: '' 전체, 'none' 미지정, 그 외 id
  const matchJob = (jobId, f) => (!f ? true : f === 'none' ? jobId == null : String(jobId) === f);
  // 출퇴근 기록의 분류 (그때 저장된 값, 없으면 직원의 현재 분류)
  const recJob = (r) => (r.job_group_id !== undefined && r.job_group_id !== null ? r.job_group_id : staff.find((s) => s.id === r.user_id)?.job_group_id ?? null);

  function renderJobGroups() {
    if (!FEATURE_JOB_GROUPS) return;
    // 분류 목록은 모든 점포 공통 → 만들기·이름 바꾸기·삭제는 총괄 매니저만 (권역 매니저는 보기만, 직원에게 지정은 가능)
    $('job-form').hidden = !isHQ();
    $('job-list').innerHTML = jobGroups.map((g) => {
      const n = staff.filter((s) => s.job_group_id === g.id && !s.deleted_at && isWorker(s)).length;
      const dir = MGR_DIRECT_MODE === 'group'
        ? (isHQ() ? `<button type="button" class="dir-toggle${g.mgr_direct ? ' on' : ''}" data-job-direct title="누르면 관리 담당이 바뀝니다">${g.mgr_direct ? '매니저 직접 관리' : '슈퍼바이저 관리'}</button>`
          : `<span class="dir-toggle${g.mgr_direct ? ' on' : ''}">${g.mgr_direct ? '매니저 직접 관리' : '슈퍼바이저 관리'}</span>`) : '';
      return `<span class="job-chip" data-id="${g.id}">${esc(g.name)} <span class="muted small">${n}명</span>${dir}${isHQ() ? `
        <button type="button" class="sh-x" data-job-rename title="이름 바꾸기" aria-label="이름 바꾸기">✎</button>
        <button type="button" class="sh-x" data-job-del title="삭제" aria-label="삭제">✕</button>` : ''}</span>`;
    }).join('') || `<span class="muted small">${isHQ() ? '아직 분류가 없습니다. 오른쪽에 이름을 입력해 추가하세요.' : '아직 분류가 없습니다. 분류는 총괄 매니저가 만듭니다.'}</span>`;
  }
  $('job-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('job-name').value.trim();
    if (!name) return;
    const { error } = await sb.from('job_groups').insert({ name, sort: jobGroups.length + 1 });
    if (error) return uiAlert(/duplicate|unique/i.test(error.message) ? '같은 이름의 분류가 이미 있습니다.' : errMsg(error));
    $('job-name').value = '';
    await loadJobGroups();
    renderJobGroups(); renderStaff();
  });
  $('job-list').addEventListener('click', async (e) => {
    const chip = e.target.closest('.job-chip');
    if (!chip) return;
    const g = jobGroups.find((x) => x.id === Number(chip.dataset.id));
    if (!g) return;
    if (e.target.matches('[data-job-direct]')) {
      const to = !g.mgr_direct;
      if (!await uiConfirm(`'${g.name}' 분류 직원을 ${to ? '매니저가 직접 관리할까요?\n슈퍼바이저 화면에서는 이 분류 직원이 보이지 않게 됩니다.' : '다시 슈퍼바이저가 관리할까요?'}`)) return;
      const { error } = await sb.from('job_groups').update({ mgr_direct: to }).eq('id', g.id);
      if (error) return uiAlert(errMsg(error));
    } else if (e.target.matches('[data-job-rename]')) {
      const name = await uiPrompt('분류 이름을 바꿉니다.', g.name);
      if (name === null || !name.trim() || name.trim() === g.name) return;
      const { error } = await sb.from('job_groups').update({ name: name.trim() }).eq('id', g.id);
      if (error) return uiAlert(/duplicate|unique/i.test(error.message) ? '같은 이름의 분류가 이미 있습니다.' : errMsg(error));
    } else if (e.target.matches('[data-job-del]')) {
      const n = staff.filter((s) => s.job_group_id === g.id && !s.deleted_at).length;
      if (!await uiConfirm(`'${g.name}' 분류를 삭제할까요?${n ? `\n이 분류의 직원 ${n}명은 '미지정'이 됩니다.` : ''}\n과거 출퇴근 기록의 분류 표시도 비워집니다.`)) return;
      const { error } = await sb.from('job_groups').delete().eq('id', g.id);
      if (error) return uiAlert(errMsg(error));
      await loadStaff();
    } else return;
    await loadJobGroups();
    renderJobGroups(); renderStaff();
  });

  // ---- 지원 근무 등록·목록 (매니저, 직원 관리) ----
  // 직원 목록·기록 옆에 붙는 '지원' 표시 (오늘 이후 예정·진행 중만)
  function supportTags(uid) {
    const today = ymd(new Date());
    return supports.filter((s) => s.user_id === uid && s.end_date >= today)
      .map((s) => `<span class="tag-support" title="${esc(s.note || '')}">${supportLabel(s)} ${esc(s.to_branch?.name || '')} 지원</span>`).join('');
  }
  function spMsg(text, kind) { const el = $('sp-msg'); el.textContent = text; el.className = `msg ${kind || ''}`; el.hidden = !text; }
  // 등록 양식 (2026-12-04 사용자): 원소속 점포 → 그 점포 직원 체크 목록(전체 선택·이름 검색) → 지원 점포·기간 → 여러 명 한 번에 등록
  const spPicked = new Set();
  const spCandidates = () => staff.filter((s) => !s.deleted_at && isWorker(s) && isActive(s.id) && (!isRegion() || myScope.has(s.branch_id))); // 권역: 담당 점포 소속 직원만
  const spOverlap = (uid) => {
    const st = $('sp-start').value; const en = $('sp-end').value;
    return st && en ? supports.find((s) => s.user_id === uid && s.start_date <= en && s.end_date >= st) || null : null;
  };
  // 2026-12-04 사용자: 체크 목록 대신 이름 검색 → 골라서 추가(칩), ✕로 빼기
  function renderSpPeople() {
    const fb = Number($('sp-from').value) || null;
    $('sp-q').disabled = !fb;
    $('sp-q').placeholder = fb ? '이름 검색' : '점포를 먼저 선택';
    [...spPicked].forEach((id) => { if (spOverlap(id)) spPicked.delete(id); }); // 기간을 바꿔 겹치게 되면 뺌
    const names = [...spPicked].map((id) => staff.find((s) => s.id === id)).filter(Boolean);
    $('sp-chips').innerHTML = names.map((s) => `<span class="sp-chip">${esc(s.name)}<button type="button" data-sp-rm="${s.id}" aria-label="${esc(s.name)} 빼기">✕</button></span>`).join('')
      || '';
    $('sp-cnt').textContent = spPicked.size ? `${spPicked.size}명` : '';
    renderSpResults();
  }
  let spAct = 0;
  function spMatches() {
    const fb = Number($('sp-from').value) || null;
    const q = $('sp-q').value.trim().toLowerCase();
    if (!fb || !q) return null;
    return spCandidates().filter((s) => s.branch_id === fb && !spPicked.has(s.id) && (s.name.toLowerCase().includes(q) || (s.email || '').split('@')[0].toLowerCase().includes(q)))
      .sort((a, b) => a.name.localeCompare(b.name, 'ko')).slice(0, 20);
  }
  function renderSpResults() {
    const box = $('sp-results'); const list = spMatches();
    if (!list) { box.hidden = true; box.innerHTML = ''; return; }
    spAct = Math.min(spAct, Math.max(list.length - 1, 0));
    box.innerHTML = list.map((s, i) => {
      const ov = spOverlap(s.id);
      return `<button type="button" class="sp-res${ov ? ' dis' : ''}${i === spAct ? ' act' : ''}" data-sp-add="${s.id}" ${ov ? 'disabled' : ''}><b>${esc(s.name)}</b><small>${ov ? `${supportLabel(ov)} ${esc(ov.to_branch?.name || '')} 지원 중` : esc((s.email || '').split('@')[0])}</small></button>`;
    }).join('') || '<div class="sp-res-empty">검색 결과가 없습니다.</div>';
    box.hidden = false;
  }
  function spAdd(id) {
    if (!id || spOverlap(id)) return;
    spPicked.add(id); $('sp-q').value = ''; spAct = 0;
    renderSpPeople(); $('sp-q').focus();
  }
  function renderSupports() {
    const today = ymd(new Date());
    const curF = $('sp-from').value;
    const cand = spCandidates();
    const fromList = branches.filter((b) => cand.some((s) => s.branch_id === b.id));
    $('sp-from').innerHTML = '<option value="">점포 선택</option>' + fromList.map((b) => `<option value="${b.id}">${esc(b.name)} (${cand.filter((s) => s.branch_id === b.id).length}명)</option>`).join('');
    $('sp-from').value = fromList.some((b) => String(b.id) === curF) ? curF : '';
    const curB = $('sp-branch').value;
    $('sp-branch').innerHTML = '<option value="">점포 선택</option>' + branches.filter((b) => b.is_active && String(b.id) !== $('sp-from').value).map((b) => `<option value="${b.id}">${esc(b.name)}</option>`).join('');
    $('sp-branch').value = [...$('sp-branch').options].some((o) => o.value === curB) ? curB : '';
    if (!$('sp-start').value) { $('sp-start').value = today; $('sp-end').value = today; }
    // 근무 형태 (2026-12-04 사용자 미리보기): 고르면 지원 기간 일정도 같이 넣음. '그대로'면 일정은 근무표에서 따로
    const curS = $('sp-shift').value;
    $('sp-shift').innerHTML = '<option value="">일정 그대로</option>' + shiftTypes.filter((t) => !t.is_off).map((t) => `<option value="${t.id}">${esc(t.name)} ${tmLabel(t.start_time)}–${tmLabel(t.end_time)}</option>`).join('');
    $('sp-shift').value = [...$('sp-shift').options].some((o) => o.value === curS) ? curS : '';
    if (!shiftTypes.length) loadShiftTypes().then(() => { if (shiftTypes.length) renderSupports(); });
    renderSpPeople();
    const since = shiftDate(today, -7);
    const rows = supports.filter((s) => s.end_date >= since);
    kpiFill('sp-list', [['진행 중', `${rows.filter((s) => s.start_date <= today && s.end_date >= today).length}건`, 'main'], ['예정', `${rows.filter((s) => s.start_date > today).length}건`], ['종료', `${rows.filter((s) => s.end_date < today).length}건`]]);
    $('sp-list').innerHTML = rows.map((s) => {
      const st = s.end_date < today ? '<span class="st st-cancelled">종료</span>' : s.start_date <= today ? '<span class="st st-approved">진행 중</span>' : '<span class="st st-pending">예정</span>';
      return `<tr data-id="${s.id}" class="${s.end_date < today ? 'zero' : ''}">
        <td>${supportLabel(s)}</td>
        <td>${avName(s.person?.name)}</td>
        <td>${esc(s.from_branch?.name || '미지정')} → <b>${esc(s.to_branch?.name || '')}</b></td>
        <td class="note">${esc(s.note || '')}</td>
        <td>${st}</td>
        <td class="actions"><button class="btn small danger-outline" data-sp-del>${s.start_date > today ? '취소' : '삭제'}</button></td>
      </tr>`;
    }).join('') || '<tr><td colspan="6" class="empty">등록된 지원 근무가 없습니다.</td></tr>';
  }
  $('sp-start').addEventListener('change', () => { if ($('sp-end').value < $('sp-start').value) $('sp-end').value = $('sp-start').value; renderSpPeople(); });
  $('sp-end').addEventListener('change', renderSpPeople);
  $('sp-from').addEventListener('change', () => { spPicked.clear(); $('sp-q').value = ''; renderSupports(); });
  $('sp-q').addEventListener('input', () => { spAct = 0; renderSpResults(); });
  $('sp-q').addEventListener('focus', renderSpResults);
  $('sp-q').addEventListener('keydown', (e) => {
    const list = spMatches(); if (!list) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); spAct = Math.max(0, Math.min(list.length - 1, spAct + (e.key === 'ArrowDown' ? 1 : -1))); renderSpResults(); }
    else if (e.key === 'Enter') { e.preventDefault(); const s = list[spAct]; if (s) spAdd(s.id); } // Enter는 등록이 아니라 검색 결과 추가
    else if (e.key === 'Escape') { $('sp-results').hidden = true; }
  });
  $('sp-results').addEventListener('mousedown', (e) => e.preventDefault()); // 누르는 동안 검색칸 포커스 유지
  $('sp-results').addEventListener('click', (e) => { const b = e.target.closest('[data-sp-add]'); if (b) spAdd(b.dataset.spAdd); });
  $('sp-q').addEventListener('blur', () => setTimeout(() => { $('sp-results').hidden = true; }, 100));
  $('sp-chips').addEventListener('click', (e) => { const b = e.target.closest('[data-sp-rm]'); if (b) { spPicked.delete(b.dataset.spRm); renderSpPeople(); } });
  $('sp-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const to = Number($('sp-branch').value);
    const st = $('sp-start').value; const en = $('sp-end').value;
    const note = $('sp-note').value.trim() || null;
    if (!$('sp-from').value) return spMsg('원소속 점포를 고르세요.', 'err');
    if (!spPicked.size) return spMsg('지원 보낼 직원을 검색해서 추가하세요.', 'err');
    if (!to) return spMsg('지원 점포를 고르세요.', 'err');
    if (en < st) return spMsg('종료일이 시작일보다 빠릅니다.', 'err');
    const ids = [...spPicked].filter((id) => !spOverlap(id));
    if (!ids.length) return spMsg('추가한 직원 모두 같은 기간에 이미 지원 근무가 있습니다.', 'err');
    const rows = ids.map((user_id) => ({ user_id, to_branch_id: to, start_date: st, end_date: en, note }));
    const btn = e.submitter || e.target.querySelector('[type=submit]'); btn.disabled = true;
    const { error } = await sb.from('support_assignments').insert(rows);
    btn.disabled = false;
    if (error) return spMsg(errMsg(error), 'err');
    const names = ids.map((id) => staff.find((s) => s.id === id)?.name || '');
    // 근무 형태를 골랐으면 지원 기간 매일 일정도 넣음 (기존 일정은 덮어씀)
    const t = shiftTypes.find((x) => String(x.id) === $('sp-shift').value);
    let schNote = '';
    if (t) {
      const items = [];
      for (let d = st; d <= en; d = shiftDate(d, 1)) ids.forEach((uid) => items.push(schItem(uid, d, t)));
      try { const r = await schSave(items); schNote = r.errors.length ? ` 근무 일정은 ${r.errors.length}칸 저장하지 못했습니다(${r.errors[0].error}).` : ` 근무 일정도 '${t.name}'(으)로 넣었습니다.`; }
      catch (err) { schNote = ` 근무 일정은 저장하지 못했습니다(${errMsg(err)}).`; }
    }
    spMsg(`${names.length === 1 ? `${names[0]}님을` : `${names.slice(0, 3).join(', ')}${names.length > 3 ? ` 외 ${names.length - 3}명` : ''} (${names.length}명)을`} ${branchName(to)}에 ${st === en ? dateLabel(st) : `${dateLabel(st)}~${dateLabel(en)}`} 지원 근무로 등록했습니다.${schNote}`, schNote.includes('못했') ? 'err' : 'ok');
    spPicked.clear();
    $('sp-note').value = '';
    await loadSupports();
    renderSupports(); renderStaff();
  });
  $('sp-list').addEventListener('click', async (e) => {
    if (!e.target.matches('[data-sp-del]')) return;
    const s = supports.find((x) => x.id === Number(e.target.closest('tr').dataset.id));
    if (!s) return;
    const today = ymd(new Date());
    const msg = s.start_date > today
      ? `${s.person?.name}님의 ${s.to_branch?.name} 지원 근무(${supportLabel(s)})를 취소할까요?`
      : `${s.person?.name}님의 ${s.to_branch?.name} 지원 근무(${supportLabel(s)}) 등록을 삭제할까요?\n이미 남은 출퇴근 기록은 그대로 ${s.to_branch?.name} 기록으로 유지됩니다.`;
    if (!await uiConfirm(msg)) return;
    const { error } = await sb.from('support_assignments').delete().eq('id', s.id);
    if (error) return uiAlert(errMsg(error));
    spMsg('');
    await loadSupports();
    renderSupports(); renderStaff();
  });

  async function loadStaff() {
    const { data, error } = await fetchAll(() => sb.from('profiles').select('*').order('name').order('id'));
    if (error) { uiAlert(errMsg(error)); return; }
    staff = data;
    fillUserSelects();
    if (isMgr()) updateRetiredBadge();
    if (isHQ()) loadMgrBranches(); // 권역 매니저별 담당 점포 (직원 목록 표시용)
  }

  // ---- 권역 매니저 담당 점포 (총괄 매니저가 지정) ----
  let mgrBranches = new Map(); // user_id -> Set(branch_id)
  async function loadMgrBranches() {
    const { data, error } = await sb.from('manager_branches').select('user_id, branch_id');
    if (error) return;
    mgrBranches = new Map();
    data.forEach((r) => { if (!mgrBranches.has(r.user_id)) mgrBranches.set(r.user_id, new Set()); mgrBranches.get(r.user_id).add(Number(r.branch_id)); });
    if (!$('sub-staff').hidden) renderStaff();
  }
  // 직원 추가 화면: 권한을 '권역 매니저'로 고르면 담당 점포를 바로 고를 수 있음 (등록과 함께 저장)
  let naMb = new Set();
  function updateNaMb() {
    const region = $('na-role').value === 'region';
    $('na-mb').hidden = !region;
    $('na-mb-btn').textContent = naMb.size ? `담당 점포 ${naMb.size}곳 선택됨 · 변경` : '담당 점포 선택';
    const names = branches.filter((b) => naMb.has(b.id)).map((b) => b.name);
    $('na-mb-names').textContent = names.length ? (names.length > 6 ? `${names.slice(0, 6).join(', ')} 외 ${names.length - 6}곳` : names.join(', ')) : '아직 선택하지 않음';
  }
  $('na-role').addEventListener('change', updateNaMb);
  $('na-mb-btn').addEventListener('click', () => openMgrBranches({ id: null, name: $('na-name').value.trim() || '새 권역 매니저', pending: true }));

  let mbUser = null;
  function openMgrBranches(s) {
    mbUser = s;
    const cur = s.pending ? naMb : (mgrBranches.get(s.id) || new Set());
    $('mb-title').textContent = `${s.name} · 담당 점포 지정`;
    $('mb-list').innerHTML = branches.filter((b) => b.is_active || cur.has(b.id)).map((b) =>
      `<label class="mb-item"><input type="checkbox" value="${b.id}" ${cur.has(b.id) ? 'checked' : ''}> ${esc(b.name)}</label>`).join('')
      || '<p class="muted">등록된 점포가 없습니다.</p>';
    $('mb-search').value = '';
    mbCount();
    $('mb-dialog').showModal();
  }
  const mbCount = () => { $('mb-count').textContent = `${$('mb-list').querySelectorAll('input:checked').length}곳 선택`; };
  $('mb-list').addEventListener('change', mbCount);
  $('mb-search').addEventListener('input', () => {
    const q = $('mb-search').value.trim();
    $('mb-list').querySelectorAll('.mb-item').forEach((el) => { el.hidden = !!q && !el.textContent.includes(q); });
  });
  $('mb-all').addEventListener('click', () => { $('mb-list').querySelectorAll('.mb-item:not([hidden]) input').forEach((c) => { c.checked = true; }); mbCount(); });
  $('mb-none').addEventListener('click', () => { $('mb-list').querySelectorAll('.mb-item:not([hidden]) input').forEach((c) => { c.checked = false; }); mbCount(); });
  $('mb-cancel').addEventListener('click', () => $('mb-dialog').close());
  $('mb-save').addEventListener('click', async () => {
    if (!mbUser) return;
    const ids = [...$('mb-list').querySelectorAll('input:checked')].map((c) => Number(c.value));
    if (mbUser.pending) { naMb = new Set(ids); updateNaMb(); $('mb-dialog').close(); return; } // 직원 추가 전: 고른 것만 기억
    const btn = $('mb-save'); btn.disabled = true;
    const del = await sb.from('manager_branches').delete().eq('user_id', mbUser.id);
    const ins = !del.error && ids.length ? await sb.from('manager_branches').insert(ids.map((b) => ({ user_id: mbUser.id, branch_id: b }))) : { error: null };
    btn.disabled = false;
    if (del.error || ins.error) return uiAlert(errMsg(del.error || ins.error));
    $('mb-dialog').close();
    await loadMgrBranches();
    renderStaff();
  });

  // ---- 직원 계정 관리 (Edge Function 'manage-staff', 관리자 전용) ----
  async function staffApi(body) {
    const { data, error } = await sb.functions.invoke('manage-staff', { body });
    if (error) {
      let msg = error.message;
      try { const j = await error.context.json(); if (j?.error) msg = j.error; } catch (_) { /* ignore */ }
      throw new Error(msg);
    }
    if (data?.error) throw new Error(data.error);
    return data;
  }

  let authStatus = new Map(); // user_id -> { banned, last_sign_in_at, email }
  async function loadAuthStatus() {
    if (!isMgr()) { authStatus = new Map(); return; } // 계정 상태 조회는 총괄·권역 매니저 (권역은 담당 점포 직원만 받음)
    try {
      const d = await staffApi({ action: 'list' });
      authStatus = new Map(d.users.map((u) => [u.id, u]));
    } catch (e) {
      authStatus = new Map();
      if (e.message === '로그인이 필요합니다.') {
        // 다른 곳에서 세션이 끝난 경우: 다시 로그인하도록 안내
        await sb.auth.signOut({ scope: 'local' });
        me = null;
        showView('login');
        showError($('login-error'), '로그인이 만료되었습니다. 다시 로그인해 주세요.');
        return;
      }
      console.warn('계정 상태를 불러오지 못했습니다:', e.message);
    }
  }
  // 직원 id → 직원 (목록이 바뀌면 다시 만듦). 2026-12-07: 직원 수천 명이면 staff.find를 정렬·반복 안에서 부르는 게 수 초 걸림
  let staffIdx = new Map(); let staffIdxOf = null;
  const staffById = (id) => { if (staffIdxOf !== staff) { staffIdx = new Map(staff.map((s) => [s.id, s])); staffIdxOf = staff; } return staffIdx.get(id); };
  const isDeleted = (id) => !!staffById(id)?.deleted_at;
  // 사용 중인 직원인지 (삭제·비활성화 제외). 상태를 못 불러온 경우엔 비활성 여부는 사용 중으로 간주
  const isActive = (id) => !isDeleted(id) && !authStatus.get(id)?.banned;

  const loginIdOf = (email) => {
    const suffix = `@${CFG.EMAIL_DOMAIN}`;
    return email && CFG.EMAIL_DOMAIN && email.endsWith(suffix) ? email.slice(0, -suffix.length) : (email || '');
  };

  const matchBranch = (branchId, filter) =>
    !filter || (filter === 'none' ? branchId == null : String(branchId) === filter);

  // ---- 필터 (p: 개인별 근무현황, d: 일자별 근무현황 — 각각 따로 동작) ----
  const loaders = { p: () => loadPersonal(), d: () => loadDaily(), o: () => loadOvertimeAdmin() };

  // 점포 필터에 맞춰 직원 select 갱신
  function fillUserSelect(prefix) {
    const fb = $(`${prefix}-branch`).value;
    const sel = $(`${prefix}-user`);
    const cur = sel.value;
    const list = staff.filter((s) => matchBranch(s.branch_id, fb) && isWorker(s)); // 매니저는 출퇴근 대상 아님
    sel.innerHTML = '<option value="">전체</option>' +
      list.map((s) => `<option value="${s.id}">${esc(s.name)}${s.deleted_at ? ' (퇴사)' : ''}</option>`).join('');
    sel.value = list.some((s) => s.id === cur) ? cur : '';
  }
  function fillUserSelects() {
    fillUserSelect('p');
    fillUserSelect('d');
    fillUserSelect('o');
    $('edit-user').innerHTML = staff.filter((s) => !s.deleted_at && isWorker(s) && !(noSelf() && s.id === me.id)).map((s) =>
      `<option value="${s.id}">${esc(s.name)} (${esc(branchName(s.branch_id))})</option>`).join('');
  }

  // 월 선택 → 그 달 1일 ~ 말일로 기간 설정
  function setMonth(prefix, ym) {
    const [from, to] = monthRange(ym);
    $(`${prefix}-month`).value = ym;
    $(`${prefix}-from`).value = from;
    $(`${prefix}-to`).value = to;
  }

  // 이름 검색 (개인별 p · 일자별 d · 초과근무 o): 이름 일부만 입력해도 됨, 엑셀 다운로드에도 반영
  const nameQ = (prefix) => ($(`${prefix}-search`)?.value || '').trim().toLowerCase();
  const nameHit = (prefix, name) => { const q = nameQ(prefix); return !q || String(name || '').toLowerCase().includes(q); };
  const searchTimers = {};
  // 분류 필터 (개인별은 이미 불러온 기록에서 다시 계산, 일자별·초과근무는 다시 조회)
  ['p', 'd', 'o'].forEach((prefix) => {
    $(`${prefix}-job`).addEventListener('change', () => {
      if (prefix === 'p') { renderStaffSummary(); applyDaily(false); }
      else if (prefix === 'd') applyDaily(false);
      else loadOvertimeAdmin(true);
    });
  });
  const jobHit = (prefix, jobId) => matchJob(jobId ?? null, $(`${prefix}-job`)?.value || '');

  ['p', 'd', 'o'].forEach((prefix) => {
    $(`${prefix}-search`).addEventListener('input', () => {
      clearTimeout(searchTimers[prefix]);
      searchTimers[prefix] = setTimeout(() => {
        if (prefix === 'p') { renderStaffSummary(); applyDaily(false); }
        else if (prefix === 'd') applyDaily(false);
        else loadOvertimeAdmin(true);
      }, 300);
    });
  });

  $('o-status').addEventListener('change', () => loadOvertimeAdmin());
  ['p', 'd', 'o'].forEach((prefix) => {
    $(`${prefix}-branch`).addEventListener('change', () => {
      if (prefix !== 'o' && isHQ() && $(`${prefix}-branch`).value) localStorage.setItem(PICK_KEY, $(`${prefix}-branch`).value);
      fillUserSelect(prefix); loaders[prefix]();
    });
    $(`${prefix}-user`).addEventListener('change', loaders[prefix]);
    $(`${prefix}-month`).addEventListener('change', () => {
      if (!$(`${prefix}-month`).value) return;
      setMonth(prefix, $(`${prefix}-month`).value);
      loaders[prefix]();
    });
    // 날짜를 직접 바꾸면 월 선택은 비움 (한 달 범위가 아닐 수 있으므로)
    [`${prefix}-from`, `${prefix}-to`].forEach((id) => $(id).addEventListener('change', () => { $(`${prefix}-month`).value = ''; }));
    $(`${prefix}-form`).addEventListener('submit', (e) => { e.preventDefault(); loaders[prefix](); });
  });

  // quiet: 표를 "불러오는 중"으로 비우지 않고 결과가 오면 바로 바꿈 (탭 전환용)
  // 지금 열려 있는 작은 탭의 데이터만 받음 (2026-12-07: 보지 않는 탭까지 미리 받지 않음 → 다른 탭은 열 때 받음)
  function reloadRecords(quiet = false) {
    const sub = document.querySelector('#admin-view .subtabs[data-for="admin"] .subtab.active')?.dataset.sub;
    if (sub === 'today') loadTodaySummary();
    if (sub === 'personal') loadWork(quiet);
    loadOtBadge();
  }

  // 점포·직원 목록: 접속할 때 한 번 미리 받아 두고 홈·근태 관리가 같이 씀 (fresh=true면 새로 받음)
  let baseP = null;
  let noticesP = null;
  // fresh: true = 항상 새로 받음 / 'soft' = 받은 지 5분이 지났을 때만 (탭 전환·홈 다시 열기 — 직원 수천 명이면 목록만 1MB 이상, 2026-12-07)
  let baseAt = 0;
  const BASE_TTL = 5 * 60 * 1000;
  function loadBase(fresh = false) {
    if (!baseP || fresh === true || (fresh === 'soft' && Date.now() - baseAt > BASE_TTL)) {
      baseAt = Date.now();
      baseP = Promise.all([loadBranches(), loadStaff()]);
    }
    return baseP;
  }
  function ensureAdminDefaults() {
    if (adminReady) return;
    const ym = ymd(new Date()).slice(0, 7);
    setMonth('p', ym);
    setMonth('d', ym);
    setMonth('o', ym);
    $('o-status').value = 'pending';
    adminReady = true;
  }
  async function initAdmin() {
    if (!isMgr() && !isManager()) return;
    ensureAdminDefaults();
    if (!adminLoaded) {
      // 처음 한 번: 점포·직원을 동시에 받아온 뒤 기록 조회 (느린 계정 상태는 기다리지 않음)
      await loadBase();
      fillUserSelects(); // 점포 이름이 들어간 선택 목록을 다시 채움
      defaultPick(); // 총괄: 마지막으로 본 점포(처음이면 첫 점포)로 시작
      adminLoaded = true;
      reloadRecords();
      loadAuthStatus().then(() => {
        // 비활성 직원이 있으면 오늘 현황·개인별 현황에서 빼도록 다시 그림
        if ([...authStatus.values()].some((u) => u.banned)) { loadTodaySummary(); if (workLoaded) renderStaffSummary(); }
      });
      return;
    }
    // 이후 탭 전환: 지금 화면은 그대로 두고, 뒤에서 조용히 최신 내용으로 바꿈
    loadBase('soft').then(() => reloadRecords(true));
  }

  // 오늘 점포별 현황
  async function loadTodaySummary() {
    const today = ymd(new Date());
    // 실제 기록만 보여 줌 (출근·근무 중·퇴근). '누가 와야 하는지'는 근무 일정이 없어서 판단하지 않음
    // 2026-12-07: 숫자는 서버가 점포별로 센 값(DB 38절 today_counts)만 받음 — 직원 수천 명이면 기록 통째로 받기가 1MB 넘음.
    //  출근자 명단(이름)은 접기란을 펼칠 때만 받음 (loadPresent)
    const { data: cnt, error } = await sb.rpc('today_counts');
    const tbody = $('today-summary');
    loadMissingOut(); // 퇴근 미기록 알림 (따로 조회)
    if (error) { tbody.innerHTML = `<tr><td colspan="4" class="empty">${esc(errMsg(error))}</td></tr>`; $('present-box').hidden = true; return; }
    const cMap = new Map((cnt || []).map((r) => [r.branch_id ?? null, { in: Number(r.n_in), working: Number(r.n_working), out: Number(r.n_out) }]));
    const groups = todayGroups();
    const total = { in: 0, working: 0, out: 0 };
    const stats = []; // 점포 카드용
    const rows = groups.map((g) => {
      const c = cMap.get(g.id) || { in: 0, working: 0, out: 0 }; // 기록된(근무한) 점포 기준
      if (!c.in && !g.active) return ''; // 안 쓰는 점포·점포 미지정은 기록이 있을 때만
      Object.keys(total).forEach((k) => { total[k] += c[k]; });
      stats.push({ g, c });
      return `<tr class="${c.in ? '' : 'zero'}"><td>${esc(g.name)}</td><td class="num">${c.in}</td><td class="num">${c.working}</td><td class="num">${c.out}</td></tr>`;
    }).join('');
    tbody.innerHTML = rows
      ? rows + `<tr class="total"><td>합계</td><td class="num">${total.in}</td><td class="num">${total.working}</td><td class="num">${total.out}</td></tr>`
      : `<tr><td colspan="4" class="empty">${isHQ() ? '등록된 점포가 없습니다. 관리자 메뉴 → 점포 관리에서 추가하세요.' : isRegion() ? '담당 점포가 없습니다. 총괄 매니저에게 담당 점포 지정을 요청하세요.' : '담당 점포가 없습니다.'}</td></tr>`;
    // 샤플형: 위쪽 숫자 카드 + 점포 카드
    if ($('today-kpi')) {
      todayByBranch = new Map(stats.map(({ g, c }) => [g.id, c]));
      if ($('bmaster')) branchMaster();
      $('kpi-in').textContent = total.in; $('kpi-working').textContent = total.working; $('kpi-out').textContent = total.out;
      if (presentBranch !== undefined && !stats.some(({ g, c }) => g.id === presentBranch && c.in)) presentBranch = undefined; // 고른 점포 기록이 없어졌으면 닫음
      $('today-cards').innerHTML = stats.length ? stats.map(({ g, c }) => `<div class="scard${c.in ? ' pick' : ' zero'}${c.in && g.id === presentBranch ? ' on' : ''}" data-bid="${g.id ?? 'none'}">
          <div class="scard-h"><span class="scard-ic"></span>${esc(g.name)}</div>
          <div class="scard-r"><i class="pdot p-in"></i>출근<b>${c.in}</b></div>
          <div class="scard-r"><i class="pdot p-work"></i>근무 중<b class="c-work">${c.working}</b></div>
          <div class="scard-r"><i class="pdot p-out"></i>퇴근<b>${c.out}</b></div>
        </div>`).join('') : `<p class="empty">${tbody.textContent}</p>`;
    }
    // 출근자 명단: 점포 카드를 눌렀을 때만 그 점포 명단을 받음 (새로고침해도 고른 점포 유지)
    if (!$('today-kpi')) presentBranch = undefined;
    showPresent(presentBranch === undefined ? null : { id: presentBranch, c: todayByBranch.get(presentBranch) });
  }
  let presentBranch; // 명단을 보는 점포 id (undefined = 안 봄, null = 점포 미지정)
  function showPresent(sel, scroll = false) {
    const box = $('present-box');
    if (!sel || !sel.c?.in) { box.hidden = true; box.open = false; $('present-list').innerHTML = ''; return; }
    const g = todayGroups().find((x) => x.id === sel.id);
    box.hidden = false; box.open = true;
    $('present-head').innerHTML = `출근자 명단 · ${esc(g?.name || '')} <b>${sel.c.in}명</b> <span class="muted">· 근무 중 ${sel.c.working} · 퇴근 ${sel.c.out}</span>`;
    loadPresent().then(() => { if (scroll) box.scrollIntoView({ behavior: 'smooth', block: 'start' }); });
  }
  $('today-cards').addEventListener('click', (e) => {
    const card = e.target.closest('.scard.pick'); if (!card) return;
    const id = card.dataset.bid === 'none' ? null : Number(card.dataset.bid);
    presentBranch = presentBranch === id ? undefined : id; // 같은 점포를 다시 누르면 닫음
    $('today-cards').querySelectorAll('.scard').forEach((el) => el.classList.toggle('on', el === card && presentBranch !== undefined));
    showPresent(presentBranch === undefined ? null : { id, c: todayByBranch.get(id) }, true);
  });
  // 권한 범위 안의 점포 묶음 (+ 점포 미지정)
  function todayGroups() {
    let groups = [...branches.map((b) => ({ id: b.id, name: b.name, active: b.is_active })), { id: null, name: '점포 미지정', active: false }];
    if (isManager()) groups = groups.filter((g) => g.id === me.branch_id); // 슈퍼바이저는 담당 점포만
    if (isRegion()) groups = groups.filter((g) => myScope.has(g.id));      // 권역 매니저는 담당 점포만
    return groups;
  }
  // 출근자 명단: 접기란을 펼칠 때 오늘 기록(이름)을 받아 그림
  let presentSeq = 0;
  async function loadPresent() {
    const seq = ++presentSeq;
    const today = ymd(new Date());
    if (!$('present-list').innerHTML.trim()) $('present-list').innerHTML = '<p class="muted small">불러오는 중...</p>';
    const bid = presentBranch;
    if (bid === undefined) return;
    const { data, error } = await fetchAll(() => { // 고른 점포 기록만
      const q = sb.from('attendance').select('id, user_id, branch_id, clock_in, clock_out, profile:profiles!attendance_user_id_fkey(name)').eq('work_date', today);
      return (bid === null ? q.is('branch_id', null) : q.eq('branch_id', bid)).order('clock_in');
    });
    if (seq !== presentSeq) return;
    if (error) { $('present-list').innerHTML = `<p class="muted small">${esc(errMsg(error))}</p>`; return; }
    const present = []; // [{ name, recs }]
    const total = { working: 0, out: 0 };
    todayGroups().forEach((g) => {
      const recs = data.filter((r) => (r.branch_id ?? null) === g.id);
      recs.forEach((r) => { if (r.clock_out) total.out += 1; else total.working += 1; });
      if (recs.length) present.push({ name: g.name, recs });
    });
    const AV = ['#3182f6', '#f04452', '#00b386', '#ff9f1a', '#8b5cf6', '#14b8c4'];
    const avColor = (n) => AV[[...n].reduce((a, ch) => a + ch.charCodeAt(0), 0) % AV.length];
    const pcard = (r, bname) => { const n = r.profile?.name || ''; const sup = supportOn(r.user_id, today) ? '(지원)' : '';
      return `<div class="pcard${r.clock_out ? ' done' : ''}"><span class="pav" style="background:${avColor(n || '?')}">${esc(n.slice(0, 1))}</span>
        <div class="pinfo"><b>${esc(n)}${sup}</b><span>${esc(bname)}</span></div>
        <span class="ptime">${hm(r.clock_in)}~${r.clock_out ? hm(r.clock_out) : ''}</span></div>`; };
    const allRecs = present.flatMap((g) => g.recs.map((r) => [r, g.name]));
    if ($('today-kpi')) { $('present-list').innerHTML = `<div class="kanban k3">
        <div class="kcol"><div class="khead"><span class="kpill k-in">출근</span><b>${allRecs.length}</b></div>${allRecs.map(([r, b]) => pcard(r, b)).join('')}</div>
        <div class="kcol"><div class="khead"><span class="kpill k-work">근무 중</span><b>${total.working}</b></div>${allRecs.filter(([r]) => !r.clock_out).map(([r, b]) => pcard(r, b)).join('')}</div>
        <div class="kcol"><div class="khead"><span class="kpill k-out">퇴근</span><b>${total.out}</b></div>${allRecs.filter(([r]) => r.clock_out).map(([r, b]) => pcard(r, b)).join('')}</div>
      </div>`; return; }
    $('present-list').innerHTML = present.map((g) => `<div class="fold-group">
        <div class="fold-branch">${esc(g.name)} <span class="muted">${g.recs.length}명</span></div>
        <div class="fold-names">${g.recs.map((r) => {
          const sup = supportOn(r.user_id, today) ? '(지원)' : '';
          return `<span class="name-chip${r.clock_out ? ' done' : ''}" title="${r.clock_out ? `출근 ${hm(r.clock_in)} · 퇴근 ${hm(r.clock_out)}` : `출근 ${hm(r.clock_in)} · 근무 중`}">${esc(r.profile?.name || '')}${sup} <span class="chip-time">${hm(r.clock_in)}${r.clock_out ? `~${hm(r.clock_out)}` : ''}</span></span>`;
        }).join('')}</div>
      </div>`).join('');
  }
  $('today-refresh').addEventListener('click', loadTodaySummary);
  $('present-box').addEventListener('toggle', () => { // 명단을 접으면 점포 선택도 풂
    if ($('present-box').open || presentBranch === undefined) return;
    presentBranch = undefined; $('present-box').hidden = true;
    $('today-cards').querySelectorAll('.scard.on').forEach((el) => el.classList.remove('on'));
  });

  // 퇴근 미기록: 최근 7일(오늘 제외) 출근만 있고 퇴근이 없는 기록 → 근무시간이 0으로 계산되므로 알림
  let missOutRows = [];
  async function loadMissingOut() {
    const today = ymd(new Date());
    const from = ymd(new Date(Date.now() - 7 * 864e5));
    const { data, error } = await sb.from('attendance')
      .select('id, user_id, branch_id, work_date, clock_in, clock_out, note, profile:profiles!attendance_user_id_fkey(name)')
      .is('clock_out', null).gte('work_date', from).lt('work_date', today).order('work_date', { ascending: false }).limit(500);
    missOutRows = error ? [] : (isManager() ? data.filter((r) => r.branch_id === me.branch_id) : data);
    $('missout-box').hidden = !missOutRows.length;
    if ($('kpi-miss')) $('kpi-miss').textContent = missOutRows.length;
    $('missout-head').innerHTML = `⚠ 퇴근 미기록 <b>${missOutRows.length}건</b> <span class="muted">· 최근 7일, 오늘 제외</span>`;
    $('missout-list').innerHTML = missOutRows.map((r) => `<tr>
        <td>${esc(dateLabel(r.work_date))}</td><td>${esc(branchName(r.branch_id))}</td><td>${esc(r.profile?.name || '')}</td><td>${hm(r.clock_in)}</td>
        <td class="actions">${noSelf() && r.user_id === me.id ? '<span class="muted small">매니저 처리</span>' : `<button type="button" class="btn small" data-missout="${r.id}">퇴근 입력</button>`}</td>
      </tr>`).join('');
    labelTable($('missout-list').closest('table'));
  }
  $('missout-list').addEventListener('click', (e) => {
    const id = e.target.closest('[data-missout]')?.dataset.missout;
    if (id) openEdit(missOutRows.find((r) => String(r.id) === id)); // 기존 기록 수정 창 재사용 (저장하면 현황이 다시 그려짐)
  });

  // ---- 홈 (총괄·권역 매니저·슈퍼바이저): 권한 범위 안의 오늘 출퇴근·이번 주 일정·초과근무 대기·공지 ----
  const inScope = (bid) => (isHQ() ? true : isRegion() ? myScope.has(bid) : bid === me.branch_id);
  const HAV = ['#3182f6', '#f04452', '#00b386', '#ff9f1a', '#8b5cf6', '#14b8c4'];
  const havColor = (n) => HAV[[...(n || '?')].reduce((a, ch) => a + ch.charCodeAt(0), 0) % HAV.length];
  let homeOt = [];
  let homeFix = [];
  let homeSeq = 0;
  let homeOnce = false; // 처음 홈은 접속할 때 미리 받은 점포·직원 목록을 그대로 씀
  async function loadHome() {
    if (!me) return;
    const seq = ++homeSeq;
    $('h-greet').textContent = `${me.name}님, 반가워요!`;
    const staffHome = !isMgr() && !isManager(); // 일반 사용자
    $('hgrid').hidden = staffHome;
    $('sgrid').hidden = !staffHome;
    if (staffHome) return loadStaffHome(seq);
    const today = ymd(new Date());
    const from7 = ymd(new Date(Date.now() - 7 * 864e5));
    // 홈 숫자 조회와 점포·직원 목록을 한꺼번에 보냄 (개인별·일자별 한 달 치 기록은 그 메뉴를 열 때 받음)
    const baseReady = homeOnce ? loadBase('soft') : loadBase();
    homeOnce = true;
    const qP = Promise.all([
      // 오늘 출근 숫자는 서버가 점포별로 센 값만, 얼굴은 근무 중인 사람 몇 명만 (2026-12-07, 직원 수천 명 대비)
      Promise.all([sb.rpc('today_counts'),
        sb.from('attendance').select('id, user_id, branch_id, profile:profiles!attendance_user_id_fkey(name)').eq('work_date', today).is('clock_out', null).order('clock_in').limit(50)]),
      sb.from('attendance').select('id, branch_id').is('clock_out', null).gte('work_date', from7).lt('work_date', today).limit(500),
      sb.from('overtime_requests').select('*, branch:branches!overtime_requests_branch_id_fkey(name), profile:profiles!overtime_requests_user_id_fkey(name)')
        .eq('status', 'pending').order('work_date', { ascending: false }).order('start_at').limit(200),
      isManager() ? sb.from('attendance').select('clock_in, clock_out').eq('user_id', me.id).eq('work_date', today).maybeSingle() : Promise.resolve({ data: null }),
      sb.from('attendance_fix_requests').select('*, branch:branches!attendance_fix_requests_branch_id_fkey(name), profile:profiles!attendance_fix_requests_user_id_fkey(name)')
        .eq('status', 'pending').order('work_date', { ascending: false }).limit(200),
    ]);
    const [[[cnt, wk], miss, ot, mine, fix]] = await Promise.all([qP, baseReady]);
    if (seq !== homeSeq) return;
    const scoped = scopeBranches().filter((b) => (isManager() ? b.id === me.branch_id : true));
    $('h-scope').textContent = isHQ() ? `총괄 매니저 · 전체 점포 ${branches.filter((b) => b.is_active).length}곳`
      : isRegion() ? `관리 점포 ${scoped.length}개` // 점포 이름은 띄우지 않음 (2026-12-03 사용자)
        : `${me.branch?.name || ''} 슈퍼바이저`;
    // 오늘 출퇴근
    const cs = (cnt.data || []).filter((r) => inScope(r.branch_id));
    const nIn = cs.reduce((a, r) => a + Number(r.n_in), 0);
    const nWork = cs.reduce((a, r) => a + Number(r.n_working), 0);
    const working = (wk.data || []).filter((r) => inScope(r.branch_id));
    $('h-in').textContent = nIn;
    $('h-working').textContent = nWork;
    $('h-out').textContent = nIn - nWork;
    $('h-miss').textContent = (miss.data || []).filter((r) => inScope(r.branch_id)).length;
    $('h-avs').innerHTML = working.slice(0, 5).map((r) => { const n = r.profile?.name || ''; return `<span style="background:${havColor(n)}" title="${esc(n)}">${esc(n.slice(0, 1))}</span>`; }).join('')
      + (nWork > 5 ? `<span class="more">+${nWork - Math.min(5, working.length)}</span>` : '');
    // 내 출퇴근 (슈퍼바이저만: 본인도 출퇴근 대상)
    $('h-me-card').hidden = !isManager();
    $('hgrid').classList.toggle('no-me', !isManager());
    if (isManager()) {
      const m = mine.data;
      $('h-me-in').textContent = m ? hm(m.clock_in) : '-';
      $('h-me-out').textContent = m?.clock_out ? hm(m.clock_out) : '-';
      $('h-me-st').textContent = !m ? '아직 출근 전입니다' : m.clock_out ? '오늘 근무를 마쳤습니다' : '근무 중입니다';
      $('h-me-st').className = `hme-st ${!m ? 'pre' : m.clock_out ? 'done' : 'on'}`;
      loadSupFix(); // 내 근태 수정 요청
    }
    // 초과근무 승인 대기 (본인 신청은 총괄이 처리하므로 슈퍼바이저·권역 매니저 화면에서는 버튼 없음)
    homeOt = (ot.data || []).filter((q) => inScope(q.branch_id));
    homeFix = (fix.error ? [] : fix.data || []).filter((f) => inScope(f.branch_id));
    $('ot-badge').hidden = !homeOt.length; $('ot-badge').textContent = homeOt.length ? String(homeOt.length) : ''; // 메뉴 배지도 같은 결과로 (따로 조회 안 함)
    // 초과근무 승인 대기 · 기록 수정 요청: 칸을 따로 두고 각각 바로 승인·반려 (2026-12-01)
    const hotRow = (k, x) => {
      const n = x.profile?.name || '';
      const self = noSelf() && x.user_id === me.id;
      const what = k === 'ot' ? `${dateLabel(x.work_date)} ${otTimeLabel(x)}` : `${dateLabel(x.work_date)} ${fixLabel(x)}`;
      return `<div class="hot" data-hot="${k}:${x.id}">
        <span class="pav" style="background:${havColor(n)}">${esc(n.slice(0, 1))}</span>
        <div class="hot-i"><b>${esc(n)}<small>${esc(x.branch?.name || '미지정')}</small></b><span>${what} · ${esc(x.reason || '')}</span></div>
        <div class="hot-b">${self ? '<span class="muted small">매니저 처리</span>' : '<button type="button" class="hbtn no" data-hot-no>반려</button><button type="button" class="hbtn ok" data-hot-ok>승인</button>'}</div>
      </div>`;
    };
    $('h-ot-n').textContent = homeOt.length ? `${homeOt.length}건` : '';
    $('h-ot-list').innerHTML = homeOt.slice(0, 3).map((q) => hotRow('ot', q)).join('')
      + (homeOt.length > 3 ? `<p class="hmore">외 ${homeOt.length - 3}건 더 보기 ›</p>` : '') || '<p class="hempty">대기 중인 신청이 없습니다.</p>';
    $('h-fix-n').textContent = homeFix.length ? `${homeFix.length}건` : '';
    $('h-fix-list').innerHTML = homeFix.slice(0, 3).map((f) => hotRow('fix', f)).join('')
      + (homeFix.length > 3 ? `<p class="hmore">외 ${homeFix.length - 3}건 더 보기 ›</p>` : '') || '<p class="hempty">대기 중인 요청이 없습니다.</p>';
    // 이번 주 일정 (월~일): 지원 근무
    const base = new Date(`${today}T12:00:00+09:00`);
    const dow = (base.getUTCDay() + 6) % 7; // 월=0
    const days = [...Array(7)].map((_, i) => shiftDate(today, i - dow));
    const WD = ['월', '화', '수', '목', '금', '토', '일'];
    $('h-week').innerHTML = days.map((d, i) => {
      const items = [
        ...supports.filter((s) => s.start_date <= d && d <= s.end_date && (inScope(s.to_branch_id) || inScope(s.from_branch_id))).map((s) => `<span class="hchip sup"><b>${esc(s.person?.name || '')}</b><span>→ ${esc(s.to_branch?.name || '')}</span></span>`),
      ];
      return `<div class="hday${d === today ? ' today' : ''}${items.length ? '' : ' empty'}${i > 4 ? ' wkend' : ''}"><div class="hd-h"><span>${WD[i]}</span><b>${Number(d.slice(8))}</b></div><div class="hd-b">${items.join('')}</div></div>`;
    }).join('');
    const wc = $('h-week-card');
    wc.dataset.go = isMgr() ? 'hq:branches' : '';
    wc.classList.toggle('nogo', !isMgr());
    renderHomeNotices();
    const np = noticesP || loadNotices(); // 접속할 때 받은 공지 결과가 있으면 그것을 씀 (다음 홈부터는 새로 받음)
    noticesP = null;
    np.then(renderHomeNotices);
  }
  // ---- 일반 사용자 홈: 오늘 출퇴근 · 이번 주 내 근무 · 내 초과근무 · 공지 ----
  async function loadStaffHome(seq) {
    const today = ymd(new Date());
    const b = myBranchOn(today);
    $('h-scope').textContent = b?.name ? (b.support ? `${b.name} 지원 근무` : b.name) : '';
    const base = new Date(`${today}T12:00:00+09:00`);
    const dow = (base.getUTCDay() + 6) % 7; // 월=0
    const days = [...Array(7)].map((_, i) => shiftDate(today, i - dow));
    const [att, ot] = await Promise.all([
      sb.from('attendance').select('*, branch:branches!attendance_branch_id_fkey(name)').eq('user_id', me.id)
        .gte('work_date', shiftDate(days[0], -1)).lte('work_date', days[6]).order('clock_in'),
      sb.from('overtime_requests').select('*').eq('user_id', me.id).order('created_at', { ascending: false }).limit(50),
      homeOnce ? loadMySchedules() : null, // 근무 일정 (접속할 때 받은 것이 있으면 그대로)
    ]);
    if (seq !== homeSeq) return;
    const recs = att.data || [];
    // 오늘 출퇴근 칸은 출퇴근 카드 자체를 옮겨 와서 씀 (enterApp). 홈에 다시 올 때만 상태 새로 (접속 때는 enterApp이 부름)
    if (homeOnce) refreshToday();
    homeOnce = true;
    // 이번 주 내 근무 (월~일)
    const WD = ['월', '화', '수', '목', '금', '토', '일'];
    const shortTm = (x) => { const s = tmLabel(x); return s.endsWith(':00') ? String(Number(s.slice(0, 2))) : s; };
    let n = 0; let reg = 0;
    $('s-week').innerHTML = days.map((d, i) => {
      const db = myBranchOn(d);
      const mine = recs.filter((r) => r.work_date === d);
      if (mine.length) n += 1;
      mine.forEach((r) => { reg += regularMs(r); });
      const sc = mySched.get(d);
      const items = [
        ...(sc ? [`<span class="hchip sch ${schCls(sc)}"><b>${esc(sc.shift_name)}</b>${sc.is_off ? '' : `<span>${shortTm(sc.start_time)}~${shortTm(sc.end_time)}시</span>`}</span>`] : []),
        ...mine.map((r) => `<span class="hchip work"><b>${hm(r.clock_in)}~${r.clock_out ? hm(r.clock_out) : ''}</b></span>`),
        ...(db?.support ? [`<span class="hchip sup"><b>지원</b><span>${esc(db.name)}</span></span>`] : []),
      ];
      return `<div class="hday${d === today ? ' today' : ''}${items.length ? '' : ' empty'}${i > 4 ? ' wkend' : ''}"><div class="hd-h"><span>${WD[i]}</span><b>${Number(d.slice(8))}</b></div><div class="hd-b">${items.join('')}</div></div>`;
    }).join('');
    $('s-wsum').textContent = ''; // '이번 주 N일 · 정규 N시간' 요약은 표시하지 않음 (2026-12-02 사용자 요청)
    $('s-wsum').hidden = true;
    // 내 초과근무: 최근 신청 3건 + 대기 건수
    loadStaffFix(); // 근태 수정 요청 칸
    const reqs = (ot.data || []).filter((q) => q.status !== 'cancelled');
    const pend = reqs.filter((q) => q.status === 'pending').length;
    $('s-ot-n').textContent = pend ? `대기 ${pend}건` : '';
    $('s-ot-list').innerHTML = reqs.slice(0, 3).map((q) => `<div class="hot">
        <div class="hot-i"><b>${dateLabel(q.work_date)} ${otTimeLabel(q)}</b><span>${esc(q.reason || '')}${q.status === 'rejected' && q.review_note ? ` · 반려 사유: ${esc(q.review_note)}` : ''}</span></div>
        <div class="hot-b">${otStatusTag(q.status)}</div>
      </div>`).join('') || '<p class="hempty">신청 내역이 없습니다.</p>';
    renderHomeNotices();
    const np = noticesP || loadNotices();
    noticesP = null;
    np.then(renderHomeNotices);
  }
  function renderHomeNotices() {
    const total = staff.filter((s) => !s.deleted_at && isWorker(s)).length;
    $('s-notice-list').innerHTML = $('h-notice-list').innerHTML = notices.slice(0, 3).map((x) => {
      const r = noticeReaders.get(x.id) || 0;
      const pct = total ? Math.min(100, Math.round((r / total) * 100)) : 0;
      return `<div class="hnote">
        <b>${x.pinned ? '<span class="pin">중요</span>' : ''}${!noticeRead.has(x.id) ? '<span class="new">NEW</span>' : ''}${esc(x.title)}</b>
        <span class="muted small">${ymd(x.created_at).slice(5).replace('-', '.')}${x.author?.name ? ` · ${esc(x.author.name)}` : ''}</span>
        ${me?.is_admin ? `<div class="hread"><div class="hbar"><i style="width:${pct}%"></i></div><span>읽음 <b>${r}</b> / ${total}명</span></div>` : ''}
      </div>`;
    }).join('') || '<p class="hempty">등록된 공지사항이 없습니다.</p>';
  }
  // 칸 누르면 해당 메뉴로 (data-go="위탭:작은탭")
  $('home-view').addEventListener('click', async (e) => {
    const ok = e.target.closest('[data-hot-ok]'); const no = e.target.closest('[data-hot-no]');
    if (ok || no) {
      const [k, id] = e.target.closest('[data-hot]').dataset.hot.split(':');
      const q = (k === 'fix' ? homeFix : homeOt).find((x) => String(x.id) === id);
      if (!q) return;
      if (k === 'fix') { if (await reviewFix(q, !!ok)) loadHome(); return; }
      const note = await uiPrompt(`${q.profile?.name}님의 초과근무를 ${ok ? '승인' : '반려'}할까요?\n${dateLabel(q.work_date)} ${otTimeLabel(q)}`, '', ok ? '메모 (선택)' : '반려 사유 (필수)');
      if (note === null) return;
      if (no && !note.trim()) return uiAlert('반려 사유를 입력하세요.');
      const { error } = await sb.rpc('review_overtime', { p_id: q.id, p_approve: !!ok, p_note: note.trim() || null });
      if (error) return uiAlert(errMsg(error));
      loadHome(); loadOtBadge();
      return;
    }
    if (e.target.closest('form, .msg')) return; // 홈 안의 신청 양식을 누를 때는 화면 이동 안 함
    const card = e.target.closest('.hcard[data-go]');
    if (!card || !card.dataset.go) return;
    if (card.id === 'h-fix-card') return showFixInDaily(); // 기록 수정 요청 → 일자별 근무현황에서 요청만 보기
    const [v, s] = card.dataset.go.split(':');
    const t = document.querySelector(`.topbar .tab[data-view="${v}"]`);
    if (!t || t.hidden) return;
    t.click();
    if (s && v === 'employee') { // 일반 사용자 홈 → 나의 근무 화면의 초과근무 신청 / 내 근무 기록 칸으로
      const el = (s === 'ot' ? $('ot-form') : $('my-records')).closest('.card');
      window.scrollTo(0, 0);
      setTimeout(() => el.scrollIntoView({ block: 'start' }), 30);
      return;
    }
    if (s) document.querySelector(`#admin-view .subtabs[data-for="${v}"] [data-sub="${s}"]`)?.click();
    window.scrollTo(0, 0);
  });

  // ---- 출퇴근 기록 수정 요청 처리 (홈·일자별 근무현황 공용, 2026-12-01) ----
  const fixLabel = (f) => (f.kind === 'add' ? `누락 신청 ${hm(f.req_in)}~${hm(f.req_out)}`
    : `${hm(f.old_in)}~${f.old_out ? hm(f.old_out) : '퇴근 없음'} → ${hm(f.req_in)}~${hm(f.req_out)}`);
  async function reviewFix(f, approve) {
    if (!f) return false;
    const note = await uiPrompt(`${f.profile?.name}님의 ${f.kind === 'add' ? '출퇴근 누락 신청' : '근태 수정 요청'}을 ${approve ? '승인' : '반려'}할까요?\n${dateLabel(f.work_date)} · 출근 ${hm(f.req_in)} · 퇴근 ${hm(f.req_out)}${approve ? '\n승인하면 출퇴근 기록에 바로 반영됩니다.' : ''}`, '', approve ? '메모 (선택)' : '반려 사유 (필수)');
    if (note === null) return false;
    if (!approve && !note.trim()) { uiAlert('반려 사유를 입력하세요.'); return false; }
    const { error } = await sb.rpc('review_attendance_fix', { p_id: f.id, p_approve: approve, p_note: note.trim() || null });
    if (error) { uiAlert(errMsg(error)); return false; }
    return true;
  }
  // 홈 '근태 수정 요청' 칸 → 일자별 근무현황을 요청이 있는 기간으로 열고 요청만 보기
  function showFixInDaily() {
    ensureAdminDefaults();
    const today = ymd(new Date());
    const from = homeFix.reduce((a, f) => (f.work_date < a ? f.work_date : a), shiftDate(today, -7));
    $('p-month').value = ''; $('p-from').value = from; $('p-to').value = today;
    // 총괄은 점포를 골라야 조회 → 가장 최근 요청의 점포로 열기
    if (isHQ() && homeFix[0]?.branch_id && !$('p-user').value) { $('p-branch').value = String(homeFix[0].branch_id); fillUserSelect('p'); }
    dailyFixOnly = true;
    setWorkView('daily'); // 근무현황의 날짜별 보기
    const t = document.querySelector('.topbar .tab[data-view="admin"]');
    if (!t.classList.contains('active')) t.click();
    const sub = document.querySelector('#admin-view .subtabs[data-for="admin"] [data-sub="personal"]');
    if (sub.classList.contains('active')) loadWork(); else sub.click();
    window.scrollTo(0, 0);
  }
  function fetchFixes(prefix) {
    const fb = $(`${prefix}-branch`).value;
    const fu = $(`${prefix}-user`).value;
    let q = sb.from('attendance_fix_requests')
      .select('*, branch:branches!attendance_fix_requests_branch_id_fkey(name), profile:profiles!attendance_fix_requests_user_id_fkey(name)')
      .eq('status', 'pending').gte('work_date', $(`${prefix}-from`).value).lte('work_date', $(`${prefix}-to`).value)
      .order('work_date', { ascending: false });
    if (fb === 'none') q = q.is('branch_id', null);
    else if (fb) q = q.eq('branch_id', fb);
    if (fu) q = q.eq('user_id', fu);
    return q;
  }

  // 필터 조건으로 출퇴근 기록 조회 (1,000건 넘어도 전부)
  //  c: 조건을 직접 줄 때 (프로젝트 기록 다운로드), 없으면 그 화면(prefix)의 조회 칸
  // 총괄 매니저: 개인별·일자별은 점포(또는 직원)를 골라야 조회 — 전 점포 기록을 통째로 받지 않음 (2026-12-07, 직원 수천 명 대비)
  //  '전체'는 엑셀 다운로드에만 씀. 권역 매니저(담당 점포만)·슈퍼바이저(1곳)는 그대로
  const PICK_KEY = 'admBranch';
  const needPick = (prefix) => isHQ() && !$(`${prefix}-branch`).value && !$(`${prefix}-user`).value;
  function pickMsg(prefix) {
    const id = prefix === 'p' ? 'staff-summary' : 'admin-records';
    kpiFill(id, null);
    $(id).innerHTML = `<tr><td colspan="${prefix === 'p' ? 8 : 7}" class="empty">점포를 선택하세요.</td></tr>`;
    if (prefix === 'd') { $('d-tools').hidden = true; $('admin-summary').textContent = ''; }
  }
  function defaultPick() {
    if (!isHQ()) return;
    const act = branches.filter((b) => b.is_active);
    const saved = localStorage.getItem(PICK_KEY);
    const pick = act.find((b) => String(b.id) === saved) || act[0];
    if (!pick) return;
    ['p', 'd'].forEach((px) => { if (!$(`${px}-branch`).value && !$(`${px}-user`).value) { $(`${px}-branch`).value = String(pick.id); fillUserSelect(px); } });
  }
  const condOf = (prefix) => ({ from: $(`${prefix}-from`).value, to: $(`${prefix}-to`).value, fb: $(`${prefix}-branch`).value, fu: $(`${prefix}-user`).value });
  function fetchRecords(prefix, c = condOf(prefix)) {
    const { fb, fu, from, to } = c;
    return fetchAll(() => {
      let q = sb.from('attendance')
        .select('*, branch:branches!attendance_branch_id_fkey(name), profile:profiles!attendance_user_id_fkey(name), editor:profiles!attendance_updated_by_fkey(name)')
        .gte('work_date', from).lte('work_date', to)
        .order('work_date', { ascending: false }).order('clock_in', { ascending: true }).order('id');
      if (fb === 'none') q = q.is('branch_id', null);
      else if (fb) q = q.eq('branch_id', fb);
      if (fu) q = q.eq('user_id', fu);
      return q;
    });
  }

  // 기간 안의 승인된 초과근무 (자정 넘김 대비 하루 앞까지)
  function fetchApprovedOt(prefix, c = condOf(prefix)) {
    const { fb, fu, from, to } = c;
    return fetchAll(() => {
      let q = sb.from('overtime_requests').select('*').eq('status', 'approved')
        .gte('work_date', shiftDate(from, -1)).lte('work_date', to).order('id');
      if (fu) q = q.eq('user_id', fu);
      else if (fb && fb !== 'none') q = q.eq('branch_id', fb); // 출퇴근 기록과 같은 근무 점포(지원 포함) 기준 — 다른 점포 초과근무까지 받지 않음
      return q;
    });
  }

  // ---- 개인별 근무현황 조회 ----
  let personalRows = [];
  let personalOt = [];
  let personalSeq = 0;
  // 긴 목록은 처음 20개만 보여 주고 [더 보기]/[전체 보기]로 늘림 (새로 조회하면 다시 20개)
  const PAGE = 20;
  const moreRow = (key, shown, total, cols, unit) => (shown >= total ? '' : `<tr class="more-row"><td colspan="${cols}">
      <span class="muted small">전체 ${total.toLocaleString()}${unit} 중 ${shown.toLocaleString()}${unit} 표시</span>
      <button type="button" class="btn small" data-more="${key}">${Math.min(PAGE, total - shown)}${unit} 더 보기</button>
      <button type="button" class="btn small ghost" data-more-all="${key}">전체 보기</button></td></tr>`);
  // 휴대폰용 요약 카드 칸 (PC에서는 숨김). 누르면 나머지 칸이 펼쳐짐. right: 오른쪽에 둘 상태·버튼
  const mSum = (top, line, right = '') => `<td class="m-sum"><div class="ms-top">${top}<span class="ms-right">${right}<span class="ms-caret">▾</span></span></div><div class="ms-line">${line}</div></td>`;
  // 요약 카드 누르면 펼치기/접기 (버튼을 누른 경우는 제외)
  ['staff-summary', 'admin-records', 'ot-list'].forEach((id) => $(id).addEventListener('click', (e) => {
    const td = e.target.closest('td.m-sum');
    if (!td || e.target.closest('button')) return;
    td.parentElement.classList.toggle('open');
  }));
  let pLimit = PAGE;
  // ---- 근무현황 조회 (2026-12-07 개인별·일자별 합침) ----
  //  조회 조건은 근무현황 위쪽(p-*) 하나. 기록·초과근무·근무 일정을 한 번만 받아 직원별·날짜별 보기가 같이 씀.
  //  날짜별 보기 코드는 예전 일자별 조건(d-*)을 읽으므로 syncPD()로 p-* 값을 복사해 둠 (#sub-daily는 숨긴 채 보관)
  let workAtt = []; let workFx = []; let workLg = []; let workLoaded = false; let workSeq = 0;
  const pOpen = new Set(); // 직원별 보기에서 날짜별 기록을 펼친 직원
  function syncPD() {
    ['month', 'from', 'to'].forEach((k) => { $(`d-${k}`).value = $(`p-${k}`).value; });
    if ($('d-branch').value !== $('p-branch').value) { $('d-branch').value = $('p-branch').value; fillUserSelect('d'); }
    $('d-user').value = $('p-user').value;
    if ($('d-job') && $('p-job')) $('d-job').value = $('p-job').value;
    $('d-search').value = $('p-search').value;
  }
  // 받아 둔 기록으로 날짜별 보기 데이터를 다시 만듦 (이름 검색·분류는 서버 조회 없이)
  function applyDaily(reset) {
    syncPD();
    if (needPick('p')) return pickMsg('d');
    dailyRows = workAtt.filter((r) => nameHit('d', r.profile?.name) && jobHit('d', recJob(r)));
    dailyOt = personalOt;
    dailyFix = workFx.filter((f) => nameHit('d', f.profile?.name)); // 대기 중인 근태 수정 요청
    dailyLogs = workLg.filter((l) => nameHit('d', l.user_name));
    if (reset) { dayOpen = new Set(dailyRows.length ? [dailyRows[0].work_date] : []); dayLimit.clear(); } // 새로 조회: 가장 최근 날짜만 펼침
    renderDaily();
  }
  async function loadWork(quiet = false) {
    syncPD();
    if (!$('p-from').value || !$('p-to').value) return;
    if (quiet !== true) { pLimit = PAGE; pOpen.clear(); } // (change 이벤트로 불리면 quiet에 이벤트 객체가 들어옴 → 새 조회로 취급)
    const seq = ++workSeq;
    if (needPick('p')) { workAtt = []; workFx = []; workLg = []; personalRows = []; personalOt = []; dailyRows = []; dailyOt = []; dailyFix = []; dailyLogs = []; pickMsg('d'); return loadBranchSum(seq, quiet === true); }
    bsRows = null; setSumHead(false);
    if (quiet !== true || !workLoaded) {
      $('staff-summary').innerHTML = '<tr><td colspan="8" class="empty">불러오는 중...</td></tr>';
      $('admin-records').innerHTML = '<tr><td colspan="7" class="empty">불러오는 중...</td></tr>';
    }
    const [att, ot, fx, lg] = await Promise.all([fetchRecords('p'), fetchApprovedOt('p'), fetchFixes('d'), fetchLogs()]);
    if (!att.error) await ensureSched(att.data); // 정규 근무 계산용 근무 일정
    if (seq !== workSeq) return; // 그 사이 조건이 바뀌어 새 조회가 시작됨 → 이전 결과는 버림
    const error = att.error || ot.error;
    if (error) {
      $('staff-summary').innerHTML = `<tr><td colspan="8" class="empty">${esc(errMsg(error))}</td></tr>`;
      $('admin-records').innerHTML = `<tr><td colspan="7" class="empty">${esc(errMsg(error))}</td></tr>`;
      return;
    }
    workAtt = att.data; workFx = fx.error ? [] : fx.data; workLg = lg.error ? [] : lg.data;
    personalRows = att.data;
    personalOt = ot.data;
    renderStaffSummary();
    applyDaily(quiet !== true || !workLoaded);
    workLoaded = true;
  }
  const loadPersonal = (q) => loadWork(q);
  const loadDaily = (q) => loadWork(q);
  // ---- 날짜별 보기 (예전 일자별 근무현황) ----
  let dailyRows = [];
  let dailyOt = [];
  let dailyFix = [];
  let dailyFixOnly = false;
  let dailyLogs = []; // 출퇴근 기록 수정 이력 (DB 24절 attendance_logs) — 기록 줄 아래 펼침 (2026-12-04 사용자: 수정 이력 창 대신 일자별에 통합)
  const logOpen = new Set();
  // 조회 조건(기간·점포·직원)의 수정 이력. 최근 것부터
  function fetchLogs() {
    const from = $('d-from').value; const to = $('d-to').value; const fb = $('d-branch').value; const fu = $('d-user').value;
    return fetchAll(() => {
      let q = sb.from('attendance_logs').select('*').gte('work_date', from).lte('work_date', to)
        .order('changed_at', { ascending: false }).order('id', { ascending: false });
      if (fb === 'none') q = q.is('branch_id', null); else if (fb) q = q.eq('branch_id', fb);
      if (fu) q = q.eq('user_id', fu);
      return q;
    });
  }
  // 이력 한 줄: 바뀐 것만 (사용자: 알 필요 없는 정보는 보여 주지 않음)
  const logWho = (l) => `${esc(l.changed_by_name || (l.changed_by ? '알 수 없음' : '시스템'))} · ${ymd(l.changed_at).slice(5).replace('-', '/')} ${hm(l.changed_at)}${l.via === 'fix_request' ? ' · 수정 요청 승인' : ''}`;
  const logSpan = (a, b) => `${a ? hm(a) : '없음'} → <b>${b ? hm(b) : '없음'}</b>`;
  function logText(l) {
    if (l.action === 'insert') return `추가 <b>${hm(l.new_in)}~${l.new_out ? hm(l.new_out) : '퇴근 없음'}</b>`;
    if (l.action === 'before') return '수정';
    if (l.action === 'delete') return '삭제';
    const parts = [];
    if (hm(l.old_in) !== hm(l.new_in)) parts.push(`출근 ${logSpan(l.old_in, l.new_in)}`);
    if ((l.old_out ? hm(l.old_out) : '') !== (l.new_out ? hm(l.new_out) : '')) parts.push(`퇴근 ${logSpan(l.old_out, l.new_out)}`);
    if ((l.old_note || '') !== (l.new_note || '')) parts.push(`비고 <b>${esc(l.new_note || '삭제')}</b>`);
    return parts.join(' · ') || '수정';
  }
  const logRowHtml = (l) => `<tr class="log-row"><td colspan="7"><div class="logline"><span class="lg-t">${logText(l)}</span><span class="lg-w">${logWho(l)}</span></div></td></tr>`;
  const logDelRow = (l) => `<tr class="log-del"><td colspan="7"><div class="logline"><span class="lg-t"><b>${esc(l.user_name || '')}</b> ${l.old_in ? hm(l.old_in) : ''}~${l.old_out ? hm(l.old_out) : '퇴근 없음'} <i class="lg-badge del">삭제됨</i></span><span class="lg-w">${logWho(l)}</span></div></td></tr>`;

  // 날짜별 접기 상태: 펼친 날짜, 날짜별로 보여 줄 인원 수
  let dayOpen = new Set();
  const dayLimit = new Map();
  let dayGroups = [];
  // 기록 수정 요청 줄 (해당 기록 바로 아래, 기록 추가 요청은 그 날짜 묶음 끝)
  const fixReqRow = (f) => {
    const self = noSelf() && f.user_id === me.id;
    return `<tr class="fix-req"><td colspan="7"><div class="fixreq">
      <i class="hkind fix">${f.kind === 'add' ? '출퇴근 누락 신청' : '수정 요청'}</i>
      ${f.kind === 'add' ? `<b>${esc(f.profile?.name || '')}</b><span class="muted small">${esc(f.branch?.name || '미지정')}</span>` : ''}
      <span class="fixreq-t">${f.kind === 'add' ? '' : `${hm(f.old_in)}~${f.old_out ? hm(f.old_out) : '퇴근 없음'} → `}<b>${hm(f.req_in)}~${hm(f.req_out)}</b> · ${esc(f.reason || '')}</span>
      <span class="fixreq-b">${isClosed(f.work_date) ? CLOSED_TAG : self ? '<span class="muted small">매니저 처리</span>' : `<button type="button" class="hbtn no" data-fixrv-no="${f.id}">반려</button><button type="button" class="hbtn ok" data-fixrv-ok="${f.id}">승인</button>`}</span>
    </div></td></tr>`;
  };
  function renderDaily() {
    if (needPick('d')) return pickMsg('d');
    const tbody = $('admin-records');
    const fixByAtt = new Map(dailyFix.filter((f) => f.kind === 'modify' && f.attendance_id).map((f) => [f.attendance_id, f]));
    const fixAdds = dailyFix.filter((f) => f.kind === 'add');
    const logsByAtt = new Map();
    dailyLogs.forEach((l) => { if (l.attendance_id && l.action !== 'delete') { if (!logsByAtt.has(l.attendance_id)) logsByAtt.set(l.attendance_id, []); logsByAtt.get(l.attendance_id).push(l); } });
    const liveIds = new Set(dailyRows.map((r) => r.id));
    const dels = dailyFixOnly ? [] : dailyLogs.filter((l) => l.action === 'delete' && !liveIds.has(l.attendance_id));
    const nFix = fixByAtt.size + fixAdds.length;
    if (!nFix) dailyFixOnly = false;
    const data = dailyFixOnly ? dailyRows.filter((r) => fixByAtt.has(r.id)) : dailyRows; // '수정 요청' 숫자 카드를 누르면 요청 있는 기록만
    $('d-tools').hidden = !data.length;
    if (!data.length && !fixAdds.length && !dels.length) { tbody.innerHTML = `<tr><td colspan="7" class="empty">${nameQ('d') ? `"${esc(nameQ('d'))}" 이름의 기록이 없습니다.` : '기록이 없습니다.'}</td></tr>`; kpiFill('admin-records', null); $('admin-summary').textContent = ''; return; }
    const workMs = (r) => regularMs(r) + approvedOtMsForRow(r, dailyOt);

    // 날짜별 그룹 (data는 날짜 내림차순, 같은 날은 출근 빠른 순) + 기록 추가 요청만 있는 날짜
    const groups = [];
    data.forEach((r) => {
      const last = groups[groups.length - 1];
      if (last && last.date === r.work_date) last.rows.push(r);
      else groups.push({ date: r.work_date, rows: [r], adds: [], dels: [] });
    });
    fixAdds.forEach((f) => {
      const g = groups.find((x) => x.date === f.work_date);
      if (g) g.adds.push(f); else groups.push({ date: f.work_date, rows: [], adds: [f], dels: [] });
    });
    dels.forEach((l) => {
      const g = groups.find((x) => x.date === l.work_date);
      if (g) (g.dels = g.dels || []).push(l); else groups.push({ date: l.work_date, rows: [], adds: [], dels: [l] });
    });
    groups.sort((a, b) => b.date.localeCompare(a.date));
    dayGroups = groups;
    tbody.innerHTML = groups.map((g) => {
      const open = g.rows.filter((r) => !r.clock_out).length;
      const total = g.rows.reduce((s, r) => s + workMs(r), 0);
      const gFix = g.rows.filter((r) => fixByAtt.has(r.id)).length + g.adds.length;
      const isOpen = dailyFixOnly || dayOpen.has(g.date);
      const head = `
      <tr class="day-head${isOpen ? ' open' : ''}" data-day="${g.date}"><td colspan="7"><span class="day-caret">▸</span>${dateLabel(g.date)}
        <span class="day-meta">출근 ${g.rows.length}명${open ? ` · 미퇴근 ${open}건` : ''} · 근무시간 합계 ${fmtDur(total)}</span>${isClosed(g.date) ? ` ${CLOSED_TAG}` : ''}${gFix ? ` <i class="hkind fix">수정 요청 ${gFix}건</i>` : ''}</td></tr>`;
      if (!isOpen) return head;
      const lim = dayLimit.get(g.date) || PAGE;
      return head + g.rows.slice(0, lim).map((r) => {
        const extra = unapprovedMsForRow(r, dailyOt);
        const closed = isClosed(r.work_date);
        const canEdit = !closed && !(noSelf() && r.user_id === me.id);
        const logs = logsByAtt.get(r.id) || [];
        const lOpen = logOpen.has(r.id);
        const badge = logs.length ? `<button type="button" class="lg-badge${lOpen ? ' on' : ''}" data-logt="${r.id}">수정됨${logs.length > 1 ? ` ${logs.length}` : ''}</button>` : '';
        return `
      <tr class="rec">
        <td>${esc(r.branch?.name || '미지정')}</td>
        <td>${avName(r.profile?.name)}${r.home_branch_id && r.home_branch_id !== r.branch_id ? `<span class="tag-support">지원 · ${esc(branchName(r.home_branch_id))} 소속</span>` : ''}</td>
        <td>${hm(r.clock_in)}${r.in_dist_m != null ? `<span class="dist">${r.in_dist_m}m</span>` : ''}</td>
        <td>${r.clock_out ? hm(r.clock_out) + (r.out_dist_m != null ? `<span class="dist">${r.out_dist_m}m</span>` : '') : '<span class="tag-open">미퇴근</span>'}</td>
        <td>${fmtDur(approvedOtMsForRow(r, dailyOt))}${extra >= UNAPPROVED_SHOW_MS ? `<span class="tag-warn">미승인 ${fmtDur(extra)}</span>` : ''}</td>
        <td class="note">${esc(r.note)}</td>
        <td class="rec-act">${badge}${closed ? CLOSED_TAG : noSelf() && r.user_id === me.id ? '<span class="muted small">매니저 처리</span>' : `<button class="btn small" data-edit="${r.id}">수정</button>`}</td>
        ${mSum(`<b>${esc(r.profile?.name)}</b><span class="ms-sub">${esc(r.branch?.name || '미지정')}${r.home_branch_id && r.home_branch_id !== r.branch_id ? ' · 지원' : ''}</span>`,
          `${hm(r.clock_in)} ~ ${r.clock_out ? hm(r.clock_out) : '<span class="tag-open">미퇴근</span>'}${r.clock_out ? ` · <b>${fmtDur(workMs(r))}</b>` : ''}${extra >= UNAPPROVED_SHOW_MS ? ` <span class="tag-warn">미승인 ${fmtDur(extra)}</span>` : ''}`,
          `${badge}${closed ? CLOSED_TAG : canEdit ? `<button class="btn small" data-edit="${r.id}">수정</button>` : ''}`)}
      </tr>${lOpen ? logs.map(logRowHtml).join('') : ''}${fixByAtt.has(r.id) ? fixReqRow(fixByAtt.get(r.id)) : ''}`;
      }).join('') + moreRow(`d:${g.date}`, Math.min(lim, g.rows.length), g.rows.length, 7, '명') + g.adds.map(fixReqRow).join('') + (g.dels || []).map(logDelRow).join('');
    }).join('');
    const total = data.reduce((s, r) => s + workMs(r), 0);
    const open = data.filter((r) => !r.clock_out).length;
    kpiFill('admin-records', [['총 근무시간', fmtDur(total), 'main'], ['기간', `${groups.length}일`], ['출근 기록', `${data.length.toLocaleString()}건`], ['미퇴근', `${open}건`, open ? 'warn' : ''],
      ['수정 요청', `${nFix}건`, `fixk${nFix ? ' has' : ''}${dailyFixOnly ? ' on' : ''}`]]);
    $('admin-summary').textContent = `${groups.length}일 · ${data.length.toLocaleString()}건 · 총 근무시간 ${fmtDur(total)}${open ? ` · 미퇴근 ${open}건` : ''}`;
  }
  // 날짜 줄 누르면 펼침/접기, 날짜 안 [더 보기]
  $('admin-records').addEventListener('click', async (e) => {
    const fb = e.target.closest('[data-fixrv-ok], [data-fixrv-no]');
    if (fb) { // 기록 수정 요청 승인·반려 → 기록에 반영된 내용으로 다시 조회
      const id = fb.dataset.fixrvOk || fb.dataset.fixrvNo;
      if (await reviewFix(dailyFix.find((f) => String(f.id) === id), !!fb.dataset.fixrvOk)) loadDaily(true);
      return;
    }
    const more = e.target.closest('[data-more], [data-more-all]');
    if (more) {
      const date = (more.dataset.more || more.dataset.moreAll).slice(2);
      dayLimit.set(date, more.dataset.moreAll ? Infinity : (dayLimit.get(date) || PAGE) + PAGE);
      return renderDaily();
    }
    const head = e.target.closest('tr.day-head');
    if (!head) return;
    const d = head.dataset.day;
    if (dayOpen.has(d)) dayOpen.delete(d); else dayOpen.add(d);
    renderDaily();
  });
  // '수정 요청' 숫자 카드: 누르면 요청 있는 기록만 / 다시 누르면 전체
  document.addEventListener('click', (e) => {
    const k = e.target.closest('#kpi-admin-records .kpi.fixk.has, #kpi-admin-records .kpi.fixk.on');
    if (!k) return;
    dailyFixOnly = !dailyFixOnly;
    renderDaily();
  });
  $('d-open-all').addEventListener('click', () => { dayOpen = new Set(dayGroups.map((g) => g.date)); renderDaily(); });
  $('d-close-all').addEventListener('click', () => { dayOpen = new Set(); renderDaily(); });

  // 개인별 근무 현황 (현재 조회 조건 기준)
  let summaryRows = [];
  function buildStaffSummary() {
    const fb = $('p-branch').value;
    const fu = $('p-user').value;
    const map = new Map();
    // 기록이 없는 직원도 0일로 표시
    const blank = () => ({ branches: new Set(), days: 0, reg: 0, ot: 0, total: 0, doneDays: 0, open: 0, edited: 0 });
    staff.filter((s) => matchBranch(s.branch_id, fb) && (!fu || s.id === fu) && isWorker(s) && isActive(s.id) && jobHit('p', s.job_group_id)).forEach((s) => {
      map.set(s.id, { uid: s.id, name: s.name, homeBranch: s.branch_id, ...blank() });
    });
    personalRows.forEach((r) => {
      if (!jobHit('p', recJob(r))) return;
      const who = staff.find((s) => s.id === r.user_id);
      if (who && !isWorker(who)) return; // 매니저(예전 기록이 있어도)는 개인별 현황에서 제외
      let e = map.get(r.user_id);
      if (!e) {
        e = { uid: r.user_id, name: r.profile?.name || '(알 수 없음)', homeBranch: null, ...blank() };
        map.set(r.user_id, e);
      }
      e.branches.add(r.branch?.name || '미지정');
      e.days += 1;
      if (r.clock_out) {
        const reg = regularMs(r);
        const ot = approvedOtMsForRow(r, personalOt);
        e.reg += reg; e.ot += ot; e.total += reg + ot; e.doneDays += 1;
      } else { e.open += 1; }
      if (r.updated_at) e.edited += 1;
    });
    return [...map.values()]
      .filter((e) => nameHit('p', e.name))
      .map((e) => ({
        ...e,
        branchLabel: e.branches.size ? [...e.branches].join(', ') : branchName(e.homeBranch),
        avg: e.doneDays ? e.total / e.doneDays : 0,
      }))
      .sort((a, b) => a.branchLabel.localeCompare(b.branchLabel, 'ko') || a.name.localeCompare(b.name, 'ko'));
  }

  // ---- 총괄이 점포 '전체'를 고르면: 점포별 요약 (서버 집계 work_summary_by_branch, 2026-12-09) ----
  //  기록을 통째로 받지 않고 점포마다 한 줄. 줄을 누르면 그 점포의 직원별 보기로
  let bsRows = null;
  function setSumHead(on) {
    const th = $('staff-summary').closest('table').querySelector('thead th:nth-child(2)');
    if (th) th.textContent = on ? '근무 인원' : '이름';
    $('staff-summary').closest('table').classList.toggle('bsum', on);
  }
  async function loadBranchSum(seq, quiet) {
    setSumHead(true);
    if (!quiet || !bsRows) { kpiFill('staff-summary', null); $('staff-summary').innerHTML = '<tr><td colspan="8" class="empty">불러오는 중...</td></tr>'; }
    const { data, error } = await sb.rpc('work_summary_by_branch', { p_from: $('p-from').value, p_to: $('p-to').value });
    if (seq !== workSeq) return;
    if (error) { kpiFill('staff-summary', null); $('staff-summary').innerHTML = `<tr><td colspan="8" class="empty">${esc(errMsg(error))}</td></tr>`; return; }
    const got = new Map((data || []).map((r) => [r.branch_id == null ? 'none' : String(r.branch_id), r]));
    const zero = { n_users: 0, n_days: 0, ot_ms: 0, total_ms: 0, n_open: 0, n_edited: 0 };
    // 사용 중인 점포는 기록이 없어도 0으로, 사용 안 함·미지정은 기록이 있을 때만
    bsRows = branches.filter((b) => b.is_active || got.has(String(b.id)))
      .map((b) => ({ id: String(b.id), name: b.name, ...zero, ...got.get(String(b.id)) }));
    if (got.has('none')) bsRows.push({ id: 'none', name: '미지정', ...zero, ...got.get('none') });
    bsRows.sort((a, b) => a.name.localeCompare(b.name, 'ko'));
    renderBranchSum();
  }
  function renderBranchSum() {
    const tbody = $('staff-summary');
    if (!bsRows.length) { kpiFill('staff-summary', null); tbody.innerHTML = '<tr><td colspan="8" class="empty">점포가 없습니다.</td></tr>'; return; }
    const n = (k) => bsRows.reduce((s, r) => s + Number(r[k] || 0), 0);
    const sum = { users: n('n_users'), days: n('n_days'), ot: n('ot_ms'), total: n('total_ms'), open: n('n_open'), edited: n('n_edited') };
    kpiFill('staff-summary', [['총 근무시간', fmtDur(sum.total), 'main'], ['점포', `${bsRows.length}곳`], ['근무 인원', `${sum.users}명`], ['근무일', `${sum.days}일`], ['초과근무(승인)', fmtDur(sum.ot)], ['미퇴근', `${sum.open}건`, sum.open ? 'warn' : '']]);
    tbody.innerHTML = `
      <tr class="total top rec">
        <td>합계</td><td class="num">${sum.users}명</td>
        <td class="num">${sum.days}일</td><td class="num">${fmtDur(sum.ot)}</td>
        <td class="num">${fmtDur(sum.total)}</td><td></td>
        <td class="num">${sum.open ? `${sum.open}건` : '-'}</td><td class="num">${sum.edited ? `${sum.edited}건` : '-'}</td>
        ${mSum(`<b>합계</b><span class="ms-sub">${bsRows.length}곳 · ${sum.users}명 · ${sum.days}일</span>`,
          `총 <b>${fmtDur(sum.total)}</b> <span class="muted">(초과 ${fmtDur(sum.ot)} 포함)</span>${sum.open ? ` · <span class="tag-open">미퇴근 ${sum.open}건</span>` : ''}`)}
      </tr>` + bsRows.slice(0, pLimit).map((r) => {
      const done = r.n_days - r.n_open;
      return `
      <tr class="rec bs-row ${r.n_days ? '' : 'zero'}" data-bsum="${r.id}">
        <td><b>${esc(r.name)}</b> <span class="bs-go">›</span></td>
        <td class="num">${r.n_users}명</td>
        <td class="num">${r.n_days}일</td>
        <td class="num">${fmtDur(r.ot_ms)}</td>
        <td class="num"><b>${fmtDur(r.total_ms)}</b></td>
        <td class="num">${done ? fmtDur(r.total_ms / done) : '-'}</td>
        <td class="num">${r.n_open ? `<span class="tag-open">${r.n_open}건</span>` : '-'}</td>
        <td class="num">${r.n_edited ? `${r.n_edited}건` : '-'}</td>
        <td class="m-sum bs-m"><div class="ms-top"><b>${esc(r.name)}</b><span class="ms-sub">${r.n_users}명 · ${r.n_days}일</span><span class="ms-right">${r.n_open ? `<span class="tag-open">미퇴근 ${r.n_open}</span>` : ''}<span class="bs-go">›</span></span></div>
          <div class="ms-line">총 <b>${fmtDur(r.total_ms)}</b>${r.ot_ms ? ` <span class="muted">(초과 ${fmtDur(r.ot_ms)} 포함)</span>` : ''}</div></td>
      </tr>`;
    }).join('') + moreRow('p', Math.min(pLimit, bsRows.length), bsRows.length, 8, '곳');
  }
  function openBranchSum(id) {
    if (id !== 'none') localStorage.setItem(PICK_KEY, id);
    $('p-branch').value = id; fillUserSelect('p');
    loadWork();
  }

  function renderStaffSummary() {
    if (needPick('p')) return bsRows ? renderBranchSum() : pickMsg('p');
    summaryRows = buildStaffSummary();
    const tbody = $('staff-summary');
    if (!summaryRows.length) { kpiFill('staff-summary', null); tbody.innerHTML = '<tr><td colspan="8" class="empty">해당 직원이 없습니다.</td></tr>'; return; }
    const sum = summaryRows.reduce((s, e) => ({
      days: s.days + e.days, reg: s.reg + e.reg, ot: s.ot + e.ot, total: s.total + e.total, open: s.open + e.open, edited: s.edited + e.edited,
    }), { days: 0, reg: 0, ot: 0, total: 0, open: 0, edited: 0 });
    kpiFill('staff-summary', [['총 근무시간', fmtDur(sum.total), 'main'], ['직원', `${summaryRows.length}명`], ['근무일', `${sum.days}일`],['초과근무(승인)', fmtDur(sum.ot)], ['미퇴근', `${sum.open}건`, sum.open ? 'warn' : '']]);
    // 합계는 맨 위에 고정 (일부만 보여도 전체 합계가 바로 보이도록)
    tbody.innerHTML = `
      <tr class="total top rec">
        <td>합계</td><td>${summaryRows.length}명</td>
        <td class="num">${sum.days}일</td><td class="num">${fmtDur(sum.ot)}</td>
        <td class="num">${fmtDur(sum.total)}</td><td></td>
        <td class="num">${sum.open ? `${sum.open}건` : '-'}</td><td class="num">${sum.edited ? `${sum.edited}건` : '-'}</td>
        ${mSum(`<b>합계</b><span class="ms-sub">${summaryRows.length}명 · ${sum.days}일</span>`,
          `총 <b>${fmtDur(sum.total)}</b> <span class="muted">(초과 ${fmtDur(sum.ot)} 포함)</span>${sum.open ? ` · <span class="tag-open">미퇴근 ${sum.open}건</span>` : ''}`)}
      </tr>` + summaryRows.slice(0, pLimit).map((e) => `
      <tr class="rec ${e.days ? '' : 'zero'}${pOpen.has(e.uid) ? ' pd-open' : ''}">
        <td>${esc(e.branchLabel)}</td>
        <td>${avName(e.name)}</td>
        <td class="num">${pdBtn(e)}</td>
        <td class="num">${fmtDur(e.ot)}</td>
        <td class="num"><b>${fmtDur(e.total)}</b></td>
        <td class="num">${fmtDur(e.avg)}</td>
        <td class="num">${e.open ? `<span class="tag-open">${e.open}건</span>` : '-'}</td>
        <td class="num">${e.edited ? `${e.edited}건` : '-'}</td>
        ${mSum(`<b>${esc(e.name)}</b><span class="ms-sub">${esc(e.branchLabel)}</span>`,
          `${pdBtn(e)} · 총 <b>${fmtDur(e.total)}</b>${e.open ? ` · <span class="tag-open">미퇴근 ${e.open}건</span>` : ''}`)}
      </tr>${pOpen.has(e.uid) ? pDaysRow(e.uid) : ''}`).join('') + moreRow('p', Math.min(pLimit, summaryRows.length), summaryRows.length, 8, '명');
  }
  // 직원별 보기: 근무일 [N일 ▾]을 누르면 그 직원의 날짜별 출근·퇴근 기록을 바로 아래에 펼침 (이미 받은 기록으로, 서버 조회 없음)
  const pdBtn = (e) => (e.days ? `<button type="button" class="pd-btn${pOpen.has(e.uid) ? ' on' : ''}" data-pdays="${e.uid}">${e.days}일<i>▾</i></button>` : '0일');
  function pDaysRow(uid) {
    const recs = personalRows.filter((r) => r.user_id === uid && jobHit('p', recJob(r)))
      .sort((a, b) => a.work_date.localeCompare(b.work_date) || String(a.clock_in).localeCompare(String(b.clock_in)));
    const body = recs.map((r) => {
      const ot = r.clock_out ? approvedOtMsForRow(r, personalOt) : 0;
      const extra = r.clock_out ? unapprovedMsForRow(r, personalOt) : 0;
      const act = isClosed(r.work_date) ? CLOSED_TAG : noSelf() && r.user_id === me.id ? '' : `<button type="button" class="btn small" data-pedit="${r.id}">수정</button>`;
      return `<div class="pday">
        <b class="pd-d">${dateLabel(r.work_date)}</b>
        <span class="pd-t">${hm(r.clock_in)} ~ ${r.clock_out ? hm(r.clock_out) : '<span class="tag-open">미퇴근</span>'}</span>
        <span class="pd-h">${ot ? `초과 ${fmtDur(ot)}` : ''}${extra >= UNAPPROVED_SHOW_MS ? ` <span class="tag-warn">미승인 ${fmtDur(extra)}</span>` : ''}${r.home_branch_id && r.home_branch_id !== r.branch_id ? ` <span class="tag-support">지원 · ${esc(r.branch?.name || '')}</span>` : ''}</span>
        <span class="pd-a">${act}</span>
      </div>`;
    }).join('');
    return `<tr class="p-days"><td colspan="8"><div class="pdays">${body || '<p class="muted small">기록이 없습니다.</p>'}</div></td></tr>`;
  }
  // 근무현황 보기 전환: 직원별 / 날짜별 (마지막으로 고른 보기를 기억)
  function setWorkView(v) {
    const view = v === 'daily' ? 'daily' : 'staff';
    localStorage.setItem('workView', view);
    document.querySelectorAll('.pv-btn').forEach((b) => b.classList.toggle('active', b.dataset.pv === view));
    $('pv-staff').hidden = view !== 'staff';
    $('pv-daily').hidden = view !== 'daily';
  }
  document.querySelectorAll('.pv-btn').forEach((b) => b.addEventListener('click', () => setWorkView(b.dataset.pv)));
  setWorkView(localStorage.getItem('workView'));
  $('staff-summary').addEventListener('click', (e) => {
    const bs = e.target.closest('[data-bsum]');
    if (bs) { openBranchSum(bs.dataset.bsum); return; }
    const pd = e.target.closest('[data-pdays]');
    if (pd) { const uid = pd.dataset.pdays; if (pOpen.has(uid)) pOpen.delete(uid); else pOpen.add(uid); renderStaffSummary(); return; }
    const pe = e.target.closest('[data-pedit]');
    if (pe) { openEdit(personalRows.find((r) => String(r.id) === pe.dataset.pedit)); return; }
    if (e.target.closest('[data-more]')) { pLimit += PAGE; renderStaffSummary(); }
    else if (e.target.closest('[data-more-all]')) { pLimit = Infinity; renderStaffSummary(); }
  });

  // ---- 근태표 엑셀: 시트1 달력형(직원별 출근/퇴근/연장), 시트2 일별 상세 ----
  //  개인별(p)·일자별(d) 근무현황의 [엑셀 다운로드]에서 공용으로 사용
  //  화면에서 고른 기간·점포·직원 조건으로 그때 새로 불러와서 만듦 (선택 기간의 모든 날짜가 한 파일에)
  const hmDur = (ms) => { const m = Math.max(0, Math.floor(ms / 60000)); return `${Math.floor(m / 60)}시간 ${String(m % 60).padStart(2, '0')}분`; };
  const hours1 = (ms) => Math.round(ms / 360000) / 10; // 시간 단위, 소수 1자리
  const wdOf = (d) => weekdayFmt.format(new Date(`${d}T12:00:00+09:00`));
  // 휴게시간 (근로기준법 제54조 기준): 정규시간 안 근무가 8시간 이상 → 1시간, 4시간 이상 → 30분 — 근태표 시트에서만 씀
  const breakMs = (regMs) => (regMs >= 8 * 3600000 ? 3600000 : regMs >= 4 * 3600000 ? 1800000 : 0);
  const workRegMs = (r) => { const reg = regularMs(r); return reg - breakMs(reg); }; // 소정근로 = 정규 근무 − 휴게

  async function exportAttendance(prefix, btn) {
    const c = condOf(prefix);
    if (!c.from || !c.to || c.from > c.to) return uiAlert('시작일과 종료일을 선택하세요.');
    const label = btn.textContent;
    btn.disabled = true; btn.textContent = '만드는 중...';
    let A;
    try { await loadXlsx(); A = await attendanceSheets(prefix, c); } catch (e) { uiAlert(e.message); return; } finally { btn.disabled = false; btn.textContent = label; }
    if (A.msg) return uiAlert(A.msg);
    const X = window.XLSX;
    const wb = X.utils.book_new();
    X.utils.book_append_sheet(wb, A.ws, '근태표');
    X.utils.book_append_sheet(wb, A.ws2, '일별 상세');
    const who = c.fu ? `_${A.list.find((p) => p.id === c.fu)?.name || ''}` : '';
    X.writeFile(wb, `근태현황_${c.from}_${c.to}_${A.branchTitle}${who}.xlsx`, { compression: true });
  }

  // 근태표 시트 2개(달력형·일별 상세)를 만듦. prefix가 없으면(프로젝트 기록) 화면의 분류·이름 조건 없이 전체
  //  돌려줌: { ws, ws2, list, branchTitle } 또는 { msg }
  async function attendanceSheets(prefix, c) {
    const { from, to, fb, fu } = c;
    const dates = [];
    for (let d = from; d <= to; d = shiftDate(d, 1)) { dates.push(d); if (dates.length > 62) return { msg: '엑셀은 한 번에 62일까지 만들 수 있습니다. 기간을 줄여 주세요.' }; }
    const jh = (j) => !prefix || jobHit(prefix, j);
    const nh = (n) => !prefix || nameHit(prefix, n);
    const [att, otRes] = await Promise.all([fetchRecords(prefix, c), fetchApprovedOt(prefix, c)]);
    if (att.error || otRes.error) return { msg: errMsg(att.error || otRes.error) };
    await ensureSched(att.data);
    const rows = att.data.filter((r) => jh(recJob(r)));
    const otReqs = otRes.data;
    const X = window.XLSX;

    // 대상 직원: 조건에 맞는 재직자 + 기간 중 기록이 있는 사람 (점포 → 이름 순)
    const people = new Map();
    staff.filter((s) => matchBranch(s.branch_id, fb) && (!fu || s.id === fu) && isWorker(s) && isActive(s.id) && jh(s.job_group_id)).forEach((s) => people.set(s.id, s));
    rows.forEach((r) => {
      if (!people.has(r.user_id)) people.set(r.user_id, staff.find((s) => s.id === r.user_id) || { id: r.user_id, name: r.profile?.name || '(알 수 없음)', branch_id: r.branch_id });
    });
    const list = [...people.values()].filter((p) => nh(p.name)).sort((a, b) => branchName(a.branch_id).localeCompare(branchName(b.branch_id), 'ko') || a.name.localeCompare(b.name, 'ko'));
    if (!list.length) return { msg: '해당 직원이 없습니다. 조건을 확인하고 [조회]를 누르세요.' };
    const rec = new Map(rows.map((r) => [`${r.user_id}|${r.work_date}`, r]));
    const otOf = (r) => (r && r.clock_out ? approvedOtMsForRow(r, otReqs) : 0);

    // ===== 시트1: 달력형 =====
    const JG = FEATURE_JOB_GROUPS; // 분류 칸 포함 여부
    const FIX = ['순번', '성명', '점포명', '입사일', ...(JG ? ['분류'] : []), '구분'];
    const blankFix = FIX.slice(0, -1).map(() => '');
    const SUM = ['근무일', '소정근로(시간)', '연장(시간)', '총(시간)']; // 근태표 시트는 원래대로 (2026-12-07 사용자, 일별 상세만 소정근로·휴게 뺌)
    const nF = FIX.length;
    const nD = dates.length;
    const nC = nF + nD + SUM.length;
    const branchTitle = fb === '' ? '전체 점포' : fb === 'none' ? '점포 미지정' : branchName(Number(fb));
    const aoa = [];
    aoa.push([`${from} ~ ${to} 근태 현황 (${branchTitle})`]);
    aoa.push([...FIX, ...dates.map((d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8))}`), ...SUM]);
    aoa.push([...FIX.map(() => ''), ...dates.map(wdOf), ...SUM.map(() => '')]);
    list.forEach((p, i) => {
      const rows = dates.map((d) => rec.get(`${p.id}|${d}`));
      const done = rows.filter((r) => r && r.clock_out);
      const reg = done.reduce((t, r) => t + workRegMs(r), 0);
      const ot = done.reduce((t, r) => t + otOf(r), 0);
      const sums = [rows.filter(Boolean).length, hours1(reg), hours1(ot), hours1(reg + ot)];
      aoa.push([i + 1, p.name, branchName(p.branch_id), p.hire_date || '', ...(JG ? [jobName(p.job_group_id)] : []), '출근', ...rows.map((r) => (r ? hm(r.clock_in) : '')), ...sums]);
      aoa.push([...blankFix, '퇴근', ...rows.map((r) => (!r ? '' : r.clock_out ? hm(r.clock_out) : '미퇴근')), '', '', '', '']);
      aoa.push([...blankFix, '연장', ...rows.map((r) => (r && r.clock_out ? hours1(otOf(r)) : '')), '', '', '', '']);
    });
    const ws = X.utils.aoa_to_sheet(aoa);

    // 병합: 제목, 고정 칸·합계 칸 머리(2줄), 직원별 고정 칸·합계(3줄)
    const M = (r1, c1, r2, c2) => ({ s: { r: r1, c: c1 }, e: { r: r2, c: c2 } });
    const merges = [M(0, 0, 0, nC - 1)];
    for (let c = 0; c < nF; c++) merges.push(M(1, c, 2, c));
    for (let c = nF + nD; c < nC; c++) merges.push(M(1, c, 2, c));
    list.forEach((_, i) => {
      const r = 3 + i * 3;
      for (let c = 0; c < nF - 1; c++) merges.push(M(r, c, r + 2, c));
      for (let c = nF + nD; c < nC; c++) merges.push(M(r, c, r + 2, c));
    });
    ws['!merges'] = merges;

    // 서식
    const thin = { style: 'thin', color: { rgb: 'A6A6A6' } };
    const thick = { style: 'medium', color: { rgb: '404040' } };
    const lastRow = aoa.length - 1;
    for (let r = 1; r <= lastRow; r++) {
      for (let c = 0; c < nC; c++) {
        const ref = X.utils.encode_cell({ r, c });
        const cell = ws[ref] || (ws[ref] = { t: 's', v: '' });
        const d = c >= nF && c < nF + nD ? dates[c - nF] : null;
        const wd = d ? wdOf(d) : '';
        const head = r <= 2;
        const personEnd = !head && (r - 3) % 3 === 2;
        const s = {
          font: { sz: 9, bold: head || c === 1 },
          alignment: { horizontal: 'center', vertical: 'center' },
          border: {
            top: (r - 3) % 3 === 0 && !head ? thick : thin,
            bottom: personEnd || r === 2 ? thick : thin,
            left: wd === '월' ? thick : thin,
            right: thin,
          },
        };
        if (head) s.fill = { fgColor: { rgb: 'DDE6F4' } };
        if ((wd === '토' || wd === '일') && r === 2) s.font.color = { rgb: 'D00000' };
        if ((wd === '토' || wd === '일') && !head) s.fill = { fgColor: { rgb: 'F7F7F7' } };
        if (cell.v === '미퇴근') s.font.color = { rgb: 'D00000' };
        if (!head && (r - 3) % 3 === 2 && cell.t === 'n') cell.z = '0.0';
        if (c >= nF + nD && !head && cell.t === 'n' && c > nF + nD) cell.z = '0.0';
        cell.s = s;
      }
    }
    ws.A1.s = { font: { bold: true, sz: 14 }, alignment: { horizontal: 'left', vertical: 'center' } };
    ws['!cols'] = [{ wch: 5 }, { wch: 9 }, { wch: 11 }, { wch: 11 }, ...(JG ? [{ wch: 8 }] : []), { wch: 5 }, ...dates.map(() => ({ wch: 6 })), { wch: 7 }, { wch: 9 }, { wch: 9 }, { wch: 9 }];
    ws['!rows'] = [{ hpt: 26 }];

    // ===== 시트2: 일별 상세 (직원 × 날짜, 기록 없는 날은 빈칸) =====
    const detail = [['이름', '점포', ...(JG ? ['분류'] : []), '날짜', '요일', '근무 시작', '근무 종료', '출근', '퇴근', '연장근로시간(승인)', '총 근무시간', '미승인 초과', '비고']];
    list.forEach((p) => {
      dates.forEach((d) => {
        const r = rec.get(`${p.id}|${d}`);
        if (!r) { detail.push([p.name, branchName(p.branch_id), ...(JG ? [jobName(p.job_group_id)] : []), d, wdOf(d), '', '', '', '', '', '', '', '']); return; }
        const hrs = hoursFor(r.user_id, d);
        const reg = regularMs(r);
        const ot = otOf(r);
        const extra = r.clock_out ? unapprovedMsForRow(r, otReqs) : 0;
        const memo = [
          r.home_branch_id && r.home_branch_id !== r.branch_id ? `지원 근무(${branchName(r.home_branch_id)} 소속)` : '',
          hrs.off ? '휴무일 근무' : '', r.note || '',
        ].filter(Boolean).join(' / ');
        detail.push([p.name, r.branch?.name || branchName(r.branch_id), ...(JG ? [jobName(recJob(r))] : []), d, wdOf(d), tmLabel(hrs.start), tmLabel(hrs.end),
          hm(r.clock_in), r.clock_out ? hm(r.clock_out) : '미퇴근',
          r.clock_out ? hmDur(ot) : '', r.clock_out ? hmDur(reg + ot) : '',
          extra >= UNAPPROVED_SHOW_MS ? hmDur(extra) : '', memo]);
      });
    });
    const ws2 = makeSheet(X, detail, {});
    return { ws, ws2, list, branchTitle };
  }
  $('summary-csv-btn').addEventListener('click', (e) => exportAttendance('p', e.currentTarget));

  $('admin-records').addEventListener('click', (e) => {
    const lt = e.target.closest('[data-logt]')?.dataset.logt;
    if (lt) { e.stopPropagation(); const id = Number(lt); if (logOpen.has(id)) logOpen.delete(id); else logOpen.add(id); renderDaily(); return; }
    const id = e.target.closest('[data-edit]')?.dataset.edit;
    if (id) openEdit(dailyRows.find((r) => String(r.id) === id));
  });

  $('add-record-btn').addEventListener('click', () => openEdit(null));

  function openEdit(row) {
    editingId = row ? row.id : null;
    $('edit-title').textContent = row ? `출퇴근 기록 수정 - ${row.profile?.name || ''}` : '출퇴근 기록 수정';
    $('edit-user-wrap').hidden = !!row;
    $('edit-delete').hidden = !row;
    $('edit-in').value = row ? toInput(row.clock_in) : `${ymd(new Date())}T09:00`;
    $('edit-out').value = row ? toInput(row.clock_out) : '';
    $('edit-note').value = row?.note || '';
    if (!row && $('d-user').value) $('edit-user').value = $('d-user').value;
    showError($('edit-error'), '');
    $('edit-dialog').showModal();
  }
  $('edit-cancel').addEventListener('click', () => $('edit-dialog').close());

  $('edit-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      clock_in: fromInput($('edit-in').value),
      clock_out: fromInput($('edit-out').value),
      note: $('edit-note').value.trim() || null,
    };
    if (payload.clock_out && payload.clock_out < payload.clock_in) {
      return showError($('edit-error'), '퇴근 시간이 출근 시간보다 빠릅니다.');
    }
    const { error } = editingId
      ? await sb.from('attendance').update(payload).eq('id', editingId)
      : await sb.from('attendance').insert({ ...payload, user_id: $('edit-user').value });
    if (error) return showError($('edit-error'), errMsg(error));
    $('edit-dialog').close();
    reloadRecords();
    if (me && !isMgr()) { refreshToday(); loadMyRecords(); }
  });

  $('edit-delete').addEventListener('click', async () => {
    if (!editingId || !await uiConfirm('이 기록을 삭제하시겠습니까? 되돌릴 수 없습니다.')) return;
    const { error } = await sb.from('attendance').delete().eq('id', editingId);
    if (error) return showError($('edit-error'), errMsg(error));
    $('edit-dialog').close();
    reloadRecords();
  });

  // 일자별 근무현황 엑셀 (개인별과 같은 근태표 형식, 일자별 화면의 기간·점포·직원 조건)
  $('csv-btn').addEventListener('click', (e) => exportAttendance('d', e.currentTarget));

  // ---------------------------------------------------------------
  //  관리자: 초과근무 승인
  // ---------------------------------------------------------------
  // 대기 중 건수 배지
  async function loadOtBadge() {
    const { count, error } = await sb.from('overtime_requests').select('id', { count: 'exact', head: true }).eq('status', 'pending');
    const badge = $('ot-badge');
    badge.hidden = !!error || !count;
    badge.textContent = count ? String(count) : '';
  }

  let otRows = [];
  let otAtt = [];
  let otSeq = 0;
  async function loadOvertimeAdmin(quiet = false) {
    if (!$('o-from').value || !$('o-to').value) return;
    if (quiet !== true) oLimit = PAGE;
    const seq = ++otSeq;
    const tbody = $('ot-list');
    if (!quiet) tbody.innerHTML = '<tr><td colspan="10" class="empty">불러오는 중...</td></tr>';
    const fb = $('o-branch').value;
    const fu = $('o-user').value;
    const st = $('o-status').value;
    const from = $('o-from').value;
    const to = $('o-to').value;
    const ot = await fetchAll(() => {
      let q = sb.from('overtime_requests')
        .select('*, branch:branches!overtime_requests_branch_id_fkey(name), profile:profiles!overtime_requests_user_id_fkey(name), reviewer:profiles!overtime_requests_reviewed_by_fkey(name)')
        .gte('work_date', from).lte('work_date', to)
        .order('work_date', { ascending: false }).order('start_at', { ascending: true }).order('id');
      if (fb === 'none') q = q.is('branch_id', null);
      else if (fb) q = q.eq('branch_id', fb);
      if (fu) q = q.eq('user_id', fu);
      if (st) q = q.eq('status', st);
      return q;
    });
    // 실제 출퇴근 비교용 기록: 목록에 있는 직원 것만, 신청 날짜 범위만 (2026-12-07: 이전엔 전 점포 한 달 치를 통째로 받음)
    let att = { data: [], error: null };
    if (!ot.error && ot.data.length) {
      const ids = [...new Set(ot.data.map((q) => q.user_id))];
      const dates = ot.data.map((q) => q.work_date).sort();
      const aFrom = dates[0]; const aTo = shiftDate(dates[dates.length - 1], 1); // 자정 넘는 초과근무 대비 다음 날까지
      const chunks = [];
      for (let i = 0; i < ids.length; i += 150) chunks.push(ids.slice(i, i + 150)); // 주소 길이 제한 대비 150명씩
      const res = await Promise.all(chunks.map((c) => fetchAll(() => sb.from('attendance').select('id, user_id, work_date, clock_in, clock_out')
        .in('user_id', c).gte('work_date', aFrom).lte('work_date', aTo).order('id'))));
      const bad = res.find((r) => r.error);
      att = bad || { data: res.flatMap((r) => r.data), error: null };
    }
    if (seq !== otSeq) return;
    const error = ot.error || att.error;
    if (error) { tbody.innerHTML = `<tr><td colspan="10" class="empty">${esc(errMsg(error))}</td></tr>`; return; }
    otRows = ot.data.filter((q) => nameHit('o', q.profile?.name) && jobHit('o', staff.find((s) => s.id === q.user_id)?.job_group_id));
    otAtt = att.data;
    loadOtBadge();
    renderOvertimeAdmin();
  }

  let oLimit = PAGE;
  function renderOvertimeAdmin() {
    const tbody = $('ot-list');
    if (!otRows.length) { tbody.innerHTML = `<tr><td colspan="10" class="empty">${nameQ('o') ? `"${esc(nameQ('o'))}" 이름의 신청 내역이 없습니다.` : '신청 내역이 없습니다.'}</td></tr>`; kpiFill('ot-list', null); $('ot-summary').textContent = ''; return; }

    // 그 근무일의 실제 출퇴근 (해당 직원)
    const actualOf = (q) => otAtt.find((a) => a.user_id === q.user_id && a.work_date === q.work_date);
    let reqSum = 0;
    let recSum = 0;
    otRows.forEach((q) => { // 합계는 화면에 보이는 것과 상관없이 전체 기준
      if (q.status === 'approved') { reqSum += new Date(q.end_at) - new Date(q.start_at); recSum += recognizedOtMs(q, otAtt); }
    });
    tbody.innerHTML = otRows.slice(0, oLimit).map((q) => {
      const a = actualOf(q);
      const req = new Date(q.end_at) - new Date(q.start_at);
      const rec = recognizedOtMs(q, otAtt);
      const actual = a ? `${hm(a.clock_in)}~${a.clock_out ? hm(a.clock_out) : '<span class="tag-open">미퇴근</span>'}` : '<span class="muted">기록 없음</span>';
      const reviewed = q.reviewed_at ? `<span class="edited">${esc(q.reviewer?.name || '')} · ${ymd(q.reviewed_at).slice(5)} ${hm(q.reviewed_at)}${q.review_note ? `<br>${esc(q.review_note)}` : ''}</span>` : '';
      const mine = noSelf() && q.user_id === me.id;
      return `
      <tr class="rec" data-id="${q.id}">
        <td>${dateLabel(q.work_date)}</td>
        <td>${esc(q.branch?.name || '미지정')}</td>
        <td>${avName(q.profile?.name)}</td>
        <td>${otTimeLabel(q)} <span class="dist">${fmtDur(req)}</span></td>
        <td>${q.is_after ? '사후' : '사전'}</td>
        <td class="note">${esc(q.reason)}</td>
        <td>${actual}</td>
        <td>${q.status === 'approved' ? fmtDur(rec) : (q.status === 'pending' && a?.clock_out ? `<span class="muted">승인 시 ${fmtDur(overlapMs(+new Date(q.start_at), +new Date(q.end_at), +new Date(a.clock_in), +new Date(a.clock_out)))}</span>` : '-')}</td>
        <td>${otStatusTag(q.status)}</td>
        <td class="actions">${q.status !== 'pending' ? reviewed
          : (noSelf() && q.user_id === me.id) ? '<span class="muted small">매니저 처리</span>'
            : '<button class="btn small primary" data-ot-approve>승인</button><button class="btn small danger-outline" data-ot-reject>반려</button>'}</td>
        ${mSum(`<b>${esc(q.profile?.name)}</b><span class="ms-sub">${esc(q.branch?.name || '미지정')}</span>`,
          `${dateLabel(q.work_date)} ${otTimeLabel(q)} <span class="muted">(${fmtDur(req)} · ${q.is_after ? '사후' : '사전'})</span>`,
          q.status === 'pending' && !mine
            ? '<button class="btn small primary" data-ot-approve>승인</button><button class="btn small danger-outline" data-ot-reject>반려</button>'
            : otStatusTag(q.status))}
      </tr>`;
    }).join('') + moreRow('o', Math.min(oLimit, otRows.length), otRows.length, 10, '건');
    const pend = otRows.filter((q) => q.status === 'pending').length;
    kpiFill('ot-list', [['신청', `${otRows.length}건`, 'main'], ['대기', `${pend}건`, pend ? 'warn' : ''], ['승인 신청시간', fmtDur(reqSum)], ['인정 시간', fmtDur(recSum)]]);
    $('ot-summary').textContent = `${otRows.length}건${pend ? ` · 대기 ${pend}건` : ''} · 승인 신청시간 ${fmtDur(reqSum)} · 인정 시간 ${fmtDur(recSum)}`;
  }

  $('ot-list').addEventListener('click', async (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
    const q = otRows.find((x) => String(x.id) === tr.dataset.id);
    if (!q) return;
    let approve;
    let note;
    if (e.target.matches('[data-ot-approve]')) {
      note = await uiPrompt(`${q.profile?.name}님의 초과근무를 승인할까요?\n${dateLabel(q.work_date)} ${otTimeLabel(q)}`, '', '메모 (선택)');
      if (note === null) return;
      approve = true;
    } else if (e.target.matches('[data-ot-reject]')) {
      note = await uiPrompt(`${q.profile?.name}님의 초과근무를 반려할까요?\n${dateLabel(q.work_date)} ${otTimeLabel(q)}`, '', '반려 사유 (필수)');
      if (note === null) return;
      if (!note.trim()) return uiAlert('반려 사유를 입력하세요.');
      approve = false;
    } else return;
    tr.querySelectorAll('button').forEach((b) => { b.disabled = true; });
    const { error } = await sb.rpc('review_overtime', { p_id: q.id, p_approve: approve, p_note: note.trim() || null });
    if (error) { uiAlert(errMsg(error)); tr.querySelectorAll('button').forEach((b) => { b.disabled = false; }); return; }
    // 조용히 갱신: 펼쳐 둔 목록(더 보기)·날짜 접기 상태를 유지
    loadOvertimeAdmin(true);
    loadWork(true);
  });
  $('ot-list').addEventListener('click', (e) => {
    if (e.target.closest('[data-more]')) { oLimit += PAGE; renderOvertimeAdmin(); }
    else if (e.target.closest('[data-more-all]')) { oLimit = Infinity; renderOvertimeAdmin(); }
  });

  $('ot-csv-btn').addEventListener('click', () => {
    if (!otRows.length) return uiAlert('다운로드할 내용이 없습니다. 먼저 조회하세요.');
    const mins = (ms) => Math.floor(ms / 60000);
    const lines = [['근무일', '점포', '이름', '시작', '종료', '신청 시간(분)', '구분', '사유', '실제 출근', '실제 퇴근', '인정 시간(분)', '상태', '처리자', '처리일시', '메모']];
    otRows.slice().reverse().forEach((q) => {
      const a = otAtt.find((x) => x.user_id === q.user_id && x.work_date === q.work_date);
      lines.push([
        q.work_date, q.branch?.name || '미지정', q.profile?.name,
        `${ymd(q.start_at)} ${hm(q.start_at)}`, `${ymd(q.end_at)} ${hm(q.end_at)}`,
        mins(new Date(q.end_at) - new Date(q.start_at)), q.is_after ? '사후' : '사전', q.reason,
        a ? hm(a.clock_in) : '', a?.clock_out ? hm(a.clock_out) : '',
        q.status === 'approved' ? mins(recognizedOtMs(q, otAtt)) : '',
        OT_STATUS[q.status]?.[0] || q.status, q.reviewer?.name || '',
        q.reviewed_at ? `${ymd(q.reviewed_at)} ${hm(q.reviewed_at)}` : '', q.review_note || '',
      ]);
    });
    downloadXlsx(`초과근무_${$('o-from').value}_${$('o-to').value}.xlsx`, lines, { sheetName: '초과근무' });
  });

  // 권한: 일반 사용자(user) / 슈퍼바이저(supervisor, 소속 점포 관리) / 매니저(manager, 전체 관리)
  //  권역 매니저는 일반 사용자·슈퍼바이저만 지정 가능 (매니저 권한은 총괄만)
  // 포지션 방식(MGR_DIRECT_MODE 'position', 2026-12-04 시연): '일반 사용자' 대신 환급요원·점포관리요원 (기능은 같음, profiles.position)
  //   슈퍼바이저에게는 환급요원만 보이고, 점포관리요원은 권역·총괄 매니저만 관리
  const POS = MGR_DIRECT_MODE === 'position';
  const WORKER_ROLES = POS ? ['refund', 'store'] : ['user'];
  const ROLES = [...(POS ? [['refund', '환급요원'], ['store', '점포관리요원']] : [['user', '일반 사용자']]),
    ['supervisor', '슈퍼바이저'], ['region', '권역 매니저'], ['manager', '총괄 매니저']];
  const roleOf = (s) => (s.is_admin ? 'manager' : s.is_region_manager ? 'region' : s.is_branch_manager ? 'supervisor'
    : POS ? (s.position === 'store' ? 'store' : 'refund') : 'user');
  const roleOptions = (cur) => ROLES.filter(([v]) => isHQ() || WORKER_ROLES.includes(v) || v === 'supervisor' || v === cur)
    .map(([v, l]) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${l}</option>`).join('');
  const roleFlags = (role) => ({ is_admin: role === 'manager', is_region_manager: role === 'region', is_branch_manager: role === 'supervisor',
    ...(POS ? { position: role === 'refund' || role === 'store' ? role : null } : {}) });
  const isMgrRow = (s) => s.is_admin || s.is_region_manager; // 매니저 계정 (권역 매니저는 고칠 수 없음)

  // 직원 관리
  const staffOpen = new Set(); // 휴대폰 요약 카드에서 펼쳐 둔 직원 (다시 그려도 유지)
  // 20명씩 보여 주고 [더 보기]·[전체 보기] (2026-12-07: 5천 명을 한 번에 그리면 한참 멈춤 — 줄마다 점포 선택 목록이 있어서)
  let sLimit = PAGE;
  $('staff-list').addEventListener('click', (e) => {
    const more = e.target.closest('[data-more], [data-more-all]');
    if (more) { sLimit = more.dataset.moreAll ? Infinity : sLimit + PAGE; renderStaff(); return; }
    const td = e.target.closest('td.m-sum');
    if (!td || e.target.closest('button, input, select')) return;
    const tr = td.parentElement;
    tr.classList.toggle('open');
    if (tr.classList.contains('open')) staffOpen.add(tr.dataset.id); else staffOpen.delete(tr.dataset.id);
  });
  function renderStaff() {
    if (!me) return;
    const fb = $('s-branch').value;
    const curNa = $('na-branch').value;
    $('na-branch').innerHTML = branchOptions({ onlyActive: true });
    if ([...$('na-branch').options].some((o) => o.value === curNa)) $('na-branch').value = curNa;
    const curRole = $('na-role').value || WORKER_ROLES[0];
    $('na-role').innerHTML = roleOptions(null); // 권역 매니저: 일반 사용자(환급요원·점포관리요원)·슈퍼바이저만
    $('na-role').value = [...$('na-role').options].some((o) => o.value === curRole) ? curRole : WORKER_ROLES[0];
    updateNaMb();
    const statusKnown = authStatus.size > 0;
    // 삭제(퇴사) 처리된 직원은 [퇴사자 관리]에서 따로 관리
    const q = $('s-search').value.trim().toLowerCase();
    const hit = (s) => !q || s.name.toLowerCase().includes(q) || loginIdOf(s.email).toLowerCase().includes(q);
    const fj = $('s-job').value;
    const list = staff.filter((s) => matchBranch(s.branch_id, fb) && matchJob(s.job_group_id ?? null, fj) && !s.deleted_at && hit(s))
      .sort((a, b) => (isActive(b.id) - isActive(a.id)) || KO.compare(a.name, b.name));
    { const on = list.filter((s) => isActive(s.id)).length;
      kpiFill('staff-list', [['직원', `${list.length}명`, 'main'], ['사용 중', statusKnown ? `${on}명` : '-'], ['비활성', statusKnown ? `${list.length - on}명` : '-', statusKnown && list.length - on ? 'warn' : ''], ['슈퍼바이저', `${list.filter((s) => roleOf(s) === 'supervisor').length}명`]]); }
    $('staff-list').innerHTML = list.slice(0, sLimit).map((s) => {
      const st = authStatus.get(s.id);
      const active = isActive(s.id);
      const self = s.id === me.id;
      const locked = !self && isRegion() && isMgrRow(s); // 권역 매니저가 보는 다른 매니저 계정: 보기만
      const dis = locked ? 'disabled' : '';
      const last = st?.last_sign_in_at ? `${ymd(st.last_sign_in_at)} ${hm(st.last_sign_in_at)}` : (statusKnown ? '없음' : '-');
      const mb = mgrBranches.get(s.id);
      const mbInfo = isHQ() && s.is_region_manager && !s.is_admin
        ? `<button type="button" class="btn small mb-btn" data-mb>담당 점포 ${mb?.size || 0}곳</button>` : '';
      // 휴대폰: 2줄 요약 카드(이름·점포 / 권한·아이디·상태), 누르면 나머지 칸 펼침 (2026-12-03)
      const roleTxt = (ROLES.find(([v]) => v === roleOf(s)) || [, ''])[1];
      const stTxt = statusKnown ? (active ? '<span class="status-on">사용 중</span>' : '<span class="status-off">비활성</span>') : '';
      return `
      <tr data-id="${s.id}" class="rec ${active ? '' : 'inactive'}${staffOpen.has(s.id) ? ' open' : ''}">
        <td>${self || locked ? '' : `<input type="checkbox" class="s-check" ${staffChecked.has(s.id) ? 'checked' : ''}>`}</td>
        <td><input type="text" value="${esc(s.name)}" maxlength="30" data-field="name" ${dis}></td>
        <td><select data-field="branch_id" ${dis}>${branchOptions({ current: s.branch_id, onlyActive: true })}</select>${supportTags(s.id)}</td>
        ${FEATURE_JOB_GROUPS ? (isWorker(s) ? `<td><select data-field="job_group_id" ${dis}>${jobOptions(s.job_group_id ?? null)}</select></td>` : '<td><span class="muted small">-</span></td>') : ''}
        <td><input type="date" value="${esc(s.hire_date || '')}" data-field="hire_date" class="hire-input" ${dis}></td>
        <td>${esc(loginIdOf(s.email))}</td>
        <td>${statusKnown ? (active ? '<span class="status-on">사용 중</span>' : '<span class="status-off">비활성</span>') : '-'}</td>
        <td>${sessionInfo(s.id)}</td>
        <td class="edited">${last}</td>
        <td><select data-field="role" ${self ? 'disabled title="본인의 권한은 바꿀 수 없습니다"' : dis}>${roleOptions(roleOf(s))}</select>${mbInfo}</td>
        ${MGR_DIRECT_MODE && MGR_DIRECT_MODE !== 'position' ? `<td>${!isWorker(s) || roleOf(s) === 'supervisor' ? '<span class="muted small">-</span>'
          : MGR_DIRECT_MODE === 'staff' ? `<select data-field="mgr_direct" ${dis}><option value="">슈퍼바이저</option><option value="1" ${s.mgr_direct ? 'selected' : ''}>매니저 직접</option></select>`
          : `<span class="dir-toggle${isDirect(s) ? ' on' : ''}">${isDirect(s) ? '매니저 직접' : '슈퍼바이저'}</span>`}</td>` : ''}
        <td class="actions">
          ${locked ? '<span class="muted small">총괄 매니저만 수정</span>' : `
          <button class="btn small" data-save>저장</button>
          <button class="btn small" data-reset>비밀번호 초기화</button>
          ${self || active ? '' : '<button class="btn small" data-toggle="on">다시 사용</button>'}
          ${self ? '' : '<button class="btn small danger-outline" data-retire>퇴사 처리</button>'}`}
        </td>
        ${mSum(`<b>${esc(s.name)}</b><span class="ms-sub">${esc(branchName(s.branch_id))}</span>`, `${esc(roleTxt)}${isDirect(s) && !POS ? ' · 매니저 직접' : ''} ·${esc(loginIdOf(s.email))}`, stTxt)}
      </tr>`;
    }).join('') + moreRow('s', Math.min(sLimit, list.length), list.length, FEATURE_JOB_GROUPS ? 11 : 10, '명') || `<tr><td colspan="${FEATURE_JOB_GROUPS ? 11 : 10}" class="empty">${q ? `"${esc(q)}"에 해당하는 직원이 없습니다.` : '직원이 없습니다.'}</td></tr>`;
    renderJobGroups();
    renderSupports();
    updateLogoutButtons();
  }

  // ---- 로그인 중인 기기 수 / 강제 로그아웃 (매니저) ----
  let sessionMap = new Map(); // user_id -> { sessions, last_active }
  const staffChecked = new Set();
  function sessionInfo(id) {
    if (!sessionMap.loaded) return '-';
    const s = sessionMap.get(id);
    return s ? `<span class="status-on">로그인 ${s.sessions}대</span>` : '<span class="muted">-</span>';
  }
  async function loadSessions() {
    if (!isMgr()) return;
    const { data, error } = await sb.rpc('session_counts');
    if (error) return;
    sessionMap = new Map(data.map((r) => [r.user_id, r]));
    sessionMap.loaded = true;
  }
  function visibleStaffIds() {
    return [...$('staff-list').querySelectorAll('.s-check')].map((c) => c.closest('tr').dataset.id);
  }
  function updateLogoutButtons() {
    [...staffChecked].forEach((id) => { if (!staff.some((s) => s.id === id && !s.deleted_at)) staffChecked.delete(id); });
    const btn = $('s-logout-sel');
    btn.disabled = !staffChecked.size;
    btn.textContent = staffChecked.size ? `선택한 직원 로그아웃 (${staffChecked.size}명)` : '선택한 직원 로그아웃';
    const vis = visibleStaffIds();
    const all = $('s-check-all');
    all.checked = vis.length > 0 && vis.every((id) => staffChecked.has(id));
    all.indeterminate = !all.checked && vis.some((id) => staffChecked.has(id));
  }
  $('staff-list').addEventListener('change', (e) => {
    if (!e.target.matches('.s-check')) return;
    const id = e.target.closest('tr').dataset.id;
    if (e.target.checked) staffChecked.add(id); else staffChecked.delete(id);
    updateLogoutButtons();
  });
  // 직원 목록 엑셀 (2026-12-04 사용자): 점포명·이름·아이디·비밀번호·권한, 지금 화면의 점포·검색 조건 그대로
  // 비밀번호는 등록·초기화 때 저장한 값(DB 31절 staff_passwords). 그 전에 만든 계정은 빈칸
  $('s-export').addEventListener('click', async () => {
    const btn = $('s-export');
    btn.disabled = true;
    try {
      const { data, error } = await sb.rpc('staff_passwords_list');
      if (error) return uiAlert(errMsg(error));
      const pw = new Map((data || []).map((r) => [r.user_id, r.password]));
      const fb = $('s-branch').value, fj = $('s-job').value;
      const q = $('s-search').value.trim().toLowerCase();
      const list = staff.filter((s) => !s.deleted_at && matchBranch(s.branch_id, fb) && matchJob(s.job_group_id ?? null, fj)
        && (!q || s.name.toLowerCase().includes(q) || loginIdOf(s.email).toLowerCase().includes(q)))
        .map((s) => [s.branch_id ? branchName(s.branch_id) : '', s.name, loginIdOf(s.email), pw.get(s.id) || '', roleLabel(roleOf(s))])
        .sort((a, b) => a[0].localeCompare(b[0], 'ko') || a[1].localeCompare(b[1], 'ko'));
      if (!list.length) return uiAlert('내려받을 직원이 없습니다.');
      downloadXlsx(`직원목록_${ymd(new Date())}.xlsx`, [['점포명', '이름', '아이디', '비밀번호', '권한'], ...list],
        { sheetName: '직원 목록', textCols: [2, 3] });
    } finally { btn.disabled = false; }
  });
  $('s-search').addEventListener('input', () => { sLimit = PAGE; renderStaff(); });
  $('s-job').addEventListener('change', () => { sLimit = PAGE; renderStaff(); });
  $('s-check-all').addEventListener('change', (e) => {
    visibleStaffIds().forEach((id) => { if (e.target.checked) staffChecked.add(id); else staffChecked.delete(id); });
    renderStaff();
  });
  async function forceLogout(ids, label) {
    const { data, error } = await sb.rpc('force_logout', { p_user_ids: ids });
    if (error) return uiAlert(errMsg(error));
    uiAlert(`${label}\n로그인 ${data}건을 끊었습니다. 해당 기기는 1분 안에 로그인 화면으로 바뀌고, 출근·퇴근은 바로 막힙니다.`);
    staffChecked.clear();
    await loadSessions();
    renderStaff();
  }
  $('s-logout-sel').addEventListener('click', async () => {
    const names = staff.filter((s) => staffChecked.has(s.id)).map((s) => s.name);
    if (!names.length) return;
    const shown = names.length > 10 ? `${names.slice(0, 10).join(', ')} 외 ${names.length - 10}명` : names.join(', ');
    if (!await uiConfirm(`선택한 ${names.length}명을 모든 기기에서 로그아웃시킵니다.\n(${shown})\n\n계속할까요?`)) return;
    forceLogout([...staffChecked], `${names.length}명을 로그아웃시켰습니다.`);
  });
  $('s-logout-all').addEventListener('click', async () => {
    if (!await uiConfirm('본인을 뺀 모든 직원을 모든 기기에서 로그아웃시킵니다.\n직원들은 다시 로그인해야 합니다.\n\n계속할까요?')) return;
    forceLogout(null, '본인을 뺀 전체 직원을 로그아웃시켰습니다.');
  });

  // 아이디는 항상 소문자로 저장되므로 입력하는 즉시 소문자로 바꿔서 보여줌
  $('na-id').addEventListener('input', (e) => {
    const el = e.target;
    const lower = el.value.toLowerCase();
    if (lower !== el.value) {
      const pos = el.selectionStart;
      el.value = lower;
      el.setSelectionRange(pos, pos);
    }
  });

  // 직원 추가
  $('staff-add-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const msg = $('na-msg');
    const btn = e.submitter; btn.disabled = true;
    msg.hidden = true;
    const loginId = $('na-id').value.trim().toLowerCase();
    const name = $('na-name').value.trim();
    const flags = roleFlags($('na-role').value);
    if (flags.is_branch_manager && !$('na-branch').value) {
      msg.textContent = '슈퍼바이저는 소속 점포가 있어야 합니다. 점포를 선택하세요.';
      msg.className = 'msg err'; msg.hidden = false; btn.disabled = false;
      return;
    }
    if (flags.is_region_manager && !naMb.size) {
      msg.textContent = '권역 매니저는 담당 점포를 1곳 이상 선택해야 합니다. [담당 점포 선택]을 누르세요.';
      msg.className = 'msg err'; msg.hidden = false; btn.disabled = false;
      return;
    }
    try {
      const created = await staffApi({
        action: 'create',
        login_id: loginId,
        domain: CFG.EMAIL_DOMAIN,
        name,
        password: $('na-pw').value,
        branch_id: $('na-branch').value || null,
        hire_date: $('na-hire').value || null,
        ...(FEATURE_JOB_GROUPS ? { job_group_id: $('na-job').value || null } : {}),
        ...(MGR_DIRECT_MODE === 'staff' ? { mgr_direct: !!$('na-direct').value && !flags.is_admin && !flags.is_region_manager && !flags.is_branch_manager } : {}),
        ...flags,
      });
      // 권역 매니저: 고른 담당 점포 저장
      let mbNote = '';
      if (flags.is_region_manager && created?.id) {
        const { error: mbErr } = await sb.from('manager_branches').insert([...naMb].map((b) => ({ user_id: created.id, branch_id: b })));
        mbNote = mbErr ? `\n※ 담당 점포 저장 실패: ${errMsg(mbErr)} → 직원 목록의 [담당 점포] 버튼으로 다시 지정하세요.` : ` 담당 점포 ${naMb.size}곳을 지정했습니다.`;
      }
      msg.textContent = `${name}(${loginId}) 직원을 추가했습니다. 아이디와 초기 비밀번호를 직원에게 전달하세요.${mbNote}`;
      msg.className = 'msg ok';
      $('staff-add-form').reset();
      naMb = new Set(); updateNaMb();
      await Promise.all([loadStaff(), loadAuthStatus()]);
      renderStaff();
    } catch (err) {
      msg.textContent = err.message;
      msg.className = 'msg err';
    } finally {
      msg.hidden = false;
      btn.disabled = false;
    }
  });

  // ---------------------------------------------------------------
  //  직원 일괄 등록 (엑셀/CSV 명단 → 검사 → 50명씩 나눠 등록 → 결과 파일)
  // ---------------------------------------------------------------
  const BULK_HEAD = FEATURE_JOB_GROUPS
    ? ['이름', '아이디', '점포', '입사일', '분류', '권한', '초기 비밀번호']
    : ['이름', '아이디', '점포', '입사일', '권한', '초기 비밀번호'];
  const BULK_TEXT_COLS = FEATURE_JOB_GROUPS ? [1, 3, 6] : [1, 3, 5]; // 아이디·입사일·비밀번호 칸은 텍스트 서식
  // 입사일: 2024-01-02 / 2024.1.2 / 2024/1/2 / 24-1-2 / 1/2/24(엑셀 날짜) → 'YYYY-MM-DD', 비어 있으면 '', 틀리면 null
  function parseHireDate(v) {
    const s = String(v ?? '').trim();
    if (!s) return '';
    let y; let m; let d;
    let k = s.match(/^(\d{2,4})[-./년\s]+(\d{1,2})[-./월\s]+(\d{1,2})일?$/);
    if (k) [, y, m, d] = k;
    else if ((k = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/))) [, m, d, y] = k;
    else if ((k = s.match(/^(\d{4})(\d{2})(\d{2})$/))) [, y, m, d] = k;
    else return null;
    y = Number(y); if (y < 100) y += 2000;
    const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const t = new Date(`${iso}T12:00:00Z`);
    return !Number.isNaN(+t) && t.toISOString().slice(0, 10) === iso && y >= 1950 && y <= 2100 ? iso : null;
  }
  const BULK_MAX = 2000;
  let bulkRows = [];      // { line, name, id, branchName, branchId, roleText, role, pw, errors[], status, msg }
  let bulkDone = false;

  let xlsxLoading = null;
  function loadXlsx() {
    if (window.XLSX) return Promise.resolve();
    if (xlsxLoading) return xlsxLoading;
    xlsxLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      // xlsx-js-style: SheetJS에 칸 서식(테두리·색·글꼴)을 더한 판 (읽기·쓰기 모두 SheetJS와 같음)
      s.src = 'https://cdn.jsdelivr.net/npm/xlsx-js-style@1.2.0/dist/xlsx.bundle.js';
      s.onload = () => resolve();
      s.onerror = () => { xlsxLoading = null; reject(new Error('엑셀 읽기 도구를 불러오지 못했습니다. 인터넷 연결을 확인하세요.')); };
      document.head.appendChild(s);
    });
    return xlsxLoading;
  }

  const ROLE_WORDS = { ...(POS ? { 환급요원: 'refund', 환급: 'refund', 점포관리요원: 'store', '점포 관리 요원': 'store', 점포관리: 'store' } // 포지션 방식: 권한 필수
    : { '': 'user', 일반: 'user', '일반 사용자': 'user', 일반사용자: 'user', 사용자: 'user', 직원: 'user', user: 'user' }),
    슈퍼바이저: 'supervisor', supervisor: 'supervisor', 매니저: 'manager', manager: 'manager', '총괄 매니저': 'manager', 총괄매니저: 'manager', 총괄: 'manager',
    '권역 매니저': 'region', 권역매니저: 'region', 권역: 'region', region: 'region' };
  const roleLabel = (r) => (ROLES.find(([v]) => v === r) || [, '?'])[1];

  $('bulk-template').addEventListener('click', async () => {
    await loadBranches();
    const guide = [
      ['칸', '필수', '설명', '예시'],
      ['이름', '필수', '30자 이내', '홍길동'],
      ['아이디', '선택', `영문·숫자·. _ - 로 2~30자 (대문자는 소문자로 저장, 로그인은 대소문자 구분 없음). 비우면 이름을 여권 로마자 표기로 바꿔 자동으로 만듭니다 (홍길동 → honggildong, 겹치면 뒤에 숫자). 로그인할 때 이 아이디만 입력합니다. (@${CFG.EMAIL_DOMAIN || ''})`, 'Admin1 / 00123 / (비움)'],
      ['점포', '선택', '칸의 ▼ 목록에서 고릅니다 (아래 [사용 중인 점포]와 같음). 비우면 점포 미지정', branches.find((b) => b.is_active)?.name || '본사'],
      ['입사일', '선택', '2024-01-02 형식 (2024.1.2, 24-1-2도 가능). 근태표 엑셀에 표시됩니다', '2024-01-02'],
      ...(FEATURE_JOB_GROUPS ? [['분류', '선택', '아래 [분류 목록] 이름을 그대로 적습니다 (직원 관리 → 직원 분류에서 만든 이름). 비우면 미지정', jobGroups[0]?.name || '판매']] : []),
      POS ? ['권한', '필수', isHQ() ? '칸의 ▼ 목록에서 고릅니다 (환급요원 / 점포관리요원 / 슈퍼바이저 / 권역 매니저 / 총괄 매니저). 슈퍼바이저에게는 환급요원만 보이고, 점포관리요원은 권역·총괄 매니저가 관리합니다. 슈퍼바이저는 점포 필수. 권역 매니저의 담당 점포는 등록 후 직원 목록에서 지정'
        : '칸의 ▼ 목록에서 고릅니다 (환급요원 / 점포관리요원 / 슈퍼바이저). 점포는 담당 점포 중에서 필수', '환급요원']
      : ['권한', '선택', isHQ() ? '일반 사용자 / 슈퍼바이저 / 권역 매니저 / 총괄 매니저 중 하나. 비우면 일반 사용자. 슈퍼바이저는 점포 필수. 권역 매니저의 담당 점포는 등록 후 직원 목록에서 지정'
        : '일반 사용자 / 슈퍼바이저 중 하나. 비우면 일반 사용자. 점포는 담당 점포 중에서 필수', '일반 사용자'],
      ['초기 비밀번호', '필수', '8자 이상. 직원이 처음 로그인할 때 쓰는 비밀번호', ''],
      [],
      [isRegion() ? '사용 중인 점포 (담당 점포)' : '사용 중인 점포'],
      ...scopeBranches().filter((b) => b.is_active).map((b) => [b.name]),
      ...(FEATURE_JOB_GROUPS ? [[], ['분류 목록'], ...jobGroups.map((g) => [g.name])] : []),
    ];
    // 권한 칸은 엑셀 드롭다운으로 고름 (2026-12-04 사용자), 목록 밖 값은 막음
    const roleCol = colName(BULK_HEAD.indexOf('권한'));
    const roles = ROLES.filter(([v]) => isHQ() || WORKER_ROLES.includes(v) || v === 'supervisor').map(([, l]) => l);
    // 점포 칸도 드롭다운 (2026-12-04 사용자): 점포가 많으면 글자 수 제한이 있어 시트 '점포 목록'을 참조
    const storeCol = colName(BULK_HEAD.indexOf('점포'));
    const stores = scopeBranches().filter((b) => b.is_active);
    const lists = [{ sqref: `${roleCol}2:${roleCol}${BULK_MAX + 1}`, src: `"${roles.join(',')}"`, strict: true }];
    const sheets = [{ name: '작성 안내', lines: guide }];
    if (stores.length) {
      sheets.push({ name: '점포 목록', lines: [['점포'], ...stores.map((b) => [b.name])] });
      lists.push({ sqref: `${storeCol}2:${storeCol}${BULK_MAX + 1}`, src: `'점포 목록'!$A$2:$A$${stores.length + 1}`, strict: true });
    }
    // 아이디·비밀번호 칸은 텍스트 서식 (00123 같은 사번이 123으로 바뀌지 않게)
    downloadXlsx('직원_일괄등록_양식.xlsx', [BULK_HEAD], {
      sheetName: '직원 명단', textCols: BULK_TEXT_COLS, blankRows: BULK_MAX, filter: false,
      sheets, lists,
    });
  });

  // 파일 → 2차원 배열 (CSV는 UTF-8이 아니면 엑셀 기본 한글 인코딩(EUC-KR)으로 읽음)
  async function readSheet(file) {
    await loadXlsx();
    const buf = await file.arrayBuffer();
    let wb;
    if (/\.csv$/i.test(file.name)) {
      let text;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); }
      catch (_) { text = new TextDecoder('euc-kr').decode(buf); }
      wb = window.XLSX.read(text.replace(/^﻿/, ''), { type: 'string', raw: true });
    } else {
      wb = window.XLSX.read(buf, { type: 'array' });
    }
    const ws = wb.Sheets[wb.SheetNames[0]];
    return window.XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '' });
  }

  function parseBulk(table) {
    const norm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
    const hi = table.findIndex((r) => r.map(norm).includes('이름') && r.map(norm).includes('아이디'));
    if (hi < 0) throw new Error('첫 줄에 "이름", "아이디" 칸 제목이 있는 양식을 사용하세요. ([양식 내려받기])');
    const head = table[hi].map(norm);
    const col = (...names) => head.findIndex((h) => names.includes(h));
    const c = { name: col('이름'), id: col('아이디'), branch: col('점포', '소속 점포', '소속점포', '점포명', '지점', '소속 지점', '소속지점', '지점명'), /* 예전 양식(지점)도 읽음 */ hire: col('입사일'), job: FEATURE_JOB_GROUPS ? col('분류', '근무조', '직무') : -1, role: col('권한'), pw: col('초기 비밀번호', '초기비밀번호', '비밀번호') };
    const rows = [];
    table.slice(hi + 1).forEach((r, k) => {
      const get = (i) => (i < 0 ? '' : norm(r[i]));
      if (![c.name, c.id, c.branch, c.hire, c.job, c.role, c.pw].some((i) => get(i))) return; // 빈 줄
      rows.push({ line: hi + k + 2, name: get(c.name), id: get(c.id).toLowerCase(), branchName: get(c.branch), hireText: get(c.hire), jobText: get(c.job), roleText: get(c.role), pw: c.pw < 0 ? '' : String(r[c.pw] ?? '').trim() });
    });
    if (!rows.length) throw new Error('명단이 비어 있습니다.');
    if (rows.length > BULK_MAX) throw new Error(`한 번에 ${BULK_MAX}명까지 등록할 수 있습니다. 파일을 나눠서 올려 주세요. (현재 ${rows.length}명)`);
    return rows;
  }

  // ---- 한글 이름 → 영문 아이디 (2026-12-04 사용자) ----
  //  외교부 여권 '추천 로마자 성명 검색'(passport.go.kr, 문체부 고시 제2024-0027호)의 첫 번째 추천 표기를 따름.
  //  성은 그 사이트가 첫 번째로 보여 주는 표기(김 GIM, 이 LEE, 박 BAK, 최 CHOE …), 이름은 글자 사이 소리 규칙을
  //  그 사이트 결과에 맞춘 표(2026-12-04 실제 조회로 확인)대로. 아이디 = 성+이름 붙여서 소문자 (홍길동 → honggildong)
  const RM_SUR = { 김: 'gim', 이: 'lee', 박: 'bak', 최: 'choe', 정: 'jeong', 강: 'kang', 조: 'jo', 윤: 'yun', 장: 'jang', 임: 'im', 한: 'han', 오: 'oh', 서: 'seo', 신: 'shin', 권: 'gwon', 황: 'hwang', 안: 'an', 송: 'song', 전: 'jeon', 홍: 'hong', 유: 'yu', 고: 'go', 문: 'mun', 양: 'yang', 손: 'son', 배: 'bae', 백: 'baek', 허: 'heo', 남: 'nam', 심: 'sim', 노: 'noh', 하: 'ha', 곽: 'gwak', 성: 'seong', 차: 'cha', 주: 'ju', 우: 'woo', 구: 'gu', 민: 'min', 류: 'ryu', 나: 'na', 진: 'jin', 지: 'ji', 엄: 'eom', 채: 'chae', 원: 'won', 천: 'cheon', 방: 'bang', 공: 'gong', 현: 'hyeon', 함: 'ham', 변: 'byeon', 염: 'yeom', 여: 'yeo', 추: 'chu', 도: 'do', 소: 'so', 석: 'seok', 선: 'seon', 설: 'seol', 마: 'ma', 길: 'gil', 연: 'yeon', 위: 'wi', 표: 'pyo', 명: 'myeong', 기: 'gi', 반: 'ban', 라: 'ra', 왕: 'wang', 금: 'geum', 옥: 'ock', 육: 'yuk', 인: 'in', 맹: 'maeng', 제: 'je', 모: 'mo', 탁: 'tak', 국: 'guk', 어: 'eo', 은: 'eun', 편: 'pyeon', 용: 'yong', 예: 'ye', 경: 'gyung', 봉: 'bong', 사: 'sa', 부: 'bu', 피: 'pi', 감: 'gam', 승: 'seung', 시: 'si', 두: 'du', 계: 'gye', 범: 'beom', 태: 'tae', 내: 'nae', 단: 'dan', 려: 'ryeo', 견: 'gyeon', 빈: 'been', 호: 'ho', 묵: 'muk', 목: 'mok', 형: 'hyeong', 좌: 'jwa', 갈: 'gal', 순: 'sun', 황보: 'hwangbo', 남궁: 'namgung', 제갈: 'jegal', 선우: 'seonu', 독고: 'dokgo', 사공: 'sagong', 서문: 'seomun', 동방: 'dongbang' };
  const RM_INI = ['g', 'kk', 'n', 'd', 'tt', 'r', 'm', 'b', 'pp', 's', 'ss', '', 'j', 'jj', 'ch', 'k', 't', 'p', 'h'];
  const RM_VOW = ['a', 'ae', 'ya', 'yae', 'eo', 'e', 'yeo', 'ye', 'o', 'wa', 'wae', 'oe', 'yo', 'u', 'wo', 'we', 'wi', 'yu', 'eu', 'ui', 'i'];
  // 받침(0=없음, 1ㄱ 2ㄲ 3ㄳ 4ㄴ 5ㄵ 6ㄶ 7ㄷ 8ㄹ 9ㄺ 10ㄻ 11ㄼ 12ㄽ 13ㄾ 14ㄿ 15ㅀ 16ㅁ 17ㅂ 18ㅄ 19ㅅ 20ㅆ 21ㅇ 22ㅈ 23ㅊ 24ㅋ 25ㅌ 26ㅍ 27ㅎ)
  const RM_FIN = ['', 'k', 'k', 'k', 'n', 'n', 'n', 't', 'l', 'k', 'm', 'l', 'l', 'l', 'p', 'l', 'm', 'p', 'p', 't', 't', 'ng', 't', 't', 'k', 't', 'p', 't'];
  // 뒤 글자가 모음(ㅇ)으로 시작할 때: [앞 글자에 남는 소리, 넘어가는 소리]
  const RM_LINK = { 1: ['', 'g'], 2: ['', 'kk'], 3: ['k', 's'], 4: ['', 'n'], 5: ['n', 'j'], 6: ['n', ''], 7: ['', 'd'], 8: ['', 'l'], 9: ['l', 'g'], 10: ['l', 'm'], 11: ['l', 'b'], 12: ['l', 's'], 13: ['l', 't'], 14: ['l', 'p'], 15: ['', 'r'], 16: ['', 'm'], 17: ['', 'b'], 18: ['p', 's'], 19: ['', 's'], 20: ['', 'ss'], 21: ['ng', ''], 22: ['', 'j'], 23: ['', 'ch'], 24: ['', 'k'], 25: ['', 't'], 26: ['', 'p'], 27: ['', ''] };
  function rmPair(f, i, v) { // f: 앞 받침, i: 뒤 첫소리(0~18), v: 뒤 모음 → [받침 소리, 첫소리]
    if (!f) return ['', RM_INI[i]];
    if (i === 11) { // ㅇ (모음으로 시작)
      if (v === 20 && f === 7) return ['', 'j'];   // 굳이 guji
      if (v === 20 && f === 25) return ['', 'ch'];  // 같이 gachi
      return RM_LINK[f];
    }
    if (i === 18) { // ㅎ
      if (f === 7 || f === 25) return ['', 't'];    // 닫혀 datyeo, 밭해 batae
      if (f === 27) return ['t', 'h'];
      return [RM_FIN[f], 'h'];                      // 묵호 mukho, 집현 jiphyeon
    }
    if (f === 27) { // ㅎ 받침 + ㄱㄷㅈ → 거센소리, ㄴ → nn
      if (i === 0) return ['', 'k']; if (i === 3) return ['', 't']; if (i === 12) return ['', 'ch']; if (i === 2) return ['n', 'n'];
    }
    if (i === 2 || i === 6) { // ㄴ ㅁ 앞 (콧소리되기: 그 사이트 결과 기준)
      if ([7, 19, 20, 22, 25].includes(f)) return ['n', RM_INI[i]];          // 옷매 onmae, 닫는 danneun
      if (f === 17 || f === 18) return ['m', RM_INI[i]];                    // 밥물 bammul, 없는 eomneun
      if (f === 9) return i === 2 ? ['l', 'l'] : ['ng', 'm'];               // 읽는 illeun, 닭만 dangman
      if (f === 24 && i === 6) return ['ng', 'm'];                          // 부엌문 bueongmun
    }
    if (i === 5) { // ㄹ 앞
      if (f === 8) return ['l', 'l'];                                       // 별래 byeollae
      if (f === 17 || f === 26) return ['m', 'n'];                          // 법률 beomnyul, 옆리 yeomni
      if ([7, 19, 22, 23].includes(f)) return ['n', 'n'];                   // 옷리 onni, 꽃량 kkonnyang
      if (f === 25) return ['l', 'l'];                                      // 밭례 ballye
    }
    return [RM_FIN[f], RM_INI[i]];
  }
  function romanizeGiven(s) {
    const sy = [...s].map((ch) => { const c = ch.charCodeAt(0) - 0xAC00; return c >= 0 && c < 11172 ? { i: Math.floor(c / 588), v: Math.floor((c % 588) / 28), f: c % 28 } : null; });
    if (sy.some((x) => !x)) return '';
    let out = '';
    sy.forEach((x, k) => {
      const prev = sy[k - 1];
      const ini = prev ? rmPair(prev.f, x.i, x.v)[1] : RM_INI[x.i];
      const next = sy[k + 1];
      const fin = next ? rmPair(x.f, next.i, next.v)[0] : RM_FIN[x.f];
      out += ini + RM_VOW[x.v] + fin;
    });
    return out;
  }
  // 이름 → 아이디 바탕. 한글 이름이 아니면 영문·숫자만 소문자로 (예: Amy → amy)
  function nameToId(name) {
    const n = String(name || '').replace(/\s+/g, '');
    if (/^[가-힣]{2,}$/.test(n)) {
      const two = n.length >= 3 && RM_SUR[n.slice(0, 2)] ? 2 : 1;
      const sur = RM_SUR[n.slice(0, two)] || romanizeGiven(n.slice(0, two));
      return (sur + romanizeGiven(n.slice(two))).slice(0, 28);
    }
    const a = n.toLowerCase().replace(/[^a-z0-9._-]/g, '');
    return a.length >= 2 ? a.slice(0, 28) : '';
  }

  function checkBulk(rows) {
    const taken = new Set();
    staff.filter((s) => !s.deleted_at).forEach((s) => taken.add(loginIdOf(s.email)));
    authStatus.forEach((u) => { if (u.email) taken.add(loginIdOf(u.email)); });
    // 아이디 칸이 비어 있으면 이름으로 만듦. 이미 있는 아이디·파일 안 아이디와 겹치면 뒤에 2, 3 … (직접 적은 아이디가 우선)
    rows.forEach((r) => { if (r.idAuto) { r.id = ''; r.idAuto = false; } });
    const used = new Set([...taken, ...rows.map((r) => r.id).filter(Boolean)]);
    rows.forEach((r) => {
      if (r.id || !r.name) return;
      const base = nameToId(r.name);
      if (!base) return;
      let id = base;
      for (let n = 2; used.has(id); n++) id = `${base}${n}`;
      used.add(id); r.id = id; r.idAuto = true;
    });
    const count = new Map();
    rows.forEach((r) => count.set(r.id, (count.get(r.id) || 0) + 1));
    rows.forEach((r) => {
      const e = [];
      if (!r.name) e.push('이름 없음'); else if (r.name.length > 30) e.push('이름 30자 초과');
      if (!r.id) e.push('아이디 없음');
      else if (!/^[a-z0-9._-]{2,30}$/.test(r.id)) e.push('아이디는 영문·숫자·._- 2~30자');
      else if (taken.has(r.id)) e.push('이미 사용 중인 아이디');
      else if (count.get(r.id) > 1) e.push('파일 안에서 아이디 중복');
      r.branchId = null;
      if (r.branchName) {
        const b = branches.find((x) => x.name === r.branchName);
        if (!b) e.push(`없는 점포 "${r.branchName}"`);
        else if (!b.is_active) e.push(`사용 중지된 점포 "${r.branchName}"`);
        else if (isRegion() && !myScope.has(b.id)) e.push(`담당 점포가 아님 "${r.branchName}"`);
        else r.branchId = b.id;
      } else if (isRegion()) e.push('점포 필수 (담당 점포 중에서)');
      r.jobId = null;
      if (r.jobText) {
        const g = jobGroups.find((x) => x.name === r.jobText);
        if (!g) e.push(`없는 분류 "${r.jobText}"`); else r.jobId = g.id;
      }
      r.hire = parseHireDate(r.hireText);
      if (r.hire === null) e.push(`입사일 "${r.hireText}" 형식 오류 (예: 2024-01-02)`);
      r.role = ROLE_WORDS[r.roleText.replace(/\s+/g, ' ')] || ROLE_WORDS[r.roleText.toLowerCase()];
      if (!r.role) e.push(r.roleText ? `권한 "${r.roleText}"을(를) 알 수 없음` : '권한 필수');
      else if (r.role === 'supervisor' && !r.branchId) e.push('슈퍼바이저는 점포 필수');
      else if (!isHQ() && (r.role === 'manager' || r.role === 'region')) e.push('매니저 권한은 총괄 매니저만 지정');
      // 초기 비밀번호는 올리는 사람이 직접 입력 (자동 생성 없음, 2026-12-04 사용자)
      if (!r.pw) e.push('초기 비밀번호 필수');
      else if (r.pw.length < 8) e.push('비밀번호 8자 이상');
      r.errors = e;
      r.status = e.length ? 'invalid' : 'ready';
      r.msg = e.join(', ');
    });
  }

  function renderBulk() {
    const ok = bulkRows.filter((r) => r.status === 'ready').length;
    const bad = bulkRows.filter((r) => r.status === 'invalid').length;
    const done = bulkRows.filter((r) => r.status === 'done').length;
    const fail = bulkRows.filter((r) => r.status === 'fail').length;
    const sum = $('bulk-summary');
    if (bulkDone) {
      sum.textContent = `등록 완료: 성공 ${done}명${fail ? ` · 실패 ${fail}명` : ''}${bad ? ` · 검사 오류로 제외 ${bad}명` : ''}. [결과 파일 내려받기]로 아이디·초기 비밀번호를 받아 직원에게 전달하세요.`;
      sum.className = `msg ${fail ? 'err' : 'ok'}`;
    } else {
      sum.textContent = `총 ${bulkRows.length}명 · 등록 가능 ${ok}명${bad ? ` · 오류 ${bad}명 (오류가 있는 직원은 등록되지 않습니다. 파일을 고쳐 다시 올릴 수 있습니다)` : ''}`;
      sum.className = `msg ${bad ? 'err' : 'ok'}`;
    }
    $('bulk-run').hidden = bulkDone;
    $('bulk-run').disabled = !ok;
    $('bulk-run').textContent = `${ok}명 등록`;
    $('bulk-result').hidden = !bulkDone;
    // 오류·실패를 위로
    const order = { invalid: 0, fail: 0, ready: 1, done: 2 };
    const list = bulkRows.slice().sort((a, b) => order[a.status] - order[b.status] || a.line - b.line);
    $('bulk-list').innerHTML = list.map((r) => {
      const cls = r.status === 'invalid' || r.status === 'fail' ? 'bulk-err' : r.status === 'done' ? 'bulk-done' : '';
      const res = r.status === 'invalid' ? `<span class="bulk-bad">${esc(r.msg)}</span>`
        : r.status === 'fail' ? `<span class="bulk-bad">등록 실패: ${esc(r.msg)}</span>`
          : r.status === 'done' ? '<span class="bulk-good">등록됨</span>' : '<span class="muted">등록 가능</span>';
      return `<tr class="${cls}"><td class="num">${r.line}</td><td>${esc(r.name)}</td><td>${esc(r.id)}${r.idAuto ? ' <span class="muted">(자동)</span>' : ''}</td><td>${esc(r.branchName || '(미지정)')}</td><td>${esc(r.hire || r.hireText || '')}</td>${FEATURE_JOB_GROUPS ? `<td>${esc(r.jobText || '')}</td>` : ''}
        <td>${r.role ? roleLabel(r.role) : esc(r.roleText)}</td><td>${r.pw ? '입력됨' : '<span class="muted">없음</span>'}</td><td>${res}</td></tr>`;
    }).join('');
  }

  $('bulk-file').addEventListener('change', (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (file) handleBulkFile(file);
  });
  // 끌어다 놓기로 올리기 (상자 밖에 잘못 놓아도 브라우저가 파일을 열어 화면이 바뀌지 않게 막음)
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());
  const drop = $('bulk-drop');
  ['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); if (t === 'drop' || !drop.contains(e.relatedTarget)) drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    if (!/\.(xlsx|xls|csv)$/i.test(file.name)) return uiAlert('엑셀(.xlsx) 또는 CSV 파일만 올릴 수 있습니다.');
    handleBulkFile(file);
  });
  async function handleBulkFile(file) {
    $('bulk-file-name').textContent = `올린 파일: ${file.name}`;
    bulkDone = false;
    $('bulk-preview').hidden = true;
    try {
      await Promise.all([loadBranches(), loadStaff()]);
      bulkRows = parseBulk(await readSheet(file));
      checkBulk(bulkRows);
      renderBulk();
      $('bulk-preview').hidden = false;
    } catch (err) {
      bulkRows = [];
      uiAlert(err.message);
    }
  }

  $('bulk-clear').addEventListener('click', async () => {
    if (bulkRows.length && !bulkDone && !await uiConfirm('명단을 닫을까요? (아직 등록하지 않았습니다)')) return;
    bulkRows = []; bulkDone = false;
    $('bulk-preview').hidden = true;
    $('bulk-file-name').textContent = '';
  });

  $('bulk-run').addEventListener('click', async () => {
    const todo = bulkRows.filter((r) => r.status === 'ready');
    if (!todo.length) return;
    const bad = bulkRows.length - todo.length;
    if (!await uiConfirm(`${todo.length}명을 등록합니다.${bad ? `\n(오류 ${bad}명은 제외)` : ''}\n계속할까요?`)) return;
    showBusy('직원 등록 중', '');
    $('busy-text').dataset.retry = '1';
    const CHUNK = 50;
    try {
      for (let i = 0; i < todo.length; i += CHUNK) {
        $('busy-text').textContent = `${i} / ${todo.length}명 완료\n화면을 닫지 말고 기다려 주세요.`;
        const part = todo.slice(i, i + CHUNK);
        let results = null;
        for (let attempt = 1; attempt <= 3 && !results; attempt++) {
          try {
            const d = await staffApi({
              action: 'bulk_create',
              domain: CFG.EMAIL_DOMAIN,
              rows: part.map((r) => ({ login_id: r.id, name: r.name, password: r.pw, branch_id: r.branchId, hire_date: r.hire || null, ...(FEATURE_JOB_GROUPS ? { job_group_id: r.jobId } : {}), ...roleFlags(r.role) })),
            });
            results = d.results;
          } catch (err) {
            if (attempt === 3) part.forEach((r) => { r.status = 'fail'; r.msg = err.message; });
            else await sleep(2000 * attempt);
          }
        }
        // 응답을 못 받았어도 서버에서는 만들어졌을 수 있음 → 다시 보내면 '이미 사용 중'이 되므로 그 경우도 실패로 남기고 목록에서 확인
        (results || []).forEach((res, k) => {
          const r = part[k];
          if (res && res.ok) { r.status = 'done'; r.msg = ''; }
          else { r.status = 'fail'; r.msg = res?.error || '알 수 없는 오류'; }
        });
      }
    } finally {
      hideBusy();
    }
    bulkDone = true;
    renderBulk();
    await Promise.all([loadStaff(), loadAuthStatus()]);
    renderStaff();
  });

  $('bulk-result').addEventListener('click', () => {
    const lines = [[...BULK_HEAD, '결과']];
    bulkRows.slice().sort((a, b) => a.line - b.line).forEach((r) => {
      lines.push([r.name, r.id, r.branchName, r.hire || r.hireText || '', ...(FEATURE_JOB_GROUPS ? [r.jobText || ''] : []), r.role ? roleLabel(r.role) : r.roleText,
        r.status === 'done' ? r.pw : '', r.status === 'done' ? '등록됨' : `미등록: ${r.msg}`]);
    });
    const d = new Date();
    downloadXlsx(`직원_등록결과_${ymd(d)}_${hm(d).replace(':', '')}.xlsx`, lines, { sheetName: '등록 결과', textCols: BULK_TEXT_COLS });
  });

  // 비밀번호 초기화 / 비활성화
  let resetTarget = null;
  let retireTarget = null;
  $('retire-cancel').addEventListener('click', () => $('retire-dialog').close());
  $('retire-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const s = retireTarget;
    const d = $('retire-date').value;
    if (!s) return;
    if (!d) return showError($('retire-error'), '퇴사일을 선택하세요.');
    const btn = e.submitter; btn.disabled = true;
    try {
      await staffApi({ action: 'retire', user_id: s.id, retire_date: d });
      $('retire-dialog').close();
      await Promise.all([loadStaff(), loadAuthStatus()]);
      renderStaff();
      uiAlert(`${s.name}님을 퇴사 처리했습니다. (퇴사일 ${d})\n근태 기록은 보존되며 [퇴사자 관리]에서 볼 수 있습니다.`);
    } catch (err) {
      showError($('retire-error'), err.message);
    } finally {
      btn.disabled = false;
    }
  });
  $('staff-list').addEventListener('click', async (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
    const s = staff.find((x) => x.id === tr.dataset.id);
    if (!s) return;

    if (e.target.matches('[data-reset]')) {
      resetTarget = s;
      $('reset-title').textContent = `비밀번호 초기화 - ${s.name}`;
      $('reset-form').reset();
      showError($('reset-error'), '');
      $('reset-dialog').showModal();
    } else if (e.target.matches('[data-retire]')) {
      // 퇴사 처리 (2026-12-03): 퇴사일을 고르면 로그인 차단 + 계정 삭제 + 퇴사자 관리로 이동 (근태 기록은 보존)
      retireTarget = s;
      $('retire-title').textContent = `퇴사 처리 - ${s.name}`;
      $('retire-date').value = ymd(new Date());
      showError($('retire-error'), '');
      $('retire-dialog').showModal();
    } else if (e.target.matches('[data-delete]')) {
      const typed = await uiPrompt(
        `${s.name} 계정을 삭제합니다.\n\n` +
        '- 로그인 계정은 완전히 삭제되어 되돌릴 수 없습니다.\n' +
        '- 이름과 근태 기록은 "퇴사" 상태로 보존됩니다.\n' +
        '- 같은 아이디로 새 직원을 다시 만들 수 있습니다.\n\n' +
        `계속하려면 직원 이름 "${s.name}"을(를) 정확히 입력하세요.`,
      );
      if (typed === null) return;
      if (typed.trim() !== s.name) return uiAlert('이름이 일치하지 않아 삭제하지 않았습니다.');
      e.target.disabled = true;
      try {
        await staffApi({ action: 'delete', user_id: s.id });
        await Promise.all([loadStaff(), loadAuthStatus()]);
        renderStaff();
        uiAlert(`${s.name} 계정을 삭제했습니다. 근태 기록은 보존되며 관리자 메뉴의 [퇴사자 관리]에서 볼 수 있습니다.`);
      } catch (err) {
        uiAlert(err.message);
        e.target.disabled = false;
      }
    } else if (e.target.matches('[data-toggle]')) {
      const turnOn = e.target.dataset.toggle === 'on';
      const q = turnOn
        ? `${s.name} 계정을 다시 사용하도록 하시겠습니까?`
        : `${s.name} 계정을 비활성화하시겠습니까?\n로그인이 막히고, 근태 기록은 그대로 보존됩니다.`;
      if (!await uiConfirm(q)) return;
      e.target.disabled = true;
      try {
        await staffApi({ action: 'set_active', user_id: s.id, active: turnOn });
        await loadAuthStatus();
        renderStaff();
      } catch (err) {
        uiAlert(err.message);
        e.target.disabled = false;
      }
    }
  });
  $('reset-cancel').addEventListener('click', () => $('reset-dialog').close());
  $('reset-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!resetTarget) return;
    const btn = e.submitter; btn.disabled = true;
    try {
      await staffApi({ action: 'reset_password', user_id: resetTarget.id, password: $('reset-pw').value });
      $('reset-dialog').close();
      // 비밀번호를 초기화하면 그 직원의 모든 기기 로그인도 끊음 (2026-12-03 사용자 요청)
      const { error: le } = await sb.rpc('force_logout', { p_user_ids: [resetTarget.id] });
      uiAlert(`${resetTarget.name}님의 비밀번호를 초기화했습니다.\n${le ? `로그인은 끊지 못했습니다. (${errMsg(le)})` : '로그인되어 있던 기기는 1분 안에 로그아웃됩니다.'}`);
      if (!le) { await loadSessions(); renderStaff(); }
    } catch (err) {
      showError($('reset-error'), err.message);
    } finally {
      btn.disabled = false;
    }
  });
  $('s-branch').addEventListener('change', () => { sLimit = PAGE; renderStaff(); });

  // ---------------------------------------------------------------
  //  퇴사자 관리 (매니저 전용): 삭제 처리된 직원 목록 + 기록 보기 + 영구 삭제
  // ---------------------------------------------------------------
  const KEEP_YEARS = 3; // 근로기준법상 근로계약 관련 서류 보존 기간
  let retiredInfo = new Map(); // user_id -> { att_count, first_date, last_date, ot_count }
  let retiredSeq = 0;

  function updateRetiredBadge() {
    const n = staff.filter((s) => s.deleted_at).length;
    $('retired-badge').hidden = !n;
    $('retired-badge').textContent = n ? String(n) : '';
  }

  async function loadRetiredSummary() {
    if (!isMgr()) return;
    const seq = ++retiredSeq;
    const { data, error } = await sb.rpc('retired_staff_summary');
    if (seq !== retiredSeq) return;
    if (error) { console.warn('퇴사자 요약을 불러오지 못했습니다:', errMsg(error)); return; }
    retiredInfo = new Map(data.map((r) => [r.user_id, r]));
  }

  // 보존 기한 = 마지막 근무일 + 3년 (기록이 없으면 기한 없음)
  function keepUntil(info) {
    if (!info?.last_date) return null;
    const [y, m, d] = info.last_date.split('-');
    return `${Number(y) + KEEP_YEARS}-${m}-${d}`;
  }
  const keepOver = (until) => !until || ymd(new Date()) >= until;

  function renderRetired() {
    if (!isMgr()) return;
    const fb = $('r-branch').value;
    const q = $('r-search').value.trim();
    const list = staff.filter((s) => s.deleted_at && matchBranch(s.branch_id, fb) && (!q || s.name.includes(q)))
      .sort((a, b) => b.deleted_at.localeCompare(a.deleted_at) || a.name.localeCompare(b.name, 'ko'));
    const known = retiredInfo.size > 0 || !staff.some((s) => s.deleted_at);
    // 숫자 카드가 하나만 남아 화면 폭 전체로 늘어나 어색해서 카드 대신 제목 옆에 인원만 표시 (2026-11-30)
    kpiFill('retired-list', null);
    const rh = document.querySelector('#sub-retired .card-head h2');
    if (rh) rh.innerHTML = `퇴사자 관리 <span class="hcnt">${list.length}명</span>`;
    $('retired-list').innerHTML = list.map((s) => {
      const info = retiredInfo.get(s.id);
      const period = !info ? '-' : info.first_date ? `${info.first_date} ~ ${info.last_date}` : '-';
      return `
      <tr data-id="${s.id}">
        <td>${avName(s.name)}</td>
        <td>${esc(branchName(s.branch_id))}</td>
        <td>${esc(loginIdOf(s.email))}</td>
        <td class="num">${s.retired_on || '-'}</td>
        <td class="num">${ymd(s.deleted_at)} ${hm(s.deleted_at)}</td>
        <td class="num">${period}</td>
        <td class="num">${info ? `${Number(info.att_count).toLocaleString()}건` : '-'}</td>
        <td class="num">${info ? `${Number(info.ot_count).toLocaleString()}건` : '-'}</td>
        <td class="actions">
          <button class="btn small" data-rview ${info && !info.first_date ? 'disabled title="출퇴근 기록이 없습니다"' : ''}>기록 보기</button>
          ${isHQ() ? `<button class="btn small danger-outline" data-rpurge ${known ? '' : 'disabled'}>영구 삭제</button>` : ''}
        </td>
      </tr>`;
    }).join('') || `<tr><td colspan="9" class="empty">${staff.some((s) => s.deleted_at) ? '조건에 맞는 퇴사자가 없습니다.' : '퇴사 처리된 직원이 없습니다.'}</td></tr>`;
  }
  $('r-branch').addEventListener('change', renderRetired);
  $('r-search').addEventListener('input', renderRetired);

  // [기록 보기] → 출퇴근 기록 탭의 개인별 근무현황에서 그 직원의 근무 기간을 조회
  function showRetiredRecords(s) {
    const info = retiredInfo.get(s.id);
    document.querySelectorAll('#admin-view .subtabs[data-for="admin"] [data-sub]').forEach((x) => x.classList.toggle('active', x.dataset.sub === 'personal'));
    switchTab('admin'); // 근태 관리 → 개인별 근무현황
    $('p-branch').value = '';
    fillUserSelect('p');
    $('p-user').value = s.id;
    if (info?.first_date) {
      $('p-month').value = '';
      $('p-from').value = info.first_date;
      $('p-to').value = info.last_date;
    }
    loadPersonal();
    $('p-form').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // [영구 삭제] 확인 창
  let purgeTarget = null;
  function openPurge(s) {
    purgeTarget = s;
    const info = retiredInfo.get(s.id) || { att_count: 0, ot_count: 0 };
    const until = keepUntil(info);
    $('purge-title').textContent = `영구 삭제 - ${s.name}`;
    $('purge-items').innerHTML = `
      <li>직원 정보: ${esc(s.name)} (${esc(loginIdOf(s.email))}, ${esc(branchName(s.branch_id))})</li>
      <li>출퇴근 기록 ${Number(info.att_count).toLocaleString()}건${info.first_date ? ` (${info.first_date} ~ ${info.last_date})` : ''}</li>
      <li>초과근무 신청 ${Number(info.ot_count).toLocaleString()}건</li>`;
    const early = !keepOver(until);
    $('purge-keep').hidden = !early;
    $('purge-keep').innerHTML = early
      ? `아직 <b>보존 기한(${until}) 전</b>입니다. 법정 보존 의무가 있을 수 있으니 인사·노무 담당자와 확인하세요. 필요하면 [기록 보기]에서 엑셀로 먼저 받아 두세요.`
      : '';
    $('purge-ack-wrap').hidden = !early;
    $('purge-ack').checked = false;
    $('purge-dl').checked = false;
    $('purge-name-hint').textContent = `"${s.name}"`;
    $('purge-name').value = '';
    showError($('purge-error'), '');
    updatePurgeOk();
    $('purge-dialog').showModal();
  }
  function updatePurgeOk() {
    if (!purgeTarget) return;
    const nameOk = $('purge-name').value.trim() === purgeTarget.name;
    const ackOk = $('purge-ack-wrap').hidden || $('purge-ack').checked;
    $('purge-ok').disabled = !(nameOk && ackOk && $('purge-dl').checked);
  }
  $('purge-name').addEventListener('input', updatePurgeOk);
  $('purge-ack').addEventListener('change', updatePurgeOk);
  $('purge-dl').addEventListener('change', updatePurgeOk);
  $('purge-cancel').addEventListener('click', () => $('purge-dialog').close());
  $('purge-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!purgeTarget) return;
    const btn = $('purge-ok'); btn.disabled = true;
    const { data, error } = await sb.rpc('purge_retired_staff', { p_user_id: purgeTarget.id, p_name: $('purge-name').value.trim() });
    if (error) { showError($('purge-error'), errMsg(error)); updatePurgeOk(); return; }
    $('purge-dialog').close();
    await Promise.all([loadStaff(), loadRetiredSummary()]);
    renderRetired();
    uiAlert(`${data.name}님의 정보와 기록(출퇴근 ${data.attendance}건, 초과근무 ${data.overtime}건)을 영구 삭제했습니다.`);
  });

  // ---------------------------------------------------------------
  //  프로젝트 기록 다운로드 (총괄 매니저 전용, 2026-12-04)
  //  프로젝트가 끝날 때 기록을 한 파일로 보관: 근태표·일별 상세·초과근무·근태 수정 요청·출퇴근 기록 수정·지원 근무·직원 목록
  //  승인·등록한 사람은 처리 때 저장한 이름(*_by_name)을 써서 계정이 지워져도 남음. 비밀번호는 넣지 않음.
  // ---------------------------------------------------------------
  let arReady = false;
  async function arOpen() {
    if (!isHQ()) return;
    if (!$('ar-to').value) $('ar-to').value = ymd(new Date());
    if (arReady) return;
    arReady = true;
    const { data } = await sb.from('attendance').select('work_date').order('work_date', { ascending: true }).limit(1);
    if (!$('ar-from').value) $('ar-from').value = data?.[0]?.work_date || ymd(new Date());
  }
  const dtx = (x) => (x ? `${ymd(x)} ${hm(x)}` : '');
  const spanx = (a, b, none = '퇴근 없음') => (a ? `${hm(a)}~${b ? hm(b) : none}` : '');
  async function exportProject(btn) {
    if (!isHQ()) return;
    const c = { from: $('ar-from').value, to: $('ar-to').value, fb: '', fu: '' };
    if (!c.from || !c.to || c.from > c.to) return uiAlert('시작일과 종료일을 선택하세요.');
    const label = btn.textContent;
    btn.disabled = true; btn.textContent = '만드는 중...';
    let A; let ot; let fx; let lg; let sp;
    try {
      await Promise.all([loadXlsx(), loadBase(true)]);
      const range = (t, col = 'work_date') => fetchAll(() => sb.from(t).select('*').gte(col, c.from).lte(col, c.to).order(col).order('id'));
      [A, ot, fx, lg, sp] = await Promise.all([
        attendanceSheets(null, c),
        range('overtime_requests'), range('attendance_fix_requests'), range('attendance_logs'),
        fetchAll(() => sb.from('support_assignments').select('*').lte('start_date', c.to).gte('end_date', c.from).order('start_date').order('id')),
      ]);
    } catch (e) { uiAlert(e.message); return; } finally { btn.disabled = false; btn.textContent = label; }
    const err = [ot, fx, lg, sp].find((r) => r.error);
    if (err) return uiAlert(errMsg(err.error));
    if (A.msg && !A.list && !/해당 직원/.test(A.msg)) return uiAlert(A.msg); // 62일 넘음 등
    const X = window.XLSX;
    const sMap = new Map(staff.map((s) => [s.id, s]));
    const who = (id, fallback = '') => sMap.get(id)?.name || fallback || (id ? '(삭제된 계정)' : '');
    const brOf = (id) => (id == null ? '' : branchName(id));
    const stat = (s) => OT_STATUS[s]?.[0] || s;

    const otLines = [['날짜', '직원', '점포', '시간', '구분', '사유', '결과', '처리한 사람', '처리 시각', '메모·반려 사유']];
    ot.data.forEach((o) => otLines.push([o.work_date, who(o.user_id), brOf(o.branch_id), `${hm(o.start_at)}~${hm(o.end_at)}`, o.is_after ? '사후' : '사전',
      o.reason || '', stat(o.status), o.reviewed_by_name || (o.reviewed_by ? who(o.reviewed_by) : ''), dtx(o.reviewed_at), o.review_note || '']));

    const fxLines = [['날짜', '직원', '점포', '구분', '변경 전', '변경 후', '사유', '결과', '처리한 사람', '처리 시각', '메모·반려 사유']];
    fx.data.forEach((f) => fxLines.push([f.work_date, who(f.user_id), brOf(f.branch_id), f.kind === 'add' ? '출퇴근 누락 신청' : '근태 수정 요청',
      f.kind === 'add' ? '' : spanx(f.old_in, f.old_out), spanx(f.req_in, f.req_out), f.reason || '', stat(f.status),
      f.reviewed_by_name || (f.reviewed_by ? who(f.reviewed_by) : ''), dtx(f.reviewed_at), f.review_note || '']));

    const LOG_KIND = { insert: '추가', update: '수정', delete: '삭제', before: '수정(이력 시작 전)' };
    const withNote = (s, n) => [s, n ? `비고: ${n}` : ''].filter(Boolean).join(' / ');
    const lgLines = [['근무일', '직원', '점포', '구분', '변경 전', '변경 후', '수정한 사람', '수정 시각', '비고']];
    lg.data.forEach((l) => lgLines.push([l.work_date, l.user_name || who(l.user_id), brOf(l.branch_id), LOG_KIND[l.action] || l.action,
      l.action === 'insert' ? '' : withNote(spanx(l.old_in, l.old_out), l.old_note), l.action === 'delete' ? '' : withNote(spanx(l.new_in, l.new_out), l.new_note),
      l.changed_by_name || (l.changed_by ? who(l.changed_by) : ''), dtx(l.changed_at), l.via === 'fix_request' ? '근태 수정 요청 승인' : '']));

    const spLines = [['직원', '원소속 점포', '지원 점포', '시작일', '종료일', '메모', '등록한 사람', '등록 시각']];
    sp.data.forEach((s) => spLines.push([who(s.user_id), brOf(s.from_branch_id), brOf(s.to_branch_id), s.start_date, s.end_date, s.note || '',
      s.created_by_name || (s.created_by ? who(s.created_by) : ''), dtx(s.created_at)]));

    const roleName = (s) => ROLES.find(([v]) => v === roleOf(s))?.[1] || '';
    const stLines = [['이름', '아이디', '소속 점포', '권한', '입사일', '상태', '퇴사일']];
    [...staff].sort((a, b) => brOf(a.branch_id).localeCompare(brOf(b.branch_id), 'ko') || a.name.localeCompare(b.name, 'ko'))
      .forEach((s) => stLines.push([s.name, loginIdOf(s.email), brOf(s.branch_id), roleName(s), s.hire_date || '',
        s.deleted_at ? '퇴사' : authStatus.get(s.id)?.banned ? '비활성' : '재직', s.retired_on || (s.deleted_at ? ymd(s.deleted_at) : '')]));

    const wb = X.utils.book_new();
    if (A.ws) { X.utils.book_append_sheet(wb, A.ws, '근태표'); X.utils.book_append_sheet(wb, A.ws2, '일별 상세'); }
    else X.utils.book_append_sheet(wb, makeSheet(X, [['기간 안 출퇴근 기록이 없습니다.']], { filter: false }), '근태표');
    [['초과근무', otLines], ['근태 수정 요청', fxLines], ['출퇴근 기록 수정', lgLines], ['지원 근무', spLines], ['직원 목록', stLines]]
      .forEach(([n, lines]) => X.utils.book_append_sheet(wb, makeSheet(X, lines, {}), n));
    X.writeFile(wb, `프로젝트기록_${c.from}_${c.to}.xlsx`, { compression: true });
  }
  $('ar-btn').addEventListener('click', (e) => exportProject(e.currentTarget));

  // ---------------------------------------------------------------
  //  근태 마감 (총괄 매니저 전용, 2026-12-07)
  //  날짜를 정해 [마감] → 그 날짜까지의 기록은 서버(DB 36절 close_guard)가 수정·요청·승인을 막음.
  //  더 이른 날짜로 다시 마감하면 그 뒤는 풀림, [마감 해제]는 전체 해제. 이력은 서버에 남음.
  // ---------------------------------------------------------------
  const fullDate = (d) => `${d.replaceAll('-', '.')} ${dateLabel(d).slice(6)}`;
  async function clOpen() {
    if (!isHQ()) return;
    const yest = shiftDate(ymd(new Date()), -1);
    const [, h] = await Promise.all([loadClosed(), sb.rpc('close_history')]);
    $('cl-now').textContent = closedUntil ? `${fullDate(closedUntil)}까지 마감` : '마감 없음';
    $('cl-date').max = yest;
    if (!$('cl-date').value) $('cl-date').value = closedUntil || yest;
    $('cl-clear').disabled = !closedUntil;
    $('cl-hist').innerHTML = h.error ? `<tr><td colspan="3" class="empty">${esc(h.error.message)}</td></tr>`
      : (h.data || []).map((x) => `<tr><td>${dtx(x.done_at)}</td><td>${esc(x.done_by_name || '')}</td><td>${x.closed_until ? `${fullDate(x.closed_until)}까지 마감` : '마감 해제'}</td></tr>`).join('')
        || '<tr><td colspan="3" class="empty">마감 이력이 없습니다.</td></tr>';
  }
  async function setClose(d, btn) {
    if (d) {
      if (d >= ymd(new Date())) return uiAlert('마감은 어제 날짜까지만 할 수 있습니다.');
      if (d === closedUntil) return uiAlert('이미 그 날짜까지 마감되어 있습니다.');
      const [o, f] = await Promise.all([
        sb.from('overtime_requests').select('id', { count: 'exact', head: true }).eq('status', 'pending').lte('work_date', d),
        sb.from('attendance_fix_requests').select('id', { count: 'exact', head: true }).eq('status', 'pending').lte('work_date', d),
      ]);
      const pend = [o.count ? `초과근무 ${o.count}건` : '', f.count ? `근태 수정 요청 ${f.count}건` : ''].filter(Boolean).join(' · ');
      if (!await uiConfirm(`${fullDate(d)}까지 마감할까요?\n마감한 기간의 기록은 수정할 수 없습니다.${pend ? `\n처리하지 않은 신청이 있습니다: ${pend}` : ''}`)) return;
    } else if (!await uiConfirm('마감을 해제할까요?\n모든 기간의 기록을 다시 수정할 수 있습니다.')) return;
    btn.disabled = true;
    const { error } = await sb.rpc('set_close', { p_date: d || null });
    btn.disabled = false;
    if (error) { uiAlert(error.message); return false; }
    adminLoaded = false; // 근태 관리 화면을 다시 열 때 마감 표시를 새로 그림
    await clOpen();
    renderCloseBtn();
    uiAlert(d ? `${fullDate(d)}까지 마감했습니다.` : '마감을 해제했습니다.');
    return true;
  }
  $('cl-btn').addEventListener('click', (e) => { const d = $('cl-date').value; if (!d) return uiAlert('마감 날짜를 선택하세요.'); setClose(d, e.currentTarget); });
  $('cl-clear').addEventListener('click', (e) => setClose(null, e.currentTarget));

  // 홈 배너의 작은 [근태 마감] 버튼 → 마감 창 (총괄만)
  function renderCloseBtn() {
    $('h-close-btn').innerHTML = `🔒 근태 마감${closedUntil ? `<small>${dateLabel(closedUntil).slice(0, 5)}까지</small>` : ''}`;
  }
  $('h-close-btn').addEventListener('click', async () => {
    if (!isHQ()) return;
    await loadClosed();
    const yest = shiftDate(ymd(new Date()), -1);
    $('cld-now').textContent = closedUntil ? `지금: ${fullDate(closedUntil)}까지 마감` : '마감한 기간이 없습니다.';
    $('cld-date').max = yest;
    $('cld-date').value = closedUntil || yest;
    $('cld-clear').hidden = !closedUntil;
    $('close-dialog').showModal();
  });
  $('cld-cancel').addEventListener('click', () => $('close-dialog').close());
  $('close-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const d = $('cld-date').value;
    if (!d) return uiAlert('마감 날짜를 선택하세요.');
    if (await setClose(d, $('cld-ok'))) $('close-dialog').close();
  });
  $('cld-clear').addEventListener('click', async (e) => { if (await setClose(null, e.currentTarget)) $('close-dialog').close(); });

  $('retired-list').addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-id]');
    const s = tr && staff.find((x) => x.id === tr.dataset.id);
    if (!s) return;
    if (e.target.matches('[data-rview]')) showRetiredRecords(s);
    else if (e.target.matches('[data-rpurge]')) openPurge(s);
  });

  $('staff-list').addEventListener('click', (e) => { // [담당 점포 N곳] (총괄 매니저)
    if (!e.target.matches('[data-mb]')) return;
    const s = staff.find((x) => x.id === e.target.closest('tr').dataset.id);
    if (s) openMgrBranches(s);
  });
  $('staff-list').addEventListener('click', async (e) => {
    if (!e.target.matches('[data-save]')) return;
    const tr = e.target.closest('tr');
    const name = tr.querySelector('[data-field="name"]').value.trim();
    if (!name) return uiAlert('이름을 입력하세요.');
    const bv = tr.querySelector('[data-field="branch_id"]').value;
    const update = { name, branch_id: bv ? Number(bv) : null, hire_date: tr.querySelector('[data-field="hire_date"]').value || null };
    const jf = tr.querySelector('[data-field="job_group_id"]'); // 매니저 계정은 분류 칸 없음
    if (FEATURE_JOB_GROUPS && jf) update.job_group_id = jf.value ? Number(jf.value) : null;
    const df = tr.querySelector('[data-field="mgr_direct"]');
    if (MGR_DIRECT_MODE === 'staff' && df) update.mgr_direct = !!df.value;
    if (tr.dataset.id !== me.id) {
      Object.assign(update, roleFlags(tr.querySelector('[data-field="role"]').value));
      if (update.is_branch_manager && !update.branch_id) return uiAlert('슈퍼바이저는 소속 점포가 있어야 합니다. 소속 점포를 먼저 선택하세요.');
    }
    e.target.disabled = true;
    const { error } = await sb.from('profiles').update(update).eq('id', tr.dataset.id);
    e.target.disabled = false;
    if (error) return uiAlert(errMsg(error));
    e.target.textContent = '저장됨';
    setTimeout(() => { e.target.textContent = '저장'; }, 1500);
    if (update.is_region_manager && !mgrBranches.get(tr.dataset.id)?.size) {
      uiAlert(`${name}님을 권역 매니저로 바꿨습니다.\n권한 칸의 [담당 점포 0곳] 버튼을 눌러 담당 점포를 지정해 주세요.`);
    }
    if (tr.dataset.id === me.id) {
      me.name = name;
      me.branch_id = update.branch_id;
      me.branch = update.branch_id ? { name: branchName(update.branch_id) } : null;
      setUserLabel();
    }
    await loadStaff();
    renderJobGroups(); // 분류별 인원 수 갱신
  });

  // 점포 관리
  const hasLoc = (b) => b.lat != null && b.lng != null;
  const coordText = (b) => (hasLoc(b) ? `${b.lat}, ${b.lng}` : '');

  // ---- 주소 → 좌표: 카카오(키가 있으면, 한국 주소에 정확) → 실패하면 OpenStreetMap Nominatim(키 불필요) ----
  //  precise: 건물·번지까지 찾았는지. 도로·동네 위치로만 잡히면 false → 지도에서 직접 찍도록 안내
  //  ※ 카카오 약관상 검색 결과를 그대로 쌓아 두지 않도록, 좌표는 매니저가 지도에서 확인·선택한 값만 저장(저장 버튼)
  const KAKAO_KEY = CFG.KAKAO_JS_KEY || '';
  const r6 = (v) => Math.round(Number(v) * 1e6) / 1e6;
  let kakaoLoading = null;
  function loadKakao() {
    if (!KAKAO_KEY) return Promise.reject(new Error('카카오 키 없음'));
    if (window.kakao?.maps?.services) return Promise.resolve();
    if (kakaoLoading) return kakaoLoading;
    kakaoLoading = new Promise((resolve, reject) => {
      const fail = (msg) => { kakaoLoading = null; reject(new Error(msg)); };
      const s = document.createElement('script');
      s.src = `https://dapi.kakao.com/v2/maps/sdk.js?appkey=${encodeURIComponent(KAKAO_KEY)}&libraries=services&autoload=false`;
      s.onload = () => { try { window.kakao.maps.load(() => resolve()); } catch (e) { fail('카카오 지도를 시작하지 못했습니다.'); } };
      s.onerror = () => fail('카카오 지도를 불러오지 못했습니다 (키·도메인 설정 또는 인터넷 연결 확인).');
      document.head.appendChild(s);
      setTimeout(() => { if (!window.kakao?.maps?.services) fail('카카오 지도 응답이 없습니다.'); }, 10000);
    });
    return kakaoLoading;
  }
  function kakaoGeocode(addr) {
    return new Promise((resolve) => {
      const S = window.kakao.maps.services;
      new S.Geocoder().addressSearch(addr, (res, status) => {
        if (status === S.Status.OK && res.length) {
          const r = res[0];
          const bld = r.road_address?.building_name;
          return resolve({
            lat: r6(r.y), lng: r6(r.x),
            label: bld ? `${r.address_name} (${bld})` : r.address_name,
            precise: r.address_type === 'ROAD_ADDR' || r.address_type === 'REGION_ADDR', // 번지·건물번호까지 찾음
          });
        }
        // 주소로 못 찾으면 건물·상호 이름으로 검색 (예: '○○빌딩', '△△마트 강남점')
        new S.Places().keywordSearch(addr, (pl, st) => {
          if (st === S.Status.OK && pl.length) {
            const p = pl[0];
            return resolve({ lat: r6(p.y), lng: r6(p.x), label: `${p.place_name} (${p.road_address_name || p.address_name})`, precise: true });
          }
          resolve(null);
        });
      });
    });
  }
  const PRECISE_CLASSES = ['building', 'amenity', 'office', 'shop', 'tourism', 'leisure', 'craft', 'healthcare', 'man_made'];
  async function osmGeocode(addr) {
    const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&countrycodes=kr&limit=1&accept-language=ko&q=${encodeURIComponent(addr)}`;
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`검색 실패 (${res.status})`);
    const list = await res.json();
    if (!list.length) return null;
    const r = list[0];
    const precise = !!r.address?.house_number || PRECISE_CLASSES.includes(r.category || r.class) ||
      ((r.category || r.class) === 'place' && ['house', 'building'].includes(r.type));
    return { lat: r6(r.lat), lng: r6(r.lon), label: String(r.display_name || '').split(',').slice(0, 3).join(',').trim(), precise };
  }
  async function geocode(addr) {
    let kakaoOk = false;
    try { await loadKakao(); kakaoOk = true; } catch (_) { /* 카카오를 못 쓰면 OpenStreetMap으로 */ }
    return kakaoOk ? kakaoGeocode(addr) : osmGeocode(addr);
  }

  // ---- 지도에서 위치 선택: 카카오맵(키가 있으면) → 실패하면 Leaflet + OpenStreetMap ----
  let leafletLoading = null;
  function loadLeaflet() {
    if (window.L) return Promise.resolve();
    if (leafletLoading) return leafletLoading;
    leafletLoading = new Promise((resolve, reject) => {
      const css = document.createElement('link');
      css.rel = 'stylesheet';
      css.href = 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css';
      document.head.appendChild(css);
      const s = document.createElement('script');
      s.src = 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js';
      s.onload = () => resolve();
      s.onerror = () => { leafletLoading = null; reject(new Error('지도를 불러오지 못했습니다. 인터넷 연결을 확인하세요.')); };
      document.head.appendChild(s);
    });
    return leafletLoading;
  }

  const inKorea = (lat, lng) => lat >= 33 && lat <= 39 && lng >= 124 && lng <= 132;
  let pickMap = null;     // 지도 객체 (카카오 또는 Leaflet)
  let mapEngine = null;   // 'kakao' | 'leaflet' (처음 지도를 열 때 정함)
  let pickMarker = null;
  let pickCircle = null;
  let pickRow = null;
  let pickPos = null;

  // 두 지도 엔진을 같은 방식으로 다루기 위한 작은 도우미 (z: Leaflet 확대 단계 기준, 18 = 건물)
  const mp = {
    view(lat, lng, z) {
      if (mapEngine === 'kakao') {
        const K = window.kakao.maps;
        pickMap.setLevel(Math.min(14, Math.max(1, 20 - z)));
        pickMap.setCenter(new K.LatLng(lat, lng));
      } else pickMap.setView([lat, lng], z);
    },
    place(lat, lng, radius) {
      if (mapEngine === 'kakao') {
        const K = window.kakao.maps;
        const pos = new K.LatLng(lat, lng);
        if (!pickMarker) {
          pickMarker = new K.Marker({ position: pos, draggable: true, map: pickMap });
          K.event.addListener(pickMarker, 'dragend', () => { const p = pickMarker.getPosition(); setPick(p.getLat(), p.getLng()); });
          pickCircle = new K.Circle({ center: pos, radius, strokeWeight: 1, strokeColor: '#2f6fed', strokeOpacity: 0.9, fillColor: '#2f6fed', fillOpacity: 0.12, map: pickMap });
        } else { pickMarker.setPosition(pos); pickCircle.setPosition(pos); pickCircle.setRadius(radius); }
      } else {
        const L = window.L;
        if (!pickMarker) {
          pickMarker = L.marker([lat, lng], { draggable: true }).addTo(pickMap);
          pickMarker.on('dragend', () => { const p = pickMarker.getLatLng(); setPick(p.lat, p.lng); });
          pickCircle = L.circle([lat, lng], { radius, color: '#2f6fed', weight: 1, fillOpacity: 0.12 }).addTo(pickMap);
        } else { pickMarker.setLatLng([lat, lng]); pickCircle.setLatLng([lat, lng]); pickCircle.setRadius(radius); }
      }
    },
    clear() {
      if (!pickMarker) return;
      if (mapEngine === 'kakao') { pickMarker.setMap(null); pickCircle.setMap(null); }
      else { pickMap.removeLayer(pickMarker); pickMap.removeLayer(pickCircle); }
      pickMarker = null; pickCircle = null;
    },
    resize() { if (mapEngine === 'kakao') pickMap.relayout(); else pickMap.invalidateSize(); },
  };

  function setPick(lat, lng, msg) {
    pickPos = { lat: r6(lat), lng: r6(lng) };
    const radius = Number(pickRow?.querySelector('[data-field="radius_m"]')?.value) || 100;
    mp.place(lat, lng, radius);
    const ok = inKorea(pickPos.lat, pickPos.lng);
    $('map-ok').disabled = !ok;
    $('map-info').className = ok ? 'msg ok' : 'msg err';
    $('map-info').textContent = ok
      ? `${msg ? `${msg} · ` : ''}선택한 위치: ${pickPos.lat}, ${pickPos.lng} · 파란 원(반경 ${radius}m) 안에서 출퇴근할 수 있습니다`
      : '한국 범위 밖입니다. 점포 위치를 다시 선택하세요.';
  }

  async function centerOnAddress(addr) {
    $('map-info').className = 'msg';
    $('map-info').textContent = '주소를 찾는 중...';
    try {
      const g = await geocode(addr);
      if (!g) {
        $('map-info').className = 'msg err';
        $('map-info').textContent = '주소를 찾지 못했습니다. 지도를 움직여 점포 건물을 직접 클릭하세요.';
        return;
      }
      mp.view(g.lat, g.lng, g.precise ? 18 : 16);
      setPick(g.lat, g.lng, g.precise ? `찾음: ${g.label}` : `⚠️ 건물이 아닌 "${g.label}" 근처입니다. 실제 건물을 클릭해 핀을 옮겨 주세요`);
    } catch (err) {
      $('map-info').className = 'msg err';
      $('map-info').textContent = `주소 검색을 할 수 없습니다 (${err.message}). 지도를 움직여 직접 클릭하세요.`;
    }
  }

  // 처음 열 때 지도 엔진을 정하고 지도를 만듦 (카카오 실패 → Leaflet)
  async function ensurePickMap() {
    if (pickMap) return;
    try {
      await loadKakao();
      const K = window.kakao.maps;
      mapEngine = 'kakao';
      pickMap = new K.Map($('map-box'), { center: new K.LatLng(36.4, 127.8), level: 13 });
      pickMap.addControl(new K.ZoomControl(), K.ControlPosition.RIGHT);
      K.event.addListener(pickMap, 'click', (ev) => setPick(ev.latLng.getLat(), ev.latLng.getLng()));
      return;
    } catch (_) { mapEngine = null; pickMap = null; }
    await loadLeaflet();
    const L = window.L;
    mapEngine = 'leaflet';
    pickMap = L.map('map-box');
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' }).addTo(pickMap);
    pickMap.on('click', (ev) => setPick(ev.latlng.lat, ev.latlng.lng));
    pickMap.setView([36.4, 127.8], 7);
  }

  async function openMapPicker(tr, firstMsg) {
    pickRow = tr;
    pickPos = null;
    $('map-title').textContent = `${tr.querySelector('[data-field="name"]').value || '점포'} 위치 선택`;
    $('map-addr').value = tr.querySelector('[data-field="address"]').value.trim();
    $('map-ok').disabled = true;
    $('map-info').className = 'muted small';
    $('map-info').textContent = '지도를 불러오는 중...';
    $('map-dialog').showModal();
    try { await ensurePickMap(); } catch (err) { $('map-dialog').close(); return uiAlert(err.message); }
    $('map-info').textContent = '지도에서 점포 건물을 클릭하세요. 핀은 끌어서 옮길 수 있습니다.';
    mp.clear();
    mp.resize();

    let cur = null;
    try { cur = parseCoords(tr.querySelector('[data-field="coords"]').value); } catch (_) { cur = null; }
    setTimeout(() => { // 대화상자가 그려진 뒤 크기를 다시 계산하고 위치 지정
      mp.resize();
      if (cur) {
        mp.view(cur.lat, cur.lng, firstMsg ? 17 : 18);
        setPick(cur.lat, cur.lng, firstMsg || '현재 입력된 위치');
      } else if ($('map-addr').value) {
        mp.view(36.4, 127.8, 7);
        centerOnAddress($('map-addr').value);
      } else {
        mp.view(36.4, 127.8, 7); // 대한민국 전체
      }
    }, 60);
  }

  $('map-search').addEventListener('click', () => {
    const addr = $('map-addr').value.trim();
    if (addr) centerOnAddress(addr);
  });
  $('map-addr').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); $('map-search').click(); }
  });
  $('map-cancel').addEventListener('click', () => $('map-dialog').close());
  $('map-ok').addEventListener('click', () => {
    if (!pickRow || !pickPos) return;
    pickRow.querySelector('[data-field="coords"]').value = `${pickPos.lat}, ${pickPos.lng}`;
    const addrInput = pickRow.querySelector('[data-field="address"]');
    if (!addrInput.value.trim() && $('map-addr').value.trim()) addrInput.value = $('map-addr').value.trim();
    const note = pickRow.querySelector('[data-field="note"]');
    note.className = 'loc-note on';
    note.textContent = '지도에서 선택함 → [저장]을 눌러야 반영됩니다';
    $('map-dialog').close();
  });

  // 지도에서 복사한 좌표 문자열 → { lat, lng } (빈 값이면 null = 위치 해제)
  //  "37.5665, 126.9780" / "37.5665° N, 126.9780° E" / 위도·경도 순서가 바뀐 경우도 처리
  function parseCoords(text) {
    const t = String(text || '').trim();
    if (!t) return null;
    const nums = (t.match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
    if (nums.length !== 2) throw new Error('좌표는 "37.5665, 126.9780"처럼 숫자 두 개로 입력하세요.');
    let [lat, lng] = nums;
    if (lat >= 124 && lat <= 132 && lng >= 33 && lng <= 39) [lat, lng] = [lng, lat]; // 순서 바뀜 보정
    if (!(lat >= 33 && lat <= 39 && lng >= 124 && lng <= 132)) {
      throw new Error('한국 범위의 좌표가 아닙니다. [주소로 찾기]나 [지도에서 선택]으로 다시 지정하세요.');
    }
    return { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 };
  }

  function renderBranches() {
    // 권역 매니저: 담당 점포만, 이름·위치만 수정 (사용 여부·삭제는 총괄)
    kpiFill('branch-list', [['점포', `${scopeBranches().length}곳`, 'main']]); // 숫자 카드는 점포 수만 (2026-12-04 사용자)
    $('branch-list').innerHTML = [...(draftBranch && isHQ() ? [draftBranch] : []), ...scopeBranches()].map((b) => `
      <tr data-id="${b.id}">
        <td><input type="text" value="${esc(b.name)}" maxlength="30" data-field="name"${b.id === 'new' ? ' placeholder="예) 강남점"' : ''}></td>
        <td class="loc-cell">
          <div class="addr-row">
            <input type="text" class="addr-input" value="${esc(b.address || '')}" data-field="address" placeholder="도로명 주소 입력">
            <button type="button" class="btn small" data-bgeo>주소로 찾기</button>
          </div>
          <input type="text" class="coord-input" value="${esc(coordText(b))}" data-field="coords" placeholder="위도, 경도 (자동 입력 또는 붙여넣기)">
          <span class="loc-note ${hasLoc(b) ? 'on' : 'off'}" data-field="note">${hasLoc(b) ? 'GPS 확인 사용 중' : '미설정 · 위치 확인 안 함'}</span>
        </td>
        <td><input type="number" class="radius-input" value="${b.radius_m ?? 100}" min="30" max="2000" step="10" data-field="radius_m"> m</td>
        <td class="num">${staff.filter((s) => s.branch_id === b.id && !s.deleted_at).length}명</td>
        <td><input type="checkbox" data-field="is_active" ${b.is_active ? 'checked' : ''} ${isHQ() ? '' : 'disabled title="사용 여부는 총괄 매니저만 바꿀 수 있습니다"'}></td>
        <td class="actions">
          <button class="btn small" data-bsave>저장</button>
          <button class="btn small" data-bpick>지도에서 선택</button>
          ${b.id === 'new' ? '<button class="btn small" data-bcancel>취소</button>' : isHQ() ? '<button class="btn small" data-bdel>삭제</button>' : ''}
        </td>
      </tr>`).join('') || `<tr><td colspan="7" class="empty">${isHQ() ? '등록된 점포가 없습니다. 위에서 점포를 추가하세요.' : '담당 점포가 없습니다. 총괄 매니저에게 담당 점포 지정을 요청하세요.'}</td></tr>`;
    if (SHOPL) branchMaster();
  }

  // ---- 샤플형 점포 관리: 왼쪽 점포 목록 + 오른쪽 선택한 점포 상세(기본 정보·위치 지도·오늘 근무 현황) ----
  // 상세 칸은 기존 표의 그 점포 줄을 그대로 보여 주는 것이라 저장·주소 찾기·지도 선택 등 기존 동작이 그대로 작동함
  let selBranch = null;
  let draftBranch = null; // [+ 점포 추가]로 연 아직 저장 안 한 새 점포 (id 'new')
  let todayByBranch = new Map();
  let miniKey = '';
  function branchMaster() {
    const tb = $('branch-list');
    const wrap = tb.closest('.table-wrap');
    if (!$('bmaster')) {
      const ms = document.createElement('div');
      ms.id = 'bmaster';
      ms.innerHTML = `<div class="blist" id="blist"></div>
        <div class="bdetail" id="bdetail">
          <div id="bdhead" class="bdhead"></div>
          <div class="bdgrid">
            <div class="bdmain">
              <section class="bsec" id="bsec-info"><h3>기본 정보</h3></section>
              <section class="bsec"><h3>위치</h3><div id="bmini" class="bmini"></div><div id="bcoord" class="bcoord"></div></section>
            </div>
            <div class="bdside"><section class="bsec" id="btoday"></section></div>
          </div>
        </div>`;
      wrap.before(ms);
      $('bsec-info').appendChild(wrap);
      $('blist').addEventListener('click', (e) => {
        const c = e.target.closest('[data-bsel]');
        if (!c) return;
        selBranch = c.dataset.bsel;
        branchMaster();
        if (innerWidth <= 900) $('bdetail').scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
      $('bmini').addEventListener('click', (e) => { if (e.target.closest('.bmini-exp')) tb.querySelector('tr.sel [data-bpick]')?.click(); });
    }
    const bl = [...(draftBranch && isHQ() ? [draftBranch] : []), ...scopeBranches()];
    if (!bl.some((b) => String(b.id) === String(selBranch))) selBranch = bl[0] ? String(bl[0].id) : null;
    const b = bl.find((x) => String(x.id) === String(selBranch));
    $('blist').innerHTML = bl.map((x) => {
      const n = staff.filter((s) => s.branch_id === x.id && !s.deleted_at).length;
      return `<button type="button" class="bitem${String(x.id) === selBranch ? ' on' : ''}${x.is_active ? '' : ' off'}" data-bsel="${x.id}">
        <span class="bic"></span>
        <span class="bnm"><b>${esc(x.id === 'new' ? '새 점포' : x.name)}</b><small>${esc(x.id === 'new' ? '저장하면 추가됩니다' : x.address || '주소 미입력')}</small></span>
        <span class="bmeta"><i class="${hasLoc(x) ? 'g-on' : 'g-off'}">${hasLoc(x) ? 'GPS' : '미설정'}</i><em>${n}명</em></span>
      </button>`;
    }).join('');
    [...tb.rows].forEach((tr) => tr.classList.toggle('sel', tr.dataset.id === selBranch));
    $('bdetail').hidden = !b;
    if (!b) return;
    $('bdhead').innerHTML = `<span class="bic big"></span><b>${esc(b.id === 'new' ? '새 점포' : b.name)}</b>${b.is_active ? '' : '<span class="st st-cancelled">사용 안 함</span>'}`;
    $('bcoord').innerHTML = hasLoc(b)
      ? `<div><span>위도</span><b>${b.lat}</b></div><div><span>경도</span><b>${b.lng}</b></div><div><span>허용 반경</span><b>${b.radius_m ?? 100}m</b></div>`
      : '';
    const c = todayByBranch.get(b.id) || { in: 0, working: 0, out: 0 };
    $('btoday').innerHTML = `<h3>오늘 근무 현황</h3>
      <div class="scard-r"><i class="pdot p-in"></i>출근<b>${c.in}</b></div>
      <div class="scard-r"><i class="pdot p-work"></i>근무 중<b class="c-work">${c.working}</b></div>
      <div class="scard-r"><i class="pdot p-out"></i>퇴근<b>${c.out}</b></div>`;
    drawMini(b);
  }
  async function drawMini(b) {
    const key = hasLoc(b) ? `${b.id}:${b.lat}:${b.lng}:${b.radius_m ?? 100}` : `${b.id}:none`;
    if (key === miniKey && $('bmini').childElementCount) return;
    miniKey = key;
    const holder = $('bmini');
    if (!hasLoc(b)) {
      holder.className = 'bmini empty';
      holder.innerHTML = '<span>미설정 · 위치 확인 안 함</span>';
      return;
    }
    holder.className = 'bmini';
    const box = document.createElement('div');
    box.className = 'bmini-map';
    holder.replaceChildren(box);
    const exp = document.createElement('button');
    exp.type = 'button'; exp.className = 'bmini-exp'; exp.title = '지도에서 선택';
    exp.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>';
    holder.appendChild(exp);
    const r = b.radius_m ?? 100;
    try {
      await loadKakao();
      if (miniKey !== key) return;
      const K = window.kakao.maps;
      const pos = new K.LatLng(b.lat, b.lng);
      const m = new K.Map(box, { center: pos, level: 3, draggable: false, scrollwheel: false, disableDoubleClickZoom: true });
      new K.Marker({ position: pos, map: m });
      new K.Circle({ center: pos, radius: r, strokeWeight: 1.5, strokeColor: '#3182f6', strokeOpacity: 0.9, fillColor: '#3182f6', fillOpacity: 0.12, map: m });
    } catch (_) {
      try { await loadLeaflet(); } catch (e) { box.textContent = e.message; return; }
      if (miniKey !== key) return;
      const L = window.L;
      const m = L.map(box, { zoomControl: false, dragging: false, scrollWheelZoom: false, doubleClickZoom: false, touchZoom: false, keyboard: false }).setView([b.lat, b.lng], 17);
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' }).addTo(m);
      L.marker([b.lat, b.lng]).addTo(m);
      L.circle([b.lat, b.lng], { radius: r, color: '#3182f6', weight: 1.5, fillOpacity: 0.12 }).addTo(m);
    }
  }
  // 점포 추가 (2026-12-04 사용자): [+ 점포 추가] → 빈 점포 상세 화면(새 점포)을 바로 띄움 → [저장]하면 점포가 만들어짐, [취소]로 닫음
  $('branch-add-open').addEventListener('click', () => {
    if (!draftBranch) draftBranch = { id: 'new', name: '', address: null, lat: null, lng: null, radius_m: 100, is_active: true };
    selBranch = 'new';
    renderBranches();
    const inp = document.querySelector('#branch-list tr[data-id="new"] [data-field="name"]');
    if (innerWidth <= 900) $('bdetail')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    inp?.focus({ preventScroll: innerWidth <= 900 });
  });

  $('branch-list').addEventListener('click', async (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
    const isNew = tr.dataset.id === 'new';
    const id = Number(tr.dataset.id);
    if (e.target.matches('[data-bcancel]')) { draftBranch = null; selBranch = null; renderBranches(); return; }
    if (e.target.matches('[data-bsave]')) {
      const name = tr.querySelector('[data-field="name"]').value.trim();
      if (!name) return uiAlert('점포 이름을 입력하세요.');
      if (branches.some((b) => b.name === name && String(b.id) !== tr.dataset.id)) return uiAlert('같은 이름의 점포가 이미 있습니다.');
      let loc;
      try { loc = parseCoords(tr.querySelector('[data-field="coords"]').value); } catch (err) { return uiAlert(err.message); }
      const radius = Number(tr.querySelector('[data-field="radius_m"]').value);
      if (!Number.isInteger(radius) || radius < 30 || radius > 2000) return uiAlert('허용 반경은 30~2000m 사이의 정수로 입력하세요.');
      const update = {
        name,
        is_active: tr.querySelector('[data-field="is_active"]').checked,
        lat: loc ? loc.lat : null,
        lng: loc ? loc.lng : null,
        radius_m: radius,
        address: tr.querySelector('[data-field="address"]').value.trim() || null,
      };
      e.target.disabled = true;
      if (isNew) { // 새 점포: 저장 = 추가
        const { data, error } = await sb.from('branches').insert(update).select('id').single();
        e.target.disabled = false;
        if (error) return uiAlert(errMsg(error));
        draftBranch = null;
        selBranch = String(data.id);
        await loadBranches();
        renderBranches();
        return;
      }
      const { error } = await sb.from('branches').update(update).eq('id', id);
      e.target.disabled = false;
      if (error) return uiAlert(errMsg(error));
      await loadBranches();
      renderBranches();
      if (me.branch_id === id) {
        me.branch = { ...me.branch, name, lat: update.lat, lng: update.lng, radius_m: radius };
        setUserLabel();
        if (!isMgr()) { startGps(); setupOvertimeForm(); }
      }
    } else if (e.target.matches('[data-bgeo]')) {
      // 주소 → 좌표 (카카오 주소 검색, 안 되면 OpenStreetMap). 저장은 [저장]을 눌러야 반영
      const addr = tr.querySelector('[data-field="address"]').value.trim();
      const note = tr.querySelector('[data-field="note"]');
      if (!addr) return uiAlert('주소를 입력하세요.');
      e.target.disabled = true;
      note.className = 'loc-note'; note.textContent = '주소를 찾는 중...';
      try {
        const g = await geocode(addr);
        if (!g) {
          note.className = 'loc-note off';
          note.textContent = '⚠️ 주소를 찾지 못했습니다. [지도에서 선택]으로 점포 건물을 직접 찍어 주세요.';
          return;
        }
        tr.querySelector('[data-field="coords"]').value = `${g.lat}, ${g.lng}`;
        if (g.precise) {
          note.className = 'loc-note on';
          note.textContent = `찾음: ${g.label} → [지도에서 선택]으로 확인 후 [저장]`;
        } else {
          // 건물이 아니라 도로·지역 위치로만 잡힘 → 지도에서 직접 찍도록 바로 열어 줌
          note.className = 'loc-note off';
          note.textContent = `⚠️ 정확한 건물을 찾지 못해 "${g.label}" 근처로 잡았습니다. 지도에서 건물을 직접 찍어 주세요.`;
          openMapPicker(tr, `⚠️ 건물이 아닌 "${g.label}" 근처입니다. 실제 건물을 클릭해 핀을 옮겨 주세요`);
        }
      } catch (err) {
        note.className = 'loc-note off';
        note.textContent = `주소 검색을 할 수 없습니다 (${err.message}). [지도에서 선택]으로 직접 찍어 주세요.`;
      } finally {
        e.target.disabled = false;
      }
    } else if (e.target.matches('[data-bpick]')) {
      openMapPicker(tr);
    } else if (e.target.matches('[data-bdel]')) {
      if (!await uiConfirm(`'${branchName(id)}' 점포를 삭제하시겠습니까?`)) return;
      const { error } = await sb.from('branches').delete().eq('id', id);
      if (error) return uiAlert(errMsg(error));
      await loadBranches();
      renderBranches();
    }
  });

  // ---------------------------------------------------------------
  //  근무 일정 (2026-12-02)
  //   총괄·권역 매니저: 담당 점포 근무표 수정(칸·일자별 달력·지난주 복사·엑셀 업로드), 정상·지각·조퇴·결근 표시
  //   슈퍼바이저: 소속 점포 근무표 보기만 (출근 결과·출근 시각·숫자 카드 없음) / 일반 사용자: 홈·나의 근무에서 본인 일정
  //   저장은 RPC set_schedules (DB 23절). 변경 요청 기능은 없음 (사용자 결정)
  // ---------------------------------------------------------------
  let shiftTypes = [];
  const WD7 = ['월', '화', '수', '목', '금', '토', '일'];
  const schCanEdit = () => isMgr();
  const mondayOf = (d) => shiftDate(d, -((new Date(`${d}T12:00:00+09:00`).getUTCDay() + 6) % 7));
  const wdIdx = (d) => (new Date(`${d}T12:00:00+09:00`).getUTCDay() + 6) % 7;
  async function loadShiftTypes() {
    const { data, error } = await sb.from('shift_types').select('*').order('sort').order('id');
    if (!error) shiftTypes = data || [];
  }
  const typeOf = (name) => shiftTypes.find((t) => t.name === name) || null;
  // 근무 형태 색 (목록 순서대로 6가지, 휴무는 회색)
  const schCls = (s) => {
    if (!s) return '';
    if (s.is_off) return 'sk-off';
    const i = shiftTypes.findIndex((t) => t.name === s.shift_name && !t.is_off);
    return i < 0 ? 'sk-x' : `sk${i % 6}`;
  };
  const schTime = (s) => (s && !s.is_off ? `${tmLabel(s.start_time)}–${tmLabel(s.end_time)}` : '');
  const schHours = (s) => (s && !s.is_off && s.start_time && s.end_time ? (kstAt('2000-01-01', s.end_time) - kstAt('2000-01-01', s.start_time)) : 0);
  // 출근 결과 (매니저 화면만): 정상 / 지각 / 조퇴 / 결근
  const LATE_GRACE_MS = 2 * 60000;
  function schStatus(s, rec, date) {
    if (!s || s.is_off) return null;
    const now = Date.now();
    const st = kstAt(date, s.start_time);
    const en = kstAt(date, s.end_time);
    if (!rec) return now > en ? { k: 'abs', t: '결근' } : null;
    // 지각: 시작 2분 유예 (2026-12-03 사용자) — 9:00 시작이면 9:02까지 정상, 그 뒤부터 지각 (분은 시작 기준)
    const lateMs = +new Date(rec.clock_in) - st;
    if (lateMs > LATE_GRACE_MS) return { k: 'late', t: '지각' }; // 몇 분인지는 표시 안 함 (사용자)
    if (rec.clock_out) {
      const early = Math.floor((en - +new Date(rec.clock_out)) / 60000);
      return early >= 1 ? { k: 'early', t: '조퇴' } : { k: 'ok', t: '정상' }; // 몇 분인지는 표시 안 함 (사용자)
    }
    return now >= st ? { k: 'ok', t: '정상' } : null;
  }
  // 저장 (1,000칸씩 나눠 보냄)
  async function schSave(items, onProgress) {
    const out = { saved: 0, deleted: 0, errors: [] };
    const chunks = [];
    for (let i = 0; i < items.length; i += 1000) chunks.push(items.slice(i, i + 1000));
    let done = 0;
    const run = async () => {
      while (chunks.length) {
        const c = chunks.shift();
        const { data, error } = await sb.rpc('set_schedules', { p_items: c });
        if (error) throw error;
        schedCache.clear(); // 정규 근무 계산용 일정 캐시는 다시 받음
        out.saved += data.saved || 0; out.deleted += data.deleted || 0; out.errors.push(...(data.errors || []));
        done += c.length; onProgress?.(done, items.length);
      }
    };
    await Promise.all([run(), run(), run()]);
    return out;
  }
  const schItem = (uid, date, t, start, end, note) => (t
    ? { user_id: uid, work_date: date, shift_name: t.name, is_off: !!t.is_off, start_time: t.is_off ? null : (start || tmLabel(t.start_time)), end_time: t.is_off ? null : (end || tmLabel(t.end_time)), note: note || null }
    : { user_id: uid, work_date: date, shift_name: '' });

  // ---- 근무표 (주 단위) ----
  let schWeek = null;
  let schPick = 'all';
  let schPickInit = false;
  const SCH_KEY = 'schBranch';
  // 보는 점포 하나면 그 점포 기록 + 그 점포 소속 직원 기록만 받음 (다른 점포로 지원 간 날 포함). 'all'이면 권한 범위 전체
  async function schFetch(table, cols, from, to) {
    const one = schPick !== 'all' && schCanEdit() ? Number(schPick) : null;
    const base = () => sb.from(table).select(cols).gte('work_date', from).lte('work_date', to).order('work_date').order('id');
    if (!one) return fetchAll(base);
    const days = []; for (let d = from; d <= to; d = shiftDate(d, 1)) days.push(d);
    const ids = [...new Set([...schPeople([one]).map((p) => p.id), ...schGuests(one, days).map((g) => g.p.id)])]; // 소속 직원 + 이 점포로 지원 오는 사람
    const chunks = []; for (let i = 0; i < ids.length; i += 150) chunks.push(ids.slice(i, i + 150));
    const res = await Promise.all([fetchAll(() => base().eq('branch_id', one)), ...chunks.map((c) => fetchAll(() => base().in('user_id', c)))]);
    const bad = res.find((r) => r.error); if (bad) return bad;
    const seen = new Map(); res.forEach((r) => r.data.forEach((x) => seen.set(x.id, x)));
    return { data: [...seen.values()], error: null };
  }
  let schBrush = null;
  let schData = new Map(); // `${uid}|${date}` → 일정
  let schAtt = new Map();  // `${uid}|${date}` → 출근 기록 (매니저만)
  let schDayI = 0;
  let schSeq = 0;
  const schBranches = () => (schCanEdit() ? scopeBranches().filter((b) => b.is_active) : branches.filter((b) => b.id === me.branch_id));
  const schPeople = (ids) => staff.filter((s) => !s.deleted_at && isWorker(s) && ids.includes(s.branch_id) && isActive(s.id))
    .sort((a, b) => (b.is_branch_manager - a.is_branch_manager) || a.name.localeCompare(b.name, 'ko'));
  // 이 점포로 지원 오는 사람 (보는 날짜 중 하루라도). { p: {id, name}, from: 원소속 점포 이름 }
  function schGuests(bid, days) {
    const seen = new Map();
    supports.filter((s) => s.to_branch_id === bid && days.some((d) => s.start_date <= d && d <= s.end_date)).forEach((s) => {
      if (seen.has(s.user_id)) return;
      const p = staff.find((x) => x.id === s.user_id) || { id: s.user_id, name: s.person?.name || '' };
      seen.set(s.user_id, { p, from: s.from_branch?.name || branchName(p.branch_id) || '' });
    });
    return [...seen.values()].sort((a, b) => a.p.name.localeCompare(b.p.name, 'ko'));
  }
  async function schOpen() {
    document.querySelectorAll('#sub-schedule .sch-mgr').forEach((el) => { el.hidden = !schCanEdit(); });
    if (!schWeek) { schWeek = mondayOf(ymd(new Date())); schDayI = wdIdx(ymd(new Date())); }
    await Promise.all([loadBase(), shiftTypes.length ? null : loadShiftTypes()]);
    // 총괄: 처음엔 '전체(100곳+)' 대신 마지막으로 본 점포(없으면 첫 점포)부터 — 전 점포 한 주 치가 수 MB (2026-12-07)
    if (isHQ() && !schPickInit) {
      schPickInit = true;
      const act = schBranches(); const saved = localStorage.getItem(SCH_KEY) || localStorage.getItem(PICK_KEY);
      const p = act.find((b) => String(b.id) === saved) || act[0];
      if (p) { schPick = String(p.id); if ([...$('su-branch').options].some((o) => o.value === schPick)) $('su-branch').value = schPick; }
    }
    schLoad();
    // 근무 일정 일괄 등록 칸: 총괄·권역 매니저에게는 항상 보임 (2026-12-03 사용자)
    if (schCanEdit()) { if (!$('su-month').value) $('su-month').value = shiftDate(schWeek, 3).slice(0, 7); suOpen(); }
  }
  async function schLoad() {
    const seq = ++schSeq;
    const from = schWeek; const to = shiftDate(schWeek, 6);
    $('sch-range').textContent = `${from.replaceAll('-', '.')} (월) ~ ${to.slice(5).replace('-', '.')} (일)`;
    const [sc, at] = await Promise.all([
      schFetch('work_schedules', 'id, user_id, work_date, branch_id, shift_name, start_time, end_time, is_off, note', from, to),
      schCanEdit() ? schFetch('attendance', 'id, user_id, work_date, clock_in, clock_out', from, to) : Promise.resolve({ data: [] }),
    ]);
    if (seq !== schSeq) return;
    if (sc.error) { $('sch-grid').innerHTML = `<tbody><tr><td class="empty">${esc(errMsg(sc.error))}</td></tr></tbody>`; return; }
    schData = new Map(sc.data.map((s) => [`${s.user_id}|${s.work_date}`, s]));
    schAtt = new Map((at.data || []).map((a) => [`${a.user_id}|${a.work_date}`, a]));
    schRender();
  }
  function schPalette(boxId, withManage) {
    const box = $(boxId);
    box.innerHTML = `<h4>근무 형태</h4>${shiftTypes.map((t) => `<button type="button" class="tp ${schCls({ shift_name: t.name, is_off: t.is_off })}${schBrush === t.id ? ' on' : ''}" data-tp="${t.id}">
        <b>${esc(t.name)}</b><em>${t.is_off ? '—' : `${tmLabel(t.start_time)}–${tmLabel(t.end_time)}`}</em>${withManage ? `<i data-tp-del="${t.id}" title="삭제">✕</i>` : ''}</button>`).join('')}
      ${withManage ? '<button type="button" class="tp add" id="sch-type-add">+ 근무 형태 추가</button>' : `<button type="button" class="tp sk-clear${schBrush === 'clear' ? ' on' : ''}" data-tp="clear"><b>지우기</b></button>`}`;
  }
  function schRender() {
    const edit = schCanEdit();
    const all = schBranches();
    if (schPick !== 'all' && !all.some((b) => String(b.id) === schPick)) schPick = 'all';
    const show = schPick === 'all' ? all : all.filter((b) => String(b.id) === schPick);
    const days = [...Array(7)].map((_, i) => shiftDate(schWeek, i));
    const today = ymd(new Date());
    // 점포 필터 (매니저)
    if (edit) {
      const cnt = (bid) => schPeople([bid]).length;
      $('sch-bf').innerHTML = `<span class="lb">점포</span><button type="button" data-bf="all" class="${schPick === 'all' ? 'on' : ''}">전체<em>${isRegion() ? '담당 ' : ''}${all.length}곳</em></button>`
        + all.map((b) => `<button type="button" data-bf="${b.id}" class="${schPick === String(b.id) ? 'on' : ''}">${esc(b.name)}<em>${cnt(b.id)}명</em></button>`).join('');
      schPalette('sch-palette', true);
    }
    // 표
    const head = `<thead><tr><th class="who">직원</th>${days.map((d, i) => `<th class="${d === today ? 'today' : ''}${i === 5 ? ' sat' : i === 6 ? ' sun' : ''}">${WD7[i]}<b>${Number(d.slice(8))}</b></th>`).join('')}</tr></thead>`;
    const kp = { plan: 0, ok: 0, late: 0, early: 0, abs: 0 };
    const perDay = days.map(() => 0);
    let body = '';
    // 칸 하나 그리기. away = 다른 점포로 지원 간 날(원래 점포 표, 흐리게), na = 지원 인력 줄의 지원 아닌 날(빈 회색 칸)
    const cellHtml = (p, d, i, mode) => {
      const s = schData.get(`${p.id}|${d}`);
      if (mode === 'na') return '<td><div class="scell sna"></div></td>';
      const sup = supportOn(p.id, d);
      const away = mode === 'home' && sup;
      const st = !away && edit ? schStatus(s, schAtt.get(`${p.id}|${d}`), d) : null;
      if (!away) { if (s && !s.is_off) { perDay[i] += 1; kp.plan += 1; } if (st) kp[st.k] += 1; }
      return `<td><div class="scell ${schCls(s)}${away ? ' saway' : ''}${edit ? ' ed' : ''}" data-u="${p.id}" data-d="${d}">${s ? `<b>${esc(s.shift_name)}</b><span>${schTime(s)}</span>` : ''}${away ? `<small class="ssup">→ ${esc(sup.to_branch?.name || '')} 지원</small>` : ''}${st ? `<i class="sst ${st.k}">${st.t}</i>` : ''}</div></td>`;
    };
    const weekHours = (p, inDay) => days.reduce((a, d) => a + (inDay(d) ? schHours(schData.get(`${p.id}|${d}`)) : 0), 0);
    const whoHtml = (p, sub, wk) => { const h = Math.round(wk / 360000) / 10;
      return `<td class="who"><button type="button" class="swho" ${edit && staff.some((x) => x.id === p.id) ? `data-mu="${p.id}"` : 'disabled'}><b>${esc(p.name)}</b><small>${sub}</small></button>${wk ? `<span class="shrs${h > 52 ? ' warn' : ''}">주 ${h}시간${h > 52 ? ' ⚠' : ''}</span>` : ''}</td>`; };
    show.forEach((b) => {
      const ppl = schPeople([b.id]);
      const guests = schGuests(b.id, days);
      if (show.length > 1) body += `<tr class="grp"><td colspan="8">${esc(b.name)}<span>${ppl.length}명${guests.length ? ` · 지원 ${guests.length}명` : ''}</span></td></tr>`;
      if (!ppl.length && !guests.length) body += `<tr><td colspan="8" class="empty">직원이 없습니다.</td></tr>`;
      ppl.forEach((p) => {
        const cells = days.map((d, i) => cellHtml(p, d, i, 'home')).join('');
        body += `<tr>${whoHtml(p, p.is_branch_manager ? '슈퍼바이저' : '', weekHours(p, () => true))}${cells}</tr>`;
      });
      // 다른 점포에서 지원 오는 사람 (2026-12-04 사용자): 지원 날만 일정, 나머지 날은 빈 회색 칸
      if (guests.length) {
        body += `<tr class="grp sgst"><td colspan="8">지원<span>${guests.length}명</span></td></tr>`;
        guests.forEach((g) => {
          const isIn = (d) => supportOn(g.p.id, d)?.to_branch_id === b.id;
          const cells = days.map((d, i) => cellHtml(g.p, d, i, isIn(d) ? 'guest' : 'na')).join('');
          body += `<tr class="sgst-row">${whoHtml(g.p, `${esc(g.from)} 소속`, weekHours(g.p, isIn))}${cells}</tr>`;
        });
      }
    });
    body += `<tr class="sum"><td class="who">근무 인원</td>${perDay.map((n) => `<td>${n}명</td>`).join('')}</tr>`;
    $('sch-grid').innerHTML = head + `<tbody>${body}</tbody>`;
    if (edit) {
      $('sch-kpi').innerHTML = [['이번 주 근무 예정', kp.plan, 'main'], ['정상', kp.ok, ''], ['지각', kp.late, 'warn'], ['조퇴', kp.early, 'warn'], ['결근', kp.abs, 'warn']]
        .map(([l, v, c]) => `<div class="kpi ${c}"><span>${l}</span><b>${v}</b></div>`).join('');
    }
    // 휴대폰: 하루씩 보기
    const d = days[schDayI];
    let list = '';
    const dayRow = (p, sub, away) => {
      const s = schData.get(`${p.id}|${d}`);
      const st = !away && edit ? schStatus(s, schAtt.get(`${p.id}|${d}`), d) : null;
      return `<div class="sday-row"><span class="sday-k">${s ? esc(s.shift_name) : ''}</span><div class="scell ${schCls(s)}${away ? ' saway' : ''}${edit ? ' ed' : ''}" data-u="${p.id}" data-d="${d}"><b>${esc(p.name)}${sub ? `<small class="ssub">${sub}</small>` : ''}</b><span>${away ? `→ ${esc(away.to_branch?.name || '')} 지원` : schTime(s) || (s ? '' : '일정 없음')}</span></div>${st ? `<i class="sst ${st.k}">${st.t}</i>` : ''}</div>`;
    };
    show.forEach((b) => {
      const ppl = schPeople([b.id]);
      if (show.length > 1) list += `<p class="sday-grp">${esc(b.name)}</p>`;
      ppl.forEach((p) => { list += dayRow(p, '', supportOn(p.id, d)); });
      const guests = schGuests(b.id, [d]);
      if (guests.length) { list += '<p class="sday-grp sgst">지원</p>'; guests.forEach((g) => { list += dayRow(g.p, `${esc(g.from)} 소속`, null); }); }
    });
    $('sch-day').innerHTML = `<div class="sday-nav"><button type="button" class="sch-nav" data-dn="-1">‹</button><b>${Number(d.slice(5, 7))}월 ${Number(d.slice(8))}일 (${WD7[schDayI]})</b><button type="button" class="sch-nav" data-dn="1">›</button></div>${list || '<p class="empty">직원이 없습니다.</p>'}`;
  }
  $('sch-prev').addEventListener('click', () => { schWeek = shiftDate(schWeek, -7); schLoad(); });
  $('sch-next').addEventListener('click', () => { schWeek = shiftDate(schWeek, 7); schLoad(); });
  $('sch-this').addEventListener('click', () => { schWeek = mondayOf(ymd(new Date())); schDayI = wdIdx(ymd(new Date())); schLoad(); });
  $('sch-bf').addEventListener('click', (e) => {
    const b = e.target.closest('[data-bf]'); if (!b) return;
    schPick = b.dataset.bf;
    if (isHQ() && schPick !== 'all') localStorage.setItem(SCH_KEY, schPick);
    schLoad(); // 보는 점포가 바뀌면 그 범위로 다시 받음
    if ([...$('su-branch').options].some((o) => o.value === schPick)) $('su-branch').value = schPick; // 일괄 등록 점포도 같이
  });
  $('sch-day').addEventListener('click', (e) => {
    const n = e.target.closest('[data-dn]');
    if (!n) return;
    schDayI += Number(n.dataset.dn);
    if (schDayI < 0) { schDayI = 6; schWeek = shiftDate(schWeek, -7); schLoad(); return; }
    if (schDayI > 6) { schDayI = 0; schWeek = shiftDate(schWeek, 7); schLoad(); return; }
    schRender();
  });
  $('sch-palette').addEventListener('click', async (e) => {
    const del = e.target.closest('[data-tp-del]');
    if (del) {
      e.stopPropagation();
      const t = shiftTypes.find((x) => String(x.id) === del.dataset.tpDel);
      if (!t || !await uiConfirm(`'${t.name}' 근무 형태를 삭제할까요?\n이미 등록된 일정은 그대로 남습니다.`)) return;
      const { error } = await sb.from('shift_types').delete().eq('id', t.id);
      if (error) return uiAlert(errMsg(error));
      if (schBrush === t.id) schBrush = null;
      await loadShiftTypes(); schRender(); return;
    }
    if (e.target.closest('#sch-type-add')) { openTypeDialog(); return; }
    const tp = e.target.closest('[data-tp]');
    if (!tp) return;
    const id = Number(tp.dataset.tp);
    schBrush = schBrush === id ? null : id; // 고른 상태에서 칸을 누르면 바로 들어감, 한 번 더 누르면 해제
    schPalette('sch-palette', true);
    $('sub-schedule').classList.toggle('brush', !!schBrush);
  });
  // 칸 누르기: 근무 형태를 골라 두었으면 바로 적용, 아니면 수정 창
  async function schCellClick(e) {
    const c = e.target.closest('.scell.ed');
    if (c) {
      const { u, d } = c.dataset;
      const t = shiftTypes.find((x) => x.id === schBrush);
      if (!t) return openCellDialog(u, d);
      const prev = schData.get(`${u}|${d}`);
      schData.set(`${u}|${d}`, { user_id: u, work_date: d, shift_name: t.name, is_off: t.is_off, start_time: t.start_time, end_time: t.end_time });
      schRender();
      try {
        const r = await schSave([schItem(u, d, t)]);
        if (r.errors.length) throw new Error(r.errors[0].error);
      } catch (err) {
        if (prev) schData.set(`${u}|${d}`, prev); else schData.delete(`${u}|${d}`);
        schRender(); uiAlert(errMsg(err));
      }
      return;
    }
    const w = e.target.closest('[data-mu]');
    if (w) openMonthDialog(w.dataset.mu, shiftDate(schWeek, 3).slice(0, 7));
  }
  $('sch-grid').addEventListener('click', schCellClick);
  $('sch-day').addEventListener('click', schCellClick);

  $('sch-copy').addEventListener('click', async () => {
    const show = schPick === 'all' ? schBranches() : schBranches().filter((b) => String(b.id) === schPick);
    const ppl = schPeople(show.map((b) => b.id));
    const prevFrom = shiftDate(schWeek, -7);
    const { data, error } = await schFetch('work_schedules', 'id, user_id, work_date, shift_name, start_time, end_time, is_off, note', prevFrom, shiftDate(schWeek, -1));
    if (error) return uiAlert(errMsg(error));
    const prev = new Map(data.map((s) => [`${s.user_id}|${s.work_date}`, s]));
    const items = [];
    ppl.forEach((p) => {
      for (let i = 0; i < 7; i++) {
        const d = shiftDate(schWeek, i);
        const s = prev.get(`${p.id}|${shiftDate(d, -7)}`);
        const cur = schData.get(`${p.id}|${d}`);
        if (!s && !cur) continue;
        items.push(s ? { user_id: p.id, work_date: d, shift_name: s.shift_name, is_off: s.is_off, start_time: tmLabel(s.start_time) || null, end_time: tmLabel(s.end_time) || null, note: s.note } : { user_id: p.id, work_date: d, shift_name: '' });
      }
    });
    if (!items.length) return uiAlert('지난주에 등록된 일정이 없습니다.');
    if (!await uiConfirm(`지난주 일정을 이번 주에 그대로 복사할까요?\n${show.length > 1 ? `${show.length}개 점포 · ` : ''}${ppl.length}명 (이번 주 일정은 바뀝니다)`)) return;
    try {
      showBusy('저장 중', '');
      const r = await schSave(items);
      hideBusy();
      if (r.errors.length) uiAlert(`${r.errors.length}칸은 저장하지 못했습니다.\n${r.errors.slice(0, 5).map((x) => x.error).join('\n')}`);
    } catch (err) { hideBusy(); uiAlert(errMsg(err)); }
    schLoad();
  });
  $('sch-xlsx').addEventListener('click', () => {
    const show = schPick === 'all' || !schCanEdit() ? schBranches() : schBranches().filter((b) => String(b.id) === schPick);
    schTemplate(shiftDate(schWeek, 3).slice(0, 7), show.map((b) => b.id), false);
  });

  // ---- 칸 수정 창 ----
  let schC = null;
  function openCellDialog(uid, date) {
    const p = staff.find((s) => s.id === uid);
    const cur = schData.get(`${uid}|${date}`) || null;
    schC = { uid, date, cur, type: cur ? typeOf(cur.shift_name) || { name: cur.shift_name, is_off: cur.is_off, start_time: cur.start_time, end_time: cur.end_time } : null };
    $('sch-cell-sub').textContent = `${p?.name || ''} · ${dateLabel(date)} · ${branchName(p?.branch_id)}`;
    const types = [...shiftTypes];
    if (schC.type && !typeOf(schC.type.name)) types.push(schC.type);
    $('sch-cell-types').innerHTML = types.map((t) => `<button type="button" class="${schCls({ shift_name: t.name, is_off: t.is_off })}${schC.type?.name === t.name ? ' on' : ''}" data-ct="${esc(t.name)}">${esc(t.name)}</button>`).join('');
    $('sch-cell-start').value = tmLabel(cur?.start_time || schC.type?.start_time) || '';
    $('sch-cell-end').value = tmLabel(cur?.end_time || schC.type?.end_time) || '';
    $('sch-cell-note').value = cur?.note || '';
    $('sch-cell-times').hidden = !schC.type || !!schC.type.is_off;
    $('sch-cell-clear').hidden = !cur;
    showError($('sch-cell-error'), '');
    $('sch-cell-dialog').showModal();
  }
  $('sch-cell-types').addEventListener('click', (e) => {
    const b = e.target.closest('[data-ct]');
    if (!b) return;
    const t = typeOf(b.dataset.ct) || schC.type;
    schC.type = t;
    $('sch-cell-types').querySelectorAll('[data-ct]').forEach((x) => x.classList.toggle('on', x === b));
    $('sch-cell-times').hidden = !!t.is_off;
    if (!t.is_off) { $('sch-cell-start').value = tmLabel(t.start_time); $('sch-cell-end').value = tmLabel(t.end_time); }
  });
  $('sch-cell-cancel').addEventListener('click', () => $('sch-cell-dialog').close());
  async function schCellSave(item) {
    try {
      const r = await schSave([item]);
      if (r.errors.length) throw new Error(r.errors[0].error);
      $('sch-cell-dialog').close();
      schLoad();
    } catch (err) { showError($('sch-cell-error'), errMsg(err)); }
  }
  $('sch-cell-clear').addEventListener('click', () => schCellSave({ user_id: schC.uid, work_date: schC.date, shift_name: '' }));
  $('sch-cell-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const t = schC?.type;
    if (!t) return showError($('sch-cell-error'), '근무 형태를 고르세요.');
    const s = $('sch-cell-start').value; const en = $('sch-cell-end').value;
    if (!t.is_off && (!s || !en || s >= en)) return showError($('sch-cell-error'), '시작 시간이 끝 시간보다 빨라야 합니다.');
    schCellSave(schItem(schC.uid, schC.date, t, s, en, $('sch-cell-note').value.trim()));
  });

  // ---- 근무 형태 추가 ----
  function openTypeDialog() {
    $('sch-type-name').value = ''; $('sch-type-off').checked = false; $('sch-type-times').hidden = false;
    showError($('sch-type-error'), '');
    $('sch-type-dialog').showModal();
  }
  $('sch-type-off').addEventListener('change', () => { $('sch-type-times').hidden = $('sch-type-off').checked; });
  $('sch-type-cancel').addEventListener('click', () => $('sch-type-dialog').close());
  $('sch-type-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('sch-type-name').value.trim();
    const off = $('sch-type-off').checked;
    const s = $('sch-type-start').value; const en = $('sch-type-end').value;
    if (!name) return;
    if (/\d{1,2}:\d{2}/.test(name)) return showError($('sch-type-error'), '이름에 시간을 넣지 마세요.');
    if (!off && (!s || !en || s >= en)) return showError($('sch-type-error'), '시작 시간이 끝 시간보다 빨라야 합니다.');
    const { error } = await sb.from('shift_types').insert({ name, is_off: off, start_time: off ? null : s, end_time: off ? null : en, sort: (Math.max(0, ...shiftTypes.filter((t) => !t.is_off).map((t) => t.sort)) + 1) });
    if (error) return showError($('sch-type-error'), /duplicate|unique/i.test(error.message) ? '같은 이름의 근무 형태가 이미 있습니다.' : errMsg(error));
    $('sch-type-dialog').close();
    await loadShiftTypes();
    schRender();
  });

  // ---- 한 직원의 한 달 일자별 지정 ----
  let schM = null;
  async function openMonthDialog(uid, ym) {
    const p = staff.find((s) => s.id === uid);
    if (!p) return;
    schM = { uid, ym, cur: new Map(), next: new Map() };
    if (!schBrush) schBrush = shiftTypes[0]?.id ?? null;
    $('sch-m-title').textContent = `근무 일정 - ${p.name}`;
    $('sch-m-sub').textContent = `${branchName(p.branch_id)}${p.is_branch_manager ? ' · 슈퍼바이저' : ''}`;
    showError($('sch-m-error'), '');
    $('sch-month-dialog').showModal();
    await schMLoad();
  }
  async function schMLoad() {
    const [from, to] = monthRange(schM.ym);
    $('sch-m-ym').textContent = `${schM.ym.slice(0, 4)}년 ${Number(schM.ym.slice(5))}월`;
    $('sch-m-cal').innerHTML = '<tbody><tr><td class="empty">불러오는 중...</td></tr></tbody>';
    const { data, error } = await sb.from('work_schedules').select('work_date, shift_name, start_time, end_time, is_off, note').eq('user_id', schM.uid).gte('work_date', from).lte('work_date', to).order('work_date');
    if (error) { showError($('sch-m-error'), errMsg(error)); return; }
    schM.cur = new Map(data.map((s) => [s.work_date, s]));
    schM.next = new Map();
    schMRender();
  }
  function schMRender() {
    schPalette('sch-m-palette', false);
    const [from, to] = monthRange(schM.ym);
    const today = ymd(new Date());
    let html = `<thead><tr>${WD7.map((w, i) => `<th class="${i === 5 ? 'sat' : i === 6 ? 'sun' : ''}">${w}</th>`).join('')}</tr></thead><tbody><tr>`;
    const lead = wdIdx(from);
    for (let i = 0; i < lead; i++) html += '<td class="out"></td>';
    let col = lead;
    for (let d = from; d <= to; d = shiftDate(d, 1)) {
      if (col === 7) { html += '</tr><tr>'; col = 0; }
      const s = schM.next.has(d) ? schM.next.get(d) : schM.cur.get(d);
      const changed = schM.next.has(d);
      html += `<td class="${col === 5 ? 'sat' : col === 6 ? 'sun' : ''}${d === today ? ' today' : ''}${changed ? ' chg' : ''}" data-md="${d}"><span class="n">${Number(d.slice(8))}</span>${s ? `<div class="c ${schCls(s)}">${esc(s.shift_name)}<span>${schTime(s)}</span></div>` : ''}</td>`;
      col += 1;
    }
    while (col < 7) { html += '<td class="out"></td>'; col += 1; }
    $('sch-m-cal').innerHTML = `${html}</tr></tbody>`;
  }
  $('sch-m-palette').addEventListener('click', (e) => {
    const tp = e.target.closest('[data-tp]');
    if (!tp) return;
    schBrush = tp.dataset.tp === 'clear' ? 'clear' : Number(tp.dataset.tp);
    schPalette('sch-m-palette', false);
  });
  $('sch-m-cal').addEventListener('click', (e) => {
    const td = e.target.closest('[data-md]');
    if (!td || !schM) return;
    const d = td.dataset.md;
    if (schBrush === 'clear') schM.next.set(d, null);
    else {
      const t = shiftTypes.find((x) => x.id === schBrush);
      if (!t) return;
      schM.next.set(d, { shift_name: t.name, is_off: t.is_off, start_time: t.start_time, end_time: t.end_time });
    }
    schMRender();
  });
  const schMMove = async (n) => {
    if (schM.next.size && !await uiConfirm('저장하지 않은 변경이 있습니다. 버리고 넘어갈까요?')) return;
    const [y, m] = schM.ym.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1 + n, 1));
    schM.ym = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
    schMLoad();
  };
  $('sch-m-prev').addEventListener('click', () => schMMove(-1));
  $('sch-m-next').addEventListener('click', () => schMMove(1));
  $('sch-m-cancel').addEventListener('click', () => { $('sch-month-dialog').close(); schM = null; });
  $('sch-m-save').addEventListener('click', async () => {
    if (!schM) return;
    const items = [...schM.next.entries()].map(([d, s]) => (s
      ? { user_id: schM.uid, work_date: d, shift_name: s.shift_name, is_off: s.is_off, start_time: tmLabel(s.start_time) || null, end_time: tmLabel(s.end_time) || null, note: schM.cur.get(d)?.note || null }
      : { user_id: schM.uid, work_date: d, shift_name: '' }));
    if (!items.length) { $('sch-month-dialog').close(); return; }
    const btn = $('sch-m-save'); btn.disabled = true;
    try {
      const r = await schSave(items);
      if (r.errors.length) throw new Error(r.errors[0].error);
      $('sch-month-dialog').close(); schM = null;
      schLoad();
    } catch (err) { showError($('sch-m-error'), errMsg(err)); }
    finally { btn.disabled = false; }
  });

  // ---- 엑셀 양식(= 다운로드) : 시트 '근무 일정' 점포·이름·아이디 + 그 달 날짜 칸 ----
  const schCellText = (s) => {
    if (!s) return '';
    const t = typeOf(s.shift_name);
    if (s.is_off || (t && !t.is_off && tmLabel(t.start_time) === tmLabel(s.start_time) && tmLabel(t.end_time) === tmLabel(s.end_time))) return s.shift_name;
    return `${s.shift_name} ${tmLabel(s.start_time)}-${tmLabel(s.end_time)}`;
  };
  async function schTemplate(ym, branchIds, blankOk) {
    await Promise.all([loadBase(), shiftTypes.length ? null : loadShiftTypes()]);
    const [from, to] = monthRange(ym);
    const { data, error } = await fetchAll(() => sb.from('work_schedules').select('user_id, work_date, shift_name, start_time, end_time, is_off')
      .gte('work_date', from).lte('work_date', to).order('work_date').order('id'));
    if (error) return uiAlert(errMsg(error));
    const map = new Map(data.map((s) => [`${s.user_id}|${s.work_date}`, s]));
    const dates = [];
    for (let d = from; d <= to; d = shiftDate(d, 1)) dates.push(d);
    const head = ['점포', '이름', '아이디', ...dates.map((d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8))}(${WD7[wdIdx(d)]})`)];
    const ids = new Set(branchIds);
    const order = branches.filter((b) => ids.has(b.id));
    const lines = [head];
    order.forEach((b) => schPeople([b.id]).forEach((p) => {
      lines.push([b.name, p.name, loginIdOf(p.email), ...dates.map((d) => schCellText(map.get(`${p.id}|${d}`)))]);
    }));
    if (lines.length === 1 && !blankOk) return uiAlert('직원이 없습니다.');
    const types = [['근무 형태', '시작', '끝'], ...shiftTypes.map((t) => [t.name, t.is_off ? '휴무' : tmLabel(t.start_time), t.is_off ? '' : tmLabel(t.end_time)]), [], ['칸에는 근무 형태 이름을 적습니다. 시간이 다르면 "오픈 08:30-15:00"처럼 적고, 비워 두면 기존 일정은 바뀌지 않습니다.']];
    const tag = order.length === 1 ? order[0].name : order.length ? `${order.length}개점포` : '양식';
    downloadXlsx(`근무일정_${ym}_${tag}.xlsx`, lines, { sheetName: '근무 일정', textCols: [2], sheets: [{ name: '근무 형태', lines: types }] });
  }

  // ---- 근무 일정 업로드 (총괄·권역 매니저): 한 파일에 여러 점포 ----
  let suPlan = null;
  async function suOpen() {
    await Promise.all([loadBase(), shiftTypes.length ? null : loadShiftTypes()]);
    if (!$('su-month').value) $('su-month').value = ymd(new Date()).slice(0, 7);
    const all = scopeBranches().filter((b) => b.is_active);
    const cur = schPick; // 근무표 위에서 고른 점포(전체/특정 점포)를 기본으로
    $('su-branch').innerHTML = `<option value="all">전체 (${isRegion() ? '담당 ' : ''}${all.length}곳)</option>${all.map((b) => `<option value="${b.id}">${esc(b.name)}</option>`).join('')}`;
    if ([...$('su-branch').options].some((o) => o.value === cur)) $('su-branch').value = cur;
  }
  $('su-template').addEventListener('click', () => {
    suTemplate($('su-month').value || ymd(new Date()).slice(0, 7), $('su-branch').value);
  });
  // 일괄 등록 양식 (2026-12-04 사용자): 점포·이름·아이디만 미리 채우고 날짜 칸은 빈칸.
  //  점포 칸·날짜 칸은 엑셀 드롭다운으로 고름 (점포 목록·근무 형태 시트 참조). 점포가 없으면 칸 제목만 있는 빈 양식.
  async function suTemplate(ym, pick) {
    await Promise.all([loadBase(), shiftTypes.length ? null : loadShiftTypes()]);
    const [from, to] = monthRange(ym);
    const dates = [];
    for (let d = from; d <= to; d = shiftDate(d, 1)) dates.push(d);
    const head = ['점포', '이름', '아이디', ...dates.map((d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8))}(${WD7[wdIdx(d)]})`)];
    const stores = scopeBranches().filter((b) => b.is_active);
    const order = pick && pick !== 'all' ? stores.filter((b) => String(b.id) === String(pick)) : stores;
    const lines = [head];
    order.forEach((b) => schPeople([b.id]).forEach((p) => lines.push([b.name, p.name, loginIdOf(p.email)])));
    const extra = 300; // 직원을 직접 더 적을 빈 줄 (아이디 칸 텍스트 서식·드롭다운 적용)
    const last = lines.length + extra; // 마지막 엑셀 줄 번호
    const types = [['근무 형태', '시작', '끝'], ...shiftTypes.map((t) => [t.name, t.is_off ? '휴무' : tmLabel(t.start_time), t.is_off ? '' : tmLabel(t.end_time)]), [], ['칸에는 근무 형태 이름을 적습니다. 시간이 다르면 "오픈 08:30-15:00"처럼 적고, 비워 두면 기존 일정은 바뀌지 않습니다.']];
    const sheets = [{ name: '근무 형태', lines: types }];
    const lists = [];
    if (stores.length) {
      sheets.push({ name: '점포 목록', lines: [['점포'], ...stores.map((b) => [b.name])] });
      lists.push({ sqref: `A2:A${last}`, src: `'점포 목록'!$A$2:$A$${stores.length + 1}`, strict: true });
    }
    if (shiftTypes.length) {
      lists.push({ sqref: `D2:${colName(3 + dates.length - 1)}${last}`, src: `'근무 형태'!$A$2:$A$${shiftTypes.length + 1}`, strict: false });
    }
    const tag = order.length === 1 ? order[0].name : '양식';
    downloadXlsx(`근무일정_${ym}_${tag}.xlsx`, lines, { sheetName: '근무 일정', textCols: [2], blankRows: extra, sheets, lists });
  }
  // 0 → A, 25 → Z, 26 → AA
  function colName(i) { let s = ''; for (i += 1; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s; }
  // 날짜 제목 → 'YYYY-MM-DD' (12/1(화), 12.1, 2026-12-01 모두 됨)
  function suDateOf(h, baseYm) {
    const s = String(h || '').trim();
    let m = s.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})/);
    if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    m = s.match(/^(\d{1,2})\s*[/.\-월]\s*(\d{1,2})/);
    if (!m) return null;
    const [by, bm] = baseYm.split('-').map(Number);
    const mo = Number(m[1]);
    const y = mo < bm - 6 ? by + 1 : mo > bm + 6 ? by - 1 : by;
    return `${y}-${String(mo).padStart(2, '0')}-${String(Number(m[2])).padStart(2, '0')}`;
  }
  // 칸 글자 → 일정 ('' = 지움). 형태 이름 / '형태 08:30-15:00' / '08:30-15:00'
  function suCell(v) {
    const s = String(v ?? '').replace(/\s+/g, ' ').trim();
    if (!s) return { item: null };
    const t = typeOf(s);
    if (t) return { item: { shift_name: t.name, is_off: !!t.is_off, start_time: t.is_off ? null : tmLabel(t.start_time), end_time: t.is_off ? null : tmLabel(t.end_time) } };
    const m = s.match(/^(.*?)\s*(\d{1,2}):?(\d{2})\s*[-~]\s*(\d{1,2}):?(\d{2})$/);
    if (!m) return { err: `없는 근무 형태 "${s}"` };
    const st = `${m[2].padStart(2, '0')}:${m[3]}`; const en = `${m[4].padStart(2, '0')}:${m[5]}`;
    if (Number(m[2]) > 23 || Number(m[4]) > 23 || Number(m[3]) > 59 || Number(m[5]) > 59) return { err: `시간이 올바르지 않음 "${s}"` };
    if (st >= en) return { err: `시작이 끝보다 늦음 "${s}"` };
    const name = (m[1] || '근무').trim().slice(0, 10);
    if (typeOf(name)?.is_off) return { err: `휴무에는 시간을 적지 않습니다 "${s}"` };
    return { item: { shift_name: name, is_off: false, start_time: st, end_time: en } };
  }
  $('su-file').addEventListener('change', (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (file) handleSuFile(file);
  });
  // 파일 끌어다 놓기 (직원 일괄 등록과 같은 방식)
  const suDrop = $('su-drop');
  ['dragenter', 'dragover'].forEach((t) => suDrop.addEventListener(t, (e) => { e.preventDefault(); suDrop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((t) => suDrop.addEventListener(t, (e) => { e.preventDefault(); if (t === 'drop' || !suDrop.contains(e.relatedTarget)) suDrop.classList.remove('over'); }));
  suDrop.addEventListener('drop', (e) => { const f = e.dataTransfer?.files?.[0]; if (f) handleSuFile(f); });
  async function handleSuFile(file) {
    $('su-file-name').textContent = `올린 파일: ${file.name}`;
    $('su-result').hidden = true; suPlan = null;
    let table;
    try { table = await readSheet(file); } catch (e) { uiAlert(e.message || '파일을 읽지 못했습니다.'); return; }
    const ym = $('su-month').value || ymd(new Date()).slice(0, 7);
    const norm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
    const hi = table.findIndex((r) => r.some((c) => norm(c) === '아이디'));
    if (hi < 0) { uiAlert('양식의 제목 줄(점포·이름·아이디)을 찾지 못했습니다.\n[양식 다운로드]로 받은 파일을 써 주세요.'); return; }
    const head = table[hi].map(norm);
    const cId = head.indexOf('아이디'); const cName = head.indexOf('이름'); const cBr = head.findIndex((h) => h === '점포' || h === '지점');
    const dcols = head.map((h, i) => ({ i, d: suDateOf(h, ym) })).filter((x) => x.d);
    if (!dcols.length) { uiAlert('날짜 칸(예: 12/1(화))을 찾지 못했습니다.'); return; }
    const scope = new Set(scopeBranches().map((b) => b.id));
    const byLogin = new Map(staff.map((s) => [loginIdOf(s.email).toLowerCase(), s]));
    const rows = [];
    const seen = new Set();
    table.slice(hi + 1).forEach((r, k) => {
      const lid = norm(r[cId]).toLowerCase();
      if (!lid && dcols.every(({ i }) => !norm(r[i]))) return; // 빈 줄
      const row = { line: hi + k + 2, br: cBr >= 0 ? norm(r[cBr]) : '', name: cName >= 0 ? norm(r[cName]) : '', lid, user: null, errs: [], cells: [] };
      const u = byLogin.get(lid);
      if (!lid) row.errs.push('아이디 없음');
      else if (!u) row.errs.push(`없는 아이디 "${lid}"`);
      else if (u.deleted_at) row.errs.push('퇴사한 직원');
      else if (!isWorker(u)) row.errs.push('매니저 계정은 근무 일정 대상이 아님');
      else if (!(isHQ() || scope.has(u.branch_id))) row.errs.push('담당 점포 직원이 아님');
      else if (row.br && row.br !== branchName(u.branch_id)) row.errs.push(`점포가 다름 (소속: ${branchName(u.branch_id)})`);
      else if (seen.has(u.id)) row.errs.push('같은 직원이 두 줄 있음');
      if (u) { row.user = u; seen.add(u.id); if (!row.br) row.br = branchName(u.branch_id); if (!row.name) row.name = u.name; }
      dcols.forEach(({ i, d }) => {
        const c = suCell(r[i]);
        if (c.err) row.errs.push(`${Number(d.slice(5, 7))}/${Number(d.slice(8))} ${c.err}`);
        row.cells.push({ d, item: c.item || null });
      });
      rows.push(row);
    });
    if (!rows.length) { uiAlert('직원 줄이 없습니다.'); return; }
    // 이미 등록된 일정과 비교해 바뀐 칸만 보냄
    const dates = dcols.map((x) => x.d).sort();
    const { data: ex, error } = await fetchAll(() => sb.from('work_schedules').select('user_id, work_date, shift_name, start_time, end_time, is_off')
      .gte('work_date', dates[0]).lte('work_date', dates[dates.length - 1]).order('work_date').order('id'));
    if (error) { uiAlert(errMsg(error)); return; }
    const exMap = new Map(ex.map((s) => [`${s.user_id}|${s.work_date}`, s]));
    const same = (a, b) => (!a && !b) || (a && b && a.shift_name === b.shift_name && !!a.is_off === !!b.is_off && tmLabel(a.start_time) === tmLabel(b.start_time) && tmLabel(a.end_time) === tmLabel(b.end_time));
    const items = [];
    const groups = new Map();
    rows.forEach((row) => {
      const g = groups.get(row.br || '(점포 없음)') || { people: 0, work: 0, off: 0, err: 0 };
      groups.set(row.br || '(점포 없음)', g);
      if (row.errs.length) { g.err += 1; return; }
      g.people += 1;
      row.cells.forEach(({ d, item }) => {
        // 빈칸은 '바꾸지 않음' (2026-12-04: 양식이 빈칸으로 나가므로, 빈칸=삭제면 기존 일정이 지워짐)
        if (!item) return;
        if (item.is_off) g.off += 1; else g.work += 1;
        if (same(item, exMap.get(`${row.user.id}|${d}`))) return;
        items.push({ user_id: row.user.id, work_date: d, ...item });
      });
    });
    const bad = rows.filter((r) => r.errs.length);
    const okN = rows.length - bad.length;
    suPlan = { items, okN };
    $('su-file-info').className = `msg ${bad.length ? 'warn' : 'ok'}`;
    $('su-file-info').textContent = `${groups.size}개 점포 · ${rows.length}명 · ${dates[0].slice(5).replace('-', '/')}~${dates[dates.length - 1].slice(5).replace('-', '/')} · 바뀌는 칸 ${items.length.toLocaleString()}개${bad.length ? ` · 오류 ${bad.length}명` : ''}`;
    $('su-list').innerHTML = [...groups.entries()].map(([n, g]) => `<tr><td>${esc(n)}</td><td>${g.people}명</td><td>${g.work}</td><td>${g.off}</td><td class="${g.err ? 'su-bad' : ''}">${g.err}</td><td>${g.err ? `<span class="su-chip err">오류 ${g.err}명</span>` : '<span class="su-chip ok">확인 완료</span>'}</td></tr>`).join('');
    $('su-errs').hidden = !bad.length;
    $('su-errs').innerHTML = bad.slice(0, 100).map((r) => `<div><b>${r.line}줄 · ${esc(r.br)} · ${esc(r.name || r.lid)}</b> ${esc(r.errs.slice(0, 3).join(', '))}${r.errs.length > 3 ? ` 외 ${r.errs.length - 3}건` : ''}</div>`).join('') + (bad.length > 100 ? `<div>… 외 ${bad.length - 100}명</div>` : '');
    $('su-save').textContent = bad.length ? `오류 빼고 등록 (${okN}명)` : `등록 (${okN}명)`;
    $('su-save').disabled = !okN || !items.length;
    if (okN && !items.length) $('su-save').textContent = '바뀐 일정 없음';
    $('su-msg').hidden = true;
    $('su-result').hidden = false;
  }
  $('su-retry').addEventListener('click', () => { $('su-result').hidden = true; suPlan = null; $('su-file-name').textContent = ''; });
  $('su-save').addEventListener('click', async () => {
    if (!suPlan?.items.length) return;
    const btn = $('su-save'); btn.disabled = true;
    const msg = $('su-msg');
    msg.hidden = false; msg.className = 'msg'; msg.textContent = '저장 중...';
    try {
      const r = await schSave(suPlan.items, (d, t) => { msg.textContent = `저장 중... ${d.toLocaleString()} / ${t.toLocaleString()}칸`; });
      msg.className = r.errors.length ? 'msg warn' : 'msg ok';
      msg.textContent = `저장 완료 · ${suPlan.okN}명, ${(r.saved + r.deleted).toLocaleString()}칸 반영${r.errors.length ? ` · ${r.errors.length}칸 저장 못 함 (${r.errors[0].error})` : ''}`;
      suPlan = null;
      btn.textContent = '등록 완료';
      if (schWeek) schLoad();
    } catch (err) {
      msg.className = 'msg error'; msg.textContent = errMsg(err);
      btn.disabled = false;
    }
  });

  // ---- 본인 일정 (일반 사용자·슈퍼바이저): 오늘 스케줄 카드 · 홈 '이번 주 내 근무' ----
  let mySched = new Map();
  async function loadMySchedules() {
    if (!me || !isWorker(me)) return;
    const t = ymd(new Date());
    const [{ data }] = await Promise.all([
      sb.from('work_schedules').select('work_date, shift_name, start_time, end_time, is_off, note').eq('user_id', me.id)
        .gte('work_date', shiftDate(t, -14)).lte('work_date', shiftDate(t, 35)).order('work_date'),
      shiftTypes.length ? null : loadShiftTypes(),
    ]);
    mySched = new Map((data || []).map((s) => [s.work_date, s]));
    // 정규 근무 계산용 캐시도 같이 채움 (기간 안에서 일정 없는 날 = 휴무)
    for (let d = shiftDate(t, -14); d <= shiftDate(t, 35); d = shiftDate(d, 1)) schedCache.set(`${me.id}|${d}`, mySched.get(d) ? { user_id: me.id, ...mySched.get(d) } : null);
  }

  // ---------------------------------------------------------------
  //  홈 화면 바로가기 추가 안내 (휴대폰 종류별 그림 단계)
  //  ※ 휴대폰 운영체제가 막아 두어 자동 추가는 불가 → 누를 곳을 그림으로 안내
  // ---------------------------------------------------------------
  const UA = navigator.userAgent;
  const isIOS = /iPhone|iPad|iPod/i.test(UA) || (/Macintosh/.test(UA) && navigator.maxTouchPoints > 1);
  const isAndroid = /Android/i.test(UA);
  const inAppName = /KAKAOTALK/i.test(UA) ? '카카오톡' : /NAVER/i.test(UA) ? '네이버' : /Instagram/i.test(UA) ? '인스타그램'
    : /FBAN|FBAV/i.test(UA) ? '페이스북' : /Line\//i.test(UA) ? '라인' : /DaumApps/i.test(UA) ? '다음' : '';
  const isStandalone = window.navigator.standalone === true || window.matchMedia?.('(display-mode: standalone)').matches;

  // 그림(SVG) 공통 조각
  const SVG = (h, body) => `<svg viewBox="0 0 320 ${h}" xmlns="http://www.w3.org/2000/svg" font-family="inherit" role="img">${body}</svg>`;
  const ring = (cx, cy, r) => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#e0443e" stroke-width="3"/>`;
  const arrowDown = (x, y1, y2) => `<line x1="${x}" y1="${y1}" x2="${x}" y2="${y2 - 8}" stroke="#e0443e" stroke-width="3"/><polygon points="${x - 7},${y2 - 10} ${x + 7},${y2 - 10} ${x},${y2}" fill="#e0443e"/>`;
  const arrowUp = (x, y1, y2) => `<line x1="${x}" y1="${y1}" x2="${x}" y2="${y2 + 8}" stroke="#e0443e" stroke-width="3"/><polygon points="${x - 7},${y2 + 10} ${x + 7},${y2 + 10} ${x},${y2}" fill="#e0443e"/>`;
  const greyRow = (y, w = 150) => `<rect x="24" y="${y}" width="272" height="30" rx="6" fill="#fff"/><rect x="36" y="${y + 11}" width="${w}" height="8" rx="4" fill="#d1d1d6"/>`;
  const hiRow = (y, label, icon) => `<rect x="24" y="${y}" width="272" height="34" rx="6" fill="#fff1f0" stroke="#e0443e" stroke-width="2"/>
    <text x="36" y="${y + 22}" font-size="14" font-weight="700" fill="#111">${label}</text>
    <text x="284" y="${y + 23}" font-size="16" text-anchor="end" fill="#111">${icon}</text>`;
  const iconPreview = (y) => `<rect x="128" y="${y}" width="64" height="64" rx="14" fill="#fff" stroke="#d1d1d6"/>
    <image href="icons/icon-192.png" x="132" y="${y + 4}" width="56" height="56"/>
    <text x="160" y="${y + 82}" font-size="12" text-anchor="middle" fill="#333">아데코 근태</text>`;

  const STEPS = {
    // 아이폰 사파리 — 최신 iOS(26) 기본 화면 기준: 맨 아래 [<] [☰ 주소 ↻] [⧉]
    ios: [
      {
        text: 'Safari 화면 <b>맨 아래 주소창 왼쪽</b>의 <b>☰</b> 버튼을 누르세요',
        sub: '기기에 따라 이 버튼이 <b>⋯</b> 모양일 수 있어요. 아래 막대가 안 보이면 화면을 살짝 아래로 내렸다 올려 주세요.',
        svg: SVG(100, `<rect width="320" height="100" rx="12" fill="#f2f2f7"/>
          <text x="16" y="22" font-size="11" fill="#8e8e93">휴대폰 화면 맨 아래</text>
          <circle cx="32" cy="64" r="20" fill="#fff" stroke="#d1d1d6"/>
          <text x="32" y="70" font-size="18" text-anchor="middle" fill="#111">‹</text>
          <rect x="60" y="44" width="200" height="40" rx="20" fill="#fff" stroke="#d1d1d6"/>
          <text x="84" y="70" font-size="18" text-anchor="middle" fill="#111">☰</text>
          <text x="168" y="69" font-size="13" text-anchor="middle" fill="#333">…tendance.github.io</text>
          <text x="242" y="70" font-size="16" text-anchor="middle" fill="#111">↻</text>
          <circle cx="290" cy="64" r="20" fill="#fff" stroke="#d1d1d6"/>
          <text x="290" y="70" font-size="16" text-anchor="middle" fill="#111">⧉</text>
          ${ring(84, 64, 17)}${arrowDown(84, 6, 44)}`),
      },
      {
        text: '메뉴에서 <b>공유</b>를 누르세요',
        svg: SVG(120, `<rect width="320" height="120" rx="12" fill="#f2f2f7"/>
          ${greyRow(14, 120)}${hiRow(48, '공유', '□↑')}${greyRow(86, 160)}`),
      },
      {
        text: '목록을 <b>아래로 내려서</b> <b>홈 화면에 추가</b>를 누르세요',
        sub: '처음에는 "복사" 같은 항목만 보여요. 손가락으로 목록을 위로 밀어 아래쪽을 보세요. 끝까지 내려도 없으면 맨 아래 <b>작업 편집</b>을 눌러 "홈 화면에 추가" 옆 <b>+</b>를 눌러 주세요.',
        svg: SVG(170, `<rect width="320" height="170" rx="12" fill="#f2f2f7"/>
          <circle cx="50" cy="26" r="14" fill="#d1d1d6"/><circle cx="100" cy="26" r="14" fill="#d1d1d6"/><circle cx="150" cy="26" r="14" fill="#d1d1d6"/><circle cx="200" cy="26" r="14" fill="#d1d1d6"/>
          ${greyRow(52, 90)}${greyRow(86, 140)}${hiRow(124, '홈 화면에 추가', '⊞')}
          <text x="300" y="104" font-size="11" text-anchor="end" fill="#e0443e">↓ 아래로 내리기</text>`),
      },
      {
        text: '<b>웹 앱으로 열기</b>가 켜진 채로 오른쪽 위 <b>추가</b>를 누르면 끝!',
        sub: '홈 화면에 "아데코 근태" 아이콘이 생기고, 누르면 앱처럼 바로 열립니다.',
        svg: SVG(196, `<rect width="320" height="196" rx="12" fill="#f2f2f7"/>
          <text x="20" y="28" font-size="14" fill="#007aff">취소</text>
          <text x="160" y="28" font-size="14" font-weight="700" text-anchor="middle" fill="#111">홈 화면에 추가</text>
          <text x="296" y="28" font-size="14" font-weight="700" text-anchor="end" fill="#007aff">추가</text>
          ${ring(282, 23, 22)}${iconPreview(46)}
          <rect x="24" y="146" width="272" height="36" rx="8" fill="#fff"/>
          <text x="38" y="169" font-size="13" fill="#111">웹 앱으로 열기</text>
          <rect x="246" y="153" width="40" height="22" rx="11" fill="#34c759"/><circle cx="275" cy="164" r="9" fill="#fff"/>`),
      },
    ],
    // 안드로이드 크롬
    android: [
      {
        text: '크롬 화면 <b>오른쪽 위</b>의 <b>⋮</b> 버튼을 누르세요',
        svg: SVG(90, `<rect width="320" height="90" rx="12" fill="#f2f2f7"/>
          <text x="16" y="20" font-size="11" fill="#8e8e93">휴대폰 화면 맨 위</text>
          <rect x="12" y="30" width="240" height="38" rx="19" fill="#fff" stroke="#d1d1d6"/>
          <text x="132" y="54" font-size="13" text-anchor="middle" fill="#333">adecco-attendance.github.io</text>
          <text x="288" y="58" font-size="22" font-weight="700" text-anchor="middle" fill="#111">⋮</text>
          ${ring(288, 50, 20)}${arrowUp(288, 88, 74)}`),
      },
      {
        text: '메뉴에서 <b>홈 화면에 추가</b>를 누르세요',
        sub: '메뉴 이름이 기종에 따라 "홈 화면에 추가" 또는 "바로가기 추가"로 보일 수 있어요.',
        svg: SVG(130, `<rect width="320" height="130" rx="12" fill="#f2f2f7"/>
          ${greyRow(12, 110)}${greyRow(46, 140)}${hiRow(82, '홈 화면에 추가', '⊞')}`),
      },
      {
        text: '<b>설치</b>(또는 <b>추가</b>)를 누르면 끝!',
        sub: '"설치"와 "바로가기 만들기" 중에 고르라고 하면 <b>설치</b>를 눌러 주세요. 그래야 주소창 없이 앱처럼 열려요.',
        svg: SVG(150, `<rect width="320" height="150" rx="12" fill="#f2f2f7"/>
          ${iconPreview(14)}
          <text x="200" y="134" font-size="14" fill="#1a73e8">취소</text>
          <text x="282" y="134" font-size="14" font-weight="700" text-anchor="middle" fill="#1a73e8">설치</text>
          ${ring(282, 129, 22)}`),
      },
    ],
  };

  function renderA2hs(os) {
    document.querySelectorAll('#a2hs-dialog [data-os]').forEach((b) => b.classList.toggle('active', b.dataset.os === os));
    let html = '';
    if (inAppName) {
      html += `<div class="a2hs-step a2hs-warn">
        <p>⚠️ 지금 <b>${inAppName} 앱 안</b>에서 열려 있어요. 여기서는 홈 화면에 추가할 수 없습니다.</p>
        <p class="sub">${os === 'ios'
          ? '오른쪽 아래(또는 위) <b>⋯</b> 버튼 → <b>Safari로 열기</b>를 누른 뒤, 열린 Safari에서 이 버튼을 다시 눌러 주세요.'
          : '오른쪽 위(또는 아래) <b>⋮</b> 버튼 → <b>다른 브라우저로 열기</b>(크롬)를 누른 뒤, 크롬에서 이 버튼을 다시 눌러 주세요.'}</p>
      </div>`;
    }
    html += STEPS[os].map((s, i) => `
      <div class="a2hs-step">
        <p><span class="a2hs-num">${i + 1}</span>${s.text}</p>
        ${s.svg}
        ${s.sub ? `<p class="sub">${s.sub}</p>` : ''}
      </div>`).join('');
    $('a2hs-steps').innerHTML = html;
  }

  document.querySelectorAll('.a2hs-open').forEach((btn) => {
    if (isStandalone) btn.hidden = true; // 이미 홈 화면 아이콘으로 연 경우
    btn.addEventListener('click', () => {
      renderA2hs(isAndroid ? 'android' : 'ios');
      $('a2hs-dialog').showModal();
      $('a2hs-steps').scrollTop = 0;
    });
  });
  document.querySelectorAll('#a2hs-dialog [data-os]').forEach((b) => b.addEventListener('click', () => renderA2hs(b.dataset.os)));
  $('a2hs-close').addEventListener('click', () => $('a2hs-dialog').close());

  // ---------------------------------------------------------------
  //  시작
  // ---------------------------------------------------------------
  (async () => {
    const { data } = await sb.auth.getSession();
    if (data?.session?.user) enterApp(data.session.user);
    else showView('login');
  })();
})();
