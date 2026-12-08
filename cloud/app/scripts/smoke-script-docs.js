// Mọi ví dụ trong tài liệu Berry của trang soạn logic (webapp/admin-logic-docs.js) phải chạy được trên máy ảo của board,
// và dòng "# → …" phải đúng với kết quả in ra. Cần trình chạy testcase: PLC_SCRIPT_TEST=<đường dẫn> (mặc định plc-script-test trong PATH).
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const docs = createRequire(import.meta.url)('../../../webapp/admin-logic-docs.js');
const bin = process.env.PLC_SCRIPT_TEST || 'plc-script-test';
let ok = 0;
let bad = 0;

for (const [key, doc] of Object.entries(docs)) {
  for (const item of doc.items) {
    if (!item.code) continue;
    const src = `${item.code}\n`;
    const fields = (item.fields || []).map((k) => `FIELD ${k} 1 0 1 1 0 1 100\n`).join('');
    const input = `SRC ${Buffer.byteLength(src)}\n${src}${fields}LOAD\nTEST doc\nWAIT 2\nEND\n`;
    const r = spawnSync(bin, { input, encoding: 'utf8' });
    if (r.error) { console.error(`Không chạy được ${bin}: ${r.error.message}`); process.exit(2); }
    const out = JSON.parse(r.stdout);
    const printed = (out.tests[0]?.log || '').split('\n').filter((l) => l && !/ DO\d = | = /.test(l)).map((l) => l.replace(/^\[[\d.]+s\] /, ''));
    const want = item.code.split('\n').map((l) => l.split('# → ')[1]).filter((x) => x !== undefined).map((x) => x.trim());
    const got = want.length ? printed : [];
    if (out.ok && JSON.stringify(got) === JSON.stringify(want)) ok += 1;
    else {
      bad += 1;
      console.error(`✖ ${key} / ${item.h}\n  lỗi: ${out.compile || out.tests[0]?.fails || '-'}\n  muốn: ${JSON.stringify(want)}\n  được: ${JSON.stringify(printed)}`);
    }
  }
}
console.log(`script-docs: ${ok} đạt, ${bad} lỗi`);
process.exit(bad ? 1 : 0);
