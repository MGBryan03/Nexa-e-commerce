#!/usr/bin/env bash
# Restore de prova em banco DESCARTÁVEL. Nunca aponte para produção sem
# autorização explícita separada e backup prévio do destino.
# Uso: RESTORE_DATABASE_URL='postgres://...descartavel...' \
#      CONFIRM_RESTORE=descartavel scripts/backup/restore.sh <arquivo.dump>
set -euo pipefail
umask 077

: "${RESTORE_DATABASE_URL:?defina RESTORE_DATABASE_URL do banco descartável}"
[ "${CONFIRM_RESTORE:-}" = "descartavel" ] || {
  echo "defina CONFIRM_RESTORE=descartavel para confirmar o destino" >&2; exit 1; }
dump="${1:?informe o arquivo .dump}"
[ -f "$dump" ] || { echo "arquivo não encontrado: $dump" >&2; exit 1; }
command -v pg_restore >/dev/null || { echo "pg_restore não encontrado" >&2; exit 1; }

if [ -f "${dump}.manifest.json" ]; then
  expected="$(sed -n 's/.*"sha256":"\([0-9a-f]*\)".*/\1/p' "${dump}.manifest.json")"
  actual="$(sha256sum "$dump" | awk '{print $1}')"
  [ "$expected" = "$actual" ] || { echo "sha256 não confere: restore recusado" >&2; exit 1; }
  echo "sha256 confere"
fi

# --clean --if-exists só no descartável; erros de extensão/role do Supabase
# devem ser revisados um a um (não usar --exit-on-error cego aqui).
pg_restore --clean --if-exists --no-owner --no-privileges \
  --dbname="$RESTORE_DATABASE_URL" "$dump" || true
echo "restore executado; valide contagens/RLS/RPCs antes de considerar provado"
