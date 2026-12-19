const { esc, layout, pulseStrip, statusClass, statusLabel, secretSpan } = require('./view');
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

/** Kartu kesehatan sistem di Ringkasan. */
function healthCards(sys) {
  const card = (k, v, cls, n) => `<div class="card"><div class="k">${esc(k)}</div>
    <div class="v ${cls || ''}" style="font-size:18px">${v}</div><div class="n">${n || ''}</div></div>`;
  const cards = [];
  cards.push(card('MQTT (panel)', sys.mqtt ? 'tersambung' : 'terputus', sys.mqtt ? 'ok' : 'crit',
    sys.mqtt ? 'panel menerima status gateway' : 'status gateway tidak bisa diterima panel'));
  if (sys.api) {
    if (sys.api.error) {
      cards.push(card('wa-api', 'tidak terjangkau', 'crit', esc(sys.api.error)));
    } else {
      const bad = !sys.api.mqtt || sys.api.gateway_online === false;
      cards.push(card('wa-api', bad ? 'bermasalah' : 'sehat', bad ? 'warn' : 'ok',
        `MQTT ${sys.api.mqtt ? 'ya' : 'putus'} · gateway ${sys.api.gateway_online ? 'online' : 'offline'} · ${sys.api.clients ?? '?'} klien aktif`));
    }
  }
  if (sys.dbSize != null) {
    cards.push(card('Database gateway', `${(sys.dbSize / 1048576).toFixed(1)} MB`, '', 'ukuran berkas'));
  }
  if (sys.disk) {
    const used = Math.round((1 - sys.disk.freeGb / sys.disk.totalGb) * 100);
    cards.push(card('Disk', `${sys.disk.freeGb.toFixed(1)} GB kosong`, used >= 90 ? 'crit' : used >= 80 ? 'warn' : '',
      `${used}% terpakai dari ${sys.disk.totalGb.toFixed(0)} GB`));
  }
  if (sys.held) {
    cards.push(card('Pesan tertahan', String(sys.held.count), sys.held.count ? 'warn' : '',
      sys.held.count ? `tertua ${fmtTime(sys.held.oldest)}` : 'tidak ada antrean'));
  }
  return `<h2>Kesehatan sistem</h2><div class="grid">${cards.join('')}</div>`;
}


/* ---------- Grafik lalu lintas (Ringkasan) ---------- */
const nf = (n) => Number(n).toLocaleString('id-ID', { maximumFractionDigits: 1 });

// Warna deret grafik: biru, kuning, merah — sengaja berjauhan agar mudah dibedakan.
const SER = { masuk: '#4aa3ff', keluar: '#f5c542', gagal: '#ff5d5d' };

function trafficChart(ser, small = false) {
  // small = versi layar HP: kanvas lebih sempit supaya huruf sumbu tetap terbaca setelah diperkecil.
  const W = small ? 360 : 720, H = small ? 250 : 240, L = small ? 36 : 46, R = small ? 10 : 16, T = 14, B = small ? 28 : 30;
  const FS = small ? 11 : 13;
  const pts = ser.points, n = pts.length;
  const keys = ['masuk', 'keluar'].concat(ser.total.gagal > 0 ? ['gagal'] : []); // gagal hanya bila ada
  const peak = Math.max(1, ...keys.flatMap((k) => pts.map((d) => d[k]).concat(ser.base[k])));
  const step = Math.pow(10, Math.floor(Math.log10(peak)));
  const top = Math.ceil(peak / step) * step >= peak * 1.15 ? Math.ceil(peak / step) * step : Math.ceil((peak * 1.15) / step) * step;
  const x = (i) => L + (n === 1 ? 0 : (i * (W - L - R)) / (n - 1));
  const y = (v) => T + (H - T - B) * (1 - v / top);
  const line = (arr) => arr.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');

  const grid = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const v = top * f;
    return `<line x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke="var(--line)" stroke-width="1"/>
      <text x="${L - 6}" y="${(y(v) + 3).toFixed(1)}" text-anchor="end" fill="var(--ink-faint)" font-size="${FS}" font-family="var(--mono)">${nf(v)}</text>`;
  }).join('');
  const every = n > 14 ? (small ? 4 : 3) : (small ? 2 : 1);
  const xl = pts.map((d, i) => (i % every === 0 || i === n - 1)
    ? `<text x="${x(i).toFixed(1)}" y="${H - 9}" text-anchor="middle" fill="var(--ink-faint)" font-size="${FS}" font-family="var(--mono)">${esc(d.label)}</text>` : '').join('');
  const dots = (k) => pts.map((d, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(d[k]).toFixed(1)}" r="${small ? 2.5 : 3}" fill="${SER[k]}">
      <title>${esc(d.full)} — masuk ${d.masuk}, keluar ${d.keluar}, gagal ${d.gagal} (rata-rata titik ini: masuk ${nf(ser.base.masuk[i])}, keluar ${nf(ser.base.keluar[i])}, gagal ${nf(ser.base.gagal[i])})</title></circle>`).join('');
  // putus-putus = rata-rata di tiap titik sumbu X, bukan satu garis lurus
  const avg = (k) => `<polyline points="${line(ser.base[k])}" fill="none" stroke="${SER[k]}" stroke-width="1.5" stroke-dasharray="5 4" opacity=".8" stroke-linejoin="round"/>`;
  const main = (k) => `<polyline points="${line(pts.map((d) => d[k]))}" fill="none" stroke="${SER[k]}" stroke-width="2.2" stroke-linejoin="round"/>`;

  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block" role="img"
      aria-label="Grafik pesan masuk, keluar, dan gagal">
    ${grid}${xl}
    ${keys.map(avg).join('')}${keys.map(main).join('')}${keys.map(dots).join('')}
  </svg>`;
}

/** Teks log grafik (untuk tombol salin): satu baris per titik sumbu X. */
function chartLogText(ser, selLabel) {
  const head = [`Lalu lintas pesan — ${selLabel} — ${ser.range === '24j' ? '24 jam terakhir (per jam)' : '14 hari terakhir (per hari)'}`,
    `Rata-rata: ${ser.base.note}`,
    ['waktu', 'masuk', 'keluar', 'gagal', 'rata2_masuk', 'rata2_keluar', 'rata2_gagal'].join('\t')];
  const rows = ser.points.map((d, i) => [d.full, d.masuk, d.keluar, d.gagal,
    nf(ser.base.masuk[i]), nf(ser.base.keluar[i]), nf(ser.base.gagal[i])].join('\t'));
  rows.push(['TOTAL', ser.total.masuk, ser.total.keluar, ser.total.gagal, '', '', ''].join('\t'));
  return head.concat(rows).join('\n');
}

/** Tombol + area teks tersembunyi yang disalin ke papan klip oleh skrip di layout(). */
function copyBtn(id, text, label = 'Salin log') {
  return `<button type="button" class="btn" data-copy="${id}">${esc(label)}</button>
    <textarea id="${id}" readonly aria-hidden="true" tabindex="-1" style="position:absolute;left:-9999px;top:0;width:1px;height:1px">${esc(text)}</textarea>`;
}

function trafficSection({ ser, usage, apps, sel }) {
  const href = (o) => {
    const p = new URLSearchParams();
    const v = { r: ser.range, app: sel, ...o };
    if (v.r && v.r !== '24j') p.set('r', v.r);
    if (v.app) p.set('app', v.app);
    const t = p.toString();
    return '/' + (t ? '?' + t : '');
  };
  const tabs = [['24j', '24 jam'], ['14h', '14 hari']].map(([k, l]) =>
    `<a href="${esc(href({ r: k }))}" class="${ser.range === k ? 'on' : ''}">${l}</a>`).join('');
  const selLabel = !sel ? 'Semua aplikasi' : ((apps || []).find((a) => a.key === sel) || { label: sel }).label;
  const opts = [`<option value="">Semua aplikasi</option>`].concat((apps || []).map((a) =>
    `<option value="${esc(a.key)}"${a.key === sel ? ' selected' : ''}>${esc(a.label)}${a.label !== a.key && a.key !== 'gateway' ? ` (${esc(a.key)})` : ''}</option>`)).join('');

  // Satu baris per aplikasi terdaftar (juga yang belum punya lalu lintas), lalu yang pernah muncul di log.
  const byKey = new Map(usage.apps.map((u) => [u.key, u]));
  const list = (apps || []).map((a) => ({ ...a, ...(byKey.get(a.key) || { masuk: 0, keluar: 0, gagal: 0 }) }));
  const sumFwd = list.reduce((n, u) => n + u.masuk, 0);
  const totalAll = { masuk: usage.inboundTotal, keluar: list.reduce((n, u) => n + u.keluar, 0), gagal: list.reduce((n, u) => n + u.gagal, 0) };
  const selisih = Math.max(0, usage.inboundTotal - sumFwd);
  // Porsi = bagian dari seluruh lalu lintas (masuk + keluar), termasuk baris selisih,
  // dibulatkan dengan metode sisa terbesar supaya jumlahnya tepat 100%.
  const shares = list.map((u) => u.masuk + u.keluar).concat([selisih]);
  const grand = shares.reduce((a, b) => a + b, 0);
  const pct = (() => {
    if (grand === 0) return shares.map(() => 0);
    const raw = shares.map((v) => (v * 100) / grand);
    const out = raw.map(Math.floor);
    let left = 100 - out.reduce((a, b) => a + b, 0);
    raw.map((r, i) => [r - Math.floor(r), i]).sort((a, b) => b[0] - a[0]).forEach(([, i]) => { if (left-- > 0) out[i]++; });
    return out;
  })();
  const rows = list.map((u, i) => `<tr><td><a href="${esc(href({ app: u.key }))}">${esc(u.label)}</a>
        ${u.label !== u.key && u.key !== 'gateway' ? `<br><span class="faint">${esc(u.key)}</span>` : ''}${u.registered ? '' : ' <span class="faint">(tidak terdaftar)</span>'}</td>
      <td data-l="Masuk">${u.masuk}</td><td data-l="Keluar">${u.keluar}</td>
      <td data-l="Gagal">${u.gagal ? `<span class="tag bad">${u.gagal}</span>` : 0}</td>
      <td data-l="Porsi">${pct[i]}%</td></tr>`).join('');
  const noteFwd = usage.inboundTotal > 0 && sumFwd === 0
    ? `<div class="note" style="margin-top:8px">Tujuan pesan masuk baru dicatat sejak gateway versi terbaru dipasang,
        jadi kolom Masuk per aplikasi masih kosong untuk data lama.</div>` : '';
  const peak = ser.points.reduce((m, d) => (d.masuk + d.keluar > m.masuk + m.keluar ? d : m), ser.points[0] || { masuk: 0, keluar: 0, full: '-' });
  const per = ser.range === '24j' ? '24 jam terakhir' : '14 hari terakhir';

  return `<h2>Lalu lintas pesan, ${per}</h2>
    <div class="filters" style="align-items:center;flex-wrap:wrap">${tabs}
      <form method="get" action="/" style="margin-left:auto;display:flex;gap:6px">
        ${ser.range !== '24j' ? `<input type="hidden" name="r" value="${esc(ser.range)}">` : ''}
        <select name="app" onchange="this.form.submit()" style="width:210px">${opts}</select>
        <noscript><button class="btn">Terapkan</button></noscript>
      </form></div>
    <div class="grid">
      <div class="card"><div class="k">Masuk</div><div class="v" style="color:${SER.masuk}">${ser.total.masuk}</div>
        <div class="n">rata-rata ${nf(ser.avg.masuk)} per ${ser.unit}</div></div>
      <div class="card"><div class="k">Keluar</div><div class="v" style="color:${SER.keluar}">${ser.total.keluar}</div>
        <div class="n">rata-rata ${nf(ser.avg.keluar)} per ${ser.unit}</div></div>
      <div class="card"><div class="k">Gagal</div><div class="v ${ser.total.gagal ? 'crit' : ''}">${ser.total.gagal}</div>
        <div class="n">rata-rata ${nf(ser.avg.gagal)} per ${ser.unit}</div></div>
      <div class="card"><div class="k">Puncak</div><div class="v">${peak.masuk + peak.keluar}</div>
        <div class="n">${esc(peak.full)}</div></div>
    </div>
    <div class="card" style="margin-top:12px">
      <div class="faint" style="font-size:12px;margin-bottom:6px">${esc(selLabel)} · jam/hari mengikuti waktu setempat
        · sumbu bawah: ${ser.unit === 'jam' ? 'jam' : 'tanggal'}</div>
      <div class="chart-d">${trafficChart(ser)}</div><div class="chart-m">${trafficChart(ser, true)}</div>
      <div style="display:flex;gap:16px;flex-wrap:wrap;font-size:12px;margin-top:6px;color:var(--ink-dim);align-items:center">
        <span><b style="color:${SER.masuk}">━</b> masuk</span>
        <span><b style="color:${SER.keluar}">━</b> keluar (terkirim)</span>
        ${ser.total.gagal > 0 ? `<span><b style="color:${SER.gagal}">━</b> gagal</span>` : ''}
        <span>╌╌ putus-putus: ${esc(ser.base.note)}</span>
        <span style="margin-left:auto">${copyBtn('log-grafik', chartLogText(ser, selLabel))}</span>
      </div>
    </div>
    <h3 style="margin:16px 0 6px;font-size:14px">Pemakaian per aplikasi/layanan, ${per}</h3>
    <div class="wrapper">${rows
      ? `<table class="cfg"><thead><tr><th>Aplikasi</th><th>Masuk</th><th>Keluar</th><th>Gagal</th><th>Porsi</th></tr></thead>
         <tbody>${rows}${selisih ? `<tr><td><span class="faint">Masuk, tujuan tak tercatat</span></td><td data-l="Masuk">${selisih}</td>
         <td data-l="Keluar">0</td><td data-l="Gagal">0</td><td data-l="Porsi">${pct[pct.length - 1]}%</td></tr>` : ''}
         <tr><td><b>Semua aplikasi</b></td><td data-l="Masuk"><b>${totalAll.masuk}</b></td>
         <td data-l="Keluar"><b>${totalAll.keluar}</b></td><td data-l="Gagal"><b>${totalAll.gagal}</b></td><td data-l="Porsi">100%</td></tr></tbody></table>`
      : '<div class="empty">Belum ada aplikasi terdaftar.</div>'}</div>
    <div class="faint" style="font-size:12px;margin-top:6px">Porsi = bagian dari seluruh pesan masuk dan keluar pada periode ini; jumlahnya 100%.</div>${noteFwd}`;
}

/* ---------- Ringkasan ---------- */
function overview({ current, pulse, stats, procs, dailyLimit, ser, usage, apps, sel, repeated, sys, gatewayLabel }) {
  const limit = dailyLimit === null ? null : parseInt(dailyLimit, 10);
  const unlimited = limit === 0 || limit === null;
  const pct = unlimited ? 0 : Math.min(100, Math.round((stats.sentToday / limit) * 100));
  const meterCls = pct >= 90 ? 'crit' : pct >= 70 ? 'warn' : '';

  const procRows = (procs || []).map((p) => `<tr>
      <td>${esc(p.name)}</td>
      <td><span class="tag ${p.status === 'online' ? 'out' : 'bad'}">${esc(p.status)}</span></td>
      <td>${fmtDur(p.uptimeMs)}</td><td>${p.memMb} MB</td><td>${p.restarts}</td></tr>`).join('');

  const usageSection = trafficSection({ ser, usage, apps, sel });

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

    ${sys ? healthCards(sys) : ''}

    ${usageSection}

    <h2>Proses</h2>
    <div class="wrapper">${procs
      ? `<table><thead><tr><th>Proses</th><th>Status</th><th>Aktif</th><th>Memori</th><th>Restart</th></tr></thead>
         <tbody>${procRows}</tbody></table>`
      : '<div class="empty">Daftar proses tidak terbaca. Panel perlu akses perintah <code>pm2</code>.</div>'}</div>`
  });
}

/* ---------- Lalu lintas pesan ---------- */
function messages({ rows, filter, client, q, page, hasNext, clients, byTarget, fails, gatewayLabel, account = '', accounts = [] }) {
  const qs = (o) => {
    const p = new URLSearchParams();
    const v = { f: filter, client, q, akun: account, page: 1, ...o };
    for (const [k, x] of Object.entries(v)) if (x && !(k === 'f' && x === 'all') && !(k === 'page' && Number(x) <= 1)) p.set(k, x);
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
            <td><span class="tag ${r.direction === 'outbound' ? 'out' : 'in'}">${r.direction === 'inbound' ? 'masuk' : r.direction === 'forward' ? 'diteruskan' : 'keluar'}</span></td>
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
  const logText = ['waktu\tarah\tkontak\taplikasi\tklien\tstatus\terror'].concat(rows.map((r) => [
    fmtTime(r.created_at), r.direction === 'inbound' ? 'masuk' : r.direction === 'forward' ? 'diteruskan' : 'keluar',
    [r.phone_number, r.push_name, r.real_phone].filter(Boolean).join(' / '), r.app_name || 'gateway',
    r.client_id || '', r.status || '', r.error || ''].join('\t'))).join('\n');

  return layout({
    title: 'Lalu lintas pesan', active: '/messages', gatewayLabel,
    body: `<h1>Lalu lintas pesan</h1>
    <p class="sub">Catatan metadata: waktu, arah, kontak, dan hasil pengiriman. Isi pesan tidak disimpan.</p>
    <div class="filters" style="align-items:center;flex-wrap:wrap">${f('all', 'Semua')}${f('in', 'Masuk')}${f('out', 'Keluar')}${f('fail', 'Gagal')}${f('fwd', 'Diteruskan')}
      <span style="margin-left:auto">${rows.length ? copyBtn('log-lalin', logText, 'Salin log halaman ini') : ''}</span></div>
    <form method="get" action="/messages" class="row" style="margin:10px 0">
      <input type="hidden" name="f" value="${esc(filter)}">
      <input type="text" name="q" value="${esc(q || '')}" placeholder="Cari nomor atau nama" style="width:210px">
      <select name="client" style="width:190px">
        <option value="">Semua klien</option>
        ${(clients || []).map((c) => `<option value="${esc(c)}" ${c === client ? 'selected' : ''}>${esc(c)}</option>`).join('')}
      </select>
      ${accounts.length > 1 ? `<select name="akun" style="width:170px">
        <option value="">Semua nomor</option>
        ${accounts.map((a) => `<option value="${esc(a.id)}" ${a.id === account ? 'selected' : ''}>${esc(a.label)}</option>`).join('')}
      </select>` : ''}
      <button class="btn" type="submit">Terapkan</button>
      ${client || q || account ? `<a href="${esc(qs({ client: '', q: '', akun: '', page: 1 }))}">hapus filter</a>` : ''}
    </form>
    ${!hasClientData ? '<div class="note">Kolom <b>Klien</b> terisi untuk pesan keluar yang dikirim setelah gateway versi baru dijalankan; pesan lama tampil <span class="faint">—</span>.</div>' : ''}
    ${body}
    ${page > 1 || hasNext ? `<div class="row" style="margin:10px 0;gap:14px">
      ${page > 1 ? `<a href="${esc(qs({ page: page - 1 }))}">← lebih baru</a>` : ''}
      <span class="faint">halaman ${page}</span>
      ${hasNext ? `<a href="${esc(qs({ page: page + 1 }))}">lebih lama →</a>` : ''}</div>` : ''}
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
function contacts({ rows, search, notes, flash, gatewayLabel }) {
  const body = rows.length
    ? `<div class="wrapper"><table>
        <thead><tr><th>Nomor</th><th>Nama WhatsApp</th><th>Catatan</th><th>Aplikasi aktif</th><th>Pesan</th><th>Terakhir terlihat</th></tr></thead>
        <tbody>${rows.map((r) => `<tr>
          <td>${r.real_phone ? esc(r.real_phone) : '<span class="faint">tidak tersedia</span>'}
            <br><span class="faint mono" style="font-size:10px">${esc(r.lid)}</span></td>
          <td>${r.push_name ? esc(r.push_name) : '<span class="faint">—</span>'}</td>
          <td><form method="post" action="/contacts/note" class="row" style="margin:0;gap:4px;flex-wrap:nowrap">
            <input type="hidden" name="lid" value="${esc(r.lid)}">
            <input type="text" name="note" value="${esc((notes || {})[r.lid] || '')}" maxlength="120"
                   placeholder="tambah catatan" style="width:150px">
            <button class="btn" type="submit">Simpan</button></form></td>
          <td>${r.active_app ? `<span class="tag out">${esc(r.active_app)}</span>` : '<span class="faint">—</span>'}</td>
          <td><a href="/messages?q=${encodeURIComponent(r.real_phone || r.lid)}">${r.masuk || 0} masuk · ${r.keluar || 0} keluar</a></td>
          <td>${fmtTime(r.last_seen_at)}</td></tr>`).join('')}</tbody></table></div>`
    : `<div class="wrapper"><div class="empty">${search ? 'Tidak ada kontak yang cocok.' : 'Belum ada kontak. Kontak tercatat setelah seseorang mengirim pesan ke gateway.'}</div></div>`;

  return layout({
    title: 'Kontak', active: '/contacts', gatewayLabel,
    body: `<h1>Kontak</h1>
    <p class="sub">Setiap orang yang pernah menghubungi gateway, beserta aplikasi yang sedang melayaninya.</p>
    ${flash ? `<div class="flash ${flash.ok ? '' : 'bad'}">${esc(flash.msg)}</div>` : ''}
    <form method="get" action="/contacts" class="row" style="margin:0 0 10px">
      <input type="text" name="q" value="${esc(search || '')}" placeholder="Cari nomor, nama, atau LID" style="width:240px">
      <button class="btn" type="submit">Cari</button>
      ${search ? '<a href="/contacts">hapus pencarian</a>' : ''}
    </form>
    ${body}
    <div class="note"><b>Nama</b> berasal dari profil WhatsApp pengirim; bisa kosong atau berisi simbol
    (mis. "??", "~"). Gunakan kolom <b>Catatan</b> untuk menandai siapa orangnya. Catatan disimpan di berkas
    panel, bukan di database gateway, dan tidak memengaruhi pengiriman pesan.</div>
    <div class="note">WhatsApp kini memakai <b>LID</b> sebagai penanda percakapan dan menyembunyikan nomor
    telepon. Gateway menyimpan pasangannya saat nomor masih terkirim, sehingga nomor tetap dikenali
    walau WhatsApp berhenti mengirimkannya.</div>`
  });
}

/* ---------- Pemindaian QR ---------- */
function pairing({ current, qrSvg, qrAt, authCmd, gatewayLabel, numbers = [], akun = null, restartCmd = null }) {
  let panel;
  if (qrSvg) {
    panel = `<div class="qr">${qrSvg}</div>
      <p class="sub" style="margin-top:14px">Buka WhatsApp di ponsel → <b>Perangkat Tertaut</b> →
      <b>Tautkan perangkat</b>, lalu pindai kode ini. Kode berganti otomatis; muat ulang halaman
      kalau sudah kedaluwarsa.</p>
      <p class="faint mono" style="font-size:11px">kode diterima ${esc(new Date(qrAt).toLocaleString('id-ID'))}</p>`;
  } else if (current.status === 'online') {
    panel = `<div class="note" style="border-left-color:var(--ok)"><b>${akun ? 'Nomor ini' : 'Gateway'} sudah tersambung.</b>
      Tidak ada yang perlu dipindai.</div>`;
  } else {
    panel = `<div class="empty">Tidak ada kode QR yang menunggu.<br><br>
      Kode muncul di sini otomatis saat gateway meminta pemindaian.</div>`;
  }

  return layout({
    title: 'Pemindaian QR', active: '/pairing', gatewayLabel,
    body: `<h1>Pemindaian QR</h1>
    <p class="sub">Tautkan nomor WhatsApp ke gateway tanpa membuka terminal.</p>
    ${numbers.length ? `<div class="filters" style="flex-wrap:wrap;margin-bottom:12px">
      <a href="/pairing" class="${akun ? '' : 'on'}">Nomor default</a>
      ${numbers.map((n) => `<a href="/pairing?akun=${encodeURIComponent(n.id)}" class="${n.id === akun ? 'on' : ''}">${esc(n.label)}</a>`).join('')}
    </div>` : ''}
    ${panel}
    ${current.status === 'offline' && current.reason === 'logged-out'
      ? `<h2>Sesi keluar</h2>
        <div class="note"><b>Sesi lama sudah tidak berlaku.</b> Kode QR baru hanya muncul setelah
        data sesi lama dihapus. Jalankan di server gateway:
        <pre>${restartCmd ? esc(restartCmd) : `pm2 stop wa-gateway
${esc(authCmd)}
pm2 start wa-gateway`}</pre>
        Kode QR akan muncul di halaman ini beberapa detik kemudian.</div>` : ''}`
  });
}


/* ---------- Nomor WA (multi-nomor) ---------- */

/**
 * Pilihan nomor untuk sebuah app: nomor bawaan atau salah satu nomor tambahan.
 * `numbers` = [{ id, label, phone, status }], `current` = id akun app (null = bawaan).
 */
function numberSelect(numbers, current, name = 'account') {
  return `<select name="${esc(name)}" style="width:220px">
    <option value="" ${current ? '' : 'selected'}>Nomor default</option>
    ${numbers.map((n) => `<option value="${esc(n.id)}" ${n.id === current ? 'selected' : ''}>${esc(n.label)}${n.phone ? ` (${esc(n.phone)})` : ''}${n.status !== 'active' ? ` — ${esc(n.status)}` : ''}</option>`).join('')}
  </select>`;
}

/** Form kecil "nomor yang dipakai" untuk satu app; mengirim ke /numbers/assign. */
function assignForm(app, numbers, current, back) {
  return `<form method="post" action="/numbers/assign" class="row" style="margin:0;gap:5px">
    <input type="hidden" name="app" value="${esc(app)}"><input type="hidden" name="back" value="${esc(back)}">
    ${numberSelect(numbers, current)}
    <button class="btn" type="submit">Simpan</button></form>`;
}

const STATUS_AKUN = {
  active: 'aktif', linking: 'menunggu tautan', pending: 'menunggu persetujuan',
  disabled: 'nonaktif', logged_out: 'logout'
};

function numbersPage({ def, accounts, live, usage, admin, appLabel, authDir, flash, defaultAccountId, gatewayLabel }) {
  const conn = (st) => `<span class="dot ${statusClass(st.status, st.reason)}"></span> ${esc(statusLabel(st.status, st.reason))}`;
  const pakai = (u) => u ? `${u.terkirim} terkirim · ${u.gagal} gagal · ${u.masuk} masuk` : '<span class="faint">—</span>';
  const appList = (apps) => apps.length
    ? apps.map((a) => esc(appLabel(a))).join('<br>')
    : '<span class="faint">belum ada</span>';

  const rows = [`<tr>
      <td><b>Nomor default</b><br><span class="faint">${esc(defaultAccountId)}</span></td>
      <td data-l="Nomor">${esc(def.phone || '—')}</td>
      <td data-l="Sambungan">${conn(def.live)}</td>
      <td data-l="Aplikasi"><span class="faint">semua yang tidak memakai nomor lain</span></td>
      <td data-l="Hari ini">${pakai(usage[defaultAccountId])}</td>
      <td><a class="btn" href="/pairing">QR</a></td></tr>`]
    .concat(accounts.map((a) => `<tr>
      <td><b>${esc(a.label)}</b><br><span class="faint">${esc(a.id)}</span>
        <br><span class="tag ${a.status === 'active' ? 'out' : a.status === 'disabled' ? 'dim' : 'bad'}">${esc(STATUS_AKUN[a.status] || a.status)}</span></td>
      <td data-l="Nomor">${esc(a.phone || '—')}</td>
      <td data-l="Sambungan">${a.status === 'active' || a.status === 'linking' ? conn(live(a.id)) : '<span class="faint">tidak dijalankan</span>'}</td>
      <td data-l="Aplikasi">${appList(a.apps)}</td>
      <td data-l="Hari ini">${pakai(usage[a.id])}</td>
      <td class="row" style="gap:5px">
        <a class="btn" href="/pairing?akun=${encodeURIComponent(a.id)}">QR</a>
        <form method="post" action="/numbers/toggle" style="margin:0">
          <input type="hidden" name="id" value="${esc(a.id)}">
          <button class="btn" type="submit" ${a.status === 'disabled' ? '' : `onclick="return confirm('Nonaktifkan nomor ini?\\n\\nSambungan diputus (sesi tetap tersimpan). Pesan dari aplikasinya akan gagal, tidak dialihkan ke nomor default.')"`}>${a.status === 'disabled' ? 'Aktifkan' : 'Nonaktifkan'}</button>
        </form>
        ${a.apps.length ? '' : `<form method="post" action="/numbers/remove" style="margin:0">
          <input type="hidden" name="id" value="${esc(a.id)}">
          <button class="btn warn" type="submit" onclick="return confirm('Hapus nomor ini dari gateway?')">Hapus</button></form>`}
      </td></tr>`)).join('');

  const edits = accounts.map((a) => `<details class="card" style="margin-bottom:8px">
    <summary style="cursor:pointer"><b>${esc(a.label)}</b> <span class="faint">${esc(a.id)}</span></summary>
    <form method="post" action="/numbers/edit" style="margin-top:12px">
      <input type="hidden" name="id" value="${esc(a.id)}">
      <div style="margin-bottom:8px"><input type="text" name="label" value="${esc(a.label)}" maxlength="60" required
        style="width:100%;max-width:560px" placeholder="Nama tampilan"></div>
      <div style="margin-bottom:8px"><input type="text" name="phone" value="${esc(a.phone)}" required
        style="width:100%;max-width:560px" placeholder="Nomor WA gateway ini, mis. 0857…"></div>
      <div style="margin-bottom:4px"><input type="text" name="admins" value="${esc(a.admins.map((x) => x.phone).join(', '))}"
        style="width:100%;max-width:560px" placeholder="Nomor admin mitra (opsional, maks 2: utama, cadangan)"></div>
      <div class="faint" style="font-size:12px;margin-bottom:10px">${a.admins.length
        ? a.admins.map((x) => `${esc(x.phone)}: ${x.confirmed ? '<span style="color:var(--ok)">sudah konfirmasi</span>' : 'belum konfirmasi'}`).join(' · ')
        : 'Admin mitra menerima pemberitahuan gangguan nomor ini (setelah konfirmasi lewat chat).'}</div>
      <button class="btn" type="submit">Simpan perubahan</button>
    </form></details>`).join('');

  return layout({
    title: 'Nomor WA', active: '/numbers', gatewayLabel,
    body: `<h1>Nomor WA</h1>
    <p class="sub">Nomor WhatsApp yang dijalankan gateway. Setiap aplikasi memakai satu nomor:
    nomor default, atau nomor lain yang dipilih di halaman Aplikasi / Integrasi.</p>
    ${flash ? `<div class="flash ${flash.ok ? '' : 'bad'}">${esc(flash.msg)}</div>` : ''}

    <div class="wrapper"><table class="cfg">
      <thead><tr><th>Nomor</th><th>WA</th><th>Sambungan</th><th>Aplikasi</th><th>Hari ini</th><th></th></tr></thead>
      <tbody>${rows}</tbody></table></div>

    <h2>Pemberitahuan ke nomor saya</h2>
    <div class="card">
      <form method="post" action="/numbers/admin">
        <label class="row" style="gap:8px;margin-bottom:10px">
          <input type="checkbox" name="enabled" value="1" ${admin.enabled ? 'checked' : ''}>
          Kirim pemberitahuan gateway (pendaftaran nomor baru, nomor logout/terputus) ke nomor WA saya</label>
        <div class="row" style="gap:8px">
          <input type="text" name="phone" value="${esc(admin.phone)}" placeholder="Nomor WA saya, mis. 0812…" style="width:240px">
          <button class="btn" type="submit">Simpan</button>
        </div>
      </form>
      <p class="faint" style="margin-bottom:0;font-size:12px">Dikirim oleh nomor default. Nomor ini harus pernah
      chat ke nomor default lebih dulu. Pemberitahuan pendaftaran lewat chat aktif bila <code>REGISTRATION_ENABLED=1</code> di .env gateway.</p>
    </div>

    ${accounts.length ? `<h2>Ubah nomor</h2>${edits}` : ''}

    <h2>Tambah nomor</h2>
    <div class="card">
      <form method="post" action="/numbers/add">
        <div class="row" style="margin-bottom:10px">
          <input type="text" name="id" placeholder="id-nomor" pattern="[a-z0-9][a-z0-9_-]{1,31}"
                 title="huruf kecil, angka, - atau _ (2–32 karakter)" required style="width:180px">
          <input type="text" name="label" placeholder="Nama tampilan" maxlength="60" required style="width:220px">
          <input type="text" name="phone" placeholder="Nomor WA, mis. 0857…" required style="width:200px">
        </div>
        <div style="margin-bottom:10px"><input type="text" name="admins" style="width:100%;max-width:560px"
          placeholder="Nomor admin mitra (opsional, maks 2: utama, cadangan)"></div>
        <button class="btn" type="submit">Tambah &amp; tampilkan QR</button>
      </form>
      <p class="faint" style="margin-bottom:0;font-size:12px">Setelah ditambah, gateway langsung menyiapkan
      sambungan dan kode QR muncul di halaman Pemindaian QR. Pindai dari HP pemilik nomor
      (Perangkat Tertaut → Tautkan perangkat). Sesi disimpan di <code>${esc(authDir)}/&lt;id&gt;</code>.</p>
    </div>`
  });
}

/* ---------- Aplikasi ---------- */
function apps({ apps, flash, newToken, gatewayLabel, numbers = [], accountOf = () => null }) {
  const rows = apps.map((a, i) => `<tr>
      <td><b>${esc(a.label)}</b><br><span class="faint">${esc(a.name)}</span></td>
      <td class="faint">wa/route/query/${esc(a.name)}<br>wa/inbound/${esc(a.name)}<br>wa/outbound/${esc(a.name)}</td>
      <td data-l="Nomor">${assignForm(a.name, numbers, accountOf(a.name), '/apps')}</td>
      <td><form method="post" action="/apps/remove" style="margin:0">
        <input type="hidden" name="name" value="${esc(a.name)}">
        <button class="btn warn" type="submit"
          onclick="return confirm('Hapus aplikasi ini dari gateway?\n\nPesan dari nomor yang hanya dikenal aplikasi ini tidak akan diroute lagi. Bridge-nya TIDAK ikut dihentikan.')">
          Hapus</button></form></td></tr>`).join('');

  return layout({
    title: 'Aplikasi', active: '/apps', gatewayLabel,
    body: `<h1>Aplikasi</h1>
    <p class="sub">Aplikasi yang dilayani gateway ini, beserta jalur pesannya.</p>
    ${flash ? `<div class="flash ${flash.ok ? '' : 'bad'}">${esc(flash.msg)}</div>` : ''}

    <div class="wrapper"><table>
      <thead><tr><th>Aplikasi</th><th>Jalur MQTT</th><th>Nomor</th><th></th></tr></thead>
      <tbody>${rows || '<tr><td colspan="4" class="faint">Belum ada aplikasi terdaftar.</td></tr>'}</tbody>
    </table></div>
    <div class="note">Perubahan daftar aplikasi dan pilihan nomor dimuat gateway otomatis dalam
    beberapa detik, tanpa restart.</div>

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
const SECRET_PARAM_RE = /([?&](?:token|key|secret|apikey|api_key|password)=)([^&\s]+)/gi;

/** URL dengan parameter rahasia disamarkan; tombol "tampilkan" membuka nilai lengkap. */
function urlWithSecrets(u) {
  const full = String(u);
  SECRET_PARAM_RE.lastIndex = 0;
  if (!SECRET_PARAM_RE.test(full)) return `<span class="faint">${esc(full)}</span>`;
  const mask = full.replace(SECRET_PARAM_RE, (m, pre, val) => `${pre}${val.slice(0, 4)}…`);
  return secretSpan(full, mask);
}

function integrations({ clients, stats, flash, newToken, apiBase, botNumber, gatewayLabel, numbers = [], accountOf = () => null }) {
  const rows = clients.map((c) => {
    const adaNomor = (c.numbers || []).length > 0;
    const nomor = adaNomor
      ? esc(c.numbers.join(', '))
      : c.route_check_url
        ? '<span class="faint">lewat route check</span>'
        : '<span class="faint">belum ada</span>';
    // Klien ber-webhook tanpa nomor dan tanpa route check tidak akan pernah
    // menerima pesan masuk (tidak ada cara mengenali nomor miliknya).
    const peringatan = c.enabled !== false && c.webhook_url && !adaNomor && !c.route_check_url
      ? '<br><span class="tag bad">pesan masuk tidak akan sampai</span><br><span class="faint" style="font-size:11px">isi nomor atau route check lewat Ubah</span>' : '';
    const st = (stats || {})[c.id];
    return `<tr>
      <td><b>${esc(c.label)}</b><br><span class="faint">${esc(c.id)}</span></td>
      <td data-l="Status">${c.enabled === false ? '<span class="tag bad">nonaktif</span>' : '<span class="tag out">aktif</span>'}</td>
      <td class="faint" data-l="Token">${esc(c.token_prefix || '?')}…</td>
      <td data-l="Nomor">${nomor}${peringatan}</td>
      <td data-l="Webhook">${c.webhook_url ? urlWithSecrets(c.webhook_url) : '<span class="faint">— (kirim saja)</span>'}${c.payload_format === 'fonnte_like' ? ' <span class="tag dim">fonnte_like</span>' : ''}
        ${c.route_check_url ? `<br><span class="faint" style="font-size:11px">route check:</span> ${urlWithSecrets(c.route_check_url)}` : ''}</td>
      <td data-l="Nomor WA">${assignForm(`api/${c.id}`, numbers, accountOf(`api/${c.id}`), '/integrations')}</td>
      <td data-l="7 hari">${st ? `${st.ok || 0} terkirim<br>${st.gagal ? `<a href="/messages?f=fail&client=${encodeURIComponent(c.id)}" style="color:var(--crit)">${st.gagal} gagal</a>` : '0 gagal'}` : '<span class="faint">—</span>'}</td>
      <td class="row" style="gap:5px">
        <form method="post" action="/integrations/token" style="margin:0">
          <input type="hidden" name="id" value="${esc(c.id)}">
          <button class="btn" type="submit" onclick="return confirm('Buat token baru untuk aplikasi ini?\n\nToken lama langsung tidak berlaku — aplikasi berhenti mengirim sampai token baru dipasang.')">Token baru</button>
        </form>
        <form method="post" action="/integrations/toggle" style="margin:0">
          <input type="hidden" name="id" value="${esc(c.id)}">
          <button class="btn" type="submit">${c.enabled === false ? 'Aktifkan' : 'Nonaktifkan'}</button>
        </form>
        <form method="post" action="/integrations/remove" style="margin:0">
          <input type="hidden" name="id" value="${esc(c.id)}">
          <button class="btn warn" type="submit" onclick="return confirm('Hapus aplikasi ini secara permanen?')">Hapus</button>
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
      ? `<table class="cfg"><thead><tr><th>Aplikasi</th><th>Status</th><th>Token</th><th>Nomor penerima</th><th>Webhook</th><th>Nomor WA</th><th>7 hari</th><th></th></tr></thead>
         <tbody>${rows}</tbody></table>`
      : '<div class="empty">Belum ada aplikasi terhubung. Tambahkan di bawah.</div>'}</div>

    ${clients.length ? `<h2>Ubah aplikasi</h2>
    ${clients.map((c) => `<details class="card" style="margin-bottom:8px">
      <summary style="cursor:pointer"><b>${esc(c.label)}</b> <span class="faint">${esc(c.id)}</span></summary>
      <form method="post" action="/integrations/edit" style="margin-top:12px">
        <input type="hidden" name="id" value="${esc(c.id)}">
        <div style="margin-bottom:8px"><input type="text" name="label" value="${esc(c.label)}" maxlength="60" required style="width:100%;max-width:560px"
          placeholder="Nama tampilan"></div>
        <div style="margin-bottom:8px"><input type="text" name="numbers" value="${esc((c.numbers || []).join(', '))}" style="width:100%;max-width:560px"
          placeholder="Nomor penerima, pisahkan koma"></div>
        <div style="margin-bottom:8px"><input type="text" name="webhook_url" value="${esc(c.webhook_url || '')}" style="width:100%;max-width:560px"
          placeholder="Webhook URL (kosong = hanya mengirim)"></div>
        <div style="margin-bottom:8px"><input type="text" name="route_check_url" value="${esc(c.route_check_url || '')}" style="width:100%;max-width:560px"
          placeholder="Route check URL (opsional)"></div>
        <div style="margin-bottom:8px"><input type="text" name="media_base_url" value="${esc(c.media_base_url || '')}" style="width:100%;max-width:560px"
          placeholder="Alamat dasar media_url (opsional, mis. http://100.x.x.x:8093)"></div>
        <div class="row" style="margin-bottom:10px;gap:8px">
          <select name="payload_format" style="width:220px">
            <option value="generic" ${c.payload_format === 'fonnte_like' ? '' : 'selected'}>generic</option>
            <option value="fonnte_like" ${c.payload_format === 'fonnte_like' ? 'selected' : ''}>fonnte_like</option>
          </select>
          <span class="faint" style="font-size:12px">Token tidak berubah; gunakan "Token baru" untuk menggantinya.</span>
        </div>
        <button class="btn" type="submit">Simpan perubahan</button>
      </form></details>`).join('')}` : ''}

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
        ${numbers.length ? `<div style="margin-bottom:12px">
          <label style="display:block;font-size:13px;margin-bottom:5px">Nomor WA yang dipakai</label>
          ${numberSelect(numbers, null)}
          <div class="faint" style="font-size:12px;margin-top:4px">Nomor gateway untuk mengirim dan menerima pesan aplikasi ini.</div>
        </div>` : ''}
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
  const rows = (procs || []).map((p) => `<tr>
      <td>${esc(p.name)}</td>
      <td><span class="tag ${p.status === 'online' ? 'out' : 'bad'}">${esc(p.status)}</span></td>
      <td>${fmtDur(p.uptimeMs)}</td><td>${p.restarts}</td>
      <td>${allowed.includes(p.name)
        ? `<form method="post" action="/control/restart" style="margin:0">
            <input type="hidden" name="name" value="${esc(p.name)}">
            <button class="btn warn" type="submit"
              onclick="return confirm('Jalankan ulang ${esc(p.name)}? Layanan terputus beberapa detik.')">
              Jalankan ulang</button></form>`
        : '<span class="faint" style="font-size:12px">tidak diizinkan dari panel<br>(tambahkan ke PM2_APPS)</span>'}</td>
      <td class="row" style="gap:6px"><a href="/control/logs?name=${encodeURIComponent(p.name)}">log</a>
        <a href="/control/logs?name=${encodeURIComponent(p.name)}&kind=err">log error</a></td></tr>`).join('');

  const limit = dailyLimit === null ? '' : dailyLimit;

  return layout({
    title: 'Kontrol', active: '/control', gatewayLabel,
    body: `<h1>Kontrol</h1>
    <p class="sub">Tindakan yang mengubah keadaan sistem. Gunakan dengan sadar.</p>
    ${flash ? `<div class="flash ${flash.ok ? '' : 'bad'}">${esc(flash.msg)}</div>` : ''}

    <h2>Proses</h2>
    <div class="wrapper">${rows
      ? `<table><thead><tr><th>Proses</th><th>Status</th><th>Aktif</th><th>Restart</th><th></th><th>Log (baca-saja)</th></tr></thead><tbody>${rows}</tbody></table>`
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

/* ---------- Log sistem (explorer) ---------- */
function logExplorer({ entries, sel, result, n, gatewayLabel }) {
  const ago = (ms) => {
    if (!ms) return '—';
    const m = Math.round((Date.now() - ms) / 60000);
    return m < 1 ? 'baru saja' : m < 60 ? `${m} mnt lalu` : m < 1440 ? `${Math.round(m / 60)} jam lalu` : `${Math.round(m / 1440)} hari lalu`;
  };
  const size = (b) => (b == null ? '—' : b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`);
  const href = (e) => `/logs?name=${encodeURIComponent(e.name)}&kind=${e.kind}${n !== 200 ? `&n=${n}` : ''}`;
  const list = entries.map((e) => {
    const on = sel && e.name === sel.name && e.kind === sel.kind;
    const warn = e.kind === 'err' && e.size > 0;
    return `<a class="lg ${on ? 'on' : ''}" href="${esc(href(e))}">
      <span class="lg-n">${warn ? '<i class="dotw"></i>' : ''}${esc(e.name)}</span>
      <span class="lg-k">${e.kind === 'err' ? 'error' : 'keluaran'} · ${size(e.size)} · ${ago(e.mtime)}</span></a>`;
  }).join('');
  const lines = result && result.ok ? result.lines : [];
  const text = sel ? `[${sel.name} · ${sel.kind === 'err' ? 'error' : 'keluaran'}] ${lines.length} baris terakhir\n${lines.join('\n')}` : '';
  const nOpts = [100, 200, 500, 1000].map((v) => `<option value="${v}"${v === n ? ' selected' : ''}>${v} baris</option>`).join('');
  const pane = !sel
    ? '<div class="empty">Pilih log di daftar.</div>'
    : `<div class="lg-head"><div><b>${esc(sel.name)}</b> <span class="faint">${sel.kind === 'err' ? 'log error' : 'log keluaran'}${result && result.ok ? ` · ${esc(result.file)}` : ''}</span></div>
        <div class="row">
          <form method="get" action="/logs" class="row" style="gap:6px">
            <input type="hidden" name="name" value="${esc(sel.name)}"><input type="hidden" name="kind" value="${sel.kind}">
            <select name="n" onchange="this.form.submit()" style="width:auto">${nOpts}</select>
          </form>
          ${lines.length ? copyBtn('log-sistem', text) : ''}
        </div></div>
      ${result && result.ok
        ? (lines.length
            ? `<pre class="lg-pre">${lines.map(esc).join('\n')}</pre>`
            : '<div class="empty">Log kosong.</div>')
        : `<div class="empty">${esc(result ? result.msg : 'Log tidak tersedia')}</div>`}`;
  return layout({
    title: 'Log sistem', active: '/logs', gatewayLabel,
    body: `<h1>Log sistem</h1>
    <p class="sub">Log error dan keluaran tiap proses gateway. Token dan kode panjang disamarkan. Titik kuning = log error tidak kosong.</p>
    <div class="lg-wrap"><div class="lg-list">${list || '<div class="empty">Daftar proses tidak terbaca.</div>'}</div>
      <div class="lg-pane">${pane}</div></div>`
  });
}

/* ---------- Log proses ---------- */
function logs({ name, kind, result, gatewayLabel }) {
  const body = result.ok
    ? (result.lines.length
        ? `<pre style="max-height:70vh;overflow:auto;white-space:pre-wrap;word-break:break-word;font-size:12px">${result.lines.map(esc).join('\n')}</pre>`
        : '<div class="empty">Log kosong.</div>')
    : `<div class="empty">${esc(result.msg)}</div>`;
  const other = kind === 'err' ? 'log biasa' : 'log error';
  return layout({
    title: `Log ${name}`, active: '/control', gatewayLabel,
    body: `<h1>Log ${esc(name)}</h1>
    <p class="sub">${kind === 'err' ? 'Log error' : 'Log keluaran'} · 100 baris terakhir${result.ok ? ` · ${esc(result.file)}` : ''}.
    Token dan kode panjang disamarkan. <a href="/control/logs?name=${encodeURIComponent(name)}${kind === 'err' ? '' : '&kind=err'}">Lihat ${other}</a>
    · <a href="/control">kembali ke Kontrol</a></p>
    ${body}`
  });
}


const STATUS_REG = {
  interview: 'wawancara', pending: 'menunggu persetujuan', approved: 'menunggu tautan',
  active: 'aktif', rejected: 'ditolak', cancelled: 'dibatalkan', expired: 'kedaluwarsa'
};

function registrationsPage({ regs, flash, enabled, gatewayLabel }) {
  const t = (iso) => esc(String(iso || '').slice(0, 16).replace('T', ' '));
  const list = (a) => (Array.isArray(a) ? a.join(', ') : '');
  const pending = regs.filter((r) => r.status === 'pending');
  const berjalan = regs.filter((r) => r.status === 'interview');
  const menungguTautan = regs.filter((r) => r.status === 'approved');
  const riwayat = regs.filter((r) => !['pending', 'interview', 'approved'].includes(r.status));

  const field = (name, label, value, ph) => `<div style="margin-bottom:8px">
      <label class="faint" style="font-size:12px;display:block;margin-bottom:2px">${label}</label>
      <input type="text" name="${name}" value="${esc(value || '')}" placeholder="${esc(ph || '')}" style="width:100%;max-width:560px"></div>`;

  const cards = pending.map((r) => {
    const a = r.answers;
    return `<div class="card" style="margin-bottom:12px">
      <div class="row" style="gap:8px;margin-bottom:8px"><b>${esc(a.nama || '(tanpa nama)')}</b>
        <span class="tag dim">${esc(r.code)}</span><span class="faint">${t(r.created_at)}</span></div>
      ${r.note ? `<div class="flash bad">${esc(r.note)}</div>` : ''}
      <form method="post" action="/registrations/decide">
        <input type="hidden" name="code" value="${esc(r.code)}">
        ${field('phone', 'Nomor bot', r.phone, '0857…')}
        ${field('nama', 'Nama aplikasi', a.nama)}
        ${field('id', 'ID teknis', a.id)}
        ${field('webhook_url', 'Webhook URL (https publik; kosongkan bila hanya mengirim)', a.webhook, 'https://…')}
        ${field('route_check_url', 'Route check URL (opsional)', a.route, 'https://…')}
        ${field('numbers', 'Penerima notifikasi (pisahkan koma)', list(a.notif))}
        ${field('admins', 'Admin aplikasi (maks 2, pisahkan koma)', list(a.admin))}
        ${field('reason', 'Alasan (hanya dipakai bila ditolak)', '')}
        <div class="row" style="gap:8px">
          <button class="btn" type="submit" name="action" value="edit">Simpan suntingan</button>
          <button class="btn" type="submit" name="action" value="setuju"
            onclick="return confirm('Setujui pendaftaran ini?\\n\\nGateway langsung membuat akun nomor dan mengirim kode tautan ke pendaftar.')">Setujui</button>
          <button class="btn warn" type="submit" name="action" value="tolak"
            onclick="return confirm('Tolak pendaftaran ini?')">Tolak</button>
        </div>
      </form>
      <p class="faint" style="font-size:12px;margin:8px 0 0">Keputusan dijalankan gateway dalam beberapa detik; muat ulang halaman ini untuk melihat hasilnya.</p>
    </div>`;
  }).join('');

  const tabel = (rows, kolom) => rows.length
    ? `<div class="wrapper"><table class="cfg"><thead><tr>${kolom.map((k) => `<th>${k[0]}</th>`).join('')}</tr></thead>
        <tbody>${rows.map((r) => `<tr>${kolom.map((k) => `<td data-l="${k[0]}">${k[1](r)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
    : '';

  return layout({
    title: 'Pendaftaran', active: '/registrations', gatewayLabel,
    body: `<h1>Pendaftaran nomor</h1>
    <p class="sub">Mitra mendaftar lewat chat ke nomor default (<code>DAFTAR NOMOR GATEWAY</code>). Permintaan yang sudah selesai
    diwawancara muncul di sini; Anda juga bisa menyetujuinya lewat chat (<code>SETUJU kode</code> / <code>TOLAK kode</code>).</p>
    ${enabled ? '' : '<div class="flash bad">Pendaftaran lewat chat belum aktif. Isi REGISTRATION_ENABLED=1 di .env gateway lalu jalankan ulang wa-gateway.</div>'}
    ${flash ? `<div class="flash ${flash.ok ? '' : 'bad'}">${esc(flash.msg)}</div>` : ''}

    <h2>Menunggu persetujuan (${pending.length})</h2>
    ${cards || '<div class="empty">Tidak ada permintaan yang menunggu.</div>'}

    ${menungguTautan.length ? `<h2>Menunggu nomor tertaut (${menungguTautan.length})</h2>
      <p class="sub">Sudah disetujui; menunggu pemilik nomor memasukkan kode tautan. Bila tidak jadi, batalkan supaya nomor dan ID-nya bisa didaftarkan lagi.</p>
      ${menungguTautan.map((r) => `<div class="card row" style="gap:10px;margin-bottom:8px;justify-content:space-between">
        <div><b>${esc(r.answers.nama || '—')}</b> <span class="tag dim">${esc(r.code)}</span><br>
          <span class="faint">${esc(r.phone || '')} · akun ${esc(r.account_id || '')} · ${t(r.updated_at)}</span>
          ${r.note ? `<br><span style="color:var(--bad)">${esc(r.note)}</span>` : ''}</div>
        <form method="post" action="/registrations/decide" style="margin:0">
          <input type="hidden" name="code" value="${esc(r.code)}">
          <button class="btn warn" type="submit" name="action" value="batal"
            onclick="return confirm('Batalkan pendaftaran ini sebelum tertaut?\\n\\nAkun nomornya dihapus dan pendaftar diberi tahu.')">Batalkan</button>
        </form></div>`).join('')}` : ''}

    ${berjalan.length ? `<h2>Sedang diwawancara (${berjalan.length})</h2>${tabel(berjalan, [
      ['Nomor', (r) => esc(r.phone || '—')], ['Langkah', (r) => esc(r.step)], ['Terakhir', (r) => t(r.updated_at)]
    ])}` : ''}

    ${riwayat.length ? `<h2>Riwayat</h2>${tabel(riwayat, [
      ['Kode', (r) => esc(r.code || '—')], ['Aplikasi', (r) => `${esc(r.answers.nama || '—')}<br><span class="faint">${esc(r.answers.id || '')}</span>`],
      ['Nomor', (r) => esc(r.phone || '—')], ['Status', (r) => esc(STATUS_REG[r.status] || r.status)],
      ['Waktu', (r) => t(r.updated_at)], ['Catatan', (r) => esc(r.note || '')]
    ])}` : ''}`
  });
}

module.exports = {
  registrationsPage,
  numbersPage, logExplorer, logs, overview, messages, contacts, pairing, apps, integrations, config, control };
