/**
 * Chứng chỉ xuất xưởng của board (docs/FACTORY-CERT.md): { p: b64u(payload JSON), s: b64u(chữ ký) }, ký ECDSA P-256 trên "fcert1|<p>".
 * Chứng chỉ chỉ nói "máy này là gì" và không phải bí mật: dùng được hay không là do pk trong đó trùng khoá máy đang chứng minh.
 * FACTORY_CERT=require (mặc định): register / rebind bị từ chối nếu máy không có chứng chỉ; log = chỉ ghi nhận; off = tắt.
 * Ngoại lệ không cần chứng chỉ (gateway PC): FACTORY_CERT_ALLOW="HW1,HW2".
 */
import crypto from 'node:crypto';
import { rateLimit, clientIp, audit } from '@plciot/security';
import { parsePubkey, verifyProof } from './gatewayKey.js';
import { isHwBlocked, BLOCKED } from './hwBlock.js';

/** Khoá công khai ký chứng chỉ: kid → SPKI base64url. Khoá riêng CHỈ nằm trên VPS /root/.plciot/factory-sign.pem. */
const TRUSTED_KEYS = Object.freeze({
  f1: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE7CK4i1aDoQPPfqjgiz-3W6fAhQvpWv5v3pjrk8z-ZGuUYigpj3GbkPePsQXFZPXwZE6fDRIDYICZNdBG3vH_pA',
});

/** FACTORY_CERT_PUBKEYS="kid=spki,kid2=spki" thêm khoá (dùng cho test, hoặc đổi khoá không cần sửa code). */
function trustedKey(kid) {
  const extra = String(process.env.FACTORY_CERT_PUBKEYS || '').split(',').map((s) => s.trim().split('='));
  const found = extra.find(([k, v]) => k === kid && v);
  if (found) return parsePubkey(found[1]);
  return Object.hasOwn(TRUSTED_KEYS, kid) ? parsePubkey(TRUSTED_KEYS[kid]) : null;
}

export function factoryCertMode() {
  const m = String(process.env.FACTORY_CERT || '').trim().toLowerCase();
  return m === 'off' || m === 'log' ? m : 'require';
}

export const CERT_REQUIRED = Object.freeze({ error: 'factory_cert_required', status: 403 });

/** Chế độ require: máy được đăng ký khi gửi chứng chỉ đúng, đã có trong sổ, hoặc nằm trong danh sách cho phép. */
export function factoryCertDenied(db, body) {
  if (factoryCertMode() !== 'require') return false;
  const pk = parsePubkey(body?.pubkey);
  if (!pk) return false;   // khoá hỏng: để route báo lỗi khoá như cũ
  if (verifyFactoryCert(body.fc, body.pubkey).ok) return false;
  const allow = String(process.env.FACTORY_CERT_ALLOW || '').toUpperCase().split(',').map((s) => s.trim());
  if (allow.includes(pk.hw)) return false;
  initFactoryCertTable(db);
  return db.prepare('SELECT pubkey FROM factory_boards WHERE hw = ?').get(pk.hw)?.pubkey !== pk.spki;
}

const ready = new WeakSet();
export function initFactoryCertTable(db) {
  if (ready.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS factory_boards (
    hw TEXT PRIMARY KEY,
    pubkey TEXT NOT NULL,
    mac TEXT,
    model TEXT,
    rev TEXT,
    batch TEXT,
    cert TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`);
  ready.add(db);
}

const B64U = /^[A-Za-z0-9_-]+$/;
const text = (v, n) => String(v ?? '').slice(0, n);

/**
 * Kiểm chứng chỉ. pubkey (nếu đưa vào) phải trùng pk trong chứng chỉ.
 * @returns {{ ok: true, hw, spki, mac, model, rev, batch, at, cert } | { ok: false, error }}
 */
export function verifyFactoryCert(fc, pubkey) {
  const p = fc?.p; const s = fc?.s;
  if (typeof p !== 'string' || typeof s !== 'string' || p.length > 1024 || s.length > 128 || !B64U.test(p) || !B64U.test(s)) return { ok: false, error: 'bad_format' };
  let d;
  try { d = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')); } catch { return { ok: false, error: 'bad_format' }; }
  if (d?.v !== 1) return { ok: false, error: 'bad_version' };
  const key = trustedKey(String(d.kid || ''));
  if (!key) return { ok: false, error: 'unknown_kid' };
  const sig = Buffer.from(s, 'base64url');
  let good = false;
  try { good = sig.length === 64 && crypto.verify('sha256', Buffer.from(`fcert1|${p}`, 'utf8'), { key: key.key, dsaEncoding: 'ieee-p1363' }, sig); } catch { good = false; }
  if (!good) return { ok: false, error: 'bad_signature' };
  const pk = parsePubkey(d.pk);
  if (!pk) return { ok: false, error: 'bad_pubkey' };
  if (pubkey !== undefined && parsePubkey(pubkey)?.spki !== pk.spki) return { ok: false, error: 'pubkey_mismatch' };
  return {
    ok: true, hw: pk.hw, spki: pk.spki,
    mac: text(d.mac, 17), model: text(d.model, 40), rev: text(d.rev, 16), batch: text(d.batch, 24),
    at: Number(d.at) || 0, cert: JSON.stringify({ p, s }),
  };
}

/** Ghi sổ xuất xưởng (chỉ gọi với kết quả ok của verifyFactoryCert). Cấp lại cho cùng máy thì ghi đè. */
export function saveFactoryBoard(db, v, now = Date.now()) {
  initFactoryCertTable(db);
  db.prepare(`INSERT INTO factory_boards (hw, pubkey, mac, model, rev, batch, cert, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(hw) DO UPDATE SET mac = excluded.mac, model = excluded.model, rev = excluded.rev, batch = excluded.batch, cert = excluded.cert`)
    .run(v.hw, v.spki, v.mac, v.model, v.rev, v.batch, v.cert, v.at || now);
}

export function factoryBoard(db, hw) {
  initFactoryCertTable(db);
  return db.prepare('SELECT hw, mac, model, rev, batch, created_at AS at FROM factory_boards WHERE hw = ?').get(String(hw || '')) || null;
}

/**
 * Gọi từ register / rebind: ghi nhận đúng / sai / thiếu chứng chỉ. KHÔNG bao giờ chặn hay làm hỏng việc đăng ký.
 * Chưa kiểm chữ ký khoá máy ở đây (route làm sau đó) — không sao: chỉ chứng chỉ do khoá xuất xưởng ký mới vào sổ.
 */
export function noteFactoryCert(db, body, { userId = null, ip = '', via = 'register' } = {}) {
  if (factoryCertMode() === 'off') return null;
  try {
    const pk = parsePubkey(body?.pubkey);
    if (!pk) return null;
    let result = 'missing';
    if (body.fc !== undefined) {
      const v = verifyFactoryCert(body.fc, body.pubkey);
      if (v.ok) { saveFactoryBoard(db, v); result = 'ok'; } else result = v.error;
    }
    audit(db, 'factory_cert', { userId, ip, detail: `${via} ${pk.hw} ${result}` });
    return result;
  } catch (e) { console.error('factory cert', e.message); return null; }
}

/** Board mất NVS xin lại chứng chỉ đã ghi sổ: chứng minh giữ khoá riêng bằng chữ ký "fcert|<ts>". */
export function fetchFactoryCert(db, body = {}) {
  const pk = parsePubkey(body.pubkey);
  if (!pk) return { error: 'invalid_pubkey', status: 400 };
  if (!verifyProof(body.pubkey, `fcert|${body.ts}`, body.sig, body.ts)) return { error: 'invalid_proof', status: 401 };
  if (isHwBlocked(db, pk.hw)) return BLOCKED;
  initFactoryCertTable(db);
  const row = db.prepare('SELECT cert, pubkey FROM factory_boards WHERE hw = ?').get(pk.hw);
  if (!row || row.pubkey !== pk.spki) return { error: 'not_found', status: 404 };
  return { ok: true, fc: JSON.parse(row.cert) };
}

export function mountFactoryCert(app, { db }) {
  const limit = rateLimit({ windowMs: 60_000, max: Number(process.env.RATE_LIMIT_FACTORY_CERT || 6), keyFn: (req) => `${clientIp(req)}:factory-cert` });
  app.post('/api/v1/gateway/factory-cert', limit, (req, res) => {
    const r = fetchFactoryCert(db, req.body || {});
    if (r.error) return res.status(r.status || 400).json({ error: r.error });
    return res.json(r);
  });
}
