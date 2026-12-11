const { createHash } = require('node:crypto');

const UPSTREAM = 'https://script.google.com/macros/s/AKfycbxTPwf-jhrR8JOoKY5ZLuzlsDgcv3nWILtDPTrYNWZCEPpm2rkpXTn-sPAdFaUyy0z_uw/exec';
const PREFIX = 'LH_STUDENT_PROFILE_V3|2026-2027|5A3|';
const CACHE_TTL_MS = 60 * 1000;
const STALE_TTL_MS = 5 * 60 * 1000;
const UPSTREAM_TIMEOUT_MS = 8000;

let memoryCache = { data: null, storedAt: 0 };
let inFlight = null;

const clean = value => String(value ?? '').trim().replace(/\s+/g, ' ');
const tokenForStudent = id => createHash('sha256').update(PREFIX + clean(id), 'utf8').digest('hex');
const pick = (obj, keys) => { const out = {}; for (const key of keys) if (obj?.[key] !== undefined && obj?.[key] !== null && obj[key] !== '') out[key] = obj[key]; return out; };
const byStudent = (list, sid, name, keys) => (Array.isArray(list) ? list : [])
  .filter(x => clean(x?.studentId) ? clean(x.studentId) === sid : clean(x?.studentName) === name)
  .map(x => pick(x, keys));

// Dữ liệu trang link chỉ hiển thị ngày, lỗi, mức độ và ghi chú.
// Một số lần đồng bộ cũ đã tạo ID khác nhau cho cùng một sự kiện; vì vậy cần
// chống trùng theo nội dung hiển thị, nhưng chỉ trong phản hồi trang link.
// Menu quản trị và Google Sheets vẫn giữ nguyên mọi ID và mọi dòng gốc.
const violationDateKey = value => {
  const raw = clean(value);
  if (!raw) return '';
  let match = raw.match(/^(\\d{4})-(\\d{1,2})-(\\d{1,2})$/);
  if (match) return `${match[1]}-${String(match[2]).padStart(2, '0')}-${String(match[3]).padStart(2, '0')}`;
  match = raw.match(/^(\\d{1,2})[\\/-](\\d{1,2})[\\/-](\\d{4})$/);
  if (match) return `${match[3]}-${String(match[2]).padStart(2, '0')}-${String(match[1]).padStart(2, '0')}`;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(parsed);
  const part = type => parts.find(item => item.type === type)?.value || '';
  return `${part('year')}-${part('month')}-${part('day')}`;
};

const violationTextKey = value => clean(value)
  .normalize('NFD')
  .replace(/[\\u0300-\\u036f]/g, '')
  .replace(/đ/g, 'd').replace(/Đ/g, 'D')
  .toLocaleLowerCase('vi')
  .replace(/[^\\p{L}\\p{N}]+/gu, ' ')
  .trim();

const byStudentUniqueEvent = (list, sid, name, keys) => {
  const matches = (Array.isArray(list) ? list : [])
    .filter(x => clean(x?.studentId) ? clean(x.studentId) === sid : clean(x?.studentName) === name);

  // Bước 1: cùng ID chỉ giữ một phiên bản mới nhất.
  const byId = new Map();
  const noId = [];
  for (const row of matches) {
    const id = clean(row?.id);
    if (!id) {
      noId.push(row);
      continue;
    }
    const stamp = Date.parse(row?.updatedAt || row?.createdAt || row?.date || '') || 0;
    const previous = byId.get(id);
    if (!previous || stamp >= previous.stamp) byId.set(id, { row, stamp });
  }

  // Bước 2: khác ID nhưng cùng ngày + nội dung + mức độ + ghi chú
  // thì chỉ hiện một lần trong trang link. Không gộp khi khác ngày/lỗi/mức độ/ghi chú.
  const candidates = [...byId.values()].map(item => item.row).concat(noId);
  const byVisibleEvent = new Map();
  const keepSeparately = [];
  for (const row of candidates) {
    const date = violationDateKey(row?.date);
    const type = violationTextKey(row?.type || 'Ghi nhận');
    if (!date || !type) {
      keepSeparately.push(row);
      continue;
    }
    const level = violationTextKey(row?.level || 'Chưa xác định');
    const note = violationTextKey(row?.note || '');
    const signature = [date, type, level, note].join('|');
    const stamp = Date.parse(row?.updatedAt || row?.createdAt || '') || 0;
    const previous = byVisibleEvent.get(signature);
    if (!previous || stamp >= previous.stamp) byVisibleEvent.set(signature, { row, stamp });
  }

  return [...byVisibleEvent.values()].map(item => pick(item.row, keys))
    .concat(keepSeparately.map(row => pick(row, keys)));
};

const dedupeLearning = rows => {
  const latest = new Map();
  for (const row of rows) {
    const stage = clean(row.stage) || 'NO_STAGE';
    const category = clean(row.category) || 'MON_HOC';
    const item = clean(row.item || row.subject);
    const key = [stage, category, item].join('|').toLocaleLowerCase('vi');
    const stamp = Date.parse(row.updatedAt || row.importedAt || row.createdAt || row.date || '') || 0;
    const previous = latest.get(key);
    if (!previous || stamp >= previous.stamp) latest.set(key, { row, stamp });
  }
  return [...latest.values()].map(x => x.row);
};

function parsePayload(text) {
  const value = String(text ?? '').trim().replace(/^\uFEFF/, '');
  try { return JSON.parse(value); } catch (_) {}
  const start = value.indexOf('(');
  const end = value.lastIndexOf(')');
  if (start >= 0 && end > start) {
    try { return JSON.parse(value.slice(start + 1, end)); } catch (_) {}
  }
  return null;
}

async function fetchUpstream() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const response = await fetch(`${UPSTREAM}?action=get_all&_=${Date.now()}`, {
      redirect: 'follow',
      cache: 'no-store',
      signal: controller.signal,
      headers: {
        Accept: 'application/json,text/plain,*/*',
        'User-Agent': 'Mozilla/5.0 (compatible; StudentProfileProxy/3.0)'
      }
    });
    const text = await response.text();
    const data = parsePayload(text);
    if (!response.ok || !data?.ok) throw new Error(`Google Apps Script HTTP ${response.status}`);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function getData() {
  const now = Date.now();
  if (memoryCache.data && (now - memoryCache.storedAt) < CACHE_TTL_MS) return memoryCache.data;
  if (inFlight) return inFlight;

  inFlight = (async () => {
    try {
      const data = await fetchUpstream();
      memoryCache = { data, storedAt: Date.now() };
      return data;
    } catch (error) {
      if (memoryCache.data && (Date.now() - memoryCache.storedAt) < STALE_TTL_MS) {
        console.warn('[student-data] using stale cache:', error?.message || error);
        return memoryCache.data;
      }
      throw error;
    } finally {
      inFlight = null;
    }
  })();

  return inFlight;
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'Method Not Allowed' });

  const token = clean(req.query?.t || '');
  if (!token) return res.status(400).json({ ok: false, error: 'Thiếu mã truy cập cá nhân.' });

  try {
    const data = await getData();
    const students = Array.isArray(data.HOC_SINH) ? data.HOC_SINH : [];
    const student = students.find(s => clean(s?.id) && tokenForStudent(s.id) === token);
    if (!student) return res.status(404).json({ ok: false, error: 'Mã truy cập không hợp lệ hoặc liên kết đã thay đổi.' });
    if (student.shareEnabled === false) return res.status(403).json({ ok: false, error: 'Liên kết hồ sơ hiện đang được khóa.' });

    const sid = clean(student.id), name = clean(student.name);
    return res.status(200).json({
      ok: true,
      student: pick(student, ['id', 'name', 'gender', 'birthDate']),
      DIEM_DANH: byStudent(data.DIEM_DANH, sid, name, ['date', 'status', 'note']),
      VI_PHAM: byStudentUniqueEvent(data.VI_PHAM, sid, name, ['date', 'type', 'level', 'action', 'note', 'status']),
      KHEN_THUONG: byStudent(data.KHEN_THUONG, sid, name, ['date', 'type', 'formType', 'note']),
      HOC_TAP: dedupeLearning(byStudent(data.HOC_TAP, sid, name, ['date', 'subject', 'result', 'score', 'level', 'note', 'stage', 'category', 'item', 'sourceType', 'sourceFile', 'updatedAt', 'createdAt', 'importedAt'])),
      TIEN_BO: byStudent(data.TIEN_BO, sid, name, ['date', 'category', 'level', 'score', 'result', 'note']),
      NHAN_XET: (Array.isArray(data.NHAN_XET) ? data.NHAN_XET : [])
        .filter(x => (clean(x?.studentId) === sid || clean(x?.studentName) === name) && x?.visibleToStudent !== false)
        .map(x => pick(x, ['date', 'subject', 'content', 'level', 'note']))
    });
  } catch (error) {
    console.error('[student-data]', error?.message || error);
    return res.status(502).json({ ok: false, error: 'Không truy cập được nguồn dữ liệu Google.' });
  }
};