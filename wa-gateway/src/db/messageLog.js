const { getDb } = require('./connection');

let insertStmt = null;

/**
 * mediaType: null untuk teks, 'image' / 'document' untuk media.
 * clientId : klien wa-api pengirim (null untuk pesan masuk / sistem / bridge).
 * error    : pesan error singkat untuk baris gagal (dipotong 300 karakter).
 */
function logMessage({ direction, phone, app, status, mediaType, clientId, error }) {
  const db = getDb();
  if (!insertStmt) {
    insertStmt = db.prepare(
      'INSERT INTO message_log (direction, phone_number, app_name, status, media_type, client_id, error) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
  }
  insertStmt.run(
    direction, phone, app || null, status, mediaType || null,
    clientId ? String(clientId).slice(0, 64) : null,
    error ? String(error).slice(0, 300) : null
  );
}

module.exports = { logMessage };
