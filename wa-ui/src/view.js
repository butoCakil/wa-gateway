/**
 * Tampilan panel. Bahasa visual: panel instrumen telekomunikasi —
 * data dalam mono seperti bacaan alat ukur, label dalam sans, palet slate
 * dengan aksen amber/teal seperti panel radio.
 *
 * Elemen tanda: STRIP DENYUT — 48 status terakhir sebagai segmen berwarna.
 * Sekali lihat terbaca apakah gateway stabil atau naik-turun.
 */
const esc = (s) =>
  String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const CSS = `
:root{
  --bg:#111a21; --surface:#18232b; --raised:#1f2c35; --line:#2a3a45;
  --ink:#dbe7ee; --ink-dim:#8ba0ad; --ink-faint:#5f7481;
  --ok:#5fc9a3; --warn:#e3aa4e; --crit:#e0736a; --idle:#42545f;
  --accent:#7fb2d4;
  --mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,"Liberation Mono",monospace;
  --sans:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",sans-serif;
}
*{box-sizing:border-box}
html,body{margin:0;padding:0}
body{background:var(--bg);color:var(--ink);font-family:var(--sans);font-size:14px;line-height:1.5;
 -webkit-font-smoothing:antialiased}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}

.shell{display:flex;min-height:100vh}
.rail{width:190px;flex:0 0 190px;background:var(--surface);border-right:1px solid var(--line);
 padding:18px 0;display:flex;flex-direction:column}
.brand{padding:0 18px 18px;border-bottom:1px solid var(--line);margin-bottom:14px}
.brand b{display:block;font-size:13px;letter-spacing:.14em;text-transform:uppercase;color:var(--ink)}
.brand span{font-family:var(--mono);font-size:11px;color:var(--ink-faint)}
.rail nav{display:flex;flex-direction:column;gap:1px;padding:0 8px}
.rail nav a{padding:9px 12px;border-radius:4px;color:var(--ink-dim);font-size:13px}
.rail nav a:hover{background:var(--raised);color:var(--ink);text-decoration:none}
.rail nav a.on{background:var(--raised);color:var(--ink);box-shadow:inset 2px 0 0 var(--accent)}
.rail .foot{margin-top:auto;padding:14px 18px 0;border-top:1px solid var(--line);
 font-family:var(--mono);font-size:11px;color:var(--ink-faint)}

main{flex:1;min-width:0;padding:22px 26px 60px}
h1{font-size:19px;font-weight:600;margin:0 0 3px}
.sub{color:var(--ink-dim);font-size:13px;margin:0 0 20px}
h2{font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:var(--ink-dim);
 font-weight:600;margin:26px 0 10px}

/* --- strip denyut: elemen tanda --- */
.pulse-wrap{background:var(--surface);border:1px solid var(--line);border-radius:6px;padding:14px 16px;margin-bottom:18px}
.pulse-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:10px;flex-wrap:wrap}
.pulse-now{display:flex;align-items:center;gap:9px;font-family:var(--mono);font-size:15px}
.dot{width:9px;height:9px;border-radius:50%;flex:0 0 9px}
.dot.ok{background:var(--ok);box-shadow:0 0 0 3px rgba(95,201,163,.16)}
.dot.warn{background:var(--warn);box-shadow:0 0 0 3px rgba(227,170,78,.16)}
.dot.crit{background:var(--crit);box-shadow:0 0 0 3px rgba(224,115,106,.16)}
.dot.idle{background:var(--idle)}
.pulse-meta{font-family:var(--mono);font-size:11px;color:var(--ink-faint)}
.pulse{display:flex;gap:2px;align-items:flex-end;height:26px}
.seg{flex:1;min-width:2px;border-radius:1px;background:var(--idle);height:40%}
.seg.ok{background:var(--ok);height:100%}
.seg.warn{background:var(--warn);height:70%}
.seg.crit{background:var(--crit);height:70%}
.pulse-scale{display:flex;justify-content:space-between;font-family:var(--mono);
 font-size:10px;color:var(--ink-faint);margin-top:6px}

.grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(150px,1fr))}
.card{background:var(--surface);border:1px solid var(--line);border-radius:6px;padding:14px 16px}
.card .k{font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:var(--ink-dim)}
.card .v{font-family:var(--mono);font-size:25px;line-height:1.2;margin-top:5px}
.card .n{font-size:11px;color:var(--ink-faint);margin-top:3px}
.v.ok{color:var(--ok)} .v.warn{color:var(--warn)} .v.crit{color:var(--crit)}

/* meter batas harian */
.meter{height:5px;background:var(--raised);border-radius:3px;overflow:hidden;margin-top:9px}
.meter i{display:block;height:100%;background:var(--ok)}
.meter i.warn{background:var(--warn)} .meter i.crit{background:var(--crit)}

table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:left;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--ink-dim);
 font-weight:600;padding:8px 10px;border-bottom:1px solid var(--line);white-space:nowrap}
td{padding:8px 10px;border-bottom:1px solid rgba(42,58,69,.5);font-family:var(--mono);font-size:12px;
 vertical-align:top}
tr:hover td{background:var(--raised)}
.wrapper{background:var(--surface);border:1px solid var(--line);border-radius:6px;overflow:auto}
.tag{display:inline-block;padding:1px 7px;border-radius:3px;font-size:11px;font-family:var(--mono)}
.tag.in{background:rgba(127,178,212,.14);color:var(--accent)}
.tag.out{background:rgba(95,201,163,.14);color:var(--ok)}
.tag.bad{background:rgba(224,115,106,.14);color:var(--crit)}
.tag.dim{background:var(--raised);color:var(--ink-dim)}

.btn{display:inline-block;background:var(--raised);color:var(--ink);border:1px solid var(--line);
 border-radius:4px;padding:7px 13px;font-size:13px;font-family:var(--sans);cursor:pointer}
.btn:hover{border-color:var(--accent)}
.btn.warn{color:var(--warn)}
input[type=text],input[type=password],input[type=number],select{
 background:var(--bg);border:1px solid var(--line);border-radius:4px;color:var(--ink);
 padding:7px 10px;font-family:var(--mono);font-size:13px}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.filters{display:flex;gap:4px;margin-bottom:10px}
.filters a{padding:5px 11px;border-radius:4px;font-size:12px;color:var(--ink-dim);background:var(--surface);
 border:1px solid var(--line)}
.filters a.on{color:var(--ink);border-color:var(--accent)}
.note{background:var(--surface);border:1px solid var(--line);border-left:2px solid var(--warn);
 border-radius:4px;padding:11px 14px;font-size:13px;color:var(--ink-dim);margin:12px 0}
.note b{color:var(--ink)}
.flash{background:var(--surface);border:1px solid var(--line);border-left:2px solid var(--ok);
 border-radius:4px;padding:11px 14px;margin-bottom:16px;font-size:13px}
.flash.bad{border-left-color:var(--crit)}
.empty{padding:34px 16px;text-align:center;color:var(--ink-faint);font-size:13px}
.qr{background:#fff;padding:16px;border-radius:6px;display:inline-block;line-height:0}
.mono{font-family:var(--mono)}
.dim{color:var(--ink-dim)}
.faint{color:var(--ink-faint)}
code{font-family:var(--mono);background:var(--raised);padding:1px 5px;border-radius:3px;font-size:12px}
pre{font-family:var(--mono);font-size:12px;background:var(--bg);border:1px solid var(--line);
 border-radius:4px;padding:12px;overflow:auto;color:var(--ink-dim)}

.lg-wrap{display:grid;grid-template-columns:260px 1fr;gap:14px;align-items:start}
.lg-list{display:flex;flex-direction:column;gap:4px;background:var(--surface);border:1px solid var(--line);border-radius:6px;padding:6px}
.lg{display:block;padding:8px 10px;border-radius:4px;color:var(--ink-dim)}
.lg:hover{background:var(--raised);text-decoration:none}
.lg.on{background:var(--raised);color:var(--ink);box-shadow:inset 2px 0 0 var(--accent)}
.lg-n{display:block;font-family:var(--mono);font-size:13px}
.lg-k{display:block;font-size:11px;color:var(--ink-faint);margin-top:2px}
.dotw{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--warn);margin-right:6px}
.lg-pane{background:var(--surface);border:1px solid var(--line);border-radius:6px;min-width:0}
.lg-head{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 12px;border-bottom:1px solid var(--line)}
.lg-pre{margin:0;border:0;border-radius:0 0 6px 6px;max-height:70vh;overflow:auto;white-space:pre-wrap;word-break:break-word;font-size:12px}
@media (max-width:760px){.lg-wrap{grid-template-columns:1fr}.lg-list{flex-direction:row;overflow-x:auto}.lg{flex:none;min-width:150px}}
.mnav{display:none}
.chart-m{display:none}
@media (max-width:760px){
  .shell{flex-direction:column}
  .rail nav,.rail .brand{display:none}
  .rail{padding:0;position:sticky;top:0;z-index:5;background:var(--bg)}
  .mnav{display:block}
  .chart-d{display:none}
  .chart-m{display:block}
  .mnav summary{list-style:none;display:flex;align-items:center;gap:10px;padding:12px 16px;cursor:pointer;
    background:var(--surface);border-bottom:1px solid var(--line)}
  .mnav summary::-webkit-details-marker{display:none}
  .mnav summary b{font-size:13px;letter-spacing:.06em;text-transform:uppercase}
  .mnav summary .cur{margin-left:auto;color:var(--ink);font-size:14px}
  .mnav summary .ico{font-size:18px;line-height:1;color:var(--accent)}
  .mnav .items{display:grid;grid-template-columns:1fr 1fr;gap:6px;padding:10px;background:var(--surface);
    border-bottom:1px solid var(--line)}
  .mnav .items a{padding:12px 12px;border-radius:6px;background:var(--raised);color:var(--ink-dim);font-size:14px}
  .mnav .items a.on{color:var(--ink);box-shadow:inset 0 0 0 1px var(--accent)}
  .mnav .items a.out{grid-column:1/-1;text-align:center;color:var(--ink-faint)}
  .rail{width:auto;flex:none;border-right:0}
  .rail .foot{display:none}
  main{padding:16px 14px 50px}
  .card .v{font-size:21px}
  /* Tabel konfigurasi: tiap baris menjadi satu kartu di layar sempit */
  table.cfg,table.cfg tbody{display:block;width:100%}
  table.cfg thead{display:none}
  table.cfg tr{display:block;padding:10px 12px;border-bottom:1px solid var(--line)}
  table.cfg td{display:block;padding:3px 0;border:0;min-width:0!important;word-break:break-word}
  table.cfg td[data-l]::before{content:attr(data-l) ': ';color:var(--ink-faint);font-size:11px}
}
@media (prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}
`;

const statusClass = (s, reason) => {
  if (s === 'online') return 'ok';
  if (s === 'qr-needed') return 'warn';
  if (s === 'offline') return reason === 'shutdown' || reason === 'lwt' ? 'warn' : 'crit';
  return 'idle';
};

const statusLabel = (s, reason) => {
  if (s === 'online') return 'Tersambung';
  if (s === 'qr-needed') return 'Menunggu pemindaian QR';
  if (s === 'offline') {
    if (reason === 'logged-out') return 'Sesi keluar — perlu QR baru';
    if (reason === 'connection-replaced') return 'Diambil alih proses lain';
    if (reason === 'shutdown') return 'Dihentikan';
    return 'Terputus';
  }
  if (s === 'stopped') return 'Dinonaktifkan';
  return 'Belum ada kabar';
};

function pulseStrip(pulse, current) {
  const segs = [];
  const pad = 48 - pulse.length;
  for (let i = 0; i < pad; i++) segs.push('<i class="seg" title="tidak ada data"></i>');
  for (const p of pulse) {
    const cls = statusClass(p.status, p.reason);
    const t = new Date(p.at).toLocaleString('id-ID');
    segs.push(`<i class="seg ${cls}" title="${esc(p.status)}${p.reason ? ' · ' + esc(p.reason) : ''} — ${esc(t)}"></i>`);
  }
  const cls = statusClass(current.status, current.reason);
  const since = current.at ? new Date(current.at).toLocaleString('id-ID') : '—';
  return `<section class="pulse-wrap">
    <div class="pulse-head">
      <div class="pulse-now"><span class="dot ${cls}"></span>${esc(statusLabel(current.status, current.reason))}</div>
      <div class="pulse-meta">kabar terakhir ${esc(since)}</div>
    </div>
    <div class="pulse">${segs.join('')}</div>
    <div class="pulse-scale"><span>48 perubahan status terakhir</span><span>sekarang →</span></div>
  </section>`;
}

/**
 * Di layar sempit semua tabel menjadi kartu (satu baris = satu kartu). Label tiap sel
 * diambil dari judul kolom (<th>) bila sel belum punya data-l, jadi halaman tidak perlu
 * memberi label satu per satu.
 */
function cardTables(html) {
  return html.replace(/<table([^>]*)>([\s\S]*?)<\/table>/g, (all, attrs, inner) => {
    const head = /<thead>([\s\S]*?)<\/thead>/.exec(inner);
    if (!head) return all;
    const labels = [...head[1].matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)]
      .map((m) => m[1].replace(/<[^>]*>/g, '').trim());
    const rest = inner.slice(head.index + head[0].length).replace(/<tr[\s>][\s\S]*?<\/tr>/g, (row) => {
      let i = 0;
      return row.replace(/<td([^>]*)>/g, (m, a) => {
        const idx = i++;
        if (idx === 0 || /data-l=/.test(a) || /colspan=/.test(a) || !labels[idx]) return m;
        return `<td${a} data-l="${esc(labels[idx])}">`;
      });
    });
    const cls = /class="/.test(attrs) ? (/\bcfg\b/.test(attrs) ? attrs : attrs.replace('class="', 'class="cfg ')) : `${attrs} class="cfg"`;
    return `<table${cls}>${inner.slice(0, head.index + head[0].length)}${rest}</table>`;
  });
}

function layout({ title, active, body, gatewayLabel }) {
  const nav = [
    ['/', 'Ringkasan'],
    ['/messages', 'Lalu lintas pesan'],
    ['/contacts', 'Kontak'],
    ['/numbers', 'Nomor WA'],
    ['/registrations', 'Pendaftaran'],
    ['/pairing', 'Pemindaian QR'],
    ['/apps', 'Aplikasi'],
    ['/integrations', 'Integrasi'],
    ['/config', 'Konfigurasi'],
    ['/logs', 'Log sistem'],
    ['/control', 'Kontrol']
  ];
  return `<!doctype html><html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<title>${esc(title)} · Panel WA Gateway</title><style>${CSS}</style></head><body>
<div class="shell">
  <aside class="rail">
    <div class="brand"><b>Gateway WA</b>${gatewayLabel ? `<span>${esc(gatewayLabel)}</span>` : ''}</div>
    <nav>${nav.map(([h, l]) => `<a href="${h}" ${h === active ? 'class="on"' : ''}>${esc(l)}</a>`).join('')}</nav>
    <details class="mnav"><summary><span class="ico">☰</span><b>Gateway WA</b>
      <span class="cur">${esc((nav.find(([h]) => h === active) || [0, title])[1])}</span></summary>
      <div class="items">${nav.map(([h, l]) => `<a href="${h}" ${h === active ? 'class="on"' : ''}>${esc(l)}</a>`).join('')}
      <a class="out" href="/logout">Keluar</a></div></details>
    <div class="foot">Panel internal<br>Akses lewat Tailscale<br><a href="/logout">Keluar</a></div>
  </aside>
  <main><!--PENDING-->${cardTables(body)}</main>
</div>
<script>
// Nilai rahasia (mis. token di URL webhook) disamarkan; klik untuk menampilkan/menyembunyikan.
document.addEventListener('click',function(e){var b=e.target.closest('[data-reveal]');if(!b)return;
var t=b.parentNode.querySelector('.sec');if(!t)return;var on=t.getAttribute('data-on')==='1';
t.textContent=on?t.getAttribute('data-mask'):t.getAttribute('data-full');t.setAttribute('data-on',on?'0':'1');
b.textContent=on?'tampilkan':'sembunyikan';});
// Tombol "Salin log": salin isi textarea tersembunyi. Panel dibuka lewat http (Tailscale), jadi
// navigator.clipboard tidak tersedia; dipakai execCommand sebagai cadangan.
document.addEventListener('click',function(e){var b=e.target.closest('[data-copy]');if(!b)return;
var t=document.getElementById(b.getAttribute('data-copy'));if(!t)return;var ok=false;
try{if(navigator.clipboard&&window.isSecureContext){navigator.clipboard.writeText(t.value);ok=true;}}catch(x){}
if(!ok){try{t.style.position='fixed';t.style.left='0';t.style.opacity='0';t.focus();t.select();t.setSelectionRange(0,t.value.length);ok=document.execCommand('copy');t.style.left='-9999px';}catch(x){}}
var old=b.getAttribute('data-l0')||b.textContent;b.setAttribute('data-l0',old);b.textContent=ok?'Tersalin ✓':'Gagal menyalin';
setTimeout(function(){b.textContent=old;},1800);});
</script></body></html>`;
}

function loginPage(err) {
  return `<!doctype html><html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark">
<title>Masuk · Panel WA Gateway</title><style>${CSS}
body{display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px}
.box{background:var(--surface);border:1px solid var(--line);border-radius:8px;padding:28px;width:100%;max-width:340px}
.box b{display:block;font-size:13px;letter-spacing:.14em;text-transform:uppercase;margin-bottom:4px}
.box p{color:var(--ink-dim);font-size:13px;margin:0 0 18px}
.box input{width:100%;margin-bottom:12px}
.box .btn{width:100%;text-align:center}
</style></head><body>
<form class="box" method="post" action="/login">
  <b>WA Gateway</b>
  <p>Panel operator. Masukkan kata sandi untuk melanjutkan.</p>
  ${err ? `<div class="flash bad">${esc(err)}</div>` : ''}
  <input type="password" name="password" placeholder="Kata sandi" autofocus autocomplete="current-password">
  <button class="btn" type="submit">Masuk</button>
</form></body></html>`;
}

/** Teks rahasia: tampil disamarkan, tombol "tampilkan" membukanya di browser. */
const secretSpan = (full, mask) => `<span class="sec mono" data-on="0" data-full="${esc(full)}" data-mask="${esc(mask)}">${esc(mask)}</span>
<button type="button" class="btn" data-reveal style="padding:1px 7px;font-size:11px;margin-left:6px">tampilkan</button>`;

module.exports = { secretSpan, esc, layout, loginPage, pulseStrip, statusClass, statusLabel };
