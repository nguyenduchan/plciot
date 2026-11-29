// ESLint — cổng phát hành cho server (cloud/app, packages/security) + webapp. Chạy qua quality/scan-web-vps.sh (container tạm trên VPS).
// CHÍNH SÁCH (docs/CODE-QUALITY-GATE.md):
//   "error" = BUG thật + BẢO MẬT (eval, Function, Buffer không an toàn, require động, regex ReDoS…) → chặn phát hành.
//   "warn"  = code smell + điểm nóng XSS (innerHTML…) → vào báo cáo; quality/baseline/eslint.json giữ số lượng theo quy tắc — không được tăng.
import js from '@eslint/js';
import security from 'eslint-plugin-security';
import noUnsanitized from 'eslint-plugin-no-unsanitized';
import globals from 'globals';

const bugs = {
  'no-dupe-keys': 'error', 'no-dupe-args': 'error', 'no-dupe-else-if': 'error', 'no-duplicate-case': 'error',
  'no-unreachable': 'error', 'no-self-assign': 'error', 'no-self-compare': 'error', 'no-cond-assign': 'error',
  'valid-typeof': 'error', 'no-unsafe-finally': 'error', 'no-unsafe-negation': 'error', 'no-unsafe-optional-chaining': 'error',
  'use-isnan': 'error', 'no-sparse-arrays': 'error', 'no-func-assign': 'error', 'no-import-assign': 'error',
  'no-compare-neg-zero': 'error', 'no-loss-of-precision': 'error', 'no-async-promise-executor': 'error',
  'no-promise-executor-return': 'off',   // new Promise(r => setTimeout(r, ms)) — cách viết chuẩn, không phải bug
  'require-atomic-updates': 'off', 'no-constant-binary-expression': 'error',
  'no-eval': 'error', 'no-implied-eval': 'error', 'no-new-func': 'error', 'no-script-url': 'error',
  'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none' }], 'no-empty': ['warn', { allowEmptyCatch: true }],
  'no-constant-condition': 'warn', 'no-prototype-builtins': 'warn', 'no-useless-escape': 'warn', 'no-control-regex': 'warn',
};
const sec = {
  'security/detect-eval-with-expression': 'error', 'security/detect-non-literal-require': 'error',
  'security/detect-new-buffer': 'error', 'security/detect-buffer-noassert': 'error', 'security/detect-pseudoRandomBytes': 'error',
  'security/detect-disable-mustache-escape': 'error', 'security/detect-no-csrf-before-method-override': 'error',
  'security/detect-bidi-characters': 'error', 'security/detect-unsafe-regex': 'error',
  'security/detect-child-process': 'warn', 'security/detect-non-literal-fs-filename': 'warn', 'security/detect-non-literal-regexp': 'warn',
  'security/detect-possible-timing-attacks': 'warn', 'security/detect-object-injection': 'off',   // quá nhiều báo nhầm với obj[key] thường
};

export default [
  { ignores: ['**/node_modules/**', '**/vendor/**', '**/*.min.js', '**/data/**'] },
  js.configs.recommended,
  {   // server Node (ES module) — mã chạy thật
    files: ['cloud/app/src/**/*.js', 'packages/security/src/**/*.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: { ...globals.node } },
    plugins: { security },
    rules: { ...bugs, ...sec, 'no-undef': 'error' },
  },
  {   // script vận hành / test / smoke (công cụ dev, không phục vụ người dùng): chỉ quy tắc BUG, không quy tắc bảo mật
    files: ['cloud/app/scripts/**/*.js', 'cloud/app/scripts/**/*.mjs', 'packages/security/test/**/*.js', 'packages/security/scripts/**/*.js', 'webapp/test/**/*.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: { ...globals.node, fetch: 'readonly' } },
    rules: { ...bugs, 'no-undef': 'error', 'no-self-compare': 'off' },   // so sánh hai lần gọi hàm (kiểm ngẫu nhiên) là cố ý
  },
  {   // thư viện bảo mật phía trình duyệt (chép sang webapp/security — script thường)
    files: ['packages/security/client/**/*.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'script', globals: { ...globals.browser } },
    plugins: { security, 'no-unsanitized': noUnsanitized },
    rules: { ...bugs, ...sec, 'no-undef': 'off', 'no-redeclare': 'off', 'no-unsanitized/method': 'warn', 'no-unsanitized/property': 'warn' },
  },
  {   // webapp (script thường, biến toàn cục dùng chung giữa các file → không kiểm no-undef)
    files: ['webapp/**/*.js'],
    ignores: ['webapp/test/**'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'script', globals: { ...globals.browser } },
    plugins: { security, 'no-unsanitized': noUnsanitized },
    rules: { ...bugs, ...sec, 'no-undef': 'off', 'no-redeclare': 'off',
      'no-unsanitized/method': 'warn', 'no-unsanitized/property': 'warn' },   // điểm nóng XSS: baseline, giảm dần (đã có esc())
  },
];
