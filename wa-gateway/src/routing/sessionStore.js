const { getDb } = require('../db/connection');

/**
 * Session mapping: nomor -> aplikasi aktif, TTL 30 menit (desain bagian 5 poin 2 & 5).
 * Waktu disimpan sebagai ISO string UTC dari JS agar parsing konsisten.
 */
function createSessionStore({ ttlMinutes }) {
  const db = getDb();
  const getStmt = db.prepare(
    'SELECT active_app, last_activity_at FROM sessions WHERE phone_number = ?'
  );
  const upsertStmt = db.prepare(`
    INSERT INTO sessions (phone_number, active_app, last_activity_at)
    VALUES (?, ?, ?)
    ON CONFLICT(phone_number) DO UPDATE SET
      active_app = excluded.active_app,
      last_activity_at = excluded.last_activity_at
  `);
  const touchStmt = db.prepare(
    'UPDATE sessions SET last_activity_at = ? WHERE phone_number = ?'
  );

  const ttlMs = ttlMinutes * 60 * 1000;

  function getActiveApp(phone) {
    const row = getStmt.get(phone);
    if (!row || !row.active_app || !row.last_activity_at) return null;
    const last = Date.parse(row.last_activity_at);
    if (!Number.isFinite(last) || Date.now() - last > ttlMs) return null;
    // reset TTL setiap pesan baru (desain bagian 5 poin 5)
    touchStmt.run(new Date().toISOString(), phone);
    return row.active_app;
  }

  function setActiveApp(phone, app) {
    upsertStmt.run(phone, app, new Date().toISOString());
  }

  function clear(phone) {
    upsertStmt.run(phone, null, new Date().toISOString());
  }

  return { getActiveApp, setActiveApp, clear };
}

module.exports = { createSessionStore };
