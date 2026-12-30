# CI — workflow e cópia de segurança

O workflow vive em `.github/workflows/ci.yml`. Esta pasta guarda uma
**cópia idêntica** (`docs/ci/ci.yml`) porque o conector GitHub usado
pelo agente não escreve em `.github/workflows/` (nem binários): se o
push for feito pelo conector, o workflow não sobe junto. Nesse caso,
Miguel copia manualmente:

```sh
mkdir -p .github/workflows
cp docs/ci/ci.yml .github/workflows/ci.yml
git add .github/workflows/ci.yml
```

Se o push for feito pelo git local, o arquivo já está no lugar e a
cópia é só redundância — ao alterar um, altere o outro no mesmo commit
(`cmp .github/workflows/ci.yml docs/ci/ci.yml` tem que dar igual).

## Jobs

| Job                    | O que prova                                                                                                                                                                       |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verify`               | Install pelo lockfile congelado, `tsc --noEmit`, ESLint (erros + teto de 67 warnings conhecidos), Vitest com relatório JUnit, build; audit de dependências não-bloqueante         |
| `db-tests`             | PostgreSQL descartável (PGlite/WASM, shim do Supabase): cadeia de migrations 0036/0037/0038, bateria Fase 30 (`scripts/test-fase30-homologacao.mjs`) e teste do script de restore |
| `postgres-concurrency` | Postgres 16 descartável (service container): compras simultâneas multi-conexão e disputa pela última unidade (`scripts/test-fase30-concorrencia.mjs`)                             |

Relatórios (ESLint, JUnit, log da Fase 30) sobem como artefatos da
execução (`ci-reports-verify`, `ci-reports-db`, retenção de 14 dias),
inclusive quando um job falha.

## Regras

- Nenhum job toca banco real, Supabase de produção ou NexaPDV: os
  bancos são descartáveis e o script de concorrência recusa rodar sem
  `CONFIRM_DISPOSABLE=descartavel`.
- O teto `--max-warnings=67` é um ratchet: warning novo quebra o CI.
  Os 67 conhecidos são todos `react-refresh/only-export-components`
  (só Fast Refresh em dev; inventário em `docs/FASE30-HOMOLOGACAO.md`).
  Ao corrigir warnings, baixe o teto; nunca suba para acomodar novo.
- CI verde no GitHub Actions só existe depois do push com o workflow
  no remoto e da primeira execução conferida na aba Actions — até lá,
  o estado honesto é "workflow local validado, execução remota
  pendente" (ver `docs/FASE30-HOMOLOGACAO.md`).
