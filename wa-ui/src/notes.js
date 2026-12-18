const fs = require('fs');

/**
 * Catatan lokal untuk kontak (mis. nama sebenarnya bila nama WhatsApp-nya kosong
 * atau "??"). Disimpan di berkas JSON milik PANEL, bukan di database gateway:
 * panel tetap membuka database gateway baca-saja, jadi catatan tidak mungkin
 * merusak data operasional. Kunci = LID kontak.
 */
const MAX_LEN = 120;

function createNotes(file) {
  let cache = {};
  let mtime = 0;

  function load() {
    try {
      const st = fs.statSync(file);
      if (st.mtimeMs === mtime) return cache;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      cache = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
      mtime = st.mtimeMs;
    } catch { /* berkas belum ada: tetap kosong */ }
    return cache;
  }

  return {
    all: () => load(),
    /** Simpan catatan; teks kosong menghapusnya. */
    set(lid, text) {
      const t = String(text == null ? '' : text).replace(/\s+/g, ' ').trim().slice(0, MAX_LEN);
      const data = { ...load() };
      if (t) data[lid] = t; else delete data[lid];
      const tmp = `${file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, file);
      cache = data;
      mtime = fs.statSync(file).mtimeMs;
    }
  };
}

module.exports = { createNotes, MAX_LEN };
