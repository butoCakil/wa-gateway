const { getDb } = require('../db/connection');

/**
 * Session mapping: LID -> aplikasi aktif.
 *
 * Revisi Nov 2026: sesi MENETAP. TTL <= 0 berarti tidak pernah kedaluwarsa;
 * "tidak aktif" dihitung terpisah lewat last_activity_at (lihat holdQueue).
 * Membaca sesi TIDAK lagi memperbarui aktivitas — pembaruan hanya lewat
 * touch(), dipanggil saat ada pesan user ke app aktif atau pesan dari app aktif.
 */
function createSessionStore({ ttlMinutes, accountId = 'default' }) {
  const db = getDb();
  const getStmt = db.prepare(
    'SELECT active_app, last_activity_at FROM sessions WHERE account_id = ? AND phone_number = ?'
  );
  const upsertStmt = db.prepare(`
    INSERT INTO sessions (account_id, phone_number, active_app, last_activity_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(account_id, phone_number) DO UPDATE SET
      active_app = excluded.active_app,
      last_activity_at = excluded.last_activity_at
  `);
  const touchStmt = db.prepare(
    'UPDATE sessions SET last_activity_at = ? WHERE account_id = ? AND phone_number = ?'
  );

  const ttlMs = ttlMinutes > 0 ? ttlMinutes * 60 * 1000 : 0;

  /** @returns {{app:string, lastMs:number}|null} */
  function get(phone) {
    const row = getStmt.get(accountId, phone);
    if (!row || !row.active_app) return null;
    const last = Date.parse(row.last_activity_at);
    const lastMs = Number.isFinite(last) ? last : 0;
    if (ttlMs && Date.now() - lastMs > ttlMs) return null;
    return { app: row.active_app, lastMs };
  }

  function getActiveApp(phone) {
    const s = get(phone);
    return s ? s.app : null;
  }

  function setActiveApp(phone, app) {
    upsertStmt.run(accountId, phone, app, new Date().toISOString());
  }

  function touch(phone) {
    touchStmt.run(new Date().toISOString(), accountId, phone);
  }

  function clear(phone) {
    upsertStmt.run(accountId, phone, null, new Date().toISOString());
  }

  return { get, getActiveApp, setActiveApp, touch, clear };
}

module.exports = { createSessionStore };
