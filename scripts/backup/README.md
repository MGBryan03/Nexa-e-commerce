# Backup e restore — runbook executável

Estado honesto (30/12/2026): **backup de produção com restore provado
ainda NÃO existe como evidência**. Estes scripts são o procedimento;
nenhum backup real foi executado por este pacote, e nenhum dado/segredo
mora aqui. Item correspondente no checklist `launch_readiness_items`
(migration 0035) nasce `pending`.

## Dependências

- `bash`, `sha256sum` (coreutils) e `stat` — manifesto/hash/tamanho.
- `pg_dump` (backup) e `pg_restore` (restore) do cliente PostgreSQL em
  versão **maior ou igual** à do servidor Supabase (`pg_dump --version`
  × versão do projeto): cliente mais velho pode recusar o dump ou gerar
  arquivo que o restore não lê. Sem cliente compatível, não há backup
  provado — instalar o cliente é pré-requisito, não detalhe.
- Nenhuma dependência de `jq`/rede nos scripts; a URL só vai no ambiente.

## Backup (manual, com autorização do dono)

Requer `pg_dump` compatível com a versão do Postgres do Supabase e a
connection string direta (Session pooler/direta) **só no ambiente**:

```sh
DATABASE_URL='postgres://...' BACKUP_DEST_DIR=/destino/fora/do/repo \
  scripts/backup/backup.sh
```

- Recusa destino dentro do repositório; arquivo `0600`, manifesto com
  `sha256`/bytes/data (sem URL, sem segredo).
- Guardar cópia cifrada fora da máquina/hosting (ex.: cofre/armazenamento
  do dono). Retenção sugerida a decidir com o dono: diário 7d, semanal
  4s, mensal 6m — decisão pendente, não é política vigente.
- Nunca commitar `.dump`, manifesto com dado real ou a URL.

## Prova de restore (descartável)

1. Criar projeto/banco Postgres descartável (nunca o oficial, nunca o
   NexaPDV). Aplicar `drizzle/migrations/0000`–`0036` em ordem **ou**
   restaurar o dump — são provas diferentes: migrations+seed sintético
   provam a cadeia de schema; só o dump prova o backup.
2. Restore do dump (manifesto `<arquivo>.manifest.json` ao lado do dump
   é **obrigatório**: sem ele, ou com sha256/tamanho divergente, o
   script recusa antes de tocar no banco; falha do `pg_restore` nunca
   é suprimida — `--exit-on-error` e exit code próprio):

```sh
RESTORE_DATABASE_URL='postgres://...descartavel...' \
CONFIRM_RESTORE=descartavel scripts/backup/restore.sh /destino/arquivo.dump
echo "exit=$?"  # 0 ok · 2 uso/config · 3 manifesto/hash · 4 pg_restore falhou
```

   Teste do script sem banco (pg_restore falso): `scripts/backup/restore.test.sh`.

3. Validar no descartável: contagens por tabela-chave (stores, products,
   orders, payment_methods_config), RLS ativa, RPCs críticas presentes
   (`place_order`, `process_due_subscriptions`, `has_role`), login de
   teste e uma leitura de catálogo. Registrar data, arquivo, sha256 e
   resultado no checklist de lançamento (`evidence_note`).
4. Apagar o descartável ao terminar.

Evidência de migrations+seed sintético **não** substitui a prova do
backup de produção; as duas ficam registradas separadamente.

## Incidente

Parar escrita (manutenção), preservar o estado atual (dump antes de
qualquer restore), restaurar só com autorização do dono, reconciliar
pedidos posteriores ao backup manualmente. Restore perde o que foi
escrito depois do backup — por isso backup frequente + prova mensal.
