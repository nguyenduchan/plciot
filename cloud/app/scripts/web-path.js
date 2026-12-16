// CLI: node scripts/web-path.js status | direct | cf [--now] [--no-mqtt] | apply   (chạy trong container: cloud/scripts/web-path.sh)
import { status, setMode, apply } from '../src/webPath.js';
import { initDirectMqtt } from '../src/directMqtt.js';

initDirectMqtt(process.env.DATA_DIR || './data');

const [cmd, ...flags] = process.argv.slice(2);
const now = flags.includes('--now');
const mqtt = flags.includes('--no-mqtt') ? false : undefined;   // mặc định theo tuỳ chọn đã lưu (đổi cả MQTT thẳng của board)
try {
  let r;
  if (cmd === 'status') r = await status();
  else if (cmd === 'direct' || cmd === 'cf') r = await setMode(cmd, { by: 'cli', stopAfterSec: now ? 0 : 5, mqtt });
  else if (cmd === 'apply') r = await apply();
  else { console.error('dùng: status | direct | cf [--now] | apply'); process.exit(2); }
  console.log(JSON.stringify(r, null, 2));
  if (cmd === 'cf' && !now) await new Promise((x) => setTimeout(x, 7000));   // chờ hẹn giờ dừng Caddy chạy xong trước khi thoát
} catch (e) { console.error(e.message); process.exit(1); }
