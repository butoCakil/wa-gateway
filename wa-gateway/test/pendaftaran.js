const path = require('path'); const fs = require('fs'); const assert = require('assert'); const os = require('os');
/**
 * Uji pendaftaran nomor mitra lewat chat (multi-nomor tahap 5), tanpa WhatsApp
 * dan tanpa broker MQTT (Baileys & MQTT tiruan, seluruh index.js dijalankan):
 * wawancara + validasi, permintaan ke admin, SETUJU lewat chat, kode tautan,
 * konfirmasi admin aplikasi, tertaut -> klien+token, STATUS/KODE TAUTAN,
 * logout -> pemberitahuan, keputusan dari panel, kedaluwarsa, BATAL.
 *   node test/pendaftaran.js
 */
const G = path.resolve(__dirname, '..') + '/';
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'pendaftaran-'));
process.chdir(T);
fs.writeFileSync(T + '/.env', 'REGISTERED_APPS=kitacatat,api\nAPP_LABELS_JSON={}\n');
fs.writeFileSync(T + '/clients.json', JSON.stringify({ clients: [{ id: 'sudah-ada', label: 'Lama', token_hash: 'x', enabled: true }] }));
fs.writeFileSync(T + '/accounts.json', JSON.stringify({ admin: { enabled: true, phone: '6281200000' }, accounts: [] }));
Object.assign(process.env, {
  MQTT_URL: 'mqtt://x', REGISTERED_APPS: 'kitacatat,api', MENU_HIDDEN_APPS: 'api', DB_PATH: T + '/m.db',
  AUTH_DIR: T + '/auth', MEDIA_DIR: T + '/media', SEND_DELAY_MIN_MS: '0', SEND_DELAY_MAX_MS: '0', REPLY_WAIT_SECONDS: '0',
  LOG_LEVEL: 'silent', ACCOUNTS_FILE: T + '/accounts.json', DOTENV_CONFIG_QUIET: 'true',
  REGISTRATION_ENABLED: '1', CLIENTS_FILE: T + '/clients.json', PUBLIC_API_URL: 'https://waapi.example.com',
  PANEL_URL: 'http://100.1.1.1:8090', REG_DECISIONS_FILE: T + '/keputusan.json'
});
// DNS tiruan: hanya tokobudi.id yang ada (alamat publik).
require('dns').promises.lookup = async (h) => {
  if (h === 'tokobudi.id') return [{ address: '93.184.216.34', family: 4 }];
  throw new Error('ENOTFOUND');
};
let handlers; const pubs = []; const cbs = {}; const sent = []; const pairing = [];
require.cache[require.resolve(G + 'src/mqtt/client')] = { exports: { createMqttClient: () => ({ setHandlers: (h) => { handlers = h; }, publish: (t, o) => { pubs.push([t, o]); }, end: async () => {} }) } };
require.cache[require.resolve(G + 'src/baileys/connection')] = { exports: { startBaileys: (o) => {
  cbs[o.config.accountId] = o;
  return { stop() { o.stopped = true; }, requestPairingCode: async (ph) => { pairing.push([o.config.accountId, ph]); return 'ABCD1234'; } };
} } };
const mk = (acc, id, lid) => ({ user: { id, lid }, sendMessage: async (j, c) => { sent.push([acc, j, c.text]); }, sendPresenceUpdate: async () => {}, readMessages: async () => {} });
require(G + 'src/index.js');
const { getDb } = require(G + 'src/db/connection');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const inb = (from, text, phone) => cbs.default.onMessage({ from, phone_number: phone || null, text, timestamp: new Date().toISOString(), message_id: 'm' + Math.random() });
const got = (jid) => sent.filter((s) => s[0] === 'default' && s[1] === jid).map((s) => s[2]);
const last = (jid) => got(jid).pop() || '';
const accFile = () => JSON.parse(fs.readFileSync(T + '/accounts.json', 'utf8'));
const regRow = (code) => getDb().prepare('SELECT * FROM registrations WHERE code = ?').get(code);

const B = '500@lid', BP = '6281200000';
const P = '700@lid', PP = '62857111222';
const A = '600@lid', AP = '628130000011';
const say = async (jid, text, phone) => { inb(jid, text, phone); await sleep(150); };

(async () => {
  cbs.default.onStatus('online'); cbs.default.onSocketReady(mk('default', '6285111:1@s.whatsapp.net', '999:1@lid'));
  await sleep(50);
  // Benny pernah chat nomor default (syarat no_inbound_history untuk pemberitahuan)
  await say(B, 'halo', BP);

  // ---- wawancara ----
  await say(P, 'daftar nomor gateway', PP);
  assert.ok(/nama aplikasi/i.test(last(P)), 'tanya nama');
  await say(P, 'Toko Budi', PP);
  assert.ok(last(P).includes('toko-budi'), 'usulan id');
  await say(P, '-', PP);
  assert.ok(/webhook/i.test(last(P)));
  await say(P, 'http://tokobudi.id/hook', PP);
  assert.ok(/https/.test(last(P)) && /webhook/i.test(got(P)[got(P).length - 2] || ''), 'http ditolak, pertanyaan tetap');
  await say(P, 'https://localhost/hook', PP);
  assert.ok(/publik/.test(last(P)), 'localhost ditolak');
  await say(P, 'https://tokobudi.id/hook', PP);
  assert.ok(/route check/i.test(last(P)), 'lanjut route check');
  await say(P, '-', PP);
  assert.ok(/notifikasi/i.test(last(P)));
  await say(P, '0812 3456 789', PP);
  assert.ok(/admin/i.test(last(P)));
  await say(P, '08130000011', PP);
  assert.ok(last(P).includes('toko-budi') && last(P).includes('https://tokobudi.id/hook') && last(P).includes('628123456789') && last(P).includes(AP), 'ringkasan');
  await say(P, 'YA', PP);
  const code = /kode ([A-Z0-9]{4})\)/.exec(last(P))[1];
  assert.strictEqual(regRow(code).status, 'pending');
  assert.ok(got(B).some((t) => t.includes(`SETUJU ${code}`) && t.includes('http://100.1.1.1:8090/registrations')), 'Benny diberi tahu + tautan panel');

  // ---- bukan Benny: SETUJU tidak diproses ----
  await say(P, `SETUJU ${code}`, PP);
  assert.strictEqual(regRow(code).status, 'pending', 'hanya nomor admin yang bisa menyetujui');

  // ---- Benny menyetujui lewat chat ----
  await say(B, `setuju ${code}`, BP);
  await sleep(200);
  assert.strictEqual(regRow(code).status, 'approved');
  const acc = accFile().accounts.find((a) => a.id === 'toko-budi');
  assert.ok(acc && acc.status === 'linking' && acc.phone === PP && acc.apps[0] === 'api/toko-budi');
  assert.deepStrictEqual(acc.admins, [{ phone: AP, confirmed: false }]);
  assert.ok(cbs['toko-budi'], 'unit akun baru dijalankan');
  assert.deepStrictEqual(pairing[0], ['toko-budi', PP]);
  assert.ok(got(P).some((t) => t.includes('ABCD-1234')), 'kode tautan dikirim ke pendaftar');
  assert.ok(got(P).some((t) => t.includes('DISETUJUI')));
  assert.ok(got(P).some((t) => t.includes(AP) && /belum bisa dikirim/.test(t)), 'admin belum pernah chat -> pendaftar diberi tahu');
  assert.ok(/disetujui/.test(last(B)));

  // ---- admin aplikasi konfirmasi ----
  await say(A, `ADMIN ${code}`, AP);
  assert.strictEqual(accFile().accounts.find((a) => a.id === 'toko-budi').admins[0].confirmed, true);
  assert.ok(/Terima kasih/.test(last(A)));

  // ---- tertaut -> klien + token ----
  cbs['toko-budi'].onStatus('online'); cbs['toko-budi'].onSocketReady(mk('toko-budi', `${PP}:3@s.whatsapp.net`, '777:3@lid'));
  await sleep(300);
  const clients = JSON.parse(fs.readFileSync(T + '/clients.json', 'utf8')).clients;
  const cl = clients.find((c) => c.id === 'toko-budi');
  assert.ok(cl && cl.webhook_url === 'https://tokobudi.id/hook' && cl.payload_format === 'generic' && cl.origin === 'registrasi' && cl.enabled && cl.numbers[0] === '628123456789');
  const tokMsg = got(P).find((t) => t.includes('Token API'));
  const token = /\n([0-9a-f]{64})\n/.exec(tokMsg)[1];
  assert.strictEqual(require('crypto').createHash('sha256').update(token).digest('hex'), cl.token_hash, 'hash cocok token yang dikirim');
  assert.ok(tokMsg.includes('https://waapi.example.com/send') && tokMsg.includes(cl.webhook_token));
  assert.ok(!JSON.stringify(clients).includes(token), 'token mentah tidak tersimpan');
  assert.ok(/REGISTERED_APPS=.*api\/toko-budi/.test(fs.readFileSync(T + '/.env', 'utf8')), 'app webhook masuk .env');
  assert.strictEqual(accFile().accounts.find((a) => a.id === 'toko-budi').status, 'active');
  assert.strictEqual(regRow(code).status, 'active');
  assert.ok(got(B).some((t) => /berhasil tertaut/.test(t)) && got(A).some((t) => /berhasil tertaut/.test(t)));

  // ---- perintah pemilik nomor (pesan dari nomor sendiri tetap dilayani) ----
  await say(P, 'status nomor gateway', PP);
  assert.ok(/Toko Budi/.test(last(P)) && /Hari ini/.test(last(P)));

  // ---- logout ----
  fs.mkdirSync(T + '/auth_akun/toko-budi', { recursive: true }); fs.writeFileSync(T + '/auth_akun/toko-budi/creds.json', '{}');
  const nB = got(B).length; const nP = got(P).length; const nA = got(A).length;
  cbs['toko-budi'].onStatus('offline', { reason: 'logged-out' });
  await sleep(300);
  assert.strictEqual(accFile().accounts.find((a) => a.id === 'toko-budi').status, 'logged_out');
  assert.ok(got(B).length > nB && /LOGOUT/.test(last(B)), 'Benny diberi tahu logout');
  assert.ok(got(P).length > nP && /LOGOUT/.test(last(P)), 'bot diberi tahu logout');
  assert.ok(got(A).length > nA && /LOGOUT/.test(last(A)), 'admin terkonfirmasi diberi tahu logout');
  assert.ok(cbs['toko-budi'].stopped, 'unit logout dihentikan');

  // ---- KODE TAUTAN: sesi lama dihapus, kode baru ----
  const prev = cbs['toko-budi'];
  await say(P, 'kode tautan', PP);
  await sleep(200);
  assert.ok(!fs.existsSync(T + '/auth_akun/toko-budi/creds.json'), 'sesi lama dibersihkan');
  assert.strictEqual(accFile().accounts.find((a) => a.id === 'toko-budi').status, 'linking');
  assert.notStrictEqual(cbs['toko-budi'], prev, 'unit baru dijalankan');
  assert.strictEqual(pairing.length, 2);

  // ---- ID sudah dipakai: usulan diberi akhiran ----
  const P5 = '705@lid';
  await say(P5, 'DAFTAR NOMOR GATEWAY', '62857000555');
  await say(P5, 'Toko Budi', '62857000555');
  assert.ok(last(P5).includes('toko-budi-2'), 'usulan id bebas bentrok');
  await say(P5, 'toko-budi', '62857000555');
  assert.ok(/sudah dipakai/.test(last(P5)));
  await say(P5, 'BATAL', '62857000555');
  assert.ok(/dibatalkan/.test(last(P5)));

  // ---- nomor sudah terdaftar tidak bisa mendaftar lagi ----
  const before = got(P).length;
  await say(P, 'DAFTAR NOMOR GATEWAY', PP);
  assert.ok(got(P).length > before && /sudah terdaftar/.test(last(P)));

  // ---- keputusan dari panel: sunting lalu tolak ----
  const P2 = '701@lid', P2P = '62857999888';
  for (const t of ['DAFTAR NOMOR GATEWAY', 'Toko Dua', '-', '-', '-', '-']) await say(P2, t, P2P);
  assert.ok(/Ringkasan/.test(got(P2).slice(-1)[0]) || /Ringkasan/.test(last(P2)));
  await say(P2, 'YA', P2P);
  const code2 = /kode ([A-Z0-9]{4})\)/.exec(last(P2))[1];
  fs.writeFileSync(T + '/keputusan.json', JSON.stringify({ decisions: [
    { id: 'd0', code: code2, action: 'edit', edits: { webhook_url: 'http://x' } },
    { id: 'd1', code: code2, action: 'edit', edits: { nama: 'Toko Dua Baru' } },
    { id: 'd2', code: code2, action: 'tolak', reason: 'uji panel' }
  ] }));
  await sleep(3000);
  const r2 = regRow(code2);
  assert.strictEqual(r2.status, 'rejected');
  assert.strictEqual(JSON.parse(r2.answers).nama, 'Toko Dua Baru', 'suntingan panel diterapkan');
  assert.ok(/ditolak/.test(last(P2)) && /uji panel/.test(last(P2)));

  // ---- wawancara kedaluwarsa ----
  const P3 = '702@lid';
  await say(P3, 'DAFTAR NOMOR GATEWAY', '62857222333');
  getDb().prepare("UPDATE registrations SET updated_at = '2000-01-01 00:00:00' WHERE jid = ?").run(P3);
  await say(P3, 'Toko Tiga', '62857222333');
  assert.strictEqual(getDb().prepare('SELECT status FROM registrations WHERE jid = ?').get(P3).status, 'expired');

  console.log('PENDAFTARAN LULUS');
  process.exit(0);
})().catch((e) => { console.error('GAGAL:', e); process.exit(1); });
