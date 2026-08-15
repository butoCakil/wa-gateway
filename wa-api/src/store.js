const fs = require('fs');
const crypto = require('crypto');

/**
 * Penyimpanan daftar klien API — satu berkas JSON yang dipakai bersama oleh
 * wa-api (baca) dan panel wa-ui (tulis).
 *
 * Kenapa JSON, bukan SQLite: jumlah klien sedikit (belasan, bukan ribuan),
 * berkasnya bisa dibaca dan dicadangkan manusia, dan tidak menambah modul
 * native di mesin dengan RAM 1,8 GB.
 *
 * Token disimpan sebagai HASH, bukan teks asli. Token asli hanya ditampilkan
 * sekali saat dibuat. Kalau hilang, buat ulang — itu praktik yang sama dengan
 * layanan API pada umumnya, dan berarti berkas ini tidak bernilai bagi
 * siapa pun yang membacanya.
 */

const hashToken = (t) => crypto.createHash('sha256').update(String(t)) .digest('hex');
const newToken = () => crypto.randomBytes(32).toString('hex'); // hex: aman di URL & tempel manual
const tokenPrefix = (t) => String(t).slice(0, 8);

/**
 * Menyeragamkan nomor ke format 62xxx.
 *
 * Aplikasi pemanggil menuliskan nomor dengan bermacam gaya: "0812-3456-7890",
 * "+62 812 3456 7890", "0812 3456 7890". Tanpa penyeragaman, nomor yang sama
 * dianggap berbeda saat mencocokkan daftar `numbers`, dan pengiriman gagal
 * dengan alasan yang membingungkan.
 */
function normalisasiNomor(s) {
  let d = String(s || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('0')) d = '62' + d.slice(1);       // 0812... -> 62812...
  else if (d.startsWith('8')) d = '62' + d;           // 812...  -> 62812... (awalan terlupa)
  return d;
}

function bacaBerkas(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const clients = Array.isArray(raw.clients) ? raw.clients : [];
    return { clients };
  } catch {
    return { clients: [] };
  }
}

function tulisBerkas(file, data) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file); // atomik: berkas tidak pernah setengah tertulis
}

/**
 * Pembaca dengan muat-ulang otomatis. Panel menyunting berkas ini; wa-api
 * mendeteksi perubahan dari mtime, sehingga klien baru langsung aktif
 * TANPA perlu menjalankan ulang proses.
 */
function createStore(file, log) {
  let cache = { clients: [] };
  let mtime = 0;

  function muat() {
    try {
      const st = fs.statSync(file);
      if (st.mtimeMs === mtime) return cache;
      cache = bacaBerkas(file);
      mtime = st.mtimeMs;
      log && log.info({ jumlah: cache.clients.length }, 'Daftar klien dimuat ulang');
    } catch {
      if (cache.clients.length) log && log.warn('clients.json tidak terbaca — memakai salinan terakhir');
    }
    return cache;
  }

  return {
    semua: () => muat().clients,
    aktif: () => muat().clients.filter((c) => c.enabled !== false),

    /** Cari klien berdasarkan token mentah dari header Authorization. */
    cariDenganToken(raw) {
      if (!raw) return null;
      const h = hashToken(raw);
      // Bandingkan dengan waktu tetap untuk semua kandidat, bukan berhenti di
      // yang pertama cocok — mengurangi kebocoran informasi lewat waktu respons.
      let hit = null;
      for (const c of muat().clients) {
        if (c.enabled === false || !c.token_hash) continue;
        const a = Buffer.from(h);
        const b = Buffer.from(String(c.token_hash));
        if (a.length === b.length && crypto.timingSafeEqual(a, b)) hit = c;
      }
      return hit;
    },

    /** Klien mana yang memiliki nomor ini? Dipakai untuk meneruskan pesan masuk. */
    /**
     * Hanya klien yang punya webhook_url yang dianggap "memiliki" sebuah nomor.
     * Klien notifikasi-saja tidak bisa menerima pesan, jadi mengklaim nomornya
     * hanya membuat menu pilihan menampilkan opsi yang berujung buntu.
     */
    cariDenganNomor(nomor) {
      const n = normalisasiNomor(nomor);
      if (!n) return null;
      return muat().clients.find(
        (c) => c.enabled !== false && c.webhook_url &&
               (c.numbers || []).some((x) => normalisasiNomor(x) === n)
      ) || null;
    }
  };
}

module.exports = {
  createStore, bacaBerkas, tulisBerkas,
  hashToken, newToken, tokenPrefix, normalisasiNomor
};
