import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// Test mô hình giấy phép theo thiết bị (mặc định đã tắt): bật lại bằng file gói riêng. Import TRƯỚC mọi module của src/.
const plans = JSON.parse(fs.readFileSync(new URL('../../config/plans.json', import.meta.url), 'utf8'));
plans.gatewayLicense.enabled = true;
plans.tagPlans.enabled = false;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plans-lic-'));
process.env.PLANS_FILE = path.join(dir, 'plans.json');
fs.writeFileSync(process.env.PLANS_FILE, JSON.stringify(plans));
