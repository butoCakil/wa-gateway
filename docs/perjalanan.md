# Perjalanan Pembangunan

Catatan ini memuat **apa yang tidak berhasil dan mengapa**, bukan hanya hasil akhirnya.
Bagian itu yang paling berguna dibaca ulang — keputusan yang terlihat sewenang-wenang
biasanya punya alasan yang sudah terlupakan.

## Garis waktu

| Tanggal | Yang terjadi |
|---|---|
| 10 Agu 2026 | Gateway inti selesai; kitaCatat live, Fonnte dilepas |
| 11 Agu 2026 | AdaptLearn PRE live; watchdog + panel operator |
| 12 Agu 2026 | **Tiga insiden produksi** dalam satu hari |
| 15 Agu 2026 | wa-api + halaman Integrasi; nama aplikasi asli di menu; repositori Git |
| 17–18 Agu 2026 | **Semua aplikasi disamaratakan** — kitaCatat & AdaptLearn pindah ke wa-api, dua bridge khusus dipensiunkan |

---

## Asumsi yang ternyata salah

### "Satu nomor untuk beberapa aplikasi itu sederhana"

Anggapan awal: cukup tandai pesan dengan aplikasi tujuannya. Kenyataannya, saat pesan
masuk **tidak ada** penanda apa pun — sistem harus menebak dari nomor pengirim.

Itu melahirkan seluruh lapisan routing: route query ke semua aplikasi, batas waktu
jawaban, menu pilihan sebagai cadangan, session dengan TTL, dan perintah `/app`.

Kompleksitas ini nyata dan tidak bisa dihindari selama satu nomor melayani banyak
aplikasi. Yang bisa dilakukan hanyalah menyembunyikannya dari pengguna.

### "`from` berisi nomor telepon"

Ternyata WhatsApp mengirim **LID** (`100055591735530@lid`). Nomor asli ada di `senderPn`
dan tidak selalu tersedia.

Ditemukan saat pengujian langsung, bukan dari dokumentasi. Akibatnya seluruh desain
identifier diubah: `from` (LID, selalu ada) untuk kunci teknis, `phone_number` (bisa
null) untuk dicocokkan aplikasi, plus tabel `identity_map` sebagai pemulihan.

### "Menu pilihan selalu membantu"

Menu berisi **satu pilihan** sempat muncul saat hanya satu aplikasi terdaftar. Bagi
pengguna itu tidak masuk akal — tidak ada yang perlu dipilih.

Dihapus. Efek sampingnya berharga: dengan satu aplikasi, gateway jadi tahan gangguan
jaringan — walau route check gagal total, pesan tetap diteruskan.

### "Batas kirim harian adalah aturan anti-blokir"

Tidak ada angka resmi dari WhatsApp; semua batasan yang beredar bersifat anekdotal. Yang
benar-benar melindungi adalah "hanya balas yang memulai kontak", jeda acak, dan tidak
adanya broadcast.

Batas harian tetap dipertahankan, tapi perannya diubah: **pengaman terhadap bug**, bukan
anti-blokir. Karena itu disetel jauh di atas pemakaian wajar (500), bukan diperketat.

### "Project knowledge mencerminkan kode terkini"

`WASender.php` di hosting ternyata **lebih baru** daripada salinan yang tersedia — ada
perbaikan `carry_over` dan log 500 karakter yang tidak ada di salinan.

Kalau file utuh dikirimkan berdasarkan salinan lama, perbaikan itu akan hilang secara
halus. **Verifikasi dengan `grep`/`php -l` di server, bukan dari salinan.**

### "Error 408 `init queries` tidak berbahaya"

Muncul konsisten ~60 detik setelah setiap connect. Lama dianggap tidak berbahaya karena
pesan tetap jalan.

Belakangan dicurigai: `executeInitQueries` adalah bagian handshake yang memberi tahu
WhatsApp "saya siap menerima". Kalau gagal, socket tetap hidup tapi WhatsApp bisa menahan
pesan. **Belum terbukti sebagai penyebab**, tapi layak dicurigai kalau gejala throttling
terulang.

---

## Tiga insiden 12 Agustus 2026

Semuanya berakar pada hal yang sama: **PM2 memakai nilai TERSIMPAN, bukan yang tertulis
di berkas.** Yang ketiga adalah akibat dari cara mendiagnosanya.

Pola bersama yang paling berbahaya: **tidak satu pun menghasilkan pesan error.**

Rincian lengkap dan cara mendeteksinya ada di [`operasional.md`](operasional.md).
Ringkasnya:

| | Insiden 1 | Insiden 2 | Insiden 3 |
|---|---|---|---|
| Gejala | Restart 92 kali | Publish MQTT ditolak senyap | Pesan tidak diterima |
| Akar | `max_memory_restart` basi di `dump.pm2` | `MQTT_USERNAME` basi di environment PM2 | Throttling akibat 100+ reconnect |
| Sinyal terlewat | Memori 118–131 MB vs ambang 120 | `injected env (11)` vs 14 | — |
| Pencegahan | Verifikasi `pm2 describe` | `dotenv override: true` | Jangan buru-buru restart |

**Yang perlu diakui:** sebagian besar dari 100+ koneksi ulang pada insiden 3 datang dari
langkah diagnosa yang menyarankan restart terlalu cepat. Beberapa dugaan penyebab juga
meleset — panel, `.env` yang dikira hilang, ACL yang dikira rusak — dan hanya data nyata
dari server yang mengoreksinya.

Itu sebabnya urutan diagnosa di `operasional.md` menempatkan **"tunggu 10–15 menit"**
sebagai langkah kelima, dan restart sebagai langkah terakhir.

---

## Migrasi menyamaratakan aplikasi (17–18 Agu 2026)

**Tujuan:** menghapus perlakuan istimewa. kitaCatat dan AdaptLearn punya bridge sendiri,
sementara aplikasi lain cukup token dari panel. Setelah migrasi, semuanya sama.

**Yang perlu diluruskan di awal:** anggapan bahwa "gateway menganak-emaskan aplikasi
tertentu" ternyata tidak tepat — verifikasi menunjukkan **gateway inti sudah netral**,
tidak ada nama aplikasi di-hardcode di routing, rate limit, atau antrian kirim. Yang
istimewa adalah **lapisan bridge**, bukan gatewaynya.

**Klaim yang juga perlu dikoreksi:** harapan bahwa migrasi membuat aplikasi "bebas pindah
ke gateway WA manapun". Justru sebaliknya — bridge lama sengaja **meniru format Fonnte**,
sehingga kitaCatat sudah portabel ke layanan mana pun yang kompatibel Fonnte. Pindah ke
format wa-api akan mengikat aplikasi pada kontrak buatan sendiri. Karena itu dipilih
jalan tengah: `payload_format: fonnte_like`, sehingga **nol baris kode PHP diubah** dan
portabilitas tetap terjaga.

**Urutan yang dipilih:** kitaCatat dulu, bukan AdaptLearn — meski AdaptLearn kodenya
lebih sederhana. Alasannya bukan teknis: AdaptLearn dipakai siswa nyata, kitaCatat hanya
dua pengguna. Kalau ada yang meleset, dampaknya jauh lebih murah.

**Empat masalah yang muncul dan solusinya** — semuanya kini ada di
[`operasional.md`](operasional.md) sebagai Jebakan 4–7:

| Masalah | Inti persoalan |
|---|---|
| Balasan hilang, log 200 semua | `WEBHOOK_TIMEOUT_MS` lebih kecil dari `ACK_TIMEOUT_MS` — jendela tunggu bersarang |
| kitaCatat tidak bisa kirim sama sekali | Shared hosting tidak bisa menjangkau IP Tailscale — perlu Cloudflare Tunnel |
| Token salah tiga kali berturut-turut | Semua dari salin-tempel manual, bukan dari sumber terverifikasi |
| Bot AI "tidak tersedia" | Model Groq dihapus dari katalog — kedua kalinya dalam 10 hari |

**Yang berjalan lancar:** rollback. Ketika outbound kitaCatat sempat putus, mengembalikan
`wa_gateway_send_url` ke bridge lama memulihkan layanan dalam hitungan menit — karena
bridge sengaja dibiarkan hidup, tidak dihapus di awal.

---

## Kejadian kecil yang memakan waktu

**Token base64 di query string.** `+` dibaca sebagai spasi oleh PHP → selalu 401. Diganti
heksadesimal.

**nginx VPS hanya melayani dua domain.** Permintaan dengan host berupa IP selalu 404,
karena Certbot mengonfigurasi redirect hanya untuk domain. Ini juga menjelaskan bug lama:
`APP_URL` berisi IP, sehingga **link materi yang dikirim ke siswa tidak bisa dibuka**.

**`index.js` ada di enam folder.** Pernah tertukar saat `scp` — `index.js` panel tertimpa
ke folder gateway, dan gateway mati dengan `Cannot find module 'qrcode'`.

**Sesi SSH terputus menghilangkan variabel shell.** `$API_MQTT_PASS` hilang, `sed`
menuliskan nilai kosong tanpa peringatan, wa-api gagal start berulang sampai menyentuh
`max_restarts`.

**`.env` tanpa baris baru di akhir.** Panel menulis tanpa newline penutup, sehingga
`echo 'MENU_HIDDEN_APPS=api' >> .env` menempel jadi
`MENU_TTL_MINUTES=10MENU_HIDDEN_APPS=api`. Keduanya tidak terbaca.

**`REGISTERED_APPS` ditulis ulang tanpa `APP_LABELS_JSON`.** `sed` yang mengganti daftar
app melewatkan berkas label, sehingga menu menampilkan `kitacatat` (huruf kecil, nama
teknis) alih-alih `kitaCatat`. Kosmetik, tapi menunjukkan dua nilai itu harus selalu
diubah bersama — karena itu skrip sinkronisasi memakai `ops.writeApps()` yang mengurus
keduanya sekaligus.

**Watchdog memberi alert palsu setelah proses dihapus.** `PM2_APPS` masih memuat nama
bridge yang sudah dipensiunkan, sehingga watchdog melapor "proses tidak ditemukan".
Setiap kali menambah atau menghapus proses PM2, `PM2_APPS` di `~/wa-watchdog/.env` harus
ikut diperbarui.

**Bug notifikasi pulih di watchdog.** `recovered()` menghapus state **sebelum** mengirim
dan tanpa memeriksa keberhasilan. Saat jaringan gagal sesaat, state hilang dan notifikasi
tidak pernah dicoba lagi — log bahkan berbunyi "terkirim" padahal gagal. Ditemukan oleh
pengamatan langsung, bukan oleh pengujian.

**Nomor `0812-…` tidak diseragamkan.** Uji wa-api menemukan `0812-4913-9594` menjadi
`081249139594`, bukan `6281249139594`. Ditemukan sebelum dipakai, bukan setelah.

---

## Keputusan yang sengaja diambil

### Panel tidak punya fitur kirim pesan manual

Fitur itu mengubah gateway dari sistem transaksional menjadi alat siaran, dan seluruh
aturan anti-blokir jadi mudah dilanggar tanpa sengaja. Tulis dibatasi pada: jalankan
ulang proses, ubah pengaturan, kelola aplikasi.

### Alert lewat Telegram, bukan WhatsApp

Kalau session WA yang bermasalah, alert lewat WA juga mati. Jalur alert harus independen
dari yang dipantau.

### Reason `shutdown` tidak dialertkan

`pm2 restart` normal memicunya. Alert yang sering muncul saat tidak ada masalah akan
diabaikan — dan alert yang diabaikan sama saja tidak ada. Lapis 3B (lonjakan restart)
yang menangkap restart tidak wajar.

### Klien API berbagi satu identitas gateway

Alternatifnya satu app per klien, yang berarti mengubah `REGISTERED_APPS` dan ACL setiap
menambah aplikasi. Dengan identitas bersama, keduanya cukup sekali.

Klien ber-webhook tetap didaftarkan tambahan sebagai `api/<id>` agar namanya muncul di
menu. Topik bersarang justru menguntungkan: satu aturan ACL `wa/inbound/api/+` mencakup
semua klien mendatang.

### Token API disimpan sebagai hash

Praktik standar layanan API, dan berarti `clients.json` tidak bernilai bagi siapa pun
yang membacanya. Harganya: token hilang berarti buat ulang.

### Panel menyunting `.env` lalu restart, bukan membaca dari database

Alternatifnya membuat gateway membaca daftar aplikasi dari database secara dinamis — itu
menyentuh jalur kritis yang sedang melayani dua aplikasi. Menyunting `.env` mencapai
tujuan yang sama tanpa mengubah kode gateway sama sekali.

---

## Cara kerja yang terbukti berguna

**Verifikasi sebelum menerapkan.** Berkali-kali dugaan penyebab masalah ternyata salah,
dan hanya data dari server yang mengoreksinya.

**Uji dengan kondisi nyata, bukan hanya unit test.** Bug notifikasi pulih di watchdog
lolos dari logika yang benar secara struktur, dan hanya terlihat saat jaringan
benar-benar gagal.

**Uji dulu sebelum menulis panduan.** Panduan yang ditulis sebelum mencoba tidak akan
pernah memuat hal seperti "sesi SSH bisa terputus dan menghilangkan variabel".

**Beri nama berkas yang tidak ambigu saat memindahkan.** `BRIDGE-EL-src-index.js` lebih
aman daripada `index.js`.

**Perubahan kecil disampaikan sebagai lokasi + kode, bukan file utuh.** Mengirim file
utuh berdasarkan salinan yang mungkin usang berisiko menghapus perbaikan yang tidak
terlihat.
