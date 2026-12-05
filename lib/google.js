/**
 * Đọc Google Sheet bằng Service Account (không cần chia sẻ công khai "Bất kỳ ai có đường liên kết").
 * Chạy trên Cloudflare Pages Functions: ký JWT bằng WebCrypto, không dùng thư viện ngoài.
 *
 * Biến môi trường (Cloudflare → Settings → Variables and Secrets, kiểu Secret):
 *   GOOGLE_SERVICE_ACCOUNT_JSON = nội dung file JSON khoá của service account
 *   (hoặc GOOGLE_SERVICE_ACCOUNT_EMAIL + GOOGLE_PRIVATE_KEY)
 * Service account phải được chia sẻ Sheet (quyền Người xem là đủ).
 *
 * Cách đọc 1 tab:
 *   1. Xuất CSV của tab kèm token (nhanh, Function không phải xử lý dữ liệu → giữ CPU thấp).
 *   2. Nếu Google không trả CSV → Sheets API values.get rồi tự dựng CSV (dự phòng).
 */

const SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly https://www.googleapis.com/auth/drive.readonly';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://sheets.googleapis.com/v4/spreadsheets';
const UA = 'thong-ke-nscn/1.1';

let token = null;     // { value, exp, email }
let signKey = null;   // { pem, key }
const titles = new Map(); // sheetId → Map(gid → tên tab)

/** Thông tin service account từ biến môi trường; null nếu chưa cấu hình. */
export function credentials(env) {
  if (env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    let j;
    try { j = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON); } catch { throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON không phải JSON hợp lệ'); }
    if (!j.client_email || !j.private_key) throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON thiếu client_email / private_key');
    return { email: j.client_email, key: j.private_key };
  }
  const email = env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const key = String(env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  return email && key ? { email, key } : null;
}

const b64url = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const b64urlText = (str) => b64url(new TextEncoder().encode(str));

async function importKey(pem) {
  if (signKey?.pem === pem) return signKey.key;
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  signKey = { pem, key };
  return key;
}

/** Access token (cache trong isolate tới gần hết hạn). */
export async function accessToken(cred) {
  if (token && token.email === cred.email && token.exp > Date.now() + 60_000) return token.value;
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64urlText(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64urlText(JSON.stringify({
    iss: cred.email, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600,
  }))}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', await importKey(cred.key), new TextEncoder().encode(unsigned));
  const r = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${b64url(new Uint8Array(sig))}` }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Không lấy được token Google: ${j.error_description || j.error || r.status}`);
  token = { value: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000, email: cred.email };
  return token.value;
}

const isCsv = (res) => res.ok && (res.headers.get('content-type') || '').includes('csv');

/** Gọi Sheets API (JSON). */
async function api(path, tok) {
  const r = await fetch(`${API}/${path}`, { headers: { Authorization: `Bearer ${tok}`, 'User-Agent': UA } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    if (r.status === 403 || r.status === 404) throw new Error(`Service account chưa được chia sẻ Google Sheet (HTTP ${r.status})`);
    if (r.status === 429) throw new Error('Google Sheets đang giới hạn tần suất (429)');
    throw new Error(`Google Sheets API lỗi: ${j.error?.message || r.status}`);
  }
  return j;
}

async function tabTitle(sheetId, gid, tok) {
  let m = titles.get(sheetId);
  if (!m?.has(String(gid))) {
    const j = await api(`${sheetId}?fields=sheets.properties(sheetId,title)`, tok);
    m = new Map((j.sheets || []).map((s) => [String(s.properties.sheetId), s.properties.title]));
    titles.set(sheetId, m);
  }
  const t = m.get(String(gid));
  if (!t) throw new Error(`Không thấy tab gid=${gid} trong Google Sheet`);
  return t;
}

const csvCell = (v) => {
  const s = v == null ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** Dự phòng: đọc giá trị (đã định dạng, giống bản xuất CSV) qua Sheets API rồi dựng CSV. */
async function csvViaApi(sheetId, gid, tok) {
  const title = await tabTitle(sheetId, gid, tok);
  const range = encodeURIComponent(`'${title.replace(/'/g, "''")}'`);
  const j = await api(`${sheetId}/values/${range}?valueRenderOption=FORMATTED_VALUE&majorDimension=ROWS`, tok);
  const text = (j.values || []).map((row) => row.map(csvCell).join(',')).join('\n');
  return new TextEncoder().encode(text).buffer;
}

/**
 * Đọc 1 tab dạng CSV (ArrayBuffer).
 * Có service account → đọc riêng tư. Chưa cấu hình → đọc link công khai như cũ (cần Sheet đang chia sẻ công khai).
 * @returns {{ body: ArrayBuffer, auth: 'service-account' | 'public' }}
 */
export async function readCsv(env, sheetId, gid) {
  const url = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv&gid=${gid}`;
  const cred = credentials(env);
  if (!cred) {
    const res = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': UA } });
    if (res.status === 429) throw new Error('Google Sheets đang giới hạn tần suất (429)');
    if (!isCsv(res)) throw new Error('Không đọc được CSV – chưa cấu hình GOOGLE_SERVICE_ACCOUNT_JSON và Sheet không chia sẻ công khai');
    return { body: await res.arrayBuffer(), auth: 'public' };
  }
  let tok = await accessToken(cred);
  let res = await fetch(url, { redirect: 'follow', headers: { Authorization: `Bearer ${tok}`, 'User-Agent': UA } });
  if (res.status === 401) { token = null; tok = await accessToken(cred); res = await fetch(url, { redirect: 'follow', headers: { Authorization: `Bearer ${tok}`, 'User-Agent': UA } }); }
  if (res.status === 429) throw new Error('Google Sheets đang giới hạn tần suất (429)');
  if (isCsv(res)) return { body: await res.arrayBuffer(), auth: 'service-account' };
  return { body: await csvViaApi(sheetId, gid, tok), auth: 'service-account' };
}
