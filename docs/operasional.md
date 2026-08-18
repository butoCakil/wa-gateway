# Operasional

> **Ada masalah? Mulai dari halaman ini.** Bagian [Tiga jebakan](#tiga-jebakan-yang-tidak-meninggalkan-jejak)
> memuat kegagalan yang **tidak menghasilkan satu pun pesan error** — yang paling lama
> dilacak dan paling mudah terulang.

## Pemeriksaan harian

```bash
pm2 status
```

Yang dilihat: keempat proses `online`, dan **counter restart (`↺`) tidak naik**. Counter
yang merangkak adalah tanda paling awal ada yang tidak beres.

Panel: `http://100.73.93.74:8091` — halaman Ringkasan memuat strip denyut 48 status
terakhir, kuota harian, dan daftar proses.

## Tiga jebakan yang tidak meninggalkan jejak

Ketiganya terjadi dalam satu hari (12 Agustus 2026). Pola bersamanya: **log terlihat
normal, proses `online`, konfigurasi di berkas benar — tapi layanan mati.**

### Jebakan 1: `pm2 restart` tidak membaca ulang `ecosystem.config.js`

Gateway restart **92 kali**. Log hanya menampilkan `"Shutdown..."` — pesan dari handler
SIGINT sendiri, yang terlihat seperti penghentian normal. `error.log` benar-benar kosong.

Penyebabnya:

```
ecosystem.config.js  : max_memory_restart: '300M'
PM2 yang berjalan    : max memory restart  125829120   ← 120 MB (nilai usang)
Pemakaian nyata      : 118–131 MB                      ← tepat di ambang
```

`pm2 restart` memakai nilai yang tersimpan di `~/.pm2/dump.pm2`, bukan yang di berkas.

**Aturan yang berlaku sejak itu:**

| Yang diubah | Perintah yang benar |
|---|---|
| `.env` | `pm2 restart <nama> --update-env` — atau tombol di panel |
| **`ecosystem.config.js`** | **`pm2 delete <nama> && pm2 start ecosystem.config.js && pm2 save`** |

Verifikasi nilai yang **benar-benar dipakai**:

```bash
for p in wa-gateway wa-api wa-watchdog wa-ui; do
  v=$(pm2 describe $p 2>/dev/null | grep -i "max memory restart" | grep -o '[0-9]\+')
  echo "$p: $((v/1048576)) MB"
done
grep -h "max_memory_restart" ~/*/ecosystem.config.js
```

Kedua keluaran harus cocok.

**Catatan tentang memori:** proses Node naik-turun secara wajar — gateway pernah tercatat
131 MB lalu turun ke 22 MB tanpa restart. Itu heap V8 yang belum dikumpulkan, bukan
kebocoran. Ambang `max_memory_restart` harus punya kelonggaran besar (2–3× pemakaian
normal), bukan sedikit di atasnya.

### Jebakan 2: `dotenv` tidak menimpa environment PM2

Beberapa jam setelah jebakan 1, kedua aplikasi berhenti membalas. Gejala: `WhatsApp
terhubung` ✅, `MQTT terhubung` ✅, pesan masuk **tercatat** di database — tapi **tidak
satu pun** pesan terbit ke MQTT.

Penyebabnya terbaca dari log broker:

```
New client connected as wa-gateway-23395-8beaee (p2, c1, k60, u'wa_ui')
                                                            ^^^^^^^^^
```

Gateway tersambung sebagai user `wa_ui`, yang ACL-nya hanya baca. Setiap publish ditolak
ACL — dan **Mosquitto tidak mengirim error** ke klien untuk publish yang ditolak.

Padahal `.env` benar. Yang salah adalah apa yang **dipakai proses**: PM2 mewariskan
environment basi, dan `dotenv` secara bawaan **menolak menimpa** variabel yang sudah ada.

| Kondisi | Hasil |
|---|---|
| env kosong, `.env` punya `wa_gateway` | `wa_gateway` ✅ — `injected env (3)` |
| env punya `wa_ui` | **`wa_ui`** ❌ — `injected env (2)` |
| env punya `wa_ui` + `override: true` | `wa_gateway` ✅ — `injected env (3)` |

**Sinyal yang terlewat berjam-jam:** log menampilkan `injected env (11)` padahal `.env`
berisi 14 variabel. Selisih 3 itu adalah dotenv memberi tahu bahwa 3 variabel dilewati.

**Pencegahan permanen** — semua proses memakai:

```js
require('dotenv').config({ override: true });
```

> Gateway memuat dotenv di **`src/config.js`**, bukan `src/index.js`. Perintah `sed` yang
> menyasar `src/index.js` akan berhasil tanpa error tapi tidak mengubah apa pun.

**Pemeriksaan lima detik:**

```bash
for d in wa-gateway wa-api wa-watchdog wa-ui; do
  n=$(grep -cE '^[A-Z0-9_]+=' ~/$d/.env)
  inj=$(pm2 logs $d --lines 20 --nostream 2>/dev/null | grep -o 'injected env ([0-9]*)' | tail -1)
  echo "$d: .env=$n  $inj"
done
sudo tail -30 /var/log/mosquitto/mosquitto.log | grep "New client" | tail -6
```

Angka harus **sama**. User MQTT harus sesuai peruntukannya.

> Pola `^[A-Z_]*=` **salah** — tidak cocok dengan nama bervariabel angka seperti
> `PM2_APPS` atau `CHECK_PM2`. Gunakan `^[A-Z0-9_]+=`.

### Jebakan 3: throttling WhatsApp akibat cara mendiagnosa

Setelah dua jebakan di atas diperbaiki, gateway masih tidak menerima pesan. Socket ke
`157.240.x.x:443` **ESTABLISHED**, proses stabil, satu instance, session masih tertaut.

Penyebabnya: hari itu gateway melakukan **lebih dari 100 koneksi ulang** — 92 dari
restart loop, sisanya dari proses diagnosa. Reconnect berlebihan memicu throttling di
sisi WhatsApp.

**Pemulihan: dibiarkan tenang ~15 menit, pulih sendiri.**

#### Pelajaran yang kontra-intuitif

**Saat gateway tidak merespons, restart sering MEMPERBURUK.** Setiap restart menambah
hitungan koneksi dan memperpanjang throttling.

#### Urutan diagnosa yang benar

```bash
# 1. Apakah pesan masuk tercatat?
sqlite3 ~/wa-gateway/data/gateway.db \
  "SELECT id,direction,created_at FROM message_log ORDER BY id DESC LIMIT 3;"
date -u '+UTC: %H:%M:%S'

# 2. Apakah socket WhatsApp hidup?
ss -tnp | grep "pid=$(pm2 pid wa-gateway)" | grep -v 127.0.0.1
#    Harus ada ESTABLISHED ke 157.240.x.x:443

# 3. Apakah ada instance ganda?
ps aux | grep -cE "[n]ode.*wa-gateway/src/index"    # harus 1

# 4. Apakah session masih tertaut?
#    Cek di HP: WhatsApp → Setelan → Perangkat Tertaut
```

**5. TUNGGU 10–15 MENIT.** Jangan restart.

**6.** Restart hanya kalau langkah 1–4 menunjukkan masalah nyata.

## Masalah lain yang pernah terjadi

### Token base64 gagal di query string

Token dari `openssl rand -base64` mengandung `+` dan `=`. Dalam query string, **`+`
dibaca sebagai spasi**, sehingga token yang diterima PHP berbeda dari yang dikirim →
selalu `401`.

**Gunakan `openssl rand -hex 32`** untuk token apa pun yang lewat URL atau ditempel manual.

### `.env` tanpa baris baru di akhir

Panel sempat menulis `.env` tanpa newline penutup. Akibatnya `echo 'X=1' >> .env`
menempel ke baris terakhir:

```
MENU_TTL_MINUTES=10MENU_HIDDEN_APPS=api
```

Keduanya jadi tidak terbaca. Sudah diperbaiki di `wa-ui/src/ops.js`, tapi kalau menyunting
`.env` secara manual, periksa:

```bash
tail -c 1 ~/wa-gateway/.env | xxd | head -1     # harus 0a
```

### Berkas tertukar saat `scp`

`index.js` ada di enam folder berbeda. Pernah terjadi `index.js` panel tertimpa ke folder
gateway — gateway mati dengan `Cannot find module 'qrcode'`.

**Selalu sebutkan nama berkas tujuan secara lengkap** di perintah `scp`, jangan hanya
folder:

```bash
scp berkas.js ben@100.73.93.74:/home/ben/wa-gateway/src/index.js   # ✅
scp index.js  ben@100.73.93.74:/home/ben/wa-gateway/src/           # ❌ rawan
```

### Sesi SSH terputus menghilangkan variabel shell

Beberapa prosedur menyimpan nilai di variabel (`$API_MQTT_PASS`) untuk dipakai perintah
berikutnya. Kalau SSH terputus di antaranya, nilai itu hilang dan perintah `sed`
menuliskan nilai kosong — tanpa peringatan.

Kalau sebuah prosedur memakai variabel shell, **jalankan dalam satu blok** dengan `&&`.

### Perintah verifikasi pun bisa keliru

Beberapa kali perintah pemeriksaan sendiri yang salah, memberi rasa aman atau alarm palsu:

- `require()` gagal memuat `dump.pm2` karena ekstensinya bukan `.json`
- regex tanpa `*` tidak cocok dengan `"key": value` yang berspasi
- `grep -c '^[A-Z_]*='` melewatkan `PM2_APPS`
- `sed` pada `src/index.js` tidak menyentuh gateway yang memuat dotenv di `config.js`

**Periksa apakah perintah verifikasi benar-benar mengukur yang dimaksud.**

### Jebakan 4: `WEBHOOK_TIMEOUT_MS` lebih kecil dari `ACK_TIMEOUT_MS`

Muncul saat migrasi kitaCatat ke wa-api (17 Agu 2026). Gejala: inbound `httpStatus: 200`
normal, tapi balasan tidak pernah sampai; log wa-api menampilkan
`The operation was aborted due to timeout`.

Penyebabnya **jendela tunggu yang bersarang**:

```
wa-api menunggu webhook aplikasi selesai      (WEBHOOK_TIMEOUT_MS)
    └─ aplikasi memanggil BALIK /send wa-api,
       yang menunggu ack dari gateway         (ACK_TIMEOUT_MS)
```

Kalau jendela luar lebih pendek dari jendela dalam, wa-api membatalkan sebelum sempat
tahu balasannya sebenarnya berhasil. Aplikasi lalu jatuh ke fallback (Fonnte) yang juga
mati, dan pengguna tidak menerima apa pun.

**Aturannya:** `WEBHOOK_TIMEOUT_MS` **harus lebih besar** dari `ACK_TIMEOUT_MS`, dengan
kelonggaran. Nilai sekarang: 50000 vs 20000.

Angka 50 detik dipilih karena AdaptLearn memanggil AI (Groq) yang bisa memakan puluhan
detik — `elearning-bridge` lama memakai 45 detik untuk alasan yang sama. Ini hanya batas
maksimum menunggu; tidak memperlambat apa pun yang normal.

```bash
grep -E '^WEBHOOK_TIMEOUT_MS=|^ACK_TIMEOUT_MS=' ~/wa-api/.env
```

### Jebakan 5: shared hosting tidak bisa menjangkau IP Tailscale

wa-api terikat ke `100.73.93.74:8093` (IP Tailscale). VPS AdaptLearn bisa menjangkaunya
karena punya Tailscale. **Shared hosting kitaCatat tidak bisa, dan tidak akan pernah bisa.**

Gejalanya halus: `outgoing.log` aplikasi menampilkan `STATUS: FAIL | fallback-fonnte:`
dengan `detail` **kosong** — gagal sebelum permintaan terkirim, jadi tidak ada pesan
error dari sisi mana pun. Log wa-api tidak menampilkan apa-apa, karena permintaannya
memang tidak pernah sampai.

**Solusinya:** tambahkan hostname ke Cloudflare Tunnel yang sudah berjalan.

| Aplikasi | Cara menjangkau wa-api |
|---|---|
| Punya Tailscale (VPS, mesin sendiri) | `http://100.73.93.74:8093/send` |
| Shared hosting / tanpa Tailscale | `https://waapi.simbiot.id/send` |

Config tunnel di `/etc/cloudflared/config.yml`. Blok baru **wajib** diletakkan sebelum
`- service: http_status:404` — itu penangkap sisa; apa pun di bawahnya diabaikan.

### Jebakan 6: token disalin manual

Tiga kegagalan berbeda dalam satu hari, semuanya dari salin-tempel token:

| Gejala | Sebab |
|---|---|
| Panjang token 16 | `grep 'token='` menangkap baris **komentar** `<webhook_secret>` lebih dulu, bukan baris konfigurasi |
| Panjang token 65 (harusnya 64) | Spasi ikut tersalin dari terminal yang membungkus baris |
| URL jadi `[teks](url)` | Disalin dari sumber yang mengubah teks jadi tautan otomatis |

**Aturan yang dipakai sejak itu:** ambil nilai langsung dari sumber yang sudah terbukti
(`.env` yang sedang bekerja), lewat skrip yang memverifikasi panjangnya dengan `assert`,
bukan diketik atau ditempel ulang.

```bash
# BENAR — patok pada nama variabel di awal baris
grep '^KITACATAT_WEBHOOK_URL=' ~/kitacatat-bridge/.env | grep -oP '(?<=token=)[^"& ]+'

# SALAH — bisa menangkap baris komentar
grep -oP '(?<=token=)[^"& ]+' ~/kitacatat-bridge/.env | head -1
```

Kalau token terlanjur salah tersimpan, perbaiki di tempat tanpa mengetik ulang:

```sql
-- membuang spasi dari nilai yang sudah ada
UPDATE app_settings SET `value` = REPLACE(`value`, ' ', '') WHERE `key` = 'wa_gateway_send_token';
```

### Jebakan 7: model Groq dihapus dari katalog

Terjadi **dua kali dalam sepuluh hari** (11 dan 18 Agu 2026). Bot menjawab
*"Maaf, asisten AI sedang tidak tersedia"* — pesan fallback dari `tanya_ai()`, bukan
error jaringan.

**Tersangka pertama: model yang dipakai sudah tidak ada**, bukan gateway atau koneksi.

```bash
# [VPS AdaptLearn]
cd /var/www/html/aibotlms
KEY=$(grep "GROQ_API_KEY" config/config.php | sed "s/.*'\(.*\)'.*/\1/")
curl -s -o /dev/null -w "key valid? HTTP %{http_code}\n" https://api.groq.com/openai/v1/models -H "Authorization: Bearer $KEY"
curl -s https://api.groq.com/openai/v1/models -H "Authorization: Bearer $KEY" | grep -o '"id":"[^"]*"' | sed 's/"id":"//;s/"//' | sort
unset KEY
mysql -N -B -u elearning_user -p elearning_adaptif -e "SELECT nilai FROM pengaturan WHERE kunci='wa_ai_model';"
```

Key HTTP 200 + model tidak ada di daftar = ganti modelnya. Riwayat: `llama-4-scout` →
`llama-3.3-70b-versatile` → `openai/gpt-oss-120b`.

**Selaraskan dua tempat:** `pengaturan.wa_ai_model` (yang dipakai) **dan** `GROQ_MODEL`
di `config/config.php` — supaya tidak ada dua sumber kebenaran yang berbeda.

Model baru bisa berperilaku berbeda. `gpt-oss-120b` lebih boros token (menghasilkan
bagian penalaran juga) sehingga `max_tokens` perlu dinaikkan 400 → 900, dan cenderung
menulis rumus dalam LaTeX yang tidak terbaca di WhatsApp — diatasi lewat aturan format
di `wa_ai_prompt`.

## Watchdog: lima lapis deteksi

| Lapis | Mendeteksi | Cara |
|---|---|---|
| 1 | logout / offline / qr-needed / conflict | subscribe `wa/gateway/status` |
| 2 | crash tanpa sempat melapor | tidak ada kabar > 700 detik |
| 3 | proses mati walau MQTT hidup | `pm2 jlist` tiap 5 menit |
| 3B | **restart berulang** | delta `restart_time` ≥ 3 dalam 15 menit |
| 4 | **X200MA mati total** | watchdog berhenti ping → healthchecks.io yang alert |
| 5 | **kuota harian** | hitung `message_log`; alert di ≥70% dan saat habis |

**Alert lewat Telegram, bukan WhatsApp** — kalau session WA yang bermasalah, alert lewat
WA juga mati. Ini syarat mutlak, bukan preferensi.

Reason `shutdown` dan `lwt` **sengaja tidak dialertkan**, karena `pm2 restart` normal
memicu keduanya. Alert yang sering muncul saat tidak ada masalah akan diabaikan — dan
alert yang diabaikan sama saja tidak ada. Lapis 3B yang menangkap restart tidak wajar.

Cooldown 30 menit per jenis masalah. Notifikasi pulih (✅) hanya dikirim bila sebelumnya
memang ada alert.

**Setelah menguji lapis kuota** dengan menurunkan batas, kunci `kuota_habis_<tanggal>`
tertinggal di `state.json` dan akan membungkam alert asli hari itu. Bersihkan:

```bash
cd ~/wa-watchdog
node -e "
const fs=require('fs');const s=JSON.parse(fs.readFileSync('state.json','utf8'));
for(const k of Object.keys(s)) if(k.startsWith('kuota_')) delete s[k];
fs.writeFileSync('state.json',JSON.stringify(s));console.log(Object.keys(s));"
pm2 restart wa-watchdog
```

## Ketahanan reboot

Terverifikasi lulus (saat itu dengan enam proses; kini empat). Yang perlu diketahui:

`wa-ui` dan `wa-api` terikat ke IP Tailscale. Saat boot, PM2 kadang
start **sebelum** Tailscale siap → `EADDRNOTAVAIL` → proses keluar → PM2 mencoba lagi
5 detik kemudian → berhasil. Terlihat sebagai counter `↺ 1`.

Sistem menyembuhkan dirinya sendiri (toleransi ~250 detik), jadi tidak fatal. Tapi kalau
Tailscale butuh lebih dari ~15 detik, akan ada 3+ restart dan **watchdog lapis 3B akan
mengirim alert "restart berulang" padahal itu normal saat boot**.

Perbaikan opsional:

```bash
sudo systemctl edit pm2-ben
```
```ini
[Unit]
After=tailscaled.service mosquitto.service
Wants=tailscaled.service
```
```bash
sudo systemctl daemon-reload
```

> `systemctl edit` **membatalkan** perubahan kalau berkas disimpan dalam keadaan kosong
> ("temporary file is empty"). Pastikan isinya tertulis sebelum keluar editor.

## Memeriksa `dump.pm2`

```bash
python3 -c "
import json
d = json.load(open('/home/ben/.pm2/dump.pm2'))
for a in d:
    m = a.get('max_memory_restart')
    print(f\"  {a['name']:20s} mem={round(m/1048576) if m else '-'}MB\")
print(f'  total: {len(d)} proses')
"
```

`dump.pm2` juga menyimpan blok `env` berisi salinan environment saat proses dibuat —
itulah mekanisme di balik jebakan 2. Untuk memeriksa nilai basi:

```bash
python3 -c "
import json
d = json.load(open('/home/ben/.pm2/dump.pm2'))
for a in d:
    print(f\"  {a['name']:20s} MQTT_USERNAME={a.get('env',{}).get('MQTT_USERNAME','(tidak ada)')}\")
"
```

## Backup

```bash
cd ~
tar -czf ~/wa-full-backup-$(date +%Y%m%d-%H%M).tar.gz \
  wa-gateway/auth_session/ wa-gateway/.env \
  wa-watchdog/.env wa-ui/.env wa-api/.env wa-api/clients.json
chmod 600 ~/wa-full-backup-*.tar.gz
ls -lh ~/wa-full-backup-*.tar.gz
```

**Perlu dibuat ulang setiap kali scan QR baru** — `auth_session/` berubah total.

## Scan QR ulang

Kalau session logout (watchdog akan memberi tahu lewat Telegram):

1. Buka panel → halaman **Pemindaian QR** — kode muncul otomatis
2. Kalau tidak muncul karena session lama masih tersimpan:

```bash
pm2 stop wa-gateway
rm -rf ~/wa-gateway/auth_session/*
pm2 start wa-gateway
```

Kode QR akan muncul di panel beberapa detik kemudian. Setelah dipindai, **buat backup baru**.
