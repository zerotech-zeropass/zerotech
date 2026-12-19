/**
 * ZeroPass backend (Google Apps Script) — replacement for the whole Code.gs.
 * Paste over everything in the editor, save, then Deploy > Manage deployments > Edit (pencil)
 * > Version: New version > Deploy.
 *
 * Script properties (Project Settings > Script properties > Add script property):
 *   GEMINI_API_KEY = مفتاح Gemini الجديد (تشغيل القراءة بالذكاء الاصطناعي)
 *   ACCESS_TOKEN   = أي كلمة سر طويلة تختارها (إغلاق قراءة السجل على أي شخص)
 */
var SHEET_TAB = '';   // '' = أول تبويب في الشيت
var HEADERS = ['id','branch_name','employee_name','customer_name','national_id','mac_address',
               'serial_number','device_model','device_time','security_status','status_note',
               'duplicate_confirm_note','created_at'];

function props_() { return PropertiesService.getScriptProperties(); }
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function clean_(v) { return (v === undefined || v === null) ? '' : String(v).trim(); }
function tokenOk_(t) { var want = props_().getProperty('ACCESS_TOKEN'); return !want || clean_(t) === want; }

function sheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = SHEET_TAB ? ss.getSheetByName(SHEET_TAB) : ss.getSheets()[0];
  var width = Math.max(sh.getLastColumn(), 1);
  var head = sh.getRange(1, 1, 1, width).getValues()[0].map(String);
  var missing = HEADERS.filter(function (h) { return head.indexOf(h) === -1; });
  if (missing.length) sh.getRange(1, head.length + 1, 1, missing.length).setValues([missing]);
  return sh;
}

function readAll_(sh) {
  var width = Math.max(sh.getLastColumn(), 1);
  var head = sh.getRange(1, 1, 1, width).getValues()[0].map(String);
  var last = sh.getLastRow();
  if (last < 2) return [];
  var rows = sh.getRange(2, 1, last - 1, width).getValues();
  var out = [];
  for (var i = 0; i < rows.length; i++) {
    var o = { _row: i + 2 };
    for (var j = 0; j < head.length; j++) { if (head[j]) o[head[j]] = rows[i][j]; }
    o.id = Number(o.id) || (i + 2);
    o.created_at = (o.created_at instanceof Date) ? o.created_at.toString() : clean_(o.created_at);
    out.push(o);
  }
  return out.reverse();  // الأحدث أولاً
}

function check_(b) {
  var nid = clean_(b.national_id);
  var mac = clean_(b.mac_address).toUpperCase();
  var recs = readAll_(sheet_());
  var byMac = mac ? recs.filter(function (r) { return clean_(r.mac_address).toUpperCase() === mac; }) : [];
  var other = byMac.filter(function (r) { return clean_(r.national_id) && clean_(r.national_id) !== nid; })[0];
  if (other) {
    return { status: 'security_alert', alert_type: 'danger',
      badge: '🚨 تحذير أمني خطير (جهاز مسجل لشخص آخر)',
      title: '🚨 تنبيه أمني عالي الخطورة: احتمال جهاز مسروق أو محاولة فك غير مصرحة!',
      message: 'هذا الجهاز (الماك: ' + mac + ') مسجل سابقاً في المنظومة لشخص مختلف تماماً: (' +
        clean_(other.customer_name) + ' - رقم قومي: ' + clean_(other.national_id) + ') في ' +
        clean_(other.branch_name) + ' بتاريخ ' + other.created_at + '. يرجى مراجعة الإدارة قبل فتح الباسورد!' };
  }
  var same = nid ? byMac.filter(function (r) { return clean_(r.national_id) === nid; })[0] : null;
  if (same) {
    return { status: 'full_duplicate', alert_type: 'warning',
      badge: '⚠️ تكرار كامل (معاملة مكررة)',
      title: 'تنبيه: هذا العميل مسجل مع هذا الجهاز مسبقاً!',
      message: 'العميل سجل نفس الجهاز سابقاً في ' + clean_(same.branch_name) + ' بتاريخ ' + same.created_at + '.' };
  }
  var byNid = nid ? recs.filter(function (r) { return clean_(r.national_id) === nid; }) : [];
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

function save_(b) {
  var ref = clean_(b.client_ref);
  if (ref) {
    var cache = CacheService.getScriptCache();
    if (cache.get('cr:' + ref)) return json_({ status: 'success', duplicate: true });
    cache.put('cr:' + ref, '1', 21600);
  }
  var sh = sheet_();
  var width = Math.max(sh.getLastColumn(), 1);
  var head = sh.getRange(1, 1, 1, width).getValues()[0].map(String);
  var recs = readAll_(sh);
  var maxId = recs.reduce(function (m, r) { return Math.max(m, Number(r.id) || 0); }, 0);
  var row = [];
  for (var i = 0; i < width; i++) row.push('');
  function set(k, v) { var i = head.indexOf(k); if (i > -1) row[i] = v; }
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
  sh.appendRow(row);
  return json_({ status: 'success', id: maxId + 1 });
}

function del_(b) {
  var sh = sheet_();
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
        if (code !== 200) { lastErr = 'HTTP ' + code; continue; }
        var out = JSON.parse(res.getContentText());
        var text = out.candidates && out.candidates[0] && out.candidates[0].content &&
                   out.candidates[0].content.parts[0].text;
        if (text) return json_({ status: 'success', text: text });
        lastErr = 'empty';
      } catch (err) { lastErr = String(err); }
    }
  }
  return json_({ status: 'error', error: 'gemini_failed', message: lastErr });
}

function doGet(e) {
  var p = (e && e.parameter) || {};
  if (!tokenOk_(p.token)) return json_({ status: 'error', error: 'unauthorized' });
  var recs = readAll_(sheet_());
  return json_({ status: 'success', records: recs, total_records: recs.length });
}

function doPost(e) {
  var body = {};
  try { body = JSON.parse(e.postData.contents); } catch (err) { return json_({ status: 'error', error: 'bad_json' }); }
  var action = clean_(body.action);
  if (action === 'version') return json_({ status: 'success', version: 2, features: ['gemini', 'token_read', 'serial_number', 'client_ref'] });
  if (action === 'gemini') return gemini_(body);
  if (action === 'check') return json_({ status: 'success', check: check_(body) });
  if (action === 'save') return save_(body);
  if (action === 'delete_record') return del_(body);
  return json_({ status: 'error', error: 'unsupported_action' });
}
