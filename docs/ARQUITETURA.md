# Mercado Matos — arquitetura e documentação técnica

> Estado documentado: commit `e7c7132` (auditoria final de homologação,
> migration `0034` aplicada; `0035` aplicada). Este documento descreve **o que está implementado**,
> não o que está planejado. Contratos detalhados por fase estão nos
> arquivos `docs/FASE*.md` e nas auditorias; em caso de divergência, o
> código e as migrations aplicadas vencem este texto — e este texto deve
> ser corrigido no mesmo commit.

## 1. O que o produto é (e o que não é)

- Site/catálogo de compras online de **um único mercado: Mercado Matos**
  (identidade vermelha, logo/nome Matos). Decisão de 29/12/2026:
  `docs/AJUSTE-MERCADO-MATOS-LOJA-UNICA.md`.
- **Não é white-label nem SaaS multi-empresa operante.** Existe estrutura
  SaaS aditiva (Fase 39, migrations `0031`/`0032`, painel superadmin),
  mas o isolamento por tenant **não está ativado**: consultas, cache e
  autorização de domínio ainda são single-store. Ver
  `docs/AUDITORIA-FASE39-POS-IMPLEMENTACAO.md` (23 vazamentos de domínio
  global restantes). Outro mercado = cópia do código em deploy/banco
  próprios, até decisão e aprovação separadas por etapa.
- Acessos totais e iguais (migration `0028`): Miguel (desenvolvedor) e
  Mercado Matos (proprietário/super admin).
- Catálogo real migrado: 210 produtos ativos, estoque desconhecido
  (`stock IS NULL`) com política `confirm` — checkout exige confirmação
  explícita de "estoque a confirmar" por item.

### Implementado tecnicamente × ativado comercialmente

| Recurso                                     | Código                                          | Ativação                                      |
| ------------------------------------------- | ----------------------------------------------- | --------------------------------------------- |
| Vitrine, busca, carrinho, checkout, pedidos | Sim                                             | Depende de publicação/hosting e domínio final |
| Pagamento presencial (na entrega/retirada)  | Sim, controlado por `payment_methods_config`    | Métodos habilitados no painel                 |
| Pagamento online (Pix/cartão)               | Estrutura/adaptadores, **desativado**           | Sem provedor escolhido/contratado             |
| Integração ERP/PDV (SIP/NexaPDV)            | Contratos, fila inbox/outbox, adaptadores       | **Não conectado**                             |
| Assistente de compras                       | Recomendações **determinísticas** identificadas | Sem provedor de IA configurado                |
| Push (PWA)                                  | Inscrição voluntária por tópico/dispositivo     | Envio desativado sem VAPID                    |
| E-mail/WhatsApp Business/push de CRM        | Outbox/consentimento/dedupe                     | Canais externos desativados sem provedor      |
| Recorrência/fidelidade                      | Regras, propostas, scheduler manual + endpoint cron | `pg_cron` ausente; agendador externo não configurado |
| SaaS multitenant                            | Estrutura + superadmin                          | Operação multi-empresa **não ativada**        |
| Backup automático/monitoramento             | `/healthz`, procedimentos                       | Sem evidência de backup/restore provado       |

Nada da coluna "ativação" deve ser anunciado ao cliente como funcionando
antes da homologação correspondente.

## 2. Tecnologias

Versões declaradas em `package.json` (conferir lá antes de citar):

- **TanStack Start** (SSR) + **TanStack Router** (rotas por arquivo) +
  **TanStack Query**; **React 19**; **TypeScript**; **Vite 8** com
  `@lovable.dev/vite-tanstack-config` (inclui Nitro, alvo Cloudflare
  Workers por padrão — ver `vite.config.ts`, não duplicar plugins).
- **Tailwind CSS 4** + componentes Radix/shadcn em `src/components/ui`;
  **Recharts** (BI); **Zod** (schemas de entrada); **react-hook-form**.
- **Supabase** (Postgres + Auth + Storage + RLS) via
  `@supabase/supabase-js`; tipos gerados em
  `src/integrations/supabase/types.ts`. Drizzle **não** roda em runtime:
  `drizzle/migrations/` só guarda o SQL aplicado.
- **Vitest** + Testing Library (90 arquivos de teste na auditoria de
  regressão); **ESLint** + **Prettier**.
- Gerenciador: bun (`bun.lock`) ou npm; scripts em `package.json`.

## 3. Arquitetura

```mermaid
flowchart TB
  subgraph Cliente["Navegador / PWA"]
    UI["React + TanStack Router<br/>rotas em src/routes"]
    SW["Service worker public/sw.js<br/>só assets públicos"]
    LS["localStorage<br/>carrinho visitante, listas, despensa"]
  end
  subgraph Servidor["TanStack Start (SSR, Workers)"]
    SSR["src/server.ts<br/>headers, sitemap, robots,<br/>manifest, /healthz"]
    SF["Server functions src/lib/*.functions.ts<br/>auth + permissão + Zod"]
    CORE["Núcleos puros src/lib/*-core.ts<br/>regras testáveis sem React/banco"]
  end
  subgraph Supabase["Supabase (projeto do Mercado Matos)"]
    AUTH["Auth (sessão, MFA TOTP)"]
    DB[("Postgres + RLS<br/>RPCs SECURITY DEFINER<br/>triggers de regra comercial")]
    ST["Storage<br/>imagens de produto/mídia"]
  end
  EXT["Provedores externos<br/>(pagamento, ERP, IA, push, e-mail)<br/>NENHUM conectado hoje"]
  UI --> SSR
  UI --> SF
  SF --> CORE
  SF --> DB
  UI -->|"leitura pública / dados do dono (RLS)"| DB
  UI --> AUTH
  UI --> ST
  SW -.-> UI
  LS -.-> UI
  SF -.->|"adaptadores desativados"| EXT
```

Princípios que o código segue (detalhe em `AGENTS.md`):

1. **Fonte única comercial**: produto/preço/estoque/promoção vêm do banco.
   Loader raiz leve (`getCatalogLight`: categorias + destaques até 48 +
   entrega + marca + contagens); categoria/busca/ofertas paginam no
   servidor; carrinho/favoritos/listas/despensa/receitas/assistente
   hidratam por IDs (`getProductsByIds`) num cache único
   (`useCatalog()`/`byId`). Não há lista estática de produtos em `src/`.
2. **Navegador nunca decide dinheiro**: totais, desconto, frete, estoque
   e slot são recalculados no servidor/banco. Cliente não envia preço,
   desconto nem total aceito.
3. **Autorização no servidor e no banco**, nunca só esconder botão:
   server function exige sessão + permissão granular; RLS/RPC impõem de
   novo. Service role só depois da checagem, onde o módulo precisa.
4. **Honestidade de estado**: recurso sem provedor/migration/aparelho
   validado aparece desativado com motivo, nunca simulado como real.
5. **Dinheiro em centavos inteiros** (e peso em gramas) no servidor;
   exibição em BRL.

## 4. Estrutura de diretórios

```text
src/
  routes/          rotas por arquivo (TanStack Router) + __root.tsx
  components/      UI da loja; admin/ painéis; account/ conta; courier/
                   entregador; ui/ primitivos Radix/shadcn
  lib/             *-core.ts regras puras; *.functions.ts server
                   functions; *-schemas.ts Zod; cart/auth/pantry/lists
                   providers e hooks; *.test.ts testes
  config/          store.ts (marca/contato), loyalty.ts (regras)
  data/            receitas e complementos (conteúdo, não catálogo)
  integrations/    supabase/ clientes e tipos gerados; lovable/
  types/           domain.ts (tipos de domínio reexportados)
  server.ts        entrada SSR: headers de segurança, /sitemap.xml,
                   /robots.txt, /manifest.webmanifest, /healthz
  router.tsx, start.ts, routeTree.gen.ts (gerado — não editar à mão)
public/            sw.js, offline.html, favicon, robots.txt estático
drizzle/
  migrations/      SQL aplicado 0000–0033 (histórico deste backend)
  source-migrations/ SQL de cópia anterior, só referência — nunca replay
docs/              contratos por fase, auditorias e esta documentação
roadmap.md         histórico por fase + estado atual no topo
AGENTS.md          regras obrigatórias para quem altera o código
```

## 5. Rotas

Rotas de página (`src/routes/`, 18 arquivos de rota + raiz):

| Rota                            | Função                                    | Acesso                   |
| ------------------------------- | ----------------------------------------- | ------------------------ |
| `/`                             | Home, destaques, categorias               | Público                  |
| `/categoria/$slug`              | Categoria paginada (SSR)                  | Público                  |
| `/ofertas`                      | Ofertas paginadas (SSR)                   | Público                  |
| `/produto/$slug`                | Produto, variações, peso                  | Público                  |
| `/receitas/`, `/receitas/$slug` | Receitas e lista de ingredientes          | Público                  |
| `/assistente`                   | Assistente de compras determinístico      | Público                  |
| `/carrinho`                     | Carrinho e checkout em etapas             | Público/convidado        |
| `/favoritos`, `/listas`         | Favoritos e listas (visitante + conta)    | Público/conta            |
| `/lista/$token`                 | Lista compartilhada (token, sem PII)      | Link                     |
| `/minha-despensa`               | Despensa (visitante + conta)              | Público/conta            |
| `/conta`                        | Perfil, endereços, segurança/LGPD, push   | Conta                    |
| `/meus-pedidos`                 | Pedidos, linha do tempo, ações do cliente | Conta/convidado c/ token |
| `/reset-password`               | Recuperação de senha                      | Link de e-mail           |
| `/sobre`                        | Institucional                             | Público                  |
| `/admin`                        | Painel administrativo (`?modulo=`)        | Equipe c/ permissão      |
| `/entregador`                   | Fila do entregador                        | Entregador ativo         |

Endpoints servidos por `src/server.ts`: `/sitemap.xml` (dinâmico,
`lastmod` real, ETag/304), `/robots.txt` (dinâmico, disallows privados),
`/manifest.webmanifest` (PWA, marca da loja), `/healthz` (liveness).
Páginas privadas/admin/checkout/conta têm `noindex`.

Módulos do `/admin` (registro em `src/lib/admin-modules.ts`): Visão
geral, Pedidos, Produtos, Departamentos e categorias, Estoque, Clientes
(CRM/atendimento), Promoções, Entregas (logística), Financeiro
(pagamentos/conciliação), Fidelidade e recorrências, Mídia,
Notificações, Relatórios (BI + insights do assistente), Integrações,
Funcionários e permissões, Logs e auditoria, SaaS (superadmin),
Configurações. Módulo sem permissão/recurso fica visível-desativado com
motivo, nunca com tela falsa.

## 6. Módulos e componentes principais

Padrão por domínio em `src/lib/`: `*-core.ts` (regra pura testável),
`*-schemas.ts` (Zod estrito), `*.functions.ts` (server functions),
painel em `src/components/admin/` quando aplicável.

| Domínio                | Arquivos                                         | Contrato                      |
| ---------------------- | ------------------------------------------------ | ----------------------------- |
| Catálogo/busca         | `catalog*`, `catalog-search`, `search.functions` | FASE19, FASE37                |
| Carrinho/checkout      | `cart*`, `checkout*`, `order-message`            | FASE23                        |
| Estoque/reservas       | `stock*`                                         | FASE20                        |
| Promoções/cupons       | `promo*`, `promo-ui`                             | FASE22                        |
| Pagamentos/conciliação | `payment*`                                       | FASE24                        |
| Pedidos/separação      | `order-ops*`, `orders.functions`, `my-orders*`   | FASE25, FASE26                |
| Logística/entregador   | `logistics*`, `delivery`, `shipping`, `courier/` | FASE27                        |
| RBAC/funcionários      | `rbac*`                                          | FASE29                        |
| Favoritos/listas       | `lists*`                                         | FASE30                        |
| Despensa               | `pantry*`                                        | FASE31                        |
| Fidelidade/recorrência | `loyalty*`, `recurrence`, `config/loyalty.ts`    | FASE32                        |
| CRM/atendimento        | `crm*`                                           | FASE33                        |
| Assistente             | `assistant*`                                     | FASE34                        |
| PWA/push               | `pwa*`, `push`, `PwaManager`, `public/sw.js`     | FASE35                        |
| BI/relatórios          | `bi*`                                            | FASE36                        |
| SEO/performance        | `seo`, `catalog-cache`, `pagination`             | FASE37                        |
| Segurança/LGPD         | `security-core`, `account/SecurityPrivacy`       | FASE38                        |
| SaaS (estrutura)       | `saas*`, `SaasPanel`                             | FASE39 + auditoria            |
| Mídia                  | `media*`, `MediaCenter`                          | FASE18                        |
| Integração ERP/PDV     | `integration*`                                   | FASE21, SINCRONIZACAO-NEXAPDV |
| Conta/auth             | `auth.tsx`, `account.ts`, `account/`             | FASE38                        |

## 7. Banco de dados

- 35 migrations aplicadas neste backend: `drizzle/migrations/0000`–`0034`
  (a `0035_correcoes_pre_lancamento.sql` está aplicada:
  rollout MFA/senha em `report`, `account_security_flags`,
  `launch_readiness_items`, gate AAL2 só em `enforce`, SaaS Etapa 1a com
  backfill/fence da loja única nas 19 tabelas comerciais)
  (lista completa no diretório; cada arquivo é o registro do que foi
  aplicado, em ordem). `drizzle/source-migrations/` é referência de
  cópia anterior e **nunca** deve ser reaplicado.
- 108 tabelas criadas ao longo das migrations (contagem por
  `CREATE TABLE` nos arquivos; o estado vivo se confere no banco).
  Agrupadas:
  - **Catálogo**: `products`, `product_variants`, `categories`,
    `product_costs` (custo privado), `media_assets`, `media_links`.
  - **Conta**: `profiles`, `addresses`, `user_roles`.
  - **Carrinho/pedidos**: `cart_items`, `abandoned_carts`, `orders`,
    `order_items`, `order_events`, `order_internal_notes`,
    `order_item_picking`, `order_substitutions`,
    `order_cancellation_requests`, `order_customer_info_requests`,
    `order_reviews`, `checkout_attempts`.
  - **Entrega**: `delivery_settings`, `delivery_slots`,
    `delivery_zones`, `delivery_closures`, `couriers`,
    `delivery_assignments`, `delivery_events`.
  - **Estoque**: `stock_settings`, `inventory_balances`,
    `stock_movements`, `stock_lots`, `stock_reservations`,
    `stock_reservation_items`, `inventory_counts`,
    `inventory_count_items`.
  - **Promoções**: `promotions`, `promotion_targets`,
    `promotion_redemptions`, `order_promotions`, `promotion_banners`,
    `promotion_showcases`.
  - **Pagamentos**: `payment_methods_config`,
    `payment_provider_configs`, `payment_transactions`,
    `payment_events`, `payment_refunds`, `payment_audit_log`,
    `reconciliation_entries`.
  - **Fidelidade/recorrência**: `loyalty_settings`, `loyalty_tiers`,
    `loyalty_rewards`, `loyalty_campaigns`, `loyalty_transactions`,
    `loyalty_point_allocations`, `order_loyalty_redemptions`,
    `subscriptions`, `subscription_items`, `subscription_events`,
    `subscription_occurrences`.
  - **Favoritos/listas/despensa**: `favorite_products`,
    `shopping_lists`, `shopping_list_items`, `pantry_items`,
    `pantry_events`, `pantry_preferences`, `pantry_order_imports`.
  - **CRM/atendimento**: `crm_customer_profiles`, `crm_segments`,
    `crm_campaigns`, `crm_deliveries`, `support_tickets`,
    `support_messages`, `notifications`, `notification_preferences`,
    `notification_provider_settings`, `push_subscriptions`.
  - **Busca/assistente**: `search_terms`, `search_synonyms`,
    `assistant_settings`, `assistant_usage_events`.
  - **RBAC**: `rbac_roles`, `rbac_permissions`,
    `rbac_role_permissions`, `employee_access`, `employee_invites`,
    `rbac_audit_log`.
  - **Integração**: `integration_connections`,
    `integration_entity_links`, `integration_inbox`,
    `integration_outbox`, `integration_logs`,
    `integration_reconciliation_runs`,
    `integration_reconciliation_divergences`.
  - **Plataforma/SaaS (estrutura, não operante multi-empresa)**:
    `stores`, `store_members`, `platform_admins`, `saas_plans`,
    `tenant_subscriptions`, `tenant_domains`,
    `tenant_feature_overrides`, `tenant_onboarding`,
    `tenant_usage_snapshots`, `support_access_grants`,
    `platform_audit_log`.
  - **LGPD**: `privacy_requests`, `consent_events`,
    `retention_settings`.

```mermaid
erDiagram
  categories ||--o{ products : "agrupa"
  products ||--o{ product_variants : "variações"
  products ||--o| product_costs : "custo privado"
  products ||--o{ order_items : "snapshot na venda"
  orders ||--|{ order_items : "itens"
  orders ||--o{ order_events : "histórico imutável"
  orders ||--o{ order_promotions : "regras aplicadas"
  orders ||--o{ payment_transactions : "pagamentos"
  orders ||--o{ delivery_assignments : "atribuições"
  couriers ||--o{ delivery_assignments : "entrega"
  profiles ||--o{ addresses : "endereços"
  profiles ||--o{ orders : "cliente (ou convidado)"
  profiles ||--o{ favorite_products : "favoritos"
  profiles ||--o{ shopping_lists : "listas"
  shopping_lists ||--|{ shopping_list_items : "itens"
  profiles ||--o{ pantry_items : "despensa"
  profiles ||--o{ subscriptions : "recorrências"
  profiles ||--o{ loyalty_transactions : "pontos"
  products ||--o{ stock_movements : "livro de estoque"
  products ||--o{ stock_reservations : "reservas"
  rbac_roles ||--o{ rbac_role_permissions : "matriz"
  employee_access }o--|| rbac_roles : "cargo"
  stores ||--o{ store_members : "membros (interno)"
```

## 8. Server functions e RPCs

- Server functions TanStack (`createServerFn`) nos módulos
  `src/lib/*.functions.ts`: `admin`, `assistant`, `bi`, `catalog`,
  `checkout`, `crm`, `integration`, `logistics`, `loyalty-admin`,
  `media`, `my-orders`, `order-ops`, `orders`, `payment`, `promo`,
  `rbac`, `saas`, `search`, `stock`. Entrada validada com Zod estrito
  (campo desconhecido removido/recusado conforme o schema); erro de
  banco vira mensagem genérica em PT, sem vazar detalhe interno.
- RPCs Postgres chamadas pelo app incluem, entre outras:
  `search_products`, `catalog_facets`, `catalog_category_counts`,
  `best_sellers`, `popular_search_terms`, `record_search_term`,
  `slot_availability`, `checkout_rate_limit`, `abandoned_cart_upsert`,
  `abandoned_cart_recover`, `guest_order_lookup`, `guest_my_order_get`,
  `my_orders_list`, `my_orders_get`, `request_refund`,
  `manual_confirm_presencial`, `admin_transition_order`,
  `admin_update_picking`, `admin_request_substitution`,
  `admin_decide_substitution`, `admin_assign_order`,
  `admin_upsert_courier`, `admin_set_delivery_proof_code`,
  `courier_my_deliveries`, `courier_start_delivery`,
  `courier_confirm_delivery`, `courier_report_occurrence`,
  `get_shared_list`, `import_delivered_order_to_pantry`,
  `pantry_apply_change`, `my_loyalty_balance`,
  `confirm_subscription_occurrence`, `skip_subscription_occurrence`,
  `process_due_subscriptions`, `crm_segment_preview`,
  `crm_customers_admin`, `crm_enqueue_campaign`, `crm_cancel_campaign`,
  `crm_set_marketing_consent`, `support_create_ticket`,
  `support_reply_ticket`, `support_admin_update`, `bi_report`,
  `media_usage`, `start_integration_reconciliation`, `has_role`,
  `is_platform_admin`, `export_my_data`, `export_tenant_metadata`,
  `tenant_usage_counts`, `assert_tenant_limit`,
  `platform_create_support_grant`, `platform_revoke_support_grant`,
  `platform_set_tenant_status`, `admin_create_role`,
  `admin_set_role_permission`.
  A lista viva e as assinaturas estão nas migrations e em
  `src/integrations/supabase/types.ts` — não copie assinatura daqui.
- Criação de pedido: só `placeOrder` → função de banco `place_order`
  (service role), que recalcula preço/estoque/frete/slot atomicamente e
  deduplica por chave de idempotência. Variantes de promo/fidelidade
  (`place_order_promo`, `place_order_loyalty`) seguem o mesmo princípio.

## 9. Autenticação, autorização e RLS

- **Auth**: Supabase Auth (e-mail/senha, recuperação por e-mail, login
  externo quando configurado no provedor). Sessão única via
  `AuthProvider` (`src/lib/auth.tsx`). Senha mínima 10 com letras e
  números; aceite de termos/privacidade versionado no cadastro; MFA
  TOTP e revogação de outras sessões em Minha conta → Segurança e
  dados. Conta com fator verificado em `aal1` (senha ou Google) é
  bloqueada em `/admin` e na conta até `challengeAndVerify` elevar para
  `aal2`; troca de senha logado exige a atual, segue a política e revoga
  as outras sessões. Enforcement AAL2 no servidor existe atrás de flag
  (`MFA_ENFORCEMENT=off|report|enforce`, padrão `report`, em
  `assertPermission`/`assertPlatformAdmin`; gate equivalente no banco
  na `0035` aplicada, rollout `report`) — **não trava as contas
  atuais** (0 fatores MFA verificados no inventário de 30/12/2026) e só
  vira `enforce` depois de senhas trocadas + MFA enrolado.
- **RBAC** (`src/lib/rbac-core.ts`, fonte da matriz): permissão
  `recurso.acao`, 18 recursos × 8 ações; cargos `proprietario` (tudo),
  `administrador` (tudo menos conceder cargos/excluir funcionários),
  `gerente` (operação sem custos e sem aprovação financeira),
  `financeiro`, `estoquista`, `separador`, `atendimento`, `entregador`,
  `marketing` — menor privilégio, slug desconhecido = nenhuma
  permissão (fail-closed). Anti-elevação: ninguém concede mais do que
  tem (exceto proprietário); último proprietário ativo protegido;
  convite por token com hash, uso único, e-mail correspondente.
- **Admin legado** (`has_role(admin)`) continua como fallback de
  migração: algumas policies/RPCs ainda o exigem, então funcionário
  não-legado pode passar no servidor e ser recusado pelo banco. Migrar
  por recurso, nunca afrouxar RLS para esconder.
- **RLS**: habilitada nas tabelas de domínio (104 comandos
  `ENABLE ROW LEVEL SECURITY` e 237 `CREATE POLICY` ao longo das
  migrations — contagem histórica, conferir estado vivo no banco).
  Padrões: dono lê/escreve o seu (`profiles`, endereços, favoritos,
  listas, despensa, push); público lê só catálogo ativo e conteúdo
  público; equipe lê/opera conforme permissão; custo
  (`product_costs`) nunca no catálogo público, carrinho, pedido do
  cliente, CSV ou log. Grants de `anon`/`authenticated` são de menor
  privilégio desde a `0033` (sem TRUNCATE; colunas sensíveis de
  `orders`/CRM/promoções sem SELECT direto). Funções
  `SECURITY DEFINER` com `search_path` fixo e EXECUTE revogado de quem
  não deve chamar; triggers sem EXECUTE via API.
- **Superadmin SaaS**: exige `platform_admins` ativo no servidor; admin
  de loja não basta. Acesso de suporte a tenant é grant expirante,
  revogável e auditado — e ainda não alarga RLS de domínio.

## 10. Regras comerciais implementadas

Resumo; o contrato de cada fase em `docs/` é a referência completa.

- **Preço/estoque**: fonte única no banco; variação tem preço/estoque
  próprios; venda por peso (`sale_mode='weight'`, preço/kg) mostra
  estimativa e diferença de peso real exige aprovação do cliente
  (tolerância zero). Estoque desconhecido nunca é zero nem infinito:
  política por loja (`confirm` hoje) exige confirmação explícita.
  `disponível = físico − reservado − bloqueado`; reserva com TTL,
  commit/release/devolução idempotentes; toda alteração manual é
  movimento com motivo no livro de estoque.
- **Entrega**: regras só no banco (`delivery_settings/slots/zones/
closures`): taxa, frete grátis a partir de, pedido mínimo, antecedência,
  dias, slots com capacidade, faixas de CEP, fechamentos. `place_order`
  revalida sob lock por data/slot. Sem provedor de mapas: sequência
  manual + link de navegação, sem distância/ETA inventados.
- **Promoções/cupons**: cálculo central em centavos
  (`promo-core.ts`), prioridade/empilhamento/grupo exclusivo, janela no
  fuso da loja, revalidado no servidor; limite de cupom atômico;
  cancelamento libera o resgate uma vez; código de cupom e custo nunca
  em leitura pública; sem contador/escassez falsa.
- **Checkout**: etapas com revisão; preço mudou = `price_changed` sem
  criar pedido até reconfirmar; convidado com token; carrinho
  abandonado só com consentimento; pagamento na entrega/retirada nunca
  simulado como confirmado.
- **Pagamentos**: status financeiro separado do operacional; confirmação
  só por webhook autenticado do provedor (futuro) ou confirmação manual
  presencial autorizada; sem PAN/CVV armazenado; sandbox nunca cobra
  real. Online **desativado** hoje.
- **Pedidos/separação**: status operacional (11 estados) separado do
  financeiro e do legado; transição/separação/substituição só por RPC
  com lock + versão (conflito = recarregar); "conferido" exige separação
  completa sem substituição aberta/peso pendente; substituição segue a
  preferência do cliente e diferença de preço exige aprovação financeira
  sem alterar o total silenciosamente; nota interna nunca vai ao
  cliente; eventos imutáveis sem PII.
- **Fidelidade**: pontos escritos só por triggers em `orders`
  (pendente → confirmado → cancelado, um ganho por pedido), histórico
  imutável, saldo oficial por `my_loyalty_balance()`; níveis sem
  benefício fictício; resgate no checkout pela função de banco.
- **Recorrência**: gera proposta que o cliente confirma/pula; nunca
  cria pedido nem cobra automaticamente; cancelada é final.
- **CRM**: marketing opt-in por canal (padrão desligado), transacional
  separado, opt-out imediato, teto de frequência e dedupe; segmento só
  com critério transparente, sem inferir dado sensível; PII mascarada
  sem permissão de editar/exportar.
- **Assistente**: determinístico e identificado; só produto ativo com
  preço/estoque/promoção cadastrados; orçamento em centavos sem
  estourar silenciosamente; alergia/restrição só com dado cadastrado
  (desconhecido = exclui e avisa); carrinho/lista só com confirmação;
  nunca finaliza, paga ou altera admin.
- **BI**: agregação no servidor (`bi_report`), centavos, fuso da loja,
  fórmulas expostas, comparação sem base = "sem base" (nunca % inventado),
  custo atual rotulado não-histórico com cobertura, margem só do
  subconjunto com custo e só com `costs.view`, **sem lucro líquido**
  sem despesas, exportação sem PII.

### Fluxo de pedido

```mermaid
sequenceDiagram
  actor C as Cliente
  participant UI as Loja (React)
  participant SF as placeOrder (server fn)
  participant DB as Postgres place_order
  participant EQ as Equipe (admin)
  C->>UI: monta carrinho e checkout
  UI->>SF: itens (IDs/qtd), entrega, pagamento presencial
  SF->>DB: recalcula preço/estoque/frete/slot (lock, idempotência)
  alt preço mudou ou estoque a confirmar sem confirmação
    DB-->>UI: recusa (price_changed / confirmação exigida), sem pedido
  else válido
    DB-->>UI: pedido criado (snapshot de itens/total)
    UI-->>C: confirmação + resumo WhatsApp (itens gravados)
  end
  EQ->>DB: confirmar → separar → conferir (RPC c/ versão)
  EQ->>DB: atribuir entregador / pronto p/ retirada
  DB-->>C: status em Meus Pedidos (notificação in-app)
```

### Fluxo de pagamento (presencial hoje; online futuro)

```mermaid
flowchart TD
  A["Checkout lista só métodos<br/>presenciais habilitados<br/>payment_methods_config"] --> B["placeOrder relê a config<br/>e recusa método desativado/<br/>online/desconhecido"]
  B --> C["Pedido criado<br/>status financeiro: pendente"]
  C --> D{"Pagamento"}
  D -->|"na entrega/retirada"| E["Confirmação manual presencial<br/>autorizada (manual_confirm_presencial)"]
  D -->|"online"| F["DESATIVADO<br/>sem provedor contratado"]
  F -.->|"futuro: webhook autenticado<br/>HMAC + idempotente + valor conferido"| G["Status financeiro confirmado"]
  E --> G
  G --> H["Conciliação/estorno<br/>somente com registro real"]
```

## 11. APIs e integrações

- **Supabase**: única integração ativa (Auth, Postgres/RLS/RPC, Storage
  de imagens). Acesso pelo cliente gerado; service role só no servidor.
- **ERP/PDV**: arquitetura de adaptadores (REST/webhook/CSV-XML/agente
  local) com fila inbox/outbox, retry, DLQ, reconciliação e autoridade
  por domínio — **não conectado** a nenhum ERP nem ao NexaPDV oficial.
  Contrato: `docs/FASE21-INTEGRACAO-ERP-PDV.md` e
  `docs/SINCRONIZACAO-NEXAPDV.md`. Segredo só por nome (`secret_ref`)
  no banco/UI; valor só no ambiente do servidor.
- **Pagamento online, IA, e-mail/WhatsApp Business, push, mapas**:
  adaptadores/estrutura prontos, **desativados** sem provedor e
  credenciais homologadas. Nunca simular envio/cobrança/resposta.
- **WhatsApp do pedido**: link/mensagem gerados com itens gravados do
  pedido (variação/peso), número configurável em `src/config/store.ts`
  / painel. Não é API oficial do WhatsApp Business.
- **SEO/PWA**: sitemap/robots/manifest dinâmicos no servidor; service
  worker cacheia só público (nunca autenticado/financeiro/pedido/admin);
  offline nunca finaliza pedido, paga ou garante estoque.

## 12. Variáveis de ambiente (sem valores)

Modelo em `.env.example`. Nunca versionar valor secreto; `VITE_*` vai
para o bundle do navegador (só pode conter dado público).

| Variável                                                                                                                           | Onde                   | Observação                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ---------------------------------------------------------------------------- |
| `SUPABASE_URL`, `SUPABASE_PROJECT_ID`                                                                                              | Servidor               | Projeto Supabase do mercado                                                  |
| `SUPABASE_PUBLISHABLE_KEY`                                                                                                         | Servidor               | Chave publicável (RLS protege)                                               |
| `VITE_SUPABASE_URL`, `VITE_SUPABASE_PROJECT_ID`, `VITE_SUPABASE_PUBLISHABLE_KEY`                                                   | Navegador              | Mesmos valores públicos                                                      |
| `SUPABASE_SERVICE_ROLE_KEY`                                                                                                        | **Só servidor/deploy** | Nunca `VITE_*`, nunca no repo/chat                                           |
| `VITE_SITE_URL`                                                                                                                    | Navegador/SSR          | Domínio final p/ canonical/sitemap; vazio = sem canonical absoluto inventado |
| `VITE_STORE_NAME`, `VITE_STORE_SLUG`, `VITE_STORE_TAGLINE`, `VITE_STORE_DESCRIPTION`                                               | Navegador              | Marca (cópia p/ outro mercado)                                               |
| `VITE_STORE_PRIMARY_COLOR`, `VITE_STORE_PRIMARY_DARK_COLOR`, `VITE_STORE_INK_COLOR`, `VITE_STORE_LOGO_TEXT`, `VITE_STORE_LOGO_URL` | Navegador              | Identidade visual                                                            |
| `VITE_STORE_WHATSAPP`, `VITE_STORE_PHONE`, `VITE_STORE_EMAIL`, `VITE_STORE_ADDRESS`, `VITE_STORE_HOURS`                            | Navegador              | Contato público da loja                                                      |
| `VITE_VAPID_PUBLIC_KEY`                                                                                                            | Navegador              | Push; sem par VAPID o envio fica desativado                                  |
| `LOVABLE_CRON_SECRET`, `LOVABLE_CRON_SECRET_PREVIOUS`                                                                                              | **Só servidor**        | Autenticação de disparo agendado externo, se usado                           |

| `STORE_SLUG` | Só servidor | Slug da loja única resolvido no servidor (vazio: `VITE_STORE_SLUG`/padrão) |
| `MFA_ENFORCEMENT` | Só servidor | `off|report|enforce`, padrão `report` |
| `SAAS_TENANT_CREATION_ENABLED` | Só servidor | Padrão desligado; `true` libera criar tenant |

Segredos de provedor futuro (pagamento/ERP/IA/e-mail) seguem o mesmo
padrão: valor só no ambiente seguro do servidor; banco/UI guardam no
máximo o nome da referência (`secret_ref`).

## 13. Testes e comandos

```sh
bun install        # ou npm install
bun run dev        # desenvolvimento (vite dev)
npx tsc --noEmit  # verificação de tipos
bun run lint       # ESLint
bun run test       # Vitest (suíte completa)
bun run build      # build de produção
bun run preview    # wrangler sobre .output
bun run format:check
```

- Última evidência registrada (auditoria de regressão, 29–30/12/2026):
  suíte 90 arquivos/1266 testes, `tsc` limpo, build OK, lint 0 erros
  (65 warnings pré-existentes). Número muda a cada fase: rode e cite o
  resultado real, nunca copie daqui como prova atual.
- Testes de contrato por fase (`faseNN-contract.test.ts`) travam regras
  comerciais/segurança; núcleos puros têm testes unitários; UI tem
  testes de componente. Migration nova se prova antes em Postgres
  descartável (cadeia completa + idempotência + smoke) e só então é
  aplicada no projeto do mercado, com smoke de leitura.
- Não afirmar compatibilidade (aparelho, navegador, leitor de tela,
  Lighthouse/LCP/INP/CLS) sem ferramenta/ambiente real executado.

## 14. Deploy e infraestrutura

- Build TanStack Start/Nitro (alvo Cloudflare Workers por padrão via
  config Lovable). Publicação/hosting e domínio final **ainda não
  definidos** neste repositório: não há pipeline de deploy versionado
  aqui; `preview` usa Wrangler sobre `.output`.
- Banco: projeto Supabase próprio do Mercado Matos (nunca o Supabase
  oficial do NexaPDV). Migrations aplicadas manualmente em ordem, após
  prova descartável; produção exige autorização explícita separada.
- Ambientes dev/homologação/produção separados: preparados em
  procedimento (ver `docs/MANUTENCAO-E-OPERACAO.md`), não comprovados
  como ambientes vivos distintos.
- Backup automático, monitoramento de uptime e alertas: **não
  declarados operacionais** sem evidência datada de backup + restore
  provado. `/healthz` existe para o monitor que for contratado.
- Antes de publicar: trocar senhas transitórias das contas totais,
  ativar MFA nelas, conferir painel Supabase Auth (confirmação de
  e-mail, captcha, redirects, senha vazada, JWT), domínio final em
  `VITE_SITE_URL`, backup/restore provado, validação jurídica
  LGPD/termos, homologação em aparelho real. Lista completa em
  `docs/FASE38-HARDENING-LGPD.md` e `docs/MANUTENCAO-E-OPERACAO.md`.
