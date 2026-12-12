const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Penyimpanan berkas media di disk lokal (folder bersama dengan wa-api).
 *
 *   MEDIA_DIR/inbound/   <- ditulis gateway (media dari pengguna), dibaca wa-api (GET /media/:id)
 *   MEDIA_DIR/outbound/  <- ditulis wa-api (POST /send-media), dibaca gateway saat mengirim
 *
 * MQTT hanya membawa ID berkas, BUKAN path. Gateway menyusun path sendiri dari
 * ID yang sudah divalidasi, sehingga pesan MQTT tidak bisa menunjuk berkas lain
 * di disk (mis. ../../auth_session/creds.json).
 *
 * Format ID: 32 karakter heks acak + ekstensi, mis. `9f2c...e1.jpg`.
 * Penghapusan berkas lama dilakukan wa-api (MEDIA_RETENTION_DAYS).
 */
const ID_RE = /^[a-f0-9]{32}\.[a-z0-9]{1,5}$/;

/** Ekstensi berkas dari mimetype. Daftar sengaja pendek; sisanya `bin`. */
const EXT_BY_MIME = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.oasis.opendocument.text': 'odt',
  'application/vnd.oasis.opendocument.spreadsheet': 'ods',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'application/zip': 'zip',
  'application/x-zip-compressed': 'zip',
  'application/vnd.rar': 'rar',
  'application/x-rar-compressed': 'rar'
};

function extFor(mimetype, filename) {
  const m = String(mimetype || '').split(';')[0].trim().toLowerCase();
  if (EXT_BY_MIME[m]) return EXT_BY_MIME[m];
  const fromName = path.extname(String(filename || '')).slice(1).toLowerCase();
  return /^[a-z0-9]{1,5}$/.test(fromName) ? fromName : 'bin';
}

function createMediaStore(mediaDir) {
  const inboundDir = path.join(mediaDir, 'inbound');
  const outboundDir = path.join(mediaDir, 'outbound');
  fs.mkdirSync(inboundDir, { recursive: true });
  fs.mkdirSync(outboundDir, { recursive: true });

  /** Simpan media dari pengguna. @returns {string} id */
  function saveInbound(buffer, mimetype, filename) {
    const id = `${crypto.randomBytes(16).toString('hex')}.${extFor(mimetype, filename)}`;
    fs.writeFileSync(path.join(inboundDir, id), buffer, { mode: 0o640 });
    return id;
  }

  /** Path berkas outbound untuk sebuah ID, atau null bila ID tidak valid / berkas tidak ada. */
  function outboundPath(id) {
    if (!isValidId(id)) return null;
    const p = path.join(outboundDir, id);
    return fs.existsSync(p) ? p : null;
  }

  return { saveInbound, outboundPath, inboundDir, outboundDir };
}

function isValidId(id) {
  return typeof id === 'string' && ID_RE.test(id);
}

module.exports = { createMediaStore, isValidId, extFor };
