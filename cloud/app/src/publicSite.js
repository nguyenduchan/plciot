/**
 * Trang giới thiệu (thư mục site/) phục vụ ở tên miền gốc, vd. dieukhientudong.net; dashboard ở tên miền khác (plc.…).
 * Đặt TRƯỚC mọi middleware khác: tên miền giới thiệu CHỈ đọc file tĩnh và bảng giá (tính từ cấu hình), không chạm tới đăng nhập hay dữ liệu.
 *   SITE_HOSTS  danh sách tên miền, cách nhau bằng dấu phẩy; để trống = tắt.   SITE_DIR  thư mục site.
 */
import express from 'express';
import fs from 'node:fs';
import { priceList, quote } from './planQuote.js';

export function publicSite({ hosts = process.env.SITE_HOSTS || '', dir = process.env.SITE_DIR || '' } = {}) {
  const names = new Set(String(hosts).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
  if (!names.size || !dir || !fs.existsSync(dir)) return (_req, _res, next) => next();
  const files = express.static(dir, { index: 'index.html', redirect: false, setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') });
  return (req, res, next) => {
    const host = String(req.headers.host || '').split(':')[0].toLowerCase();
    if (!names.has(host)) return next();
    let scheme = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    try { scheme = JSON.parse(req.headers['cf-visitor']).scheme || scheme; } catch { /* không qua Cloudflare */ }
    if (scheme === 'http') return res.redirect(301, `https://${[...names].find((n) => n === host)}/`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    if (scheme === 'https') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).end();
    if (req.path === '/bang-gia.json') {
      const r = req.query.plan ? quote(req.query) : priceList();
      res.setHeader('Cache-Control', 'no-cache');
      return res.status(r.error ? 400 : 200).json(r);
    }
    return files(req, res, () => res.status(404).type('text/plain; charset=utf-8').send('Không tìm thấy trang.'));
  };
}
