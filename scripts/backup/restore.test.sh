#!/usr/bin/env bash
# Teste do restore.sh sem banco: pg_restore falso no PATH.
# Uso: scripts/backup/restore.test.sh   (exit 0 = tudo passou)
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin"

# pg_restore falso: falha se FAKE_PG_RESTORE_FAIL=1; senão registra a
# chamada e sai 0. Também exige --exit-on-error nos argumentos.
cat > "$tmp/bin/pg_restore" <<'FAKE'
#!/usr/bin/env bash
echo "$@" >> "$FAKE_PG_RESTORE_LOG"
case " $* " in *" --exit-on-error "*) ;; *) echo "sem --exit-on-error" >&2; exit 9;; esac
if [ "${FAKE_PG_RESTORE_FAIL:-}" = "1" ]; then
  echo "pg_restore: error: simulado" >&2
  exit 1
fi
exit 0
FAKE
chmod +x "$tmp/bin/pg_restore"
export PATH="$tmp/bin:$PATH"
export FAKE_PG_RESTORE_LOG="$tmp/pg_restore.log"
export RESTORE_DATABASE_URL="postgres://descartavel.invalid/db"
export CONFIRM_RESTORE="descartavel"

dump="$tmp/teste.dump"
printf 'conteudo-fake-do-dump' > "$dump"
sha="$(sha256sum "$dump" | awk '{print $1}')"
bytes="$(stat -c %s "$dump")"

passed=0
failed=0
check() { # nome, exit esperado, exit obtido, saída, trecho proibido ou ""
  local name="$1" want="$2" got="$3" out="$4" forbidden="${5:-}"
  if [ "$got" != "$want" ]; then
    echo "FALHOU: $name (exit $got, esperado $want)"; echo "$out"; failed=$((failed+1)); return
  fi
  if [ -n "$forbidden" ] && printf '%s' "$out" | grep -q "$forbidden"; then
    echo "FALHOU: $name (saída contém '$forbidden')"; echo "$out"; failed=$((failed+1)); return
  fi
  echo "ok: $name"; passed=$((passed+1))
}

# 1) Sem manifesto: recusa (3), pg_restore nem é chamado.
rm -f "$FAKE_PG_RESTORE_LOG"
out="$(bash "$here/restore.sh" "$dump" 2>&1)"; code=$?
check "sem manifesto recusa" 3 "$code" "$out" "concluído"
[ ! -f "$FAKE_PG_RESTORE_LOG" ] && echo "ok: pg_restore não chamado sem manifesto" && passed=$((passed+1)) \
  || { echo "FALHOU: pg_restore chamado sem manifesto"; failed=$((failed+1)); }

# 2) Hash divergente: recusa (3).
printf '{"file":"teste.dump","sha256":"%064d","bytes":%s}\n' 0 "$bytes" > "$dump.manifest.json"
out="$(bash "$here/restore.sh" "$dump" 2>&1)"; code=$?
check "hash divergente recusa" 3 "$code" "$out" "concluído"

# 3) Tamanho divergente: recusa (3).
printf '{"file":"teste.dump","sha256":"%s","bytes":999999}\n' "$sha" > "$dump.manifest.json"
out="$(bash "$here/restore.sh" "$dump" 2>&1)"; code=$?
check "tamanho divergente recusa" 3 "$code" "$out" "concluído"

# 4) Manifesto malformado (sem sha): recusa (3).
printf '{"file":"teste.dump"}\n' > "$dump.manifest.json"
out="$(bash "$here/restore.sh" "$dump" 2>&1)"; code=$?
check "manifesto sem sha recusa" 3 "$code" "$out" "concluído"

# 5) Manifesto ok + pg_restore falha: exit 4, sem mensagem de sucesso.
printf '{"file":"teste.dump","sha256":"%s","bytes":%s}\n' "$sha" "$bytes" > "$dump.manifest.json"
out="$(FAKE_PG_RESTORE_FAIL=1 bash "$here/restore.sh" "$dump" 2>&1)"; code=$?
check "falha do pg_restore não é suprimida" 4 "$code" "$out" "concluído sem erros"

# 6) Manifesto ok + pg_restore ok: exit 0.
out="$(bash "$here/restore.sh" "$dump" 2>&1)"; code=$?
check "restore ok" 0 "$code" "$out"

# 7) Sem confirmação do descartável: exit 2.
out="$(CONFIRM_RESTORE= bash "$here/restore.sh" "$dump" 2>&1)"; code=$?
check "sem CONFIRM_RESTORE recusa" 2 "$code" "$out" "concluído"

# 8) Sem URL: exit 2.
out="$(RESTORE_DATABASE_URL= bash "$here/restore.sh" "$dump" 2>&1)"; code=$?
check "sem RESTORE_DATABASE_URL recusa" 2 "$code" "$out" "concluído"

echo "restore.test.sh: $passed passaram, $failed falharam"
[ "$failed" = "0" ]
