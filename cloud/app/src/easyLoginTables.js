/** Bảng của đăng nhập dễ (easyLogin.js). Tách riêng để db.js không phải nạp phần route. */
export function initEasyLoginTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS login_identities (
      provider TEXT NOT NULL, subject TEXT NOT NULL, user_id INTEGER NOT NULL, hint TEXT, created_at INTEGER NOT NULL,
      PRIMARY KEY (provider, subject)
    );
    CREATE INDEX IF NOT EXISTS idx_login_identity_user ON login_identities (user_id);
    CREATE TABLE IF NOT EXISTS login_codes (
      phone_hmac TEXT NOT NULL, purpose TEXT NOT NULL, user_id INTEGER, code_hmac TEXT NOT NULL,
      expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (phone_hmac, purpose)
    );
    CREATE TABLE IF NOT EXISTS login_code_sends (phone_hmac TEXT NOT NULL, ip TEXT NOT NULL, ts INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_login_code_sends ON login_code_sends (ts);
    CREATE TABLE IF NOT EXISTS login_telegram (
      token_hash TEXT PRIMARY KEY, challenge TEXT NOT NULL, link_user_id INTEGER, subject TEXT, code_hmac TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, sends INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_login_telegram_challenge ON login_telegram (challenge);
    CREATE TABLE IF NOT EXISTS oauth_states (
      state_hash TEXT PRIMARY KEY, provider TEXT NOT NULL, challenge TEXT NOT NULL, verifier TEXT NOT NULL, nonce TEXT NOT NULL,
      link_user_id INTEGER, subject TEXT, ticket_hash TEXT, expires_at INTEGER NOT NULL
    );
  
    CREATE TABLE IF NOT EXISTS qr_logins (
      id TEXT PRIMARY KEY, challenge TEXT NOT NULL, pin_hash TEXT NOT NULL, status TEXT NOT NULL,
      user_id INTEGER, ip TEXT, agent TEXT, device_id TEXT, sid TEXT, attempts INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, scanned_at INTEGER, approved_at INTEGER, used_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_qr_logins_user ON qr_logins (user_id, status);
  `);
}
