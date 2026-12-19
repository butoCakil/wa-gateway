const fs = require('fs');

/**
 * Peta app -> nomor WhatsApp dari accounts.json (milik wa-gateway; panel dan
 * gateway yang menulis, wa-api hanya membaca). Dipakai untuk mengisi nomor
 * gateway yang menerima pesan: `device` (fonnte_like) dan `gateway_number`
 * (generic). Berkas dibaca ulang otomatis saat berubah (mtime).
 *
 * Klien yang tidak tercantum di akun mana pun memakai nomor bawaan
 * (BOT_DEVICE_NUMBER).
 */
function createAkunLookup(file, log) {
  let accounts = [];
  let mtime = 0;

  function muat() {
    if (!file) return accounts;
    try {
      const st = fs.statSync(file);
      if (st.mtimeMs === mtime) return accounts;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      accounts = (Array.isArray(raw.accounts) ? raw.accounts : []).map((a) => ({
        id: String(a.id || ''), phone: String(a.phone || '').replace(/\D/g, ''),
        apps: Array.isArray(a.apps) ? a.apps.map(String) : []
      }));
      mtime = st.mtimeMs;
    } catch (err) {
      if (err.code !== 'ENOENT') log && log.warn({ err: err.message }, 'accounts.json tidak terbaca — memakai salinan terakhir');
    }
    return accounts;
  }

  return {
    /** Nomor WA (digit) akun pemakai app `api/<id klien>`; null = nomor bawaan. */
    phoneOfClient(clientId) {
      const a = muat().find((x) => x.apps.includes(`api/${clientId}`));
      return a && a.phone ? a.phone : null;
    }
  };
}

module.exports = { createAkunLookup };
