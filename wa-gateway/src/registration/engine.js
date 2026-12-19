/**
 * Pendaftaran nomor mitra lewat chat (multi-nomor tahap 5).
 *
 * Alur: mitra chat `DAFTAR NOMOR GATEWAY` ke nomor default -> wawancara ->
 * permintaan masuk ke Benny (chat: SETUJU/TOLAK <kode>, atau panel) -> akun
 * dibuat berstatus `linking` -> kode tautan 8 karakter dikirim ke mitra ->
 * setelah tersambung: klien wa-api dibuat dan token dikirim lewat chat.
 *
 * Modul ini tidak menyentuh Baileys/MQTT secara langsung; semua efek samping
 * lewat `deps`, supaya seluruh alur bisa diuji dengan simulasi (test/pendaftaran.js).
 *
 * Token API TIDAK disimpan: klien dibuat tepat saat nomor tertaut dan token
 * mentahnya langsung dikirim ke mitra (di berkas hanya hash-nya).
 */

const ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
const RESERVED_IDS = new Set(['api', 'default', 'gateway', 'system', 'admin']);
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // tanpa I, O, 0, 1
const MAX_ADMINS = 2;
const MAX_TRIES_PER_DAY = 5;

const CMD_REGISTER = 'DAFTAR NOMOR GATEWAY';
const CMD_STATUS = 'STATUS NOMOR GATEWAY';
const CMD_LINK = 'KODE TAUTAN';

const norm = (t) => String(t || '').trim().replace(/\s+/g, ' ').toUpperCase();
const isDash = (t) => /^-?$/.test(String(t || '').trim()); // kosong atau "-" = tidak diisi

function slugify(s) {
  const slug = String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  return slug.length >= 2 ? slug : '';
}

function fmtCode(code) {
  const c = String(code || '');
  return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
}

/**
 * @param {object} d  dependensi (lihat pemakaian di index.js)
 */
function createRegistration(d) {
  const { store, files, registry, cfg, log } = d;
  const chains = new Map(); // jid -> promise (pesan satu pendaftar diproses berurutan)
  const downTimers = new Map(); // accountId -> timer pemberitahuan "terputus lama"
  const downNotified = new Set();
  const bennyPhone = () => files.normalisasiNomor(registry.admin().phone);

  // ---------- util kirim ----------
  const say = (jid, text, onDone) => d.send(jid, text, onDone);

  // Setiap balasan memakan kuota harian nomor default (bersama aplikasi lain). Pengirim tak dikenal
  // yang membanjiri pendaftaran tidak boleh menghabiskannya: dibatasi per pengirim (per hari) dan
  // global (per jam). Lewat batas = pesan tetap dianggap pendaftaran tetapi TIDAK dibalas.
  const spent = new Map(); // jid -> { start, count }
  let globalSpent = { start: 0, count: 0 };
  function budgetOk(jid) {
    const now = d.now();
    let e = spent.get(jid);
    if (!e || now - e.start > 86400e3) { e = { start: now, count: 0 }; spent.set(jid, e); }
    if (now - globalSpent.start > 3600e3) globalSpent = { start: now, count: 0 };
    e.count += 1; globalSpent.count += 1;
    if (e.count > cfg.maxRepliesPerSender || globalSpent.count > cfg.maxRepliesPerHour) {
      if (e.count === cfg.maxRepliesPerSender + 1 || globalSpent.count === cfg.maxRepliesPerHour + 1) {
        log.warn({ jid, kirim: e.count, global: globalSpent.count }, 'Balasan pendaftaran dibatasi (anti banjir)');
      }
      return false;
    }
    return true;
  }
  const sayReg = (jid, text) => { if (budgetOk(jid)) say(jid, text); };
  const sayNumber = (number, text, onDone) => d.send(d.resolveJid(number), text, onDone);

  function notifyBenny(text) {
    const a = registry.admin();
    if (!a.enabled || !a.phone) return;
    sayNumber(files.normalisasiNomor(a.phone), text);
  }

  function notifyAdmins(acc, text) {
    for (const adm of acc.admins || []) if (adm.confirmed) sayNumber(adm.phone, text);
  }

  /**
   * Permintaan 'approved' yang akunnya sudah tidak ada (dihapus lewat panel/berkas) tidak boleh
   * mengunci nomor dan ID itu selamanya.
   */
  function reapOrphans() {
    for (const r of store.openRegs()) {
      if (r.status === 'approved' && !registry.get(r.account_id)) {
        store.patch(r.id, { status: 'cancelled', note: 'akun nomor ini sudah dihapus' });
        log.info({ code: r.code, account: r.account_id }, 'Pendaftaran yatim dibatalkan (akun sudah tidak ada)');
      }
    }
  }

  // ---------- validasi isian (dipakai wawancara dan suntingan panel) ----------
  function idTaken(id, selfRegId) {
    reapOrphans();
    if (RESERVED_IDS.has(id) || id === cfg.defaultAccountId) return 'ID itu dicadangkan';
    if (registry.list().some((a) => a.id === id)) return 'ID itu sudah dipakai nomor lain';
    try {
      if (cfg.clientsFile && files.readClients(cfg.clientsFile).some((c) => c.id === id)) return 'ID itu sudah dipakai aplikasi lain';
    } catch { /* berkas klien tak terbaca: dicek lagi saat disetujui */ }
    if (d.appExists(`api/${id}`)) return 'ID itu sudah dipakai aplikasi lain';
    if (store.openRegs().some((r) => r.id !== selfRegId && r.answers && r.answers.id === id)) return 'ID itu sedang dipakai permintaan lain';
    return null;
  }

  function phoneTaken(phone, selfRegId) {
    reapOrphans();
    if (phone === d.defaultNumber()) return 'Itu nomor utama gateway';
    if (registry.list().some((a) => a.phone === phone)) return 'Nomor itu sudah terdaftar sebagai nomor gateway';
    const open = store.openByPhone(phone);
    if (open && open.id !== selfRegId) return 'Nomor itu sedang dalam proses pendaftaran';
    return null;
  }

  function parseNumbers(text, { max, label }) {
    // Dipisah koma/titik koma/baris baru saja: orang sering menulis "0812 3456 7890" dengan spasi.
    const list = [...new Set(String(text).split(/[,;\n]+/).map(files.normalisasiNomor).filter(Boolean))];
    for (const n of list) if (n.length < 10 || n.length > 15) return { ok: false, msg: `Nomor "${n}" tidak masuk akal panjangnya.` };
    if (max && list.length > max) return { ok: false, msg: `${label} maksimal ${max} nomor.` };
    return { ok: true, value: list };
  }

  const validators = {
    async phone(text, ctx) {
      const n = files.normalisasiNomor(text);
      if (n.length < 10 || n.length > 15) return { ok: false, msg: 'Nomornya tidak valid. Contoh: 0857xxxxxxx' };
      const t = phoneTaken(n, ctx.regId);
      return t ? { ok: false, msg: t } : { ok: true, value: n };
    },
    async nama(text) {
      const v = String(text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().replace(/\s+/g, ' ');
      if (!v) return { ok: false, msg: 'Nama tidak boleh kosong.' };
      if (v.length > 60) return { ok: false, msg: 'Nama maksimal 60 karakter.' };
      return { ok: true, value: v };
    },
    async id(text, ctx) {
      let v = String(text || '').trim().toLowerCase();
      if (isDash(v)) v = ctx.suggestId || '';
      if (!ID_RE.test(v)) return { ok: false, msg: 'ID: huruf kecil, angka, - atau _ (2–32 karakter, diawali huruf/angka).' };
      const t = idTaken(v, ctx.regId);
      return t ? { ok: false, msg: `${t}. Coba ID lain.` } : { ok: true, value: v };
    },
    async webhook(text) {
      if (isDash(text)) return { ok: true, value: null };
      const r = await d.urlCheck(String(text).trim());
      return r.ok ? { ok: true, value: r.url } : { ok: false, msg: `${r.msg}. Gunakan alamat https publik, atau ketik - bila tidak ada.` };
    },
    async route(text) {
      if (isDash(text)) return { ok: true, value: null };
      const r = await d.urlCheck(String(text).trim());
      return r.ok ? { ok: true, value: r.url } : { ok: false, msg: `${r.msg}. Gunakan alamat https publik, atau ketik - bila tidak perlu.` };
    },
    async notif(text) {
      if (isDash(text)) return { ok: true, value: [] };
      return parseNumbers(text, { max: 20, label: 'Penerima notifikasi' });
    },
    async admin(text, ctx) {
      if (isDash(text)) return { ok: true, value: [] };
      const r = parseNumbers(text, { max: MAX_ADMINS, label: 'Admin' });
      if (r.ok && ctx.phone && r.value.includes(ctx.phone)) return { ok: false, msg: 'Admin tidak boleh nomor bot itu sendiri.' };
      return r;
    }
  };

  /** Terapkan isian (bentuk teks) ke jawaban yang ada. Dipakai suntingan panel. */
  async function applyEdits(reg, edits) {
    const a = { ...reg.answers };
    const phone = edits.phone != null && String(edits.phone).trim() ? edits.phone : null;
    const ctx = { regId: reg.id, phone: reg.phone };
    if (phone) {
      const r = await validators.phone(phone, ctx);
      if (!r.ok) return { ok: false, msg: `Nomor bot: ${r.msg}` };
      ctx.phone = r.value;
      reg = { ...reg, phone: r.value };
    }
    // kolom suntingan panel -> kunci jawaban (sekaligus nama validator)
    const map = { nama: 'nama', id: 'id', webhook_url: 'webhook', route_check_url: 'route', numbers: 'notif', admins: 'admin' };
    for (const [field, key] of Object.entries(map)) {
      if (edits[field] == null) continue;
      const r = await validators[key](String(edits[field]), ctx);
      if (!r.ok) return { ok: false, msg: `${field}: ${r.msg}` };
      a[key] = r.value;
    }
    if (!a.webhook) a.route = null;
    return { ok: true, answers: a, phone: ctx.phone };
  }

  // ---------- teks ----------
  function summary(reg) {
    const a = reg.answers;
    return [
      `• Nomor bot: ${reg.phone}`,
      `• Nama aplikasi: ${a.nama}`,
      `• ID teknis: ${a.id}`,
      `• Webhook: ${a.webhook || '(tidak ada — hanya mengirim)'}`,
      `• Route check: ${a.route || '(tidak ada)'}`,
      `• Penerima notifikasi: ${(a.notif || []).join(', ') || '(tidak ada)'}`,
      `• Admin aplikasi: ${(a.admin || []).join(', ') || '(tidak ada)'}`
    ].join('\n');
  }

  const QUESTION = {
    nomor: 'Nomor WhatsApp yang akan dipasang sebagai nomor bot? (contoh: 0857xxxxxxx)',
    nama: 'Apa nama aplikasi Anda? (maks 60 karakter, contoh: Toko Budi)',
    id: (ctx) => `ID teknis aplikasi? Huruf kecil, angka, - atau _ (2–32 karakter).\nKetik - untuk memakai usulan: ${ctx.suggestId || '(isi sendiri)'}`,
    webhook: 'Alamat webhook (harus https dan bisa diakses publik) tempat pesan masuk diteruskan ke aplikasi Anda?\nKetik - bila aplikasi hanya mengirim pesan.',
    route: 'Route check URL (https)? Dipakai bila aplikasi punya banyak pengguna: gateway bertanya dulu "apakah nomor ini pengguna Anda?" sebelum meneruskan pesan.\nKetik - bila tidak perlu.',
    notif: 'Nomor penerima notifikasi aplikasi? Boleh lebih dari satu, pisahkan dengan koma. Pesan dari nomor-nomor ini diteruskan ke webhook.\nKetik - bila tidak ada.',
    admin: `Nomor admin aplikasi untuk pemberitahuan gangguan? Maksimal ${MAX_ADMINS} (utama dan cadangan), pisahkan dengan koma. Mereka akan diminta konfirmasi.\nKetik - bila tidak ada.`
  };

  const ask = (step, ctx) => (typeof QUESTION[step] === 'function' ? QUESTION[step](ctx) : QUESTION[step]);

  function nextStep(step, answers) {
    const order = ['nama', 'id', 'webhook', 'route', 'notif', 'admin', 'ringkas'];
    let i = order.indexOf(step) + 1;
    if (order[i] === 'route' && !answers.webhook) i += 1; // route check hanya berarti bila ada webhook
    return order[i];
  }

  // ---------- wawancara ----------
  function code4() {
    for (let t = 0; t < 50; t++) {
      let c = '';
      for (let i = 0; i < 4; i++) c += CODE_ALPHABET[d.random(CODE_ALPHABET.length)];
      if (!store.byCode(c)) return c;
    }
    throw new Error('Tidak bisa membuat kode unik');
  }

  async function startInterview(msg, phone) {
    const jid = msg.from;
    if (phone) {
      const t = phoneTaken(phone, null);
      if (t) { sayReg(jid, `Pendaftaran ditolak: ${t}.`); return; }
    }
    if (store.countRecent(jid, 24) >= MAX_TRIES_PER_DAY) {
      sayReg(jid, 'Terlalu banyak percobaan pendaftaran hari ini. Coba lagi besok.');
      return;
    }
    if (store.countPending() >= cfg.maxPending) {
      sayReg(jid, 'Antrean pendaftaran sedang penuh. Silakan coba lagi nanti.');
      return;
    }
    const reg = store.create({ jid, phone, step: phone ? 'nama' : 'nomor', answers: {} });
    sayReg(jid,
      'Pendaftaran nomor gateway dimulai. Saya akan menanyakan beberapa hal. ' +
      'Ketik BATAL kapan saja untuk membatalkan; tanpa jawaban 30 menit, pendaftaran dibatalkan sendiri.\n\n' +
      (phone ? `Nomor yang akan dipasang sebagai bot: ${phone} (nomor yang sedang chat ini).\n\n` : '') +
      ask(reg.step, {}));
  }

  async function interviewStep(reg, msg) {
    const text = String(msg.text || '').trim();
    const up = norm(text);
    if (up === 'BATAL') {
      store.patch(reg.id, { status: 'cancelled', note: 'dibatalkan pendaftar' });
      sayReg(reg.jid, 'Pendaftaran dibatalkan.');
      return;
    }
    const answers = { ...reg.answers };

    if (reg.step === 'ringkas') {
      if (up === 'YA') return submit(reg);
      if (up === 'ULANG') {
        store.patch(reg.id, { step: 'nama', answers: {} });
        sayReg(reg.jid, `Baik, kita ulang.\n\n${ask('nama', {})}`);
        return;
      }
      sayReg(reg.jid, 'Balas YA untuk mengirim permintaan, ULANG untuk mengisi dari awal, atau BATAL untuk membatalkan.');
      return;
    }

    const ctx = { regId: reg.id, phone: reg.phone, suggestId: slugify(answers.nama) };
    // usulan ID: bila sudah dipakai, tambahkan angka
    if (reg.step === 'id' && ctx.suggestId && idTaken(ctx.suggestId, reg.id)) {
      for (let n = 2; n < 20; n++) {
        const alt = `${ctx.suggestId.slice(0, 29)}-${n}`;
        if (!idTaken(alt, reg.id)) { ctx.suggestId = alt; break; }
      }
    }

    const r = await validators[reg.step === 'nomor' ? 'phone' : reg.step](text, ctx);
    if (!r.ok) { sayReg(reg.jid, r.msg); return; }

    let phone = reg.phone;
    if (reg.step === 'nomor') phone = r.value;
    else answers[reg.step] = r.value;
    if (reg.step === 'webhook' && !r.value) answers.route = null;

    const step = reg.step === 'nomor' ? 'nama' : nextStep(reg.step, answers);
    store.patch(reg.id, { step, answers, phone });
    if (step === 'ringkas') {
      sayReg(reg.jid,
        `Ringkasan isian:\n${summary({ ...reg, phone, answers })}\n\n` +
        'Balas YA untuk mengirim permintaan ke admin, ULANG untuk mengisi dari awal, atau BATAL.');
    } else {
      const nctx = { suggestId: slugify(answers.nama) };
      if (step === 'id' && nctx.suggestId && idTaken(nctx.suggestId, reg.id)) {
        for (let n = 2; n < 20; n++) {
          const alt = `${nctx.suggestId.slice(0, 29)}-${n}`;
          if (!idTaken(alt, reg.id)) { nctx.suggestId = alt; break; }
        }
      }
      sayReg(reg.jid, ask(step, nctx));
    }
  }

  async function submit(reg) {
    const code = code4();
    store.patch(reg.id, { code, status: 'pending', step: 'menunggu' });
    reg = store.get(reg.id);
    sayReg(reg.jid,
      `Permintaan Anda sudah dikirim ke admin (kode ${code}). Anda akan dikabari di chat ini begitu disetujui, ` +
      'lalu menerima kode untuk menautkan nomor.');
    const link = cfg.panelUrl ? `\nPeriksa/ubah isian di panel: ${cfg.panelUrl.replace(/\/$/, '')}/registrations` : '';
    notifyBenny(
      `Pendaftaran nomor baru [${code}]\n${summary(reg)}\n\n` +
      `Balas SETUJU ${code} atau TOLAK ${code}.${link}`);
    if (!registry.admin().phone) {
      log.warn({ code }, 'Pendaftaran menunggu, tetapi nomor admin belum diatur (accounts.json → admin.phone): setujui lewat panel');
    }
  }

  // ---------- keputusan ----------
  async function approve(reg, by) {
    if (reg.status !== 'pending') return { ok: false, msg: `Permintaan ${reg.code} sudah berstatus ${reg.status}.` };
    const a = reg.answers;
    const pt = phoneTaken(reg.phone, reg.id);
    if (pt) return { ok: false, msg: `${pt}.` };
    const it = idTaken(a.id, reg.id);
    if (it) return { ok: false, msg: `${it}.` };
    if (!cfg.clientsFile) return { ok: false, msg: 'CLIENTS_FILE belum diatur di .env gateway.' };

    files.updateAccounts(cfg.accountsFile, (data) => {
      data.accounts.push({
        id: a.id, label: a.nama, phone: reg.phone, status: 'linking',
        apps: [`api/${a.id}`],
        admins: (a.admin || []).map((p) => ({ phone: p, confirmed: false })),
        created_at: new Date().toISOString(),
        registration: reg.code
      });
    });
    try {
      store.patch(reg.id, { status: 'approved', account_id: a.id, decided_at: new Date().toISOString().replace('T', ' ').slice(0, 19), note: null });
      d.applyAccounts();
    } catch (err) {
      // Jangan tinggalkan akun setengah jadi: kembalikan, supaya SETUJU bisa diulang.
      try {
        files.updateAccounts(cfg.accountsFile, (data) => { data.accounts = data.accounts.filter((x) => !(x.id === a.id && x.registration === reg.code)); });
        store.patch(reg.id, { status: 'pending' });
        registry.reload();
      } catch (e2) { log.error({ err: e2.message }, 'Pemulihan akun setelah gagal menyetujui juga gagal'); }
      throw err;
    }
    log.info({ code: reg.code, account: a.id, by }, 'Pendaftaran disetujui');

    say(reg.jid, `Pendaftaran ${reg.code} DISETUJUI. Sebentar, kode tautan sedang dibuat…`);
    for (const adm of a.admin || []) {
      sayNumber(adm,
        `Halo, nomor ${reg.phone} (aplikasi "${a.nama}") mendaftarkan Anda sebagai admin gangguan nomor gateway. ` +
        `Untuk setuju, balas: ADMIN ${reg.code}`,
        (st) => {
          if (st !== 'sent') {
            say(reg.jid,
              `Pemberitahuan ke admin ${adm} belum bisa dikirim (${st.replace('failed:', '')}). ` +
              `Minta beliau mengirim pesan ke nomor gateway ini lebih dulu, mis. "ADMIN ${reg.code}".`);
          }
        });
    }
    await sendPairing(reg.account_id || a.id, reg.jid, reg.phone);
    return { ok: true };
  }

  async function sendPairing(accountId, jid, phone) {
    try {
      const code = await d.requestPairing(accountId, phone);
      say(jid,
        `Kode tautan Anda: ${fmtCode(code)}\n\n` +
        'Di HP nomor itu: WhatsApp → Perangkat tertaut → Tautkan perangkat → "Tautkan dengan nomor telepon saja", ' +
        'lalu masukkan kode di atas. Kode berlaku singkat. Bila kedaluwarsa atau gagal, ketik KODE TAUTAN untuk kode baru.');
    } catch (err) {
      log.warn({ account: accountId, err: err.message }, 'Kode tautan gagal dibuat');
      say(jid, 'Kode tautan belum bisa dibuat saat ini. Ketik KODE TAUTAN beberapa saat lagi untuk mencoba lagi.');
      notifyBenny(`Kode tautan untuk nomor ${accountId} gagal dibuat (${err.message}). Pemilik nomor akan mencoba lagi dengan KODE TAUTAN; atau tampilkan QR-nya di panel.`);
    }
  }

  /** Batalkan permintaan yang sudah disetujui tetapi nomornya belum tertaut: akun dihapus, nomor bebas didaftarkan lagi. */
  function cancelApproved(reg, by) {
    if (reg.status !== 'approved') return { ok: false, msg: `Permintaan ${reg.code} berstatus ${reg.status}; hanya yang menunggu tautan bisa dibatalkan.` };
    const acc = registry.get(reg.account_id);
    if (acc && acc.status !== 'linking' && acc.status !== 'logged_out') {
      return { ok: false, msg: `Nomor ${reg.account_id} sudah berstatus ${acc.status}; nonaktifkan lewat panel (menu Nomor WA).` };
    }
    files.updateAccounts(cfg.accountsFile, (data) => {
      const i = data.accounts.findIndex((a) => a.id === reg.account_id && (a.status === 'linking' || a.status === 'logged_out'));
      if (i >= 0) data.accounts.splice(i, 1);
    });
    d.applyAccounts(); // menghentikan unitnya
    d.wipeAuth(reg.account_id);
    store.patch(reg.id, { status: 'cancelled', note: `dibatalkan admin (${by})` });
    say(reg.jid, `Pendaftaran ${reg.code} dibatalkan admin sebelum nomor tertaut. Ketik DAFTAR NOMOR GATEWAY bila ingin mendaftar lagi.`);
    log.info({ code: reg.code, by }, 'Pendaftaran disetujui dibatalkan sebelum tertaut');
    return { ok: true };
  }

  function reject(reg, by, reason) {
    if (reg.status !== 'pending') return { ok: false, msg: `Permintaan ${reg.code} sudah berstatus ${reg.status}.` };
    store.patch(reg.id, { status: 'rejected', decided_at: new Date().toISOString().replace('T', ' ').slice(0, 19), note: reason || null });
    say(reg.jid, `Maaf, pendaftaran ${reg.code} ditolak admin.${reason ? ` Alasan: ${reason}` : ''}`);
    log.info({ code: reg.code, by }, 'Pendaftaran ditolak');
    return { ok: true };
  }

  /** Keputusan dari panel (registrations-keputusan.json). */
  async function applyDecision(dec) {
    if (!dec || !dec.id || store.decisionSeen(dec.id)) return;
    store.decisionMark(dec.id);
    const reg = store.byCode(dec.code);
    if (reg && reg.status === 'approved' && dec.action === 'batal') {
      try { const r = cancelApproved(reg, 'panel'); if (!r.ok) store.patch(reg.id, { note: r.msg }); } catch (err) {
        log.error({ err: err.message, code: dec.code }, 'Pembatalan dari panel gagal');
        store.patch(reg.id, { note: `Gagal dibatalkan: ${err.message}` });
      }
      return;
    }
    if (!reg || reg.status !== 'pending') return;
    try {
      if (dec.edits && Object.keys(dec.edits).length) {
        const r = await applyEdits(reg, dec.edits);
        if (!r.ok) { store.patch(reg.id, { note: `Suntingan panel ditolak: ${r.msg}` }); return; }
        store.patch(reg.id, { answers: r.answers, phone: r.phone, note: null });
      }
      const fresh = store.get(reg.id);
      if (dec.action === 'setuju') {
        const r = await approve(fresh, 'panel');
        if (!r.ok) store.patch(reg.id, { note: r.msg });
      } else if (dec.action === 'tolak') {
        reject(fresh, 'panel', dec.reason);
      }
    } catch (err) {
      log.error({ err: err.message, code: dec.code }, 'Keputusan panel gagal diterapkan');
      store.patch(reg.id, { note: `Gagal diterapkan: ${err.message}` });
    }
  }

  // ---------- perintah dari admin, admin aplikasi, dan pemilik nomor ----------
  async function benny(msg, action, code) {
    const reg = store.byCode(code);
    if (action === 'BATALKAN') {
      const r = reg ? cancelApproved(reg, 'chat') : { ok: false, msg: `Tidak ada permintaan dengan kode ${code}.` };
      say(msg.from, r.ok ? `Permintaan ${code} dibatalkan; akun nomornya dihapus.` : r.msg);
      return;
    }
    if (!reg || reg.status !== 'pending') {
      say(msg.from, `Tidak ada permintaan menunggu dengan kode ${code}.`);
      return;
    }
    if (action === 'SETUJU') {
      let r;
      try { r = await approve(reg, 'chat'); } catch (err) {
        r = { ok: false, msg: `kesalahan internal: ${err.message}` };
        log.error({ err: err.message, code }, 'Persetujuan lewat chat gagal');
      }
      say(msg.from, r.ok ? `Permintaan ${code} disetujui. Kode tautan dikirim ke pendaftar.` : `Gagal menyetujui ${code}: ${r.msg} Permintaan tetap menunggu; Anda bisa mencoba lagi.`);
      if (!r.ok) store.patch(reg.id, { note: r.msg });
    } else {
      const r = reject(reg, 'chat');
      say(msg.from, r.ok ? `Permintaan ${code} ditolak; pendaftar diberi tahu.` : r.msg);
    }
  }

  function confirmAdmin(msg, phone, code) {
    const reg = store.byCode(code);
    const acc = reg && reg.account_id ? registry.get(reg.account_id) : null;
    if (!acc || !phone) return false;
    const adm = (acc.admins || []).find((x) => x.phone === phone);
    if (!adm) return false;
    if (!adm.confirmed) {
      files.updateAccounts(cfg.accountsFile, (data) => {
        const a = data.accounts.find((x) => x.id === acc.id);
        const e = a && (a.admins || []).find((x) => files.normalisasiNomor(x.phone) === phone);
        if (e) e.confirmed = true;
      });
      registry.reload();
    }
    say(msg.from, `Terima kasih. Anda tercatat sebagai admin nomor "${acc.label}" dan akan menerima pemberitahuan gangguan.`);
    return true;
  }

  async function ownerCommand(msg, acc, kind) {
    if (kind === 'status') {
      const live = d.statusOf(acc.id) || {};
      const u = d.usageToday(acc.id) || { terkirim: 0, gagal: 0, masuk: 0 };
      say(msg.from,
        `Nomor "${acc.label}" (${acc.phone})\nStatus: ${acc.status}${live.status ? ` / sambungan ${live.status}` : ''}\n` +
        `Hari ini: ${u.terkirim} terkirim, ${u.gagal} gagal, ${u.masuk} pesan masuk.`);
      return;
    }
    // KODE TAUTAN
    if (acc.status === 'active') { say(msg.from, 'Nomor ini sudah tersambung. Kode tautan hanya dibutuhkan bila nomor logout.'); return; }
    if (acc.status !== 'linking' && acc.status !== 'logged_out') {
      say(msg.from, `Nomor ini berstatus ${acc.status}. Hubungi admin gateway.`);
      return;
    }
    if (acc.status === 'logged_out') {
      d.wipeAuth(acc.id);
      files.updateAccounts(cfg.accountsFile, (data) => {
        const a = data.accounts.find((x) => x.id === acc.id);
        if (a) a.status = 'linking';
      });
      d.applyAccounts();
    }
    await sendPairing(acc.id, msg.from, acc.phone);
  }

  /** Wawancara tanpa jawaban lebih dari batas waktu (updated_at tersimpan UTC). */
  const isStale = (reg) => Date.parse(`${reg.updated_at.replace(' ', 'T')}Z`) < d.now() - cfg.interviewMinutes * 60000;

  // ---------- titik masuk pesan ----------
  /**
   * Dipanggil untuk SETIAP pesan masuk di nomor default, sebelum filter nomor
   * sendiri dan routing. @returns {boolean} true = pesan ditangani di sini.
   */
  function handle(msg) {
    if (!cfg.enabled || !msg || !msg.text) return false;
    msg = { ...msg, text: String(msg.text).slice(0, 500) };
    const up = norm(msg.text);
    const interview = store.interviewOf(msg.from);
    // Gerbang cepat: pesan biasa tidak perlu menyentuh identitas/DB sama sekali.
    if (!interview && !/^(DAFTAR|SETUJU|TOLAK|BATALKAN|ADMIN|STATUS|KODE) /.test(up)) return false;
    const phone = d.phoneOf(msg);
    const accOfSender = phone ? registry.list().find((a) => a.phone === phone) : null;

    let job = null;

    if (interview && isStale(interview) && up !== CMD_REGISTER) {
      store.patch(interview.id, { status: 'expired', note: 'tanpa jawaban 30 menit' });
    } else if (interview) {
      job = interview.step && up === CMD_REGISTER
        ? () => sayReg(msg.from, 'Wawancara Anda masih berjalan. Lanjutkan menjawab, atau ketik BATAL.')
        : () => interviewStep(interview, msg);
    } else if (up === CMD_REGISTER) {
      job = () => startInterview(msg, phone);
    } else {
      const m = /^(SETUJU|TOLAK|BATALKAN) ([A-Z0-9]{3,8})$/.exec(up);
      if (m && phone && bennyPhone() && phone === bennyPhone()) job = () => benny(msg, m[1], m[2]);
      const a = /^ADMIN ([A-Z0-9]{3,8})$/.exec(up);
      if (!job && a && phone) {
        const reg = store.byCode(a[1]);
        const acc = reg && reg.account_id ? registry.get(reg.account_id) : null;
        if (acc && (acc.admins || []).some((x) => x.phone === phone)) job = () => confirmAdmin(msg, phone, a[1]);
      }
      if (!job && accOfSender && up === CMD_STATUS) job = () => ownerCommand(msg, accOfSender, 'status');
      if (!job && accOfSender && up === CMD_LINK) job = () => ownerCommand(msg, accOfSender, 'link');
    }
    if (!job) return false;

    // Satu pendaftar diproses berurutan; kegagalan tidak boleh menjatuhkan gateway.
    const prev = chains.get(msg.from) || Promise.resolve();
    const next = prev.then(job).catch((err) => {
      log.error({ err: err.message, from: msg.from }, 'Pendaftaran: gagal memproses pesan');
      try { sayReg(msg.from, 'Maaf, terjadi gangguan saat memproses pesan Anda. Coba lagi sebentar.'); } catch { /* abaikan */ }
    });
    chains.set(msg.from, next);
    next.finally(() => { if (chains.get(msg.from) === next) chains.delete(msg.from); });
    return true;
  }

  // ---------- status nomor mitra (dari unit akun) ----------
  const ownerOf = (acc) => (acc.phone ? (text) => sayNumber(acc.phone, text) : () => {});

  function notifyAll(acc, text, { owner = true, admins = true, benny: toBenny = true } = {}) {
    if (toBenny) notifyBenny(text);
    if (owner) ownerOf(acc)(text);
    if (admins) notifyAdmins(acc, text);
  }

  /**
   * Selesaikan tautan: klien + token, app webhook, akun aktif, token ke mitra. Boleh diulang —
   * tiap langkah idempoten, jadi kegagalan di tengah (berkas tak bisa ditulis, dll.) tidak membuat
   * pendaftaran macet; dicoba lagi otomatis dan Benny diberi tahu.
   */
  async function completeLinking(reg, acc) {
    const a = reg.answers;
    const token = files.newToken();
    const client = {
      id: a.id, label: a.nama,
      token_hash: files.hashToken(token), token_prefix: files.tokenPrefix(token),
      webhook_url: a.webhook || null,
      webhook_token: files.newToken().slice(0, 32),
      route_check_url: a.route || null,
      payload_format: 'generic',
      numbers: a.notif || [],
      enabled: true,
      // Penanda klien dari pendaftaran chat: wa-api memeriksa ulang URL-nya (https publik) setiap memanggil.
      origin: 'registrasi',
      created_at: new Date().toISOString()
    };
    files.upsertClient(cfg.clientsFile, client);
    if (client.webhook_url && cfg.envFile) {
      files.addRegisteredApp(cfg.envFile, `api/${a.id}`, a.nama);
      d.reloadApps();
    }
    files.updateAccounts(cfg.accountsFile, (data) => {
      const x = data.accounts.find((y) => y.id === acc.id);
      if (x) x.status = 'active';
    });
    store.patch(reg.id, { status: 'active', note: null });
    registry.reload();
    retries.delete(reg.id);

    const base = (cfg.apiUrl || '').replace(/\/$/, '');
    say(reg.jid,
      `Nomor ${reg.phone} berhasil tertaut ke gateway.\n\n` +
      `Aplikasi: ${a.nama} (${a.id})\n` +
      (base ? `Alamat API: ${base}/send\n` : '') +
      `Token API (simpan baik-baik, hanya dikirim sekali):\n${token}\n` +
      (client.webhook_url ? `\nPesan masuk dikirim ke ${client.webhook_url} dengan header Authorization: Bearer ${client.webhook_token}\n` : '') +
      '\nContoh kirim pesan:\n' +
      `curl -X POST ${base || '<alamat-api>'}/send -H "Authorization: Bearer <token>" -H "Content-Type: application/json" ` +
      '-d \'{"target":"08123456789","message":"Halo"}\'\n\n' +
      'Catatan: nomor tujuan harus pernah mengirim pesan ke nomor bot Anda sedikitnya sekali. ' +
      'Ketik STATUS NOMOR GATEWAY ke nomor gateway untuk melihat status kapan saja.',
      (st) => {
        if (st !== 'sent') {
          notifyBenny(`Token API untuk "${a.nama}" (${a.id}) GAGAL terkirim ke mitra (${String(st).replace('failed:', '')}). ` +
            'Buat token baru di panel (menu Integrasi → Token baru) dan sampaikan langsung.');
        }
      });
    notifyAll(registry.get(acc.id) || acc,
      `Nomor "${a.nama}" (${reg.phone}) berhasil tertaut ke gateway.`, { owner: false });
    log.info({ account: acc.id }, 'Nomor mitra tertaut; klien dibuat');
  }

  const retries = new Map(); // id pendaftaran -> jumlah percobaan ulang penyelesaian tautan
  async function finishLinking(reg, acc) {
    try {
      await completeLinking(reg, acc);
    } catch (err) {
      const n = (retries.get(reg.id) || 0) + 1;
      retries.set(reg.id, n);
      log.error({ err: err.message, account: acc.id, percobaan: n }, 'Gagal menyelesaikan tautan nomor mitra');
      if (n === 1) {
        notifyBenny(`Nomor "${acc.label}" sudah tertaut, tetapi pembuatan klien/token gagal: ${err.message}. ` +
          'Gateway mencoba lagi otomatis; periksa .env/clients.json bila berulang.');
      }
      if (n < 5) {
        const t = setTimeout(() => {
          const cur = store.get(reg.id);
          const ac = registry.get(acc.id);
          if (cur && cur.status === 'approved' && ac) finishLinking(cur, ac);
        }, d.retryMs);
        if (t.unref) t.unref();
      } else {
        notifyBenny(`Penyelesaian tautan "${acc.label}" gagal 5 kali. Perbaiki penyebabnya, lalu putuskan/tautkan ulang nomornya (atau batalkan lewat BATALKAN ${reg.code}).`);
      }
    }
  }

  /** Dipanggil index.js setiap status koneksi akun NON-default berubah. */
  async function onAccountStatus(accountId, status, extra = {}) {
    if (!cfg.enabled) return;
    const acc = registry.get(accountId);
    if (!acc) return;
    try {
      const t = downTimers.get(accountId);
      if (status === 'online') {
        if (t) { clearTimeout(t); downTimers.delete(accountId); }
        const reg = store.byAccount(accountId);
        if (reg && reg.status === 'approved') { await finishLinking(reg, acc); return; }
        if (acc.status === 'linking') {
          files.updateAccounts(cfg.accountsFile, (data) => {
            const x = data.accounts.find((y) => y.id === accountId);
            if (x) x.status = 'active';
          });
          registry.reload();
          notifyAll(acc, `Nomor "${acc.label}" tertaut kembali dan siap dipakai.`, { owner: true, benny: true });
        } else if (downNotified.delete(accountId)) {
          notifyAll(acc, `Nomor "${acc.label}" tersambung kembali.`, { owner: false });
        }
      } else if (status === 'offline') {
        if (extra.reason === 'logged-out') {
          if (t) { clearTimeout(t); downTimers.delete(accountId); }
          files.updateAccounts(cfg.accountsFile, (data) => {
            const x = data.accounts.find((y) => y.id === accountId);
            if (x && x.status === 'active') x.status = 'logged_out';
          });
          d.applyAccounts();
          notifyAll(acc,
            `Nomor "${acc.label}" (${acc.phone}) LOGOUT dari WhatsApp. Pesan aplikasi ${acc.apps.join(', ') || acc.id} akan GAGAL ` +
            '(account_offline) sampai nomor ditautkan ulang. Pemilik nomor: ketik KODE TAUTAN ke nomor gateway.');
        } else if (extra.reason !== 'shutdown' && !t && acc.status === 'active') {
          downTimers.set(accountId, setTimeout(() => {
            downTimers.delete(accountId);
            downNotified.add(accountId);
            notifyAll(registry.get(accountId) || acc,
              `Nomor "${acc.label}" terputus dari WhatsApp lebih dari ${cfg.downNoticeMinutes} menit. Gateway terus mencoba menyambung ulang.`,
              { owner: false });
          }, cfg.downNoticeMinutes * 60 * 1000));
          if (downTimers.get(accountId).unref) downTimers.get(accountId).unref();
        }
      }
    } catch (err) {
      log.error({ err: err.message, account: accountId }, 'Pendaftaran: gagal memproses status akun');
    }
  }

  /** Bersihkan wawancara yang menggantung (dipanggil berkala). */
  function sweep() {
    for (const r of store.staleInterviews(cfg.interviewMinutes)) {
      store.patch(r.id, { status: 'expired', note: 'tanpa jawaban 30 menit' });
      say(r.jid, 'Pendaftaran dibatalkan karena tidak ada jawaban selama 30 menit. Ketik DAFTAR NOMOR GATEWAY untuk memulai lagi.');
    }
  }

  /** Tunggu semua pesan yang sedang diproses (untuk uji). */
  const idle = () => Promise.all([...chains.values()]);

  return { handle, onAccountStatus, applyDecision, sweep, idle };
}

module.exports = { createRegistration, CMD_REGISTER, CMD_STATUS, CMD_LINK, slugify };
