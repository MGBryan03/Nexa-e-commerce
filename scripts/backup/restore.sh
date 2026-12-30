#!/usr/bin/env bash
# Restore de prova em banco DESCARTÁVEL. Nunca aponte para produção sem
# autorização explícita separada e backup prévio do destino.
# Uso: RESTORE_DATABASE_URL=<url do descartável> \
#      CONFIRM_RESTORE=descartavel scripts/backup/restore.sh <arquivo.dump>
#
# Manifesto (<arquivo.dump>.manifest.json, gerado pelo backup.sh) é
# OBRIGATÓRIO: sem ele, com sha256 divergente ou tamanho divergente, o
# restore é recusado antes de tocar no banco. Falha do pg_restore NUNCA
# é suprimida: o script sai com código de erro e sem mensagem de
# sucesso (--exit-on-error: ou restaura inteiro, ou falha).
#
# Exit codes: 0 ok · 2 uso/configuração · 3 manifesto/hash/tamanho ·
#             4 pg_restore falhou.
set -euo pipefail
umask 077

fail() { echo "$1" >&2; exit "$2"; }

[ -n "${RESTORE_DATABASE_URL:-}" ] \
  || fail "defina RESTORE_DATABASE_URL do banco descartável" 2
[ "${CONFIRM_RESTORE:-}" = "descartavel" ] \
  || fail "defina CONFIRM_RESTORE=descartavel para confirmar o destino" 2
dump="${1:-}"
[ -n "$dump" ] || fail "informe o arquivo .dump" 2
[ -f "$dump" ] || fail "arquivo não encontrado: $dump" 2
[ -s "$dump" ] || fail "arquivo vazio: $dump" 3
command -v pg_restore >/dev/null || fail "pg_restore não encontrado" 2
command -v sha256sum >/dev/null || fail "sha256sum não encontrado" 2

manifest="${dump}.manifest.json"
[ -f "$manifest" ] \
  || fail "manifesto obrigatório ausente: $manifest (restore recusado)" 3

expected_sha="$(sed -n 's/.*"sha256"[[:space:]]*:[[:space:]]*"\([0-9a-fA-F]\{64\}\)".*/\1/p' "$manifest" | head -n 1 | tr 'A-F' 'a-f')"
[ -n "$expected_sha" ] \
  || fail "manifesto sem sha256 válido (64 hex): restore recusado" 3
actual_sha="$(sha256sum "$dump" | awk '{print $1}')"
[ "$expected_sha" = "$actual_sha" ] \
  || fail "sha256 não confere: restore recusado" 3

expected_bytes="$(sed -n 's/.*"bytes"[[:space:]]*:[[:space:]]*\([0-9]\{1,\}\).*/\1/p' "$manifest" | head -n 1)"
if [ -n "$expected_bytes" ]; then
  actual_bytes="$(stat -c %s "$dump" 2>/dev/null || stat -f %z "$dump")"
  [ "$expected_bytes" = "$actual_bytes" ] \
    || fail "tamanho não confere com o manifesto ($actual_bytes != $expected_bytes): restore recusado" 3
fi
echo "manifesto confere (sha256 e tamanho)"

# --clean --if-exists só no descartável. --exit-on-error: qualquer erro
# (extensão, role, objeto) aborta e vira exit 4 — nunca "executado" com
# falha escondida. Erro aqui é resultado da prova: investigar, não
# ignorar.
if ! pg_restore --clean --if-exists --no-owner --no-privileges \
      --exit-on-error \
      --dbname="$RESTORE_DATABASE_URL" "$dump"; then
  fail "pg_restore FALHOU: restore NÃO provado (ver erro acima)" 4
fi
echo "restore concluído sem erros; valide contagens/RLS/RPCs antes de considerar provado"
