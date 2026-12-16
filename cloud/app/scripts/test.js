import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeFileSync } from 'node:fs';

const root = fileURLToPath(new URL('../', import.meta.url));
const tests = [
  'scripts/smoke-bundle-cache.js',
  '../../packages/security/test/smoke-device-proof.js',
  '../../packages/security/test/smoke-session.js',
  '../../packages/security/test/smoke-security.js',
  'scripts/smoke-server.js',
  'scripts/smoke-register.js',
  'scripts/smoke-child-control.js',
  'scripts/smoke-device-claim.js',
  'scripts/smoke-admin-hardware.js',
  'scripts/smoke-ui-contract.js',
  'scripts/smoke-gateway-config.js',
  'scripts/smoke-nocode.js',
  'scripts/smoke-gateway-enroll.js',
  'scripts/smoke-gateway-rebind.js',
  'scripts/smoke-gateway-transfer.js',
  'scripts/smoke-gateway-transfer-holder.js',
  'scripts/smoke-gateway-qr.js',
  'scripts/smoke-control.js',
  'scripts/smoke-sites.js',
  'scripts/smoke-push.js',
  'scripts/smoke-roles.js',
  'scripts/smoke-contract.js',
  'scripts/smoke-mqtt-id-lifecycle.js',
  'scripts/smoke-shards.js',
  'scripts/smoke-db-export.js',
  'scripts/smoke-partner-api.js',
  'scripts/smoke-entitlements.js',
  'scripts/smoke-deploy-mode.js',
  'scripts/smoke-device-binding.js',
  'scripts/smoke-policy.js',
  'scripts/smoke-deploy.js',
  'scripts/smoke-gateway-solutions.js',
  'scripts/smoke-gateway-solution-lock.js',
  'scripts/smoke-debug-trace.js',
  'scripts/smoke-retention.js',
];

const reportPath = process.argv.find((argument) => argument.startsWith('--report='))?.slice('--report='.length);
const report = { startedAt: new Date().toISOString(), status: 'running', total: tests.length, passed: [] };
const saveReport = () => { if (reportPath) writeFileSync(reportPath, JSON.stringify(report, null, 2)); };
saveReport();
let passed = 0;
for (const test of tests) {
  const result = spawnSync(process.execPath, [test], {
    cwd: root, encoding: 'utf8', windowsHide: true,
    timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
  });
  if (result.status !== 0 || result.error) {
    report.status = 'failed';
    report.failed = test;
    report.exitCode = result.status;
    saveReport();
    console.error(`FAIL ${test}`);
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.error) console.error(result.error.message);
    if (result.signal) console.error(`Terminated by ${result.signal}`);
    process.exit(1);
  }
  passed++;
  report.passed.push(test);
  saveReport();
  console.log(`PASS ${test}`);
}
report.status = 'passed';
report.finishedAt = new Date().toISOString();
saveReport();
console.log(`All ${passed}/${tests.length} test groups passed`);