#!/usr/bin/env bash
# =============================================================================
# perbarui — menerapkan kode terbaru dari GitHub (main) ke VM ben-x200ma.
#
# Dipanggil lewat perintah `perbarui` (dibuat oleh `perbarui.sh --pasang`).
#
#   perbarui                  tarik main, tampilkan rencana, terapkan
#   perbarui --cek            hanya tampilkan rencana, tidak mengubah apa pun
#   perbarui --sinkron        kumpulkan berkas VM yang BEDA dari repo menjadi
#                             satu arsip (~/sinkron-<tanggal>.tgz) untuk diunggah
#                             ke Claude agar dimasukkan ke repo lewat PR
#   perbarui --rollback       kembalikan berkas yang diubah pada pembaruan terakhir
#   perbarui --ya             jangan bertanya (untuk perubahan paket npm)
#   perbarui --dasar <commit> tetapkan commit acuan (dipakai SEKALI saat awal)
#   perbarui --pasang         buat perintah `perbarui` di ~/bin
#
# Aturan per berkas kode (dibandingkan dengan commit acuan = commit yang
# terakhir diterapkan):
#   VM = acuan, repo berubah   -> ditimpa dengan versi repo
#   VM berubah, repo tidak     -> VM DIPERTAHANKAN, masuk daftar "belum di repo"
#   keduanya berubah           -> VM DIPERTAHANKAN, versi repo disimpan di
#                                 <berkas>.repo-baru, perlu digabung
# Tidak pernah disentuh: .env, clients.json, accounts.json, registrations-keputusan.json, data/, auth_session/, auth_akun/, node_modules,
# log, wa-media (semuanya di luar daftar berkas yang dilacak git).
# =============================================================================

main() {
  set -u
  local HOME_DIR="${PERBARUI_HOME:-$HOME}"
  local REPO="${PERBARUI_REPO:-$HOME_DIR/wa-main}"
  local STATE="${PERBARUI_STATE:-$HOME_DIR/.perbarui}"
  local BRANCH="${PERBARUI_BRANCH:-main}"
  local SERVICES=(wa-gateway wa-api wa-ui wa-watchdog)   # urutan restart
  local MODE=apply YA=0 DASAR=""

  while [ $# -gt 0 ]; do
    case "$1" in
      --cek) MODE=cek ;;
      --sinkron) MODE=sinkron ;;
      --rollback) MODE=rollback ;;
      --pasang) MODE=pasang ;;
      --ya) YA=1 ;;
      --dasar) shift; DASAR="${1:-}" ;;
      -h|--help) sed -n 2,27p "$0" 2>/dev/null; return 0 ;;
      *) echo "Opsi tidak dikenal: $1 (lihat: perbarui --help)"; return 2 ;;
    esac
    shift
  done

  mkdir -p "$STATE"; chmod 700 "$STATE"
  local LOG="$STATE/log.txt"
  say() { echo "$*" | tee -a "$LOG"; }

  # ---------- --pasang ----------
  if [ "$MODE" = pasang ]; then
    mkdir -p "$HOME_DIR/bin"
    cat > "$HOME_DIR/bin/perbarui" <<EOF
#!/usr/bin/env bash
exec bash "$REPO/deploy/perbarui.sh" "\$@"
EOF
    chmod +x "$HOME_DIR/bin/perbarui"
    if ! grep -q 'HOME/bin' "$HOME_DIR/.bashrc" 2>/dev/null; then
      echo 'export PATH="$HOME/bin:$PATH"' >> "$HOME_DIR/.bashrc"
      echo "Menambahkan ~/bin ke PATH di ~/.bashrc (buka sesi SSH baru, atau: source ~/.bashrc)"
    fi
    if [ -n "$DASAR" ]; then echo "$DASAR" > "$STATE/terpasang"; echo "Commit acuan diset: $DASAR"; fi
    echo "Selesai. Jalankan: perbarui --cek"
    return 0
  fi

  # ---------- prasyarat ----------
  local c
  for c in git node pm2 tar sha256sum; do
    command -v "$c" >/dev/null 2>&1 || { echo "GAGAL: perintah '$c' tidak ditemukan di PATH"; return 1; }
  done
  [ -d "$REPO/.git" ] || { echo "GAGAL: $REPO bukan repo git. Clone dulu: git clone <url-repo> $REPO"; return 1; }

  # satu proses saja pada satu waktu
  exec 9>"$STATE/lock"
  flock -n 9 || { echo "GAGAL: perbarui lain sedang berjalan"; return 1; }

  # ---------- --rollback ----------
  if [ "$MODE" = rollback ]; then
    rollback_files "manual"
    return $?
  fi

  # ---------- tarik repo ----------
  say "== $(date '+%F %T') perbarui ($MODE)"
  git -C "$REPO" fetch -q origin "$BRANCH" || { say "GAGAL: git fetch (cek jaringan/akses GitHub)"; return 1; }
  git -C "$REPO" reset -q --hard "origin/$BRANCH" || { say "GAGAL: git reset"; return 1; }
  local HEAD_C; HEAD_C=$(git -C "$REPO" rev-parse HEAD)

  local BASE=""
  [ -f "$STATE/terpasang" ] && BASE=$(cat "$STATE/terpasang")
  [ -n "$DASAR" ] && BASE="$DASAR"
  if [ -z "$BASE" ]; then
    echo "GAGAL: commit acuan belum ada. Sekali saja, jalankan:"
    echo "  perbarui --cek --dasar <commit yang terakhir dipasang>"
    echo "(pemasangan 18 Des 2026 memakai commit 8d261c8)"
    return 1
  fi
  git -C "$REPO" cat-file -e "$BASE^{commit}" 2>/dev/null || { say "GAGAL: commit acuan $BASE tidak dikenal di repo"; return 1; }
  BASE=$(git -C "$REPO" rev-parse "$BASE")

  # ---------- klasifikasi ----------
  local UPDATE=() BARU=() VMSAJA=() KONFLIK=() HAPUSVM=() HAPUSREPO=() SAMA=0
  local p f r b v
  while IFS= read -r p; do
    f="$HOME_DIR/$p"
    r=$(git -C "$REPO" rev-parse "$HEAD_C:$p" 2>/dev/null)
    b=$(git -C "$REPO" rev-parse "$BASE:$p" 2>/dev/null || true)
    if [ -f "$f" ]; then v=$(git -C "$REPO" hash-object --no-filters "$f"); else v=""; fi

    if [ "$v" = "$r" ]; then SAMA=$((SAMA+1)); continue; fi
    if [ -z "$v" ]; then
      if [ -n "$b" ] && [ "$b" = "$r" ]; then HAPUSVM+=("$p"); else BARU+=("$p"); fi
    elif [ "$v" = "$b" ]; then UPDATE+=("$p")
    elif [ "$b" = "$r" ]; then VMSAJA+=("$p")
    else KONFLIK+=("$p")
    fi
  done < <(git -C "$REPO" ls-tree -r --name-only "$HEAD_C" -- "${SERVICES[@]}")

  while IFS= read -r p; do
    git -C "$REPO" cat-file -e "$HEAD_C:$p" 2>/dev/null && continue
    [ -f "$HOME_DIR/$p" ] && HAPUSREPO+=("$p")
  done < <(git -C "$REPO" ls-tree -r --name-only "$BASE" -- "${SERVICES[@]}")

  # ---------- --sinkron ----------
  if [ "$MODE" = sinkron ]; then
    local S=("${VMSAJA[@]}" "${KONFLIK[@]}")
    if [ ${#S[@]} -eq 0 ]; then echo "Tidak ada berkas VM yang berbeda dari repo. Repo dan VM sudah sinkron."; return 0; fi
    local OUT="$HOME_DIR/sinkron-$(date +%Y%m%d-%H%M%S).tgz" T; T=$(mktemp -d)
    mkdir -p "$T/sinkron"
    for p in "${S[@]}"; do
      mkdir -p "$T/sinkron/$(dirname "$p")"; cp "$HOME_DIR/$p" "$T/sinkron/$p"
      git -C "$REPO" diff --no-index --no-color "$REPO/$p" "$HOME_DIR/$p" >> "$T/sinkron/PERBEDAAN.diff" 2>/dev/null || true
    done
    printf '%s\n' "${S[@]}" > "$T/sinkron/DAFTAR.txt"
    echo "repo-commit: $HEAD_C" >> "$T/sinkron/DAFTAR.txt"
    (umask 077; tar czf "$OUT" -C "$T" sinkron); rm -rf "$T"
    echo "Arsip: $OUT  (${#S[@]} berkas)"
    echo "Periksa isinya (jangan ada rahasia), lalu unggah ke chat Claude."
    printf '  - %s\n' "${S[@]}"
    return 0
  fi

  # ---------- tampilkan rencana ----------
  say "Repo: ${HEAD_C:0:7} | acuan: ${BASE:0:7} | sama: $SAMA berkas"
  show() { local t="$1"; shift; [ $# -gt 0 ] || return 0; echo "$t"; printf '   %s\n' "$@"; }
  show "DIPERBARUI dari repo (${#UPDATE[@]}):" "${UPDATE[@]}"
  show "BARU dari repo (${#BARU[@]}):" "${BARU[@]}"
  show "DIPERTAHANKAN — hanya berubah di VM, belum ada di repo (${#VMSAJA[@]}):" "${VMSAJA[@]}"
  show "KONFLIK — berubah di VM dan di repo; VM dipertahankan, versi repo ke .repo-baru (${#KONFLIK[@]}):" "${KONFLIK[@]}"
  show "Dihapus di VM sengaja (tidak dikembalikan) (${#HAPUSVM[@]}):" "${HAPUSVM[@]}"
  show "Sudah dihapus di repo tetapi masih ada di VM (hapus manual bila perlu) (${#HAPUSREPO[@]}):" "${HAPUSREPO[@]}"

  local CHG=("${UPDATE[@]}" "${BARU[@]}")
  local NEEDSYNC=$(( ${#VMSAJA[@]} + ${#KONFLIK[@]} ))

  if [ ${#CHG[@]} -eq 0 ] && [ ${#KONFLIK[@]} -eq 0 ]; then
    say "Tidak ada berkas yang perlu diterapkan."
    [ "$MODE" = apply ] && echo "$HEAD_C" > "$STATE/terpasang"
    [ $NEEDSYNC -gt 0 ] && echo "Saran: jalankan 'perbarui --sinkron' agar perubahan VM masuk ke repo."
    return 0
  fi
  [ "$MODE" = cek ] && { echo "(--cek: tidak ada yang diubah)"; return 0; }

  # ---------- cek sintaks sebelum menimpa apa pun ----------
  local bad=0
  for p in "${CHG[@]}" "${KONFLIK[@]}"; do
    case "$p" in *.js) node --check "$REPO/$p" 2>/dev/null || { say "GAGAL sintaks: $p"; bad=1; } ;; esac
  done
  [ $bad -eq 0 ] || { say "Dibatalkan: ada berkas repo dengan galat sintaks. Tidak ada yang diubah."; return 1; }

  # ---------- layanan terdampak ----------
  declare -A TERDAMPAK=() NPM=() ECO=()
  for p in "${CHG[@]}"; do
    local svc="${p%%/*}"
    TERDAMPAK[$svc]=1
    case "$p" in
      */package.json|*/package-lock.json) NPM[$svc]=1 ;;
      */ecosystem.config.js) ECO[$svc]=1 ;;
    esac
  done
  if [ ${#NPM[@]} -gt 0 ] && [ $YA -eq 0 ]; then
    echo "Paket npm berubah di: ${!NPM[*]}. node_modules akan dipasang ulang (npm ci)."
    echo "Ini tidak bisa dikembalikan otomatis oleh --rollback."
    read -r -p "Lanjut? [y/T] " ans
    case "$ans" in y|Y) ;; *) echo "Dibatalkan."; return 1 ;; esac
  fi

  # ---------- cadangan ----------
  local STAMP BK; STAMP=$(date +%Y%m%d-%H%M%S); BK="$HOME_DIR/cadangan-wa-$STAMP.tgz"
  ( umask 077; tar czf "$BK" -C "$HOME_DIR" \
      --exclude=node_modules --exclude='*.log' --exclude='cadangan-*' \
      "${SERVICES[@]}" ) 2>/dev/null || { say "GAGAL membuat cadangan"; return 1; }
  chmod 600 "$BK"
  say "Cadangan: $BK ($(du -h "$BK" | cut -f1))"
  ls -1t "$HOME_DIR"/cadangan-wa-*.tgz 2>/dev/null | tail -n +6 | while read -r old; do rm -f -- "$old"; done

  printf '%s\n' "${CHG[@]}" > "$STATE/terakhir.lst"
  { echo "backup=$BK"; echo "base_lama=$BASE"; echo "base_baru=$HEAD_C"; echo "layanan=${!TERDAMPAK[*]}"; } > "$STATE/terakhir.meta"

  # ---------- salin ----------
  for p in "${CHG[@]}"; do
    local dst="$HOME_DIR/$p" tmp
    mkdir -p "$(dirname "$dst")"
    tmp="$dst.perbarui-tmp"
    cp "$REPO/$p" "$tmp"
    [ -e "$dst" ] && chmod --reference="$dst" "$tmp" 2>/dev/null
    mv -f "$tmp" "$dst"
  done
  for p in "${KONFLIK[@]}"; do cp "$REPO/$p" "$HOME_DIR/$p.repo-baru"; done
  say "Disalin ${#CHG[@]} berkas."

  # ---------- npm ----------
  local s
  for s in "${!NPM[@]}"; do
    say "npm ci --omit=dev di $s ..."
    ( cd "$HOME_DIR/$s" && npm ci --omit=dev --no-audit --no-fund >>"$LOG" 2>&1 ) \
      || { say "GAGAL npm ci di $s — mengembalikan berkas"; rollback_files auto; return 1; }
  done

  # ---------- restart berurutan ----------
  local HEALTH_FAIL=0
  for s in "${SERVICES[@]}"; do
    [ -n "${TERDAMPAK[$s]:-}" ] || continue
    say "Restart $s ..."
    if [ -n "${ECO[$s]:-}" ]; then
      ( cd "$HOME_DIR/$s" && pm2 delete "$s" >/dev/null 2>&1; pm2 start ecosystem.config.js >/dev/null 2>&1 ) # lihat docs/operasional.md Jebakan 1
    else
      pm2 restart "$s" --update-env >/dev/null 2>&1 || { say "pm2 restart $s gagal"; HEALTH_FAIL=1; break; }
    fi
    if ! cek_proses "$s"; then HEALTH_FAIL=1; break; fi
  done
  [ ${#ECO[@]} -gt 0 ] && pm2 save >/dev/null 2>&1

  if [ $HEALTH_FAIL -eq 0 ] && [ -n "${TERDAMPAK[wa-api]:-}" ]; then
    cek_http_api || HEALTH_FAIL=1
  fi

  if [ $HEALTH_FAIL -ne 0 ]; then
    say "!! Pemeriksaan kesehatan GAGAL — mengembalikan berkas dari cadangan dan restart ulang"
    rollback_files auto
    return 1
  fi

  echo "$HEAD_C" > "$STATE/terpasang"
  local LS="${!TERDAMPAK[*]}"; say "SELESAI. Terpasang: ${HEAD_C:0:7}. Layanan di-restart: ${LS:-tidak ada}"
  if [ $NEEDSYNC -gt 0 ]; then
    echo ""
    echo "Catatan: $NEEDSYNC berkas VM berbeda dari repo. Jalankan 'perbarui --sinkron' lalu unggah arsipnya ke Claude."
  fi
  [ ${#KONFLIK[@]} -gt 0 ] && echo "Ada KONFLIK: bandingkan berkas dengan versi .repo-baru di sebelahnya, lalu hapus .repo-baru setelah selesai."
  return 0
}

# ---- bantu: proses PM2 online dan stabil (tidak restart berulang) ----
cek_proses() {
  local s="$1" i st n0 n1
  for i in 1 2 3 4 5 6; do
    sleep 3
    st=$(pm2 jlist 2>/dev/null | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const a=JSON.parse(d).find(x=>x.name===process.argv[1]);console.log(a?a.pm2_env.status+" "+a.pm2_env.restart_time:"hilang 0")}catch(e){console.log("galat 0")}})' "$s")
    [ "${st%% *}" = online ] && break
  done
  if [ "${st%% *}" != online ]; then say "   $s TIDAK online ($st)"; return 1; fi
  n0=${st##* }; sleep 8
  st=$(pm2 jlist 2>/dev/null | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const a=JSON.parse(d).find(x=>x.name===process.argv[1]);console.log(a?a.pm2_env.status+" "+a.pm2_env.restart_time:"hilang 0")}catch(e){console.log("galat 0")}})' "$s")
  n1=${st##* }
  if [ "${st%% *}" != online ] || [ "$n1" != "$n0" ]; then say "   $s tidak stabil ($st, restart $n0 -> $n1)"; return 1; fi
  say "   $s online & stabil"
  return 0
}

# ---- bantu: /health wa-api, alamat dibaca dari .env wa-api ----
cek_http_api() {
  local envf="${PERBARUI_HOME:-$HOME}/wa-api/.env" host port out
  host=$(grep -E '^HTTP_BIND_HOST=' "$envf" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d ' "\r')
  port=$(grep -E '^HTTP_PORT=' "$envf" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d ' "\r')
  host=${host:-127.0.0.1}; port=${port:-8093}
  command -v curl >/dev/null 2>&1 || { say "   (curl tidak ada, lewati /health)"; return 0; }
  out=$(curl -s -m 5 "http://$host:$port/health" || true)
  if echo "$out" | grep -q '"ok":true'; then say "   /health wa-api OK: $out"; return 0; fi
  say "   /health wa-api GAGAL: ${out:-tanpa jawaban}"; return 1
}

# ---- bantu: kembalikan berkas pembaruan terakhir dari cadangan ----
rollback_files() {
  local mode="$1" HOME_DIR="${PERBARUI_HOME:-$HOME}" STATE="${PERBARUI_STATE:-${PERBARUI_HOME:-$HOME}/.perbarui}"
  [ -f "$STATE/terakhir.meta" ] || { echo "Tidak ada pembaruan untuk di-rollback."; return 1; }
  local backup base_lama layanan p s
  backup=$(grep '^backup=' "$STATE/terakhir.meta" | cut -d= -f2-)
  base_lama=$(grep '^base_lama=' "$STATE/terakhir.meta" | cut -d= -f2-)
  layanan=$(grep '^layanan=' "$STATE/terakhir.meta" | cut -d= -f2-)
  [ -f "$backup" ] || { echo "Cadangan $backup tidak ada."; return 1; }
  if [ "$mode" = manual ]; then
    echo "Mengembalikan $(wc -l < "$STATE/terakhir.lst") berkas dari $backup"
    read -r -p "Lanjut? [y/T] " ans; case "$ans" in y|Y) ;; *) echo "Dibatalkan."; return 1 ;; esac
  fi
  # berkas baru (tidak ada di cadangan) dihapus, sisanya diekstrak ulang
  local existing=() newf=()
  while IFS= read -r p; do
    if tar tzf "$backup" "$p" >/dev/null 2>&1; then existing+=("$p"); else newf+=("$p"); fi
  done < "$STATE/terakhir.lst"
  [ ${#existing[@]} -gt 0 ] && tar xzf "$backup" -C "$HOME_DIR" "${existing[@]}"
  for p in "${newf[@]}"; do rm -f -- "$HOME_DIR/$p"; done
  echo "$base_lama" > "$STATE/terpasang"
  for s in $layanan; do
    echo "Restart $s ..."; pm2 restart "$s" --update-env >/dev/null 2>&1 || true
  done
  echo "Rollback selesai. node_modules TIDAK dikembalikan (bila paket npm berubah, jalankan npm ci di layanan itu)."
  rm -f "$STATE/terakhir.meta"
  return 0
}

main "$@"
exit $?
