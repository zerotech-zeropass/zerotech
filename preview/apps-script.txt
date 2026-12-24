/**
 * ZeroPass backend (Google Apps Script) — replacement for the whole Code.gs.
 * Paste over everything in the editor, save, then Deploy > Manage deployments > Edit (pencil)
 * > Version: New version > Deploy.
 *
 * Script properties (Project Settings > Script properties > Add script property):
 *   GEMINI_API_KEY = مفتاح Gemini الجديد (تشغيل القراءة بالذكاء الاصطناعي)
 *   ACCESS_TOKEN   = أي كلمة سر طويلة تختارها (إغلاق قراءة السجل على أي شخص)
 *
 * v10 — writes need a session, approvals need the master.
 * `save` now refuses a write that carries no valid session, so the branch filter and the approval
 * flow are enforced here and not only in the page. An approval or rejection row is accepted only
 * from a master session; a cancellation only from the master or from the account that opened the
 * request. A transaction with an empty MAC or an empty serial is refused, unless the row is a
 * request row (طلب موافقة / موافقة / رفض / ملغي). `delete_record` is master-only. `created_by` is
 * written from the session, never from the request body.
 * صفحة قديمة على جهاز لسه ما حدّثش (طلب مفيهوش جلسة): مقبولة بالمفتاح ACCESS_TOKEN لمدة
 * 12 ساعة من أول تشغيل بعد النشر بس، عشان ما يحصلش إن جهاز في فرع يرفض الحفظ فجأة في نفس
 * اللحظة. بعد الـ 12 ساعة كل كتابة لازم جلسة. Nothing else changed.
 *
 * v9 — the employees tab.
 * New tab «الموظفين»: one row per employee, branch + name. `action=employees` (GET) returns the
 * list publicly, because the app needs it before it can record anything and it holds no secrets.
 * `action=save_employees` (POST) replaces the rows of one branch at a time, and is allowed for the
 * master or for a branch account writing its own branch only. Nothing else changed.
 *
 * v8 — scoped reads + serial in the duplicate check.
 * `login` now also returns a signed `session` token (30 days). A read that carries a valid session
 * gets back only the rows that account is allowed to see: master = every branch, manager = his own
 * branch, sales = only the transactions he recorded himself (employee_name = his account name).
 * A read without a valid session is refused, so the branch filter is no longer something the page
 * can skip. `check` now looks at the serial number as well as the MAC and the national ID.
 *
 * v5 — writes are open to the app, reads stay gated.
 * `save`, `delete_record` and `save_settings` no longer need the ACCESS_TOKEN: any signed-in
 * member of the app can record a transaction, delete one, or change the shared numbers, and it
 * lands on this sheet. Reads (`doGet`) still require the token.
 * Users now live here too («المستخدمين» tab) so a password changed on one device works on all of
 * them. `action=users` is public (it returns password hashes only, never passwords) and
 * `action=save_users` is authorised by the master's own username + password hash.
 *
 * v4 — shared settings.
 * The WhatsApp/support numbers and the branches list now live on the backend, in a small
 * tab called «الإعدادات» (key/value rows) inside the same spreadsheet, so one edit reaches
 * every device. doGet returns them as `settings`; doPost action `save_settings` writes them
 * and is refused unless the request carries the ACCESS_TOKEN.
 *
 * v3 — column mapping fix.
 * The script no longer assumes the sheet's header row matches HEADERS, and it never
 * rewrites that header row. Every call works out which column holds which field:
 *   1. by name (Arabic or English), using the alias list below, and
 *   2. by position (canonical HEADERS order) when the header row carries no usable names.
 * When two columns could serve one field, the one that actually holds data wins.
 * The response always uses the canonical field names the app reads
 * (branch_name, customer_name, mac_address, ...), whatever his header row says.
 */
var SHEET_TAB = '';   // '' = أول تبويب في الشيت
var HEADERS = ['id','branch_name','employee_name','customer_name','national_id','mac_address',
               'serial_number','device_model','device_time','security_status','status_note',
               'duplicate_confirm_note','created_at','created_by'];

// ===== الإعدادات المشتركة بين كل الأجهزة =====
// أرقام الواتساب وقائمة الفروع بتتخزن في تبويب صغير جوه نفس الشيت (مفتاح / قيمة)،
// عشان تتعدل من التطبيق مرة واحدة وتظهر على كل جهاز. الحفظ محتاج ACCESS_TOKEN.
var SETTINGS_TAB = 'الإعدادات';
var SETTINGS_DEFAULTS = {
  whatsapp_phone: '201080131115,201091846721',
  branches: 'فرع باب اللوق,فرع الزقازيق,فرع طنطا,فرع أسيوط'
};
var SETTINGS_KEYS = ['whatsapp_phone', 'branches', 'updated_at'];

// ===== المستخدمون =====
// أسماء المستخدمين وكلمات المرور (هاش SHA-256) بتتخزن هنا عشان تغيير الباسورد يظهر على كل الأجهزة.
var EMPLOYEES_TAB = 'الموظفين';
var EMPLOYEES_HEAD = ['branch', 'name', 'active', 'updated_at'];
var USERS_TAB = 'المستخدمين';
var USERS_HEAD = ['username', 'password_hash', 'role', 'name', 'branch', 'must_change'];

// النسخة القديمة من التطبيق كانت بتقارن الباسورد على الجهاز، فكانت محتاجة الهاشات في القائمة العامة.
// بنسيبها تشتغل ١٢ ساعة من أول تشغيل للنسخة دي وبعدها بتتقفل لوحدها، فمفيش هاشات لأي حد بعد كده.
function legacyCutoff_() {
  var p = props_();
  var stored = p.getProperty('LEGACY_HASH_CUTOFF_MS');
  if (stored) return Number(stored);
  var t = Date.now() + 12 * 3600 * 1000;
  p.setProperty('LEGACY_HASH_CUTOFF_MS', String(t));
  return t;
}

// بيانات الحساب اللي مسموح تطلع بره السيرفر — من غير هاش الباسورد
function publicUser_(u) {
  return {
    username: clean_(u.username),
    role: clean_(u.role) || 'sales',
    name: clean_(u.name) || clean_(u.username),
    branch: clean_(u.branch) || 'جميع الفروع',
    mustChangePassword: !!u.mustChangePassword
  };
}

function publicUsers_(list) {
  var out = [];
  for (var i = 0; i < (list || []).length; i++) out.push(publicUser_(list[i]));
  return out;
}

// دخول: الباسورد بيتأكد هنا على السيرفر، ومش بيرجع أي هاش
function login_(b) {
  var name = clean_(b.username).toLowerCase();
  var hash = clean_(b.password_hash);
  if (!name || !hash) return json_({ status: 'error', error: 'unauthorized' });
  var stored = readUsers_() || [];
  var auth = callerAuth_(stored, name, hash);
  if (!auth) return json_({ status: 'error', error: 'unauthorized' });
  for (var i = 0; i < stored.length; i++) {
    if (clean_(stored[i].username).toLowerCase() === name) {
      return json_({ status: 'success', user: publicUser_(stored[i]), session: issueSession_(stored[i]) });
    }
  }
  // أول تشغيل قبل ما تتعمل القائمة
  return json_({ status: 'success', user: { username: 'admin', role: 'master', name: 'المدير العام (Master)', branch: 'جميع الفروع', mustChangePassword: false },
                 session: issueSession_({ username: 'admin', role: 'master', branch: 'جميع الفروع' }) });
}

// ===== جلسات القراءة =====
// التوكن موقّع بمفتاح السكربت، فمفيش حد يقدر يزوّر جلسة باسم حد تاني. الجلسة بتفضل 30 يوم.
var SESSION_TTL_MS = 30 * 24 * 3600 * 1000;

// صفحة قديمة (من قبل v10) مش بتبعت جلسة، فبنقبل كتابتها بمفتاح الوصول لمدة 12 ساعة بس
// من أول تشغيل بعد النشر. المهلة بتتثبت في Script Property عند أول استخدام، فمش بتتجدد
// مع كل طلب. بعد كده كل كتابة لازم يكون معاها جلسة.
var LEGACY_WINDOW_MS = 12 * 3600 * 1000;

function legacyWriteUntil_() {
  var p = props_();
  var saved = Number(p.getProperty('LEGACY_WRITE_UNTIL')) || 0;
  if (saved) return saved;
  var until = Date.now() + LEGACY_WINDOW_MS;
  try { p.setProperty('LEGACY_WRITE_UNTIL', String(until)); } catch (e) { }
  return until;
}

function sessionSecret_() {
  var p = props_();
  var s = p.getProperty('SESSION_SECRET');
  if (!s) { s = Utilities.getUuid() + Utilities.getUuid(); p.setProperty('SESSION_SECRET', s); }
  return s;
}

function b64enc_(s) { return Utilities.base64EncodeWebSafe(s).replace(/=+$/, ''); }
function b64dec_(s) {
  var pad = (4 - (s.length % 4)) % 4;
  var full = s + new Array(pad + 1).join('=');
  return Utilities.newBlob(Utilities.base64DecodeWebSafe(full)).getDataAsString();
}
function hmacHex_(s) {
  var raw = Utilities.computeHmacSha256Signature(s, sessionSecret_());
  var out = '';
  for (var i = 0; i < raw.length; i++) {
    var v = raw[i] < 0 ? raw[i] + 256 : raw[i];
    out += (v < 16 ? '0' : '') + v.toString(16);
  }
  return out;
}

// بصمة من هاش باسورد الحساب: بتتحط جوه التوكن، فأي تغيير في الباسورد بيلغي كل الجلسات القديمة
// للحساب ده على كل الأجهزة، من غير ما نخزن أي حاجة زيادة.
function sessionFp_(user) {
  var h = clean_(user && user.password_hash);
  return h ? hmacHex_('fp|' + h).slice(0, 16) : '';
}

function issueSession_(user) {
  var payload = { u: clean_(user.username), e: Date.now() + SESSION_TTL_MS, f: sessionFp_(user) };
  var body = b64enc_(JSON.stringify(payload));
  return body + '.' + hmacHex_(body);
}

/** صاحب الجلسة من قائمة المستخدمين الحالية (الدور والفرع بيتقرأوا وقت كل طلب). */
function readSession_(token) {
  var t = clean_(token);
  if (!t) return null;
  var parts = t.split('.');
  if (parts.length !== 2) return null;
  if (hmacHex_(parts[0]) !== parts[1]) return null;
  var payload;
  try { payload = JSON.parse(b64dec_(parts[0])); } catch (e) { return null; }
  if (!payload || !payload.u || !payload.e || Number(payload.e) < Date.now()) return null;
  var stored = readUsers_() || [];
  for (var i = 0; i < stored.length; i++) {
    if (clean_(stored[i].username).toLowerCase() === clean_(payload.u).toLowerCase()) {
      // الباسورد اتغير بعد ما الجلسة دي اتاخدت؟ الجلسة باطلة.
      if (clean_(payload.f) !== sessionFp_(stored[i])) return null;
      return stored[i];
    }
  }
  if (!stored.length && clean_(payload.u).toLowerCase() === 'admin') {
    if (clean_(payload.f) !== '') return null;
    return { username: 'admin', role: 'master', name: 'المدير العام (Master)', branch: 'جميع الفروع' };
  }
  return null;
}

function sameText_(a, b) {
  var x = clean_(a).replace(/\s+/g, ' ').toLowerCase();
  var y = clean_(b).replace(/\s+/g, ' ').toLowerCase();
  return !!x && x === y;
}

/** السطور اللي الحساب ده مسموح يقراها: ماستر = الكل، مدير = فرعه، سيلز = اللي سجله بنفسه. */
function visibleRows_(recs, user) {
  var role = clean_(user && user.role) || 'sales';
  if (role === 'master') return recs;
  var branch = clean_(user && user.branch);
  if (role === 'manager') {
    return recs.filter(function (r) { return clean_(r.branch_name) === branch; });
  }
  // حساب «أوت دور» بيشوف اللي هو سجّله بنفسه بس: بنقارن عمود created_by باسم المستخدم.
  // السطور القديمة اللي مفيهاش created_by بترجع لقاعدة الاسم القديمة عشان مفيش حاجة تضيع.
  var uname = clean_(user && user.username);
  return recs.filter(function (r) {
    var by = clean_(r.created_by);
    if (by) return sameText_(by, uname);
    return sameText_(r.employee_name, user && user.name) || sameText_(r.employee_name, uname);
  });
}

var BACKEND_VERSION = 16;
var BACKEND_FEATURES = ['gemini', 'token_read', 'serial_number', 'client_ref', 'header_mapping', 'shared_settings', 'session_writes', 'server_users', 'manager_writes', 'self_password', 'server_login', 'session_read', 'scoped_read', 'serial_duplicate', 'employees', 'gemini_strong_model', 'modeltest', 'telegram_notify', 'session_restore', 'request_alert'];
// هاش كلمة مرور admin الافتراضية (admin123) — تُستخدم مرة واحدة فقط لإنشاء التبويب أول مرة.
var DEFAULT_MASTER_HASH = '240be518fabd2724ddb6f04eeb1da5967448d7e831c08c8fa822809f74c720a9';

// كل اسم عمود شائع (عربي أو إنجليزي) يقابل الحقل القانوني بتاعه.
// يقارن بعد التنظيف: تشكيل/همزات/تاء مربوطة/علامات ترقيم/فراغات مش مهمة.
var ALIASES = {
  id: ['id', 'ID', '#', 'no', 'number', 'رقم العملية', 'رقم العمليه', 'رقم المعاملة', 'رقم المعامله',
       'رقم العمليه', 'م', 'مسلسل', 'الرقم التسلسلي للمعاملة'],
  branch_name: ['branch', 'branch name', 'branchname', 'الفرع', 'فرع', 'اسم الفرع', 'الفرع التابع له'],
  employee_name: ['employee', 'employee name', 'employeename', 'الموظف', 'اسم الموظف', 'موظف',
                  'البائع', 'المستخدم'],
  customer_name: ['customer', 'customer name', 'customername', 'العميل', 'اسم العميل', 'اسم العميل ',
                  'الاسم'],
  national_id: ['national_id', 'national id', 'nationalid', 'nid', 'الرقم القومي', 'الرقم القومى',
                'رقم قومي', 'رقم البطاقة', 'بطاقة الرقم القومي'],
  mac_address: ['mac', 'mac address', 'macaddress', 'mac_address', 'الماك', 'ماك الجهاز', 'ماك',
                'ماك الجهاز (mac)', 'ماك الجهاز (MAC)', 'عنوان الماك', 'عنوان الماك (mac)'],
  serial_number: ['serial', 'serial number', 'serialnumber', 'serial_number', 'sn', 's/n',
                  'السيريال', 'سيريال', 'الرقم التسلسلي', 'رقم السيريال', 'سيريال الجهاز',
                  'السيريال نمبر'],
  device_model: ['device model', 'devicemodel', 'device_model', 'model', 'الموديل', 'موديل الجهاز',
                 'موديل', 'الطراز'],
  device_time: ['device time', 'devicetime', 'device_time', 'وقت الجهاز', 'وقت الشاشة',
                'تاريخ ووقت شاشة الجهاز', 'تاريخ ووقت الجهاز', 'وقت الفك'],
  security_status: ['security status', 'securitystatus', 'security_status', 'الحالة الأمنية',
                    'الحاله الامنيه', 'حالة الفحص', 'نتيجة الفحص', 'الحالة'],
  status_note: ['status note', 'statusnote', 'status_note', 'تفاصيل الفحص والتطابق',
                'تفاصيل الفحص', 'ملاحظات الفحص', 'التفاصيل', 'الملاحظات'],
  duplicate_confirm_note: ['duplicate confirm note', 'duplicateconfirmnote', 'duplicate_confirm_note',
                           'ملاحظات التأكيد', 'ملاحظات التاكيد', 'تأكيد التكرار', 'تاكيد التكرار'],
  created_at: ['created at', 'createdat', 'created_at', 'تاريخ الإدخال', 'تاريخ الادخال',
               'تاريخ التسجيل', 'التاريخ', 'وقت الإدخال']
};

function props_() { return PropertiesService.getScriptProperties(); }
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function clean_(v) { return (v === undefined || v === null) ? '' : String(v).trim(); }
function tokenOk_(t) { var want = props_().getProperty('ACCESS_TOKEN'); return !want || clean_(t) === want; }

/** تنظيف اسم عمود: حروف صغيرة، بدون تشكيل/تطويل، همزات وألف مقصورة وتاء مربوطة موحّدة، بدون ترقيم. */
function norm_(v) {
  var s = clean_(v).toLowerCase();
  s = s.replace(/[\u064B-\u0652\u0640]/g, '');
  s = s.replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي');
  s = s.replace(/[^\w\u0621-\u064A]+/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

/** 3 = اسم مطابق بالضبط، 2 = اسم موجود جوه العنوان، 0 = لا شيء. */
function nameScore_(nh, key) {
  var list = [key].concat(ALIASES[key] || []);
  var best = 0;
  for (var i = 0; i < list.length; i++) {
    var a = norm_(list[i]);
    if (!a) continue;
    if (nh === a) { if (best < 3) best = 3; continue; }
    if (a.length >= 5 && (' ' + nh + ' ').indexOf(' ' + a + ' ') > -1 && best < 2) best = 2;
  }
  return best;
}

/**
 * يحسب خريطة الحقول على الأعمدة: {branch_name: 1, ...} (أرقام أعمدة تبدأ من صفر).
 * الأسماء الأول، وبعدين المكان لو مفيش أي اسم مفهوم. وعند التساوي، العمود اللي فيه بيانات بيفوز.
 */
function resolveMap_(head, rows) {
  var n = head.length;
  var nh = [], filled = [];
  for (var i = 0; i < n; i++) {
    nh.push(norm_(head[i]));
    var c = 0;
    for (var r = 0; r < rows.length; r++) {
      var v = rows[r][i];
      if (v !== '' && v !== null && v !== undefined) c++;
    }
    filled.push(c);
  }

  var cands = [];
  for (var k = 0; k < HEADERS.length; k++) {
    var key = HEADERS[k];
    for (var col = 0; col < n; col++) {
      var s = nameScore_(nh[col], key);
      if (s > 0) cands.push({ key: key, col: col, score: s * 100000 + Math.min(filled[col], 99999) });
    }
  }
  cands.sort(function (a, b) { return (b.score - a.score) || (a.col - b.col); });

  var map = {}, usedCol = {}, matched = 0;
  for (var c2 = 0; c2 < cands.length; c2++) {
    var cd = cands[c2];
    if (map[cd.key] !== undefined || usedCol[cd.col]) continue;
    map[cd.key] = cd.col;
    usedCol[cd.col] = true;
    matched++;
  }

  // مفيش أي اسم مفهوم خالص (صف عنوان أو أسماء غريبة): نرجع للترتيب القانوني بالمكان.
  if (matched === 0) {
    var next = 0;
    for (var k2 = 0; k2 < HEADERS.length; k2++) {
      var key2 = HEADERS[k2];
      while (next < n && usedCol[next]) next++;
      if (next >= n) break;
      map[key2] = next;
      usedCol[next] = true;
    }
  }
  return map;
}

function sheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = SHEET_TAB ? ss.getSheetByName(SHEET_TAB) : ss.getSheets()[0];
  if (!sh) throw new Error('sheet_not_found');
  return sh;
}

/** تبويب الإعدادات. create=true ينشئه أول مرة (من غير ما يلمس تبويب البيانات). */
function settingsSheet_(create) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(SETTINGS_TAB);
  if (sh) return sh;
  if (!create) return null;
  sh = ss.insertSheet(SETTINGS_TAB);
  sh.getRange(1, 1, 1, 2).setValues([['setting', 'value']]);
  sh.setFrozenRows(1);
  return sh;
}

/** أرقام مبعوجة أو فيها مسافات أو + تتظبط: 20xxxxxxxxxx,20yyyyyyyyyy */
function normPhones_(v) {
  var parts = clean_(v).split(/[,\n;]+/), out = [];
  for (var i = 0; i < parts.length; i++) {
    var p = parts[i].replace(/[^0-9]/g, '');
    if (!p) continue;
    if (p.indexOf('00') === 0) p = p.slice(2);
    if (p.length === 11 && p.charAt(0) === '0') p = '2' + p;        // 01012345678 -> 201012345678
    else if (p.length === 10 && p.charAt(0) === '1') p = '20' + p;  // 1012345678  -> 201012345678
    out.push(p);
  }
  return out.join(',');
}

function normBranches_(v) {
  var parts = clean_(v).split(/[,\n]+/), out = [];
  for (var i = 0; i < parts.length; i++) {
    var b = parts[i].trim();
    if (b) out.push(b);
  }
  return out.join(',');
}

/** الإعدادات المشتركة: القيم المحفوظة، وإلا الافتراضي. مفيش أي كتابة هنا. */
function readSettings_() {
  var out = { whatsapp_phone: SETTINGS_DEFAULTS.whatsapp_phone, branches: SETTINGS_DEFAULTS.branches, updated_at: '' };
  var sh = settingsSheet_(false);
  if (sh) {
    var last = sh.getLastRow();
    if (last > 1) {
      var values = sh.getRange(2, 1, last - 1, 2).getValues();
      for (var i = 0; i < values.length; i++) {
        var k = clean_(values[i][0]);
        if (SETTINGS_KEYS.indexOf(k) === -1) continue;
        var v = clean_(values[i][1]);
        if (v) out[k] = v;
      }
    }
  }
  return out;
}

/** حفظ الإعدادات: لازم ACCESS_TOKEN مضبوط في السكريبت ومطابق لللي جاي من الجهاز. */
function writeSettings_(b) {
  // الحفظ مفتوح للتطبيق: أي مستخدم داخل بصلاحية يقدر يعدّل الأرقام والفروع.
  var phones = normPhones_(b.whatsapp_phone);
  var branches = normBranches_(b.branches);
  if (!phones) return json_({ status: 'error', error: 'no_phones' });
  if (!branches) return json_({ status: 'error', error: 'no_branches' });

  var sh = settingsSheet_(true);
  var updated = new Date().toISOString();
  sh.getRange(1, 1, 1, 2).setValues([['setting', 'value']]);
  sh.getRange(2, 1, 3, 2).setValues([
    ['whatsapp_phone', phones],
    ['branches', branches],
    ['updated_at', updated]
  ]);
  return json_({ status: 'success', settings: { whatsapp_phone: phones, branches: branches, updated_at: updated } });
}

// ===== الموظفون =====
// أسماء موظفي كل فرع. مش حسابات: مفيش باسوردات هنا، وكل صف = اسم واحد في فرع واحد.
function employeesSheet_(create) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(EMPLOYEES_TAB);
  if (sh) return sh;
  if (!create) return null;
  sh = ss.insertSheet(EMPLOYEES_TAB);
  sh.getRange(1, 1, 1, EMPLOYEES_HEAD.length).setValues([EMPLOYEES_HEAD]);
  sh.setFrozenRows(1);
  return sh;
}

function readEmployees_() {
  var sh = employeesSheet_(false);
  if (!sh) return [];
  var last = sh.getLastRow();
  if (last < 2) return [];
  var values = sh.getRange(2, 1, last - 1, EMPLOYEES_HEAD.length).getValues();
  var out = [];
  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    var branch = clean_(row[0]);
    var name = clean_(row[1]);
    if (!branch || !name) continue;
    out.push({ branch: branch, name: name, active: clean_(row[2]) !== '0' });
  }
  return out;
}

function branchList_() {
  var raw = clean_((readSettings_() || {}).branches);
  var parts = raw.split(',');
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    var b = clean_(parts[i]);
    if (b && out.indexOf(b) === -1) out.push(b);
  }
  return out;
}

// حفظ قائمة موظفي فرع واحد: بيستبدل صفوف الفرع ده بس، وبيسيب باقي الفروع زي ما هي.
function writeEmployees_(b) {
  var callerName = clean_(b.username).toLowerCase();
  var callerHash = clean_(b.password_hash);
  if (!callerName || !callerHash) return json_({ status: 'error', error: 'unauthorized' });
  var stored = readUsers_() || [];
  var auth = callerAuth_(stored, callerName, callerHash);
  if (!auth) return json_({ status: 'error', error: 'unauthorized' });

  var branch = clean_(b.branch);
  var branches = branchList_();
  if (!branch || branches.indexOf(branch) === -1) return json_({ status: 'error', error: 'bad_branch' });
  if (clean_(auth.role) !== 'master' && !sameText_(auth.branch, branch)) {
    return json_({ status: 'error', error: 'branch_not_allowed' });
  }

  var incoming = b.names;
  if (!incoming || !incoming.length) incoming = [];
  var cleanNames = [];
  var seen = {};
  for (var i = 0; i < incoming.length; i++) {
    var n = clean_(incoming[i]);
    if (!n) continue;
    if (n.length > 80) n = n.substring(0, 80);
    var key = n.replace(/\s+/g, ' ').toLowerCase();
    if (seen[key]) continue;
    seen[key] = 1;
    cleanNames.push(n);
    if (cleanNames.length >= 300) break;
  }

  var all = readEmployees_();
  var kept = [];
  for (var j = 0; j < all.length; j++) {
    if (!sameText_(all[j].branch, branch)) kept.push(all[j]);
  }
  var sh = employeesSheet_(true);
  var rows = [];
  var now = new Date().toISOString();
  for (var k = 0; k < kept.length; k++) rows.push([kept[k].branch, kept[k].name, kept[k].active === false ? '0' : '1', now]);
  for (var m = 0; m < cleanNames.length; m++) rows.push([branch, cleanNames[m], '1', now]);

  sh.getRange(1, 1, 1, EMPLOYEES_HEAD.length).setValues([EMPLOYEES_HEAD]);
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, EMPLOYEES_HEAD.length).clearContent();
  if (rows.length) sh.getRange(2, 1, rows.length, EMPLOYEES_HEAD.length).setValues(rows);
  return json_({ status: 'success', branch: branch, employees: readEmployees_() });
}

function usersSheet_(create) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(USERS_TAB);
  if (sh) return sh;
  if (!create) return null;
  sh = ss.insertSheet(USERS_TAB);
  sh.getRange(1, 1, 1, USERS_HEAD.length).setValues([USERS_HEAD]);
  sh.setFrozenRows(1);
  return sh;
}

/** قائمة المستخدمين المحفوظة على الخادم، أو null لو لسه مفيش تبويب. */
function readUsers_() {
  var sh = usersSheet_(false);
  if (!sh) return null;
  var last = sh.getLastRow();
  if (last < 2) return [];
  var values = sh.getRange(2, 1, last - 1, USERS_HEAD.length).getValues();
  var out = [];
  for (var i = 0; i < values.length; i++) {
    var u = values[i];
    if (!clean_(u[0])) continue;
    out.push({
      username: clean_(u[0]),
      passwordHash: clean_(u[1]),
      role: clean_(u[2]) || 'sales',
      name: clean_(u[3]) || clean_(u[0]),
      branch: clean_(u[4]) || 'جميع الفروع',
      mustChangePassword: clean_(u[5]) === '1'
    });
  }
  return out;
}

/** مين اللي بيحفظ: ماستر (كل حاجة) أو مدير (سيلز فرعه بس). */
function callerAuth_(stored, name, hash) {
  if (!stored || !stored.length) {
    if (name === 'admin' && hash === DEFAULT_MASTER_HASH) return { role: 'master', branch: 'جميع الفروع', username: 'admin' };
    return null;
  }
  for (var i = 0; i < stored.length; i++) {
    var u = stored[i];
    if (clean_(u.username).toLowerCase() === name && clean_(u.passwordHash) === hash) {
      return { role: clean_(u.role), branch: clean_(u.branch), username: clean_(u.username) };
    }
  }
  return null;
}

/**
 * المدير يقدر يضيف/يعدّل/يحذف سيلز في فرعه بس.
 * أي حساب تاني (ماستر، مدير، أو سيلز في فرع تاني) لازم يفضل زي ما هو بالحرف.
 */
// أي مستخدم مسجّل يقدر يغيّر كلمة مروره هو بس — وبشرط إن باقي القائمة زي ما هي بالحرف
function selfPasswordOnly_(stored, incoming, auth) {
  var me = clean_(auth.username).toLowerCase();
  if (!me) return false;
  if (incoming.length !== stored.length) return false;
  var inByName = {};
  for (var i = 0; i < incoming.length; i++) inByName[clean_(incoming[i].username).toLowerCase()] = incoming[i];
  var ownChanged = false;
  for (var j = 0; j < stored.length; j++) {
    var s = stored[j];
    var key = clean_(s.username).toLowerCase();
    var t = inByName[key];
    if (!t) return false;
    if (clean_(t.role) !== clean_(s.role)) return false;
    if (clean_(t.branch) !== clean_(s.branch)) return false;
    if (clean_(t.name) !== clean_(s.name)) return false;
    if (key === me) {
      if (!clean_(t.passwordHash)) return false;
      if (clean_(t.passwordHash) !== clean_(s.passwordHash)) ownChanged = true;
    } else if (clean_(t.passwordHash) !== clean_(s.passwordHash)) {
      return false;
    }
  }
  return ownChanged;
}

function managerChangeError_(stored, incoming, auth) {
  var byName = {};
  for (var i = 0; i < incoming.length; i++) byName[clean_(incoming[i].username).toLowerCase()] = incoming[i];

  function same(a, b) {
    return clean_(a.username) === clean_(b.username) &&
      clean_(a.passwordHash) === clean_(b.passwordHash) &&
      clean_(a.role) === clean_(b.role) &&
      clean_(a.branch) === clean_(b.branch) &&
      clean_(a.name) === clean_(b.name);
  }

  for (var j = 0; j < stored.length; j++) {
    var su = stored[j];
    var protectedUser = (clean_(su.role) !== 'sales') || (clean_(su.branch) !== auth.branch);
    if (!protectedUser) continue;
    var match = byName[clean_(su.username).toLowerCase()];
    if (!match || !same(su, match)) return 'forbidden';
  }

  var storedNames = {};
  for (var k = 0; k < stored.length; k++) storedNames[clean_(stored[k].username).toLowerCase()] = stored[k];

  for (var m = 0; m < incoming.length; m++) {
    var iu = incoming[m];
    var existing = storedNames[clean_(iu.username).toLowerCase()];
    if (clean_(iu.role) !== 'sales' && !existing) return 'forbidden';
    if (clean_(iu.branch) !== auth.branch && !existing) return 'forbidden';
    // المدير ما يقدرش يرقّي سيلز لمدير ولا ينقله فرع
    if (existing) {
      if (clean_(iu.role) !== clean_(existing.role)) return 'forbidden';
      if (clean_(iu.branch) !== clean_(existing.branch)) return 'forbidden';
    }
  }
  return '';
}

/** حفظ قائمة المستخدمين: لازم اسم وباسورد (هاش) حساب صحيح — ماستر أو مدير. */
function writeUsers_(b) {
  var incoming = b.users;
  if (!incoming || !incoming.length) return json_({ status: 'error', error: 'no_users' });

  var callerName = clean_(b.username).toLowerCase();
  var callerHash = clean_(b.password_hash);
  if (!callerName || !callerHash) return json_({ status: 'error', error: 'unauthorized' });

  var stored = readUsers_() || [];
  // التطبيق بقى مش معاه هاشات، فالسطر اللي جاي من غير هاش بياخد الهاش المخزّن.
  // حساب جديد لازم ييجي بهاش (الباسورد اللي اكتبه المدير/الماستر وقت الإضافة).
  incoming = mergeUsers_(stored, incoming);
  if (!incoming.length) return json_({ status: 'error', error: 'no_users' });

  var auth = callerAuth_(stored, callerName, callerHash);
  if (!auth) return json_({ status: 'error', error: 'unauthorized' });
  if (auth.role !== 'master') {
    // مسموح لكل مستخدم يغيّر كلمة مروره هو بس. غير كده: المدير يعدّل سيلز فرعه، وأي دور تاني مرفوض
    if (!selfPasswordOnly_(stored, incoming, auth)) {
      if (auth.role !== 'manager') return json_({ status: 'error', error: 'unauthorized' });
      var bad = managerChangeError_(stored, incoming, auth);
      if (bad) return json_({ status: 'error', error: bad });
    }
  }

  var rows = [];
  for (var j = 0; j < incoming.length; j++) {
    var u = incoming[j];
    if (!clean_(u.username) || !clean_(u.passwordHash)) continue;
    rows.push([clean_(u.username), clean_(u.passwordHash), clean_(u.role) || 'sales',
               clean_(u.name) || clean_(u.username), clean_(u.branch) || 'جميع الفروع',
               u.mustChangePassword ? '1' : '0']);
  }
  if (!rows.length) return json_({ status: 'error', error: 'no_users' });

  var sh = usersSheet_(true);
  sh.getRange(1, 1, 1, USERS_HEAD.length).setValues([USERS_HEAD]);
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, USERS_HEAD.length).clearContent();
  sh.getRange(2, 1, rows.length, USERS_HEAD.length).setValues(rows);
  return json_({ status: 'success', users: publicUsers_(readUsers_()) });
}

// دمج السطور الجاية من التطبيق مع الهاشات المخزّنة
function mergeUsers_(stored, incoming) {
  stored = stored || [];
  var byName = {};
  for (var i = 0; i < stored.length; i++) byName[clean_(stored[i].username).toLowerCase()] = stored[i];
  var out = [];
  for (var j = 0; j < incoming.length; j++) {
    var u = incoming[j];
    var key = clean_(u.username).toLowerCase();
    if (!key) continue;
    var prev = byName[key] || null;
    var hash = clean_(u.passwordHash) || (prev ? clean_(prev.passwordHash) : '');
    if (!hash) continue; // حساب جديد من غير باسورد = مرفوض
    var mcp;
    if (u.mustChangePassword === undefined || u.mustChangePassword === null) {
      mcp = prev ? !!prev.mustChangePassword : false;
    } else {
      mcp = (u.mustChangePassword === true) || clean_(u.mustChangePassword) === '1' || clean_(u.mustChangePassword) === 'true';
    }
    out.push({
      username: clean_(u.username),
      passwordHash: hash,
      role: clean_(u.role) || (prev ? clean_(prev.role) : 'sales'),
      name: clean_(u.name) || (prev ? clean_(prev.name) : clean_(u.username)),
      branch: clean_(u.branch) || (prev ? clean_(prev.branch) : 'جميع الفروع'),
      mustChangePassword: mcp
    });
  }
  return out;
}

/** يقرأ الشيت مرة واحدة ويطلع الخريطة. لا يكتب أي حاجة في صف العناوين. */
function grid_(sh) {
  var width = Math.max(sh.getLastColumn(), 1);
  var last = Math.max(sh.getLastRow(), 1);
  var values = sh.getRange(1, 1, last, width).getValues();
  var head = values[0] || [];
  var rows = values.length > 1 ? values.slice(1) : [];
  return { width: width, head: head, rows: rows, map: resolveMap_(head, rows) };
}

function cell_(row, map, key) {
  var col = map[key];
  return col === undefined ? '' : row[col];
}

function readAll_(sh) {
  var g = grid_(sh);
  var out = [];
  for (var i = 0; i < g.rows.length; i++) {
    var row = g.rows[i];
    var empty = true;
    for (var j = 0; j < row.length; j++) { if (row[j] !== '' && row[j] !== null && row[j] !== undefined) { empty = false; break; } }
    if (empty) continue;
    var o = { _row: i + 2 };
    for (var k = 0; k < HEADERS.length; k++) {
      var key = HEADERS[k];
      var v = cell_(row, g.map, key);
      o[key] = (v === null || v === undefined) ? '' : v;
    }
    o.id = Number(o.id) || (i + 2);
    o.created_at_iso = (o.created_at instanceof Date) ? o.created_at.toISOString() : '';
    o.created_at = (o.created_at instanceof Date) ? o.created_at.toString() : clean_(o.created_at);
    if (o.device_time instanceof Date) o.device_time = o.device_time.toString();
    out.push(o);
  }
  return out.reverse();  // الأحدث أولاً
}

function normSerial_(v) {
  var s = clean_(v).toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s.length >= 4 ? s : '';   // سيريال قصير أو فاضي ما يدخلش في المقارنة
}

function check_(b) {
  var nid = clean_(b.national_id);
  var mac = clean_(b.mac_address).toUpperCase();
  var sn = normSerial_(b.serial_number);
  var recs = readAll_(sheet_());
  var byMac = mac ? recs.filter(function (r) { return clean_(r.mac_address).toUpperCase() === mac; }) : [];
  var bySerial = sn ? recs.filter(function (r) { return normSerial_(r.serial_number) === sn; }) : [];
  var different = function (r) { return clean_(r.national_id) && clean_(r.national_id) !== nid; };
  var sameCustomer = function (r) { return nid && clean_(r.national_id) === nid; };

  // نفس الجهاز (بالماك أو بالسيريال) مسجل لشخص تاني = خطر
  var other = byMac.filter(different)[0] || bySerial.filter(different)[0];
  if (other) {
    var keyName = byMac.indexOf(other) > -1 ? ('الماك: ' + mac) : ('السيريال: ' + clean_(other.serial_number));
    return { status: 'security_alert', alert_type: 'danger',
      badge: '🚨 تحذير أمني خطير (جهاز مسجل لشخص آخر)',
      title: '🚨 تنبيه أمني عالي الخطورة: احتمال جهاز مسروق أو محاولة فك غير مصرحة!',
      message: 'هذا الجهاز (' + keyName + ') مسجل سابقاً في المنظومة لشخص مختلف تماماً: (' +
        clean_(other.customer_name) + ' - رقم قومي: ' + clean_(other.national_id) + ') في ' +
        clean_(other.branch_name) + ' بتاريخ ' + other.created_at + '. يرجى مراجعة الإدارة قبل فتح الباسورد!' };
  }
  // نفس العميل + نفس الجهاز = تكرار كامل
  var same = byMac.filter(sameCustomer)[0] || bySerial.filter(sameCustomer)[0];
  if (same) {
    var dupBy = byMac.indexOf(same) > -1 ? 'نفس الماك' : 'نفس السيريال';
    return { status: 'full_duplicate', alert_type: 'warning',
      badge: '⚠️ تكرار كامل (معاملة مكررة)',
      title: 'تنبيه: هذا العميل مسجل مع هذا الجهاز مسبقاً!',
      message: 'العميل سجل نفس الجهاز (' + dupBy + ') سابقاً في ' + clean_(same.branch_name) + ' بتاريخ ' + same.created_at + '.' };
  }
  var byNid = nid ? recs.filter(sameCustomer) : [];
  if (byNid.length) {
    return { status: 'same_customer_new_device', alert_type: 'info',
      badge: 'ℹ️ عميل حالي (جهاز جديد)',
      title: 'عميل حالي مسجل لدينا مسبقاً',
      message: 'العميل (' + clean_(byNid[0].customer_name) + ') لديه سجلات سابقة في المنظومة، وهذا جهاز DVR جديد يتم تسجيله باسمه.' };
  }
  return { status: 'clean', alert_type: 'safe',
    badge: 'معاملة جديدة سليمة',
    title: 'معاملة جديدة سليمة 100%',
    message: 'عميل جديد وجهاز جديد لا يوجد لهما أي سوابق في فروع الشركة.' };
}

// v10: بوابة الكتابة. الجلسة شرط، والموافقة للماستر، والمعاملة لازم يكون فيها ماك وسيريال.
// سطر الطلب هو الوحيد اللي مسموح ييجي ناقص، لأنه أصلاً بيقول إيه الناقص.
function writeGuard_(sess, b) {
  var status = clean_(b.security_status);
  var isDecision = status.indexOf('موافقة الماستر') > -1 || status.indexOf('مرفوض') > -1;
  var isCancel = status.indexOf('ملغي') > -1;
  var isRequest = status.indexOf('طلب موافقة') > -1;
  var role = clean_(sess && sess.role);
  var me = clean_(sess && sess.username).toLowerCase();
  var by = clean_(b.created_by).toLowerCase();
  if (isDecision && role !== 'master') return { ok: false, status: 'error', error: 'forbidden', reason: 'master_only' };
  if (isCancel && role !== 'master' && by && by !== me) return { ok: false, status: 'error', error: 'forbidden', reason: 'not_owner' };
  if (isRequest && role !== 'master' && by && by !== me) return { ok: false, status: 'error', error: 'forbidden', reason: 'not_owner' };
  if (!isRequest && !isDecision && !isCancel) {
    if (!clean_(b.mac_address) || !clean_(b.serial_number)) {
      return { ok: false, status: 'error', error: 'missing_device_ids', reason: 'mac_and_serial_required' };
    }
  }
  return { ok: true, kind: isDecision ? 'decision' : isCancel ? 'cancel' : isRequest ? 'request' : 'transaction' };
}

// مين اللي بيكتب؟ جلسة موقّعة، أو — في المهلة بس — جهاز على صفحة قديمة معاه مفتاح الوصول.
function resolveWriter_(b) {
  var sess = readSession_(b.session);
  if (sess) return { ok: true, legacy: false, sess: sess };
  if (Date.now() < legacyWriteUntil_() && tokenOk_(b.token)) {
    var who = clean_(b.created_by);
    return { ok: true, legacy: true,
             sess: { username: who || 'legacy', role: who.toLowerCase() === 'admin' ? 'master' : 'sales', branch: '', legacy: true } };
  }
  return { ok: false, error: 'unauthorized', reason: 'need_session' };
}

// نص التنبيه بيتبني من السطر زي ما اتكتب ومن عناوين الأعمدة نفسها، عشان أي عمود جديد
// يظهر في الرسالة لوحده من غير ما نلمس الكود تاني. الأعمدة الفنية بس هي اللي بتتخطى.
var TELEGRAM_SKIP_COLS = ['id', 'created_by'];   // رقم الصف الداخلي، واسم المستخدم الخام — الاتنين مش محتوى بيقرأه حد

function telegramText_(row, head, map) {
  var keyByCol = {};
  for (var k in map) { if (Object.prototype.hasOwnProperty.call(map, k)) keyByCol[map[k]] = k; }
  var lines = ['معاملة جديدة'];
  for (var c = 0; c < row.length; c++) {
    var v = row[c];
    if (v === '' || v === null || v === undefined) continue;
    var key = keyByCol[c] || '';
    if (TELEGRAM_SKIP_COLS.indexOf(key) > -1) continue;
    if (v instanceof Date) v = Utilities.formatDate(v, 'Africa/Cairo', 'dd/MM/yyyy hh:mm a');
    var val = String(v).replace(/\s+/g, ' ').trim();
    if (!val || val === '—') continue;
    var label = String((head && head[c]) || key || ('عمود ' + (c + 1))).replace(/\s+/g, ' ').trim();
    lines.push(label + ': ' + val);
  }
  var text = lines.join('\n');
  // تليجرام بيرفض أي رسالة أطول من ٤٠٩٦ حرف، فبنقصّ عند آخر سطر كامل قبل ٣٥٠٠.
  if (text.length > 3500) text = text.slice(0, text.lastIndexOf('\n', 3500)) + '\n…';
  return text;
}

// إرسال التنبيه: محاولة واحدة، وكل خطأ بيتاكل، عشان الحفظ مايقفش أبداً بسبب تليجرام.
function telegramNotify_(text, admin) {
  try {
    if (!text) return;
    var p = props_();
    var token = p.getProperty('TELEGRAM_TOKEN');
    var chat = admin ? (p.getProperty('TELEGRAM_ADMIN_CHAT_ID') || p.getProperty('TELEGRAM_CHAT_ID'))
                     : p.getProperty('TELEGRAM_CHAT_ID');
    if (!token || !chat) return;                       // مش مظبوط؟ الحفظ بيكمل عادي وخلاص
    UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify({ chat_id: chat, text: text, disable_web_page_preview: true }),
      muteHttpExceptions: true
    });
  } catch (err) { /* صامت بالكامل */ }
}

// تنبيه مختلف تماماً لطلب الموافقة: أول سطر بيقول إن فيه حاجة مستنية موافقة،
// وبعده اللي الماستر محتاجه عشان يقرر من على الموبايل.
function telegramRequestText_(b, sess) {
  var lines = ['طلب موافقة جديد — محتاج موافقتك'];
  function add(label, v) {
    var t = clean_(v).replace(/\s+/g, ' ').trim();
    if (t) lines.push(label + ': ' + t);
  }
  add('العميل', b.customer_name);
  add('السيريال', b.serial_number);
  add('الماك', clean_(b.mac_address).toUpperCase());
  add('الفرع', b.branch_name);
  add('الحساب', sess && sess.username);
  add('الموظف', b.employee_name);
  lines.push('الوقت: ' + Utilities.formatDate(new Date(), 'Africa/Cairo', 'dd/MM/yyyy hh:mm a'));
  return lines.join('\n');
}

// تشغيل يدوي من المحرر مرة واحدة، بعد ما يتبعت أي رسالة في الجروب:
// بيقرأ آخر التحديثات ويطبع chat_id لكل جروب لقاه في اللوج، عشان يتحط في TELEGRAM_CHAT_ID.
function telegramFindChatId() {
  var token = props_().getProperty('TELEGRAM_TOKEN');
  if (!token) { Logger.log('مفيش TELEGRAM_TOKEN في Script Properties — حط التوكن الأول.'); return; }
  var res = UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/getUpdates?limit=50', { muteHttpExceptions: true });
  var body = res.getContentText();
  if (res.getResponseCode() !== 200) { Logger.log('التوكن مرفوض أو فيه مشكلة: ' + body); return; }
  var out = {};
  try { out = JSON.parse(body); } catch (e) { Logger.log('رد غير مفهوم: ' + body); return; }
  var seen = {}, found = 0;
  (out.result || []).forEach(function (u) {
    var c = (u.message && u.message.chat) || (u.my_chat_member && u.my_chat_member.chat) || null;
    if (!c || seen[String(c.id)]) return;
    seen[String(c.id)] = 1; found++;
    Logger.log('chat_id = ' + c.id + '   type = ' + c.type + '   title = ' + (c.title || c.first_name || c.username || ''));
  });
  if (!found) Logger.log('مفيش رسائل جديدة — ابعت رسالة في الجروب الأول وشغّل الدالة تاني.');
  else Logger.log('حط الرقم اللي فوق في Script Properties باسم TELEGRAM_CHAT_ID (رقم الجروب بيبدأ بشرطة -).');
}

function save_(b) {
  legacyWriteUntil_();
  var w = resolveWriter_(b);
  if (!w.ok) return json_({ status: 'error', error: w.error, reason: w.reason });
  var sess = w.sess;
  var gate = writeGuard_(sess, b);
  if (!gate.ok) return json_(gate);
  var ref = clean_(b.client_ref);
  if (ref) {
    var cache = CacheService.getScriptCache();
    if (cache.get('cr:' + ref)) return json_({ status: 'success', duplicate: true });
    cache.put('cr:' + ref, '1', 21600);
  }
  var sh = sheet_();
  var g = grid_(sh);
  var map = g.map;
  var width = g.width;

  // عمود «مين سجّل» بيتضاف مرة واحدة بس، آخر عمود، من غير ما نلمس أي صف قديم.
  if (map['created_by'] === undefined) {
    sh.getRange(1, width + 1).setValue('created_by');
    g = grid_(sh);
    map = g.map;
    width = g.width;
  }

  var recs = readAll_(sh);
  var maxId = recs.reduce(function (m, r) { return Math.max(m, Number(r.id) || 0); }, 0);

  var row = [];
  for (var i = 0; i < width; i++) row.push('');
  function set(k, v) { var c = map[k]; if (c !== undefined && c < width) row[c] = v; }

  set('id', maxId + 1);
  set('branch_name', clean_(b.branch_name));
  set('employee_name', clean_(b.employee_name));
  set('customer_name', clean_(b.customer_name));
  set('national_id', clean_(b.national_id));
  set('mac_address', clean_(b.mac_address).toUpperCase());
  set('serial_number', clean_(b.serial_number));
  set('device_model', clean_(b.device_model));
  set('device_time', clean_(b.device_time));
  set('security_status', clean_(b.security_status));
  set('status_note', check_(b).message);
  set('duplicate_confirm_note', clean_(b.duplicate_confirm_note));
  set('created_at', new Date());
  set('created_by', clean_(sess.username));
  sh.appendRow(row);
  // التنبيه بعد ما السطر اتكتب فعلاً، وللمعاملات الكاملة بس: مش للطلبات ولا للموافقات ولا للإلغاء ولا للحذف.
  // رسالة واحدة بس لكل حدث: معاملة كاملة = رسالة السجل، طلب موافقة = تنبيه الماستر.
  if (gate.kind === 'transaction') telegramNotify_(telegramText_(row, g.head, map));
  else if (gate.kind === 'request') telegramNotify_(telegramRequestText_(b, sess), true);
  return json_({ status: 'success', id: maxId + 1 });
}

function del_(b) {
  legacyWriteUntil_();
  var w = resolveWriter_(b);
  if (!w.ok || clean_(w.sess.role) !== 'master') return json_({ status: 'error', error: 'forbidden', reason: 'master_only' });
  var sess = w.sess;
  var sh = sheet_();
  var g = grid_(sh);
  var id = clean_(b.id);
  var mac = clean_(b.mac_address).toUpperCase();
  var hits = readAll_(sh).filter(function (r) {
    return String(r.id) === id && (!mac || clean_(r.mac_address).toUpperCase() === mac);
  });
  if (!hits.length) return json_({ status: 'error', error: 'not_found' });
  hits.sort(function (a, c) { return c._row - a._row; }).forEach(function (r) { sh.deleteRow(r._row); });
  return json_({ status: 'success', deleted: hits.length });
}

function gemini_(b) {
  var key = props_().getProperty('GEMINI_API_KEY');
  if (!key) return json_({ status: 'error', error: 'gemini_not_configured' });
  var payload = {
    contents: [{ parts: [
      { text: clean_(b.prompt) },
      { inline_data: { mime_type: clean_(b.mime_type) || 'image/jpeg', data: clean_(b.image) } }
    ] }],
    generationConfig: { temperature: 0, response_mime_type: 'application/json' }
  };
  // رجعنا لموديلات lite المعروفة: أسماء الموديلات الأقوى كانت بتعلّق الاستدعاء (أكتر من ١١٥ ثانية
  // على صورة 1×1) بدل ما ترجع خطأ، فالفحص كان بيقف. بنجرّب الأسماء الجديدة من action=modeltest
  // الأول، وبعد ما نعرف اسم بيرد بسرعة نغيّر القائمة هنا.
  var models = ['gemini-flash-lite-latest', 'gemini-3.5-flash-lite'];
  var lastErr = '';
  for (var m = 0; m < models.length; m++) {
    for (var attempt = 1; attempt <= 2; attempt++) {
      try {
        var res = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models/' +
          models[m] + ':generateContent?key=' + encodeURIComponent(key), {
          method: 'post', contentType: 'application/json',
          payload: JSON.stringify(payload), muteHttpExceptions: true
        });
        var code = res.getResponseCode();
        if (code === 503 || code === 429) { Utilities.sleep(1200); continue; }
        // اسم موديل مش متاح للمفتاح (404/400) مايستاهلش محاولة تانية: نروح للموديل اللي بعده.
        if (code === 404 || code === 400) { lastErr = 'HTTP ' + code; break; }
        if (code !== 200) { lastErr = 'HTTP ' + code; continue; }
        var out = JSON.parse(res.getContentText());
        var text = out.candidates && out.candidates[0] && out.candidates[0].content &&
                   out.candidates[0].content.parts[0].text;
        if (text) return json_({ status: 'success', text: text, model: models[m] });
        lastErr = 'empty';
      } catch (err) { lastErr = String(err); }
    }
  }
  return json_({ status: 'error', error: 'gemini_failed', message: lastErr });
}

// اختبار اسم موديل واحد من غير صورة ومن غير محاولات متكررة: بيرجّع كود الرد والزمن بالمللي ثانية،
// عشان نعرف الاسم بيرد فعلاً على المفتاح ده ولا بيعلّق، قبل ما نحطه في مسار الفحص الحقيقي.
function modeltest_(b) {
  var key = props_().getProperty('GEMINI_API_KEY');
  if (!key) return json_({ status: 'error', error: 'gemini_not_configured' });
  var name = clean_(b.model);
  if (!name) return json_({ status: 'error', error: 'no_model' });
  var payload = { contents: [{ parts: [{ text: 'اكتب كلمة ok' }] }], generationConfig: { temperature: 0, maxOutputTokens: 8 } };
  var t0 = Date.now();
  try {
    var res = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models/' + name +
      ':generateContent?key=' + encodeURIComponent(key), {
      method: 'post', contentType: 'application/json',
      payload: JSON.stringify(payload), muteHttpExceptions: true
    });
    return json_({ status: 'success', model: name, code: res.getResponseCode(), ms: Date.now() - t0,
                   body: String(res.getContentText()).slice(0, 300) });
  } catch (err) {
    return json_({ status: 'error', model: name, ms: Date.now() - t0, message: String(err) });
  }
}

function doGet(e) {
  var p = (e && e.parameter) || {};
  // رقم نسخة السكربت المنشورة: بيتقرأ من غير مفتاح عشان نعرف إذا كان الـ Deploy الجديد طلع ولا لسه
  if (clean_(p.action) === 'version') { legacyWriteUntil_(); return json_({ status: 'success', version: BACKEND_VERSION, features: BACKEND_FEATURES }); }
  // قائمة المستخدمين عامة (أسماء وأدوار وفروع بس): التطبيق محتاجها قبل الدخول.
  // مفيش هاشات هنا. النسخة القديمة من التطبيق بتاخد هاشات لحد التاريخ المحدد وبعدها بتتقفل لوحدها.
  if (clean_(p.action) === 'users') {
    var list = readUsers_() || [];
    var legacy = clean_(p.v) !== '7' && Date.now() < legacyCutoff_();
    return json_({ status: 'success', users: legacy ? list : publicUsers_(list), server_login: true });
  }
  // الأرقام والفروع عامة كمان: كل جهاز لازم يشوفها من السيرفر حتى لو مفيهوش مفتاح.
  // سجل العملاء نفسه لسه محتاج المفتاح.
  if (clean_(p.action) === 'settings') return json_({ status: 'success', settings: readSettings_() });
  // أسماء الموظفين عامة زي قائمة المستخدمين: مفيهاش أسرار، والتطبيق محتاجها قبل ما يسجل أي حاجة.
  if (clean_(p.action) === 'employees') return json_({ status: 'success', employees: readEmployees_() });
  // قراءة السجل: محتاجة جلسة صحيحة + مفتاح الوصول. السيرفر بيرجع السطور المسموح بيها للحساب ده بس،
  // فالفلتر مش حاجة في الصفحة يقدر أي حد يتخطاها.
  var sess = readSession_(p.session);
  if (!sess) return json_({ status: 'error', error: 'unauthorized', reason: 'need_session' });
  if (!tokenOk_(p.token)) return json_({ status: 'error', error: 'unauthorized', reason: 'bad_token' });
  var sh = sheet_();
  var recs = visibleRows_(readAll_(sh), sess);
  var g = grid_(sh);
  var cols = {};
  for (var k = 0; k < HEADERS.length; k++) {
    var c = g.map[HEADERS[k]];
    if (c !== undefined) cols[HEADERS[k]] = clean_(g.head[c]) || ('#' + (c + 1));
  }
  return json_({ status: 'success', records: recs, total_records: recs.length, columns: cols, settings: readSettings_(),
                 version: BACKEND_VERSION,
                 scope: { role: clean_(sess.role) || 'sales', branch: clean_(sess.branch), name: clean_(sess.name), username: clean_(sess.username) } });
}

function doPost(e) {
  var body = {};
  try { body = JSON.parse(e.postData.contents); } catch (err) { return json_({ status: 'error', error: 'bad_json' }); }
  var action = clean_(body.action);
  if (action === 'version') { legacyWriteUntil_(); return json_({ status: 'success', version: BACKEND_VERSION, features: BACKEND_FEATURES }); }
  // استرجاع الجلسة بعد Refresh: التوكن الموقّع هو اللي بيقول مين انت، مش اللي متخزن على الجهاز.
  if (action === 'session') {
    var ss = readSession_(body.session);
    if (!ss) return json_({ status: 'error', error: 'unauthorized', reason: 'need_session' });
    return json_({ status: 'success', user: publicUser_(ss), version: BACKEND_VERSION });
  }
  if (action === 'gemini') return gemini_(body);
  if (action === 'modeltest') return modeltest_(body);
  if (action === 'check') return json_({ status: 'success', check: check_(body) });
  if (action === 'save') return save_(body);
  if (action === 'save_settings') return writeSettings_(body);
  if (action === 'login') return login_(body);
  if (action === 'save_users') return writeUsers_(body);
  if (action === 'save_employees') return writeEmployees_(body);
  if (action === 'delete_record') return del_(body);
  return json_({ status: 'error', error: 'unsupported_action' });
}
