/**
 * ============================================================
 *  タスクスケジューラ フロントエンド (app.js)
 *  - GAS API 通信 / 会員認証 / タスクCRUD / 限定公開管理
 *  - Gemini API（GAS中継。キーはスクリプトプロパティで3段階フォールバック）・モデル/思考レベル
 *  - 途切れに強い連続音声入力
 *  - Gemini TTS（メタ発言除去の前処理つき）
 *  - Google Earth Studio 用 .esp / カメラパスJSON 生成
 *  - LINE / Web Share / クリップボード共有
 * ============================================================
 */
(function () {
  'use strict';

  const CFG = window.APP_CONFIG || {};
  const LS = {
    SETTINGS: 'ts_settings', TOKEN: 'ts_token', USER: 'ts_user',
    NOTIFIED: 'ts_notified', GUIDE_SEEN: 'ts_guide_seen'
  };
  const TIERS = ['hydrogen', 'neon', 'carbon'];
  const WEEK = ['日', '月', '火', '水', '木', '金', '土'];

  /* ============================================================
   *  ユーティリティ
   * ============================================================ */
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pad = (n) => String(n).padStart(2, '0');
  const pick = (v, d) => (v !== undefined && v !== null ? v : d);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function parseLocal(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/.exec(String(s || ''));
    if (!m) return null;
    return new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0));
  }
  function toLocalInput(d) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  function dateKey(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
  function hm(d) { return d ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : ''; }
  function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
  function todayLabel() {
    const d = new Date();
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日（${WEEK[d.getDay()]}曜日）`;
  }

  function fmtTask(t) {
    if (!t.startAt) return '日時未設定';
    const s = parseLocal(t.startAt);
    if (!s) return t.startAt;
    let out = `${s.getMonth() + 1}/${s.getDate()}(${WEEK[s.getDay()]})`;
    out += t.allDay ? ' 終日' : ` ${hm(s)}`;
    const e = parseLocal(t.endAt);
    if (e) {
      const same = dateKey(e) === dateKey(s);
      if (t.allDay) { if (!same) out += ` 〜 ${e.getMonth() + 1}/${e.getDate()}`; }
      else out += same ? `〜${hm(e)}` : ` 〜 ${e.getMonth() + 1}/${e.getDate()} ${hm(e)}`;
    }
    return out;
  }
  function byStart(a, b) {
    if (!a.startAt && !b.startAt) return (a.createdAt || '').localeCompare(b.createdAt || '');
    if (!a.startAt) return 1;
    if (!b.startAt) return -1;
    return a.startAt.localeCompare(b.startAt);
  }
  function splitPlaces(s) {
    return String(s || '').split(/\r?\n|→|->|⇒|＞/).map((x) => x.trim()).filter(Boolean);
  }
  function fileSize(n) {
    if (n > 1048576) return (n / 1048576).toFixed(1) + 'MB';
    if (n > 1024) return Math.round(n / 1024) + 'KB';
    return n + 'B';
  }
  function safeFileName(s) { return String(s || 'task').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60); }

  /* ============================================================
   *  設定（config.js + localStorage）
   * ============================================================ */
  function loadSettings() {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(LS.SETTINGS) || '{}'); } catch (e) { saved = {}; }
    const m = saved.models || {};
    const mm = CFG.MODEL_MAP || {};
    return {
      gasUrl: pick(saved.gasUrl, CFG.GAS_URL || ''),
      mode: pick(saved.mode, CFG.DEFAULT_MODE || 'auto'),
      thinking: pick(saved.thinking, CFG.DEFAULT_THINKING || 'medium'),
      models: {
        hydrogen: pick(m.hydrogen, (mm.hydrogen || {}).model || 'gemini-3.8-flash-lite'),
        neon: pick(m.neon, (mm.neon || {}).model || 'gemini-3.8-flash'),
        carbon: pick(m.carbon, (mm.carbon || {}).model || 'gemini-3.8-pro')
      },
      ttsModel: pick(saved.ttsModel, (CFG.TTS || {}).model || 'gemini-3.8-flash-tts'),
      ttsVoice: pick(saved.ttsVoice, (CFG.TTS || {}).voice || 'Kore')
    };
  }
  function saveSettings(s) {
    localStorage.setItem(LS.SETTINGS, JSON.stringify(s));
    state.settings = loadSettings();
  }

  /* ============================================================
   *  状態
   * ============================================================ */
  const state = {
    settings: loadSettings(),
    token: localStorage.getItem(LS.TOKEN) || '',
    user: null,
    tasks: [],
    members: [],
    view: 'tasks',
    calMonth: new Date(),
    year: new Date().getFullYear(),
    importPlan: null,
    pendingTaskId: null,
    editing: null,
    shareTask: null,
    earthTask: null,
    earthPoints: [],
    aiCandidates: [],
    lastAiText: '',
    sharingTimers: {},
    reminderTimer: null
  };

  /* ============================================================
   *  共通UI：トースト / ローディング / モーダル
   * ============================================================ */
  function toast(msg, type, ms) {
    const wrap = $('#toast-wrap');
    const el = document.createElement('div');
    el.className = `toast ${type || 'info'}`;
    el.textContent = msg;
    wrap.appendChild(el);
    requestAnimationFrame(() => el.classList.add('show'));
    setTimeout(() => { el.classList.remove('show'); setTimeout(() => el.remove(), 300); }, ms || 3800);
  }

  let loadingCount = 0;
  function showLoading(on, text) {
    loadingCount = Math.max(0, loadingCount + (on ? 1 : -1));
    if (on && text) $('#loading-text').textContent = text;
    if (!on && loadingCount === 0) $('#loading-text').textContent = '通信中…';
    $('#loading').hidden = loadingCount === 0;
  }

  function openModal(id) {
    const m = document.getElementById(id);
    m.hidden = false;
    document.body.classList.add('modal-open');
  }
  function closeModal(id) {
    const m = document.getElementById(id);
    if (!m) return;
    m.hidden = true;
    if (id === 'modal-task') stopVoice();
    if (!$$('.modal').some((x) => !x.hidden)) document.body.classList.remove('modal-open');
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      document.execCommand('copy'); ta.remove();
    }
    toast('コピーしました', 'success', 1800);
  }

  /* ============================================================
   *  GAS API
   * ============================================================ */
  async function api(action, payload, opts) {
    opts = opts || {};
    const url = (state.settings.gasUrl || '').trim();
    if (!url) {
      const err = new Error('GASのウェブアプリURLが未設定です。右上の ⚙️ 設定から登録してください。');
      err.code = 'NO_GAS_URL';
      throw err;
    }
    if (!opts.silent) showLoading(true, opts.loadingText);
    try {
      let res;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // CORSプリフライト回避
          body: JSON.stringify({ action, token: state.token, payload: payload || {} }),
          redirect: 'follow'
        });
      } catch (e) {
        throw new Error('サーバーに接続できません。通信環境とGASのURLを確認してください。');
      }
      const text = await res.text();
      let data;
      try { data = JSON.parse(text); } catch (e) {
        throw new Error('サーバーの応答を読み取れません。GASのデプロイ設定（アクセスできるユーザー：全員）を確認してください。');
      }
      if (!data.ok) {
        const err = new Error(data.error || 'エラーが発生しました');
        err.code = data.code;
        err.status = data.status; // Gemini APIのHTTPステータス
        err.body = data.detail || '';
        if (data.code === 'AUTH_REQUIRED' && action !== 'login') handleSessionExpired();
        if (data.code === 'MUST_CHANGE_PASSWORD') showView('changepw');
        throw err;
      }
      return data;
    } finally {
      if (!opts.silent) showLoading(false);
    }
  }

  function handleSessionExpired() {
    state.token = '';
    state.user = null;
    localStorage.removeItem(LS.TOKEN);
    localStorage.removeItem(LS.USER);
    stopReminders();
    showView('auth');
  }

  /* ============================================================
   *  画面切り替え
   * ============================================================ */
  function showView(name) {
    ['auth', 'changepw', 'main'].forEach((v) => { $('#view-' + v).hidden = v !== name; });
    const logged = name === 'main' && !!state.user;
    $('#user-menu').hidden = !logged;
    if (state.user) $('#user-name').textContent = `👤 ${state.user.nickname}`;
    $('#share-notice').hidden = !(name === 'auth' && state.pendingTaskId);
    window.scrollTo(0, 0);
  }

  function showAuthTab(tab) {
    $$('.auth-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    ['login', 'register', 'forgot'].forEach((t) => { $('#auth-' + t).hidden = t !== tab; });
  }

  function showMainTab(view) {
    state.view = view;
    $$('.main-tab').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
    ['tasks', 'calendar', 'year', 'sharing', 'ai'].forEach((v) => { $('#panel-' + v).hidden = v !== view; });
    if (view === 'calendar') renderCalendar();
    if (view === 'year') renderYear();
    if (view === 'sharing') renderSharing();
  }

  /* ============================================================
   *  認証フロー
   * ============================================================ */
  function setSession(token, user) {
    state.token = token;
    state.user = user;
    localStorage.setItem(LS.TOKEN, token);
    localStorage.setItem(LS.USER, JSON.stringify(user));
  }

  async function onLogin(e) {
    e.preventDefault();
    const email = $('#login-email').value.trim();
    const password = $('#login-password').value;
    try {
      const r = await api('login', { email, password }, { loadingText: 'ログイン中…' });
      setSession(r.token, r.user);
      $('#login-password').value = '';
      if (r.user.mustChangePassword) {
        $('#cp-current').value = password;
        showView('changepw');
        toast('新しいパスワードを設定してください', 'warn');
      } else {
        await enterMain();
      }
    } catch (err) { toast(err.message, 'error', 6000); }
  }

  function updateRegisterButton() {
    const boxes = $$('.agree');
    const all = boxes.every((b) => b.checked);
    $('#agree-all').checked = all;
    $('#reg-submit').disabled = !all;
  }

  async function onRegister(e) {
    e.preventDefault();
    const agreements = {};
    $$('.agree').forEach((b) => { agreements[b.dataset.key] = b.checked; });
    if (!Object.values(agreements).every(Boolean)) { toast('すべての項目に同意してください', 'error'); return; }
    const email = $('#reg-email').value.trim();
    const nickname = $('#reg-nickname').value.trim();
    try {
      const r = await api('register', { email, nickname, agreements }, { loadingText: '登録中…' });
      const box = $('#reg-result');
      box.hidden = false;
      box.innerHTML = `
        <p>✅ ${esc(r.message)}</p>
        ${r.tempPassword ? `
          <div class="temp-pw">
            <span>仮パスワード：</span><code id="temp-pw-code">${esc(r.tempPassword)}</code>
            <button type="button" class="btn btn-soft btn-sm" id="copy-temp-pw">📋 コピー</button>
          </div>
          <p class="small warn-text">⚠️ この仮パスワードは今だけ表示されます。メモしてからログインしてください。</p>` : ''}
        <button type="button" class="btn btn-primary btn-block" id="go-login">ログイン画面へ</button>`;
      $('#register-form').hidden = true;
      const cp = $('#copy-temp-pw');
      if (cp) cp.onclick = () => copyText(r.tempPassword);
      $('#go-login').onclick = () => {
        $('#login-email').value = email;
        $('#register-form').hidden = false;
        $('#register-form').reset();
        box.hidden = true;
        updateRegisterButton();
        showAuthTab('login');
        $('#login-password').focus();
      };
    } catch (err) { toast(err.message, 'error', 6000); }
  }

  async function onForgot(e) {
    e.preventDefault();
    try {
      const r = await api('forgotPassword', { email: $('#forgot-email').value.trim() }, { loadingText: '送信中…' });
      const box = $('#forgot-result');
      box.hidden = false;
      box.innerHTML = `<p>📧 ${esc(r.message)}</p><p class="small">届いた仮パスワードでログインすると、新しいパスワードの設定画面が表示されます。</p>`;
    } catch (err) { toast(err.message, 'error', 6000); }
  }

  function passwordStrength(pw) {
    let s = 0;
    if (pw.length >= 8) s++;
    if (pw.length >= 12) s++;
    if (/[A-Za-z]/.test(pw) && /\d/.test(pw)) s++;
    if (/[A-Z]/.test(pw) && /[a-z]/.test(pw)) s++;
    if (/[^A-Za-z0-9]/.test(pw)) s++;
    return s;
  }

  async function onChangePassword(e) {
    e.preventDefault();
    const cur = $('#cp-current').value;
    const nw = $('#cp-new').value;
    const cf = $('#cp-confirm').value;
    if (nw !== cf) { toast('確認用のパスワードが一致しません', 'error'); return; }
    if (nw.length < 8 || !/[A-Za-z]/.test(nw) || !/\d/.test(nw)) {
      toast('8文字以上で、英字と数字を両方含めてください', 'error'); return;
    }
    try {
      const r = await api('changePassword', { currentPassword: cur, newPassword: nw }, { loadingText: '変更中…' });
      setSession(state.token, r.user);
      $('#changepw-form').reset();
      $('#cp-strength').style.width = '0';
      toast('パスワードを変更しました', 'success');
      await enterMain();
    } catch (err) { toast(err.message, 'error', 6000); }
  }

  async function logout() {
    try { await api('logout', {}, { silent: true }); } catch (e) { /* ignore */ }
    stopSpeaking();
    stopVoice();
    handleSessionExpired();
    state.tasks = [];
    state.members = [];
    toast('ログアウトしました', 'info');
  }

  /* ============================================================
   *  メイン画面
   * ============================================================ */
  async function enterMain() {
    showView('main');
    showMainTab(state.view || 'tasks');
    await reloadAll();
    startReminders();
    if (!localStorage.getItem(LS.GUIDE_SEEN)) {
      localStorage.setItem(LS.GUIDE_SEEN, '1');
      openGuide('start');
    }
    if (state.pendingTaskId) {
      const id = state.pendingTaskId;
      state.pendingTaskId = null;
      history.replaceState(null, '', location.pathname + location.search);
      openTaskById(id);
    }
  }

  async function reloadAll() {
    try {
      const [t, m] = await Promise.all([
        api('listTasks', {}, { loadingText: '読み込み中…' }),
        api('listMembers', {}, { silent: true })
      ]);
      state.tasks = t.tasks || [];
      state.members = m.members || [];
      renderMemberFilter();
      renderAll();
    } catch (err) {
      if (err.code !== 'AUTH_REQUIRED') toast(err.message, 'error', 6000);
    }
  }

  function renderAll() {
    renderTasks();
    if (state.view === 'calendar') renderCalendar();
    if (state.view === 'year') renderYear();
    if (state.view === 'sharing') renderSharing();
    renderReminderBar();
  }

  function findTask(id) { return state.tasks.find((t) => t.taskId === id); }
  function upsertTask(task) {
    const i = state.tasks.findIndex((t) => t.taskId === task.taskId);
    if (i >= 0) state.tasks[i] = task; else state.tasks.push(task);
  }
  function memberName(id) {
    const m = state.members.find((x) => x.userId === id);
    return m ? m.nickname : '(不明)';
  }

  /* ---------- 公開状態バッジ ---------- */
  function visibilityBadge(t) {
    if (!t.isOwner) return `<span class="badge from">👤 ${esc(t.ownerNickname)}さんから共有</span>`;
    if (t.visibility !== 'shared') return '<span class="badge private">🔒 自分のみ</span>';
    const list = t.sharedWith || [];
    if (!list.length) return '<span class="badge warn">⚠️ 公開ON（相手未指定）</span>';
    const names = list.map((m) => esc(m.nickname));
    const shown = names.slice(0, 3).join('、') + (names.length > 3 ? ` ほか${names.length - 3}人` : '');
    return `<span class="badge shared">👥 ${shown}</span>`;
  }

  /* ---------- タスク一覧 ---------- */
  function filteredTasks() {
    const f = $('#filter-select').value;
    const scope = $('#scope-select').value;
    const q = $('#search-input').value.trim().toLowerCase();
    const today0 = startOfDay(new Date());
    const tomorrow0 = new Date(today0.getTime() + 86400000);
    const week = new Date(today0.getTime() + 8 * 86400000);
    return state.tasks.filter((t) => {
      if (scope === 'mine' && !t.isOwner) return false;
      if (scope === 'shared' && t.isOwner) return false;
      if (q && !(`${t.title} ${t.description} ${t.location} ${t.ownerNickname}`.toLowerCase().includes(q))) return false;
      const s = parseLocal(t.startAt);
      const e = parseLocal(t.endAt) || s;
      switch (f) {
        case 'today': return s && s < tomorrow0 && e >= today0;
        case 'week': return !t.done && s && e >= today0 && s < week;
        case 'nodate': return !t.startAt && !t.done;
        case 'done': return t.done;
        case 'all': return true;
        default: return !t.done && (!s || e >= today0);
      }
    }).sort(byStart);
  }

  function isSoon(t) {
    const s = parseLocal(t.startAt);
    if (!s || t.done) return false;
    const diff = s.getTime() - Date.now();
    return diff > -30 * 60000 && diff < 24 * 3600000;
  }

  function renderTasks() {
    const list = filteredTasks();
    $('#task-count').textContent = `${list.length}件を表示中（全${state.tasks.length}件）`;
    if (!list.length) {
      $('#task-list').innerHTML = `<div class="empty">📭 該当するタスクはありません。<br><button class="btn btn-primary btn-sm" data-act="new">＋ タスクを作る</button></div>`;
      return;
    }
    $('#task-list').innerHTML = list.map((t) => `
      <article class="task-card ${t.done ? 'done' : ''} ${isSoon(t) ? 'soon' : ''} ${t.isOwner ? '' : 'from-other'}" data-id="${esc(t.taskId)}">
        <div class="task-check">
          ${t.isOwner
            ? `<input type="checkbox" data-act="done" ${t.done ? 'checked' : ''} aria-label="完了">`
            : '<span class="lock-dot" title="閲覧のみ">👁</span>'}
        </div>
        <div class="task-main" data-act="view">
          <div class="task-title">${esc(t.title)}</div>
          <div class="task-meta">
            <span>🕒 ${esc(fmtTask(t))}</span>
            ${t.location ? `<span>📍 ${esc(t.location)}</span>` : ''}
            ${t.reminderMinutes != null && t.startAt ? '<span>⏰</span>' : ''}
            ${t.attachments && t.attachments.length ? `<span>📎${t.attachments.length}</span>` : ''}
          </div>
          <div class="task-share">${visibilityBadge(t)}</div>
        </div>
        <div class="task-actions">
          ${t.isOwner ? `<label class="switch mini" title="公開／非公開"><input type="checkbox" data-act="vis" ${t.visibility === 'shared' ? 'checked' : ''}><span class="slider"></span></label>` : ''}
          <button class="icon-btn" data-act="share" title="共有">📤</button>
          <button class="icon-btn" data-act="speak" title="読み上げ">🔊</button>
          ${t.isOwner ? `
            <button class="icon-btn" data-act="edit" title="編集">✏️</button>
            <button class="icon-btn" data-act="delete" title="削除">🗑</button>` : ''}
        </div>
      </article>`).join('');
  }

  async function onTaskListClick(e) {
    const actEl = e.target.closest('[data-act]');
    if (!actEl) return;
    const act = actEl.dataset.act;
    if (act === 'new') { openTaskModal(); return; }
    const card = actEl.closest('.task-card');
    if (!card) return;
    const t = findTask(card.dataset.id);
    if (!t) return;
    if (act === 'done' || act === 'vis') return; // change イベントで処理
    if (act === 'view') openDetail(t);
    if (act === 'edit') openTaskModal(t);
    if (act === 'share') openShare(t);
    if (act === 'speak') speak(taskToSpeech(t));
    if (act === 'delete') deleteTask(t);
  }

  async function onTaskListChange(e) {
    const el = e.target;
    const card = el.closest('.task-card');
    if (!card) return;
    const t = findTask(card.dataset.id);
    if (!t) return;
    if (el.dataset.act === 'done') {
      try {
        const r = await api('toggleDone', { taskId: t.taskId, done: el.checked }, { silent: true });
        upsertTask(r.task);
        renderAll();
        toast(el.checked ? '✅ 完了にしました' : '未完了に戻しました', 'success', 1600);
      } catch (err) { el.checked = !el.checked; toast(err.message, 'error'); }
    }
    if (el.dataset.act === 'vis') {
      if (el.checked && !(t.sharedWith || []).length) {
        el.checked = false;
        toast('公開する相手を選んでください', 'info');
        showMainTab('sharing');
        $('#sharing-filter').value = 'all';
        renderSharing();
        const row = $(`.share-row[data-id="${CSS.escape(t.taskId)}"]`);
        if (row) { row.scrollIntoView({ behavior: 'smooth', block: 'center' }); row.classList.add('highlight'); setTimeout(() => row.classList.remove('highlight'), 2500); }
        return;
      }
      try {
        const r = await api('updateSharing', {
          taskId: t.taskId, visibility: el.checked ? 'shared' : 'private',
          sharedWith: (t.sharedWith || []).map((m) => m.userId)
        }, { silent: true });
        upsertTask(r.task);
        renderAll();
        toast(el.checked ? '👥 公開しました' : '🔒 非公開にしました', 'success', 1600);
      } catch (err) { el.checked = !el.checked; toast(err.message, 'error'); }
    }
  }

  async function deleteTask(t) {
    if (!confirm(`「${t.title}」を削除しますか？\n添付ファイルもゴミ箱に移動します。この操作は元に戻せません。`)) return;
    try {
      await api('deleteTask', { taskId: t.taskId }, { loadingText: '削除中…' });
      state.tasks = state.tasks.filter((x) => x.taskId !== t.taskId);
      closeModal('modal-task');
      closeModal('modal-detail');
      renderAll();
      toast('削除しました', 'success');
    } catch (err) { toast(err.message, 'error'); }
  }

  /* ---------- メンバー選択 ---------- */
  function memberPickerHTML(selectedIds) {
    if (!state.members.length) {
      return '<p class="small muted">まだ他の会員がいません。家族や友人に会員登録してもらうと、ここに表示されます。</p>';
    }
    const sel = new Set(selectedIds || []);
    return `<div class="member-picker">${state.members.map((m) => `
      <label class="member-chip ${sel.has(m.userId) ? 'on' : ''}" title="${esc(m.emailMasked)}">
        <input type="checkbox" value="${esc(m.userId)}" ${sel.has(m.userId) ? 'checked' : ''}>
        <span>${esc(m.nickname)}</span>
      </label>`).join('')}</div>`;
  }
  function readPicker(container) {
    return $$('.member-picker input[type=checkbox]', container).filter((i) => i.checked).map((i) => i.value);
  }

  /* ---------- タスク編集モーダル ---------- */
  function openTaskModal(task, preset) {
    preset = preset || {};
    state.editing = task ? JSON.parse(JSON.stringify(task)) : null;
    $('#tm-heading').textContent = task ? 'タスクを編集' : '新しいタスク';
    $('#tm-title').value = task ? task.title : (preset.title || '');
    $('#tm-desc').value = task ? task.description : (preset.description || '');
    $('#tm-start').value = task ? (task.startAt || '') : (preset.startAt || '');
    $('#tm-end').value = task ? (task.endAt || '') : (preset.endAt || '');
    $('#tm-allday').checked = task ? !!task.allDay : false;
    $('#tm-location').value = task ? (task.location || '') : (preset.location || '');
    $('#tm-reminder').value = task && task.reminderMinutes != null ? String(task.reminderMinutes) : (preset.reminderMinutes != null ? String(preset.reminderMinutes) : '');
    $('#tm-vis').checked = task ? task.visibility === 'shared' : false; // 新規は既定で非公開
    $('#tm-members').innerHTML = memberPickerHTML(task ? (task.sharedWith || []).map((m) => m.userId) : []);
    $('#tm-file').value = '';
    $('#tm-delete').hidden = !task;
    updateVisLabel();
    renderTmAttachments();
    openModal('modal-task');
    setTimeout(() => $('#tm-title').focus(), 50);
  }

  function updateVisLabel() {
    const on = $('#tm-vis').checked;
    const n = readPicker($('#tm-members')).length;
    $('#tm-vis-label').textContent = on
      ? (n ? `👥 ${n}人に公開` : '👥 公開ON（相手を選んでください）')
      : '🔒 自分のみ（非公開）';
    $('#tm-members').classList.toggle('dim', !on);
  }

  function renderTmAttachments() {
    const t = state.editing;
    const atts = t ? (t.attachments || []) : [];
    $('#tm-attach-note').textContent = t
      ? `ファイルを選ぶとすぐにアップロードされます（1ファイル${CFG.MAX_UPLOAD_MB || 10}MBまで）。`
      : `新しいタスクの場合、保存と同時にアップロードされます（1ファイル${CFG.MAX_UPLOAD_MB || 10}MBまで）。`;
    $('#tm-attach-list').innerHTML = atts.length ? atts.map((a) => `
      <div class="attach-item">
        <a href="${esc(a.url)}" target="_blank" rel="noopener">${a.kind === 'tts' ? '🔊' : '📄'} ${esc(a.name)}</a>
        <small>${fileSize(a.size || 0)}</small>
        <button type="button" class="icon-btn" data-remove-att="${esc(a.fileId)}" title="添付を削除">✕</button>
      </div>`).join('') : '<p class="small muted">添付はまだありません。</p>';
  }

  async function onSaveTask(e) {
    e.preventDefault();
    stopVoice();
    const allDay = $('#tm-allday').checked;
    let startAt = $('#tm-start').value;
    let endAt = $('#tm-end').value;
    if (allDay) {
      if (startAt) startAt = startAt.slice(0, 10) + 'T00:00';
      if (endAt) endAt = endAt.slice(0, 10) + 'T23:59';
    }
    const rem = $('#tm-reminder').value;
    const task = {
      taskId: state.editing ? state.editing.taskId : '',
      title: $('#tm-title').value.trim(),
      description: $('#tm-desc').value.trim(),
      startAt, endAt, allDay,
      location: $('#tm-location').value.trim(),
      reminderMinutes: rem === '' ? null : Number(rem),
      visibility: $('#tm-vis').checked ? 'shared' : 'private',
      sharedWith: readPicker($('#tm-members'))
    };
    if (!task.title) { toast('タイトルを入力してください', 'error'); return; }
    if (task.startAt && task.endAt && task.endAt < task.startAt) { toast('終了日時が開始日時より前になっています', 'error'); return; }
    if (task.reminderMinutes != null && !task.startAt) toast('開始日時がないため、リマインダーは表示されません', 'warn');
    if (task.visibility === 'shared' && !task.sharedWith.length &&
      !confirm('公開ONですが、公開相手が選ばれていません。このまま保存しますか？（誰にも表示されません）')) return;

    const files = Array.from($('#tm-file').files || []);
    try {
      const r = await api('saveTask', { task }, { loadingText: '保存中…' });
      upsertTask(r.task);
      if (!state.editing && files.length) await uploadFiles(r.task.taskId, files);
      closeModal('modal-task');
      renderAll();
      toast(task.taskId ? '更新しました' : (task.visibility === 'shared' ? '保存して公開しました' : '保存しました（🔒自分のみ）'), 'success');
    } catch (err) { toast(err.message, 'error', 6000); }
  }

  /* ---------- Google Drive 添付 ---------- */
  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
      fr.onerror = () => reject(new Error('ファイルを読み込めませんでした'));
      fr.readAsDataURL(file);
    });
  }

  async function uploadFiles(taskId, files, kind) {
    const max = (CFG.MAX_UPLOAD_MB || 10) * 1048576;
    for (const f of files) {
      if (f.size > max) { toast(`${f.name} は ${CFG.MAX_UPLOAD_MB || 10}MB を超えるためアップロードできません`, 'error'); continue; }
      try {
        const base64 = await fileToBase64(f);
        const r = await api('uploadFile', {
          taskId, fileName: f.name, mimeType: f.type || 'application/octet-stream', base64, kind: kind || 'file'
        }, { loadingText: `アップロード中：${f.name}` });
        const t = findTask(taskId);
        if (t) t.attachments = r.attachments;
        if (state.editing && state.editing.taskId === taskId) state.editing.attachments = r.attachments;
        if (!r.shareOk) toast('Driveのリンク共有を設定できませんでした（組織の制限の可能性）', 'warn', 6000);
        toast(`📎 ${f.name} を保存しました`, 'success', 2000);
      } catch (err) { toast(err.message, 'error', 6000); }
    }
    renderTmAttachments();
    renderAll();
  }

  async function removeAttachment(fileId) {
    const t = state.editing;
    if (!t || !confirm('この添付ファイルを削除しますか？')) return;
    try {
      const r = await api('removeAttachment', { taskId: t.taskId, fileId }, { loadingText: '削除中…' });
      t.attachments = r.attachments;
      const st = findTask(t.taskId);
      if (st) st.attachments = r.attachments;
      renderTmAttachments();
      renderAll();
    } catch (err) { toast(err.message, 'error'); }
  }

  /* ---------- 詳細モーダル ---------- */
  function openDetail(t) {
    const atts = t.attachments || [];
    $('#dt-body').innerHTML = `
      <h2 class="detail-title">${t.done ? '✅ ' : ''}${esc(t.title)}</h2>
      <dl class="detail-list">
        <dt>日時</dt><dd>${esc(fmtTask(t))}</dd>
        ${t.location ? `<dt>場所</dt><dd>📍 ${esc(t.location)} <a class="link small" target="_blank" rel="noopener" href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(splitPlaces(t.location)[0] || t.location)}">地図</a></dd>` : ''}
        ${t.reminderMinutes != null ? `<dt>リマインダー</dt><dd>⏰ ${t.reminderMinutes === 0 ? '開始時刻' : t.reminderMinutes >= 1440 ? (t.reminderMinutes / 1440) + '日前' : t.reminderMinutes >= 60 ? (t.reminderMinutes / 60) + '時間前' : t.reminderMinutes + '分前'}</dd>` : ''}
        <dt>作成者</dt><dd>${t.isOwner ? 'あなた' : esc(t.ownerNickname) + 'さん'}</dd>
        <dt>公開範囲</dt><dd>${visibilityBadge(t)}</dd>
      </dl>
      ${t.description ? `<div class="detail-desc">${esc(t.description)}</div>` : ''}
      ${atts.length ? `<div class="attach-list"><strong>📎 添付</strong>${atts.map((a) => `
        <div class="attach-item"><a href="${esc(a.url)}" target="_blank" rel="noopener">${a.kind === 'tts' ? '🔊' : '📄'} ${esc(a.name)}</a><small>${fileSize(a.size || 0)}</small></div>`).join('')}</div>` : ''}`;
    $('#dt-actions').innerHTML = `
      <button class="btn btn-soft" data-dact="speak">🔊 読み上げ</button>
      <button class="btn btn-soft" data-dact="share">📤 共有</button>
      ${t.location ? '<button class="btn btn-soft" data-dact="earth">🌍 Earth Studio</button>' : ''}
      ${t.startAt ? '<button class="btn btn-soft" data-dact="gcal">📆 Googleカレンダーに追加</button>' : ''}
      ${t.isOwner ? `
        <button class="btn btn-soft" data-dact="savetts">💾 読み上げ音声をDriveへ保存</button>
        <button class="btn btn-primary" data-dact="edit">✏️ 編集</button>` : ''}`;
    $('#dt-actions').dataset.id = t.taskId;
    openModal('modal-detail');
  }

  async function onDetailAction(e) {
    const b = e.target.closest('[data-dact]');
    if (!b) return;
    const t = findTask($('#dt-actions').dataset.id) || state.detailTask;
    if (!t) return;
    const a = b.dataset.dact;
    if (a === 'speak') speak(taskToSpeech(t));
    if (a === 'share') openShare(t);
    if (a === 'earth') openEarth(t);
    if (a === 'gcal') window.open(gcalTemplateUrl(t), '_blank', 'noopener');
    if (a === 'edit') { closeModal('modal-detail'); openTaskModal(t); }
    if (a === 'savetts') saveSpeechToDrive(t);
  }

  async function openTaskById(id) {
    try {
      const r = await api('getTask', { taskId: id }, { loadingText: '共有されたタスクを確認中…' });
      upsertTask(r.task);
      state.detailTask = r.task;
      renderAll();
      openDetail(r.task);
    } catch (err) {
      alert(err.message);
    }
  }

  /* ---------- カレンダー ---------- */
  function renderCalendar() {
    const base = new Date(state.calMonth.getFullYear(), state.calMonth.getMonth(), 1);
    $('#cal-title').textContent = `${base.getFullYear()}年${base.getMonth() + 1}月`;
    const start = new Date(base);
    start.setDate(1 - base.getDay());
    const byDay = {};
    state.tasks.forEach((t) => {
      const d = parseLocal(t.startAt);
      if (!d) return;
      const k = dateKey(d);
      if (!byDay[k]) byDay[k] = [];
      byDay[k].push(t);
    });
    const todayKey = dateKey(new Date());
    const holA = jpHolidays(base.getFullYear());
    const holB = jpHolidays(start.getFullYear());
    let html = WEEK.map((w, i) => `<div class="cal-head ${i === 0 ? 'sun' : i === 6 ? 'sat' : ''}">${w}</div>`).join('');
    for (let i = 0; i < 42; i++) {
      const d = new Date(start);
      d.setDate(start.getDate() + i);
      const k = dateKey(d);
      const list = (byDay[k] || []).sort(byStart);
      const hn = holA[k] || holB[k] || jpHolidays(d.getFullYear())[k];
      html += `<div class="cal-cell ${d.getMonth() !== base.getMonth() ? 'other' : ''} ${k === todayKey ? 'today' : ''} ${d.getDay() === 0 || hn ? 'sun' : d.getDay() === 6 ? 'sat' : ''}" data-date="${k}">
        <div class="cal-date">${d.getDate()}${hn ? `<span class="cal-hol">${esc(hn)}</span>` : ''}</div>
        ${list.slice(0, 3).map((t) => `<div class="cal-item ${t.isOwner ? 'mine' : 'from'} ${t.done ? 'done' : ''}" data-id="${esc(t.taskId)}">${t.allDay ? '' : hm(parseLocal(t.startAt)) + ' '}${esc(t.title)}</div>`).join('')}
        ${list.length > 3 ? `<div class="cal-more">+${list.length - 3}件</div>` : ''}
      </div>`;
    }
    $('#cal-grid').innerHTML = html;
  }

  function onCalendarClick(e) {
    const item = e.target.closest('.cal-item');
    if (item) { const t = findTask(item.dataset.id); if (t) openDetail(t); return; }
    const more = e.target.closest('.cal-more');
    const cell = e.target.closest('.cal-cell');
    if (!cell) return;
    if (more) {
      showMainTab('tasks');
      $('#filter-select').value = 'all';
      $('#search-input').value = '';
      renderTasks();
      return;
    }
    openTaskModal(null, { startAt: cell.dataset.date + 'T09:00' });
  }

  /* ---------- 公開管理一覧 ---------- */
  function renderMemberFilter() {
    const sel = $('#sharing-member-filter');
    const cur = sel.value;
    sel.innerHTML = '<option value="">メンバーで絞り込み（なし）</option>' +
      state.members.map((m) => `<option value="${esc(m.userId)}">${esc(m.nickname)} に公開中</option>`).join('');
    sel.value = cur;
  }

  function renderSharingSummary() {
    const mine = state.tasks.filter((t) => t.isOwner);
    const counts = {};
    let sharedTasks = 0;
    mine.forEach((t) => {
      if (t.visibility !== 'shared') return;
      sharedTasks++;
      (t.sharedWith || []).forEach((m) => { counts[m.userId] = (counts[m.userId] || 0) + 1; });
    });
    const memberChips = state.members.map((m) =>
      `<span class="sum-chip ${counts[m.userId] ? 'on' : ''}">${esc(m.nickname)}：${counts[m.userId] || 0}件</span>`).join('');
    $('#sharing-summary').innerHTML = `
      <p class="small"><strong>自分のタスク ${mine.length}件</strong> ／ 公開中 ${sharedTasks}件 ／ 非公開 ${mine.length - sharedTasks}件</p>
      <div class="sum-chips">${memberChips || '<span class="small muted">他の会員はまだいません</span>'}</div>`;
  }

  function renderSharing() {
    renderSharingSummary();
    const f = $('#sharing-filter').value;
    const mf = $('#sharing-member-filter').value;
    const today0 = startOfDay(new Date());
    const list = state.tasks.filter((t) => {
      if (!t.isOwner) return false;
      if (f === 'shared' && t.visibility !== 'shared') return false;
      if (f === 'private' && t.visibility === 'shared') return false;
      if (f === 'upcoming') { const s = parseLocal(t.startAt); if (t.done || (s && s < today0)) return false; }
      if (mf && !(t.visibility === 'shared' && (t.sharedWith || []).some((m) => m.userId === mf))) return false;
      return true;
    }).sort(byStart);
    if (!list.length) {
      $('#sharing-list').innerHTML = '<div class="empty">該当するタスクはありません。</div>';
      return;
    }
    $('#sharing-list').innerHTML = list.map((t) => `
      <div class="share-row ${t.visibility === 'shared' ? 'is-shared' : ''}" data-id="${esc(t.taskId)}">
        <div class="share-head">
          <div class="share-info">
            <div class="task-title">${t.done ? '✅ ' : ''}${esc(t.title)}</div>
            <div class="small muted">🕒 ${esc(fmtTask(t))}</div>
            <div class="share-status">${visibilityBadge(t)}</div>
          </div>
          <label class="switch" title="公開／非公開"><input type="checkbox" data-sact="vis" ${t.visibility === 'shared' ? 'checked' : ''}><span class="slider"></span></label>
        </div>
        <div class="share-members ${t.visibility === 'shared' ? '' : 'dim'}">${memberPickerHTML((t.sharedWith || []).map((m) => m.userId))}</div>
        <div class="row-actions">
          <button class="btn btn-ghost btn-sm" data-sact="all">全員にチェック</button>
          <button class="btn btn-ghost btn-sm" data-sact="none">チェック解除</button>
          <button class="btn btn-soft btn-sm" data-sact="share">📤 共有</button>
          <span class="save-state small muted"></span>
        </div>
      </div>`).join('');
  }

  function applySharingFromRow(row) {
    const t = findTask(row.dataset.id);
    if (!t) return;
    const visOn = $('[data-sact=vis]', row).checked;
    const ids = readPicker(row);
    t.visibility = visOn ? 'shared' : 'private';
    t.sharedWith = ids.map((id) => ({ userId: id, nickname: memberName(id) }));
    row.classList.toggle('is-shared', visOn);
    $('.share-members', row).classList.toggle('dim', !visOn);
    $('.share-status', row).innerHTML = visibilityBadge(t);
    $('.save-state', row).textContent = '保存中…';
    clearTimeout(state.sharingTimers[t.taskId]);
    state.sharingTimers[t.taskId] = setTimeout(async () => {
      try {
        const r = await api('updateSharing', { taskId: t.taskId, visibility: t.visibility, sharedWith: ids }, { silent: true });
        upsertTask(r.task);
        const cur = $(`.share-row[data-id="${CSS.escape(t.taskId)}"]`);
        if (cur) { $('.save-state', cur).textContent = '✓ 保存しました'; $('.share-status', cur).innerHTML = visibilityBadge(r.task); }
        renderSharingSummary();
        renderTasks();
      } catch (err) {
        toast(err.message, 'error');
        await reloadAll();
      }
    }, 600);
  }

  function onSharingChange(e) {
    const row = e.target.closest('.share-row');
    if (!row) return;
    if (e.target.matches('[data-sact=vis]') && e.target.checked && !readPicker(row).length) {
      toast('公開する相手にチェックを入れてください', 'info', 2500);
    }
    applySharingFromRow(row);
  }

  function onSharingClick(e) {
    const b = e.target.closest('button[data-sact]');
    if (!b) return;
    const row = b.closest('.share-row');
    const t = findTask(row.dataset.id);
    if (b.dataset.sact === 'share') { openShare(t); return; }
    const on = b.dataset.sact === 'all';
    $$('.member-picker input', row).forEach((i) => { i.checked = on; i.closest('.member-chip').classList.toggle('on', on); });
    if (on) $('[data-sact=vis]', row).checked = true;
    applySharingFromRow(row);
  }

  /* ============================================================
   *  共有（LINE / Web Share / クリップボード）
   * ============================================================ */
  function shareUrl(t) {
    return `${location.origin}${location.pathname}#task=${encodeURIComponent(t.taskId)}`;
  }
  function shareText(t) {
    const lines = [`【予定のお知らせ】${t.title}`, `🕒 ${fmtTask(t)}`];
    if (t.location) lines.push(`📍 ${t.location}`);
    if (t.description) lines.push(t.description.length > 80 ? t.description.slice(0, 80) + '…' : t.description);
    lines.push('', '▼詳細（会員ログインが必要です）', shareUrl(t));
    return lines.join('\n');
  }

  function openShare(t) {
    if (!t) return;
    state.shareTask = t;
    const text = shareText(t);
    $('#sh-preview').textContent = text;
    $('#sh-line').href = 'https://line.me/R/msg/text/?' + encodeURIComponent(text);
    $('#sh-native').hidden = !navigator.share;
    const warn = $('#sh-warning');
    if (t.isOwner && t.visibility !== 'shared') {
      warn.hidden = false;
      warn.innerHTML = '🔒 このタスクは<strong>非公開</strong>です。リンクを送っても相手は見られません。先に「公開範囲」で相手を追加してください。';
    } else if (t.isOwner && !(t.sharedWith || []).length) {
      warn.hidden = false;
      warn.innerHTML = '⚠️ 公開相手が選ばれていません。送る相手を公開相手に追加してください。';
    } else if (!t.isOwner) {
      warn.hidden = false;
      warn.innerHTML = 'ℹ️ このタスクは他の人のものです。リンクを開けるのは、作成者が公開相手に選んだ人だけです。';
    } else {
      warn.hidden = true;
    }
    openModal('modal-share');
  }

  async function nativeShare() {
    const t = state.shareTask;
    try {
      await navigator.share({ title: t.title, text: shareText(t).replace(shareUrl(t), '').trim(), url: shareUrl(t) });
    } catch (e) {
      if (e.name !== 'AbortError') toast('共有できませんでした', 'error');
    }
  }

  /* ============================================================
   *  リマインダー
   * ============================================================ */
  function getNotified() { try { return JSON.parse(localStorage.getItem(LS.NOTIFIED) || '{}'); } catch (e) { return {}; } }
  function saveNotified(n) {
    const cutoff = Date.now() - 30 * 86400000;
    Object.keys(n).forEach((k) => { if (n[k] < cutoff) delete n[k]; });
    localStorage.setItem(LS.NOTIFIED, JSON.stringify(n));
  }

  function startReminders() {
    stopReminders();
    checkReminders();
    state.reminderTimer = setInterval(checkReminders, (CFG.REMINDER_CHECK_SEC || 30) * 1000);
  }
  function stopReminders() { if (state.reminderTimer) clearInterval(state.reminderTimer); state.reminderTimer = null; }

  function checkReminders() {
    const now = Date.now();
    const notified = getNotified();
    state.tasks.forEach((t) => {
      if (t.done || !t.startAt || t.reminderMinutes == null) return;
      const s = parseLocal(t.startAt);
      if (!s) return;
      const at = s.getTime() - t.reminderMinutes * 60000;
      const key = `${t.taskId}@${t.startAt}@${t.reminderMinutes}`;
      if (now >= at && now <= s.getTime() + 30 * 60000 && !notified[key]) {
        notified[key] = now;
        fireReminder(t);
      }
    });
    saveNotified(notified);
    renderReminderBar();
  }

  function fireReminder(t) {
    const msg = `⏰ ${t.title}（${fmtTask(t)}）`;
    toast(msg, 'warn', 10000);
    beep();
    if ('Notification' in window && Notification.permission === 'granted') {
      try { new Notification('タスクスケジューラ', { body: msg, tag: t.taskId }); } catch (e) { /* ignore */ }
    }
  }

  function beep() {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      [0, 0.25].forEach((d) => {
        const o = ctx.createOscillator(); const g = ctx.createGain();
        o.frequency.value = 880; o.connect(g); g.connect(ctx.destination);
        g.gain.setValueAtTime(0.15, ctx.currentTime + d);
        g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + d + 0.2);
        o.start(ctx.currentTime + d); o.stop(ctx.currentTime + d + 0.2);
      });
      setTimeout(() => ctx.close(), 800);
    } catch (e) { /* ignore */ }
  }

  function renderReminderBar() {
    const bar = $('#reminder-bar');
    const soon = state.tasks.filter(isSoon).sort(byStart);
    const needPerm = 'Notification' in window && Notification.permission === 'default';
    if (!soon.length && !needPerm) { bar.hidden = true; return; }
    bar.hidden = false;
    bar.innerHTML = `
      ${soon.length ? `<strong>⏰ 24時間以内の予定</strong>
        <div class="soon-list">${soon.slice(0, 5).map((t) => `<button class="soon-item" data-id="${esc(t.taskId)}">${esc(hm(parseLocal(t.startAt)))} ${esc(t.title)}${t.isOwner ? '' : `（${esc(t.ownerNickname)}）`}</button>`).join('')}</div>` : ''}
      ${needPerm ? '<button class="btn btn-ghost btn-sm" id="btn-notify-perm">🔔 端末の通知を許可する</button>' : ''}`;
  }

  /* ============================================================
   *  Gemini API（GAS中継）
   *  APIキーはGASのスクリプトプロパティ GEMINI_API_KEYS で管理し、
   *  第1→第2→第3の自動切替（429/401/403/5xx/通信エラー）はGAS側で行う
   * ============================================================ */
  async function geminiRequest(model, body) {
    if (!state.token) throw new Error('AI機能を使うにはログインしてください。');
    const r = await api('gemini', { model, body }, { silent: true });
    if (r.switched && r.switched.length) {
      toast(`APIキーを自動で切り替えました（${r.switched.join('／')}）→ ${r.keySlot}で成功`, 'warn', 4500);
    }
    setKeyIndicator(r.keySlot);
    return r.data;
  }

  function setKeyIndicator(label) {
    const el = $('#key-indicator');
    el.hidden = false;
    el.textContent = `🔑 ${label}`;
  }

  function thinkingConfigFor(model, level) {
    if (!level) return null;
    const th = CFG.THINKING || {};
    if (/gemini-3/i.test(model)) return { thinkingLevel: (th.level || {})[level] || level };
    if (/gemini-2\.5/i.test(model) && !/tts|image/i.test(model)) {
      const b = (th.budget || {})[level];
      return b == null ? null : { thinkingBudget: b };
    }
    return null;
  }

  /** 自動モード：内容と用途からモデル階層を選ぶ */
  function autoSelectTier(text, purpose) {
    const s = String(text || '');
    if (purpose === 'earth' || /コード|プログラム|JSON|スクリプト|関数|デバッグ|バグ|数式|正規表現|Earth Studio|API/i.test(s)) return 'carbon';
    if (purpose === 'analyze' || s.length > 400 || /分析|比較|計画|提案|整理|優先順位|振り返り|原因|戦略|最適/.test(s)) return 'neon';
    return 'hydrogen';
  }

  function extractText(data) {
    const c = data && data.candidates && data.candidates[0];
    if (!c) {
      const br = data && data.promptFeedback && data.promptFeedback.blockReason;
      throw new Error(br ? `AIが回答を控えました（${br}）` : 'AIから回答がありませんでした');
    }
    const parts = (c.content && c.content.parts) || [];
    const text = parts.filter((p) => !p.thought && p.text).map((p) => p.text).join('');
    if (!text) throw new Error('AIの回答が空でした（' + (c.finishReason || '不明') + '）');
    return text;
  }

  /* ---------- モデルの自動解決（廃止・404 → 利用可能な最新モデルへ） ---------- */
  let modelListPromise = null;
  function getModelList() {
    if (!modelListPromise) {
      modelListPromise = api('listModels', {}, { silent: true })
        .then((r) => r.models || [])
        .catch(() => { modelListPromise = null; return []; });
    }
    return modelListPromise;
  }
  function modelVersion(id) {
    const m = /gemini-(\d+(?:\.\d+)?)/.exec(id);
    return m ? parseFloat(m[1]) : 0;
  }
  function modelFamily(id) {
    if (/tts/i.test(id)) return 'tts';
    if (/lite/i.test(id)) return 'lite';
    if (/pro/i.test(id)) return 'pro';
    return 'flash';
  }
  function isModelGone(e) {
    const b = e.body || e.message || '';
    return e.status === 404 || /no longer available|is not found|not supported for generateContent|deprecated/i.test(b) ||
      (e.status === 400 && /model/i.test(b) && /not found|unsupported|invalid/i.test(b));
  }
  /** 失敗したモデルの代わりを探す：①同系統の最新 ②エラー文で推奨されたモデル ③テキスト用の最新 */
  async function findReplacement(failed, errBody, tried) {
    const fam = modelFamily(failed);
    const list = (await getModelList()).filter((m) => (m.methods || []).includes('generateContent') && /^gemini-/.test(m.name));
    const excluded = /embedding|image|live|native-audio|vision|aqa|robotics|computer-use|learnlm|gemma/i;
    const usable = list.filter((m) => !tried.has(m.name) && !excluded.test(m.name) && (fam === 'tts' ? /tts/i.test(m.name) : !/tts/i.test(m.name)));
    const rank = (arr) => arr.slice().sort((x, y) =>
      (modelVersion(y.name) - modelVersion(x.name)) ||
      ((/preview|exp/i.test(x.name) ? 1 : 0) - (/preview|exp/i.test(y.name) ? 1 : 0)) ||
      (x.name.length - y.name.length));
    const sameFam = rank(usable.filter((m) => modelFamily(m.name) === fam && modelVersion(m.name) >= modelVersion(failed)));
    if (sameFam.length) return sameFam[0].name;
    const suggested = [];
    String(errBody || '').replace(/models\/(gemini-[A-Za-z0-9.\-]+[A-Za-z0-9])/g, (_, n) => { suggested.push(n); return _; });
    const sug = suggested.find((n) => n !== failed && !tried.has(n) && (fam === 'tts') === /tts/i.test(n));
    if (sug) return sug;
    const anyFam = rank(usable.filter((m) => modelFamily(m.name) === fam));
    if (anyFam.length) return anyFam[0].name;
    if (fam !== 'tts') { const any = rank(usable.filter((m) => modelFamily(m.name) === 'flash')); if (any.length) return any[0].name; }
    return null;
  }
  /** 自動更新したモデルを端末の設定に保存（次回から最初に使う） */
  function rememberModel(kind, model) {
    const saved = (() => { try { return JSON.parse(localStorage.getItem(LS.SETTINGS) || '{}'); } catch (e) { return {}; } })();
    if (kind === 'tts') saved.ttsModel = model;
    else { saved.models = Object.assign({}, state.settings.models, saved.models || {}); saved.models[kind] = model; }
    localStorage.setItem(LS.SETTINGS, JSON.stringify(saved));
    state.settings = loadSettings();
  }

  async function callGemini(opts) {
    const s = state.settings;
    const tier = opts.tier || (s.mode === 'auto' ? autoSelectTier(opts.prompt, opts.purpose) : s.mode);
    const model = s.models[tier] || (CFG.MODEL_MAP[tier] || {}).model;
    const level = opts.thinking || s.thinking;
    const base = {
      contents: [{ role: 'user', parts: [{ text: opts.prompt }] }],
      generationConfig: { temperature: opts.json ? 0.3 : 0.7 }
    };
    if (opts.system) base.systemInstruction = { parts: [{ text: opts.system }] };
    if (opts.json) base.generationConfig.responseMimeType = 'application/json';

    const queue = [model].concat((CFG.FALLBACK_MODELS || []).filter((m) => m !== model));
    const tried = new Set();
    let lastErr;
    while (queue.length && tried.size < 6) {
      const m = queue.shift();
      if (tried.has(m)) continue;
      tried.add(m);
      const body = JSON.parse(JSON.stringify(base));
      const tc = thinkingConfigFor(m, level);
      if (tc) body.generationConfig.thinkingConfig = tc;
      try {
        let data;
        try {
          data = await geminiRequest(m, body);
        } catch (e) {
          // 思考パラメータ非対応 → 思考設定なしで再試行
          if (e.status === 400 && body.generationConfig.thinkingConfig && /thinking/i.test(e.body || '')) {
            delete body.generationConfig.thinkingConfig;
            data = await geminiRequest(m, body);
          } else { throw e; }
        }
        if (m !== model) {
          rememberModel(tier, m);
          toast(`🔄 ${tierLabel(tier)} のモデルを ${m} に自動更新しました`, 'success', 4000);
        }
        return { text: extractText(data), model: m, tier };
      } catch (e) {
        if (!isModelGone(e)) throw e;
        lastErr = e;
        const rep = await findReplacement(m, e.body, tried);
        if (rep) {
          queue.unshift(rep);
          toast(`モデル ${m} は利用できません。${rep} で再試行します`, 'warn', 3000);
        }
      }
    }
    throw lastErr || new Error('利用できるモデルがありません');
  }

  function parseJsonLoose(text) {
    let t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    try { return JSON.parse(t); } catch (e) { /* continue */ }
    const a = t.indexOf('['); const o = t.indexOf('{');
    const start = a >= 0 && (o < 0 || a < o) ? a : o;
    if (start < 0) throw new Error('AIの回答からJSONを読み取れませんでした');
    const end = Math.max(t.lastIndexOf(']'), t.lastIndexOf('}'));
    return JSON.parse(t.slice(start, end + 1));
  }

  function tierLabel(tier) {
    const m = (CFG.MODEL_MAP || {})[tier];
    return m ? `${m.label}（${m.description}）` : tier;
  }

  /* ============================================================
   *  AIアシスタント
   * ============================================================ */
  function taskBrief(t) {
    return `- ${fmtTask(t)}｜${t.title}${t.location ? '｜場所:' + t.location : ''}${t.isOwner ? '' : '｜' + t.ownerNickname + 'さんから共有'}${t.done ? '｜完了' : ''}`;
  }

  function showAiResult(text, meta) {
    state.lastAiText = text;
    $('#ai-result-card').hidden = false;
    $('#ai-output').textContent = text;
    $('#ai-candidates').innerHTML = '';
    $('#ai-meta').textContent = meta || '';
    $('#ai-result-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  function metaText(r) {
    return `使用モデル：${tierLabel(r.tier)} → ${r.model}／思考レベル：${{ low: '低', medium: '中', high: '高' }[state.settings.thinking] || state.settings.thinking}`;
  }

  async function aiRun(fn, label) {
    stopVoice();
    showLoading(true, label);
    try { await fn(); } catch (err) { toast(err.message, 'error', 8000); } finally { showLoading(false); }
  }

  function aiOrganize() {
    const memo = $('#ai-input').value.trim();
    if (!memo) { toast('メモを入力してください（🎤で音声入力もできます）', 'warn'); return; }
    aiRun(async () => {
      const now = new Date();
      const r = await callGemini({
        purpose: 'analyze',
        json: true,
        system: `あなたは日本語のタスク整理アシスタントです。今日は${todayLabel()}、現在時刻は${hm(now)}です。`,
        prompt: `次のメモからタスク・予定を抽出し、JSON配列だけを出力してください。説明文は不要です。
各要素の形式：
{"title":"短いタイトル","description":"補足（なければ空文字）","startAt":"YYYY-MM-DDTHH:mm（不明なら空文字。時刻不明で日付のみ分かる場合は T09:00）","endAt":"YYYY-MM-DDTHH:mm または空文字","location":"場所（なければ空文字）","reminderMinutes":数値またはnull}
「明日」「来週月曜」などの相対的な日付は今日を基準に具体的な日付に変換してください。

メモ：
"""${memo}"""`
      });
      let arr = parseJsonLoose(r.text);
      if (!Array.isArray(arr)) arr = arr.tasks || [arr];
      state.aiCandidates = arr.filter((x) => x && x.title).map((x) => ({
        title: String(x.title).slice(0, 200),
        description: String(x.description || ''),
        startAt: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(x.startAt || '') ? x.startAt : '',
        endAt: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(x.endAt || '') ? x.endAt : '',
        location: String(x.location || ''),
        reminderMinutes: Number.isFinite(Number(x.reminderMinutes)) && x.reminderMinutes !== null ? Number(x.reminderMinutes) : null
      }));
      if (!state.aiCandidates.length) { showAiResult('タスクは見つかりませんでした。', metaText(r)); return; }
      showAiResult(`${state.aiCandidates.length}件のタスク候補が見つかりました。登録するものを選んでください（すべて🔒自分のみで登録されます）。`, metaText(r));
      $('#ai-candidates').innerHTML = `
        <div class="candidate-list">${state.aiCandidates.map((c, i) => `
          <label class="candidate">
            <input type="checkbox" data-ci="${i}" checked>
            <div><strong>${esc(c.title)}</strong>
              <div class="small muted">🕒 ${esc(c.startAt ? fmtTask(c) : '日時未設定')}${c.location ? '　📍' + esc(c.location) : ''}</div>
              ${c.description ? `<div class="small">${esc(c.description)}</div>` : ''}
            </div>
            <button type="button" class="btn btn-ghost btn-sm" data-cedit="${i}">編集して登録</button>
          </label>`).join('')}
        </div>
        <button class="btn btn-primary btn-block" id="ai-register">✅ 選んだタスクを登録</button>`;
    }, 'AIがタスクを整理中…');
  }

  async function registerCandidates() {
    const idx = $$('#ai-candidates [data-ci]').filter((c) => c.checked).map((c) => Number(c.dataset.ci));
    if (!idx.length) { toast('登録するタスクを選んでください', 'warn'); return; }
    showLoading(true, '登録中…');
    let ok = 0;
    try {
      for (const i of idx) {
        const c = state.aiCandidates[i];
        const r = await api('saveTask', { task: Object.assign({}, c, { visibility: 'private', sharedWith: [] }) }, { silent: true });
        upsertTask(r.task);
        ok++;
      }
    } catch (err) { toast(err.message, 'error'); } finally { showLoading(false); }
    renderAll();
    toast(`${ok}件のタスクを登録しました`, 'success');
    $('#ai-candidates').innerHTML = '';
  }

  function aiSuggest() {
    aiRun(async () => {
      const today0 = startOfDay(new Date());
      const limit = new Date(today0.getTime() + 15 * 86400000);
      const upcoming = state.tasks.filter((t) => !t.done && (!t.startAt || (parseLocal(t.startAt) >= today0 && parseLocal(t.startAt) < limit))).sort(byStart);
      const extra = $('#ai-input').value.trim();
      const r = await callGemini({
        purpose: 'analyze',
        system: `あなたは家族の予定管理を手伝う、やさしく実務的なスケジュールアドバイザーです。今日は${todayLabel()}です。日本語で、見出しと箇条書きを使い簡潔に答えてください。`,
        prompt: `これからの予定（最大2週間）：
${upcoming.length ? upcoming.slice(0, 60).map(taskBrief).join('\n') : '（予定なし）'}

${extra ? '追加の相談：' + extra + '\n\n' : ''}以下を提案してください：
1. 予定の重なりや詰め込みすぎの注意点
2. 日時未設定のタスクをいつ入れるとよいか
3. 準備が必要なもの・前日にやること
4. 空き時間の上手な使い方`
      });
      showAiResult(r.text, metaText(r));
    }, 'AIがスケジュールを分析中…');
  }

  const TTS_SAFE_SYSTEM = '出力はそのまま音声で読み上げる本文だけにしてください。「はい」「承知しました」「以下は〜です」「読み上げます」などの前置き・あいさつ・メタ発言は絶対に書かないこと。記号、絵文字、マークダウン、箇条書き記号は使わず、自然な話し言葉の文章で書いてください。時刻は「10時30分」のように書いてください。';

  function aiSummary() {
    aiRun(async () => {
      const today0 = startOfDay(new Date());
      const week = new Date(today0.getTime() + 7 * 86400000);
      const list = state.tasks.filter((t) => { const s = parseLocal(t.startAt); return s && s >= today0 && s < week; }).sort(byStart);
      const nodate = state.tasks.filter((t) => !t.startAt && !t.done);
      const r = await callGemini({
        tier: state.settings.mode === 'auto' ? 'hydrogen' : null,
        system: `${TTS_SAFE_SYSTEM} 今日は${todayLabel()}です。`,
        prompt: `次の予定をもとに、今日の予定を中心に今週の流れを1分以内で読める長さにまとめてください。完了済みは触れなくて構いません。
今週の予定：
${list.length ? list.map(taskBrief).join('\n') : '（なし）'}
日時未設定のタスク：
${nodate.length ? nodate.slice(0, 20).map((t) => '- ' + t.title).join('\n') : '（なし）'}`
      });
      const clean = cleanForTTS(r.text);
      showAiResult(clean, metaText(r));
      speak(clean);
    }, 'AIが要約中…');
  }

  function aiAsk() {
    const q = $('#ai-input').value.trim();
    if (!q) { toast('質問を入力してください', 'warn'); return; }
    aiRun(async () => {
      const r = await callGemini({
        purpose: 'general',
        system: `あなたは家族や友人の暮らしと予定を支える、親切な日本語アシスタントです。今日は${todayLabel()}です。分かりやすく簡潔に答えてください。`,
        prompt: q
      });
      showAiResult(r.text, metaText(r));
    }, 'AIが考え中…');
  }

  /* ============================================================
   *  Gemini TTS（前処理でメタ発言・前置きを除去）
   * ============================================================ */
  function cleanForTTS(text) {
    let t = String(text || '');
    t = t.replace(/```[\s\S]*?```/g, ' ');
    t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, '');
    t = t.replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, '$1');
    t = t.replace(/https?:\/\/\S+/g, '');
    t = t.replace(/^\s{0,3}#{1,6}\s*/gm, '');
    t = t.replace(/^\s*[-*・●■◆▶︎>]\s+/gm, '');
    t = t.replace(/^\s*\d+[.)．]\s+/gm, '');
    t = t.replace(/[*_`~|#>]/g, '');
    t = t.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, '');
    t = t.replace(/[（(][^）)]{0,20}(声で|口調で|トーンで|読み上げ)[^）)]{0,10}[）)]/g, '');

    const lead = [
      /^\s*(はい|了解(しました|です)?|承知(いた)?しました|かしこまりました|わかりました|OK|オーケー)[、。!！,.\s]*/i,
      /^\s*[^。\n]{0,40}(テキスト|文章|内容|本文|以下|次)[^。\n]{0,25}(読み上げ|朗読|音読|お読み)[^。\n]{0,20}[。:：!！\n]\s*/,
      /^\s*[^。\n]{0,30}(で|の声で|口調で|トーンで)(読み上げ|朗読)(て|して)?(ください|下さい)[。:：!！]?\s*/,
      /^\s*(それでは|では|さっそく)[、]?[^。\n]{0,20}(読み上げ|始め|お伝え)[^。\n]{0,15}[。!！\n]\s*/,
      /^\s*以下(の|が|は)[^。\n]{0,30}(です|になります|となります)?[。:：\n]\s*/
    ];
    for (let round = 0; round < 4; round++) {
      const before = t;
      lead.forEach((re) => { t = t.replace(re, ''); });
      if (t === before) break;
    }
    t = t.replace(/[。\s]*(以上で(読み上げ|朗読)を?終(わり|了)(ます|です)?|読み上げは以上です)[。]?\s*$/g, '。');
    t = t.replace(/[ \t　]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
    return t;
  }

  function splitForTTS(text, max) {
    max = max || (CFG.TTS || {}).maxChunkChars || 700;
    const sentences = text.split(/(?<=[。！？!?\n])/);
    const chunks = [];
    let cur = '';
    sentences.forEach((s) => {
      if ((cur + s).length > max && cur) { chunks.push(cur.trim()); cur = ''; }
      while (s.length > max) { chunks.push(s.slice(0, max)); s = s.slice(max); }
      cur += s;
    });
    if (cur.trim()) chunks.push(cur.trim());
    return chunks;
  }

  function base64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function pcmToWav(pcm, rate) {
    const buf = new ArrayBuffer(44 + pcm.length);
    const v = new DataView(buf);
    const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); v.setUint32(4, 36 + pcm.length, true); w(8, 'WAVE');
    w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    w(36, 'data'); v.setUint32(40, pcm.length, true);
    new Uint8Array(buf, 44).set(pcm);
    return new Blob([buf], { type: 'audio/wav' });
  }

  async function ttsChunk(text) {
    const body = {
      contents: [{ parts: [{ text }] }], // 本文のみを送る（指示文を混ぜない）
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: state.settings.ttsVoice } } }
      }
    };
    let model = state.settings.ttsModel;
    const tried = new Set();
    let data;
    for (;;) {
      tried.add(model);
      try {
        data = await geminiRequest(model, body);
        break;
      } catch (e) {
        if (!isModelGone(e) || tried.size >= 4) throw e;
        const rep = await findReplacement(model, e.body, tried);
        if (!rep) throw e;
        model = rep;
      }
    }
    if (model !== state.settings.ttsModel) {
      rememberModel('tts', model);
      toast(`🔄 読み上げモデルを ${model} に自動更新しました`, 'success', 4000);
    }
    const parts = (((data.candidates || [])[0] || {}).content || {}).parts || [];
    const part = parts.find((p) => p.inlineData && p.inlineData.data);
    if (!part) throw new Error('音声データを取得できませんでした');
    const m = /rate=(\d+)/.exec(part.inlineData.mimeType || '');
    return { pcm: base64ToBytes(part.inlineData.data), rate: m ? Number(m[1]) : 24000 };
  }

  const tts = { audio: null, queue: [], playing: false, generating: false, runId: 0, silentUrl: null };

  function ensureAudio() {
    if (!tts.audio) {
      tts.audio = new Audio();
      tts.audio.addEventListener('ended', () => { tts.playing = false; playNext(tts.runId); });
      tts.audio.addEventListener('error', () => { tts.playing = false; playNext(tts.runId); });
    }
    if (!tts.silentUrl) tts.silentUrl = URL.createObjectURL(pcmToWav(new Uint8Array(2400), 24000));
    return tts.audio;
  }

  function setSpeakingUI(on) { $('#speak-stop').hidden = !on; }

  function playNext(run) {
    if (run !== tts.runId || tts.playing) return;
    const url = tts.queue.shift();
    if (!url) { if (!tts.generating) setSpeakingUI(false); return; }
    tts.playing = true;
    const a = ensureAudio();
    a.src = url;
    a.play().catch(() => { tts.playing = false; toast('音声を再生できませんでした。もう一度🔊を押してください', 'warn'); });
  }

  function stopSpeaking() {
    tts.runId++;
    tts.queue.forEach((u) => URL.revokeObjectURL(u));
    tts.queue = [];
    tts.playing = false;
    tts.generating = false;
    if (tts.audio) { try { tts.audio.pause(); } catch (e) { /* ignore */ } }
    if (window.speechSynthesis) window.speechSynthesis.cancel();
    setSpeakingUI(false);
  }

  function browserSpeak(text) {
    if (!window.speechSynthesis) { toast('この端末では読み上げできません', 'error'); return; }
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'ja-JP';
    u.onend = () => setSpeakingUI(false);
    setSpeakingUI(true);
    window.speechSynthesis.speak(u);
  }

  /** 読み上げ（チャンクごとに生成しながら順に再生） */
  async function speak(text) {
    stopSpeaking();
    stopVoice();
    const run = tts.runId;
    const clean = cleanForTTS(text);
    if (!clean) { toast('読み上げる内容がありません', 'warn'); return; }
    // iOS対策：ユーザー操作の直後に無音を再生して音声出力を有効化
    const a = ensureAudio();
    a.src = tts.silentUrl;
    a.play().catch(() => {});
    setSpeakingUI(true);
    if (!state.token) { browserSpeak(clean); return; }
    tts.generating = true;
    const chunks = splitForTTS(clean);
    let played = 0;
    try {
      for (const c of chunks) {
        const { pcm, rate } = await ttsChunk(c);
        if (run !== tts.runId) return;
        tts.queue.push(URL.createObjectURL(pcmToWav(pcm, rate)));
        played++;
        playNext(run);
      }
    } catch (err) {
      if (run !== tts.runId) return;
      if (!played) {
        toast('Gemini TTSが使えないため、端末の音声で読み上げます：' + err.message, 'warn', 6000);
        tts.generating = false;
        browserSpeak(clean);
        return;
      }
      toast('読み上げの途中でエラーが発生しました：' + err.message, 'error');
    }
    tts.generating = false;
    if (!tts.playing && !tts.queue.length) setSpeakingUI(false);
  }

  async function synthesizeWav(text) {
    const clean = cleanForTTS(text);
    const parts = [];
    let rate = 24000;
    for (const c of splitForTTS(clean)) {
      const r = await ttsChunk(c);
      parts.push(r.pcm);
      rate = r.rate;
    }
    const total = parts.reduce((n, p) => n + p.length, 0);
    const pcm = new Uint8Array(total);
    let off = 0;
    parts.forEach((p) => { pcm.set(p, off); off += p.length; });
    return pcmToWav(pcm, rate);
  }

  function taskToSpeech(t) {
    const s = parseLocal(t.startAt);
    let when = '日時は未定です。';
    if (s) {
      when = `${s.getMonth() + 1}月${s.getDate()}日、${WEEK[s.getDay()]}曜日、` + (t.allDay ? '終日です。' : `${s.getHours()}時${s.getMinutes() ? s.getMinutes() + '分' : ''}からです。`);
    }
    return [
      `${t.title}。`,
      when,
      t.location ? `場所は、${splitPlaces(t.location).join('、そして、')}です。` : '',
      t.description ? t.description : '',
      t.isOwner ? '' : `${t.ownerNickname}さんから共有された予定です。`
    ].filter(Boolean).join('\n');
  }

  function dailyScheduleText() {
    const d = new Date();
    const today0 = startOfDay(d);
    const tomorrow0 = new Date(today0.getTime() + 86400000);
    const list = state.tasks.filter((t) => {
      const s = parseLocal(t.startAt); const e = parseLocal(t.endAt) || s;
      return s && !t.done && s < tomorrow0 && e >= today0;
    }).sort(byStart);
    const head = `今日、${d.getMonth() + 1}月${d.getDate()}日、${WEEK[d.getDay()]}曜日の予定は、`;
    if (!list.length) return head + 'ありません。ゆっくりお過ごしください。';
    const body = list.map((t) => {
      const s = parseLocal(t.startAt);
      const time = t.allDay ? '終日' : `${s.getHours()}時${s.getMinutes() ? s.getMinutes() + '分' : ''}`;
      return `${time}、${t.title}${t.location ? '、場所は' + splitPlaces(t.location)[0] : ''}。`;
    }).join('\n');
    return `${head}${list.length}件です。\n${body}`;
  }

  async function saveSpeechToDrive(t) {
    showLoading(true, '読み上げ音声を作成中…');
    try {
      const wav = await synthesizeWav(taskToSpeech(t));
      showLoading(false);
      const file = new File([wav], `読み上げ_${safeFileName(t.title)}.wav`, { type: 'audio/wav' });
      await uploadFiles(t.taskId, [file], 'tts');
      const fresh = findTask(t.taskId);
      if (fresh) openDetail(fresh);
    } catch (err) {
      showLoading(false);
      toast(err.message, 'error', 6000);
    }
  }

  /* ============================================================
   *  途切れに強い音声入力（Web Speech API）
   *  - continuous=true + 終了時の自動再接続で、沈黙しても止まらない
   *  - Android Chrome は continuous=true だと結果が重複するため、
   *    continuous=false＋自動再接続で同じ挙動を実現
   * ============================================================ */
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const IS_ANDROID = /Android/i.test(navigator.userAgent);
  const voice = { rec: null, want: false, target: null, btn: null, committed: '', sessionFinal: '', quickFails: 0, lastStart: 0 };

  function startVoice(target, btn) {
    if (!SR) { toast('このブラウザは音声入力に対応していません（Chrome / Edge / Safari を推奨）', 'error', 5000); return; }
    stopVoice();
    stopSpeaking();
    voice.want = true;
    voice.target = target;
    voice.btn = btn;
    voice.committed = target.value;
    voice.quickFails = 0;
    btn.classList.add('listening');
    btn.textContent = '⏹';
    btn.title = '音声入力を停止';
    $('#voice-status').hidden = false;
    startVoiceSession();
  }

  function startVoiceSession() {
    const rec = new SR();
    voice.rec = rec;
    rec.lang = CFG.SPEECH_LANG || 'ja-JP';
    rec.interimResults = true;
    rec.continuous = !IS_ANDROID;
    rec.maxAlternatives = 1;
    voice.sessionFinal = '';
    voice.lastStart = Date.now();

    rec.onresult = (e) => {
      if (voice.rec !== rec) return;
      let fin = ''; let interim = '';
      for (let i = 0; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) fin += r[0].transcript; else interim += r[0].transcript;
      }
      voice.sessionFinal = fin;
      voice.quickFails = 0;
      writeVoice(interim);
    };
    rec.onerror = (e) => {
      if (voice.rec !== rec) return;
      if (['not-allowed', 'service-not-allowed', 'audio-capture'].includes(e.error)) {
        toast('マイクを使用できません。ブラウザのマイク許可を確認してください', 'error', 6000);
        voice.want = false;
      }
      // no-speech / network / aborted は onend で自動再接続
    };
    rec.onend = () => {
      if (voice.rec !== rec) return;
      voice.committed += voice.sessionFinal;
      voice.sessionFinal = '';
      writeVoice('');
      if (!voice.want) { finishVoice(); return; }
      const quick = Date.now() - voice.lastStart < 1500;
      voice.quickFails = quick ? voice.quickFails + 1 : 0;
      if (voice.quickFails > 10) { toast('音声認識を再開できませんでした。もう一度🎤を押してください', 'error'); finishVoice(); return; }
      setTimeout(() => {
        if (!voice.want || voice.rec !== rec) return;
        try { startVoiceSession(); } catch (err) { setTimeout(() => { if (voice.want) startVoiceSession(); }, 600); }
      }, quick ? 300 * voice.quickFails : 100);
    };
    try { rec.start(); } catch (err) { /* 既に開始中など。onend で再試行 */ }
  }

  function writeVoice(interim) {
    if (!voice.target) return;
    voice.target.value = voice.committed + voice.sessionFinal + (interim || '');
    voice.target.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function stopVoice() {
    if (!voice.rec && !voice.want) return;
    voice.want = false;
    const rec = voice.rec;
    voice.rec = null; // 以降のイベントを無視（表示中の文字はそのまま確定）
    if (rec) { try { rec.stop(); } catch (e) { /* ignore */ } }
    finishVoice();
  }

  function finishVoice() {
    if (voice.btn) {
      voice.btn.classList.remove('listening');
      voice.btn.textContent = '🎤';
      voice.btn.title = '音声入力';
    }
    $('#voice-status').hidden = true;
    voice.rec = null;
    voice.btn = null;
    voice.target = null;
    voice.want = false;
  }

  /* ============================================================
   *  Google Earth Studio 連携
   * ============================================================ */
  function openEarth(t) {
    const es = CFG.EARTH_STUDIO || {};
    state.earthTask = t;
    state.earthPoints = [];
    $('#es-task-title').textContent = t.title;
    $('#es-places').value = splitPlaces(t.location).join('\n');
    $('#es-style').value = 'auto';
    $('#es-duration').value = es.durationSec || 20;
    $('#es-altitude').value = es.altitudeM || 800;
    $('#es-radius').value = es.radiusM || 1200;
    $('#es-orbits').value = es.orbits || 1;
    $('#es-ai-note').textContent = '';
    $('#es-points').innerHTML = '<p class="small muted">「📍 座標を取得」を押すと、地点の緯度・経度を確認できます。</p>';
    openModal('modal-earth');
  }

  async function geocodeEarth() {
    const places = splitPlaces($('#es-places').value);
    if (!places.length) { toast('地点を入力してください', 'warn'); return false; }
    showLoading(true, '座標を取得中…');
    const pts = [];
    try {
      for (const p of places) {
        try {
          const r = await api('geocode', { address: p }, { silent: true });
          pts.push(r.place);
        } catch (err) { toast(err.message, 'warn', 5000); }
      }
    } finally { showLoading(false); }
    state.earthPoints = pts;
    $('#es-points').innerHTML = pts.length
      ? `<ol>${pts.map((p) => `<li><strong>${esc(p.address)}</strong><br><span class="small muted">${esc(p.formattedAddress)}（${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}）</span></li>`).join('')}</ol>`
      : '<p class="small warn-text">座標を取得できた地点がありません。住所やランドマーク名を具体的にしてください。</p>';
    return pts.length > 0;
  }

  function aiEarthSuggest() {
    aiRun(async () => {
      if (!state.earthPoints.length && !(await geocodeEarth())) return;
      const r = await callGemini({
        purpose: 'earth',
        json: true,
        system: 'あなたはGoogle Earth Studioの映像演出に詳しいカメラワークの専門家です。',
        prompt: `タスク「${state.earthTask.title}」の地点を美しく見せる空撮カメラワークを考え、次の形式のJSONオブジェクトだけを出力してください。
{"style":"orbit または flyover","durationSec":5〜120の数値,"altitudeM":カメラ高度(m),"radiusM":周回半径または地点の手前距離(m),"orbits":周回数(0.25〜3),"note":"演出意図を日本語40字以内"}
地点：
${state.earthPoints.map((p, i) => `${i + 1}. ${p.address}（${p.formattedAddress} / ${p.lat}, ${p.lng}）`).join('\n')}
地点が1つなら orbit、複数なら flyover を基本とし、都市部・建物は低め、山や広域は高めにしてください。`
      });
      const j = parseJsonLoose(r.text);
      const clamp = (v, a, b, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(b, Math.max(a, n)) : d; };
      if (j.style === 'orbit' || j.style === 'flyover') $('#es-style').value = j.style;
      $('#es-duration').value = clamp(j.durationSec, 3, 300, 20);
      $('#es-altitude').value = Math.round(clamp(j.altitudeM, 50, 100000, 800));
      $('#es-radius').value = Math.round(clamp(j.radiusM, 50, 100000, 1200));
      $('#es-orbits').value = clamp(j.orbits, 0.25, 5, 1);
      $('#es-ai-note').textContent = `🤖 ${j.note || 'カメラワークを設定しました'}（${tierLabel(r.tier)}）`;
    }, 'AIがカメラワークを考え中…');
  }

  function offsetPoint(lat, lng, distM, bearingRad) {
    const dLat = (distM * Math.cos(bearingRad)) / 111320;
    const dLng = (distM * Math.sin(bearingRad)) / (111320 * Math.cos((lat * Math.PI) / 180));
    return { lat: lat + dLat, lng: lng + dLng };
  }

  function earthOptions() {
    const n = state.earthPoints.length;
    let style = $('#es-style').value;
    if (style === 'auto') style = n > 1 ? 'flyover' : 'orbit';
    if (style === 'flyover' && n < 2) style = 'orbit';
    const es = CFG.EARTH_STUDIO || {};
    return {
      style,
      durationSec: Math.max(3, Number($('#es-duration').value) || 20),
      altitudeM: Math.max(50, Number($('#es-altitude').value) || 800),
      radiusM: Math.max(50, Number($('#es-radius').value) || 1200),
      orbits: Math.max(0.25, Number($('#es-orbits').value) || 1),
      frameRate: es.frameRate || 30,
      width: es.width || 1920,
      height: es.height || 1080,
      name: state.earthTask ? state.earthTask.title : 'task'
    };
  }

  /** カメラのサンプル点（t=0〜1）を作る */
  function cameraSamples(points, o) {
    const out = [];
    if (o.style === 'orbit') {
      const c = points.length === 1 ? points[0] : {
        lat: points.reduce((s, p) => s + p.lat, 0) / points.length,
        lng: points.reduce((s, p) => s + p.lng, 0) / points.length
      };
      const steps = Math.max(8, Math.round(o.orbits * 12));
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const ang = Math.PI + 2 * Math.PI * o.orbits * t; // 南側から開始
        const cam = offsetPoint(c.lat, c.lng, o.radiusM, ang);
        out.push({ t, cam: { lat: cam.lat, lng: cam.lng, alt: o.altitudeM }, poi: { lat: c.lat, lng: c.lng, alt: 10 } });
      }
    } else {
      const n = points.length;
      for (let i = 0; i < n; i++) {
        const p = points[i];
        const q = points[Math.min(n - 1, i + 1)];
        const prev = points[Math.max(0, i - 1)];
        const from = i < n - 1 ? p : prev;
        const to = i < n - 1 ? q : p;
        const bearing = Math.atan2(
          (to.lng - from.lng) * Math.cos((p.lat * Math.PI) / 180),
          to.lat - from.lat
        );
        const cam = offsetPoint(p.lat, p.lng, o.radiusM, bearing + Math.PI); // 進行方向の手前から見る
        out.push({ t: i / (n - 1), cam: { lat: cam.lat, lng: cam.lng, alt: o.altitudeM }, poi: { lat: p.lat, lng: p.lng, alt: 10 } });
      }
    }
    return out;
  }

  const ES_RANGE = { lon: [-180, 180], lat: [-89.9999, 89.9999], alt: [1, 65117481] };
  const esNorm = (v, r) => (v - r[0]) / (r[1] - r[0]);
  function esKey(t, v) {
    return {
      time: Math.round(t * 1e6) / 1e6, value: v,
      transitionIn: { x: 0, y: 0, influence: 0 },
      transitionOut: { x: 0, y: 0, influence: 0 },
      transitionLinked: false
    };
  }
  function esAttr(type, range, keys) {
    return { type, value: { maxValueRange: range[1], minValueRange: range[0] }, keyframes: keys, visible: true };
  }

  function buildEsp(points, o) {
    const s = cameraSamples(points, o);
    const frames = Math.round(o.durationSec * o.frameRate);
    const k = (fn, range) => s.map((x) => esKey(x.t, esNorm(fn(x), range)));
    return {
      modelVersion: 16,
      settings: {
        name: o.name, frameRate: o.frameRate,
        dimensions: { width: o.width, height: o.height },
        duration: frames, timeFormat: 'frames'
      },
      scenes: [{
        animationModel: { roving: false, logarithmic: false, groupedPosition: true },
        duration: frames,
        attributes: [{
          type: 'cameraGroup',
          attributes: [
            {
              type: 'cameraPositionGroup',
              attributes: [{
                type: 'position',
                attributes: [
                  esAttr('longitude', ES_RANGE.lon, k((x) => x.cam.lng, ES_RANGE.lon)),
                  esAttr('latitude', ES_RANGE.lat, k((x) => x.cam.lat, ES_RANGE.lat)),
                  esAttr('altitude', ES_RANGE.alt, k((x) => x.cam.alt, ES_RANGE.alt))
                ]
              }]
            },
            {
              type: 'cameraTargetEffect',
              attributes: [
                {
                  type: 'poi',
                  attributes: [
                    esAttr('longitudePOI', ES_RANGE.lon, k((x) => x.poi.lng, ES_RANGE.lon)),
                    esAttr('latitudePOI', ES_RANGE.lat, k((x) => x.poi.lat, ES_RANGE.lat)),
                    esAttr('altitudePOI', ES_RANGE.alt, k((x) => x.poi.alt, ES_RANGE.alt))
                  ]
                },
                esAttr('influence', [0, 1], [esKey(0, 1), esKey(1, 1)])
              ]
            }
          ]
        }]
      }],
      playbackManager: { range: { start: 0, end: frames } }
    };
  }

  function buildCameraPathJson(points, o) {
    const s = cameraSamples(points, o);
    const frames = Math.round(o.durationSec * o.frameRate);
    return {
      app: CFG.APP_NAME || 'タスクスケジューラ', version: CFG.VERSION || '', generatedAt: new Date().toISOString(),
      task: state.earthTask ? { title: state.earthTask.title, startAt: state.earthTask.startAt } : null,
      settings: o,
      points,
      keyframes: s.map((x) => ({
        frame: Math.round(x.t * frames), timeSec: Math.round(x.t * o.durationSec * 100) / 100,
        camera: { latitude: x.cam.lat, longitude: x.cam.lng, altitudeM: x.cam.alt },
        target: { latitude: x.poi.lat, longitude: x.poi.lng, altitudeM: x.poi.alt }
      }))
    };
  }

  function downloadFile(name, content, mime) {
    const blob = new Blob([content], { type: mime || 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  async function downloadEarth(kind) {
    if (!state.earthPoints.length && !(await geocodeEarth())) return;
    const o = earthOptions();
    const base = safeFileName(state.earthTask ? state.earthTask.title : 'task');
    if (kind === 'esp') {
      downloadFile(`${base}.esp`, JSON.stringify(buildEsp(state.earthPoints, o)), 'application/json');
      toast('Earth Studio用ファイルを書き出しました', 'success');
    } else {
      downloadFile(`${base}_camera-path.json`, JSON.stringify(buildCameraPathJson(state.earthPoints, o), null, 2), 'application/json');
      toast('カメラパスJSONを書き出しました', 'success');
    }
  }

  /* ============================================================
   *  年間予定表（Excel風）・日本の祝日・Excel出力／取り込み
   * ============================================================ */
  const MONTH_COLORS = ['#4c6ef5', '#12b886', '#f59f00', '#7950f2', '#e64980', '#228be6',
    '#40c057', '#fd7e14', '#be4bdb', '#15aabf', '#fa5252', '#5c7cfa'];
  const holidayCache = {};

  /** 日本の祝日（振替休日・国民の休日を含む） */
  function jpHolidays(year) {
    if (holidayCache[year]) return holidayCache[year];
    const h = {};
    const add = (m, d, n) => { h[`${year}-${pad(m)}-${pad(d)}`] = n; };
    const nthMonday = (m, n) => {
      const w = new Date(year, m - 1, 1).getDay();
      return 1 + ((8 - w) % 7) + (n - 1) * 7;
    };
    const base = year - 1980;
    const shunbun = Math.floor(20.8431 + 0.242194 * base - Math.floor(base / 4));
    const shubun = Math.floor(23.2488 + 0.242194 * base - Math.floor(base / 4));
    add(1, 1, '元日'); add(1, nthMonday(1, 2), '成人の日'); add(2, 11, '建国記念の日');
    if (year >= 2020) add(2, 23, '天皇誕生日');
    add(3, shunbun, '春分の日'); add(4, 29, '昭和の日'); add(5, 3, '憲法記念日');
    add(5, 4, 'みどりの日'); add(5, 5, 'こどもの日'); add(7, nthMonday(7, 3), '海の日');
    add(8, 11, '山の日'); add(9, nthMonday(9, 3), '敬老の日'); add(9, shubun, '秋分の日');
    add(10, nthMonday(10, 2), 'スポーツの日'); add(11, 3, '文化の日'); add(11, 23, '勤労感謝の日');
    // 国民の休日（前後が祝日に挟まれた日）
    for (let d = new Date(year, 0, 2); d.getFullYear() === year; d.setDate(d.getDate() + 1)) {
      const k = dateKey(d);
      if (h[k] || d.getDay() === 0) continue;
      const pv = new Date(d); pv.setDate(d.getDate() - 1);
      const nx = new Date(d); nx.setDate(d.getDate() + 1);
      if (h[dateKey(pv)] && h[dateKey(nx)]) h[k] = '国民の休日';
    }
    // 振替休日（日曜の祝日 → 次の平日）
    Object.keys(h).sort().forEach((k) => {
      const d = parseLocal(k);
      if (d.getDay() !== 0) return;
      const x = new Date(d);
      do { x.setDate(x.getDate() + 1); } while (h[dateKey(x)]);
      if (x.getFullYear() === year) h[dateKey(x)] = '振替休日';
    });
    holidayCache[year] = h;
    return h;
  }

  function tasksByDate() {
    const map = {};
    state.tasks.forEach((t) => {
      const d = parseLocal(t.startAt);
      if (!d) return;
      const k = dateKey(d);
      (map[k] = map[k] || []).push(t);
    });
    Object.values(map).forEach((l) => l.sort(byStart));
    return map;
  }

  function yearMonths() {
    const r = $('#year-range').value;
    if (r === 'h1') return [0, 1, 2, 3, 4, 5];
    if (r === 'h2') return [6, 7, 8, 9, 10, 11];
    if (r === 'q') {
      const now = new Date();
      const s = now.getFullYear() === state.year ? Math.min(now.getMonth(), 9) : 0;
      return [s, s + 1, s + 2];
    }
    return [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
  }

  function dayCls(dt, hol) {
    if (hol[dateKey(dt)] || dt.getDay() === 0) return 'hol';
    return dt.getDay() === 6 ? 'sat' : '';
  }

  function miniMonthHTML(y, m, hol, map, todayK) {
    const first = new Date(y, m, 1).getDay();
    const dim = new Date(y, m + 1, 0).getDate();
    let cells = WEEK.map((w, i) => `<span class="mh ${i === 0 ? 'hol' : i === 6 ? 'sat' : ''}">${w}</span>`).join('');
    for (let i = 0; i < first; i++) cells += '<span></span>';
    for (let d = 1; d <= dim; d++) {
      const dt = new Date(y, m, d);
      const k = dateKey(dt);
      cells += `<span class="md ${dayCls(dt, hol)} ${map[k] ? 'has' : ''} ${k === todayK ? 'today' : ''}" data-date="${k}" title="${esc(hol[k] || '')}">${d}</span>`;
    }
    return `<div class="mini" style="--mc:${MONTH_COLORS[m]}"><div class="mini-head" data-month="${m}">${m + 1}月</div><div class="mini-grid">${cells}</div></div>`;
  }

  function renderYear() {
    const y = state.year;
    $('#year-title').textContent = `${y}年`;
    const hol = jpHolidays(y);
    const months = yearMonths();
    const map = tasksByDate();
    const todayK = dateKey(new Date());
    $('#year-minis').innerHTML = months.map((m) => miniMonthHTML(y, m, hol, map, todayK)).join('');
    const head = '<tr>' + months.map((m) => `<th colspan="2" style="--mc:${MONTH_COLORS[m]}">${m + 1}月</th>`).join('') + '</tr>';
    let body = '';
    for (let d = 1; d <= 31; d++) {
      body += '<tr>';
      months.forEach((m) => {
        const dim = new Date(y, m + 1, 0).getDate();
        if (d > dim) { body += '<td class="yd none"></td><td class="yt none"></td>'; return; }
        const dt = new Date(y, m, d);
        const k = dateKey(dt);
        const cls = `${dayCls(dt, hol)} ${k === todayK ? 'today' : ''}`;
        const hn = hol[k];
        const list = map[k] || [];
        body += `<td class="yd ${cls}" title="${esc(hn || '')}"><b>${d}</b><span>${WEEK[dt.getDay()]}</span></td>` +
          `<td class="yt ${cls}" data-date="${k}">${hn ? `<div class="hol-name">${esc(hn)}</div>` : ''}${list.map((t) =>
            `<div class="ychip ${t.isOwner ? 'mine' : 'from'} ${t.done ? 'done' : ''}" data-id="${esc(t.taskId)}" title="${esc(t.title)}">${t.allDay ? '' : hm(parseLocal(t.startAt)) + ' '}${esc(t.title)}</div>`).join('')}</td>`;
      });
      body += '</tr>';
    }
    $('#year-table').innerHTML = `<thead>${head}</thead><tbody>${body}</tbody>`;
  }

  /** 年間表の表示位置ジャンプ（1日／今日／15日／月末） */
  function yearJump(to) {
    const box = $('#year-scroll');
    box.scrollIntoView({ behavior: 'smooth', block: 'start' });
    const rows = $$('#year-table tbody tr');
    if (!rows.length) return;
    const head = $('#year-table thead').offsetHeight;
    let day = to === 'today' ? new Date().getDate() : Number(to);
    if (to === 'today') {
      const cell = $('#year-table td.today');
      if (cell) {
        box.scrollTo({ top: cell.parentElement.offsetTop - head, left: Math.max(0, cell.offsetLeft - 40), behavior: 'smooth' });
        return;
      }
      day = 1;
    }
    if (day >= 31) { box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' }); return; }
    box.scrollTo({ top: rows[day - 1].offsetTop - head, behavior: 'smooth' });
  }

  function onYearClick(e) {
    const chip = e.target.closest('.ychip');
    if (chip) { const t = findTask(chip.dataset.id); if (t) openDetail(t); return; }
    const mh = e.target.closest('.mini-head');
    if (mh) {
      state.calMonth = new Date(state.year, Number(mh.dataset.month), 1);
      showMainTab('calendar');
      return;
    }
    const cell = e.target.closest('.yt[data-date], .md[data-date]');
    if (cell) openTaskModal(null, { startAt: cell.dataset.date + 'T09:00' });
  }

  /* ---------- Excel ライブラリ（ExcelJS）の遅延読み込み ---------- */
  let excelPromise = null;
  function loadExcelJS() {
    if (window.ExcelJS) return Promise.resolve(window.ExcelJS);
    if (!excelPromise) {
      excelPromise = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = CFG.EXCELJS_URL || 'https://cdn.jsdelivr.net/npm/exceljs@4.4.0/dist/exceljs.min.js';
        s.onload = () => resolve(window.ExcelJS);
        s.onerror = () => { excelPromise = null; reject(new Error('Excel用ライブラリを読み込めませんでした。通信環境を確認してください。')); };
        document.head.appendChild(s);
      });
    }
    return excelPromise;
  }

  const XL = {
    argb: (hex) => 'FF' + hex.replace('#', '').toUpperCase(),
    lighten: (hex, f) => {
      const n = parseInt(hex.replace('#', ''), 16);
      const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.round(v + (255 - v) * f));
      return '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('');
    },
    fill: (hex) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb: XL.argb(hex) } }),
    RED: 'FFE03131',
    BLUE: 'FF1C7ED6',
    border: () => {
      const t = { style: 'thin', color: { argb: 'FFD0D5E0' } };
      return { top: t, left: t, bottom: t, right: t };
    },
    center: { horizontal: 'center', vertical: 'middle' }
  };

  const LIST_COLS = [
    { h: 'タスクID', k: 'taskId', w: 22 }, { h: 'タイトル', k: 'title', w: 30 }, { h: '内容', k: 'description', w: 40 },
    { h: '開始日時', k: 'start', w: 18 }, { h: '終了日時', k: 'end', w: 18 }, { h: '終日', k: 'allDay', w: 6 },
    { h: '場所', k: 'location', w: 24 }, { h: 'リマインダー(分前)', k: 'rem', w: 12 }, { h: '完了', k: 'done', w: 6 },
    { h: '公開範囲', k: 'vis', w: 10 }, { h: '公開相手', k: 'shared', w: 26 }, { h: '作成者', k: 'owner', w: 12 }
  ];

  function plannerLine(t) {
    const time = t.allDay ? '' : hm(parseLocal(t.startAt)) + ' ';
    if (!t.isOwner) return `👤${time}${t.title}（${t.ownerNickname}）`;
    return `${t.done ? '✓' : ''}${time}${t.title}`;
  }

  async function exportExcel() {
    showLoading(true, 'Excelを作成中…');
    try {
      const ExcelJS = await loadExcelJS();
      const y = state.year;
      const hol = jpHolidays(y);
      const map = tasksByDate();
      const wb = new ExcelJS.Workbook();
      wb.creator = CFG.APP_NAME || 'タスクスケジューラ';
      wb.created = new Date();

      /* --- シート1：年間予定表 --- */
      const W = 7; // 1か月 = 7列（ミニカレンダー7曜日 / 日・曜・予定(5列結合)）
      const ws = wb.addWorksheet('年間予定表', {
        views: [{ state: 'frozen', ySplit: 11 }],
        pageSetup: { paperSize: 8, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 }
      });
      for (let c = 1; c <= 12 * W; c++) ws.getColumn(c).width = 3.6;
      ws.mergeCells(1, 1, 1, 12 * W);
      const tc = ws.getCell(1, 1);
      tc.value = `${y}年 年間予定表`;
      tc.font = { bold: true, size: 16 };
      tc.alignment = { vertical: 'middle' };
      ws.getRow(1).height = 26;
      const rowLines = {};

      for (let m = 0; m < 12; m++) {
        const b = m * W + 1;
        const col = MONTH_COLORS[m];
        ws.mergeCells(2, b, 2, b + W - 1);
        const mh = ws.getCell(2, b);
        mh.value = `${m + 1}月`;
        mh.font = { bold: true, size: 12, color: { argb: 'FFFFFFFF' } };
        mh.fill = XL.fill(col);
        mh.alignment = XL.center;
        WEEK.forEach((w, i) => {
          const c = ws.getCell(3, b + i);
          c.value = w;
          c.font = { size: 8, bold: true, color: { argb: i === 0 ? XL.RED : i === 6 ? XL.BLUE : 'FF444444' } };
          c.fill = XL.fill(XL.lighten(col, 0.85));
          c.alignment = XL.center;
        });
        const first = new Date(y, m, 1).getDay();
        const dim = new Date(y, m + 1, 0).getDate();
        for (let d = 1; d <= dim; d++) {
          const idx = first + d - 1;
          const dt = new Date(y, m, d);
          const k = dateKey(dt);
          const c = ws.getCell(4 + Math.floor(idx / 7), b + (idx % 7));
          const cls = dayCls(dt, hol);
          c.value = d;
          c.alignment = XL.center;
          c.font = { size: 8, bold: !!map[k], color: { argb: cls === 'hol' ? XL.RED : cls === 'sat' ? XL.BLUE : 'FF333333' } };
          if (map[k]) c.fill = XL.fill(XL.lighten(col, 0.7));
        }
        // 日別リストのヘッダー
        ws.mergeCells(11, b + 2, 11, b + W - 1);
        [['日', b], ['曜', b + 1], ['予定', b + 2]].forEach(([v, ci]) => {
          const c = ws.getCell(11, ci);
          c.value = v;
          c.font = { bold: true, size: 9, color: { argb: 'FFFFFFFF' } };
          c.fill = XL.fill(col);
          c.alignment = XL.center;
          c.border = XL.border();
        });
        for (let d = 1; d <= 31; d++) {
          const r = 11 + d;
          ws.mergeCells(r, b + 2, r, b + W - 1);
          const cD = ws.getCell(r, b);
          const cW = ws.getCell(r, b + 1);
          const cT = ws.getCell(r, b + 2);
          [cD, cW, cT].forEach((c) => { c.border = XL.border(); });
          if (d > dim) { [cD, cW, cT].forEach((c) => { c.fill = XL.fill('#e9ecef'); }); continue; }
          const dt = new Date(y, m, d);
          const k = dateKey(dt);
          const cls = dayCls(dt, hol);
          const fc = cls === 'hol' ? XL.RED : cls === 'sat' ? XL.BLUE : 'FF333333';
          cD.value = d;
          cW.value = WEEK[dt.getDay()];
          cD.font = { size: 9, bold: true, color: { argb: fc } };
          cW.font = { size: 9, color: { argb: fc } };
          cD.alignment = XL.center;
          cW.alignment = XL.center;
          if (hol[k]) cD.note = hol[k]; // 祝日名はメモ（取り込み時に予定と混ざらないように）
          const lines = (map[k] || []).map(plannerLine);
          cT.value = lines.join('\n');
          cT.font = { size: 8 };
          cT.alignment = { wrapText: true, vertical: 'top' };
          if (cls === 'hol') [cD, cW, cT].forEach((c) => { c.fill = XL.fill('#fff0f3'); });
          else if (cls === 'sat') [cD, cW, cT].forEach((c) => { c.fill = XL.fill('#eef4ff'); });
          rowLines[r] = Math.max(rowLines[r] || 1, lines.length || 1);
        }
      }
      for (let r = 4; r <= 9; r++) ws.getRow(r).height = 13;
      ws.getRow(10).height = 6;
      for (let r = 12; r <= 42; r++) ws.getRow(r).height = Math.min(90, 14 + 11 * ((rowLines[r] || 1) - 1));

      /* --- シート2：タスク一覧（取り込み用・バックアップ） --- */
      const ls = wb.addWorksheet('タスク一覧', { views: [{ state: 'frozen', ySplit: 1 }] });
      ls.columns = LIST_COLS.map((c) => ({ header: c.h, key: c.k, width: c.w }));
      state.tasks.slice().sort(byStart).forEach((t) => {
        ls.addRow({
          taskId: t.taskId, title: t.title, description: t.description || '',
          start: (t.startAt || '').replace('T', ' '), end: (t.endAt || '').replace('T', ' '),
          allDay: t.allDay ? '○' : '', location: t.location || '',
          rem: t.reminderMinutes == null ? '' : t.reminderMinutes, done: t.done ? '○' : '',
          vis: t.isOwner ? (t.visibility === 'shared' ? '公開' : '非公開') : '（共有された）',
          shared: (t.sharedWith || []).map((m) => m.nickname).join('、'),
          owner: t.isOwner ? '自分' : t.ownerNickname
        });
      });
      ls.getRow(1).eachCell((c) => {
        c.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        c.fill = XL.fill('#3b5bdb');
        c.alignment = XL.center;
      });
      ls.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: LIST_COLS.length } };
      ls.eachRow((row, n) => { if (n > 1) row.alignment = { vertical: 'top', wrapText: true }; });

      /* --- シート3：使い方 --- */
      const hs = wb.addWorksheet('使い方');
      hs.getColumn(1).width = 110;
      [
        'タスクスケジューラ Excel 取り込みのしかた',
        '',
        '■「年間予定表」シートで入力する場合',
        '・各月の「予定」欄に、1行に1件ずつ入力します（セル内改行は Alt+Enter / Mac は Option+Enter）。',
        '・「10:00 歯医者」のように先頭に時刻を書くと、その時刻の予定になります。時刻がなければ終日の予定になります。',
        '・先頭に ✓ を付けると完了済みとして取り込みます。👤 で始まる行（共有された予定）は取り込みません。',
        '・同じ日に同じタイトルの予定がすでにある場合は、重複として取り込みません。',
        '',
        '■「タスク一覧」シートで入力する場合',
        '・1行が1件です。「タイトル」は必須。日時は「2026-12-01 10:00」の形式（Excelの日付形式も可）。',
        '・「タスクID」がある行は既存タスクの更新、空欄の行は新規作成になります（自分のタスクのみ更新できます）。',
        '・「公開範囲」に「公開」、「公開相手」にニックネームを「、」区切りで書くと、その人に公開されます。',
        '',
        '■ アプリで「📥 Excel取り込み」を押してこのファイルを選ぶと、取り込む前に内容を確認できます。',
        '・取り込んだタスクは、公開の指定がなければ「🔒 自分のみ」になります。'
      ].forEach((t, i) => {
        const c = hs.getCell(i + 1, 1);
        c.value = t;
        c.alignment = { wrapText: true };
        if (i === 0) c.font = { bold: true, size: 14 };
        else if (t.startsWith('■')) c.font = { bold: true, color: { argb: 'FF3B5BDB' } };
      });

      const buf = await wb.xlsx.writeBuffer();
      downloadFile(`年間予定表_${y}_${dateKey(new Date())}.xlsx`, buf,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      toast('📊 Excelを書き出しました', 'success');
    } catch (err) {
      toast('Excelの作成に失敗しました：' + err.message, 'error', 6000);
    } finally { showLoading(false); }
  }

  /* ---------- Excel 取り込み ---------- */
  function xlText(cell) {
    const v = cell ? cell.value : null;
    if (v == null) return '';
    if (v instanceof Date) return xlDate(v);
    if (typeof v === 'object') {
      if (v.richText) return v.richText.map((r) => r.text).join('');
      if (v.text != null) return String(v.text);
      if (v.result != null) return v.result instanceof Date ? xlDate(v.result) : String(v.result);
      return '';
    }
    return String(v);
  }
  /** ExcelJS の日付はUTCで「見た目どおりの日時」を表す */
  function xlDate(d) {
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  }
  function toLocalStr(cell) {
    let v = cell ? cell.value : null;
    if (v && typeof v === 'object' && !(v instanceof Date) && v.result != null) v = v.result;
    if (typeof v === 'number' && v > 20000 && v < 80000) v = new Date(Math.round((v - 25569) * 86400000));
    const s = v instanceof Date ? xlDate(v) : xlText(cell);
    const m = /(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[ T　]*(\d{1,2})[:：時](\d{2}))?/.exec(s);
    if (!m) return '';
    return `${m[1]}-${pad(m[2])}-${pad(m[3])}T${pad(m[4] || 0)}:${pad(m[5] || 0)}`;
  }
  const yes = (s) => /^(○|◯|〇|はい|yes|true|1|済|完了|✓)$/i.test(String(s).trim());

  function headerMap(ws) {
    const map = {};
    ws.getRow(1).eachCell((c, n) => { map[xlText(c).trim()] = n; });
    return map;
  }

  function parseListSheet(ws) {
    const hmap = headerMap(ws);
    const col = (name) => hmap[name] || Object.keys(hmap).filter((k) => k.startsWith(name)).map((k) => hmap[k])[0];
    if (!col('タイトル')) return [];
    const out = [];
    for (let r = 2; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const cell = (name) => (col(name) ? row.getCell(col(name)) : null);
      const get = (name) => xlText(cell(name)).trim();
      const title = get('タイトル');
      if (!title) continue;
      const remRaw = get('リマインダー');
      out.push({
        source: `タスク一覧 ${r}行目`,
        taskId: get('タスクID'),
        title,
        description: get('内容'),
        startAt: toLocalStr(cell('開始日時')),
        endAt: toLocalStr(cell('終了日時')),
        allDay: yes(get('終日')),
        location: get('場所'),
        reminderMinutes: remRaw === '' || isNaN(Number(remRaw)) ? null : Number(remRaw),
        done: yes(get('完了')),
        visibility: get('公開範囲') === '公開' ? 'shared' : 'private',
        sharedNames: get('公開相手').split(/[、,，\s]+/).filter(Boolean)
      });
    }
    return out;
  }

  function parsePlannerSheet(ws) {
    const ym = /(\d{4})年/.exec(xlText(ws.getCell(1, 1)));
    const y = ym ? Number(ym[1]) : state.year;
    const out = [];
    for (let m = 0; m < 12; m++) {
      const b = m * 7 + 1;
      const dim = new Date(y, m + 1, 0).getDate();
      for (let d = 1; d <= dim; d++) {
        const text = xlText(ws.getCell(11 + d, b + 2));
        if (!text.trim()) continue;
        const k = `${y}-${pad(m + 1)}-${pad(d)}`;
        text.split(/\r?\n/).forEach((line) => {
          let s = line.trim();
          if (!s || s.startsWith('👤')) return;
          let done = false;
          if (/^[✓✔]/.test(s)) { done = true; s = s.replace(/^[✓✔]\s*/, ''); }
          const mt = /^(\d{1,2})[:：](\d{2})\s*[〜~\-]?\s*(.+)$/.exec(s);
          const timed = mt && Number(mt[1]) < 24 && Number(mt[2]) < 60;
          out.push({
            source: `年間予定表 ${m + 1}/${d}`,
            taskId: '',
            title: (timed ? mt[3] : s).slice(0, 200),
            description: '',
            startAt: timed ? `${k}T${pad(mt[1])}:${mt[2]}` : `${k}T00:00`,
            endAt: '',
            allDay: !timed,
            location: '',
            reminderMinutes: null,
            done,
            visibility: 'private',
            sharedNames: []
          });
        });
      }
    }
    return out;
  }

  function sameTask(ex, it) {
    const a = (ex.sharedWith || []).map((m) => m.userId).sort().join(',');
    const b = (it.sharedWith || []).slice().sort().join(',');
    return ex.title === it.title && (ex.description || '') === it.description &&
      (ex.startAt || '') === it.startAt && (ex.endAt || '') === it.endAt && !!ex.allDay === !!it.allDay &&
      (ex.location || '') === it.location && (ex.reminderMinutes == null ? null : ex.reminderMinutes) === it.reminderMinutes &&
      !!ex.done === !!it.done && ex.visibility === it.visibility && a === b;
  }

  function buildImportPlan(items) {
    const own = new Map(state.tasks.filter((t) => t.isOwner).map((t) => [t.taskId, t]));
    const keys = new Set(state.tasks.map((t) => (t.startAt || '').slice(0, 10) + '|' + t.title));
    const seen = new Set();
    const plan = { creates: [], updates: [], skips: [], unknownNames: new Set() };
    items.forEach((it) => {
      it.sharedWith = it.sharedNames.map((n) => {
        const m = state.members.find((x) => x.nickname === n);
        if (!m) plan.unknownNames.add(n);
        return m ? m.userId : null;
      }).filter(Boolean);
      if (it.taskId) {
        const ex = own.get(it.taskId);
        if (ex) {
          if (sameTask(ex, it)) plan.skips.push({ it, reason: '変更なし' });
          else plan.updates.push(it);
          return;
        }
        if (state.tasks.some((t) => t.taskId === it.taskId)) { plan.skips.push({ it, reason: '他の人のタスク' }); return; }
        it.taskId = ''; // 見つからないIDは新規として登録
      }
      const key = (it.startAt || '').slice(0, 10) + '|' + it.title;
      if (keys.has(key) || seen.has(key)) { plan.skips.push({ it, reason: '同じ日に同じ予定あり' }); return; }
      seen.add(key);
      plan.creates.push(it);
    });
    return plan;
  }

  async function importExcel(file) {
    if (!file) return;
    showLoading(true, 'Excelを読み込み中…');
    let items = [];
    try {
      const ExcelJS = await loadExcelJS();
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(await file.arrayBuffer());
      const list = wb.getWorksheet('タスク一覧') || wb.worksheets.find((w) => headerMap(w)['タイトル']);
      if (list) items = items.concat(parseListSheet(list));
      wb.worksheets
        .filter((w) => /年間予定表/.test(w.name) || /年間予定表/.test(xlText(w.getCell(1, 1))))
        .forEach((w) => { items = items.concat(parsePlannerSheet(w)); });
    } catch (err) {
      toast('Excelを読み込めませんでした：' + err.message, 'error', 6000);
      return;
    } finally { showLoading(false); }
    if (!items.length) {
      toast('取り込める予定が見つかりませんでした（「年間予定表」または「タスク一覧」シートが必要です）', 'warn', 6000);
      return;
    }
    state.importPlan = buildImportPlan(items);
    renderImportPreview();
    openModal('modal-import');
  }

  function renderImportPreview() {
    const p = state.importPlan;
    const row = (it, note) => `<tr><td>${esc(it.startAt ? fmtTask(it) : '日時未設定')}</td><td>${esc(it.title)}</td><td class="small muted">${esc(note || it.source)}</td></tr>`;
    const table = (arr, fn) => arr.length
      ? `<div class="import-table"><table><tbody>${arr.slice(0, 50).map(fn).join('')}</tbody></table>${arr.length > 50 ? `<p class="small muted">ほか ${arr.length - 50} 件</p>` : ''}</div>`
      : '<p class="small muted">なし</p>';
    $('#import-body').innerHTML = `
      <div class="import-summary">
        <span class="sum-chip on">🆕 新規 ${p.creates.length}件</span>
        <span class="sum-chip on">✏️ 更新 ${p.updates.length}件</span>
        <span class="sum-chip">⏭ スキップ ${p.skips.length}件</span>
      </div>
      ${p.unknownNames.size ? `<div class="notice warn small">次の公開相手は会員に見つからないため、公開相手から外して取り込みます：${esc(Array.from(p.unknownNames).join('、'))}</div>` : ''}
      <h4>🆕 新規登録（🔒自分のみ。「公開」指定がある行を除く）</h4>${table(p.creates, (it) => row(it))}
      <h4>✏️ 更新</h4>${table(p.updates, (it) => row(it))}
      <details><summary class="small">⏭ スキップする行（${p.skips.length}件）</summary>${table(p.skips, (s) => row(s.it, s.reason))}</details>`;
    $('#import-run').disabled = !(p.creates.length + p.updates.length);
  }

  async function runImport() {
    const p = state.importPlan;
    const payload = p.creates.concat(p.updates).map((it) => ({
      taskId: it.taskId, title: it.title, description: it.description, startAt: it.startAt, endAt: it.endAt,
      allDay: it.allDay, location: it.location, reminderMinutes: it.reminderMinutes, done: it.done,
      visibility: it.visibility, sharedWith: it.sharedWith
    }));
    let created = 0; let updated = 0; let errors = [];
    try {
      for (let i = 0; i < payload.length; i += 200) {
        const r = await api('importTasks', { tasks: payload.slice(i, i + 200) },
          { loadingText: `取り込み中… (${Math.min(i + 200, payload.length)}/${payload.length})` });
        created += r.created; updated += r.updated; errors = errors.concat(r.errors || []);
      }
    } catch (err) { toast(err.message, 'error', 6000); }
    closeModal('modal-import');
    await reloadAll();
    toast(`📥 取り込み完了：新規 ${created}件／更新 ${updated}件${errors.length ? `／エラー ${errors.length}件` : ''}`, errors.length ? 'warn' : 'success', 6000);
    if (errors.length) console.warn('取り込みエラー', errors);
    if (errors.length) alert('取り込めなかった行があります：\n' + errors.slice(0, 15).join('\n'));
  }

  /* ============================================================
   *  Googleカレンダー連携
   *   ① 直接連携：各会員が自分のGoogleアカウントで認可（Google Identity Services + Calendar API）
   *   ② .ics ファイルの書き出し／取り込み（設定不要）
   *   ③ 1件ずつ「Googleカレンダーに追加」リンク（設定不要）
   * ============================================================ */
  const GCAL_BASE = 'https://www.googleapis.com/calendar/v3';
  const GCAL_SCOPE = 'https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.calendarlist.readonly';
  const GSI_SRC = 'https://accounts.google.com/gsi/client';
  const TZ = (Intl.DateTimeFormat().resolvedOptions().timeZone) || 'Asia/Tokyo';
  const gc = { token: null, exp: 0, calendars: [] };

  function loadGsi() {
    if (window.google && google.accounts && google.accounts.oauth2) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let s = document.querySelector(`script[src="${GSI_SRC}"]`);
      if (!s) { s = document.createElement('script'); s.src = GSI_SRC; s.async = true; document.head.appendChild(s); }
      s.addEventListener('load', () => resolve());
      s.addEventListener('error', () => reject(new Error('Googleログイン用のスクリプトを読み込めませんでした')));
      setTimeout(() => { if (window.google && google.accounts) resolve(); }, 3000);
    });
  }

  async function gcalToken() {
    if (gc.token && Date.now() < gc.exp - 60000) return gc.token;
    if (!CFG.GOOGLE_CLIENT_ID) throw new Error('Googleカレンダーの直接連携は未設定です（管理者が config.js の GOOGLE_CLIENT_ID を設定してください）');
    await loadGsi();
    return new Promise((resolve, reject) => {
      const client = google.accounts.oauth2.initTokenClient({
        client_id: CFG.GOOGLE_CLIENT_ID,
        scope: GCAL_SCOPE,
        hint: state.user ? state.user.email : undefined,
        callback: (r) => {
          if (r.error) { reject(new Error('Googleの許可が得られませんでした：' + r.error)); return; }
          gc.token = r.access_token;
          gc.exp = Date.now() + (Number(r.expires_in) || 3600) * 1000;
          resolve(gc.token);
        },
        error_callback: (e) => reject(new Error(e && e.type === 'popup_closed'
          ? 'Googleのログイン画面が閉じられました'
          : 'Googleログインを開始できませんでした（ポップアップを許可してください）'))
      });
      client.requestAccessToken({ prompt: '' });
    });
  }

  async function gcalFetch(path, opts) {
    opts = opts || {};
    const token = await gcalToken();
    const res = await fetch(GCAL_BASE + path, {
      method: opts.method || 'GET',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: opts.body ? JSON.stringify(opts.body) : undefined
    });
    if (res.status === 401) { gc.token = null; throw new Error('Googleの認証が切れました。もう一度お試しください'); }
    if (!res.ok) {
      const t = await res.text();
      let m = t;
      try { m = JSON.parse(t).error.message; } catch (e) { /* ignore */ }
      throw new Error(`Googleカレンダーエラー (${res.status})：${m}`);
    }
    return res.status === 204 ? {} : res.json();
  }

  function openGcal() {
    const today0 = startOfDay(new Date());
    if (!$('#gc-from').value) $('#gc-from').value = dateKey(new Date(today0.getTime() - 30 * 86400000));
    if (!$('#gc-to').value) $('#gc-to').value = dateKey(new Date(today0.getTime() + 180 * 86400000));
    const has = !!CFG.GOOGLE_CLIENT_ID;
    $('#gc-direct').hidden = !has;
    $('#gc-setup-note').hidden = has;
    if (has) loadGsi().catch(() => {}); // ポップアップがブロックされないよう先に読み込む
    openModal('modal-gcal');
  }

  function gcRange() {
    const from = $('#gc-from').value;
    const to = $('#gc-to').value;
    if (!from || !to || to < from) throw new Error('期間を正しく指定してください');
    const sel = $('#gc-calendar');
    return { from, to, calId: sel.value || 'primary', calName: sel.selectedOptions[0] ? sel.selectedOptions[0].textContent : 'メイン' };
  }

  async function gcalConnect() {
    try {
      const r = await gcalFetch('/users/me/calendarList?minAccessRole=writer&maxResults=250');
      gc.calendars = r.items || [];
      $('#gc-calendar').innerHTML = gc.calendars.map((c) =>
        `<option value="${esc(c.id)}" ${c.primary ? 'selected' : ''}>${esc(c.summaryOverride || c.summary)}${c.primary ? '（メイン）' : ''}</option>`).join('');
      $('#gc-connected').hidden = false;
      $('#gc-status').textContent = '✅ Googleカレンダーに接続しました';
    } catch (err) { toast(err.message, 'error', 6000); }
  }

  async function gcalListEvents(calId, from, to) {
    const items = [];
    let pageToken = '';
    const timeMin = new Date(from + 'T00:00').toISOString();
    const timeMax = new Date(to + 'T23:59:59').toISOString();
    do {
      const q = new URLSearchParams({ timeMin, timeMax, singleEvents: 'true', orderBy: 'startTime', maxResults: '2500' });
      if (pageToken) q.set('pageToken', pageToken);
      const r = await gcalFetch(`/calendars/${encodeURIComponent(calId)}/events?${q}`);
      items.push(...(r.items || []));
      pageToken = r.nextPageToken || '';
    } while (pageToken && items.length < 5000);
    return items.filter((e) => e.status !== 'cancelled');
  }

  function stripHtml(s) {
    const ta = document.createElement('textarea');
    ta.innerHTML = String(s || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, '');
    return ta.value.trim();
  }
  const evTaskId = (e) => (e.extendedProperties && e.extendedProperties.private && e.extendedProperties.private.tsTaskId) || '';

  function eventToItem(e) {
    let startAt = ''; let endAt = ''; let allDay = false;
    if (e.start && e.start.date) {
      allDay = true;
      startAt = e.start.date + 'T00:00';
      if (e.end && e.end.date) {
        const d = parseLocal(e.end.date);
        d.setDate(d.getDate() - 1); // 終日の終了日は翌日表記
        if (dateKey(d) !== e.start.date) endAt = dateKey(d) + 'T23:59';
      }
    } else if (e.start && e.start.dateTime) {
      startAt = toLocalInput(new Date(e.start.dateTime));
      if (e.end && e.end.dateTime) endAt = toLocalInput(new Date(e.end.dateTime));
    }
    const pop = e.reminders && e.reminders.overrides && e.reminders.overrides.find((o) => o.method === 'popup');
    return {
      source: 'Googleカレンダー', taskId: '', title: (e.summary || '（タイトルなし）').slice(0, 200),
      description: stripHtml(e.description).slice(0, 10000), startAt, endAt, allDay,
      location: e.location || '', reminderMinutes: pop ? pop.minutes : null, done: false,
      visibility: 'private', sharedNames: []
    };
  }

  function showImportFrom(items, emptyMsg) {
    items = items.filter((it) => it.startAt);
    if (!items.length) { toast(emptyMsg || '取り込める新しい予定はありませんでした', 'info'); return; }
    state.importPlan = buildImportPlan(items);
    closeModal('modal-gcal');
    renderImportPreview();
    openModal('modal-import');
  }

  async function gcalImport() {
    let r;
    try { r = gcRange(); } catch (e) { toast(e.message, 'warn'); return; }
    showLoading(true, 'Googleカレンダーを読み込み中…');
    let events;
    try { events = await gcalListEvents(r.calId, r.from, r.to); } catch (err) { toast(err.message, 'error', 6000); return; } finally { showLoading(false); }
    const known = new Set(state.tasks.map((t) => t.taskId));
    // このアプリから書き出した予定（元のタスクが残っているもの）は取り込まない
    showImportFrom(events.filter((e) => !known.has(evTaskId(e))).map(eventToItem));
  }

  function taskToEvent(t) {
    const ev = {
      summary: t.title,
      description: (t.description || '') + (t.isOwner ? '' : `\n（${t.ownerNickname}さんから共有）`),
      location: t.location || '',
      extendedProperties: { private: { tsTaskId: t.taskId, tsApp: 'task-scheduler' } }
    };
    if (t.allDay) {
      const e = parseLocal((t.endAt || t.startAt).slice(0, 10));
      e.setDate(e.getDate() + 1);
      ev.start = { date: t.startAt.slice(0, 10) };
      ev.end = { date: dateKey(e) };
    } else {
      const s = parseLocal(t.startAt);
      let e = parseLocal(t.endAt);
      if (!e || e <= s) e = new Date(s.getTime() + 3600000);
      ev.start = { dateTime: toLocalInput(s) + ':00', timeZone: TZ };
      ev.end = { dateTime: toLocalInput(e) + ':00', timeZone: TZ };
    }
    ev.reminders = t.reminderMinutes != null
      ? { useDefault: false, overrides: [{ method: 'popup', minutes: Math.min(40320, t.reminderMinutes) }] }
      : { useDefault: true };
    return ev;
  }

  function tasksInRange(from, to, scope, includeDone) {
    const f = parseLocal(from); const tEnd = parseLocal(to + 'T23:59');
    return state.tasks.filter((t) => {
      const s = parseLocal(t.startAt);
      return s && s >= f && s <= tEnd && (scope === 'all' || t.isOwner) && (includeDone || !t.done);
    }).sort(byStart);
  }

  async function gcalExport() {
    let r;
    try { r = gcRange(); } catch (e) { toast(e.message, 'warn'); return; }
    const tasks = tasksInRange(r.from, r.to, $('#gc-scope').value, $('#gc-include-done').checked);
    if (!tasks.length) { toast('期間内に書き出すタスクがありません', 'info'); return; }
    if (!confirm(`${tasks.length}件のタスクを Googleカレンダー「${r.calName}」に書き出します。\n前に書き出したタスク・同じ日の同じタイトルの予定は上書き更新します。`)) return;
    showLoading(true, 'Googleカレンダーに書き出し中…');
    let created = 0; let updated = 0; let failed = 0;
    try {
      const events = await gcalListEvents(r.calId, r.from, r.to);
      const byTask = {}; const byKey = {};
      events.forEach((e) => {
        if (evTaskId(e)) byTask[evTaskId(e)] = e;
        const d = e.start.date || (e.start.dateTime ? dateKey(new Date(e.start.dateTime)) : '');
        const k = d + '|' + (e.summary || '');
        if (!byKey[k]) byKey[k] = e;
      });
      for (let i = 0; i < tasks.length; i++) {
        const t = tasks[i];
        $('#loading-text').textContent = `Googleカレンダーに書き出し中… (${i + 1}/${tasks.length})`;
        const ex = byTask[t.taskId] || byKey[t.startAt.slice(0, 10) + '|' + t.title];
        try {
          if (ex) {
            await gcalFetch(`/calendars/${encodeURIComponent(r.calId)}/events/${encodeURIComponent(ex.id)}`, { method: 'PATCH', body: taskToEvent(t) });
            updated++;
          } else {
            await gcalFetch(`/calendars/${encodeURIComponent(r.calId)}/events`, { method: 'POST', body: taskToEvent(t) });
            created++;
          }
        } catch (err) {
          failed++;
          if (failed === 1) toast(err.message, 'error', 5000);
        }
        if (i % 8 === 7) await sleep(300); // API制限対策
      }
    } catch (err) {
      toast(err.message, 'error', 6000);
    } finally { showLoading(false); }
    toast(`📆 書き出し完了：新規 ${created}件／更新 ${updated}件${failed ? `／失敗 ${failed}件` : ''}`, failed ? 'warn' : 'success', 6000);
  }

  /* ---------- iCalendar (.ics) ---------- */
  const icsEsc = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\;');
  const icsUnesc = (s) => String(s || '').replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');
  function icsFold(line) {
    const enc = new TextEncoder();
    const out = []; let cur = ''; let bytes = 0;
    for (const ch of line) {
      const b = enc.encode(ch).length;
      if (bytes + b > 73) { out.push(cur); cur = ' '; bytes = 1; }
      cur += ch; bytes += b;
    }
    out.push(cur);
    return out.join('\r\n');
  }
  const icsUtc = (d) => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}00Z`;

  function buildIcs(tasks) {
    const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//kenken6291//task-scheduler//JA', 'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH', 'X-WR-CALNAME:' + icsEsc(CFG.APP_NAME || 'タスクスケジューラ'), 'X-WR-TIMEZONE:' + TZ];
    const stamp = icsUtc(new Date());
    tasks.forEach((t) => {
      L.push('BEGIN:VEVENT', `UID:${t.taskId}@task-scheduler`, 'DTSTAMP:' + stamp);
      if (t.allDay) {
        const e = parseLocal((t.endAt || t.startAt).slice(0, 10));
        e.setDate(e.getDate() + 1);
        L.push('DTSTART;VALUE=DATE:' + t.startAt.slice(0, 10).replace(/-/g, ''), 'DTEND;VALUE=DATE:' + dateKey(e).replace(/-/g, ''));
      } else {
        const s = parseLocal(t.startAt);
        let e = parseLocal(t.endAt);
        if (!e || e <= s) e = new Date(s.getTime() + 3600000);
        L.push('DTSTART:' + icsUtc(s), 'DTEND:' + icsUtc(e));
      }
      L.push('SUMMARY:' + icsEsc(t.title));
      if (t.description) L.push('DESCRIPTION:' + icsEsc(t.description));
      if (t.location) L.push('LOCATION:' + icsEsc(t.location));
      if (t.reminderMinutes != null) L.push('BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:' + icsEsc(t.title), `TRIGGER:-PT${t.reminderMinutes}M`, 'END:VALARM');
      L.push('END:VEVENT');
    });
    L.push('END:VCALENDAR');
    return L.map(icsFold).join('\r\n') + '\r\n';
  }

  function icsExport() {
    let r;
    try { r = gcRange(); } catch (e) { toast(e.message, 'warn'); return; }
    const tasks = tasksInRange(r.from, r.to, $('#gc-scope').value || 'mine', $('#gc-include-done').checked);
    if (!tasks.length) { toast('期間内に書き出すタスクがありません', 'info'); return; }
    downloadFile(`タスクスケジューラ_${r.from}_${r.to}.ics`, buildIcs(tasks), 'text/calendar;charset=utf-8');
    toast(`📤 ${tasks.length}件を .ics で書き出しました`, 'success');
  }

  function parseIcs(text) {
    const lines = String(text).replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
    const out = []; let ev = null; let alarm = false;
    lines.forEach((raw) => {
      if (raw === 'BEGIN:VEVENT') { ev = {}; return; }
      if (raw === 'END:VEVENT') { if (ev) out.push(ev); ev = null; return; }
      if (!ev) return;
      if (raw === 'BEGIN:VALARM') { alarm = true; return; }
      if (raw === 'END:VALARM') { alarm = false; return; }
      const i = raw.indexOf(':');
      if (i < 0) return;
      const name = raw.slice(0, i).split(';')[0].toUpperCase();
      const val = raw.slice(i + 1);
      if (alarm) {
        const m = name === 'TRIGGER' && /-P(?:(\d+)W)?(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?/.exec(val);
        if (m && ev.alarm == null) ev.alarm = (+(m[1] || 0)) * 10080 + (+(m[2] || 0)) * 1440 + (+(m[3] || 0)) * 60 + (+(m[4] || 0));
        return;
      }
      if (!(name in ev)) ev[name] = val;
    });
    return out;
  }

  function icsToLocal(v) {
    const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(String(v || '').trim());
    if (!m) return null;
    if (!m[4]) return { k: `${m[1]}-${m[2]}-${m[3]}T00:00`, date: true };
    if (m[7]) return { k: toLocalInput(new Date(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5]))), date: false };
    return { k: `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}`, date: false }; // TZID付き・時刻のみはその時刻のまま
  }

  async function icsImport(file) {
    if (!file) return;
    let text;
    try { text = await file.text(); } catch (e) { toast('ファイルを読み込めませんでした', 'error'); return; }
    const known = new Set(state.tasks.map((t) => t.taskId));
    const items = parseIcs(text).map((e) => {
      const uidTask = /^(T[0-9a-f]+)@task-scheduler$/i.exec(e.UID || '');
      if (uidTask && known.has(uidTask[1])) return null; // このアプリから書き出した予定
      const s = icsToLocal(e.DTSTART);
      if (!s) return null;
      const en = icsToLocal(e.DTEND);
      let endAt = '';
      if (en) {
        if (s.date) {
          const d = parseLocal(en.k); d.setDate(d.getDate() - 1);
          if (dateKey(d) !== s.k.slice(0, 10)) endAt = dateKey(d) + 'T23:59';
        } else endAt = en.k;
      }
      return {
        source: '.icsファイル', taskId: '', title: icsUnesc(e.SUMMARY || '（タイトルなし）').slice(0, 200),
        description: icsUnesc(e.DESCRIPTION || '').slice(0, 10000), startAt: s.k, endAt, allDay: s.date,
        location: icsUnesc(e.LOCATION || ''), reminderMinutes: e.alarm != null ? e.alarm : null, done: false,
        visibility: 'private', sharedNames: []
      };
    }).filter(Boolean);
    showImportFrom(items, '.ics ファイルに取り込める予定がありませんでした');
  }

  /** 1件ずつ Googleカレンダーの登録画面を開く（設定不要） */
  function gcalTemplateUrl(t) {
    const f = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}T${pad(d.getHours())}${pad(d.getMinutes())}00`;
    let dates;
    if (t.allDay) {
      const e = parseLocal((t.endAt || t.startAt).slice(0, 10)); e.setDate(e.getDate() + 1);
      dates = `${t.startAt.slice(0, 10).replace(/-/g, '')}/${dateKey(e).replace(/-/g, '')}`;
    } else {
      const s = parseLocal(t.startAt);
      let e = parseLocal(t.endAt);
      if (!e || e <= s) e = new Date(s.getTime() + 3600000);
      dates = `${f(s)}/${f(e)}`;
    }
    const q = new URLSearchParams({
      action: 'TEMPLATE', text: t.title, dates, ctz: TZ, location: t.location || '',
      details: `${t.description ? t.description + '\n\n' : ''}${shareUrl(t)}`
    });
    return 'https://calendar.google.com/calendar/render?' + q.toString();
  }

  /* ============================================================
   *  設定モーダル
   * ============================================================ */
  function fillModeSelect(sel) {
    const mm = CFG.MODEL_MAP || {};
    sel.innerHTML = '<option value="auto">🤖 自動モード（内容に応じて最適なモデル）</option>' +
      TIERS.map((k) => `<option value="${k}">${esc((mm[k] || {}).description || k)}：${esc((mm[k] || {}).label || k)}</option>`).join('');
  }
  function fillThinkingSelect(sel) {
    sel.innerHTML = '<option value="low">低（Low）速い</option><option value="medium">中（Medium）</option><option value="high">高（High）じっくり</option>';
  }

  function openSettings() {
    const s = state.settings;
    $('#st-gas').value = s.gasUrl;
    $('#st-mode').value = s.mode;
    $('#st-thinking').value = s.thinking;
    $('#st-model-hydrogen').value = s.models.hydrogen;
    $('#st-model-neon').value = s.models.neon;
    $('#st-model-carbon').value = s.models.carbon;
    $('#st-tts-model').value = s.ttsModel;
    $('#st-tts-voice').value = s.ttsVoice;
    $('#st-test-result').hidden = true;
    openModal('modal-settings');
  }

  function settingsFromForm() {
    return {
      gasUrl: $('#st-gas').value.trim(),
      mode: $('#st-mode').value,
      thinking: $('#st-thinking').value,
      models: {
        hydrogen: $('#st-model-hydrogen').value.trim(),
        neon: $('#st-model-neon').value.trim(),
        carbon: $('#st-model-carbon').value.trim()
      },
      ttsModel: $('#st-tts-model').value.trim(),
      ttsVoice: $('#st-tts-voice').value
    };
  }

  function onSaveSettings() {
    const s = settingsFromForm();
    if (s.gasUrl && !/^https:\/\/script\.google(usercontent)?\.com\//.test(s.gasUrl)) {
      if (!confirm('GASのURLの形式が通常と異なります。このまま保存しますか？')) return;
    }
    saveSettings(s);
    $('#ai-mode').value = state.settings.mode;
    $('#ai-thinking').value = state.settings.thinking;
    closeModal('modal-settings');
    applySettingsVisibility();
    toast('設定を保存しました', 'success');
    if (!state.user && state.token) boot();
  }

  function testResult(html) {
    const box = $('#st-test-result');
    box.hidden = false;
    box.innerHTML = html;
  }

  async function testGas() {
    const url = $('#st-gas').value.trim();
    if (!url) { testResult('❌ GASのURLを入力してください'); return; }
    const old = state.settings.gasUrl;
    state.settings.gasUrl = url;
    try {
      const r = await api('ping', {}, { loadingText: '接続テスト中…' });
      testResult(`✅ GASに接続できました（サーバー v${esc(r.version)}）`);
    } catch (err) {
      testResult(`❌ ${esc(err.message)}`);
    } finally { state.settings.gasUrl = old; }
  }

  async function testKeys() {
    if (!state.token || !state.user || state.user.mustChangePassword) {
      testResult('ℹ️ APIキーのテストはログイン後に行えます（キーはGASのスクリプトプロパティ GEMINI_API_KEYS に保存されています）。');
      return;
    }
    const f = settingsFromForm();
    try {
      const r = await api('geminiStatus', { model: f.models.hydrogen }, { loadingText: 'APIキーをテスト中…' });
      if (!r.results.length) {
        testResult('❌ GEMINI_API_KEYS が未設定です。管理者がGASのスクリプトプロパティに設定してください。');
        return;
      }
      testResult(`テストモデル：${esc(r.model)}<br>` + r.results.map((x) =>
        `${x.ok ? '✅' : '❌'} ${esc(x.label)}（${esc(x.masked)}）：${esc(x.message)}`).join('<br>'));
    } catch (err) { testResult('❌ ' + esc(err.message)); }
  }

  async function testTts() {
    const f = settingsFromForm();
    const old = state.settings;
    state.settings = Object.assign({}, old, { ttsModel: f.ttsModel, ttsVoice: f.ttsVoice });
    try { await speak('こんにちは。タスクスケジューラの読み上げテストです。この声でお知らせします。'); }
    finally { state.settings = old; }
  }

  function onResetSettings() {
    if (!confirm('この端末に保存した設定を消して、config.js の初期値に戻しますか？')) return;
    localStorage.removeItem(LS.SETTINGS);
    state.settings = loadSettings();
    openSettings();
    toast('初期値に戻しました', 'info');
  }

  /* ============================================================
   *  ガイド
   * ============================================================ */
  function openGuide(tab) {
    showGuideTab(tab || 'start');
    openModal('modal-guide');
  }
  function showGuideTab(g) {
    $$('.guide-tab').forEach((b) => b.classList.toggle('active', b.dataset.g === g));
    $$('.guide-panel').forEach((p) => { p.hidden = p.dataset.g !== g; });
  }

  /* ============================================================
   *  イベント登録
   * ============================================================ */
  function bindEvents() {
    // パスワード表示切替（すべての 👁️）
    document.addEventListener('click', (e) => {
      const eye = e.target.closest('.eye-btn');
      if (!eye) return;
      const input = eye.parentElement.querySelector('input');
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      eye.textContent = show ? '🙈' : '👁️';
      eye.setAttribute('aria-label', show ? 'パスワードを隠す' : 'パスワードを表示');
    });

    // 音声入力ボタン
    document.addEventListener('click', (e) => {
      const mic = e.target.closest('.mic-btn');
      if (!mic) return;
      e.preventDefault();
      const target = document.getElementById(mic.dataset.mic);
      if (voice.btn === mic) stopVoice(); else startVoice(target, mic);
    });

    // メンバーチップの見た目
    document.addEventListener('change', (e) => {
      const chip = e.target.closest('.member-chip');
      if (chip) chip.classList.toggle('on', e.target.checked);
    });

    // モーダル
    document.addEventListener('click', (e) => {
      const c = e.target.closest('[data-close]');
      if (c) { closeModal(c.closest('.modal').id); return; }
      if (e.target.classList.contains('modal')) closeModal(e.target.id);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const open = $$('.modal').filter((m) => !m.hidden);
      if (open.length) closeModal(open[open.length - 1].id);
    });

    // ヘッダー
    $('#btn-guide').onclick = () => openGuide();
    $('#btn-settings').onclick = openSettings;
    $('#footer-settings').onclick = (e) => { e.preventDefault(); openSettings(); };
    $('#btn-logout').onclick = logout;
    $('#cp-logout').onclick = logout;

    // 認証
    $$('.auth-tab').forEach((b) => { b.onclick = () => showAuthTab(b.dataset.tab); });
    $$('[data-goto]').forEach((a) => { a.onclick = (e) => { e.preventDefault(); showAuthTab(a.dataset.goto); }; });
    $('#login-form').onsubmit = onLogin;
    $('#register-form').onsubmit = onRegister;
    $('#forgot-form').onsubmit = onForgot;
    $('#changepw-form').onsubmit = onChangePassword;
    $$('.agree').forEach((b) => { b.onchange = updateRegisterButton; });
    $('#agree-all').onchange = (e) => { $$('.agree').forEach((b) => { b.checked = e.target.checked; }); updateRegisterButton(); };
    $('#cp-new').oninput = (e) => {
      const s = passwordStrength(e.target.value);
      const bar = $('#cp-strength');
      bar.style.width = `${(s / 5) * 100}%`;
      bar.dataset.level = s <= 2 ? 'weak' : s <= 3 ? 'mid' : 'strong';
    };

    // メインタブ
    $$('.main-tab').forEach((b) => { b.onclick = () => showMainTab(b.dataset.view); });

    // タスク一覧
    $('#btn-new-task').onclick = () => openTaskModal();
    $('#btn-reload').onclick = reloadAll;
    $('#btn-read-today').onclick = () => speak(dailyScheduleText());
    ['#filter-select', '#scope-select'].forEach((s) => { $(s).onchange = renderTasks; });
    $('#search-input').oninput = renderTasks;
    $('#task-list').addEventListener('click', onTaskListClick);
    $('#task-list').addEventListener('change', onTaskListChange);
    $('#reminder-bar').addEventListener('click', async (e) => {
      if (e.target.id === 'btn-notify-perm') {
        const p = await Notification.requestPermission();
        toast(p === 'granted' ? '🔔 通知を許可しました' : '通知は許可されませんでした', p === 'granted' ? 'success' : 'warn');
        renderReminderBar();
        return;
      }
      const it = e.target.closest('.soon-item');
      if (it) { const t = findTask(it.dataset.id); if (t) openDetail(t); }
    });

    // タスクモーダル
    $('#task-form').onsubmit = onSaveTask;
    $('#tm-vis').onchange = updateVisLabel;
    $('#tm-members').addEventListener('change', () => {
      if (readPicker($('#tm-members')).length && !$('#tm-vis').checked) $('#tm-vis').checked = true;
      updateVisLabel();
    });
    $('#tm-delete').onclick = () => { if (state.editing) deleteTask(findTask(state.editing.taskId) || state.editing); };
    $('#tm-file').onchange = (e) => {
      if (state.editing && e.target.files.length) {
        uploadFiles(state.editing.taskId, Array.from(e.target.files));
        e.target.value = '';
      }
    };
    $('#tm-attach-list').addEventListener('click', (e) => {
      const b = e.target.closest('[data-remove-att]');
      if (b) removeAttachment(b.dataset.removeAtt);
    });
    $('#tm-allday').onchange = (e) => {
      if (e.target.checked && !$('#tm-start').value) $('#tm-start').value = dateKey(new Date()) + 'T00:00';
    };

    // 詳細・共有
    $('#dt-actions').addEventListener('click', onDetailAction);
    $('#sh-native').onclick = nativeShare;
    $('#sh-copy-url').onclick = () => copyText(shareUrl(state.shareTask));
    $('#sh-copy-all').onclick = () => copyText(shareText(state.shareTask));

    // カレンダー
    $('#cal-prev').onclick = () => { state.calMonth = new Date(state.calMonth.getFullYear(), state.calMonth.getMonth() - 1, 1); renderCalendar(); };
    $('#cal-next').onclick = () => { state.calMonth = new Date(state.calMonth.getFullYear(), state.calMonth.getMonth() + 1, 1); renderCalendar(); };
    $('#cal-today').onclick = () => { state.calMonth = new Date(); renderCalendar(); };
    $('#cal-grid').addEventListener('click', onCalendarClick);

    // 年間予定表・Excel
    $('#year-prev').onclick = () => { state.year--; renderYear(); };
    $('#year-next').onclick = () => { state.year++; renderYear(); };
    $('#year-this').onclick = () => { state.year = new Date().getFullYear(); renderYear(); };
    $('#year-range').onchange = renderYear;
    $$('[data-yjump]').forEach((b) => { b.onclick = () => yearJump(b.dataset.yjump); });
    $('#panel-year').addEventListener('click', onYearClick);
    $('#btn-excel-export').onclick = exportExcel;
    $('#btn-excel-import').onclick = () => $('#excel-file').click();
    $('#excel-file').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; importExcel(f); };
    $('#import-run').onclick = runImport;

    // Googleカレンダー連携
    $$('[data-open-gcal]').forEach((b) => { b.onclick = openGcal; });
    $('#gc-connect').onclick = gcalConnect;
    $('#gc-import').onclick = gcalImport;
    $('#gc-export').onclick = gcalExport;
    $('#ics-export').onclick = icsExport;
    $('#ics-import').onclick = () => $('#ics-file').click();
    $('#ics-file').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; icsImport(f); };

    // 公開管理
    $('#sharing-filter').onchange = renderSharing;
    $('#sharing-member-filter').onchange = renderSharing;
    $('#sharing-list').addEventListener('change', onSharingChange);
    $('#sharing-list').addEventListener('click', onSharingClick);

    // AI
    fillModeSelect($('#ai-mode'));
    fillThinkingSelect($('#ai-thinking'));
    $('#ai-mode').value = state.settings.mode;
    $('#ai-thinking').value = state.settings.thinking;
    $('#ai-mode').onchange = (e) => { const s = loadSettings(); s.mode = e.target.value; saveSettings(s); };
    $('#ai-thinking').onchange = (e) => { const s = loadSettings(); s.thinking = e.target.value; saveSettings(s); };
    $('#ai-organize').onclick = aiOrganize;
    $('#ai-suggest').onclick = aiSuggest;
    $('#ai-summary').onclick = aiSummary;
    $('#ai-ask').onclick = aiAsk;
    $('#ai-speak').onclick = () => speak(state.lastAiText);
    $('#ai-copy').onclick = () => copyText(state.lastAiText);
    $('#ai-candidates').addEventListener('click', (e) => {
      if (e.target.id === 'ai-register') { registerCandidates(); return; }
      const ed = e.target.closest('[data-cedit]');
      if (ed) { e.preventDefault(); openTaskModal(null, state.aiCandidates[Number(ed.dataset.cedit)]); }
    });

    // Earth Studio
    $('#es-geocode').onclick = geocodeEarth;
    $('#es-places').oninput = () => { state.earthPoints = []; };
    $('#es-ai').onclick = aiEarthSuggest;
    $('#es-download-esp').onclick = () => downloadEarth('esp');
    $('#es-download-json').onclick = () => downloadEarth('json');

    // 設定
    fillModeSelect($('#st-mode'));
    fillThinkingSelect($('#st-thinking'));
    $('#st-tts-voice').innerHTML = ((CFG.TTS || {}).voices || [{ id: 'Kore', label: 'Kore' }])
      .map((v) => `<option value="${esc(v.id)}">${esc(v.label)}</option>`).join('');
    $('#st-save').onclick = onSaveSettings;
    $('#st-reset').onclick = onResetSettings;
    $('#st-test-gas').onclick = testGas;
    $('#st-test-keys').onclick = testKeys;
    $('#st-test-tts').onclick = testTts;

    // ガイド
    $$('.guide-tab').forEach((b) => { b.onclick = () => showGuideTab(b.dataset.g); });

    // 読み上げ停止
    $('#speak-stop').onclick = stopSpeaking;

    // 共有リンク（ハッシュ）
    window.addEventListener('hashchange', () => {
      const id = readHashTask();
      if (!id) return;
      if (state.user && !state.user.mustChangePassword) {
        history.replaceState(null, '', location.pathname + location.search);
        openTaskById(id);
      } else {
        state.pendingTaskId = id;
        showView(state.token ? 'changepw' : 'auth');
      }
    });
  }

  function readHashTask() {
    const m = /[#&]task=([^&]+)/.exec(location.hash);
    return m ? decodeURIComponent(m[1]) : null;
  }

  /* ============================================================
   *  起動
   * ============================================================ */
  async function boot() {
    if (!state.settings.gasUrl) {
      showView('auth');
      toast('アプリの準備がまだ完了していません。管理者の方は config.js の GAS_URL を設定してください（⚙️設定からも一時的に登録できます）。', 'warn', 9000);
      return;
    }
    if (!state.token) { showView('auth'); return; }
    try {
      const r = await api('me', {}, { loadingText: 'ログイン状態を確認中…' });
      setSession(state.token, r.user);
      if (r.user.mustChangePassword) showView('changepw');
      else await enterMain();
    } catch (err) {
      showView('auth');
      if (err.code !== 'AUTH_REQUIRED') toast(err.message, 'error', 6000);
    }
  }

  /** 家族は設定不要モード：⚙️ボタンの表示制御（GAS_URL未設定時のみ自動表示） */
  function applySettingsVisibility() {
    const needSetup = !state.settings.gasUrl;
    $('#btn-settings').hidden = !(CFG.SHOW_SETTINGS_BUTTON || needSetup);
  }

  function init() {
    const ver = CFG.VERSION || 'v1.5.0';
    $('#app-version').textContent = ver;
    $('#footer-version').textContent = ver;
    if (CFG.APP_NAME) { $('#app-name').textContent = CFG.APP_NAME; document.title = CFG.APP_NAME; }
    state.pendingTaskId = readHashTask();
    bindEvents();
    applySettingsVisibility();
    boot();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
