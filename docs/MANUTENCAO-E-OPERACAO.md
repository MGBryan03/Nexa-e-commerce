# Mercado Matos — manutenção, operação e recuperação

> Procedimentos para quem mantém o sistema. Estado em `101a57c` /
> migration `0033`. Nada aqui autoriza migration ou escrita em produção
> sem aprovação explícita do proprietário para aquele passo/lote, nem
> tocar o Supabase oficial do NexaPDV (produto separado).

## 1. Atualizar o código

1. Sincronizar o remoto antes de qualquer alteração (o proprietário e o
   Lovable também commitam). Nunca reescrever histórico publicado
   (force push/rebase de commit já enviado quebra o Lovable).
2. Alterar seguindo `AGENTS.md` (fonte única comercial, autorização no
   servidor/banco, honestidade de estado, sem inventar dado).
3. Rodar e registrar resultado real:
   `npx tsc --noEmit`, `bun run lint`, `bun run test`, `bun run build`.
4. Atualizar `roadmap.md` e o contrato em `docs/` no mesmo commit.
5. Push na `main`; quem revisa/testa confirma antes de publicar.

## 2. Migration de banco (procedimento obrigatório)

1. Escrever SQL novo em `drizzle/migrations/NNNN_descricao.sql`
   (próximo número livre; nunca editar migration já aplicada).
2. Provar em Postgres descartável: cadeia completa desde `0000`,
   rerun idempotente quando aplicável, checks do comportamento novo
   (RLS, grants, acesso cruzado, casos extremos).
3. Backup lógico do projeto do mercado **antes** de aplicar (ver §3).
4. Aplicar no projeto Supabase do Mercado Matos, em ordem, uma a uma.
5. Smoke de leitura: contagem de produtos/pedidos antes/depois, loja
   ativa, função nova presente, nenhum dado apagado.
6. Registrar no `roadmap.md`/contrato: número, prova descartável, smoke.

Migration destrutiva ou irreversível exige aprovação explícita separada.
Rollback preferido: reverter o app/desativar o recurso por flag ou
deploy, não reverter schema nem restaurar backup (restore perde pedidos
gravados depois do backup).

## 3. Backup e restauração

**Estado honesto**: backup automático e restore provado **não estão
comprovados** neste projeto. Não declare backup operacional sem
evidência datada.

Procedimento executável em [`scripts/backup/README.md`](../scripts/backup/README.md)
(`backup.sh` exige `DATABASE_URL`+`BACKUP_DEST_DIR` fora do repo, gera
dump `0600` + manifesto sha256; `restore.sh` só em descartável com
`CONFIRM_RESTORE=descartavel`). Nenhum backup real foi executado pelo
pacote que criou os scripts; prova de migrations+seed sintético não
substitui a prova do dump de produção. Item rastreado em
`launch_readiness_items` (migration `0035`, aplicada).

Procedimento até contratar/automatizar:

- Antes de migration/publicação: export lógico do banco (schema+dados)
  pelo painel/CLI do Supabase, guardar fora do provedor, com data e
  commit correspondente. Nunca guardar dump com dado de cliente em
  repositório, chat ou pasta pública.
- Teste de restauração: restaurar o dump num projeto/Postgres
  descartável, conferir contagens (produtos, pedidos, usuários) e
  subir o app apontado para ele em ambiente de homologação. Só depois
  disso o backup conta como provado; registrar data e resultado.
- Meta a contratar/decidir com o proprietário: backup automático com
  retenção, cópia externa criptografada, alerta de falha e prova de
  restore periódica. Custo é decisão do proprietário, com recomendação
  e valor antes de ativar.
- Storage (imagens): backup do banco não inclui arquivos; inventariar
  bucket e copiar objetos no mesmo ciclo.

## 4. Credenciais e segredos

- Segredo só no ambiente seguro do servidor/deploy e no cofre de
  credenciais. Nunca em chat, commit, `.env` versionado, log ou doc.
  `.env.example` lista nomes sem valores; `VITE_*` é público por
  definição (vai ao navegador).
- Chave publicável do Supabase pode ir ao navegador (RLS protege);
  `service_role`/`sb_secret` jamais. Banco/UI guardam no máximo o nome
  da referência (`secret_ref`) de segredo de provedor.
- Contas totais (desenvolvedor e proprietário): trocar senhas
  transitórias na publicação e ativar MFA TOTP nas duas; depois exigir
  AAL2 no servidor (`MFA_ENFORCEMENT=enforce` + rollout da `0035` em
  `enforce`, nessa ordem e só com MFA enrolado — antes disso `report`
  não trava ninguém). Cron de recorrência: `POST /api/cron/recorrencia`
  com `LOVABLE_CRON_SECRET`; agendador externo ainda não configurado. Funcionário revogado perde também admin
  legado/plataforma/loja (trigger da `0030`) — conferir após revogar.
- Rotação: suspeita de vazamento = revogar/rotacionar no provedor,
  atualizar o ambiente do servidor, invalidar sessões, registrar o
  incidente (§5). Não "testar" chave vazada em produção.
- Painel Supabase Auth a conferir na publicação: confirmação de e-mail,
  captcha, URLs de redirect, proteção de senha vazada, expiração JWT.

## 5. Incidente: resposta

1. **Conter**: desativar o recurso afetado (método de pagamento, módulo,
   campanha) pelo painel/flag; se for acesso indevido, revogar conta/
   sessão e rotacionar segredo suspeito.
2. **Preservar evidência**: horário, rota, conta, IDs de pedido, logs do
   servidor/Supabase sem dado sensível (usar `redactForLog`; nunca colar
   token/senha/PII em chamado).
3. **Avaliar impacto**: quais clientes/pedidos/dados; dinheiro envolvido
   só por registro real (pagamento/pedido), nunca estimativa.
4. **Corrigir** com teste que reproduz a falha; migration corretiva
   segue o §2. Não apagar dado real para "limpar" o problema.
5. **Comunicar** o proprietário com fato × desconhecido e, se houver
   dado pessoal envolvido, seguir o plano LGPD com validação jurídica
   (encarregado/prazos) — o sistema registra solicitações em
   `privacy_requests`, mas conformidade legal não é automática.
6. **Registrar** no contrato/auditoria em `docs/` e no `roadmap.md`.

Monitoramento: `/healthz` responde liveness para monitor externo
(contratar/configurar e provar alerta). Erro de aplicação deve ser
registrado sem dado sensível; alerta operacional sem evidência de
disparo não conta como monitorado.

## 6. Reverter alteração

- **App**: redeploy do commit anterior conhecido-bom; conferir home,
  catálogo, checkout e `/admin` após reverter.
- **Recurso**: desativar pelo painel (método de pagamento, promoção,
  campanha, módulo) antes de pensar em schema.
- **Banco**: migration nova corretiva (forward-fix) é o caminho normal.
  Restore de backup só com decisão do proprietário ciente da perda de
  pedidos posteriores ao backup.
- **Preço/promoção errada**: corrigir o cadastro e tratar pedidos já
  criados pelo fluxo do pedido (snapshot preserva o que foi vendido);
  nunca reescrever total de pedido gravado em silêncio.

## 7. Problemas frequentes

| Sintoma                                  | Causa provável                                           | Ação                                                                  |
| ---------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------- |
| Checkout pede "estoque a confirmar"      | Produto sem saldo informado + política `confirm`         | Cliente confirma item a item, ou estoquista informa saldo real        |
| Método de pagamento sumiu do checkout    | Desativado em `payment_methods_config`                   | Financeiro/proprietário reativa no painel; servidor recusa desativado |
| Funcionário recebe erro de permissão     | Cargo sem a permissão ou policy ainda exige admin legado | Proprietário ajusta cargo; não afrouxar RLS                           |
| Pedido "conflito de versão" na separação | Outra pessoa alterou o pedido                            | Recarregar a tela e conferir o estado atual                           |
| Preço mudou no checkout                  | Catálogo atualizado com carrinho aberto                  | Cliente reconfirma o novo preço; pedido não é criado antes            |
| Push não chega                           | Sem VAPID/envio desativado                               | Esperado hoje; ativar exige chaves + homologação em aparelho          |
| Recorrência não disparou sozinha         | `pg_cron` ausente                                        | Scheduler manual no painel ou disparo externo autenticado             |
| Campanha não enviou e-mail/WhatsApp      | Canal externo sem provedor                               | Esperado; fica in-app/fila até contratar provedor oficial             |
| Assistente diz "determinístico"          | Sem provedor de IA                                       | Esperado; recomendações são do catálogo real, sem IA                  |
| Foto de produto ausente                  | Sem imagem autorizada cadastrada                         | Cadastrar na Central de Mídia; fallback neutro é o correto            |
| Sitemap/canonical sem domínio            | `VITE_SITE_URL` vazio                                    | Configurar domínio final no deploy antes de divulgar                  |
| Lista compartilhada não abre             | Token revogado/rotacionado ou lista arquivada            | Gerar novo link; link antigo morre de propósito                       |

## 8. LGPD e retenção (operacional)

- Solicitações de acesso/correção/exportação/exclusão/revogação entram
  em `privacy_requests` (assistidas, com prazo e registro); exportação
  do cliente é `export_my_data()` curada (sem hash/nota interna/custo).
- Consentimento de marketing é por canal, opt-out imediato;
  `consent_events` é append-only. Transacional é separado.
- Retenção configurável em `retention_settings`;
  `purge_expired_data` roda em dry-run e nunca apaga pedidos — expurgo
  real exige decisão e validação das obrigações comerciais/fiscais.
- Política de privacidade/termos no site são rascunho para validação
  jurídica e aprovação do estabelecimento; não afirmar conformidade
  automática.

## 9. Checklist antes de publicar (pendências conhecidas)

- [ ] Trocar senhas transitórias e ativar MFA nas duas contas totais;
      depois exigir AAL2 no servidor.
- [ ] Domínio final + `VITE_SITE_URL`; conferir sitemap/canonical.
- [ ] Backup automático com restore provado e evidência datada.
- [ ] Monitor de uptime sobre `/healthz` com alerta provado.
- [ ] Painel Supabase Auth conferido (e-mail, captcha, redirects,
      senha vazada, JWT).
- [ ] Validação jurídica LGPD/termos e encarregado definido.
- [ ] Homologação em aparelho real Android/iOS (instalação PWA,
      offline, checkout, impressão/WhatsApp quando aplicável).
- [ ] Decidir provedores (pagamento online, ERP, IA, push, e-mail/
      WhatsApp) ou publicar explicitamente sem eles.
- [ ] Auditoria de dependências com rede (`bun audit` retornou 403 na
      Fase 38 — nenhuma vulnerabilidade confirmada nem descartada).
