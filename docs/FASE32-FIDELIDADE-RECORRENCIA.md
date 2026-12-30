# Fase 32 — Fidelidade e recorrências

Contrato da frente **admin/docs** (painel `LoyaltyPanel`, server functions
`src/lib/loyalty-admin.functions.ts`, schemas strict em
`src/lib/loyalty-admin-schemas.ts`). Migration/core/cliente/checkout são de
outro agente; este documento fixa o contrato que o painel consome — se o
schema real divergir, atualize aqui e no painel na mesma entrega
(divergência não documentada é defeito).

## Contrato de banco esperado

| Objeto                                                 | Acesso                                       | Uso no painel                                          |
| ------------------------------------------------------ | -------------------------------------------- | ------------------------------------------------------ |
| `loyalty_settings` (singleton, 1 linha)                | CRUD admin, RLS `has_role(admin)`            | Regras de acúmulo/resgate/validade                     |
| `loyalty_tiers`                                        | CRUD admin                                   | Níveis Bronze/Prata/Ouro/Diamante                      |
| `loyalty_rewards`                                      | CRUD admin                                   | Recompensas resgatáveis                                |
| `loyalty_campaigns`                                    | CRUD admin                                   | Campanhas de pontos                                    |
| `subscriptions`                                        | leitura admin (cliente gerencia as próprias) | Recorrências                                           |
| `subscription_occurrences`                             | leitura admin                                | Propostas geradas                                      |
| `order_loyalty_redemptions`                            | leitura admin                                | Trilha de resgates em pedidos                          |
| `loyalty_admin_report()` / `recurrence_admin_report()` | RPC leitura admin                            | Relatórios reais                                       |
| `process_due_subscriptions()`                          | RPC `service_role`                           | Scheduler (manual pelo painel; pg_cron quando existir) |

Colunas consumidas/escritas pelo painel (escrita só nestas; leitura tolera
colunas extras):

- `loyalty_settings`: `id`, `enabled`, `points_per_real`,
  `points_per_real_redeemed`, `min_redeem_points`,
  `max_redeem_share_of_order` (fração 0–1, como `src/config/loyalty.ts`),
  `expiration_months`, `redemption_enabled`, `updated_at`. Singleton: o
  painel atualiza a linha existente e só insere se ainda não houver linha;
  a unicidade é garantida no banco.
- `loyalty_tiers`: `id`, `name`, `min_points` (limiar de pontos
  acumulados), `sort_order`, `active`, `benefit_description` (nullable).
- `loyalty_rewards`: `id`, `name`, `description`, `points_cost`,
  `reward_type` (`discount`/`free_shipping`/`product`/`custom`),
  `discount_cents` (só `discount`), `product_id` (só `product`, texto),
  `usage_limit_total`, `sort_order`, `active`, `starts_at`, `ends_at`.
- `loyalty_campaigns`: `id`, `name`, `description`, `campaign_type`
  (`points_multiplier`/`bonus_points`), `multiplier` (só multiplicadora,
  > 1), `bonus_points` (só bônus), `min_subtotal_cents`, `active`,
  > `starts_at`, `ends_at`.
- `subscriptions`: colunas legadas (`user_id`, `product_id`, `quantity`,
  `frequency_days`, `next_date`, `status` active/paused/cancelled).
- `subscription_occurrences`: `id`, `subscription_id`, `user_id`,
  `scheduled_for`, `status`
  (proposed/accepted/skipped/cancelled/expired/converted), `order_id`.
- `order_loyalty_redemptions`: `id`, `order_id`, `user_id`, `reward_id`,
  `points_redeemed`, `discount_cents`, `status`
  (reserved/confirmed/released/cancelled).

Dinheiro sempre em centavos inteiros (`*_cents`). Relatórios são objetos
JSON de escalares: o painel exibe as chaves retornadas (rótulos conhecidos
traduzidos, `*_cents` em R$) e nunca estima número que a RPC não deu; sem
RPC, o card diz indisponível.

## Autorização

Toda server function: `requireSupabaseAuth` + `has_role(admin)` no servidor
(padrão `admin.functions.ts`), entradas Zod `.strict()`, RLS reforça.
Módulo `fidelidade-recorrencias` exige `customers.view` para abrir
(registry `admin-modules.ts`); esconder módulo é só navegação.

**Única exceção de service role:** `runSubscriptionScheduler`. Como
`process_due_subscriptions()` é `service_role`, a função primeiro exige
admin + RBAC `customers.edit` e só então chama a RPC via `supabaseAdmin`.
Nenhuma outra função do painel usa service role; CRUD e leituras rodam sob
RLS como o admin.

## Integridade (o que o painel nunca faz)

- Saldo não é editável: pontos nascem/morrem no motor do pedido (triggers/
  RPCs do core), com um crédito por pedido e saldo nunca negativo. O painel
  só configura regras e lê a trilha (`order_loyalty_redemptions`).
- Nível não promete benefício: Bronze–Diamante é limiar de pontos
  acumulados. `benefit_description` vazio = só classificação; preenchido,
  tem de ser benefício operacional que a loja cumpre — desconto/benefício
  fictício é proibido (o formulário avisa).
- Recompensa/campanha fora da janela ou inativa não vale; tipo e campo
  andam juntos (desconto exige `discount_cents`, produto exige
  `product_id`, multiplicadora exige `multiplier` > 1, bônus exige
  `bonus_points`) — validado no schema e, por contrato, nos CHECKs do
  banco.
- Excluir registro em uso é bloqueado pelo banco (FK): o painel orienta
  desativar em vez de excluir, preservando a trilha de resgates.
- Regra nova não reescreve passado: mudar acúmulo/validade vale daí em
  diante conforme o core; o painel não recalcula saldo de ninguém.

## Recorrência, propostas e cancelamento

- Recorrência é do cliente: ele cria, pausa, retoma e cancela na conta
  dele. O painel só lê. **Cancelada é definitivo** (não reativa; cria-se
  outra), e cancelar não apaga propostas/pedidos já gerados.
- Vencimento gera **proposta** (`subscription_occurrences` proposed), não
  pedido: só vira pedido se o cliente confirmar, com preço/estoque atuais
  revalidados no fechamento. Proposta sem resposta expira; pular/cancelar
  a proposta não cancela a recorrência (quem cancela a recorrência é o
  cliente).
- **Sem cobrança automática, nunca:** não há cartão salvo nem débito
  recorrente neste módulo. Pagamento é o do pedido confirmado pelo cliente,
  nas formas já existentes da loja.

## Scheduler

- `process_due_subscriptions()` gera as propostas vencidas de forma
  idempotente no banco (repetir não duplica proposta).
- O agendamento `pg_cron` é exception-safe e **pode estar desativado** em
  ambiente sem `pg_cron`. O painel nunca presume: só afirma ativo/inativo
  se `recurrence_admin_report()` informar (`scheduler_enabled`/
  `pg_cron_active`/`scheduler_status`); sem essa informação, mostra
  "não confirmado" e oferece **Executar agora**, exibindo o resultado real
  retornado pela RPC (contadores) e o horário da execução manual.
- Falha da execução manual mostra o erro real do servidor; nada é marcado
  como processado sem retorno do banco.
- Endpoint externo pronto: `POST /api/cron/recorrencia` autenticado pelo
  `cron-auth` existente (`LOVABLE_CRON_SECRET`; sem secret = 500, token
  inválido = 401, método errado = 405), chamando
  `process_due_subscriptions` via service_role e respondendo só
  contagens (sem PII). O **agendador externo não está configurado** e
  `pg_cron` segue ausente: nada roda sozinho até um scheduler ser
  apontado com o secret.

## Estado

Estado atual: cadeia `0000`–`0034` aplicada, `main` `e7c7132` na
auditoria final (30/12/2026); `0035` escrita e não aplicada. Entregue
originalmente sobre `main` 18d9ed9. Migration `0023` provada em Postgres
descartável (cadeia 0000→0023, earn pending→confirmed, resgate FIFO,
reversão com dívida, proposta idempotente) e **aplicada** no projeto
`gslydyfzyzukxkpjzhxx` com smoke real (210 produtos, settings ativa,
resgate ligado, 4 tiers inativos, RPCs presentes). pg_cron não está
instalado no projeto: `scheduler_status` =
`pg_cron_unavailable_manual_or_external` — disparo manual pelo painel
ou cron externo chamando a RPC; nenhuma proposta é gerada sozinha até
isso ser configurado. Sem cobrança automática.
