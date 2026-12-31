let me = null;
let bootstrap = null;
let sessionToken = '';
let currentRows = [];

// 登录令牌缓存：刷新页面后自动恢复登录，退出或失效时清除
const SESSION_KEY = 'timekeeper.session';
function setSessionToken(token) {
  sessionToken = token || '';
  try {
    if (sessionToken) localStorage.setItem(SESSION_KEY, sessionToken);
    else localStorage.removeItem(SESSION_KEY);
  } catch (_) { /* 隐私模式等场景下降级为仅内存会话 */ }
}
function cachedSessionToken() {
  try { return localStorage.getItem(SESSION_KEY) || ''; } catch (_) { return ''; }
}

const $ = id => document.getElementById(id);

// 支持挂在反向代理子路径下（如 IIS 的 /timekeeper），自动识别当前路径前缀
const PREFIX = location.pathname.replace(/\/(index\.html)?$/, '');

// 登录失效时弹提示，确定后回到登录页；并发请求只弹一次
let reloginPrompting = false;
function handleSessionExpired() {
  if (reloginPrompting) return;
  reloginPrompting = true;
  askConfirm('登录状态已失效，请重新登录', () => {
    setSessionToken('');
    window.location.reload();
  }, () => { reloginPrompting = false; });
}

function request(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (sessionToken) headers.Authorization = `Bearer ${sessionToken}`;
  return fetch(PREFIX + path, {
    method: opts.method || 'GET',
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  }).then(r => {
    // 已登录状态下收到 401（会话过期/服务重启/改密）→ 提示重新登录；登录页阶段不提示
    if (r.status === 401 && me) handleSessionExpired();
    return r;
  });
}

async function api(path, opts = {}) {
  const r = await request(path, opts);
  const j = await r.json();
  if (!r.ok || j.ok === false) throw new Error(j.error || '请求失败');
  return j;
}

function msg(el, text, ok) {
  el.textContent = text;
  el.className = 'msg ' + (ok ? 'ok' : 'err');
}

// 全局轻提示（顶部浮层，自动消失）；登录前的错误仍用 loginMsg 留在表单下方
let toastTimer = null;
function toast(text, ok = true) {
  let el = $('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.setAttribute('role', 'status');
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.className = (ok ? 'ok' : 'err') + ' show';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}

// 页面内确认：替代 window.confirm（部分内嵌预览面板会拦截原生弹窗）
let pendingConfirm = null;
function askConfirm(text, onYes, onNo) {
  pendingConfirm?.onNo?.();
  pendingConfirm = { onYes, onNo };
  $('confirmText').textContent = text;
  $('confirmBox').style.display = 'flex';
}
function closeConfirm() {
  pendingConfirm = null;
  $('confirmBox').style.display = 'none';
}
$('confirmYes').onclick = async () => {
  const fn = pendingConfirm?.onYes;
  closeConfirm();
  if (fn) await fn();
};
$('confirmNo').onclick = () => {
  const fn = pendingConfirm?.onNo;
  closeConfirm();
  if (fn) fn();
};

// 工作描述的多行编号规则：与导出器保持一致，仅展示，不改写数据库内容
const ROMAN = ['i','ii','iii','iv','v','vi','vii','viii','ix','x',
  'xi','xii','xiii','xiv','xv','xvi','xvii','xviii','xix','xx'];
function roman(n) { return ROMAN[n - 1] || String(n); }
function descLines(text) {
  return String(text || '').replace(/\r\n?/g, '\n').split('\n')
    .map(s => s.trim()).filter(Boolean);
}
function formatDesc(text) {
  const lines = descLines(text);
  return lines.length > 1
    ? lines.map((s, i) => `${roman(i + 1)}.${s}`).join('\n')
    : (lines[0] || '');
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function init() {
  const { employees } = await api('/api/bootstrap');
  const sel = $('loginSelect');
  sel.replaceChildren(...employees.map(e => new Option(`${e.emp_no}. ${e.name}`, e.id)));
  await restoreSession();
}

// 用缓存的令牌恢复登录态；令牌失效（过期/改密/服务重启）则清缓存留在登录页
async function restoreSession() {
  const token = cachedSessionToken();
  if (!token) return false;
  sessionToken = token;
  try {
    const { employee } = await api('/api/me');
    bootstrap = await api('/api/bootstrap');
    enterApp(employee);
    return true;
  } catch (_) {
    setSessionToken('');
    return false;
  }
}

function initEmployeeForms() {
  $('missingWeek').value = bootstrap.week.week_start;
  $('summaryWeek').value = bootstrap.week.week_start;
  initQuarterSelect();
  initCrossMonth();
  fillNodes();
}

// 交叉核算表默认月份：本月（一期=一个月）
function initCrossMonth() {
  const now = new Date();
  $('crossMonth').value = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

// 季度汇总下拉：最近 8 个自然季度，默认当前季度
function initQuarterSelect() {
  const now = new Date();
  let y = now.getFullYear();
  let q = Math.floor(now.getMonth() / 3) + 1;
  const opts = [];
  for (let i = 0; i < 8; i++) {
    opts.push(`<option value="${y}Q${q}">${y} Q${q}</option>`);
    q -= 1;
    if (q === 0) { q = 4; y -= 1; }
  }
  $('quarterSelect').innerHTML = opts.join('');
}

// 仅为展示计算层级编号（1 / 1.1 / 1.1.1），不写入数据，不影响项目名与记录快照
function numberedNodes() {
  const counters = {};
  const prefixes = {};
  return bootstrap.nodes.map(n => {
    const pk = n.parent_id === null ? 'root' : String(n.parent_id);
    counters[pk] = (counters[pk] || 0) + 1;
    const prefix = n.parent_id === null ? '' : (prefixes[pk] || '') + '.';
    const num = prefix + counters[pk];
    prefixes[String(n.id)] = num;
    return { ...n, num };
  });
}

function nodeOptions(placeholder) {
  const listed = numberedNodes();
  const head = placeholder ? `<option value="">${placeholder}</option>` : '';
  return head + listed.map(n => {
    const bold = n.depth === 0 ? ' style="font-weight:bold"' : '';
    return `<option value="${n.id}"${bold}>${'　'.repeat(n.depth)}${n.num} ${esc(n.name)}</option>`;
  }).join('');
}

function fillNodes() {
  $('parentNode').innerHTML = nodeOptions('（根节点）');
  $('branchSelect').innerHTML = nodeOptions('（全部分支）');
  $('quarterBranchSelect').innerHTML = nodeOptions('（全部分支）');
  $('reportBranch').innerHTML = nodeOptions('（全部项目）');
  $('trendNode').innerHTML = nodeOptions(null);
  renderNodeTree();
}

function dateInfo(day) {
  return (bootstrap.allowed_dates || []).find(x => x.date === day);
}

// 项目归属下拉：Q=黔如 / L=隶首 / N=非工（交叉核算用，界面只显示中文）
const NODE_OWNER_DEFS = [
  { key: 'Q', label: '黔如' },
  { key: 'L', label: '隶首' },
  { key: 'N', label: '非工' },
];

function renderNodeTree() {
  $('nodeTree').innerHTML = numberedNodes().map(n =>
    `<div class="node-row${n.depth === 0 ? ' root-node' : ''}" data-id="${n.id}">` +
    `<span class="node-name" style="padding-left:${n.depth * 20}px">${'　'.repeat(n.depth)}${n.num} ${esc(n.name)}</span>` +
    `<select class="node-owner" title="项目归属（交叉核算用）">` +
    NODE_OWNER_DEFS.map(o =>
      `<option value="${o.key}"${(n.owner || 'L') === o.key ? ' selected' : ''}>${o.label}</option>`
    ).join('') + `</select></div>`
  ).join('');
  $('nodeTree').querySelectorAll('.node-row').forEach(d => {
    d.onclick = ev => {
      if (ev.target.closest('select')) return;
      $('nodeTree').querySelectorAll('.node-row').forEach(x => x.classList.remove('selected'));
      d.classList.add('selected');
      $('parentNode').value = d.dataset.id;
    };
  });
  $('nodeTree').querySelectorAll('.node-owner').forEach(sel => {
    sel.onclick = ev => ev.stopPropagation();
    sel.onchange = async () => {
      const row = sel.closest('.node-row');
      try {
        await api('/api/nodes', {
          method: 'POST',
          body: { role: me.role, action: 'set_owner', id: Number(row.dataset.id), owner: sel.value },
        });
        bootstrap = await api('/api/bootstrap');
        const selected = $('nodeTree').querySelector('.node-row.selected')?.dataset.id;
        fillNodes();
        if (selected) {
          const again = $('nodeTree').querySelector(`.node-row[data-id="${selected}"]`);
          if (again) again.classList.add('selected');
        }
        toast('项目归属已更新');
      } catch (e) { toast(e.message, false); }
    };
  });
}

// 角色判断：role 可能是逗号分隔的多角色
function myRoles() {
  return String(me?.role || '').split(',').map(s => s.trim()).filter(Boolean);
}
function myHas(role) { return myRoles().includes(role); }
function myCanManageUser() { return myHas('manager') || myHas('admin'); }

$('loginForm').onsubmit = async event => {
  event.preventDefault();
  const previousToken = sessionToken;
  let emp;
  $('loginBtn').disabled = true;
  try {
    const result = await api('/api/login', { method: 'POST', body: {
      id: Number($('loginSelect').value), password: $('loginPassword').value,
    } });
    sessionToken = result.token;
    bootstrap = await api('/api/bootstrap');
    emp = result.employee;
  } catch (e) {
    sessionToken = previousToken;
    msg($('loginMsg'), e.message, false);
    return;
  } finally {
    $('loginBtn').disabled = false;
    $('loginPassword').value = '';
  }
  setSessionToken(sessionToken);
  enterApp(emp);
};

// 登录成功（含刷新后恢复会话）后进入主界面
function enterApp(emp) {
  $('loginMsg').textContent = '';
  if (me?.id !== emp.id) {
    initEmployeeForms();
    initWeekForm();
    currentRows = [];
    $('recordTable').querySelector('tbody').replaceChildren();
    $('recordsTotal').textContent = '列表合计：0h';
    $('formMsg').textContent = '';
  }
  me = emp;
  closePasswordForm();
  $('loginForm').hidden = true;
  $('loginPanel').hidden = true;
  $('changePasswordBtn').hidden = false;
  $('logoutBtn').hidden = false;
  const roleLabel = myRoles().join('+') || 'staff';
  $('whoami').textContent = `当前：${me.emp_no}.${me.name}（${roleLabel}）`;
  $('tabs').style.display = 'flex';
  $('main').style.display = 'block';
  // 缺失与提醒/统计报表/管理：leader 及以上；周报汇总：所有人（后端按角色限定可见范围）
  const canViewMissing = ['leader', 'manager', 'admin'].some(r => myHas(r));
  document.querySelectorAll('#tabs button').forEach(b => {
    let show = true;
    if (b.dataset.tab === 'missing' || ['reports', 'admin'].includes(b.dataset.tab)) show = canViewMissing;
    b.style.display = show ? '' : 'none';
  });
  // 管理页子Tab：用户管理仅 manager/admin 可见；无权限用户默认停在项目管理
  const userTab = document.querySelector('#adminSubTabs button[data-subtab="users"]');
  userTab.style.display = myCanManageUser() ? '' : 'none';
  // 统计报表：交叉核算表仅 manager/admin 可见（Leader 不可读）
  document.querySelector('#reportSubTabs button[data-subtab="cross"]').style.display =
    myCanManageUser() ? '' : 'none';
  switchSubTab('projects');
  document.querySelector('#tabs button[data-tab="records"]').click();
}

$('logoutBtn').onclick = async () => {
  $('logoutBtn').disabled = true;
  try {
    await api('/api/logout', { method: 'POST' });
    setSessionToken('');
    window.location.reload();
  } catch (e) {
    toast(e.message, false);
    $('logoutBtn').disabled = false;
  }
};

function closePasswordForm() {
  $('passwordForm').reset();
  $('passwordForm').hidden = true;
  $('passwordMsg').textContent = '';
}

$('changePasswordBtn').onclick = () => {
  $('passwordForm').hidden = false;
  $('loginMsg').textContent = '';
  $('currentPassword').focus();
};
$('cancelPasswordBtn').onclick = closePasswordForm;

$('passwordForm').onsubmit = async event => {
  event.preventDefault();
  const newPassword = $('newPassword').value;
  if (newPassword !== $('confirmPassword').value) {
    msg($('passwordMsg'), '两次输入的新密码不一致', false);
    $('confirmPassword').focus();
    return;
  }
  const token = sessionToken;
  $('savePasswordBtn').disabled = true;
  $('logoutBtn').disabled = true;
  try {
    const result = await api('/api/password', { method: 'POST', body: {
      current_password: $('currentPassword').value, new_password: newPassword,
    } });
    if (token === sessionToken) setSessionToken(result.token);
    closePasswordForm();
    toast('密码已修改', true);
  } catch (e) {
    msg($('passwordMsg'), e.message, false);
  } finally {
    $('savePasswordBtn').disabled = false;
    $('logoutBtn').disabled = false;
  }
};

document.querySelectorAll('#tabs button').forEach(b => {
  b.onclick = () => {
    document.querySelectorAll('#tabs button').forEach(x => x.classList.remove('active'));
    b.classList.add('active');
    document.querySelectorAll('.tab').forEach(s => s.style.display = 'none');
    $('tab-' + b.dataset.tab).style.display = 'block';
    if (b.dataset.tab === 'records') loadRecords();
    if (b.dataset.tab === 'weekly') {
      // 本次会话改过工作日历后重建表单，默认展开日期随之更新
      if (calendarDirty) {
        calendarDirty = false;
        initWeekForm();
      }
      refreshProjectSelects();
      // 进入每周填报时刷新所选周：有未保存改动则保留，避免误清
      const group = currentWeekGroup();
      if (group && !group.dataset.dirty) {
        loadWeekIntoForm(group.dataset.week);
      }
    }
    if (b.dataset.tab === 'missing') loadMissing();
    if (b.dataset.tab === 'summary') switchSummarySubTab(summarySubTab);
    if (b.dataset.tab === 'reports') switchReportSubTab('hours');
    if (b.dataset.tab === 'calendar') loadCalendar();
    if (b.dataset.tab === 'admin') {
      switchSubTab('projects');
    }
  };
});

function currentWeekGroup() {
  return [...$('weekDays').children].find(g => g.dataset.week === $('fillWeek').value);
}

function createWeekDay(day, records) {
  const section = document.createElement('fieldset');
  section.className = 'week-day';
  section.dataset.date = day.date;
  section.innerHTML = `<legend>${esc(day.label)}</legend>
    <div class="week-rows"></div><button type="button" class="mini">添加项目</button>`;
  section.querySelector('button').onclick = () => addWeekRow(section);
  if (records && records.length) records.forEach(r => addWeekRow(section, r));
  else addWeekRow(section);
  return section;
}

function addWeekendButton(group, weekend, day) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = `添加周${day.weekday}（${day.date}）`;
  button.onclick = () => {
    const nextDay = [...group.querySelectorAll('.week-day')]
      .find(section => section.dataset.date > day.date);
    const section = createWeekDay(day, null);
    group.insertBefore(section, nextDay || weekend);
    button.remove();
    section.querySelector('select').focus();
  };
  weekend.append(button);
}

function initWeekForm() {
  const weeks = new Map();
  for (const day of bootstrap.allowed_dates) {
    if (!weeks.has(day.week_start)) weeks.set(day.week_start, []);
    weeks.get(day.week_start).unshift(day);
  }
  $('fillWeek').replaceChildren();
  $('weekDays').replaceChildren();
  for (const [start, days] of weeks) {
    $('fillWeek').add(new Option(`${days[0].week_label}（${start} 至 ${days.at(-1).date}）`, start));
    const group = document.createElement('div');
    group.dataset.week = start;
    for (const day of days.filter(day => day.is_workday)) {
      group.append(createWeekDay(day, null));
    }
    const weekend = document.createElement('div');
    weekend.className = 'form-row inline';
    for (const day of days.filter(day => !day.is_workday)) {
      addWeekendButton(group, weekend, day);
    }
    if (weekend.children.length) group.append(weekend);
    const markDirty = () => { group.dataset.dirty = '1'; };
    group.addEventListener('input', markDirty);
    group.addEventListener('change', markDirty);
    $('weekDays').append(group);
  }
  showSelectedWeek();
}

// 选周时从服务端回填该周已有记录（带 recordId）；重建该周 DOM，丢弃未保存改动
async function loadWeekIntoForm(week) {
  const group = [...$('weekDays').children].find(g => g.dataset.week === week);
  if (!group) return;
  const days = bootstrap.allowed_dates.filter(d => d.week_start === week)
    .sort((a, b) => (a.date < b.date ? -1 : 1));
  if (!days.length) return;
  group.dataset.dirty = '';
  let rows;
  try {
    rows = await api(`/api/records?date_from=${days[0].date}&date_to=${days.at(-1).date}`);
  } catch (e) {
    msg($('weekMsg'), e.message, false);
    return;
  }
  if (group.dataset.dirty === '1') return; // 拉取期间用户已开始编辑，不覆盖
  const byDate = {};
  rows.forEach(r => (byDate[r.work_date] = byDate[r.work_date] || []).push(r));

  group.replaceChildren();
  const weekend = document.createElement('div');
  weekend.className = 'form-row inline';
  for (const day of days) {
    const records = byDate[day.date] || [];
    if (!day.is_workday && !records.length) {
      addWeekendButton(group, weekend, day);
      continue;
    }
    // 非工作日（周末/放假）若已有记录也自动展开该天
    group.append(createWeekDay(day, records));
  }
  if (weekend.children.length) group.append(weekend);
  group.dataset.loaded = '1';
  group.dataset.dirty = '';
  group.dataset.recordIds = JSON.stringify(rows.map(r => r.id));
}

function addWeekRow(day, record) {
  const row = document.createElement('div');
  row.className = 'week-row';
  row.innerHTML = `<select class="week-project" aria-label="工作项目">${nodeOptions('请选择项目')}</select>
    <textarea rows="2" placeholder="工作描述" aria-label="工作描述"></textarea>
    <input type="number" min="0" max="24" step="any" placeholder="工时" aria-label="工时（小时）">
    <button type="button" class="mini">移除</button>`;
  if (record) {
    // 已有记录回填：带 recordId，提交时按差异同步；节点已删则补临时选项展示原路径
    row.dataset.recordId = record.id;
    const select = row.querySelector('select');
    select.dataset.extraLabel = record.project_path;
    if (![...select.options].some(o => o.value === String(record.node_id))) {
      select.insertAdjacentHTML('beforeend',
        `<option value="${record.node_id}">${esc(record.project_path)}</option>`);
    }
    select.value = String(record.node_id);
    row.querySelector('textarea').value = record.description;
    row.querySelector('input').value = record.hours;
  }
  row.querySelector('button').onclick = () => {
    const rows = row.parentElement;
    row.remove();
    if (!rows.children.length) addWeekRow(day);
  };
  day.querySelector('.week-rows').append(row);
}

function refreshProjectSelects() {
  const options = nodeOptions('请选择项目');
  document.querySelectorAll('.week-project').forEach(select => {
    const project = select.value;
    select.innerHTML = options;
    if (project && ![...select.options].some(o => o.value === project) && select.dataset.extraLabel) {
      select.insertAdjacentHTML('beforeend',
        `<option value="${project}">${esc(select.dataset.extraLabel)}</option>`);
    }
    select.value = [...select.options].some(o => o.value === project) ? project : '';
  });
}

function showSelectedWeek() {
  for (const group of $('weekDays').children) {
    group.hidden = group.dataset.week !== $('fillWeek').value;
    group.querySelectorAll('.week-day').forEach(day => { day.disabled = group.hidden; });
  }
  $('weekMsg').textContent = '';
  const group = currentWeekGroup();
  if (group && group.dataset.loaded !== '1' && !group.dataset.dirty) {
    loadWeekIntoForm(group.dataset.week);
  }
}

$('fillWeek').onchange = showSelectedWeek;

// ---------- 粘贴填充：把总结出的工作描述 JSON 填入当前周的对应日期 ----------
function ensureWeekDaySection(group, meta) {
  let section = group.querySelector(`.week-day[data-date="${meta.date}"]`);
  if (section) return section;
  section = createWeekDay(meta, null);
  const weekend = [...group.children].find(child => child.classList.contains('form-row'));
  if (weekend) [...weekend.children].find(btn => btn.textContent.includes(meta.date))?.remove();
  group.insertBefore(section, weekend || null);
  return section;
}

function dayBlankRow(section) {
  return [...section.querySelectorAll('.week-row')].find(row =>
    !row.dataset.recordId && !row.querySelector('select').value &&
    !row.querySelector('textarea').value.trim() && row.querySelector('input').value === '');
}

// 当天是否已有「已填」的行：服务端回填的记录、或选过项目/填过描述/工时的行
function dayHasFilledRows(section) {
  return [...section.querySelectorAll('.week-row')].some(row =>
    row.dataset.recordId || row.querySelector('select').value ||
    row.querySelector('textarea').value.trim() || row.querySelector('input').value !== '');
}

function applyPasteFill(text) {
  let data;
  try { data = JSON.parse(text); } catch { return { error: 'JSON 解析失败，请检查粘贴内容是否完整' }; }
  const items = Array.isArray(data) ? data : (data && Array.isArray(data.records) ? data.records : null);
  if (!items) return { error: '格式不正确：需要 {"records":[{"date":"YYYY-MM-DD","description":"..."}]}' };
  const week = $('fillWeek').value;
  const group = currentWeekGroup();
  const metaByDate = Object.fromEntries(bootstrap.allowed_dates.map(d => [d.date, d]));
  let filled = 0, dup = 0, bad = 0, otherWeek = 0, outOfRange = 0, noProject = 0;
  for (const item of items) {
    const date = String((item && item.date) || '').trim();
    // description 里的「；」分点转成换行 → 系统按多行描述渲染成 i./ii. 编号
    const description = String((item && item.description) || '').trim()
      .split('；').map(s => s.trim()).filter(Boolean).join('\n');
    const project = String((item && item.project) || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !description) { bad++; continue; }
    const meta = metaByDate[date];
    if (!meta) { outOfRange++; continue; }
    if (meta.week_start !== week) { otherWeek++; continue; }
    const section = ensureWeekDaySection(group, meta);
    if ([...section.querySelectorAll('.week-row textarea')].some(t => t.value.trim() === description)) { dup++; continue; }
    // 当天已有已填的行 → 新起一行追加在最后，不动已有行；当天全空才复用唯一的空白行
    let row = dayHasFilledRows(section) ? null : dayBlankRow(section);
    if (!row) {
      addWeekRow(section);
      row = section.querySelector('.week-rows').lastElementChild;
    }
    row.querySelector('textarea').value = description;
    if (project) {
      // project 写叶子路径（如 牧野/WCS/WCS后端）；找不到时也允许按节点名匹配
      const node = bootstrap.nodes.find(n => n.path === project) ||
                   bootstrap.nodes.find(n => n.name === project);
      if (node) row.querySelector('select').value = String(node.id);
      else noProject++;
    }
    filled++;
  }
  if (filled) group.dataset.dirty = '1';
  const parts = [`已填入 ${filled} 条`];
  if (dup) parts.push(`跳过重复 ${dup} 条`);
  if (noProject) parts.push(`${noProject} 条项目名未匹配（下拉留空，请手选）`);
  if (otherWeek) parts.push(`${otherWeek} 条属于其他周（请先切换「填报周」再粘贴）`);
  if (outOfRange) parts.push(`${outOfRange} 条日期不在可填报范围（仅上周和本周）`);
  if (bad) parts.push(`${bad} 条格式不对已忽略`);
  return { message: parts.join('，') };
}

$('pasteFillBtn').onclick = () => {
  $('pasteFillText').value = '';
  $('pasteFillMsg').textContent = '';
  $('pasteFillDialog').showModal();
};
$('pasteFillCancel').onclick = () => $('pasteFillDialog').close();
$('pasteFillApply').onclick = () => {
  const result = applyPasteFill($('pasteFillText').value);
  if (result.error) { msg($('pasteFillMsg'), result.error, false); return; }
  $('pasteFillDialog').close();
  msg($('weekMsg'), `${result.message}；请检查项目并填写工时后提交`, true);
};

$('weekForm').onsubmit = async event => {
  event.preventDefault();
  const employeeId = me.id;
  const week = $('fillWeek').value;
  const group = currentWeekGroup();
  const days = group.querySelectorAll('.week-day');
  const records = [];
  for (const day of days) {
    for (const row of day.querySelectorAll('.week-row')) {
      const node = row.querySelector('select');
      const desc = row.querySelector('textarea');
      const hours = row.querySelector('input');
      if (!node.value && !desc.value.trim() && hours.value === '') continue;
      const missing = [node, desc, hours].find(input => !input.value.trim());
      if (missing) {
        msg($('weekMsg'), `${day.dataset.date} 请填写项目、描述和工时`, false);
        missing.focus();
        return;
      }
      const item = {
        date: day.dataset.date, node_id: Number(node.value),
        description: desc.value, hours: Number(hours.value),
      };
      if (row.dataset.recordId) item.id = Number(row.dataset.recordId);
      records.push(item);
    }
  }
  // 被移除的已有记录：回填时的记录 id 减去仍保留在表单里的
  let loadedIds = [];
  try { loadedIds = JSON.parse(group.dataset.recordIds || '[]'); } catch {}
  const keptIds = new Set(records.filter(r => r.id != null).map(r => r.id));
  const deleteIds = loadedIds.filter(id => !keptIds.has(id));
  if (!records.length && !deleteIds.length) {
    msg($('weekMsg'), '请至少填写一条工作记录', false);
    return;
  }

  const saveWeek = overtimeOk => api('/api/records/week', {
    method: 'POST',
    body: { employee_id: employeeId, week_start: week, records,
            delete_ids: deleteIds, overtime_ok: overtimeOk },
  });
  const controls = ['weekFields', 'submitWeek', 'logoutBtn'].map($);
  controls.forEach(el => { el.disabled = true; });
  try {
    let result = await saveWeek(false);
    if (result.need_confirm) {
      const confirmed = await new Promise(resolve =>
        askConfirm(result.message, () => resolve(true), () => resolve(false)));
      if (!confirmed) return;
      result = await saveWeek(true);
    }
    await loadWeekIntoForm(week);
    msg($('weekMsg'), result.message, true);
  } catch (e) {
    msg($('weekMsg'), e.message, false);
  } finally {
    controls.forEach(el => { el.disabled = false; });
  }
};

function switchSubTab(name) {
  document.querySelectorAll('#adminSubTabs button').forEach(x => x.classList.remove('active'));
  const btn = document.querySelector(`#adminSubTabs button[data-subtab="${name}"]`);
  if (btn) btn.classList.add('active');
  document.querySelectorAll('.subtab').forEach(s => s.style.display = 'none');
  $('subtab-' + name).style.display = 'block';
  if (name === 'users') loadUsers();
}
document.querySelectorAll('#adminSubTabs button').forEach(b => {
  b.onclick = () => switchSubTab(b.dataset.subtab);
});

// 与导出器工时异表同口径：当日总工时与 8h 的差额，正好 8h 不显示
function hoursDeltaTag(total) {
  const v = Math.round((Number(total) - 8) * 100) / 100;
  if (Math.abs(v) < 1e-9) return '';
  return `【工时${v > 0 ? '+' : '-'}${Math.abs(v)}h】`;
}

async function loadRecords() {
  const days = bootstrap.allowed_dates || [];
  const from = days.at(-1)?.date || '';
  const to = days[0]?.date || '';
  const employee = me;
  let rows;
  try {
    rows = await api(
      `/api/records?employee_id=${employee.id}&date_from=${from}&date_to=${to}`);
  } catch (e) {
    if (me === employee) msg($('formMsg'), e.message, false);
    return;
  }
  if (me !== employee) return;
  currentRows = rows;

  const byDate = {};
  rows.forEach(r => (byDate[r.work_date] = byDate[r.work_date] || []).push(r));
  const tbody = $('recordTable').querySelector('tbody');
  tbody.innerHTML = Object.keys(byDate).sort().reverse().map(d => {
    const label = dateInfo(d);
    const dayHours = byDate[d].reduce((s, r) => s + r.hours, 0);
    const delta = hoursDeltaTag(dayHours);
    const head = `<tr class="date-group"><td colspan="4">${label ? label.label : d}
      · 当日累计 ${dayHours}h${delta ? `<span class="delta-tag">${delta}</span>` : ''}</td></tr>`;
    const body = byDate[d].map(r => `
      <tr>
        <td>${esc(r.project_path)}</td>
        <td>${esc(formatDesc(r.description)).replace(/\n/g, '<br>')}</td>
        <td>${r.hours}h</td>
        <td><button class="mini" onclick="delRecord(${r.id})">删除</button></td>
      </tr>`).join('');
    return head + body;
  }).join('') || '<tr><td colspan="4" class="empty">暂无记录</td></tr>';

  const allTotal = rows.reduce((s, r) => s + r.hours, 0);
  $('recordsTotal').textContent = `列表合计：${allTotal}h`;
}

window.delRecord = id => {
  askConfirm('确定删除这条记录？', async () => {
    try {
      await api('/api/records/delete', {
        method: 'POST', body: { id, employee_id: me.id },
      });
      loadRecords();
    } catch (e) {
      msg($('formMsg'), e.message, false);
    }
  });
};

async function loadMissing() {
  const rep = await api(`/api/missing?week_start=${$('missingWeek').value}&viewer_id=${me.id}`);
  $('missingList').innerHTML = rep.items
    .filter(i => i.missing_count > 0)
    .map(i => `<div class="missing-item">
      <input type="checkbox" class="missChk" value="${i.employee_id}" checked>
      ${i.emp_no}. ${i.name}：<span class="dates">缺 ${i.missing_dates.join('、')}</span>
    </div>`).join('') || '<div>范围内本周无缺失</div>';
}

$('refreshMissing').onclick = loadMissing;

$('sendReminders').onclick = async () => {
  const ids = [...document.querySelectorAll('.missChk:checked')].map(x => Number(x.value));
  if (!ids.length) return alert('请先勾选要提醒的员工');
  try {
    const r = await api('/api/reminders', {
      method: 'POST',
      body: { viewer_id: me.id, week_start: $('missingWeek').value, employee_ids: ids },
    });
    alert(`已分发 ${r.sent} 条提醒（离职/休假用户已自动跳过；企微推送接入后此步会调用应用消息接口）`);
  } catch (e) { alert(e.message); }
};

async function loadSummary() {
  const branch = $('branchSelect').value;
  const week = $('summaryWeek').value;
  const owner = $('summaryOwner').value;
  const mode = $('anomalyMode').value;
  const qs = `branch_id=${branch}&week_start=${week}&project_owner=${owner}&anomaly_mode=${mode}`;
  const [jr, tr] = await Promise.all([
    request(`/api/summary?${qs}`),
    request(`/api/summary?${qs}&format=text`),
  ]);
  if (!jr.ok) {
    summaryModel = null;
    $('summaryPeople').innerHTML = '';
    $('summaryDetail').innerHTML = '<div class="hint">生成失败</div>';
    $('summaryAnomalies').innerHTML = '';
    $('summaryText').textContent = '生成失败';
    return;
  }
  const summary = await jr.json();
  summaryModel = buildSummaryModel(summary);
  // 默认只勾选第一个员工；切换分支也不全选，需要更多员工手动勾选
  summarySelected = new Set(summaryModel.people.slice(0, 1).map(p => p.employee_id));
  renderSummary();
  $('summaryText').textContent = tr.ok ? await tr.text() : '生成失败';
}

// 周报汇总结构化视图（左右双栏）：左列员工可多选，右侧显示所选员工的全周明细
let summaryModel = null;
let summarySelected = new Set();

function buildSummaryModel(summary) {
  const people = new Map();
  const days = (summary.days || []).map(d => d.date);
  for (const day of summary.days || []) {
    for (const emp of day.employees) {
      const groups = (emp.groups || []).map(g => ({
        path: g.path,
        records: (g.records || []).filter(r => descLines(r.description).length),
      })).filter(g => g.records.length);
      if (!groups.length) continue;
      let row = people.get(emp.employee_id);
      if (!row) {
        row = { employee_id: emp.employee_id, emp_no: emp.emp_no, name: emp.name,
                byDay: {}, total: 0, anomalies: [] };
        people.set(emp.employee_id, row);
      }
      const hours = Math.round(groups.reduce((s, g) =>
        s + g.records.reduce((a, r) => a + Number(r.hours || 0), 0), 0) * 100) / 100;
      row.byDay[day.date] = { hours, delta: emp.delta ?? null, groups };
      row.total = Math.round((row.total + hours) * 100) / 100;
    }
  }
  for (const g of summary.anomalies || []) {
    for (const item of g.items) {
      let row = people.get(item.employee_id);
      if (!row) {
        row = { employee_id: item.employee_id, emp_no: item.emp_no, name: item.name,
                byDay: {}, total: 0, anomalies: [] };
        people.set(item.employee_id, row);
      }
      row.anomalies.push({ date: g.date });
    }
  }
  const list = [...people.values()].sort((a, b) => a.emp_no - b.emp_no);
  return { days, people: list, anomalies: summary.anomalies || [],
           anomaly_mode: summary.anomaly_mode || 'delta' };
}

function renderSummary() {
  if (!summaryModel) return;
  renderSummaryPeople();
  renderSummaryDetail();
  renderSummaryAnomalies();
}

function renderSummaryPeople() {
  const el = $('summaryPeople');
  if (!summaryModel.people.length) { el.innerHTML = '<div class="hint">该周没有工时记录</div>'; return; }
  const allOn = summarySelected.size === summaryModel.people.length;
  el.innerHTML = `<div class="summary-people-bar">
      <span>已选 ${summarySelected.size}/${summaryModel.people.length}</span>
      <button type="button" class="mini" id="summaryToggleAll">${allOn ? '清空' : '全选'}</button>
    </div>` + summaryModel.people.map(p => {
    const abn = p.anomalies.length
      ? `<span class="summary-delta down">异表 ${p.anomalies.length}</span>` : '';
    const on = summarySelected.has(p.employee_id);
    return `<label class="summary-person${on ? ' active' : ''}">
      <input type="checkbox" data-eid="${p.employee_id}"${on ? ' checked' : ''}>
      <span class="sp-name">${esc(p.emp_no)}. ${esc(p.name)}</span>
      <span class="sp-hours">${p.total}h</span>${abn}
    </label>`;
  }).join('');
  el.querySelector('#summaryToggleAll').onclick = () => {
    summarySelected = allOn
      ? new Set()
      : new Set(summaryModel.people.map(p => p.employee_id));
    renderSummary();
  };
  el.querySelectorAll('.summary-person input').forEach(cb => {
    cb.onchange = () => {
      const id = Number(cb.dataset.eid);
      if (cb.checked) summarySelected.add(id); else summarySelected.delete(id);
      renderSummary();
    };
  });
}

function renderSummaryDetail() {
  const el = $('summaryDetail');
  if (!summaryModel.people.length) { el.innerHTML = '<div class="hint">该周没有工时记录</div>'; return; }
  const people = summaryModel.people.filter(p => summarySelected.has(p.employee_id));
  if (!people.length) { el.innerHTML = '<div class="hint">请勾选左侧要查看的员工</div>'; return; }
  el.innerHTML = people.map(p => {
    const blocks = [];
    for (const date of summaryModel.days) {
      const dayData = p.byDay[date];
      const anoms = p.anomalies.filter(a => a.date === date);
      const groups = dayData ? dayData.groups : [];
      if (!groups.length && !anoms.length) continue;
      const chip = dayData ? summaryDayChip(dayData) : '';
      const rows = groups.map(g => g.records.map(r => `<div class="work-row">
          <span class="w-path">${esc(g.path)}</span>
          <span class="w-desc">${esc(formatDesc(r.description)).replace(/\n/g, '<br>')}</span>
          <span class="w-hours">${r.hours}h</span>
        </div>`).join('')).join('');
      const anomRows = anoms.map(() =>
        `<div class="summary-anom-row"><span>未参与项目工作人员</span></div>`).join('');
      const legend = summaryDayLabel(date) + (groups.length ? ` · 当日 ${dayData.hours}h` : '') +
        (chip ? ' ' + chip : '');
      blocks.push(`<fieldset class="week-day work-day summary-day">
        <legend>${legend}</legend>${rows}${anomRows}
      </fieldset>`);
    }
    return `<section class="summary-person-block">
      <div class="summary-detail-head">
        <span class="summary-who">${esc(p.emp_no)}. ${esc(p.name)}</span>
        <span class="summary-hours">本周合计 ${p.total}h</span>
      </div>
      ${blocks.length ? blocks.join('') : '<div class="hint">本周没有记录</div>'}
    </section>`;
  }).join('');
}

// 未参与项目工作人员列表：每天一行，按序号排序、逗号分隔，只列姓名（参与情况看上方正文）
function renderSummaryAnomalies() {
  const el = $('summaryAnomalies');
  if (!summaryModel.anomalies.length) { el.innerHTML = ''; return; }
  const inner = summaryModel.anomalies.map(g => {
    const items = [...g.items].sort((a, b) => a.emp_no - b.emp_no);
    const names = items.map(i => `${esc(i.emp_no)}. ${esc(i.name)}`).join('，');
    return `<div class="summary-anom-date">${summaryDayLabel(g.date)}</div>
      <div class="summary-anom-row"><span>${names}</span></div>`;
  }).join('');
  el.innerHTML = `<fieldset class="week-day work-day summary-day summary-anomaly">
    <legend>未参与项目工作人员列表</legend>${inner}
  </fieldset>`;
}

function summaryDeltaChip(delta) {
  if (delta === null || delta === undefined) return '';
  const v = Math.round(Number(delta) * 100) / 100;
  if (Math.abs(v) < 1e-9) return '';
  return `<span class="summary-delta ${v > 0 ? 'up' : 'down'}">${v > 0 ? '+' : '-'}${Math.abs(v)}h</span>`;
}

// 姓名旁差额：差值模式显示 ±xh；实际工时模式显示当日范围内实际工时（如 4h），显示规则不变（正好 8h / 未选范围不标）
function summaryDayChip(dayData) {
  if (!dayData) return '';
  if (summaryModel?.anomaly_mode === 'abs') {
    const delta = dayData.delta;
    if (delta === null || delta === undefined) return '';
    if (Math.abs(Math.round(Number(delta) * 100) / 100) < 1e-9) return '';
    const v = Math.round(Number(dayData.hours || 0) * 100) / 100;
    return `<span class="summary-delta plain">${v}h</span>`;
  }
  return summaryDeltaChip(dayData.delta);
}

function summaryDayLabel(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return `周${WEEKDAY_CN[new Date(y, m - 1, d).getDay()]} ${dateStr.slice(5)}`;
}

// 周报汇总展示切换：默认文本格式，打开切换键显示结构化视图
function setSummaryView(structured) {
  $('summaryCards').hidden = !structured;
  $('summaryText').hidden = structured;
}
$('summaryStructured').onchange = () => setSummaryView($('summaryStructured').checked);
setSummaryView(false);

$('refreshSummary').onclick = loadSummary;

$('copySummary').onclick = async () => {
  await navigator.clipboard.writeText($('summaryText').textContent);
  alert('已复制');
};

// 季度汇总：整季度按项目分组（不按日期），用本视图自己的项目分支下拉
async function loadQuarterSummary() {
  const branch = $('quarterBranchSelect').value;
  const quarter = $('quarterSelect').value;
  const owner = $('quarterOwner').value;
  const r = await request(`/api/summary/quarter?branch_id=${branch}&quarter=${quarter}` +
    `&project_owner=${owner}&format=text`);
  $('quarterText').textContent = r.ok ? await r.text() : '生成失败';
}
$('generateQuarterBtn').onclick = loadQuarterSummary;
$('copyQuarterBtn').onclick = async () => {
  await navigator.clipboard.writeText($('quarterText').textContent);
  alert('已复制');
};

// 周报汇总子视图切换：按周汇总 / 季度汇总 二选一显示
let summarySubTab = 'week';
function switchSummarySubTab(name) {
  summarySubTab = name;
  document.querySelectorAll('#summarySubTabs button').forEach(x =>
    x.classList.toggle('active', x.dataset.subtab === name));
  $('subtab-summary-week').style.display = name === 'week' ? '' : 'none';
  $('subtab-summary-quarter').style.display = name === 'quarter' ? '' : 'none';
  if (name === 'week') loadSummary(); else loadQuarterSummary();
}
document.querySelectorAll('#summarySubTabs button').forEach(b => {
  b.onclick = () => switchSummarySubTab(b.dataset.subtab);
});

// 用户管理：查看某员工详细工作（按日期和项目，仅经理/管理员）
let userWorkEmployee = null;

const WEEKDAY_CN = ['日', '一', '二', '三', '四', '五', '六'];

function userWorkDayLabel(dateStr) {
  const info = dateInfo(dateStr);
  if (info) return info.label;
  const [y, m, d] = dateStr.split('-').map(Number);
  return `周${WEEKDAY_CN[new Date(y, m - 1, d).getDay()]} ${dateStr}`;
}

// 非工作日（周末或日历放假）工时不算缺口：全部算加班 +xh（同周报汇总）
function userWorkDelta(dateStr, dayHours) {
  if (!isWorkdayDate(dateStr)) {
    return { text: dayHours > 0 ? `【工时+${dayHours}h】` : '', weekend: true };
  }
  return { text: hoursDeltaTag(dayHours), weekend: false };
}

function renderUserWorkDays(records) {
  if (!records.length) return '<div class="hint">该范围内没有工时记录</div>';
  const byDate = {};
  records.forEach(r => (byDate[r.work_date] = byDate[r.work_date] || []).push(r));
  return Object.keys(byDate).sort().reverse().map(date => {
    const rows = byDate[date];
    const dayHours = rows.reduce((s, r) => s + r.hours, 0);
    const delta = userWorkDelta(date, dayHours);
    const tag = delta.text
      ? `<span class="delta-tag"${delta.weekend ? ' style="color:#0f6e56"' : ''}>${delta.text}</span>`
      : '';
    const body = rows.map(r => `<div class="work-row">
        <span class="w-path">${esc(r.project_path)}</span>
        <span class="w-desc">${esc(formatDesc(r.description)).replace(/\n/g, '<br>')}</span>
        <span class="w-hours">${r.hours}h</span>
      </div>`).join('');
    return `<fieldset class="week-day work-day">
      <legend>${esc(userWorkDayLabel(date))} · 当日 ${dayHours}h${tag}</legend>
      ${body}
    </fieldset>`;
  }).join('');
}

async function loadUserWork() {
  if (!userWorkEmployee) return;
  const qs = new URLSearchParams({
    employee_id: userWorkEmployee.id,
    date_from: $('userWorkFrom').value,
    date_to: $('userWorkTo').value,
  });
  try {
    const r = await api('/api/employees/records?' + qs.toString());
    const range = (r.date_from || r.date_to) ? `${r.date_from || '不限'} ~ ${r.date_to || '不限'}` : '不限';
    $('userWorkMeta').textContent =
      `时间范围：${range} ｜ 记录 ${r.records.length} 条 ｜ 累计 ${r.total_hours}h`;
    $('userWorkList').innerHTML = renderUserWorkDays(r.records);
  } catch (e) {
    $('userWorkMeta').textContent = '加载失败：' + e.message;
    $('userWorkList').innerHTML = '';
  }
}

$('queryUserWork').onclick = loadUserWork;
$('closeUserWorkBtn').onclick = () => $('userWorkDialog').close();

async function loadUsers() {
  const emps = await api('/api/employees');
  const roleDefs = [
    { key: 'leader', label: 'Leader' },
    { key: 'manager', label: 'Manager' },
    { key: 'admin', label: 'Admin' },
  ];
  const statusDefs = [
    { key: 'active', label: '在职' },
    { key: 'leave', label: '休假' },
    { key: 'resigned', label: '离职' },
  ];
  const isAdmin = myHas('admin');
  $('userList').innerHTML = emps.map(e => {
    const roles = String(e.role || '').split(',').map(s => s.trim());
    const readOnly = !isAdmin && roles.includes('admin');
    const disabled = readOnly ? ' disabled' : '';
    const checks = roleDefs.map(d =>
      `<label class="u-role"><input type="checkbox" class="uRole" data-eid="${e.id}" ` +
      `value="${d.key}" ${roles.includes(d.key) ? 'checked' : ''}${readOnly || (!isAdmin && d.key === 'admin') ? ' disabled' : ''}>${d.label}</label>`).join('');
    const status = e.status || (e.active ? 'active' : 'resigned');
    const statusSel = `<select class="uStatus" data-eid="${e.id}"${disabled}>` +
      statusDefs.map(d =>
        `<option value="${d.key}" ${status === d.key ? 'selected' : ''}>${d.label}</option>`
      ).join('') + `</select>`;
    const leaders = emps.filter(x => x.id !== e.id).map(x =>
      `<option value="${x.id}" ${x.id === e.leader_id ? 'selected' : ''}>${x.emp_no}. ${x.name}${x.status && x.status !== 'active' ? '（' + statusDefs.find(d => d.key === x.status)?.label + '）' : ''}</option>`).join('');
    const noneSel = e.leader_id ? '' : ' selected';
    const inactive = status !== 'active' ? ' is-inactive' : '';
    const empOwner = (e.owner || 'S').toUpperCase();
    const ownerSel = `<select class="uOwner" data-eid="${e.id}"${disabled} title="员工归属（交叉核算用）">` +
      `<option value="R"${empOwner === 'R' ? ' selected' : ''}>黔如</option>` +
      `<option value="S"${empOwner === 'S' ? ' selected' : ''}>隶首</option></select>`;
    return `<div class="user-row${inactive}" data-eid="${e.id}" data-status="${status}" data-subs="${e.subordinate_count || 0}">
      <span class="u-name" title="${e.emp_no}. ${e.name}">${e.emp_no}. ${e.name}${e.subordinate_count ? '（下属 ' + e.subordinate_count + ' 人）' : ''}</span>
      <span class="u-roles">${checks}</span>
      ${statusSel}
      <input type="number" class="uCost" data-eid="${e.id}" min="0" max="1" step="0.05"${disabled}
             value="${Number(e.cost_factor ?? 0.4).toFixed(2)}" title="0~1，缺省：Staff 0.4 / Leader 0.8 / Manager 1">
      ${ownerSel}
      <select class="uLeader" data-eid="${e.id}"${disabled}>
        <option value=""${noneSel}>（无 Leader）</option>${leaders}
      </select>
      <div class="u-actions">
        <button type="button" onclick="saveUser(${e.id})"${disabled}>保存</button>
        ${myCanManageUser() ? `<button type="button" class="u-work" data-employee="${e.id}">查看详细工作</button>` : ''}
        ${isAdmin ? `<button type="button" class="u-password" data-employee="${e.id}">修改密码</button>` : ''}
        ${isAdmin && !roles.includes('admin') ? `<button type="button" class="u-delete" data-employee="${e.id}">删除</button>` : ''}
      </div>
    </div>`;
  }).join('');
  $('userList').querySelectorAll('.u-work').forEach(button => {
    const employee = emps.find(e => e.id === Number(button.dataset.employee));
    button.onclick = () => {
      $('userWorkFrom').value = '';
      $('userWorkTo').value = '';
      $('userWorkTitle').textContent = `${employee.emp_no}. ${employee.name} 的详细工作`;
      $('userWorkMeta').textContent = '';
      $('userWorkList').innerHTML = '';
      userWorkEmployee = employee;
      $('userWorkDialog').showModal();
      loadUserWork();
    };
  });
  $('userList').querySelectorAll('.u-password').forEach(button => {
    const employee = emps.find(e => e.id === Number(button.dataset.employee));
    button.onclick = () => {
      $('userPasswordForm').reset();
      $('userPasswordForm').dataset.employee = employee.id;
      $('userPasswordTitle').textContent = `修改 ${employee.emp_no}. ${employee.name} 的密码`;
      $('userPasswordMsg').textContent = '';
      $('userPasswordStatus').textContent = '';
      $('userPasswordDialog').showModal();
    };
  });
  $('userList').querySelectorAll('.u-delete').forEach(button => {
    const employee = emps.find(e => e.id === Number(button.dataset.employee));
    button.onclick = () => askConfirm(
      `确定删除 ${employee.emp_no}. ${employee.name}？删除后对方无法登录，历史工时会保留。`,
      async () => {
        try {
          await api('/api/employees/delete', { method: 'POST', body: { id: employee.id } });
          bootstrap = await api('/api/bootstrap');
          await loadUsers();
          msg($('userPasswordStatus'), `已删除 ${employee.name}`, true);
        } catch (e) {
          msg($('userPasswordStatus'), e.message, false);
        }
      });
  });
}

$('cancelUserPasswordBtn').onclick = () => $('userPasswordDialog').close();
$('userPasswordDialog').onclose = () => $('userPasswordForm').reset();
$('userPasswordDialog').oncancel = event => {
  if ($('saveUserPasswordBtn').disabled) event.preventDefault();
};

$('userPasswordForm').onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const newPassword = $('userNewPassword').value;
  if (newPassword !== $('userConfirmPassword').value) {
    msg($('userPasswordMsg'), '两次输入的新密码不一致', false);
    $('userConfirmPassword').focus();
    return;
  }
  const controls = [...form.elements];
  controls.forEach(control => { control.disabled = true; });
  try {
    const result = await api('/api/employees/password', { method: 'POST', body: {
      id: Number(form.dataset.employee), new_password: newPassword,
    } });
    if (result.token) setSessionToken(result.token);
    $('userPasswordDialog').close();
    msg($('userPasswordStatus'), '密码已修改', true);
  } catch (e) {
    msg($('userPasswordMsg'), e.message, false);
  } finally {
    controls.forEach(control => { control.disabled = false; });
  }
};

window.saveUser = async id => {
  const row = document.querySelector(`.user-row[data-eid="${id}"]`);
  const roles = [...row.querySelectorAll('.uRole:checked')].map(x => x.value);
  const leaderId = row.querySelector('.uLeader').value;
  const status = row.querySelector('.uStatus').value;
  const costFactor = row.querySelector('.uCost').value;
  const owner = row.querySelector('.uOwner').value;
  const oldStatus = row.dataset.status || 'active';
  const subs = Number(row.dataset.subs || 0);

  const doSave = async () => {
    try {
      const saved = await api('/api/employees/update', {
        method: 'POST',
        body: { role: me.role, id, roles, leader_id: leaderId, status, cost_factor: costFactor, owner },
      });
      bootstrap = await api('/api/bootstrap');
      await loadUsers();
      const cleared = (saved && saved.cleared_subordinates || []).length;
      toast(cleared ? `已保存，已清空 ${cleared} 名下属的 Leader` : '已保存');
    } catch (e) {
      toast(e.message, false);
    }
  };

  // 在职 → 休假/离职：下属汇报关系会被解除，先页面内确认（不依赖原生弹窗）
  if (status !== 'active' && oldStatus === 'active' && subs > 0) {
    const label = status === 'leave' ? '休假' : '离职';
    askConfirm(
      `该员工有 ${subs} 名直接下属。设为${label}后，其下属 Staff 的 Leader 字段将清空，需重新设定他人。确定保存？`,
      doSave);
    return;
  }
  await doSave();
};

$('addNodeBtn').onclick = async () => {
  try {
    const r = await api('/api/nodes', {
      method: 'POST',
      body: {
        role: me.role, action: 'add',
        parent_id: $('parentNode').value ? Number($('parentNode').value) : null,
        name: $('newNodeName').value,
      },
    });
    bootstrap = await api('/api/bootstrap');
    fillNodes();
    msg($('formMsg'), '已新增节点 ' + r.id, true);
  } catch (e) { msg($('formMsg'), e.message, false); }
};

$('renameNodeBtn').onclick = async () => {
  const id = $('nodeTree').querySelector('.selected')?.dataset.id;
  if (!id) return alert('请先点选一个节点');
  try {
    await api('/api/nodes', {
      method: 'POST',
      body: { role: me.role, action: 'rename', id: Number(id), name: $('newNodeName').value },
    });
    bootstrap = await api('/api/bootstrap');
    fillNodes();
  } catch (e) { alert(e.message); }
};

$('deleteNodeBtn').onclick = () => {
  const id = $('nodeTree').querySelector('.selected')?.dataset.id;
  if (!id) return alert('请先点选一个节点');
  askConfirm('确定删除该节点？', async () => {
    try {
      await api('/api/nodes', {
        method: 'POST',
        body: { role: me.role, action: 'delete', id: Number(id) },
      });
      bootstrap = await api('/api/bootstrap');
      fillNodes();
    } catch (e) { msg($('formMsg'), e.message, false); }
  });
};

// ============ 统计报表 ============
let reportData = null;
let reportView = 'list';

function switchReportSubTab(name) {
  document.querySelectorAll('#reportSubTabs button').forEach(x => x.classList.remove('active'));
  const btn = document.querySelector(`#reportSubTabs button[data-subtab="${name}"]`);
  if (btn) btn.classList.add('active');
  document.querySelectorAll('#tab-reports .subtab').forEach(s => s.style.display = 'none');
  $('subtab-report-' + name).style.display = 'block';
  if (name === 'cross' && !crossData) runCrossAccounting();
}
document.querySelectorAll('#reportSubTabs button').forEach(b => {
  b.onclick = () => switchReportSubTab(b.dataset.subtab);
});

async function runReportHours() {
  const branch = $('reportBranch').value;
  const from = $('reportFrom').value;
  const to = $('reportTo').value;
  const qs = new URLSearchParams({
    viewer_id: me.id,
    branch_id: branch,
    date_from: from,
    date_to: to,
    use_cost: $('hoursUseCost').checked ? '1' : '0',
  });
  try {
    reportData = await api('/api/reports/project-hours?' + qs.toString());
    const range = (from || to) ? `${from || '不限'} ~ ${to || '不限'}` : '不限';
    const mode = reportData.use_cost ? '折算工时' : '原始工时';
    $('reportHoursMeta').textContent =
      `分支：${reportData.branch_name} ｜ 时间范围：${range} ｜ 口径：${mode} ｜ 累计：${reportData.total_hours}h ｜ 节点 ${reportData.items.length} 个`;
    renderReportHours();
  } catch (e) {
    $('reportHoursMeta').textContent = '生成失败：' + e.message;
    $('reportHoursList').innerHTML = '';
  }
}

function renderReportHours() {
  if (!reportData) return;
  const max = Math.max(1, ...reportData.items.map(x => x.total_hours));
  if (reportView === 'list') {
    $('reportHoursList').innerHTML = '<div class="hours-tree">' + reportData.tree.map(n =>
      renderHoursNode(n, max)).join('') + '</div>';
  } else {
    const ranked = [...reportData.items].filter(x => x.total_hours > 0)
      .sort((a, b) => b.total_hours - a.total_hours);
    $('reportHoursList').innerHTML = ranked.length
      ? '<div class="hours-chart">' + ranked.map(x => `
        <div class="hc-row">
          <span class="hc-label" title="${esc(x.path)}">${esc(x.path)}</span>
          <div class="hc-bar" style="width:${Math.max(2, x.total_hours / max * 100)}%"></div>
          <span class="hc-val">${x.total_hours}h</span>
        </div>`).join('') + '</div>'
      : '<div class="hint">该范围内没有工时数据</div>';
  }
}

function renderHoursNode(n, max) {
  const indent = '　'.repeat(n.depth);
  const label = n.depth === 0 ? `${indent}${n.name}` : `${indent}└ ${n.name}`;
  const barW = Math.max(0, n.total_hours / max * 100);
  const kids = (n.children || []).map(c => renderHoursNode(c, max)).join('');
  return `<div class="hours-node${n.depth === 0 ? ' root-level' : ''}">
    <span class="h-path">${esc(label)}</span>
    <span class="h-direct">直接 ${n.direct_hours}h</span>
    <span class="h-total">累计 ${n.total_hours}h</span>
    <div class="h-bar-wrap"><div class="h-bar" style="width:${barW}%"></div></div>
  </div>${kids}`;
}

$('viewList').onclick = () => setReportView('list');
$('viewChart').onclick = () => setReportView('chart');
function setReportView(v) {
  reportView = v;
  $('viewList').classList.toggle('active', v === 'list');
  $('viewChart').classList.toggle('active', v === 'chart');
  renderReportHours();
}
$('runReportHours').onclick = runReportHours;

// ---- 周期曲线（纯 SVG 折线图，零第三方依赖）----
async function runTrend() {
  const qs = new URLSearchParams({
    viewer_id: me.id,
    node_id: $('trendNode').value,
    period: $('trendPeriod').value,
    date_from: $('trendFrom').value,
    date_to: $('trendTo').value,
    include_desc: $('trendIncludeDesc').checked ? '1' : '0',
    use_cost: $('trendUseCost').checked ? '1' : '0',
  });
  try {
    const r = await api('/api/reports/period-series?' + qs.toString());
    const periodLabel = { day: '天', week: '周', month: '月', year: '年' }[r.period];
    const range = (r.date_from || r.date_to) ? `${r.date_from || '不限'} ~ ${r.date_to || '不限'}` : '不限';
    const mode = r.use_cost ? '折算工时' : '原始工时';
    $('trendMeta').textContent =
      `项目：${r.node_name}${r.include_desc ? '（含子项目）' : ''} ｜ 周期：${periodLabel} ｜ 范围：${range} ｜ 口径：${mode} ｜ 合计：${r.total_hours}h`;
    $('trendChart').innerHTML = renderLineChart(r.series, r.period);
  } catch (e) {
    $('trendMeta').textContent = '生成失败：' + e.message;
    $('trendChart').innerHTML = '';
  }
}

function periodLabel(key, period) {
  if (period === 'month') return key.slice(0, 7);
  if (period === 'year') return key.slice(0, 4);
  if (period === 'week') return key.slice(5); // 周一 MM-DD
  return key.slice(5); // 日 MM-DD
}

function renderLineChart(series, period) {
  if (!series || !series.length) return '<div class="hint">该范围内没有工时数据</div>';
  const W = 920, H = 360, L = 64, R = 24, T = 24, B = 64;
  const plotW = W - L - R, plotH = H - T - B;
  const vals = series.map(x => x.hours);
  const vmax = Math.max(8, Math.ceil(Math.max(...vals) / 4) * 4);
  const n = series.length;
  const xAt = i => n === 1 ? L + plotW / 2 : L + i * plotW / (n - 1);
  const yAt = v => T + plotH - (v / vmax) * plotH;

  // 网格与 Y 轴刻度
  let svg = `<svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg">`;
  const steps = 4;
  for (let s = 0; s <= steps; s++) {
    const v = vmax * s / steps;
    const y = yAt(v);
    svg += `<line x1="${L}" y1="${y}" x2="${W - R}" y2="${y}" stroke="#eef1f4" stroke-width="1"/>`;
    svg += `<text x="${L - 8}" y="${y + 4}" text-anchor="end" font-size="11" fill="#888">${v}h</text>`;
  }
  // X 轴标签（点多时抽稀）
  const maxLabels = 12;
  const stride = Math.max(1, Math.ceil(n / maxLabels));
  series.forEach((x, i) => {
    if (i % stride === 0 || i === n - 1) {
      svg += `<text x="${xAt(i)}" y="${H - B + 20}" text-anchor="middle" font-size="11" fill="#666">${esc(periodLabel(x.key, period))}</text>`;
    }
  });
  // 折线 + 面积
  const pts = series.map((x, i) => `${xAt(i)},${yAt(x.hours)}`).join(' ');
  if (n > 1) {
    svg += `<polygon points="${L},${T + plotH} ${pts} ${xAt(n - 1)},${T + plotH}" fill="#185fa5" opacity="0.08"/>`;
  }
  svg += `<polyline points="${pts}" fill="none" stroke="#185fa5" stroke-width="2.5" stroke-linejoin="round"/>`;
  // 数据点（悬浮显示数值）
  series.forEach((x, i) => {
    const cx = xAt(i), cy = yAt(x.hours);
    svg += `<circle cx="${cx}" cy="${cy}" r="4" fill="#fff" stroke="#185fa5" stroke-width="2"><title>${esc(x.key)}：${x.hours}h</title></circle>`;
    if (n <= 20 || i % stride === 0) {
      svg += `<text x="${cx}" y="${cy - 10}" text-anchor="middle" font-size="10" fill="#0f6e56">${x.hours}</text>`;
    }
  });
  // 坐标轴
  svg += `<line x1="${L}" y1="${T}" x2="${L}" y2="${T + plotH}" stroke="#ccd3da"/>`;
  svg += `<line x1="${L}" y1="${T + plotH}" x2="${W - R}" y2="${T + plotH}" stroke="#ccd3da"/>`;
  svg += '</svg>';
  return svg;
}

$('runTrend').onclick = runTrend;

// ---- 交叉核算表（黔如 Q / 隶首 L 互相应付） ----
let crossData = null;

function fmtMoney(v) {
  return '¥' + Number(v || 0).toLocaleString('zh-CN',
    { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function fmtCostHours(v) {
  return Number(v || 0).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + 'h';
}
// YYYY-MM-DD 的前一天（纯日期运算，本地时区）
function dayBefore(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = new Date(y, m - 1, d - 1);
  const p = n => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`;
}

const ZERO_CELL = { hours: 0, cost_hours: 0, amount: 0 };

function crossCellHtml(c) {
  const cell = c || ZERO_CELL;
  return `<span class="cc-hours">${fmtCostHours(cell.cost_hours)}</span>` +
    `<span class="cc-money">${fmtMoney(cell.amount)}</span>`;
}

function crossTableHtml(title, table, cat) {
  const rows = [['Q', '黔如项目'], ['L', '隶首项目']];
  return `<div class="cross-block">
    <h3>${title}</h3>
    <table class="cross-table">
      <thead><tr><th>项目归属</th><th>黔如员工</th><th>隶首员工</th><th>合计</th></tr></thead>
      <tbody>${rows.map(([key, label]) => {
        const r = table[key] || {};
        const td = (eo, extra) =>
          `<td class="cc-cell${extra || ''}" data-cat="${cat}" data-po="${key}" data-eo="${eo}" ` +
          `title="点击查看明细来源">${crossCellHtml(r[eo])}</td>`;
        return `<tr>
          <td class="cc-row-head">${label}</td>
          ${td('R')}
          ${td('S')}
          ${td('total', ' cc-total')}
        </tr>`;
      }).join('')}</tbody>
    </table>
  </div>`;
}

function renderCrossAccounting() {
  const d = crossData;
  if (!d) return;
  $('crossMeta').textContent =
    `周期：${d.date_from} ~ ${d.date_to} ｜ 系数1结算价：${d.monthly_hours}h/月（22天×8h）＝` +
    `${Number(d.monthly_salary).toLocaleString()}元 → ${fmtMoney(d.hour_price)}/折算工时 ｜ ` +
    `口径：折算工费（工时×费率） ｜ 非工项目、Admin 不计入`;
  const pay = p => `${fmtCostHours(p.cost_hours)}（${fmtMoney(p.amount)}）`;
  const prevEnd = dayBefore(d.date_from);
  const prevLabel = prevEnd < d.base_date ? '' : `${d.base_date} ~ ${prevEnd}`;
  $('crossReport').innerHTML =
    crossTableHtml('一、牧野项目工费', d.muye, 'muye') +
    crossTableHtml('二、其他项目工时统计（非牧野项目）', d.other, 'other') +
    crossTableHtml('三、全部项目工费（牧野 + 其他）', d.all, 'all') +
    `<div class="cross-block cross-pay">
      <h3>四、隶首应付黔如</h3>
      <div class="cross-pay-row cross-pay-click" title="点击查看计入/扣减明细">
        <span>本期应付 ＝ 黔如员工在隶首项目的工费 − 隶首员工在黔如项目的工费</span><b>${pay(d.payable)}</b></div>
      <div class="cross-pay-row"><span>期初累积应付${prevLabel ? `（${prevLabel}）` : ''}</span><b>${pay(d.prev_cumulative)}</b></div>
      <div class="cross-pay-row cross-pay-total"><span>期末累积应付 ＝ 期初累积 + 本期应付</span><b>${pay(d.cumulative)}</b></div>
    </div>`;
}

// ---- 交叉核算明细弹窗：每笔工费的来源（员工 × 项目 × 工时 × 费率 × 单价） ----
const CROSS_CAT_LABEL = { muye: '牧野项目工费', other: '其他项目工时统计', all: '全部项目工费' };
const CROSS_PO_LABEL = { Q: '黔如项目', L: '隶首项目' };
const CROSS_EO_LABEL = { R: '黔如员工', S: '隶首员工', total: '合计' };

// 二级明细表：一级按员工分组（该员工合计），二级为该员工在每个项目上的工时/费率/折算/金额
// totals 传单元格的权威合计（逐条明细四舍五入后相加可能有 1 分钱尾差，合计以单元格为准）
function crossDetailTableHtml(entries, totals) {
  if (!entries || !entries.length) return '<div class="hint">该单元格没有明细</div>';
  const total = totals || entries.reduce((a, e) => ({
    hours: a.hours + e.hours, cost_hours: a.cost_hours + e.cost_hours,
    amount: a.amount + e.amount,
  }), { hours: 0, cost_hours: 0, amount: 0 });
  const num = v => Math.round(Number(v || 0) * 100) / 100;
  const groups = new Map();
  for (const e of entries) {
    let g = groups.get(e.emp_no);
    if (!g) {
      g = { emp_no: e.emp_no, name: e.name, items: [], hours: 0, cost_hours: 0, amount: 0 };
      groups.set(e.emp_no, g);
    }
    g.items.push(e);
    g.hours += e.hours;
    g.cost_hours += e.cost_hours;
    g.amount += e.amount;
  }
  const list = [...groups.values()].sort((a, b) => a.emp_no - b.emp_no);
  const subTable = g => `<table class="cross-detail-subtable">
    <thead><tr><th>项目</th><th class="num">原始工时</th><th class="num">费率</th>
      <th class="num">折算工时</th><th class="num">金额</th></tr></thead>
    <tbody>${g.items.map(e => `<tr>
      <td>${esc(e.project_path)}</td>
      <td class="num">${e.hours}h</td>
      <td class="num">${e.cost_factor}</td>
      <td class="num">${e.cost_hours}h</td>
      <td class="num">${fmtMoney(e.amount)}</td></tr>`).join('')}
    </tbody></table>`;
  return `<table class="cross-detail-table cd-grouped">
    <thead><tr><th>员工（点行展开/收起项目）</th><th class="num">原始工时</th>
      <th class="num">折算工时</th><th class="num">金额</th></tr></thead>
    <tbody>${list.map(g => `
      <tr class="cd-emp" data-emp="${g.emp_no}" title="点击展开/收起项目明细">
        <td><span class="cd-caret">▾</span>${g.emp_no}. ${esc(g.name)}` +
        `<span class="cd-count">（${g.items.length} 项）</span></td>
        <td class="num">${num(g.hours)}h</td>
        <td class="num">${num(g.cost_hours)}h</td>
        <td class="num">${fmtMoney(g.amount)}</td></tr>
      <tr class="cd-subrow" data-emp="${g.emp_no}"><td colspan="4">${subTable(g)}</td></tr>`).join('')}
      <tr class="cd-total"><td>合计</td>
        <td class="num">${num(total.hours)}h</td>
        <td class="num">${num(total.cost_hours)}h</td>
        <td class="num">${fmtMoney(total.amount)}</td></tr>
    </tbody></table>`;
}

// 绑定一级行的展开/收起
function bindCrossDetailToggle(root) {
  root.querySelectorAll('tr.cd-emp').forEach(tr => {
    tr.onclick = () => {
      const sub = root.querySelector(`tr.cd-subrow[data-emp="${tr.dataset.emp}"]`);
      if (!sub) return;
      sub.hidden = !sub.hidden;
      tr.querySelector('.cd-caret').textContent = sub.hidden ? '▸' : '▾';
    };
  });
}

function openCrossDetail(cat, po, eo) {
  if (!crossData || !crossData.details) return;
  const entries = (((crossData.details[cat] || {})[po] || {})[eo]) || [];
  const cell = ((crossData[cat] || {})[po] || {})[eo];
  $('crossDetailTitle').textContent =
    `工费明细：${CROSS_CAT_LABEL[cat]} · ${CROSS_PO_LABEL[po]} × ${CROSS_EO_LABEL[eo]}`;
  $('crossDetailMeta').textContent =
    `周期：${crossData.date_from} ~ ${crossData.date_to} ｜ 金额 = 折算工时 × 记录当时的结算单价（按写入时快照，历史不随设置修改变化）`;
  $('crossDetailBody').innerHTML = crossDetailTableHtml(entries, cell);
  bindCrossDetailToggle($('crossDetailBody'));
  $('crossDetailDialog').showModal();
}

function openCrossPayDetail() {
  if (!crossData || !crossData.details) return;
  const plus = (crossData.details.all.L || {}).R || [];
  const minus = (crossData.details.all.Q || {}).S || [];
  const d = crossData;
  $('crossDetailTitle').textContent = '隶首应付黔如 · 本期应付明细';
  $('crossDetailMeta').textContent =
    `周期：${d.date_from} ~ ${d.date_to} ｜ 本期应付 = 计入 − 扣减`;
  $('crossDetailBody').innerHTML =
    `<h4 class="cd-sub">计入：${CROSS_PO_LABEL.L} × ${CROSS_EO_LABEL.R}</h4>` +
    crossDetailTableHtml(plus, d.all.L.R) +
    `<h4 class="cd-sub">扣减：${CROSS_PO_LABEL.Q} × ${CROSS_EO_LABEL.S}</h4>` +
    crossDetailTableHtml(minus, d.all.Q.S) +
    `<div class="cd-result">本期应付 ＝ 计入 ${fmtCostHours(d.all.L.R.cost_hours)}（${fmtMoney(d.all.L.R.amount)}）` +
    ` − 扣减 ${fmtCostHours(d.all.Q.S.cost_hours)}（${fmtMoney(d.all.Q.S.amount)}）` +
    ` ＝ <b>${fmtCostHours(d.payable.cost_hours)}（${fmtMoney(d.payable.amount)}）</b></div>`;
  bindCrossDetailToggle($('crossDetailBody'));
  $('crossDetailDialog').showModal();
}

$('crossReport').onclick = ev => {
  if (ev.target.closest('.cross-pay-click')) { openCrossPayDetail(); return; }
  const td = ev.target.closest('.cc-cell');
  if (td) openCrossDetail(td.dataset.cat, td.dataset.po, td.dataset.eo);
};
$('closeCrossDetail').onclick = () => $('crossDetailDialog').close();

async function runCrossAccounting() {
  const month = $('crossMonth').value;
  if (!month) {
    $('crossMeta').textContent = '请选择月份';
    $('crossReport').innerHTML = '';
    return;
  }
  try {
    crossData = await api(`/api/reports/cross-accounting?month=${month}`);
    renderCrossAccounting();
  } catch (e) {
    crossData = null;
    $('crossMeta').textContent = '生成失败：' + e.message;
    $('crossReport').innerHTML = '';
  }
}
$('runCross').onclick = runCrossAccounting;

// ---- 工作日历 ----
// bootstrap.work_calendar: [{date, kind}]，kind: holiday=放假(工作日变休) / workday=调休上班(周末变班)
let calendarDirty = false;

function calendarKindOf(dateStr) {
  const hit = (bootstrap?.work_calendar || []).find(x => x.date === dateStr);
  return hit ? hit.kind : '';
}

// 是否工作日：日历例外优先，否则周一~周五默认上班（与服务端 _calendar_workday 一致）
function isWorkdayDate(dateStr) {
  const kind = calendarKindOf(dateStr);
  if (kind) return kind === 'workday';
  const [y, m, d] = dateStr.split('-').map(Number);
  const wd = new Date(y, m - 1, d).getDay();
  return wd !== 0 && wd !== 6;
}

async function loadCalendar() {
  try {
    bootstrap.work_calendar = await api('/api/work-calendar');
  } catch (e) { /* 拉取失败沿用 bootstrap 内数据 */ }
  const thisYear = new Date().getFullYear();
  const years = new Set([thisYear - 1, thisYear, thisYear + 1]);
  for (const x of bootstrap.work_calendar || []) years.add(Number(x.date.slice(0, 4)));
  const sel = $('calendarYear');
  const cur = sel.value;
  sel.replaceChildren(...[...years].sort((a, b) => a - b)
    .map(y => new Option(y + ' 年', String(y))));
  sel.value = [...years].map(String).includes(cur) ? cur : String(thisYear);
  renderCalendar();
}

function renderCalendar() {
  const canEdit = myCanManageUser();
  const year = Number($('calendarYear').value) || new Date().getFullYear();
  const months = [];
  for (let m = 1; m <= 12; m++) {
    const first = new Date(year, m - 1, 1);
    const daysIn = new Date(year, m, 0).getDate();
    const offset = (first.getDay() + 6) % 7; // 周一为第一列
    const cells = [];
    for (let i = 0; i < offset; i++) cells.push('<span class="cal-cell cal-blank"></span>');
    for (let d = 1; d <= daysIn; d++) {
      const ds = `${year}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const kind = calendarKindOf(ds);
      let cls = 'cal-cell' + (isWorkdayDate(ds) ? '' : ' cal-rest');
      let tag = '';
      if (kind === 'holiday') { cls += ' cal-holiday'; tag = '<i>休</i>'; }
      else if (kind === 'workday') { cls += ' cal-makeup'; tag = '<i>班</i>'; }
      const attr = canEdit ? ` data-date="${ds}"` : '';
      cells.push(`<span class="${cls}"${attr} title="${ds}"><b>${d}</b>${tag}</span>`);
    }
    months.push(`<div class="cal-month">
      <div class="cal-title">${year} 年 ${m} 月</div>
      <div class="cal-grid cal-week"><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span><span>日</span></div>
      <div class="cal-grid">${cells.join('')}</div>
    </div>`);
  }
  $('calendarMonths').innerHTML = months.join('');
  if (canEdit) {
    $('calendarMonths').querySelectorAll('.cal-cell[data-date]').forEach(cell => {
      cell.onclick = () => toggleCalendarDay(cell.dataset.date);
    });
  }
}

async function toggleCalendarDay(dateStr) {
  const kind = calendarKindOf(dateStr);
  try {
    if (kind) {
      await api('/api/work-calendar/clear', { method: 'POST', body: { date: dateStr } });
    } else {
      const [y, m, d] = dateStr.split('-').map(Number);
      const wd = new Date(y, m - 1, d).getDay();
      await api('/api/work-calendar/set', {
        method: 'POST',
        body: { date: dateStr, kind: (wd === 0 || wd === 6) ? 'workday' : 'holiday' },
      });
    }
    bootstrap.work_calendar = await api('/api/work-calendar');
    calendarDirty = true; // 下次进入每周填报时按新日历重建默认展开日期
    renderCalendar();
  } catch (e) { toast(e.message, false); }
}
$('calendarYear').onchange = renderCalendar;

// 顶栏吸顶后高度会变（换行/缩放），同步给 CSS 变量，供吸顶表头和浮层让位
(function syncHeaderHeight() {
  const header = document.querySelector('header');
  const set = () => document.documentElement.style.setProperty('--header-h', header.offsetHeight + 'px');
  set();
  addEventListener('resize', set);
})();

init().catch(e => alert('初始化失败：' + e.message));
