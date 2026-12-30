# Backup e restore — runbook executável

Estado honesto (30/12/2026): **backup de produção com restore provado
ainda NÃO existe como evidência**. Estes scripts são o procedimento;
nenhum backup real foi executado por este pacote, e nenhum dado/segredo
mora aqui. Item correspondente no checklist `launch_readiness_items`
(migration 0035) nasce `pending`.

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
   NexaPDV). Aplicar `drizzle/migrations/0000`–`0035` em ordem **ou**
   restaurar o dump — são provas diferentes: migrations+seed sintético
   provam a cadeia de schema; só o dump prova o backup.
2. Restore do dump:

```sh
RESTORE_DATABASE_URL='postgres://...descartavel...' \
CONFIRM_RESTORE=descartavel scripts/backup/restore.sh /destino/arquivo.dump
```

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
