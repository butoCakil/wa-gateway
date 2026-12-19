const assert = require('assert'); const fs = require('fs'); const os = require('os'); const path = require('path'); const { execSync } = require('child_process');
/**
 * Uji wa-api tahap 6: penjaga URL saat memanggil (anti-SSRF, DNS rebinding),
 * dan peta app -> nomor dari accounts.json.   node test/uji.js
 */
const dns = require('dns');
const realLookup = dns.lookup;
const hosts = { 'rebind.example.com': '127.0.0.1', 'ts.example.com': '100.100.1.1', 'ok.example.com': '93.184.216.34' };
dns.lookup = (h, o, cb) => { // DNS tiruan (callback, {all:true})
  if (typeof o === 'function') { cb = o; o = {}; }
  const ip = hosts[h]; if (!ip) return realLookup(h, o, cb); // literal IP / localhost / lainnya: DNS asli
  return o.all ? cb(null, [{ address: ip, family: 4 }]) : cb(null, ip, 4);
};
const { postJson, isPrivateIp, guardedLookup } = require('../src/safeHttp');
const { createAkunLookup } = require('../src/akun');
const gagal = async (p, re, nama) => { try { await p; } catch (e) { assert.ok(re.test(e.message + e.code), `${nama}: ${e.message}`); return; } assert.fail(`${nama}: seharusnya ditolak`); };

(async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '100.64.0.1', '172.16.0.1', '192.168.1.1', '169.254.1.1', '::1', 'fd00::1', '::ffff:10.0.0.1', 'fe80::1']) assert.ok(isPrivateIp(ip), ip);
  for (const ip of ['8.8.8.8', '93.184.216.34', '2606:4700::1111']) assert.ok(!isPrivateIp(ip), ip);

  await gagal(postJson('http://ok.example.com/x'), /https/, 'http');
  await gagal(postJson('https://localhost/x'), /non-publik/, 'localhost');
  await gagal(postJson('https://127.0.0.1/x'), /non-publik/, 'ip loopback');
  await gagal(postJson('https://host.ts.net/x'), /non-publik/, 'ts.net');
  await gagal(postJson('https://u:p@ok.example.com/x'), /kredensial/, 'kredensial');
  // nama publik saat didaftarkan, kini diarahkan ke alamat internal (DNS rebinding) -> ditolak di koneksi
  await gagal(postJson('https://rebind.example.com/x', { timeoutMs: 3000 }), /EBLOCKED|non-publik/, 'rebinding loopback');
  await gagal(postJson('https://ts.example.com/x', { timeoutMs: 3000 }), /EBLOCKED|non-publik/, 'rebinding tailscale');

  // jalur sukses: server TLS lokal, lookup disuntik (alamat tiruan dianggap publik oleh pemanggil)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tls-'));
  try {
    execSync(`openssl req -x509 -newkey rsa:2048 -nodes -keyout ${dir}/k.pem -out ${dir}/c.pem -days 1 -subj /CN=ok.example.com 2>/dev/null`);
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    const srv = require('https').createServer({ key: fs.readFileSync(dir + '/k.pem'), cert: fs.readFileSync(dir + '/c.pem') }, (req, res) => {
      let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ is_user: true, got: JSON.parse(b), auth: req.headers.authorization })); });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const lookup = (h, o, cb) => (o && o.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4));
    const u = new URL('https://ok.example.com'); u.port = srv.address().port;
    const r = await postJson(u.toString(), { headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' }, body: JSON.stringify({ phone_number: '62' }), lookup });
    const j = await r.json();
    assert.strictEqual(r.status, 200); assert.strictEqual(j.is_user, true); assert.strictEqual(j.got.phone_number, '62'); assert.strictEqual(j.auth, 'Bearer t');
    srv.close();
  } catch (e) { if (/openssl/.test(String(e.message))) console.log('(openssl tidak ada: jalur sukses dilewati)'); else throw e; }

  // ---- peta app -> nomor ----
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'akun-')), 'accounts.json');
  const lk = createAkunLookup(f, { warn() {} });
  assert.strictEqual(lk.phoneOfClient('toko'), null, 'berkas belum ada -> bawaan');
  fs.writeFileSync(f, JSON.stringify({ accounts: [{ id: 'toko', phone: '+62 857-111', apps: ['api/toko'] }, { id: 'x', phone: '', apps: ['api/x'] }] }));
  assert.strictEqual(lk.phoneOfClient('toko'), '62857111');
  assert.strictEqual(lk.phoneOfClient('x'), null, 'akun tanpa nomor -> bawaan');
  assert.strictEqual(lk.phoneOfClient('lain'), null);
  await new Promise((r) => setTimeout(r, 20));
  fs.writeFileSync(f, JSON.stringify({ accounts: [{ id: 'toko', phone: '62999', apps: ['api/toko'] }] }));
  fs.utimesSync(f, new Date(), new Date(Date.now() + 5000));
  assert.strictEqual(lk.phoneOfClient('toko'), '62999', 'dimuat ulang saat berkas berubah');
  console.log('WA-API LULUS'); process.exit(0);
})().catch((e) => { console.error('GAGAL:', e); process.exit(1); });
