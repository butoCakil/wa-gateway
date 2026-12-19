const fs = require('fs');
const crypto = require('crypto');
const apistore = require('./apistore');

/**
 * Keputusan atas pendaftaran nomor mitra (registrations-keputusan.json).
 * Panel HANYA menambah entri; gateway yang membaca dan menjalankannya, lalu
 * mencatat id yang sudah dijalankan di database-nya sendiri. Satu penulis per
 * berkas, jadi panel (yang membuka DB gateway baca-saja) tidak menulis DB.
 *
 *   { "decisions": [ { "id", "at", "code", "action": "edit|setuju|tolak",
 *                      "edits": { nama, id, webhook_url, route_check_url, numbers, admins, phone },
 *                      "reason" } ] }
 */
const SIMPAN_HARI = 7;

function baca(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(raw.decisions) ? raw.decisions : [];
  } catch {
    return [];
  }
}

function tambah(file, dec) {
  try {
    const batas = Date.now() - SIMPAN_HARI * 86400e3;
    const lama = baca(file).filter((d) => Date.parse(d.at) >= batas);
    lama.push({ id: crypto.randomUUID(), at: new Date().toISOString(), ...dec });
    apistore.tulisBerkas(file, { decisions: lama });
    return { ok: true };
  } catch (err) {
    return { ok: false, msg: err.message };
  }
}

module.exports = { baca, tambah };
