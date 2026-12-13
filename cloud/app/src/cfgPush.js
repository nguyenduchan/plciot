// Server ĐẨY cấu hình xuống board Waveshare qua MQTT (rpc có chữ ký server, mã duyệt "cfg", route /api/cfgpush) — thay cho việc board
// hỏi lại bằng HTTPS mỗi 5 phút: mỗi phiên TLS làm RAM trong của board tụt ~58 KB trong vài giây (đo bằng debug "mem", mcu-0.7.4-dev).
// Chỉ đẩy khi nội dung ĐỔI (so băm) hoặc board chưa nhận lần nào kể từ khi server chạy; lỗi (board mất mạng) thì thử lại ở nhịp sau.
// Board chưa có chủ vẫn hỏi bằng HTTPS (cần biết lúc được nhận) — xem gateway-mcu/src/cloud.cpp.
import crypto from 'node:crypto';
import { callGateway, isGatewayOffline } from './remoteAdmin.js';
import { configKitFor } from './gatewayEnroll.js';
import { cfgPushTakeForgotten } from './cfgPushState.js';

export const CFGPUSH_MIN_VERSION = [0, 7, 6];   // bản firmware đầu tiên có /api/cfgpush
// ONLINE_MS chỉ loại gateway bỏ hẳn; "đang online" do isGatewayOffline (status / di chúc MQTT) quyết định. Không dùng last_seen ngắn hạn: board chưa có cấu hình thì
// IM LẶNG (không telemetry) nên last_seen cũ — đúng lúc cần được đẩy cấu hình (vòng luẩn quẩn, 2026-12-13).
const TICK_MS = 60_000, RESEND_MS = 6 * 3_600_000, ONLINE_MS = 7 * 86_400_000, MAX_PER_TICK = 4;

export function canCfgPush(version) {
  const m = /^mcu-(\d+)\.(\d+)\.(\d+)/.exec(String(version || ''));
  if (!m) return false;
  for (let i = 0; i < 3; i++) { const a = Number(m[i + 1]), b = CFGPUSH_MIN_VERSION[i]; if (a !== b) return a > b; }
  return true;
}

/** Phần của kit mà board dùng (refreshApply) — băm phần này, không băm cả kit (có trường thay đổi mỗi lần). */
export function cfgPayload(kit) {
  if (!kit) return null;
  if (kit.blocked) return { blocked: true };
  const { cmdKey, storeEveryMs, telemetryMinMs, retentionDays, claimed, solution, mqtt } = kit;
  const { clientIdHint: _hint, ...mqttStable } = mqtt || {};   // clientIdHint đổi ngẫu nhiên mỗi lần dựng kit — không phải cấu hình
  return { cmdKey, storeEveryMs, telemetryMinMs, retentionDays, claimed, solution, mqtt: mqtt ? mqttStable : mqtt };
}

export function mountCfgPush({ db }) {
  const sent = new Map();   // site/device → { hash, at }
  let busy = false;
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const rows = db.prepare(`SELECT c.site, c.device, c.version, d.mqtt_id AS mqttId FROM gateway_clients c
        JOIN devices d ON d.site = c.site AND d.device = c.device
        WHERE c.version LIKE 'mcu-%' AND c.last_seen > ? AND d.mqtt_id IS NOT NULL`).all(Date.now() - ONLINE_MS);
      let n = 0;
      for (const r of rows) {
        if (n >= MAX_PER_TICK) break;
        if (!canCfgPush(r.version) || isGatewayOffline(r.mqttId)) continue;
        const payload = cfgPayload(configKitFor(db, r.site, r.device));
        if (!payload) continue;
        const body = JSON.stringify(payload);
        const hash = crypto.createHash('sha1').update(body).digest('hex');
        const key = `${r.site}/${r.device}`;
        if (cfgPushTakeForgotten(key)) sent.delete(key);   // board vừa đăng ký lại: chắc chắn mất cấu hình đã nhận
        const was = sent.get(key);
        if (was && was.hash === hash && Date.now() - was.at < RESEND_MS) continue;
        n += 1;
        const res = await callGateway(r.mqttId, { method: 'POST', path: '/api/cfgpush', body, label: 'server:cfg', mcu: true, appr: 'cfg' });
        if (res.status === 200) sent.set(key, { hash, at: Date.now() });
        else console.error('[cfgPush]', key, res.status, String(res.body).slice(0, 120));
      }
    } catch (e) { console.error('[cfgPush] tick', e.message); } finally { busy = false; }
  }
  setInterval(tick, TICK_MS).unref?.();
  return { tick, sent };
}
