/**
 * ============================================================
 *  タスクスケジューラ  Google Apps Script バックエンド (Code.gs)
 *  Version : 1.4.0
 *  役割    : 会員登録 / 仮パスワード発行 / 初回パスワード変更強制 /
 *            パスワード再発行 / 権限付きタスクCRUD / 限定公開 /
 *            Google Drive 添付 / ジオコーディング（Earth Studio用） /
 *            Gemini API 中継（スクリプトプロパティのキーで3段階フォールバック）
 * ------------------------------------------------------------
 *  初回のみ：エディタで setup() を実行 → 承認 → ウェブアプリとしてデプロイ
 *  （実行ユーザー：自分 / アクセスできるユーザー：全員）
 * ============================================================
 */

const APP_VERSION = '1.4.0';
const APP_NAME_DEFAULT = 'タスクスケジューラ';
const SESSION_DAYS = 30;            // ログイン保持日数
const MAX_FAILED_LOGIN = 5;         // 連続失敗でロック
const LOCK_MINUTES = 15;            // ロック時間（分）
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // 添付上限 20MB
const HASH_ROUNDS = 300;            // パスワードハッシュのストレッチ回数
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';
const GEMINI_RATE_PER_MIN = 40;     // 1会員あたり1分間のAI呼び出し上限（キー保護）

const HEADERS = {
  Users: ['userId', 'email', 'nickname', 'salt', 'passwordHash', 'mustChangePassword',
    'createdAt', 'lastLoginAt', 'failedCount', 'lockedUntil', 'status', 'agreedAt'],
  Sessions: ['token', 'userId', 'createdAt', 'expiresAt'],
  Tasks: ['taskId', 'ownerId', 'title', 'description', 'startAt', 'endAt', 'allDay',
    'location', 'reminderMinutes', 'done', 'visibility', 'sharedWith', 'attachments',
    'createdAt', 'updatedAt'],
  Logs: ['at', 'userId', 'action', 'detail']
};

/* ============================================================
 *  セットアップ（初回に1回だけ手動実行）
 * ============================================================ */
function setup() {
  const props = PropertiesService.getScriptProperties();
  let ss = null;
  const ssId = props.getProperty('SPREADSHEET_ID');
  if (ssId) {
    ss = SpreadsheetApp.openById(ssId);
  } else {
    ss = SpreadsheetApp.getActiveSpreadsheet() || SpreadsheetApp.create('タスクスケジューラDB');
    props.setProperty('SPREADSHEET_ID', ss.getId());
  }

  Object.keys(HEADERS).forEach(function (name) {
    let sh = ss.getSheetByName(name);
    if (!sh) sh = ss.insertSheet(name);
    const h = HEADERS[name];
    sh.getRange(1, 1, sh.getMaxRows(), h.length).setNumberFormat('@'); // 自動変換防止
    sh.getRange(1, 1, 1, h.length).setValues([h]).setFontWeight('bold').setBackground('#e8eefc');
    sh.setFrozenRows(1);
  });

  // 空の初期シートを削除
  ['シート1', 'Sheet1'].forEach(function (n) {
    const def = ss.getSheetByName(n);
    if (def && ss.getSheets().length > 1 && def.getLastRow() === 0) ss.deleteSheet(def);
  });

  if (!props.getProperty('DRIVE_FOLDER_ID')) {
    const folder = DriveApp.createFolder('タスクスケジューラ_添付ファイル');
    props.setProperty('DRIVE_FOLDER_ID', folder.getId());
  }
  const defaults = {
    APP_NAME: APP_NAME_DEFAULT,
    APP_URL: '',                          // 例: https://kenken6291.github.io/task-scheduler/
    SEND_MAIL: 'true',                    // 仮パスワードをメール送信する
    SHOW_TEMP_PASSWORD_ON_SCREEN: 'true', // 新規登録時のみ画面にも表示する
    GEMINI_API_KEYS: ''                   // 第1,第2,第3 の順にカンマ区切り
  };
  Object.keys(defaults).forEach(function (k) {
    if (props.getProperty(k) === null) props.setProperty(k, defaults[k]);
  });

  Logger.log('✅ セットアップ完了');
  Logger.log('スプレッドシート: ' + ss.getUrl());
  Logger.log('添付フォルダID: ' + props.getProperty('DRIVE_FOLDER_ID'));
  if (!geminiKeys_().length) Logger.log('⚠️ スクリプトプロパティ GEMINI_API_KEYS にGeminiのAPIキーを設定してください（カンマ区切りで最大3本）。');
  Logger.log('次に「デプロイ」→「新しいデプロイ」→ 種類「ウェブアプリ」で公開してください。');
}

/* ============================================================
 *  Web エントリポイント
 * ============================================================ */
function doGet() {
  return json_({
    ok: true, app: prop_('APP_NAME') || APP_NAME_DEFAULT, version: APP_VERSION,
    message: 'タスクスケジューラAPIは稼働中です（アプリからはPOSTで利用します）'
  });
}

function doPost(e) {
  let req;
  try {
    req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json_({ ok: false, error: 'リクエスト形式が不正です。', code: 'BAD_REQUEST' });
  }
  const action = String(req.action || '');
  const payload = req.payload || {};
  try {
    if (Object.prototype.hasOwnProperty.call(PUBLIC_ACTIONS, action)) {
      return json_(Object.assign({ ok: true }, PUBLIC_ACTIONS[action](payload)));
    }
    if (Object.prototype.hasOwnProperty.call(PRIVATE_ACTIONS, action)) {
      const user = authenticate_(req.token, action);
      return json_(Object.assign({ ok: true }, PRIVATE_ACTIONS[action](payload, user)));
    }
    throw appError_('不明な操作です: ' + action, 'UNKNOWN_ACTION');
  } catch (err) {
    if (!err.userMessage) console.error(err && err.stack ? err.stack : err);
    return json_({
      ok: false,
      error: err.userMessage || ('サーバーエラーが発生しました: ' + (err && err.message)),
      code: err.code || 'SERVER_ERROR',
      status: err.status,   // Gemini APIのHTTPステータス（該当時のみ）
      detail: err.detail    // Gemini APIのエラー本文（該当時のみ）
    });
  }
}

const PUBLIC_ACTIONS = {
  ping: function () { return { version: APP_VERSION, time: nowIso_() }; },
  register: register_,
  login: login_,
  forgotPassword: forgotPassword_
};

const PRIVATE_ACTIONS = {
  me: function (p, user) { return { user: publicUser_(user) }; },
  logout: logout_,
  changePassword: changePassword_,
  listMembers: listMembers_,
  listTasks: listTasks_,
  getTask: getTask_,
  saveTask: saveTask_,
  importTasks: importTasks_,
  deleteTask: deleteTask_,
  toggleDone: toggleDone_,
  updateSharing: updateSharing_,
  uploadFile: uploadFile_,
  removeAttachment: removeAttachment_,
  geocode: geocode_,
  gemini: gemini_,
  geminiStatus: geminiStatus_,
  listModels: listModels_
};

/* ============================================================
 *  認証
 * ============================================================ */
function register_(p) {
  const email = normEmail_(p.email);
  const nickname = String(p.nickname || '').trim();
  const ag = p.agreements || {};
  const required = ['notice', 'disclaimer', 'selfResponsibility', 'disputes'];
  if (!required.every(function (k) { return ag[k] === true; })) {
    throw appError_('すべての規約・注意事項に同意してください。', 'AGREEMENT_REQUIRED');
  }
  if (!isEmail_(email)) throw appError_('メールアドレスの形式が正しくありません。');
  if (!nickname || nickname.length > 20) throw appError_('ニックネームは1〜20文字で入力してください。');

  return withLock_(function () {
    if (findUserByEmail_(email)) {
      throw appError_('このメールアドレスは既に登録されています。パスワードを忘れた場合は「パスワードを忘れた方」から再発行してください。', 'DUPLICATE');
    }
    const temp = generateTempPassword_();
    const salt = Utilities.getUuid();
    const now = nowIso_();
    const user = {
      userId: 'U' + shortId_(), email: email, nickname: nickname, salt: salt,
      passwordHash: hashPassword_(temp, salt), mustChangePassword: '1',
      createdAt: now, lastLoginAt: '', failedCount: '0', lockedUntil: '',
      status: 'active', agreedAt: now
    };
    appendObj_('Users', user);
    const mailed = sendTempPasswordMail_(email, nickname, temp, 'register');
    log_(user.userId, 'register', email);
    const show = prop_('SHOW_TEMP_PASSWORD_ON_SCREEN') !== 'false';
    return {
      message: '会員登録が完了しました。' + (mailed ? '仮パスワードをメールで送信しました。' : '') +
        '仮パスワードでログインし、新しいパスワードを設定してください。',
      tempPassword: show ? temp : undefined,
      mailed: mailed
    };
  });
}

function login_(p) {
  const email = normEmail_(p.email);
  const password = String(p.password || '');
  if (!email || !password) throw appError_('メールアドレスとパスワードを入力してください。');

  return withLock_(function () {
    const generic = 'メールアドレスまたはパスワードが正しくありません。';
    const user = findUserByEmail_(email);
    if (!user || user.status !== 'active') throw appError_(generic, 'LOGIN_FAILED');

    if (user.lockedUntil && new Date(user.lockedUntil).getTime() > Date.now()) {
      throw appError_('ログイン失敗が続いたため一時的にロックしています。' + LOCK_MINUTES + '分ほど待ってから再度お試しください。', 'LOCKED');
    }
    if (hashPassword_(password, user.salt) !== user.passwordHash) {
      const fc = Number(user.failedCount || 0) + 1;
      let msg = generic;
      if (fc >= MAX_FAILED_LOGIN) {
        user.lockedUntil = new Date(Date.now() + LOCK_MINUTES * 60000).toISOString();
        user.failedCount = '0';
        msg = 'ログインに' + MAX_FAILED_LOGIN + '回失敗したため、' + LOCK_MINUTES + '分間ロックしました。';
      } else {
        user.failedCount = String(fc);
        msg += '（あと' + (MAX_FAILED_LOGIN - fc) + '回失敗するとロックされます）';
      }
      updateObj_('Users', user._row, user);
      throw appError_(msg, 'LOGIN_FAILED');
    }

    user.failedCount = '0';
    user.lockedUntil = '';
    user.lastLoginAt = nowIso_();
    updateObj_('Users', user._row, user);

    cleanupSessions_();
    const token = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
    appendObj_('Sessions', {
      token: token, userId: user.userId, createdAt: nowIso_(),
      expiresAt: new Date(Date.now() + SESSION_DAYS * 86400000).toISOString()
    });
    log_(user.userId, 'login', '');
    return { token: token, user: publicUser_(user) };
  });
}

function forgotPassword_(p) {
  const email = normEmail_(p.email);
  if (!isEmail_(email)) throw appError_('メールアドレスの形式が正しくありません。');
  const mailEnabled = prop_('SEND_MAIL') !== 'false';
  withLock_(function () {
    const user = findUserByEmail_(email);
    if (!user || user.status !== 'active') return;
    const temp = generateTempPassword_();
    user.salt = Utilities.getUuid();
    user.passwordHash = hashPassword_(temp, user.salt);
    user.mustChangePassword = '1';
    user.failedCount = '0';
    user.lockedUntil = '';
    updateObj_('Users', user._row, user);
    deleteSessionsOfUser_(user.userId, null);
    sendTempPasswordMail_(email, user.nickname, temp, 'reset');
    log_(user.userId, 'forgotPassword', email);
  });
  // セキュリティのため、登録有無に関わらず同じ応答を返す（仮パスワードは画面に出さない）
  return {
    message: mailEnabled
      ? '登録済みのメールアドレスであれば、新しい仮パスワードを送信しました。メールをご確認ください（迷惑メールフォルダもご確認ください）。'
      : '現在メール送信が無効になっています。管理者に仮パスワードの再発行を依頼してください。',
    mailEnabled: mailEnabled
  };
}

function changePassword_(p, user) {
  const cur = String(p.currentPassword || '');
  const nw = String(p.newPassword || '');
  validatePassword_(nw);
  if (hashPassword_(cur, user.salt) !== user.passwordHash) {
    throw appError_('現在のパスワード（仮パスワード）が正しくありません。');
  }
  if (cur === nw) throw appError_('新しいパスワードは現在のパスワードと別のものにしてください。');
  return withLock_(function () {
    const fresh = findUserById_(user.userId);
    fresh.salt = Utilities.getUuid();
    fresh.passwordHash = hashPassword_(nw, fresh.salt);
    fresh.mustChangePassword = '0';
    updateObj_('Users', fresh._row, fresh);
    deleteSessionsOfUser_(user.userId, user._token); // 他端末のログインを無効化
    log_(user.userId, 'changePassword', '');
    return { message: 'パスワードを変更しました。', user: publicUser_(fresh) };
  });
}

function logout_(p, user) {
  withLock_(function () {
    const s = readAll_('Sessions').filter(function (x) { return x.token === user._token; });
    s.reverse().forEach(function (x) { deleteRow_('Sessions', x._row); });
  });
  return { message: 'ログアウトしました。' };
}

function authenticate_(token, action) {
  if (!token) throw appError_('ログインが必要です。', 'AUTH_REQUIRED');
  const s = readAll_('Sessions').find(function (x) { return x.token === String(token); });
  if (!s || new Date(s.expiresAt).getTime() < Date.now()) {
    throw appError_('ログインの有効期限が切れました。再度ログインしてください。', 'AUTH_REQUIRED');
  }
  const user = findUserById_(s.userId);
  if (!user || user.status !== 'active') throw appError_('アカウントが無効です。', 'AUTH_REQUIRED');
  if (user.mustChangePassword === '1' && ['changePassword', 'logout', 'me'].indexOf(action) < 0) {
    throw appError_('最初に新しいパスワードを設定してください。', 'MUST_CHANGE_PASSWORD');
  }
  user._token = String(token);
  return user;
}

function cleanupSessions_() {
  const now = Date.now();
  const expired = readAll_('Sessions').filter(function (x) { return new Date(x.expiresAt).getTime() < now; });
  expired.reverse().forEach(function (x) { deleteRow_('Sessions', x._row); });
}

function deleteSessionsOfUser_(userId, exceptToken) {
  const rows = readAll_('Sessions').filter(function (x) {
    return x.userId === userId && x.token !== exceptToken;
  });
  rows.reverse().forEach(function (x) { deleteRow_('Sessions', x._row); });
}

/* ============================================================
 *  会員一覧（公開相手の選択用）
 * ============================================================ */
function listMembers_(p, user) {
  const members = readAll_('Users')
    .filter(function (u) { return u.status === 'active' && u.userId !== user.userId; })
    .map(function (u) { return { userId: u.userId, nickname: u.nickname, emailMasked: maskEmail_(u.email) }; })
    .sort(function (a, b) { return a.nickname.localeCompare(b.nickname, 'ja'); });
  return { members: members };
}

/* ============================================================
 *  タスク CRUD（権限チェック付き）
 * ============================================================ */
function listTasks_(p, user) {
  const userMap = userMap_();
  const tasks = readAll_('Tasks')
    .filter(function (t) { return canView_(t, user); })
    .map(function (t) { return taskToClient_(t, user, userMap); });
  return { tasks: tasks };
}

function getTask_(p, user) {
  const t = findTask_(p.taskId);
  if (!t) throw appError_('タスクが見つかりません（削除された可能性があります）。', 'NOT_FOUND');
  if (!canView_(t, user)) {
    throw appError_('このタスクを閲覧する権限がありません。公開者に「公開相手」へ追加してもらってください。', 'FORBIDDEN');
  }
  return { task: taskToClient_(t, user, userMap_()) };
}

/** タスク入力の検証・整形（saveTask / importTasks 共通） */
function normalizeTaskInput_(t, user, userMap) {
  const title = String(t.title || '').trim();
  if (!title) throw appError_('タイトルを入力してください。');
  if (title.length > 200) throw appError_('タイトルは200文字以内にしてください。');
  const rem = (t.reminderMinutes === null || t.reminderMinutes === undefined || t.reminderMinutes === '')
    ? '' : String(Math.max(0, Math.min(10080, Number(t.reminderMinutes) || 0)));
  return {
    title: title,
    description: String(t.description || '').slice(0, 10000),
    startAt: validDate_(t.startAt),
    endAt: validDate_(t.endAt),
    allDay: t.allDay ? '1' : '0',
    location: String(t.location || '').slice(0, 500),
    reminderMinutes: rem,
    done: typeof t.done === 'boolean' ? (t.done ? '1' : '0') : undefined,
    visibility: t.visibility === 'shared' ? 'shared' : 'private', // 既定は非公開
    sharedWith: sanitizeShared_(t.sharedWith, user, userMap).join(',')
  };
}

function assignDefined_(target, src) {
  Object.keys(src).forEach(function (k) { if (src[k] !== undefined) target[k] = src[k]; });
  return target;
}

function saveTask_(p, user) {
  const t = p.task || {};
  return withLock_(function () {
    const userMap = userMap_();
    const f = normalizeTaskInput_(t, user, userMap);
    const now = nowIso_();
    if (t.taskId) {
      const ex = findTask_(t.taskId);
      if (!ex) throw appError_('タスクが見つかりません。', 'NOT_FOUND');
      if (ex.ownerId !== user.userId) throw appError_('このタスクを編集する権限がありません。', 'FORBIDDEN');
      assignDefined_(ex, f);
      ex.updatedAt = now;
      updateObj_('Tasks', ex._row, ex);
      return { task: taskToClient_(ex, user, userMap) };
    }
    const nt = assignDefined_({
      taskId: 'T' + shortId_(), ownerId: user.userId, attachments: '[]', createdAt: now, updatedAt: now
    }, f);
    nt.done = f.done || '0';
    appendObj_('Tasks', nt);
    return { task: taskToClient_(nt, user, userMap) };
  });
}

/** Excel取り込み：一括で新規作成・更新（自分のタスクのみ更新可能） */
function importTasks_(p, user) {
  const list = Array.isArray(p.tasks) ? p.tasks : [];
  if (!list.length) throw appError_('取り込むタスクがありません。');
  if (list.length > 300) throw appError_('一度に取り込めるのは300件までです。');
  return withLock_(function () {
    const userMap = userMap_();
    const byId = {};
    readAll_('Tasks').forEach(function (t) { byId[t.taskId] = t; });
    const now = nowIso_();
    const newRows = [];
    const errors = [];
    let updated = 0;
    list.forEach(function (t, i) {
      try {
        const f = normalizeTaskInput_(t, user, userMap);
        if (t.taskId) {
          const ex = byId[String(t.taskId)];
          if (!ex || ex.ownerId !== user.userId) { errors.push((i + 1) + '件目：編集権限がないためスキップ'); return; }
          assignDefined_(ex, f);
          ex.updatedAt = now;
          updateObj_('Tasks', ex._row, ex);
          updated++;
        } else {
          const nt = assignDefined_({ taskId: 'T' + shortId_(), ownerId: user.userId, attachments: '[]', createdAt: now, updatedAt: now }, f);
          nt.done = f.done || '0';
          newRows.push(nt);
        }
      } catch (e) {
        errors.push((i + 1) + '件目「' + String(t.title || '').slice(0, 20) + '」：' + (e.userMessage || e.message));
      }
    });
    if (newRows.length) {
      const sh = getSheet_('Tasks');
      const h = HEADERS.Tasks;
      const r = sh.getLastRow() + 1;
      sh.getRange(r, 1, newRows.length, h.length).setNumberFormat('@')
        .setValues(newRows.map(function (o) { return h.map(function (k) { return toCell_(o[k]); }); }));
    }
    log_(user.userId, 'importTasks', 'created=' + newRows.length + ' updated=' + updated);
    return { created: newRows.length, updated: updated, errors: errors };
  });
}

function deleteTask_(p, user) {
  return withLock_(function () {
    const t = findTask_(p.taskId);
    if (!t) throw appError_('タスクが見つかりません。', 'NOT_FOUND');
    if (t.ownerId !== user.userId) throw appError_('このタスクを削除する権限がありません。', 'FORBIDDEN');
    parseJson_(t.attachments, []).forEach(function (a) {
      try { DriveApp.getFileById(a.fileId).setTrashed(true); } catch (e) { /* 既に無い場合は無視 */ }
    });
    deleteRow_('Tasks', t._row);
    return { message: '削除しました。', taskId: p.taskId };
  });
}

function toggleDone_(p, user) {
  return withLock_(function () {
    const t = findTask_(p.taskId);
    if (!t) throw appError_('タスクが見つかりません。', 'NOT_FOUND');
    if (t.ownerId !== user.userId) throw appError_('完了状態を変更できるのは作成者のみです。', 'FORBIDDEN');
    t.done = p.done ? '1' : '0';
    t.updatedAt = nowIso_();
    updateObj_('Tasks', t._row, t);
    return { task: taskToClient_(t, user, userMap_()) };
  });
}

function updateSharing_(p, user) {
  return withLock_(function () {
    const t = findTask_(p.taskId);
    if (!t) throw appError_('タスクが見つかりません。', 'NOT_FOUND');
    if (t.ownerId !== user.userId) throw appError_('公開設定を変更できるのは作成者のみです。', 'FORBIDDEN');
    const userMap = userMap_();
    t.visibility = p.visibility === 'shared' ? 'shared' : 'private';
    if (p.sharedWith !== undefined) t.sharedWith = sanitizeShared_(p.sharedWith, user, userMap).join(',');
    t.updatedAt = nowIso_();
    updateObj_('Tasks', t._row, t);
    return { task: taskToClient_(t, user, userMap) };
  });
}

/* ============================================================
 *  Google Drive 添付
 * ============================================================ */
function uploadFile_(p, user) {
  const t = findTask_(p.taskId);
  if (!t) throw appError_('タスクが見つかりません。', 'NOT_FOUND');
  if (t.ownerId !== user.userId) throw appError_('添付できるのはタスクの作成者のみです。', 'FORBIDDEN');

  const bytes = Utilities.base64Decode(String(p.base64 || ''));
  if (!bytes.length) throw appError_('ファイルが空です。');
  if (bytes.length > MAX_UPLOAD_BYTES) throw appError_('ファイルサイズが上限（20MB）を超えています。');

  const name = String(p.fileName || 'file').replace(/[\\\/:*?"<>|]/g, '_').slice(0, 120);
  const blob = Utilities.newBlob(bytes, p.mimeType || 'application/octet-stream', name);
  const file = getUploadFolder_(user).createFile(blob);
  file.setDescription('task:' + t.taskId + ' owner:' + user.userId);
  let shareOk = true;
  try {
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  } catch (e) {
    shareOk = false; // Google Workspace の組織設定で禁止されている場合など
  }

  return withLock_(function () {
    const fresh = findTask_(p.taskId);
    const atts = parseJson_(fresh.attachments, []);
    atts.push({
      fileId: file.getId(), name: name, mimeType: blob.getContentType(), size: bytes.length,
      url: file.getUrl(), uploadedAt: nowIso_(), kind: p.kind === 'tts' ? 'tts' : 'file'
    });
    fresh.attachments = JSON.stringify(atts);
    fresh.updatedAt = nowIso_();
    updateObj_('Tasks', fresh._row, fresh);
    return { attachments: atts, shareOk: shareOk };
  });
}

function removeAttachment_(p, user) {
  return withLock_(function () {
    const t = findTask_(p.taskId);
    if (!t) throw appError_('タスクが見つかりません。', 'NOT_FOUND');
    if (t.ownerId !== user.userId) throw appError_('添付を削除できるのは作成者のみです。', 'FORBIDDEN');
    const atts = parseJson_(t.attachments, []);
    const rest = atts.filter(function (a) { return a.fileId !== p.fileId; });
    if (rest.length === atts.length) throw appError_('添付ファイルが見つかりません。');
    try { DriveApp.getFileById(p.fileId).setTrashed(true); } catch (e) { /* ignore */ }
    t.attachments = JSON.stringify(rest);
    t.updatedAt = nowIso_();
    updateObj_('Tasks', t._row, t);
    return { attachments: rest };
  });
}

function getUploadFolder_(user) {
  const rootId = prop_('DRIVE_FOLDER_ID');
  if (!rootId) throw appError_('添付フォルダが未設定です。setup() を実行してください。', 'NOT_SETUP');
  const root = DriveApp.getFolderById(rootId);
  const it = root.getFoldersByName(user.userId);
  return it.hasNext() ? it.next() : root.createFolder(user.userId);
}

/* ============================================================
 *  ジオコーディング（Google Earth Studio 用の座標取得）
 * ============================================================ */
function geocode_(p) {
  const address = String(p.address || '').trim();
  if (!address) throw appError_('場所を入力してください。');
  const cache = CacheService.getScriptCache();
  const key = 'geo:' + Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, address, Utilities.Charset.UTF_8));
  const hit = cache.get(key);
  if (hit) return { place: JSON.parse(hit) };

  const res = Maps.newGeocoder().setLanguage('ja').setRegion('jp').geocode(address);
  if (!res || res.status !== 'OK' || !res.results || !res.results.length) {
    throw appError_('場所が見つかりませんでした: ' + address, 'GEOCODE_FAILED');
  }
  const r = res.results[0];
  const place = {
    address: address, formattedAddress: r.formatted_address,
    lat: r.geometry.location.lat, lng: r.geometry.location.lng
  };
  cache.put(key, JSON.stringify(place), 21600);
  return { place: place };
}

/* ============================================================
 *  Gemini API 中継（APIキーはスクリプトプロパティで管理）
 *   GEMINI_API_KEYS = 第1キー,第2キー,第3キー （カンマ区切り）
 *   ※ GEMINI_API_KEY_1 / _2 / _3 の個別指定にも対応
 *   429 / 401 / 403 / 5xx / 通信エラー時に次のキーへ自動切替
 * ============================================================ */
function geminiKeys_() {
  const labels = ['第1優先', '第2優先', '第3優先'];
  let list = String(prop_('GEMINI_API_KEYS') || '').split(/[,\s]+/).map(function (x) { return x.trim(); }).filter(String);
  if (!list.length) {
    list = ['GEMINI_API_KEY_1', 'GEMINI_API_KEY_2', 'GEMINI_API_KEY_3'].map(prop_).filter(function (x) { return !!x; });
  }
  return list.slice(0, 3).map(function (key, i) { return { label: labels[i], key: key }; });
}

function isKeyLevelError_(status, text) {
  if ([401, 403, 429, 500, 502, 503, 504].indexOf(status) >= 0) return true;
  return status === 400 && /API_KEY_INVALID|API key not valid|API key expired|PERMISSION_DENIED/i.test(text);
}

function geminiErrMsg_(text) {
  try { const j = JSON.parse(text); return (j.error && j.error.message) || String(text).slice(0, 200); }
  catch (e) { return String(text).slice(0, 200); }
}

function keyReason_(status) {
  if (status === 429) return '利用上限';
  if (status === 401 || status === 403 || status === 400) return '認証エラー';
  return 'サーバーエラー';
}

function validModel_(model) {
  model = String(model || '');
  if (!/^[A-Za-z0-9._\-]{3,80}$/.test(model)) throw appError_('モデル名が不正です: ' + model, 'BAD_MODEL');
  return model;
}

function rateLimit_(userId) {
  const cache = CacheService.getScriptCache();
  const key = 'rl:' + userId + ':' + Math.floor(Date.now() / 60000);
  const n = Number(cache.get(key) || 0) + 1;
  cache.put(key, String(n), 120);
  if (n > GEMINI_RATE_PER_MIN) throw appError_('AIの利用回数が多すぎます。1分ほど待ってから再度お試しください。', 'RATE_LIMIT');
}

function callGeminiWithKey_(model, key, payload) {
  return UrlFetchApp.fetch(GEMINI_BASE + encodeURIComponent(model) + ':generateContent', {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-goog-api-key': key },
    payload: payload,
    muteHttpExceptions: true
  });
}

function gemini_(p, user) {
  const model = validModel_(p.model);
  if (!p.body || typeof p.body !== 'object') throw appError_('リクエスト内容が不正です。', 'BAD_REQUEST');
  rateLimit_(user.userId);
  const keys = geminiKeys_();
  if (!keys.length) {
    throw appError_('Gemini APIキーが未設定です。管理者がスクリプトプロパティ GEMINI_API_KEYS を設定してください。', 'NO_GEMINI_KEY');
  }
  const payload = JSON.stringify(p.body);
  const switched = [];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    let res;
    try {
      res = callGeminiWithKey_(model, k.key, payload);
    } catch (e) {
      switched.push(k.label + ': 通信エラー');
      continue;
    }
    const status = res.getResponseCode();
    const text = res.getContentText();
    if (status >= 200 && status < 300) {
      return { data: JSON.parse(text), keySlot: k.label, switched: switched };
    }
    if (isKeyLevelError_(status, text)) {
      switched.push(k.label + ': ' + status + ' ' + keyReason_(status));
      continue;
    }
    // キーに関係ないエラー（モデル名・リクエスト内容など）はそのまま返す
    const err = appError_('Gemini APIエラー (' + status + ')：' + geminiErrMsg_(text), 'GEMINI_ERROR');
    err.status = status;
    err.detail = String(text).slice(0, 2000);
    throw err;
  }
  throw appError_('すべてのAPIキーで失敗しました。\n' + switched.join('\n'), 'GEMINI_ALL_FAILED');
}

/** 利用可能なモデル一覧（廃止モデルからの自動切替用。6時間キャッシュ） */
function listModels_(p, user) {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('gemini-models');
  if (hit) return { models: JSON.parse(hit) };
  const keys = geminiKeys_();
  for (let i = 0; i < keys.length; i++) {
    try {
      const res = UrlFetchApp.fetch(GEMINI_BASE.replace(/\/$/, '') + '?pageSize=1000', {
        method: 'get', headers: { 'x-goog-api-key': keys[i].key }, muteHttpExceptions: true
      });
      if (res.getResponseCode() !== 200) continue;
      const models = (JSON.parse(res.getContentText()).models || []).map(function (m) {
        return { name: String(m.name || '').replace(/^models\//, ''), methods: m.supportedGenerationMethods || [] };
      });
      cache.put('gemini-models', JSON.stringify(models), 21600);
      return { models: models };
    } catch (e) { /* 次のキーで再試行 */ }
  }
  return { models: [] };
}

/** 設定画面の「APIキー接続テスト」用：各キーの状態を返す（キー本体は返さない） */
function geminiStatus_(p, user) {
  const model = validModel_(p.model || 'gemini-3.8-flash');
  rateLimit_(user.userId);
  const keys = geminiKeys_();
  const payload = JSON.stringify({ contents: [{ parts: [{ text: 'OKとだけ返答して' }] }], generationConfig: { maxOutputTokens: 20 } });
  const results = keys.map(function (k) {
    try {
      const res = callGeminiWithKey_(model, k.key, payload);
      const status = res.getResponseCode();
      return {
        label: k.label, masked: '…' + k.key.slice(-4), ok: status >= 200 && status < 300,
        message: status >= 200 && status < 300 ? '利用できます' : status + ' ' + geminiErrMsg_(res.getContentText())
      };
    } catch (e) {
      return { label: k.label, masked: '…' + k.key.slice(-4), ok: false, message: '通信エラー' };
    }
  });
  return { results: results, model: model };
}

/** エディタから手動実行：キーの登録状況をログに表示 */
function adminCheckGeminiKeys() {
  const keys = geminiKeys_();
  if (!keys.length) { Logger.log('GEMINI_API_KEYS が未設定です'); return; }
  keys.forEach(function (k) {
    const res = callGeminiWithKey_('gemini-3.8-flash', k.key,
      JSON.stringify({ contents: [{ parts: [{ text: 'OK' }] }], generationConfig: { maxOutputTokens: 5 } }));
    Logger.log(k.label + '（…' + k.key.slice(-4) + '）: ' + res.getResponseCode());
  });
}

/* ============================================================
 *  タスク補助
 * ============================================================ */
function canView_(t, user) {
  if (t.ownerId === user.userId) return true;
  return t.visibility === 'shared' && splitIds_(t.sharedWith).indexOf(user.userId) >= 0;
}

function taskToClient_(t, viewer, userMap) {
  const isOwner = t.ownerId === viewer.userId;
  const shared = splitIds_(t.sharedWith);
  return {
    taskId: t.taskId, title: t.title, description: t.description,
    startAt: t.startAt, endAt: t.endAt, allDay: t.allDay === '1', location: t.location,
    reminderMinutes: t.reminderMinutes === '' ? null : Number(t.reminderMinutes),
    done: t.done === '1', visibility: t.visibility || 'private',
    attachments: parseJson_(t.attachments, []),
    createdAt: t.createdAt, updatedAt: t.updatedAt,
    isOwner: isOwner, ownerId: t.ownerId,
    ownerNickname: (userMap[t.ownerId] || {}).nickname || '不明',
    // 公開相手の一覧は作成者にだけ返す（他の閲覧者には件数のみ）
    sharedWith: isOwner ? shared.map(function (id) {
      return { userId: id, nickname: (userMap[id] || {}).nickname || '(退会済み)' };
    }) : [],
    sharedCount: shared.length
  };
}

function sanitizeShared_(list, user, userMap) {
  const ids = (Array.isArray(list) ? list : []).map(function (x) {
    return typeof x === 'object' && x ? String(x.userId || '') : String(x || '');
  });
  const out = [];
  ids.forEach(function (id) {
    if (id && id !== user.userId && userMap[id] && userMap[id].status === 'active' && out.indexOf(id) < 0) out.push(id);
  });
  return out;
}

function findTask_(taskId) {
  if (!taskId) return null;
  return readAll_('Tasks').find(function (t) { return t.taskId === String(taskId); }) || null;
}

function userMap_() {
  const m = {};
  readAll_('Users').forEach(function (u) { m[u.userId] = u; });
  return m;
}

function findUserByEmail_(email) {
  const e = normEmail_(email);
  return readAll_('Users').find(function (u) { return u.email === e; }) || null;
}

function findUserById_(id) {
  return readAll_('Users').find(function (u) { return u.userId === String(id); }) || null;
}

function publicUser_(u) {
  return { userId: u.userId, email: u.email, nickname: u.nickname, mustChangePassword: u.mustChangePassword === '1' };
}

/* ============================================================
 *  スプレッドシート操作
 * ============================================================ */
let SS_CACHE_ = null;
function getSs_() {
  if (SS_CACHE_) return SS_CACHE_;
  const id = prop_('SPREADSHEET_ID');
  if (!id) throw appError_('サーバーが未設定です。管理者がGASエディタで setup() を実行してください。', 'NOT_SETUP');
  SS_CACHE_ = SpreadsheetApp.openById(id);
  return SS_CACHE_;
}

function getSheet_(name) {
  const sh = getSs_().getSheetByName(name);
  if (!sh) throw appError_('シート「' + name + '」がありません。setup() を再実行してください。', 'NOT_SETUP');
  return sh;
}

function readAll_(name) {
  const sh = getSheet_(name);
  const headers = HEADERS[name];
  const last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, headers.length).getValues().map(function (r, i) {
    const o = { _row: i + 2 };
    headers.forEach(function (h, j) { o[h] = normalizeCell_(r[j]); });
    return o;
  });
}

function normalizeCell_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, Session.getScriptTimeZone(), "yyyy-MM-dd'T'HH:mm");
  if (v === null || v === undefined) return '';
  return String(v);
}

function toCell_(v) {
  let s = (v === null || v === undefined) ? '' : String(v);
  if (/^=/.test(s)) s = "'" + s; // 数式インジェクション対策
  return s;
}

function appendObj_(name, obj) {
  const sh = getSheet_(name);
  const headers = HEADERS[name];
  const r = sh.getLastRow() + 1;
  sh.getRange(r, 1, 1, headers.length).setNumberFormat('@')
    .setValues([headers.map(function (h) { return toCell_(obj[h]); })]);
  return r;
}

function updateObj_(name, rowNum, obj) {
  const headers = HEADERS[name];
  getSheet_(name).getRange(rowNum, 1, 1, headers.length).setNumberFormat('@')
    .setValues([headers.map(function (h) { return toCell_(obj[h]); })]);
}

function deleteRow_(name, rowNum) {
  getSheet_(name).deleteRow(rowNum);
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw appError_('混み合っています。少し待ってから再度お試しください。', 'BUSY');
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

/* ============================================================
 *  ユーティリティ
 * ============================================================ */
function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function appError_(msg, code) {
  const e = new Error(msg);
  e.userMessage = msg;
  e.code = code || 'APP_ERROR';
  return e;
}

function prop_(k) { return PropertiesService.getScriptProperties().getProperty(k); }
function nowIso_() { return new Date().toISOString(); }
function normEmail_(e) { return String(e || '').trim().toLowerCase(); }
function isEmail_(e) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e); }
function shortId_() { return Utilities.getUuid().replace(/-/g, '').slice(0, 16); }

function splitIds_(s) {
  return String(s || '').split(',').map(function (x) { return x.trim(); }).filter(String);
}

function parseJson_(s, d) {
  try { return s ? JSON.parse(s) : d; } catch (e) { return d; }
}

function validDate_(s) {
  s = String(s || '').trim();
  if (!s) return '';
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(s)) throw appError_('日時の形式が正しくありません: ' + s);
  return s;
}

function maskEmail_(email) {
  const parts = String(email).split('@');
  if (parts.length !== 2) return '***';
  const n = parts[0];
  return (n.length <= 2 ? n.charAt(0) + '*' : n.slice(0, 2) + '***') + '@' + parts[1];
}

function hashPassword_(password, salt) {
  let d = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + '::' + password, Utilities.Charset.UTF_8);
  for (let i = 0; i < HASH_ROUNDS; i++) {
    d = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, d);
  }
  return Utilities.base64Encode(d);
}

function validatePassword_(pw) {
  if (pw.length < 8 || pw.length > 64) throw appError_('パスワードは8〜64文字で設定してください。');
  if (!/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) throw appError_('パスワードは英字と数字を両方含めてください。');
}

function generateTempPassword_() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  for (let n = 0; n < 20; n++) {
    const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
      Utilities.getUuid() + ':' + Date.now() + ':' + Math.random());
    let pw = '';
    for (let i = 0; i < 10; i++) pw += chars.charAt((bytes[i] + 256) % chars.length);
    if (/[A-Za-z]/.test(pw) && /[0-9]/.test(pw)) return pw;
  }
  return 'Temp' + Math.floor(100000 + Math.random() * 900000);
}

function sendTempPasswordMail_(email, nickname, temp, kind) {
  if (prop_('SEND_MAIL') === 'false') return false;
  const appName = prop_('APP_NAME') || APP_NAME_DEFAULT;
  const url = prop_('APP_URL') || '';
  const lead = kind === 'reset'
    ? 'パスワード再発行のご依頼を受け付けました。'
    : appName + ' への会員登録ありがとうございます。';
  const body = [
    nickname + ' 様', '',
    lead, '',
    '仮パスワード： ' + temp, '',
    'この仮パスワードでログインすると、新しいパスワードの設定画面が表示されます。',
    '画面の案内に従って、ご自身で新しいパスワードを設定してください。',
    url ? ('アプリURL： ' + url) : '', '',
    '※このメールに心当たりがない場合は、破棄してください。',
    '―― ' + appName
  ].join('\n');
  try {
    MailApp.sendEmail({ to: email, subject: '【' + appName + '】仮パスワードのお知らせ', body: body });
    return true;
  } catch (e) {
    console.error('メール送信失敗: ' + e);
    return false;
  }
}

function log_(userId, action, detail) {
  try {
    appendObj_('Logs', { at: nowIso_(), userId: userId, action: action, detail: String(detail || '').slice(0, 500) });
  } catch (e) { /* ログ失敗は無視 */ }
}

/* ============================================================
 *  管理者用（GASエディタから手動実行）
 * ============================================================ */
/** メール送信できない環境用：指定メールの仮パスワードを再発行してログに表示 */
function adminResetPassword() {
  const email = 'ここに対象のメールアドレス';
  const user = findUserByEmail_(email);
  if (!user) { Logger.log('ユーザーが見つかりません: ' + email); return; }
  const temp = generateTempPassword_();
  user.salt = Utilities.getUuid();
  user.passwordHash = hashPassword_(temp, user.salt);
  user.mustChangePassword = '1';
  user.failedCount = '0';
  user.lockedUntil = '';
  updateObj_('Users', user._row, user);
  deleteSessionsOfUser_(user.userId, null);
  Logger.log(email + ' の仮パスワード: ' + temp);
}

/** 会員一覧をログに表示 */
function adminListUsers() {
  readAll_('Users').forEach(function (u) {
    Logger.log([u.userId, u.nickname, u.email, u.status, '初回変更待ち=' + u.mustChangePassword].join(' / '));
  });
}
