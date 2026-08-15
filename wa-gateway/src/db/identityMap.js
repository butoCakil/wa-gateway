const { getDb } = require('./connection');

/**
 * Menyimpan pemetaan LID <-> nomor telepon asli (dari key.senderPn).
 *
 * Kenapa disimpan: `senderPn` dikirim WhatsApp hari ini, tapi tidak dijamin
 * ke depan (LID memang dirancang untuk menyembunyikan nomor). Dengan mencatatnya
 * saat tersedia, gateway tetap bisa memberi tahu app nomor seorang user
 * walau di pesan-pesan berikutnya WhatsApp berhenti mengirimkannya.
 *
 * lookupLid dipakai outbound queue: aplikasi (mis. kitaCatat) menyimpan user
 * berdasarkan nomor dan mengirim balasan ke nomor — gateway menerjemahkannya
 * ke LID agar konsisten dengan riwayat inbound & rate-limit.
 */
let upsertStmt = null;
let getStmt = null;
let getLidStmt = null;

function rememberIdentity(lid, realPhone, pushName) {
  if (!lid) return;
  const db = getDb();
  if (!upsertStmt) {
    upsertStmt = db.prepare(`
      INSERT INTO identity_map (lid, real_phone, push_name, last_seen_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(lid) DO UPDATE SET
        real_phone = COALESCE(excluded.real_phone, identity_map.real_phone),
        push_name  = COALESCE(excluded.push_name,  identity_map.push_name),
        last_seen_at = excluded.last_seen_at
    `);
  }
  upsertStmt.run(lid, realPhone || null, pushName || null, new Date().toISOString());
}

/** Ambil nomor asli yang pernah tercatat untuk sebuah LID (null kalau belum pernah). */
function lookupPhone(lid) {
  if (!lid) return null;
  const db = getDb();
  if (!getStmt) {
    getStmt = db.prepare('SELECT real_phone FROM identity_map WHERE lid = ?');
  }
  const row = getStmt.get(lid);
  return (row && row.real_phone) || null;
}

/**
 * Ambil LID untuk sebuah nomor telepon (digit saja).
 * Bila nomor pernah dipakai lebih dari satu LID (jarang, tapi mungkin saat
 * user ganti akun), pakai yang terakhir terlihat.
 * @returns {string|null} LID lengkap (…@lid) atau null.
 */
function lookupLid(realPhone) {
  if (!realPhone) return null;
  const db = getDb();
  if (!getLidStmt) {
    getLidStmt = db.prepare(
      'SELECT lid FROM identity_map WHERE real_phone = ? ORDER BY last_seen_at DESC LIMIT 1'
    );
  }
  const row = getLidStmt.get(String(realPhone).replace(/\D/g, ''));
  return (row && row.lid) || null;
}

module.exports = { rememberIdentity, lookupPhone, lookupLid };
