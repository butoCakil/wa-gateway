const path = require('path'); const fs = require('fs'); const assert = require('assert'); const os = require('os');
/**
 * Uji KESALAHAN & penyalahgunaan pendaftaran nomor mitra (melengkapi test/pendaftaran.js).
 * Tujuan: apa pun yang salah (berkas rusak, admin salah ketik, pendaftar usil, proses terhenti di
 * tengah jalan) tidak merusak data yang ada, tidak menghabiskan kuota nomor default, dan tidak
 * membuat pendaftaran macet permanen.
 *   node test/pendaftaran-salah.js
 */
const G = path.resolve(__dirname, '..') + '/';
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'pendaftaran-salah-'));
process.chdir(T);
const ENV0 = 'REGISTERED_APPS=kitacatat,api\nAPP_LABELS_JSON={}\nCATATAN_PENTING=jangan-hilang\n';
const CLIENTS0 = JSON.stringify({ clients: [{ id: 'sudah-ada', label: 'Lama', token_hash: 'x', enabled: true }] });
const ADMIN_ON = JSON.stringify({ admin: { enabled: true, phone: '6281200000' }, accounts: [{ id: 'lama', label: 'Lama', phone: '62855000999', status: 'active', apps: ['kitacatat'] }] });
fs.writeFileSync(T + '/.env', ENV0); fs.writeFileSync(T + '/clients.json', CLIENTS0); fs.writeFileSync(T + '/accounts.json', ADMIN_ON);
Object.assign(process.env, {
  MQTT_URL: 'mqtt://x', REGISTERED_APPS: 'kitacatat,api', MENU_HIDDEN_APPS: 'api', DB_PATH: T + '/m.db',
  AUTH_DIR: T + '/auth', AUTH_ACCOUNTS_DIR: T + '/auth_akun', MEDIA_DIR: T + '/media', SEND_DELAY_MIN_MS: '0', SEND_DELAY_MAX_MS: '0', REPLY_WAIT_SECONDS: '0',
  LOG_LEVEL: 'silent', ACCOUNTS_FILE: T + '/accounts.json', DOTENV_CONFIG_QUIET: 'true', WARMUP_DAILY_LIMIT: '0',
  REGISTRATION_ENABLED: '1', CLIENTS_FILE: T + '/clients.json', PUBLIC_API_URL: 'https://waapi.example.com',
  PANEL_URL: 'http://100.1.1.1:8090', REG_DECISIONS_FILE: T + '/keputusan.json',
  REG_MAX_REPLIES_PER_SENDER: '12', REG_RETRY_MS: '300', REG_MAX_PENDING: '50'
});
require('dns').promises.lookup = async (h) => { if (h === 'tokobudi.id') return [{ address: '93.184.216.34', family: 4 }]; throw new Error('ENOTFOUND'); };
let handlers; const pubs = []; const cbs = {}; const sent = []; const pairing = []; const stopped = [];
require.cache[require.resolve(G + 'src/mqtt/client')] = { exports: { createMqttClient: () => ({ setHandlers: (h) => { handlers = h; }, publish: (t, o) => { pubs.push([t, o]); }, end: async () => {} }) } };
require.cache[require.resolve(G + 'src/baileys/connection')] = { exports: { startBaileys: (o) => {
  cbs[o.config.accountId] = o;
  return { stop() { stopped.push(o.config.accountId); }, requestPairingCode: async (ph) => { pairing.push([o.config.accountId, ph]); return 'ABCD1234'; } };
} } };
const mk = (acc, id, lid) => ({ user: { id, lid }, sendMessage: async (j, c) => { sent.push([acc, j, c.text]); }, sendPresenceUpdate: async () => {}, readMessages: async () => {} });
require(G + 'src/index.js');
const { getDb } = require(G + 'src/db/connection');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const inb = (from, text, phone) => cbs.default.onMessage({ from, phone_number: phone || null, text, timestamp: new Date().toISOString(), message_id: 'm' + Math.random() });
const say = async (jid, text, phone) => { inb(jid, text, phone); await sleep(120); };
const got = (jid) => sent.filter((s) => s[0] === 'default' && s[1] === jid).map((s) => s[2]);
const last = (jid) => got(jid).pop() || '';
const rd = (f) => fs.readFileSync(T + '/' + f, 'utf8');
const accFile = () => JSON.parse(rd('accounts.json'));
const regRow = (code) => getDb().prepare('SELECT * FROM registrations WHERE code = ?').get(code);
const B = '500@lid', BP = '6281200000';
let n = 0;
/** Wawancara lengkap sampai YA; mengembalikan { jid, phone, code }. */
async function daftar(nama, extra = {}) {
  n += 1; const jid = `8${n}0@lid`; const phone = extra.phone || `6285700${String(1000 + n)}`;
  for (const t of ['DAFTAR NOMOR GATEWAY', nama, extra.id || '-', '-', '-', '-', 'YA']) await say(jid, t, phone);
  const m = /kode ([A-Z0-9]{4})\)/.exec(last(jid));
  assert.ok(m, 'permintaan terkirim: ' + last(jid));
  return { jid, phone, code: m[1] };
}
const setujui = async (code) => { await say(B, `SETUJU ${code}`, BP); await sleep(200); };
const online = async (id, phone) => { cbs[id].onStatus('online'); cbs[id].onSocketReady(mk(id, `${phone}:3@s.whatsapp.net`, `77${n}:3@lid`)); await sleep(250); };

(async () => {
  cbs.default.onStatus('online'); cbs.default.onSocketReady(mk('default', '6285111:1@s.whatsapp.net', '999:1@lid'));
  await sleep(50);
  await say(B, 'halo', BP);

  // ===== 1. Banjir pesan pendaftaran dari satu pengirim: kuota nomor default tidak terkuras =====
  const S = '799@lid', SP = '62857555111';
  const sentBefore = sent.length;
  for (let i = 0; i < 60; i++) inb(S, 'DAFTAR NOMOR GATEWAY', SP);
  await sleep(600);
  assert.ok(got(S).length <= 12, `balasan ke pengirim usil dibatasi (${got(S).length})`);
  assert.ok(sent.length - sentBefore <= 13, 'total pesan keluar akibat banjir dibatasi');
  assert.ok(!pubs.some((p) => p[0].startsWith('wa/inbound/') && p[1] && p[1].from === S), 'pesan pendaftaran tidak bocor ke router/aplikasi');
  // pengguna biasa tetap dilayani di tengah semua ini
  await say('790@lid', 'halo kitacatat', '6281111222');
  assert.ok(pubs.some((p) => p[0] === 'wa/inbound/raw' && p[1].from === '790@lid'), 'pesan biasa tetap masuk ke router');

  // ===== 2. Isian salah: ID bentrok / terlarang, admin salah, nomor ngawur =====
  const E = '780@lid', EP = '62857666777';
  await say(E, 'DAFTAR NOMOR GATEWAY', EP); await say(E, 'Toko Salah', EP);
  await say(E, 'sudah-ada', EP); assert.ok(/sudah dipakai/.test(last(E)), 'ID klien lama ditolak');
  await say(E, 'default', EP); assert.ok(/dicadangkan/.test(last(E)), 'ID terlarang ditolak');
  await say(E, 'ID Ngawur!!', EP); assert.ok(/huruf kecil/.test(last(E)));
  await say(E, 'toko-salah', EP); await say(E, '-', EP); // id, lalu webhook "-" (route check dilewati)
  await say(E, '0812', EP); assert.ok(/tidak masuk akal/.test(last(E)), 'nomor penerima ngawur ditolak');
  await say(E, '-', EP); // penerima notifikasi: tidak ada
  await say(E, `${EP}`, EP); assert.ok(/nomor bot itu sendiri/.test(last(E)), 'admin = nomor bot ditolak');
  await say(E, '081311111111, 081322222222, 081333333333', EP); assert.ok(/maksimal 2/.test(last(E)), '3 admin ditolak');
  await say(E, 'BATAL', EP); assert.ok(/dibatalkan/.test(last(E)));
  // nama dengan karakter kontrol dan teks raksasa
  const F = '781@lid', FP = '62857666888';
  await say(F, 'DAFTAR NOMOR GATEWAY', FP);
  await say(F, 'A'.repeat(2000), FP); assert.ok(/maksimal 60/.test(last(F)), 'teks raksasa dipotong lalu ditolak');
  await say(F, 'Toko\u0001\u0007 \nBudi', FP);
  assert.strictEqual(getDb().prepare("SELECT answers FROM registrations WHERE jid = ? AND status = 'interview'").get(F).answers.includes('"nama":"Toko Budi"'), true, 'karakter kontrol dibersihkan');
  await say(F, 'BATAL', FP);
  // nomor pendaftar tak terbaca: bot menanyakan nomor
  const U = '782@lid';
  await say(U, 'DAFTAR NOMOR GATEWAY', null); assert.ok(/Nomor WhatsApp yang akan dipasang/.test(last(U)));
  await say(U, 'abc', null); assert.ok(/tidak valid/.test(last(U)));
  await say(U, '0857 6669 999', null); assert.ok(/nama aplikasi/i.test(last(U)));
  await say(U, 'BATAL', null);

  // ===== 3. Admin salah langkah =====
  await say(B, 'SETUJU ZZZZ', BP); assert.ok(/Tidak ada permintaan/.test(last(B)), 'kode ngawur tidak berbuat apa-apa');
  const P1 = await daftar('Toko Satu');
  const accBefore = rd('accounts.json');
  // 3a. accounts.json rusak saat menyetujui: tidak ditimpa, permintaan tetap menunggu, bisa diulang
  fs.writeFileSync(T + '/accounts.json', '{{ rusak');
  await setujui(P1.code);
  assert.ok(/Gagal menyetujui/.test(last(B)), 'admin diberi tahu: ' + last(B));
  assert.strictEqual(rd('accounts.json'), '{{ rusak', 'berkas rusak TIDAK ditimpa');
  assert.strictEqual(regRow(P1.code).status, 'pending'); assert.ok(!cbs['toko-satu'], 'tidak ada unit setengah jadi');
  fs.writeFileSync(T + '/accounts.json', accBefore);
  await setujui(P1.code);
  assert.strictEqual(regRow(P1.code).status, 'approved', 'diulang setelah berkas diperbaiki');
  assert.ok(accFile().accounts.some((a) => a.id === 'lama'), 'akun lama utuh');
  // 3b. SETUJU/TOLAK dua kali, atau sesudah disetujui
  const nB = got(B).length;
  await say(B, `SETUJU ${P1.code}`, BP); await say(B, `TOLAK ${P1.code}`, BP);
  assert.ok(got(B).slice(nB).every((t) => /Tidak ada permintaan/.test(t)), 'keputusan ganda diabaikan');
  assert.strictEqual(accFile().accounts.filter((a) => a.id === 'toko-satu').length, 1, 'akun tidak ganda');
  // 3c. SETUJU dari nomor yang bukan admin diam-diam diabaikan (tidak membocorkan apa pun)
  const P2 = await daftar('Toko Dua');
  const nP = got(P2.jid).length;
  await say(P2.jid, `SETUJU ${P2.code}`, P2.phone);
  assert.strictEqual(regRow(P2.code).status, 'pending'); assert.strictEqual(got(P2.jid).length, nP, 'tanpa balasan ke penyusup');

  // ===== 4. Tautan terhenti di tengah jalan: clients.json rusak, lalu pulih =====
  await setujui(P1.code === P2.code ? P2.code : P2.code); // P2 disetujui juga
  assert.strictEqual(regRow(P2.code).status, 'approved');
  const clientsGood = rd('clients.json');
  fs.writeFileSync(T + '/clients.json', 'bukan json');
  const nBt = got(B).length;
  await online('toko-dua', P2.phone);
  assert.strictEqual(rd('clients.json'), 'bukan json', 'clients.json rusak TIDAK ditimpa');
  assert.strictEqual(regRow(P2.code).status, 'approved', 'pendaftaran tetap menunggu penyelesaian');
  assert.ok(got(B).slice(nBt).some((t) => /pembuatan klien\/token gagal/.test(t)), 'admin diberi tahu kegagalan');
  assert.ok(!got(P2.jid).some((t) => /Token API/.test(t)), 'belum ada token terkirim');
  fs.writeFileSync(T + '/clients.json', clientsGood);
  await sleep(900); // percobaan ulang otomatis (REG_RETRY_MS=300)
  assert.strictEqual(regRow(P2.code).status, 'active', 'selesai sendiri setelah berkas pulih');
  assert.strictEqual(JSON.parse(rd('clients.json')).clients.filter((c) => c.id === 'toko-dua').length, 1, 'klien tidak ganda');
  assert.ok(JSON.parse(rd('clients.json')).clients.some((c) => c.id === 'sudah-ada' && c.token_hash === 'x'), 'klien lama utuh');
  assert.ok(got(P2.jid).some((t) => /Token API/.test(t)), 'token terkirim setelah pulih');

  // ===== 4b. Pendaftar ber-webhook: .env hilang saat tautan selesai, lalu pulih =====
  n += 1; const W = `8${n}0@lid`, WP = `6285700${1000 + n}`;
  for (const t of ['DAFTAR NOMOR GATEWAY', 'Toko Web', '-', 'https://tokobudi.id/hook', '-', '-', '-', 'YA']) await say(W, t, WP);
  const wcode = /kode ([A-Z0-9]{4})\)/.exec(last(W))[1];
  await setujui(wcode);
  const envGood = rd('.env'); fs.unlinkSync(T + '/.env');
  await online('toko-web', WP);
  assert.strictEqual(regRow(wcode).status, 'approved', 'menunggu: .env hilang');
  fs.writeFileSync(T + '/.env', envGood);
  await sleep(1000);
  assert.strictEqual(regRow(wcode).status, 'active', 'selesai setelah .env pulih');
  assert.strictEqual(JSON.parse(rd('clients.json')).clients.filter((c) => c.id === 'toko-web').length, 1, 'klien tidak ganda walau diulang');
  assert.ok(/REGISTERED_APPS=.*api\/toko-web/.test(rd('.env')) && /CATATAN_PENTING=jangan-hilang/.test(rd('.env')));
  assert.strictEqual(got(W).filter((t) => /Token API/.test(t)).length, 1, 'token dikirim sekali');

  // ===== 5. Menyelesaikan tautan dua kali (nomor putus-nyambung) tidak menggandakan apa pun =====
  const tokens = got(P2.jid).filter((t) => /Token API/.test(t)).length;
  await online('toko-dua', P2.phone);
  assert.strictEqual(got(P2.jid).filter((t) => /Token API/.test(t)).length, tokens, 'token tidak dikirim ulang');
  // klien buatan Benny dengan ID sama tidak boleh tertimpa
  const P3 = await daftar('Toko Tiga', { id: 'toko-tiga' });
  const cl = JSON.parse(rd('clients.json')); cl.clients.push({ id: 'toko-tiga', label: 'Buatan Benny', token_hash: 'milik-benny', enabled: true });
  fs.writeFileSync(T + '/clients.json', JSON.stringify(cl));
  await setujui(P3.code);
  // ID sudah dipakai klien Benny SETELAH wawancara: persetujuan ditolak, bukan menimpa
  assert.ok(/Gagal menyetujui/.test(last(B)) && regRow(P3.code).status === 'pending', 'ID bentrok saat setuju ditolak: ' + last(B));
  assert.strictEqual(JSON.parse(rd('clients.json')).clients.find((c) => c.id === 'toko-tiga').token_hash, 'milik-benny');
  await say(B, `TOLAK ${P3.code}`, BP); assert.strictEqual(regRow(P3.code).status, 'rejected');

  // ===== 6. Akun dihapus manual saat menunggu tautan: nomor tidak terkunci selamanya =====
  const P4 = await daftar('Toko Empat');
  await setujui(P4.code);
  assert.ok(cbs['toko-empat']);
  const af = accFile(); af.accounts = af.accounts.filter((a) => a.id !== 'toko-empat'); fs.writeFileSync(T + '/accounts.json', JSON.stringify(af));
  await sleep(2600); // accounts.json dimuat ulang gateway
  assert.ok(stopped.includes('toko-empat'), 'unit akun yang dihapus dihentikan');
  await say(P4.jid, 'DAFTAR NOMOR GATEWAY', P4.phone);
  assert.ok(/nama aplikasi/i.test(last(P4.jid)), 'nomor bisa mendaftar lagi: ' + last(P4.jid));
  assert.strictEqual(regRow(P4.code).status, 'cancelled');
  await say(P4.jid, 'BATAL', P4.phone);

  // ===== 7. Batalkan yang sudah disetujui (chat dan panel) =====
  const P5 = await daftar('Toko Lima');
  await setujui(P5.code);
  fs.mkdirSync(T + '/auth_akun/toko-lima', { recursive: true }); fs.writeFileSync(T + '/auth_akun/toko-lima/creds.json', '{}');
  await say(B, `BATALKAN ${P5.code}`, BP);
  assert.ok(!accFile().accounts.some((a) => a.id === 'toko-lima'), 'akun dihapus');
  assert.ok(!fs.existsSync(T + '/auth_akun/toko-lima'), 'sesi dibersihkan');
  assert.strictEqual(regRow(P5.code).status, 'cancelled'); assert.ok(/dibatalkan/.test(last(P5.jid)), 'pendaftar diberi tahu');
  // yang sudah AKTIF tidak bisa dibatalkan lewat BATALKAN (hanya nonaktifkan di panel)
  await say(B, `BATALKAN ${P2.code}`, BP);
  assert.ok(/hanya yang menunggu tautan|berstatus active/.test(last(B)), last(B));
  assert.ok(accFile().accounts.some((a) => a.id === 'toko-dua'), 'akun aktif utuh');
  // lewat panel
  const P6 = await daftar('Toko Enam');
  await setujui(P6.code);
  fs.writeFileSync(T + '/keputusan.json', JSON.stringify({ decisions: [{ id: 'b1', code: P6.code, action: 'batal' }, { id: 'b2', code: P2.code, action: 'batal' }] }));
  await sleep(3000);
  assert.strictEqual(regRow(P6.code).status, 'cancelled', 'batal dari panel'); assert.ok(!accFile().accounts.some((a) => a.id === 'toko-enam'));
  assert.strictEqual(regRow(P2.code).status, 'active', 'permintaan aktif tidak berubah oleh batal dari panel');

  // ===== 8. Pemberitahuan ke admin dimatikan: SETUJU lewat chat tetap jalan =====
  const af2 = accFile(); af2.admin.enabled = false; fs.writeFileSync(T + '/accounts.json', JSON.stringify(af2));
  await sleep(2600);
  const P7 = await daftar('Toko Tujuh');
  assert.ok(!got(B).some((t) => t.includes(`[${P7.code}]`)), 'tanpa pemberitahuan ke admin saat dimatikan');
  await setujui(P7.code); assert.strictEqual(regRow(P7.code).status, 'approved');

  // ===== 9. Data lama tidak rusak =====
  const envNow = rd('.env');
  for (const l of ENV0.trim().split('\n')) if (!l.startsWith('REGISTERED_APPS=') && !l.startsWith('APP_LABELS_JSON=')) assert.ok(envNow.includes(l), '.env baris lama utuh: ' + l);
  assert.ok(/CATATAN_PENTING=jangan-hilang/.test(envNow));
  assert.ok(accFile().accounts.some((a) => a.id === 'lama' && a.phone === '62855000999' && a.status === 'active'), 'akun lama utuh di akhir');
  assert.ok(fs.readdirSync(T).some((f) => f.startsWith('clients.json.bak-')), 'cadangan clients.json dibuat');
  assert.ok(/^REGISTERED_APPS=kitacatat,api,api\/toko-web$/m.test(envNow), '.env hanya bertambah satu app');

  console.log('PENDAFTARAN-SALAH LULUS');
  process.exit(0);
})().catch((e) => { console.error('GAGAL:', e); process.exit(1); });
