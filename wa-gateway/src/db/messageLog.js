const { getDb } = require('./connection');

let insertStmt = null;
// Akun WA bawaan untuk baris log (ACCOUNT_ID). Tahap multi-nomor berikutnya
// akan mengirim `account` per pesan; sampai itu, semua baris milik akun ini.
let defaultAccount = 'default';

function setDefaultAccount(id) {
  if (id) defaultAccount = String(id);
}

/**
 * mediaType: null untuk teks, 'image' / 'document' untuk media.
 * clientId : klien wa-api pengirim (null untuk pesan masuk / sistem / bridge).
 * error    : pesan error singkat untuk baris gagal (dipotong 300 karakter).
 * account  : akun WA (bawaan: ACCOUNT_ID proses ini).
 */
function logMessage({ direction, phone, app, status, mediaType, clientId, error, account }) {
  const db = getDb();
  if (!insertStmt) {
    insertStmt = db.prepare(
      'INSERT INTO message_log (direction, phone_number, app_name, status, media_type, client_id, error, account_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    );
  }
  insertStmt.run(
    direction, phone, app || null, status, mediaType || null,
    clientId ? String(clientId).slice(0, 64) : null,
    error ? String(error).slice(0, 300) : null,
    account || defaultAccount
  );
}

module.exports = { logMessage, setDefaultAccount };
