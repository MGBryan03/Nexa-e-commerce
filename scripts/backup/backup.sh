#!/usr/bin/env bash
# Backup lógico do Postgres (Supabase) — NÃO executado automaticamente.
# Uso: DATABASE_URL='postgres://...' BACKUP_DEST_DIR=/caminho/fora/do/repo \
#        scripts/backup/backup.sh
# A URL nunca é impressa nem gravada no manifesto. Destino deve ficar fora
# do repositório e, idealmente, fora da máquina de produção, cifrado.
set -euo pipefail
umask 077

: "${DATABASE_URL:?defina DATABASE_URL no ambiente (nunca no repo/chat)}"
: "${BACKUP_DEST_DIR:?defina BACKUP_DEST_DIR (fora do repositório)}"
command -v pg_dump >/dev/null || { echo "pg_dump não encontrado" >&2; exit 1; }
command -v sha256sum >/dev/null || { echo "sha256sum não encontrado" >&2; exit 1; }

repo_root="$(cd "$(dirname "$0")/../.." && pwd)"
mkdir -p "$BACKUP_DEST_DIR"
dest_abs="$(cd "$BACKUP_DEST_DIR" && pwd)"
case "$dest_abs" in
  "$repo_root"|"$repo_root"/*) echo "BACKUP_DEST_DIR dentro do repositório: recusado" >&2; exit 1 ;;
esac

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
file="mercado-matos-${stamp}.dump"
tmp="${dest_abs}/.${file}.partial"
trap 'rm -f "$tmp"' EXIT

# Formato custom (-Fc): restaurável seletivamente com pg_restore.
pg_dump --format=custom --no-owner --no-privileges --file="$tmp" "$DATABASE_URL"
mv "$tmp" "${dest_abs}/${file}"
trap - EXIT
chmod 600 "${dest_abs}/${file}"

sha="$(sha256sum "${dest_abs}/${file}" | awk '{print $1}')"
bytes="$(stat -c %s "${dest_abs}/${file}")"
cat > "${dest_abs}/${file}.manifest.json" <<JSON
{"created_at_utc":"${stamp}","file":"${file}","sha256":"${sha}","bytes":${bytes},"format":"pg_dump custom","contains":"schema+data (sem owner/privileges)"}
JSON
chmod 600 "${dest_abs}/${file}.manifest.json"
echo "backup ok: ${file} (${bytes} bytes) sha256=${sha}"
echo "próximo passo obrigatório: provar restore em banco descartável (restore.sh)"
