const { esc, layout, pulseStrip, statusClass } = require('./view');
const db = require('./db');

const fmtTime = (s) => (s ? new Date(s.includes('T') ? s : s.replace(' ', 'T') + 'Z').toLocaleString('id-ID') : '—');
const fmtDur = (ms) => {
  if (!ms) return '—';
  const m = Math.floor(ms / 60000), h = Math.floor(m / 60), d = Math.floor(h / 24);
  if (d) return `${d}h ${h % 24}j`;
  if (h) return `${h}j ${m % 60}m`;
  return `${m}m`;
};

/**
 * Arti dan saran penanganan per kode kegagalan gateway. Hanya berisi hal yang
 * pasti dari kode gateway/wa-api; bila kodenya tidak dikenal, tampil apa adanya.
 */
const FAIL_HELP = {
  'failed:no_inbound_history': {
    arti: 'Tujuan belum pernah mengirim pesan ke nomor gateway ini.',
    saran: 'Minta pemilik nomor mengirim satu pesan apa pun ke nomor gateway. Bila tujuan ini nomor lama atau nomor uji, cari sistem pengirim (kolom Klien) lalu ubah tujuannya.'
  },
  'failed:warmup_daily_limit': {
    arti: 'Batas kirim harian gateway sudah tercapai.',
    saran: 'Periksa apakah ada loop pengiriman; naikkan batas di Konfigurasi bila pemakaian memang wajar.'
  },
  'failed:rate_limited': {
    arti: 'Terlalu banyak pesan ke satu nomor dalam semenit; sudah dicoba ulang otomatis lalu menyerah.',
    saran: 'Periksa apakah sistem pengirim mengirim beruntun ke nomor yang sama.'
  },
  'failed:send_error': {
    arti: 'WhatsApp menolak atau koneksi terputus saat mengirim.',
    saran: 'Lihat pesan error di baris ini. Cek status koneksi di Ringkasan; pesan ini tidak dicoba ulang otomatis (kecuali pesan tertahan).'
  },
  'failed:media_missing': {
    arti: 'Berkas media tidak ditemukan saat akan dikirim.',
    saran: 'Pastikan MEDIA_DIR wa-api dan wa-gateway sama, dan berkas belum terhapus (disimpan 7 hari).'
  },
  'failed:invalid_destination': {
    arti: 'Nomor tujuan tidak valid.',
    saran: 'Periksa format nomor tujuan di sistem pengirim.'
  }
};
const failHelp = (st) => FAIL_HELP[st] || null;
const fmtTarget = (r) => {
  const nama = r.push_name ? ` <span class="faint">(${esc(r.push_name)})</span>` : '';
  return `${esc(r.phone_number)}${nama}`;
};

/* ---------- Ringkasan ---------- */
function overview({ current, pulse, stats, procs, dailyLimit, perApp, daily, repeated, gatewayLabel }) {
  const limit = dailyLimit === null ? null : parseInt(dailyLimit, 10);
  const unlimited = limit === 0 || limit === null;
  const pct = unlimited ? 0 : Math.min(100, Math.round((stats.sentToday / limit) * 100));
  const meterCls = pct >= 90 ? 'crit' : pct >= 70 ? 'warn' : '';

  const procRows = (procs || []).map((p) => `<tr>
      <td>${esc(p.name)}</td>
      <td><span class="tag ${p.status === 'online' ? 'out' : 'bad'}">${esc(p.status)}</span></td>
      <td>${fmtDur(p.uptimeMs)}</td><td>${p.memMb} MB</td><td>${p.restarts}</td></tr>`).join('');

  const max = Math.max(1, ...daily.map((d) => d.c));
  const bars = daily.map((d) => {
    const h = Math.max(3, Math.round((d.c / max) * 46));
    return `<div style="flex:1;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;gap:5px">
      <div style="width:100%;max-width:26px;height:${h}px;background:var(--ok);opacity:.75;border-radius:2px"
           title="${esc(d.d)}: ${d.c} pesan"></div>
      <span style="font-family:var(--mono);font-size:9px;color:var(--ink-faint)">${esc(d.d.slice(8))}</span>
    </div>`;
  }).join('');

  const appRows = (perApp || []).map((a) => `<tr><td>${esc(a.app)}</td>
      <td>${a.masuk || 0}</td><td>${a.keluar || 0}</td></tr>`).join('');

  const needQr = current.status === 'qr-needed' ||
    (current.status === 'offline' && current.reason === 'logged-out');

  return layout({
    title: 'Ringkasan', active: '/', gatewayLabel,
    body: `<h1>Ringkasan</h1><p class="sub">Kondisi gateway dan lalu lintas pesan hari ini.</p>
    ${needQr ? `<div class="note"><b>Gateway butuh pemindaian QR.</b> Pesan tidak bisa dikirim atau
      diterima sampai pemindaian selesai. <a href="/pairing">Buka halaman pemindaian</a>.</div>` : ''}
    ${(repeated || []).length ? `<div class="note" style="border-left-color:var(--warn)">
      <b>Pengiriman gagal berulang (24 jam terakhir):</b>
      <ul style="margin:6px 0 0 18px;padding:0">${repeated.map((r) => `<li>${fmtTarget(r)} —
        ${esc(String(r.status).replace('failed:', ''))} ${r.c}×${r.client_id ? `, klien <b>${esc(r.client_id)}</b>` : ''}</li>`).join('')}</ul>
      <a href="/messages?f=fail">Lihat rinciannya dan saran penanganan</a>.</div>` : ''}
    ${pulseStrip(pulse, current)}

    <div class="grid">
      <div class="card"><div class="k">Terkirim hari ini</div>
        <div class="v ${meterCls || 'ok'}">${stats.sentToday}${unlimited ? '' : ` <span class="faint" style="font-size:14px">/ ${limit}</span>`}</div>
        ${unlimited ? '<div class="n">tanpa batas harian</div>'
          : `<div class="meter"><i class="${meterCls}" style="width:${pct}%"></i></div>
             <div class="n">${pct}% dari batas harian</div>`}
      </div>
      <div class="card"><div class="k">Diterima hari ini</div><div class="v">${stats.inToday}</div>
        <div class="n">pesan masuk</div></div>
      <div class="card"><div class="k">Gagal hari ini</div>
        <div class="v ${stats.failedToday ? 'crit' : ''}">${stats.failedToday}</div>
        <div class="n">${stats.failedToday ? '<a href="/messages?f=fail">lihat penyebabnya</a>' : 'tidak ada kegagalan'}</div></div>
      <div class="card"><div class="k">Kontak dikenal</div><div class="v">${stats.contacts}</div>
        <div class="n">${stats.activeSessions} sesi aktif</div></div>
    </div>

    <h2>Pesan terkirim, 14 hari</h2>
    <div class="card"><div style="display:flex;gap:4px;align-items:flex-end;height:70px">${bars || '<span class="faint">Belum ada data</span>'}</div></div>

    <h2>Proses</h2>
    <div class="wrapper">${procs
      ? `<table><thead><tr><th>Proses</th><th>Status</th><th>Aktif</th><th>Memori</th><th>Restart</th></tr></thead>
         <tbody>${procRows}</tbody></table>`
      : '<div class="empty">Daftar proses tidak terbaca. Panel perlu akses perintah <code>pm2</code>.</div>'}</div>

    <h2>Per aplikasi, 7 hari</h2>
    <div class="wrapper">${appRows
      ? `<table><thead><tr><th>Aplikasi</th><th>Masuk</th><th>Keluar</th></tr></thead><tbody>${appRows}</tbody></table>`
      : '<div class="empty">Belum ada lalu lintas.</div>'}</div>`
  });
}

/* ---------- Lalu lintas pesan ---------- */
function messages({ rows, filter, client, q, clients, byTarget, fails, gatewayLabel }) {
  const qs = (o) => {
    const p = new URLSearchParams();
    const v = { f: filter, client, q, ...o };
    for (const [k, x] of Object.entries(v)) if (x && !(k === 'f' && x === 'all')) p.set(k, x);
    const t = p.toString();
    return '/messages' + (t ? '?' + t : '');
  };
  const f = (k, l) => `<a href="${esc(qs({ f: k }))}" class="${filter === k ? 'on' : ''}">${esc(l)}</a>`;

  const body = rows.length
    ? `<div class="wrapper"><table>
        <thead><tr><th>Waktu</th><th>Arah</th><th>Kontak</th><th>Aplikasi</th><th>Klien</th><th>Status</th></tr></thead>
        <tbody>${rows.map((r) => {
          const bad = String(r.status || '').startsWith('failed');
          const h = bad ? failHelp(r.status) : null;
          const kontak = `${esc(r.phone_number)}${r.push_name || r.real_phone
            ? `<br><span class="faint">${esc([r.push_name, r.real_phone].filter(Boolean).join(' · '))}</span>` : ''}`;
          return `<tr><td>${fmtTime(r.created_at)}</td>
            <td><span class="tag ${r.direction === 'inbound' ? 'in' : 'out'}">${r.direction === 'inbound' ? 'masuk' : 'keluar'}</span></td>
            <td>${kontak}</td>
            <td>${r.app_name ? esc(r.app_name) : '<span class="faint">gateway</span>'}</td>
            <td>${r.client_id ? esc(r.client_id) : '<span class="faint">—</span>'}</td>
            <td>${bad ? `<span class="tag bad">${esc(r.status)}</span>` : `<span class="tag dim">${esc(r.status)}</span>`}
              ${bad && r.error ? `<div class="faint" style="font-size:12px;margin-top:4px">${esc(r.error)}</div>` : ''}
              ${h ? `<div class="faint" style="font-size:12px;margin-top:4px;max-width:360px">${esc(h.arti)}<br><b>Saran:</b> ${esc(h.saran)}</div>` : ''}</td></tr>`;
        }).join('')}</tbody></table></div>`
    : '<div class="wrapper"><div class="empty">Tidak ada pesan yang cocok dengan filter ini.</div></div>';

  const failRows = (fails || []).map((x) => `<tr><td>${esc(x.status)}</td><td>${x.c}</td></tr>`).join('');
  const targetRows = (byTarget || []).map((x) => `<tr>
      <td>${fmtTarget(x)}</td>
      <td>${x.client_id ? `<a href="${esc(qs({ f: 'fail', client: x.client_id }))}">${esc(x.client_id)}</a>` : '<span class="faint">—</span>'}</td>
      <td>${esc(String(x.status).replace('failed:', ''))}</td>
      <td>${x.c}</td><td>${fmtTime(x.first_at)}</td><td>${fmtTime(x.last_at)}</td></tr>`).join('');
  const hasClientData = (clients || []).length > 0;

  return layout({
    title: 'Lalu lintas pesan', active: '/messages', gatewayLabel,
    body: `<h1>Lalu lintas pesan</h1>
    <p class="sub">Catatan metadata: waktu, arah, kontak, dan hasil pengiriman. Isi pesan tidak disimpan.</p>
    <div class="filters">${f('all', 'Semua')}${f('in', 'Masuk')}${f('out', 'Keluar')}${f('fail', 'Gagal')}</div>
    <form method="get" action="/messages" class="row" style="margin:10px 0">
      <input type="hidden" name="f" value="${esc(filter)}">
      <input type="text" name="q" value="${esc(q || '')}" placeholder="Cari nomor atau nama" style="width:210px">
      <select name="client" style="width:190px">
        <option value="">Semua klien</option>
        ${(clients || []).map((c) => `<option value="${esc(c)}" ${c === client ? 'selected' : ''}>${esc(c)}</option>`).join('')}
      </select>
      <button class="btn" type="submit">Terapkan</button>
      ${client || q ? `<a href="${esc(qs({ client: '', q: '' }))}">hapus filter</a>` : ''}
    </form>
    ${!hasClientData ? '<div class="note">Kolom <b>Klien</b> terisi untuk pesan keluar yang dikirim setelah gateway versi baru dijalankan; pesan lama tampil <span class="faint">—</span>.</div>' : ''}
    ${body}
    ${failRows ? `<h2>Penyebab kegagalan, 7 hari</h2>
      <div class="wrapper"><table><thead><tr><th>Penyebab</th><th>Jumlah</th></tr></thead>
      <tbody>${failRows}</tbody></table></div>` : ''}
    ${targetRows ? `<h2>Kegagalan per tujuan dan klien, 7 hari</h2>
      <div class="wrapper"><table><thead><tr><th>Tujuan</th><th>Klien</th><th>Penyebab</th><th>Jumlah</th><th>Pertama</th><th>Terakhir</th></tr></thead>
      <tbody>${targetRows}</tbody></table></div>
      <div class="note"><b>no_inbound_history</b> berarti gateway menolak mengirim ke kontak yang belum
      pernah menghubungi lebih dulu. Itu perlindungan yang disengaja, bukan kerusakan. Bila tujuannya
      terus sama, sistem pengirim (kolom Klien) yang perlu diperiksa. Klien tampil kosong untuk pesan
      yang dikirim sebelum pencatatan klien aktif.</div>` : ''}`
  });
}

/* ---------- Kontak ---------- */
function contacts({ rows, gatewayLabel }) {
  const body = rows.length
    ? `<div class="wrapper"><table>
        <thead><tr><th>Nomor</th><th>Nama</th><th>Aplikasi aktif</th><th>Terakhir terlihat</th><th>LID</th></tr></thead>
        <tbody>${rows.map((r) => `<tr>
          <td>${r.real_phone ? esc(r.real_phone) : '<span class="faint">tidak tersedia</span>'}</td>
          <td>${r.push_name ? esc(r.push_name) : '<span class="faint">—</span>'}</td>
          <td>${r.active_app ? `<span class="tag out">${esc(r.active_app)}</span>` : '<span class="faint">—</span>'}</td>
          <td>${fmtTime(r.last_seen_at)}</td>
          <td class="faint">${esc(r.lid)}</td></tr>`).join('')}</tbody></table></div>`
    : '<div class="wrapper"><div class="empty">Belum ada kontak. Kontak tercatat setelah seseorang mengirim pesan ke gateway.</div></div>';

  return layout({
    title: 'Kontak', active: '/contacts', gatewayLabel,
    body: `<h1>Kontak</h1>
    <p class="sub">Setiap orang yang pernah menghubungi gateway, beserta aplikasi yang sedang melayaninya.</p>
    ${body}
    <div class="note">WhatsApp kini memakai <b>LID</b> sebagai penanda percakapan dan menyembunyikan nomor
    telepon. Gateway menyimpan pasangannya saat nomor masih terkirim, sehingga nomor tetap dikenali
    walau WhatsApp berhenti mengirimkannya.</div>`
  });
}

/* ---------- Pemindaian QR ---------- */
function pairing({ current, qrSvg, qrAt, gatewayLabel }) {
  let panel;
  if (qrSvg) {
    panel = `<div class="qr">${qrSvg}</div>
      <p class="sub" style="margin-top:14px">Buka WhatsApp di ponsel → <b>Perangkat Tertaut</b> →
      <b>Tautkan perangkat</b>, lalu pindai kode ini. Kode berganti otomatis; muat ulang halaman
      kalau sudah kedaluwarsa.</p>
      <p class="faint mono" style="font-size:11px">kode diterima ${esc(new Date(qrAt).toLocaleString('id-ID'))}</p>`;
  } else if (current.status === 'online') {
    panel = `<div class="note" style="border-left-color:var(--ok)"><b>Gateway sudah tersambung.</b>
      Tidak ada yang perlu dipindai.</div>`;
  } else {
    panel = `<div class="empty">Tidak ada kode QR yang menunggu.<br><br>
      Kode muncul di sini otomatis saat gateway meminta pemindaian.</div>`;
  }

  return layout({
    title: 'Pemindaian QR', active: '/pairing', gatewayLabel,
    body: `<h1>Pemindaian QR</h1>
    <p class="sub">Tautkan nomor WhatsApp ke gateway tanpa membuka terminal.</p>
    ${panel}
    ${current.status === 'offline' && current.reason === 'logged-out'
      ? `<h2>Sesi keluar</h2>
        <div class="note"><b>Sesi lama sudah tidak berlaku.</b> Kode QR baru hanya muncul setelah
        data sesi lama dihapus. Jalankan di X200MA:
        <pre>pm2 stop wa-gateway
rm -rf ~/wa-gateway/auth_session/*
pm2 start wa-gateway</pre>
        Kode QR akan muncul di halaman ini beberapa detik kemudian.</div>` : ''}`
  });
}

/* ---------- Aplikasi ---------- */
function apps({ apps, flash, newToken, gatewayLabel }) {
  const rows = apps.map((a, i) => `<tr>
      <td><b>${esc(a.label)}</b><br><span class="faint">${esc(a.name)}</span></td>
      <td class="faint">wa/route/query/${esc(a.name)}<br>wa/inbound/${esc(a.name)}<br>wa/outbound/${esc(a.name)}</td>
      <td><form method="post" action="/apps/remove" style="margin:0">
        <input type="hidden" name="name" value="${esc(a.name)}">
        <button class="btn warn" type="submit"
          onclick="return confirm('Hapus ${esc(a.label)} dari gateway?\n\nPesan dari nomor yang hanya dikenal aplikasi ini tidak akan diroute lagi. Bridge-nya TIDAK ikut dihentikan.')">
          Hapus</button></form></td></tr>`).join('');

  return layout({
    title: 'Aplikasi', active: '/apps', gatewayLabel,
    body: `<h1>Aplikasi</h1>
    <p class="sub">Aplikasi yang dilayani gateway ini, beserta jalur pesannya.</p>
    ${flash ? `<div class="flash ${flash.ok ? '' : 'bad'}">${esc(flash.msg)}</div>` : ''}

    <div class="wrapper"><table>
      <thead><tr><th>Aplikasi</th><th>Jalur MQTT</th><th></th></tr></thead>
      <tbody>${rows || '<tr><td colspan="3" class="faint">Belum ada aplikasi terdaftar.</td></tr>'}</tbody>
    </table></div>
    <div class="note">Perubahan daftar ini baru berlaku setelah gateway dijalankan ulang —
    tombolnya muncul otomatis setelah Anda menyimpan.</div>

    <h2>Tambah aplikasi</h2>
    <div class="card">
      <form method="post" action="/apps/add" class="row">
        <input type="text" name="name" placeholder="nama-teknis" pattern="[a-z0-9][a-z0-9_-]{1,31}"
               title="huruf kecil, angka, - atau _ (2–32 karakter)" required style="width:190px">
        <input type="text" name="label" placeholder="Nama tampilan" maxlength="60" required style="width:210px">
        <button class="btn" type="submit">Tambah</button>
      </form>
      <p class="faint" style="margin-bottom:0">Nama teknis menjadi bagian dari topic MQTT dan
      tidak bisa diubah setelahnya. Nama tampilan yang dilihat pengguna di menu pilihan.</p>
    </div>

    <h2>Langkah setelah menambah aplikasi</h2>
    <div class="note">Panel hanya mendaftarkan aplikasi ke gateway. <b>Empat langkah berikut
    tetap dikerjakan lewat SSH</b>, dan tanpa itu aplikasi tidak akan menerima pesan apa pun.</div>
    <div class="card">
      <p><b>1. Buat user MQTT + ACL.</b> Ganti <code>NAMA</code> dengan nama teknis aplikasi:</p>
      <pre>PASS=$(openssl rand -base64 24)
mosquitto_passwd -b /etc/mosquitto/mqtt-creds/passwd NAMA_bridge "$PASS"
echo "$PASS"   # catat untuk .env bridge

cat &gt;&gt; /etc/mosquitto/acl &lt;&lt; 'EOF'

user NAMA_bridge
topic read wa/inbound/NAMA
topic read wa/route/query/NAMA
topic write wa/route/reply/NAMA
topic write wa/outbound/NAMA
topic read wa/outbound/NAMA/ack
topic read wa/gateway/status
EOF
sudo systemctl reload mosquitto</pre>
      <p><b>2. Siapkan subscriber.</b> Aplikasi yang bisa menjalankan proses long-running
      cukup subscribe MQTT langsung. Aplikasi PHP/webhook memerlukan bridge — salin pola
      <code>kitacatat-bridge</code> atau <code>elearning-bridge</code>.</p>
      <p><b>3. Kontrak yang harus dipenuhi:</b></p>
      <p style="margin-left:14px">Jawab <code>wa/route/query/NAMA</code> ke
      <code>wa/route/reply/NAMA</code> dengan <code>{request_id, is_user}</code> dalam
      &lt; 2 detik. Terima pesan di <code>wa/inbound/NAMA</code>, balas lewat
      <code>wa/outbound/NAMA</code> dengan <code>{to, text, request_id}</code>.</p>
      <p style="margin-left:14px" class="dim"><b>Penting:</b> isi <code>to</code> dengan nilai
      <code>from</code> apa adanya — jangan diganti nomor telepon.</p>
      <p><b>4. Tambahkan ke pengawasan watchdog</b> pada <code>PM2_APPS</code> di
      <code>~/wa-watchdog/.env</code>.</p>
    </div>

    <h2>Token acak</h2>
    <div class="card">
      <p class="dim" style="margin-top:0">Untuk <code>SEND_TOKEN</code> bridge atau token webhook
      aplikasi. Format heksadesimal — aman dipakai di URL dan ditempel manual.
      <b>Panel tidak menyimpannya</b>; salin sekarang atau buat lagi nanti.</p>
      ${newToken ? `<pre style="user-select:all">${esc(newToken)}</pre>` : ''}
      <form method="post" action="/apps/token" style="margin:0">
        <button class="btn" type="submit">Buat token baru</button>
      </form>
    </div>`
  });
}

/* ---------- Konfigurasi ---------- */
function config({ services, hardcoded, flash, gatewayLabel }) {
  const tag = (cls, t) => `<span class="tag ${cls}">${esc(t)}</span>`;

  const section = (svc) => {
    if (!svc.available) {
      return `<h2 id="${esc(svc.id)}">${esc(svc.title)}</h2>
        <div class="note">${esc(svc.reason)}</div>`;
    }
    const editableCount = svc.rows.filter((r) => r.def.edit).length;
    const rows = svc.rows.map((r) => {
      const d = r.def;
      let valueCell;
      if (d.type === 'secret') {
        valueCell = r.set
          ? `<span class="faint">•••••• terisi (${r.secretLen} karakter)</span>`
          : '<span class="faint">kosong</span>';
      } else if (d.edit) {
        const attrs = d.type === 'int'
          ? `type="number" min="${d.min}" max="${d.max}"`
          : 'type="number" min="0" max="1"';
        valueCell = `<input ${attrs} name="${esc(d.key)}" value="${esc(r.effective)}" style="width:110px">`;
      } else {
        valueCell = r.effective !== ''
          ? `<code style="word-break:break-all">${esc(r.effective)}</code>` : '<span class="faint">kosong</span>';
      }
      const status = d.type === 'secret' ? tag('dim', 'rahasia')
        : d.edit ? tag('out', 'bisa diubah') : tag('dim', 'baca-saja');
      const warn = r.missingRequired ? ` ${tag('bad', 'wajib, belum diisi')}` : '';
      const sourceCls = r.source === 'bawaan kode' ? 'faint' : '';
      return `<tr>
        <td><b>${esc(d.label)}</b><br><span class="faint mono" style="font-size:11px">${esc(d.key)}</span></td>
        <td>${valueCell}${r.changed ? '<br><span class="faint" style="font-size:11px">bawaan: ' + esc(d.def) + '</span>' : ''}</td>
        <td class="${sourceCls}">${esc(r.source)}${warn}</td>
        <td>${status}</td>
        <td class="faint" style="font-size:12px;min-width:220px">${esc(d.edit ? d.help : (d.note || ''))}</td></tr>`;
    }).join('');

    const table = `<div class="wrapper"><table class="cfg">
      <thead><tr><th>Pengaturan</th><th>Nilai</th><th>Sumber</th><th>Status</th><th>Keterangan</th></tr></thead>
      <tbody>${rows}</tbody></table></div>`;

    const body = editableCount && svc.id !== 'ui'
      ? `<form method="post" action="/config">
          <input type="hidden" name="service" value="${esc(svc.id)}">
          ${table}
          <div class="row" style="margin-top:10px">
            <button class="btn" type="submit">Simpan pengaturan ${esc(svc.title)}</button>
            <span class="faint">Berlaku setelah <b>${esc(svc.proc)}</b> dijalankan ulang.</span>
          </div></form>`
      : table;

    return `<h2 id="${esc(svc.id)}">${esc(svc.title)}</h2>
      <p class="sub" style="margin-top:-4px">${esc(svc.desc)} <span class="faint mono" style="font-size:11px">${esc(svc.path || '')}</span></p>
      ${body}`;
  };

  const hard = hardcoded.map((h) => `<tr><td>${esc(h[0])}</td><td>${esc(h[1])}</td>
      <td><code>${esc(h[2])}</code></td><td class="faint mono" style="font-size:11px">${esc(h[3])}</td></tr>`).join('');

  return layout({
    title: 'Konfigurasi', active: '/config', gatewayLabel,
    body: `<h1>Konfigurasi</h1>
    <p class="sub">Semua pengaturan yang dibaca gateway, wa-api, watchdog, dan panel ini: nilai efektif,
    sumbernya, dan mana yang bisa diubah. Kata sandi dan token tidak pernah ditampilkan.</p>
    ${flash ? `<div class="flash ${flash.ok ? '' : 'bad'}">${esc(flash.msg)}</div>` : ''}
    <div class="note" style="border-left-color:var(--accent)"><b>Cara membaca:</b> nilai di bawah adalah isi berkas
    <code>.env</code> (atau <b>bawaan kode</b> bila kosong). Proses yang belum dijalankan ulang sejak berkas diubah
    masih memakai nilai lama. Setiap penyimpanan membuat cadangan <code>.env.bak-*</code> di folder yang sama.
    Kredensial, lokasi berkas, alamat bind, dan port <b>sengaja baca-saja</b>: salah nilai bisa mematikan layanan
    atau mengunci akses ke panel. Ubah lewat SSH bila benar-benar perlu.</div>
    ${services.map(section).join('')}
    <h2>Nilai yang masih tertanam di kode</h2>
    <p class="sub" style="margin-top:-4px">Tidak bisa diubah tanpa mengubah kode.</p>
    <div class="wrapper"><table>
      <thead><tr><th>Proses</th><th>Hal</th><th>Nilai</th><th>Lokasi</th></tr></thead>
      <tbody>${hard}</tbody></table></div>`
  });
}

/* ---------- Integrasi (klien API) ---------- */
function integrations({ clients, flash, newToken, apiBase, botNumber, gatewayLabel }) {
  const rows = clients.map((c) => {
    const nomor = (c.numbers || []).join(', ') || '<span class="faint">belum ada</span>';
    return `<tr>
      <td><b>${esc(c.label)}</b><br><span class="faint">${esc(c.id)}</span></td>
      <td>${c.enabled === false ? '<span class="tag bad">nonaktif</span>' : '<span class="tag out">aktif</span>'}</td>
      <td class="faint">${esc(c.token_prefix || '?')}…</td>
      <td>${nomor}</td>
      <td>${c.webhook_url ? `<span class="faint">${esc(c.webhook_url)}</span>` : '<span class="faint">— (kirim saja)</span>'}${c.payload_format === 'fonnte_like' ? ' <span class="tag dim">fonnte_like</span>' : ''}</td>
      <td class="row" style="gap:5px">
        <form method="post" action="/integrations/token" style="margin:0">
          <input type="hidden" name="id" value="${esc(c.id)}">
          <button class="btn" type="submit" onclick="return confirm('Buat token baru untuk ${esc(c.label)}?\n\nToken lama langsung tidak berlaku — aplikasi berhenti mengirim sampai token baru dipasang.')">Token baru</button>
        </form>
        <form method="post" action="/integrations/toggle" style="margin:0">
          <input type="hidden" name="id" value="${esc(c.id)}">
          <button class="btn" type="submit">${c.enabled === false ? 'Aktifkan' : 'Nonaktifkan'}</button>
        </form>
        <form method="post" action="/integrations/remove" style="margin:0">
          <input type="hidden" name="id" value="${esc(c.id)}">
          <button class="btn warn" type="submit" onclick="return confirm('Hapus ${esc(c.label)} secara permanen?')">Hapus</button>
        </form>
      </td></tr>`;
  }).join('');

  const contohToken = newToken ? newToken.token : 'TOKEN_ANDA';

  return layout({
    title: 'Integrasi', active: '/integrations', gatewayLabel,
    body: `<h1>Integrasi</h1>
    <p class="sub">Hubungkan aplikasi apa pun ke WhatsApp lewat satu alamat tetap.</p>
    ${flash ? `<div class="flash ${flash.ok ? '' : 'bad'}">${esc(flash.msg)}</div>` : ''}

    ${newToken ? `<div class="card" style="border-left:2px solid var(--ok)">
      <div class="k" style="color:var(--ok)">Token untuk ${esc(newToken.label)}</div>
      <pre style="user-select:all;margin:10px 0">${esc(newToken.token)}</pre>
      <p class="dim" style="margin-bottom:0"><b>Salin sekarang.</b> Token hanya ditampilkan sekali —
      panel menyimpan sidik jarinya saja, bukan tokennya. Kalau hilang, buat token baru.</p>
    </div>` : ''}

    <h2>Aplikasi terhubung</h2>
    <div class="wrapper">${clients.length
      ? `<table><thead><tr><th>Aplikasi</th><th>Status</th><th>Token</th><th>Nomor</th><th>Webhook</th><th></th></tr></thead>
         <tbody>${rows}</tbody></table>`
      : '<div class="empty">Belum ada aplikasi terhubung. Tambahkan di bawah.</div>'}</div>

    <h2>Tambah aplikasi</h2>
    <div class="card">
      <form method="post" action="/integrations/add">
        <div class="row" style="margin-bottom:10px">
          <input type="text" name="id" placeholder="id-aplikasi" pattern="[a-z0-9][a-z0-9_-]{1,31}"
                 title="huruf kecil, angka, - atau _" required style="width:180px">
          <input type="text" name="label" placeholder="Nama tampilan" maxlength="60" required style="width:220px">
        </div>
        <div style="margin-bottom:10px">
          <input type="text" name="numbers" placeholder="Nomor penerima, pisahkan koma: 08123456789, 0857..."
                 style="width:100%;max-width:560px">
          <div class="faint" style="font-size:12px;margin-top:4px">Nomor yang akan menerima notifikasi.
          Format bebas (08…, +62…, 62…) — diseragamkan otomatis. Juga menentukan nomor mana
          yang balasannya diteruskan ke webhook.</div>
        </div>
        <div style="margin-bottom:12px">
          <input type="text" name="webhook_url" placeholder="Webhook URL (opsional) — http://100.x.x.x:3000/wa-hook"
                 style="width:100%;max-width:560px">
          <div class="faint" style="font-size:12px;margin-top:4px">Kosongkan bila aplikasi hanya mengirim,
          tidak menerima. Isi bila ingin membalas perintah lewat WhatsApp.</div>
        </div>
        <div style="margin-bottom:12px">
          <input type="text" name="route_check_url" placeholder="Route check URL (opsional) — untuk basis pengguna besar"
                 style="width:100%;max-width:560px">
          <div class="faint" style="font-size:12px;margin-top:4px">Isi hanya bila aplikasi punya banyak pengguna
          sendiri yang tidak praktis didaftarkan satu-satu sebagai nomor. Dicek lewat POST
          <code>{"phone_number":"62xxx"}</code>, dijawab <code>{"is_user":true|false}</code>. Hasilnya di-cache
          untuk mengurangi beban ke server aplikasi.</div>
        </div>
        <div style="margin-bottom:12px">
          <label style="display:block;font-size:13px;margin-bottom:5px">Format payload</label>
          <select name="payload_format" style="width:220px">
            <option value="generic" selected>generic (aplikasi baru)</option>
            <option value="fonnte_like">fonnte_like (migrasi dari bridge)</option>
          </select>
          <div class="faint" style="font-size:12px;margin-top:4px"><b>generic</b> untuk semua aplikasi baru.
          <b>fonnte_like</b> hanya dipakai memindahkan aplikasi yang sebelumnya sudah memakai bridge khusus
          (kitaCatat, AdaptLearn) — payload dikirim meniru Fonnte apa adanya, tanpa field <code>from</code>,
          supaya kode PHP yang ada tidak perlu diubah.</div>
        </div>
        <button class="btn" type="submit">Tambah &amp; buat token</button>
      </form>
    </div>

    <h2>Cara memakai</h2>
    <div class="card">
      <p style="margin-top:0"><b>Alamat pengiriman</b> — sama untuk semua aplikasi:</p>
      <pre>POST ${esc(apiBase)}/send</pre>

      <p><b>Contoh cURL:</b></p>
      <pre>curl -X POST ${esc(apiBase)}/send \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${esc(contohToken)}" \\
  -d '{"target":"081234567890","message":"Device Lab-1 OFFLINE sejak 14:20"}'</pre>

      <p><b>Jawaban berhasil:</b></p>
      <pre>{"ok":true,"status":"sent","request_id":"api-..."}</pre>
      <p class="dim"><code>status</code> bisa <code>sent</code> (sudah terkirim) atau
      <code>queued</code> (menunggu giliran karena jeda/rate limit — tetap akan dikirim,
      <b>jangan kirim ulang</b>).</p>

      <p><b>Jawaban gagal:</b></p>
      <pre>{"ok":false,"error":"no_inbound_history","message":"Nomor tujuan belum pernah..."}</pre>

      <table style="margin-top:12px"><thead><tr><th>Kode</th><th>Arti</th></tr></thead><tbody>
        <tr><td>401</td><td>Token salah atau aplikasi dinonaktifkan</td></tr>
        <tr><td>400</td><td>Isi permintaan tidak lengkap (target/message kosong)</td></tr>
        <tr><td>422</td><td>Ditolak gateway — lihat <code>error</code> dan <code>message</code></td></tr>
        <tr><td>200</td><td>Diterima</td></tr>
      </tbody></table>
    </div>

    <h2 style="color:var(--warn)">Syarat yang paling sering terlewat</h2>
    <div class="note"><b>Nomor penerima harus pernah mengirim pesan ke bot minimal sekali.</b><br><br>
    Gateway ini hanya membalas orang yang memulai kontak — itu aturan utama yang membedakannya
    dari pengirim spam, dan tidak bisa dilewati lewat API.<br><br>
    Minta setiap nomor penerima mengirim satu pesan apa pun (misal "halo") ke
    <b>${esc(botNumber)}</b>. Cukup <b>sekali seumur hidup</b>, bukan tiap hari.
    Selama belum, pengiriman ditolak dengan <code>no_inbound_history</code>.</div>

    <h2>Menerima balasan (webhook)</h2>
    <div class="card">
      <p style="margin-top:0">Bila <b>Webhook URL</b> diisi, setiap pesan dari nomor terdaftar
      dikirim ke sana sebagai POST JSON:</p>
      <pre>{
  "from": "100055591735530@lid",
  "phone_number": "6281234567890",
  "name": "Nama Pengirim",
  "message": "status",
  "message_id": "ABC...",
  "timestamp": "2026-08-15T04:12:00.000Z"
}</pre>
      <p>Untuk membalas, panggil <code>/send</code> seperti biasa dengan
      <code>target</code> berisi <code>phone_number</code>.</p>
      <p class="dim" style="margin-bottom:0">Webhook harus menjawab cepat (di bawah 15 detik).
      Kerjakan proses panjang setelah menjawab, jangan sebelum.</p>
    </div>

    <h2>Contoh kode</h2>
    <div class="card">
      <p style="margin-top:0"><b>PHP</b></p>
      <pre>function kirimWA($target, $pesan) {
    $ch = curl_init('${esc(apiBase)}/send');
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER =&gt; true,
        CURLOPT_POST           =&gt; true,
        CURLOPT_POSTFIELDS     =&gt; json_encode(['target' =&gt; $target, 'message' =&gt; $pesan]),
        CURLOPT_HTTPHEADER     =&gt; [
            'Content-Type: application/json',
            'Authorization: Bearer ' . WA_API_TOKEN,
        ],
        CURLOPT_TIMEOUT        =&gt; 25,
    ]);
    $resp = curl_exec($ch);
    curl_close($ch);
    return json_decode($resp, true);
}</pre>
      <p><b>Python</b></p>
      <pre>import requests

def kirim_wa(target, pesan):
    r = requests.post("${esc(apiBase)}/send",
        headers={"Authorization": f"Bearer {WA_API_TOKEN}"},
        json={"target": target, "message": pesan}, timeout=25)
    return r.json()</pre>
      <p><b>Node.js</b></p>
      <pre>async function kirimWA(target, message) {
  const r = await fetch('${esc(apiBase)}/send', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + WA_API_TOKEN
    },
    body: JSON.stringify({ target, message })
  });
  return r.json();
}</pre>
    </div>

    <h2>Memasang di mesin baru</h2>
    <div class="card">
      <p style="margin-top:0"><b>1. Pasang Tailscale</b> di mesin aplikasi:</p>
      <pre>curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up</pre>
      <p class="dim">Buka URL yang muncul, setujui dengan akun Tailscale yang sama.</p>

      <p><b>2. Pastikan bisa menjangkau X200MA:</b></p>
      <pre>curl -s ${esc(apiBase)}/health</pre>
      <p class="dim">Harus menjawab <code>{"ok":true,...}</code>. Kalau tidak,
      periksa <code>tailscale status</code> di kedua mesin.</p>

      <p><b>3. Buat aplikasi di panel ini</b>, salin tokennya.</p>

      <p><b>4. Minta nomor penerima chat ke bot</b> — lihat peringatan di atas.</p>

      <p><b>5. Uji kirim:</b></p>
      <pre>curl -X POST ${esc(apiBase)}/send \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer TOKEN_ANDA" \\
  -d '{"target":"NOMOR_ANDA","message":"Uji dari mesin baru"}'</pre>
      <p class="dim" style="margin-bottom:0">Kalau menjawab <code>{"ok":true}</code> dan pesan
      sampai di WhatsApp, pemasangan selesai. Simpan token di berkas konfigurasi aplikasi,
      jangan di dalam kode.</p>
    </div>`
  });
}

/* ---------- Kontrol ---------- */
function control({ procs, dailyLimit, allowed, flash, gatewayLabel }) {
  const rows = (procs || []).filter((p) => allowed.includes(p.name)).map((p) => `<tr>
      <td>${esc(p.name)}</td>
      <td><span class="tag ${p.status === 'online' ? 'out' : 'bad'}">${esc(p.status)}</span></td>
      <td>${fmtDur(p.uptimeMs)}</td>
      <td><form method="post" action="/control/restart" style="margin:0">
        <input type="hidden" name="name" value="${esc(p.name)}">
        <button class="btn warn" type="submit"
          onclick="return confirm('Jalankan ulang ${esc(p.name)}? Layanan terputus beberapa detik.')">
          Jalankan ulang</button></form></td></tr>`).join('');

  const limit = dailyLimit === null ? '' : dailyLimit;

  return layout({
    title: 'Kontrol', active: '/control', gatewayLabel,
    body: `<h1>Kontrol</h1>
    <p class="sub">Tindakan yang mengubah keadaan sistem. Gunakan dengan sadar.</p>
    ${flash ? `<div class="flash ${flash.ok ? '' : 'bad'}">${esc(flash.msg)}</div>` : ''}

    <h2>Jalankan ulang proses</h2>
    <div class="wrapper">${rows
      ? `<table><thead><tr><th>Proses</th><th>Status</th><th>Aktif</th><th></th></tr></thead><tbody>${rows}</tbody></table>`
      : '<div class="empty">Daftar proses tidak terbaca.</div>'}</div>
    <div class="note">Menjalankan ulang <b>wa-gateway</b> memutus WhatsApp beberapa detik. Pesan yang
    sedang dalam antrean akan dikirim ulang setelah tersambung kembali. Pemindaian QR
    <b>tidak</b> diperlukan selama data sesi masih utuh.</div>

    <h2>Batas kirim harian</h2>
    <div class="card">
      <p class="dim" style="margin:0">Batas saat ini: <b>${esc(limit === '' ? 'bawaan kode (50)' : (limit === '0' ? 'tanpa batas' : limit))}</b> pesan per hari.
      Pengaturan ini hanya diubah di <a href="/config#gateway">Konfigurasi</a> supaya tidak ada dua tempat yang bisa berbeda.</p>
    </div>`
  });
}

module.exports = { overview, messages, contacts, pairing, apps, integrations, config, control };
