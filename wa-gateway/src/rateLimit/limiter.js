const { getDb } = require('../db/connection');

/**
 * Implementasi aturan anti-ban bagian 7:
 *  - Rate limit per nomor tujuan (default 5 pesan/menit, fixed window)
 *  - Warm-up: batas total outbound terkirim per hari (default 50, 0 = nonaktif)
 *  - Outbound hanya ke nomor yang pernah punya entry inbound di message_log
 * Semua hitungan per akun WA (`accountId`); batas yang sama berlaku di tiap akun.
 */
function createLimiter({ perMinute, warmupDailyLimit, dayUtcOffsetHours = 7, accountId = 'default' }) {
  const h = dayUtcOffsetHours;
  // Awal hari menurut zona waktu operator (created_at disimpan UTC).
  const startOfDay = `datetime('now','${h >= 0 ? '+' : ''}${h} hours','start of day','${-h >= 0 ? '+' : ''}${-h} hours')`;
  const db = getDb();
  const getRl = db.prepare(
    'SELECT message_count_window, window_started_at FROM rate_limits WHERE account_id = ? AND phone_number = ?'
  );
  const upsertRl = db.prepare(`
    INSERT INTO rate_limits (account_id, phone_number, message_count_window, window_started_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(account_id, phone_number) DO UPDATE SET
      message_count_window = excluded.message_count_window,
      window_started_at = excluded.window_started_at
  `);
  const countTodayStmt = db.prepare(`
    SELECT COUNT(*) AS c FROM message_log
    WHERE account_id = ? AND direction = 'outbound' AND status = 'sent'
      AND created_at >= ${startOfDay}
  `);
  const hasInboundStmt = db.prepare(
    "SELECT 1 FROM message_log WHERE account_id = ? AND direction = 'inbound' AND phone_number = ? LIMIT 1"
  );

  const WINDOW_MS = 60 * 1000;

  /**
   * @param {string} phone - key nomor tujuan (JID)
   * @param {object} opts - { bypassPerNumber: bool } untuk pesan sistem gateway (menu routing)
   * @returns {{allowed: boolean, reason?: string, retryInMs?: number}}
   */
  function checkOutbound(phone, opts = {}) {
    if (!hasInboundStmt.get(accountId, phone)) {
      return { allowed: false, reason: 'no_inbound_history' };
    }
    if (warmupDailyLimit > 0 && countTodayStmt.get(accountId).c >= warmupDailyLimit) {
      return { allowed: false, reason: 'warmup_daily_limit' };
    }
    if (opts.bypassPerNumber) return { allowed: true };

    const now = Date.now();
    let count = 0;
    let started = now;
    const row = getRl.get(accountId, phone);
    if (row && row.window_started_at) {
      const ws = Date.parse(row.window_started_at);
      if (Number.isFinite(ws) && now - ws < WINDOW_MS) {
        count = row.message_count_window || 0;
        started = ws;
      }
    }
    if (count >= perMinute) {
      return { allowed: false, reason: 'rate_limited', retryInMs: WINDOW_MS - (now - started) };
    }
    upsertRl.run(accountId, phone, count + 1, new Date(started).toISOString());
    return { allowed: true };
  }

  return { checkOutbound };
}

module.exports = { createLimiter };
