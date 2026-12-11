/**
 * 同步計時器（多場次共用版）— Google Apps Script 後台
 * 網站：https://chungchih-tools.github.io/sync-timer/
 * 部署：部署 → 管理部署作業 → 編輯（鉛筆）→ 版本選「新版本」→ 部署（網址維持不變）
 *       執行身分：我　／　誰可以存取：所有人
 * 第一次部署（新增部署作業）時，把 /exec 結尾的網址貼到 index.html 的 CONFIG.GAS_URL。
 *
 * 場次：在網頁首頁按「建立新場次」產生，代號為 6 碼小寫英數（例如 k7m2qa），
 *       附一組控制金鑰；只有帶著金鑰的「控制連結」能操作，其他連結只能看。
 * 場次超過 KEEP_DAYS 天沒有使用，會在有人建立新場次時自動清除。
 */

const VER = 3;                   // 後台版本（網頁用來判斷 Code.gs 是否已更新）
const CACHE_SEC = 21600;         // 快取最多 6 小時（同時也存一份在指令碼屬性）
const KEEP_DAYS = 60;            // 新場次多久沒用會被清除
const CHUNK = 2500;              // 每段儲存的字數（指令碼屬性每個值上限 9KB，中文 1 字 3 bytes）
const LEGACY_RE = /(?!)/;        // 本站不開放免金鑰的舊場次（A、B…）；此規則永遠不成立
const ID_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';   // 不含容易看錯的 i l o 0 1

/* 讀取狀態（所有螢幕每秒呼叫） */
function doGet(e) {
  const p = (e && e.parameter) || {};
  const room = cleanRoom_(p.room);
  const legacy = isLegacy_(room);
  const key = legacy ? '' : getKey_(room);
  const res = { ok: true, ver: VER, now: Date.now(), room: room, exists: legacy || !!key, locked: !legacy };
  if (res.exists) res.state = load_(room);
  if (!legacy && key && p.key) res.keyOk = String(p.key) === key;
  return json_(res);
}

/* 送出指令（計時人員控制台呼叫） */
function doPost(e) {
  let body = {};
  try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}'); }
  catch (err) { return json_({ ok: false, ver: VER, error: 'bad json', now: Date.now() }); }
  const c = body.c || {};

  if (c.cmd === 'create') return json_(create_(c));

  const room = cleanRoom_(body.room);
  if (!isLegacy_(room)) {
    const key = getKey_(room);
    if (!key) return json_({ ok: false, ver: VER, error: 'notfound', now: Date.now() });
    if (String(body.key || '') !== key) return json_({ ok: false, ver: VER, error: 'forbidden', now: Date.now(), state: load_(room) });
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(8000);
  try {
    if (c.cmd === 'delete') {
      if (isLegacy_(room)) return json_({ ok: false, ver: VER, error: 'legacy', now: Date.now() });
      removeRoom_(PropertiesService.getScriptProperties(), null, room);
      return json_({ ok: true, ver: VER, deleted: true, now: Date.now() });
    }
    const s = applyCmd(load_(room), c, Date.now());
    save_(room, s);
    return json_({ ok: true, ver: VER, now: Date.now(), state: s });
  } finally {
    lock.releaseLock();
  }
}

/* ---------- 建立新場次 ---------- */
function create_(c) {
  const lock = LockService.getScriptLock();
  lock.waitLock(8000);
  try {
    const props = PropertiesService.getScriptProperties();
    try { cleanup_(props); } catch (e) { /* 清除失敗不影響建立 */ }
    let room = '';
    for (let i = 0; i < 20 && !room; i++) {
      const id = randomId_(6);
      if (!props.getProperty('k_' + id)) room = id;
    }
    if (!room) return { ok: false, ver: VER, error: 'busy', now: Date.now() };
    const key = randomId_(16);
    const now = Date.now();
    const s = blank_();
    s.meta = cleanMeta(c.meta) || { title: '同步計時器', subtitle: '' };
    s.agenda = cleanAgenda(c.agenda);
    if (c.rules) s.rules = cleanRules(c.rules);
    const first = s.agenda && s.agenda[0];
    s.dur = s.left = clampSec(((first && first.min > 0) ? first.min : 10) * 60);
    s.rev = 1; s.createdAt = s.updatedAt = now;
    try {
      props.setProperty('k_' + room, key);
      save_(room, s, true);
    } catch (e) {
      removeRoom_(props, null, room);
      return { ok: false, ver: VER, error: 'full', now: Date.now() };
    }
    CacheService.getScriptCache().put('k_' + room, key, CACHE_SEC);
    return { ok: true, ver: VER, now: now, room: room, key: key, state: s };
  } finally {
    lock.releaseLock();
  }
}

/* 清除超過 KEEP_DAYS 天沒用的新場次（舊場次 A、B… 不動） */
function cleanup_(props) {
  const all = props.getProperties();
  const cutoff = Date.now() - KEEP_DAYS * 864e5;
  Object.keys(all).forEach(function (k) {
    if (k.indexOf('k_') !== 0) return;
    const room = k.slice(2);
    let s = null;
    try { s = JSON.parse(readTxt_(function (n) { return all[n] || null; }, 's_' + room)); } catch (e) { s = null; }
    const t = s ? (s.updatedAt || s.createdAt || 0) : 0;
    if (t < cutoff) removeRoom_(props, all, room);
  });
}
function removeRoom_(props, all, room) {
  all = all || props.getProperties();
  const k = 's_' + room;
  Object.keys(all).forEach(function (n) { if (n === k || n.indexOf(k + '#') === 0) props.deleteProperty(n); });
  props.deleteProperty('k_' + room);
  const cache = CacheService.getScriptCache();
  cache.remove(k);
  cache.put('k_' + room, '-', CACHE_SEC);
}

/* ---------- 管理者工具（在 Apps Script 編輯器選函式按「執行」） ---------- */
/* 列出目前所有場次（結果看「執行記錄」） */
function listRooms() {
  const all = PropertiesService.getScriptProperties().getProperties();
  const rooms = Object.keys(all).filter(function (k) { return /^s_[^#]+$/.test(k); }).map(function (k) { return k.slice(2); });
  let bytes = 0;
  Object.keys(all).forEach(function (k) { bytes += k.length + Utilities.newBlob(all[k]).getBytes().length; });
  rooms.forEach(function (room) {
    let s = {};
    try { s = JSON.parse(readTxt_(function (n) { return all[n] || null; }, 's_' + room)); } catch (e) {}
    Logger.log('%s｜%s｜%s｜最後使用 %s', room, isLegacy_(room) ? '舊場次' : '新場次',
      (s.meta && s.meta.title) || '', s.updatedAt ? new Date(s.updatedAt).toLocaleString('zh-TW') : '—');
  });
  Logger.log('共 %s 個場次，已用儲存空間約 %s KB（上限 500 KB）', rooms.length, Math.round(bytes / 1024));
}
/* 小心：清空「所有人」的所有場次（含同事建立的），只在要整個重來時使用 */
function resetAllRooms_DANGER() {
  const props = PropertiesService.getScriptProperties();
  const all = props.getProperties();
  props.deleteAllProperties();
  const cache = CacheService.getScriptCache();
  Object.keys(all).forEach(function (k) { if (/^[sk]_[^#]+$/.test(k)) cache.remove(k); });
}

/* ---------- 儲存 ---------- */
function blank_() {
  return { rev: 0, idx: 0, dur: 600, status: 'idle', left: 600, endAt: 0, msg: '', msgAt: 0, agenda: null };
}
function readTxt_(get, k) {
  const head = get(k);
  if (!head || head.charAt(0) !== '@') return head;
  const n = Number(head.slice(1)) || 0;
  let txt = '';
  for (let i = 0; i < n; i++) { const part = get(k + '#' + i); if (part === null) return null; txt += part; }
  return txt;
}
function load_(room) {
  const k = 's_' + room;
  const cache = CacheService.getScriptCache();
  let txt = cache.get(k);
  if (!txt) {
    const props = PropertiesService.getScriptProperties();
    txt = readTxt_(function (n) { return props.getProperty(n); }, k);
    if (txt) cache.put(k, txt, CACHE_SEC);
  }
  try { return txt ? JSON.parse(txt) : blank_(); } catch (e) { return blank_(); }
}
/* 分段存進指令碼屬性，議程再長也不會只存在快取裡；strict＝存不進去時丟出錯誤 */
function save_(room, s, strict) {
  const k = 's_' + room, txt = JSON.stringify(s);
  CacheService.getScriptCache().put(k, txt, CACHE_SEC);
  const props = PropertiesService.getScriptProperties();
  try {
    const oldHead = props.getProperty(k);
    const oldN = oldHead && oldHead.charAt(0) === '@' ? Number(oldHead.slice(1)) || 0 : 0;
    const obj = {};
    let n = 0;
    if (txt.length <= CHUNK) obj[k] = txt;
    else {
      for (let i = 0; i < txt.length; i += CHUNK) obj[k + '#' + (n++)] = txt.slice(i, i + CHUNK);
      obj[k] = '@' + n;
    }
    props.setProperties(obj);
    for (let i = n; i < oldN; i++) props.deleteProperty(k + '#' + i);
  } catch (e) {
    if (strict) throw e;   /* 一般操作時存不進去就只留在快取（6 小時） */
  }
}
function getKey_(room) {
  const cache = CacheService.getScriptCache();
  let k = cache.get('k_' + room);
  if (k === null) {
    k = PropertiesService.getScriptProperties().getProperty('k_' + room) || '';
    cache.put('k_' + room, k || '-', CACHE_SEC);
  }
  return k === '-' ? '' : k;
}
function randomId_(len) {
  let s = '';
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, Utilities.getUuid() + Math.random() + Date.now());
  for (let i = 0; i < len; i++) s += ID_CHARS.charAt(((bytes[i] % 256) + 256) % ID_CHARS.length);
  return s;
}
function isLegacy_(room) { return LEGACY_RE.test(room); }
function cleanRoom_(r) { return (String(r || 'B').replace(/[^\w-]/g, '').slice(0, 20)) || 'B'; }
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

/* ---------- 計時邏輯（與 index.html 相同，修改時兩邊一起改） ---------- */
function clampSec(v) { v = Math.round(Number(v) || 600); return Math.min(6 * 3600, Math.max(1, v)); }
function cleanAgenda(a) {
  if (!Array.isArray(a) || !a.length) return null;
  return a.slice(0, 60).map(function (it) {
    return { time: String(it.time || '').slice(0, 20), title: String(it.title || '').slice(0, 80),
             who: String(it.who || '').slice(0, 60), min: Math.min(600, Math.max(0, Number(it.min) || 0)) };
  });
}
function cleanMeta(m) {
  if (!m || typeof m !== 'object') return null;
  const title = String(m.title || '').trim().slice(0, 40);
  return title ? { title: title, subtitle: String(m.subtitle || '').trim().slice(0, 60) } : null;
}
function cleanRules(r) {
  if (!r || typeof r !== 'object') return null;
  var sec = function (v) { v = Math.round(Number(v) || 0); return Math.min(3600, Math.max(0, v)); };
  return {
    yellowAt: sec(r.yellowAt), orangeAt: sec(r.orangeAt),
    mode: ['bell', 'sign', 'none'].indexOf(r.mode) >= 0 ? r.mode : 'bell',
    bells: [0, 1, 2].map(function (i) { return Math.min(9, Math.max(0, Math.round(Number((r.bells || [])[i]) || 0))); }),
    signs: [0, 1, 2].map(function (i) { return String((r.signs || [])[i] || '').slice(0, 20); }),
    best: r.best !== false,
    count: r.count === 'up' ? 'up' : 'down'
  };
}
function applyCmd(s, c, now) {
  s = JSON.parse(JSON.stringify(s));
  if (!s.rev && Number(c.initSec) > 0) { s.dur = s.left = clampSec(c.initSec); }
  var rem = s.status === 'running' ? (s.endAt - now) / 1000 : s.left;
  switch (c.cmd) {
    case 'start':   if (s.status !== 'running') { s.endAt = now + s.left * 1000; s.status = 'running'; } break;
    case 'pause':   if (s.status === 'running') { s.left = rem; s.status = 'paused'; } break;
    case 'reset':   s.status = 'idle'; s.left = s.dur; s.endAt = 0; break;
    case 'restart': s.status = 'running'; s.left = s.dur; s.endAt = now + s.dur * 1000; break;
    case 'adjust': {
      var d = Number(c.sec) || 0;
      if (s.status === 'running') s.endAt += d * 1000; else s.left += d;
      s.dur = Math.max(1, s.dur + d);
      break;
    }
    case 'goto':    s.idx = Math.max(0, Math.floor(Number(c.idx) || 0)); s.dur = s.left = clampSec(c.sec); s.status = 'idle'; s.endAt = 0; break;
    case 'setdur':  s.dur = s.left = clampSec(c.sec); s.status = 'idle'; s.endAt = 0; break;
    case 'msg':     s.msg = String(c.text || '').slice(0, 80); s.msgAt = now; break;
    case 'agenda':  s.agenda = cleanAgenda(c.agenda); if (s.agenda && s.idx >= s.agenda.length) s.idx = s.agenda.length - 1; break;
    case 'rules':   s.rules = cleanRules(c.rules); break;
    case 'meta':    s.meta = cleanMeta(c.meta); break;
    default: return s;
  }
  s.rev = (s.rev || 0) + 1; s.updatedAt = now;
  return s;
}
