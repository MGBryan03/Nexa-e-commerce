# Fase 39 — SaaS multi-tenant: auditoria de isolamento e plano (só docs)

Auditoria em 29/12/2026 sobre o repo (migrations `0000`–`0030` em
`drizzle/migrations/` + `src/`), **sem consultar o banco ao vivo e sem
alterar código, schema ou dados**. Contagens abaixo são de grep/parse das
migrations versionadas — policy/função recriada em migration posterior conta
mais de uma vez no grep, então número de grep não é inventário do banco real.

## Veredito honesto

**Hoje não é SaaS multi-tenant e não está pronto para virar um só ligando
uma flag.** É o e-commerce de loja única do Mercado Matos (decisão de
29/12/2026, `docs/AJUSTE-MERCADO-MATOS-LOJA-UNICA.md`), com estrutura interna
herdada da Fase 17 (`stores`/`store_id`/`platform_admins`/`store_members`)
que ajuda, mas não isola: a maioria das tabelas não tem `store_id`, quase
todo `store_id` existente é nullable com semântica "NULL = visível/vale para
todas", a autorização real é `has_role(admin)`/RBAC **global** (não por
loja), as queries da vitrine/admin não filtram por loja e não há resolução
de tenant por domínio/subdomínio no servidor.

Esta fase **não reverte** a decisão de loja única nem autoriza produção
multi-empresa. Ela registra o estado, o plano incremental e os custos a
avaliar **se** Miguel decidir vender como SaaS. Ativação em produção: só com
aprovação explícita separada (ver §8). O modelo vigente para outro mercado
continua sendo cópia do código em deploy/banco próprios.

## 1. Entidades: com e sem `store_id` (grep das migrations)

100 tabelas `CREATE TABLE` nas migrations `0000`–`0030`: **20 com coluna
`store_id`**, 79 sem, mais `stores` (a própria tabela da loja/tenant).

### 1.1 Com `store_id` (20) — 19 nullable, 1 NOT NULL

`abandoned_carts`, `categories`, `couriers`, `integration_connections`,
`inventory_balances`, `inventory_counts`, `media_assets`, `orders`,
`payment_methods_config`, `payment_provider_configs`,
`payment_transactions`, `product_variants`, `products`,
`promotion_banners`, `promotion_showcases`, `promotions`,
`reconciliation_entries`, `stock_lots`, `stock_movements`, `store_members`.

- Só `store_members.store_id` é `NOT NULL` (PK composta com `user_id`,
  `ON DELETE CASCADE`, migration `0020`). As outras 19 são
  `uuid REFERENCES stores(id) ON DELETE SET NULL` — apagar a loja **órfã**
  os dados em vez de bloquear/apagar junto, e linha sem loja é estado
  válido hoje.
- Semântica atual do NULL varia por tabela e é permissiva: produto/categoria/
  variação/promoção/banner/vitrine com NULL continuam **visíveis ao
  público** (policies da `0008`/`0013`: `store_id IS NULL OR loja ativa`);
  promoção NULL = "vale para todas" (inclusive no `place_order_promo` e nas
  queries de `promo.functions.ts`, que fazem `store_id.eq.X OR store_id.is.null`).
  Num SaaS isso é vazamento por desenho: NULL precisa virar impossível nas
  tabelas comerciais, não um curinga.
- Unicidades já por loja (bom ponto de partida): SKU de produto e
  SKU/EAN/external_id de variação, `external_id` de produto
  (`store_id, external_source, external_id`), código de cupom ativo,
  1 config de provedor de pagamento por loja, 1 método de pagamento por
  loja — todas com sentinela `coalesce(store_id, '0000…')` onde NULL existe.
- Unicidades ainda **globais** que colidem entre lojas: `products.id`
  (text PK), `products.slug` (índice único global da `0007`),
  `categories.slug` (PK), `product_variants.id` (text PK),
  `stores.slug` (global — correto para resolução por slug/domínio).
  Dois mercados não podem ter o mesmo slug de produto/categoria nem o mesmo
  ID hoje; e carrinho/favoritos/listas/despensa/receitas referenciam
  produto só pelo ID global.

### 1.2 Sem `store_id` (79 + `stores`), agrupadas pela auditoria

Agrupamento de leitura, não desenho-alvo; várias tabelas de "usuário"
precisam de decisão de contexto de loja (saldo de pontos, assinatura,
chamado e notificação são do cliente **naquela loja** num SaaS).

**Derivadas de um pai comercial (35)** — loja só via FK do pai, sem garantia
composta de que pai e filho são da mesma loja:
`checkout_attempts`, `delivery_assignments`, `delivery_events`,
`integration_entity_links`, `integration_inbox`, `integration_logs`,
`integration_outbox`, `integration_reconciliation_divergences`,
`integration_reconciliation_runs`, `inventory_count_items`,
`loyalty_point_allocations`, `media_links`, `order_cancellation_requests`,
`order_customer_info_requests`, `order_events`, `order_internal_notes`,
`order_item_picking`, `order_items`, `order_loyalty_redemptions`,
`order_promotions`, `order_reviews`, `order_substitutions`,
`pantry_events`, `pantry_order_imports`, `payment_audit_log`,
`payment_events`, `payment_refunds`, `promotion_redemptions`,
`promotion_targets`, `shopping_list_items`, `stock_reservation_items`,
`subscription_events`, `subscription_items`, `subscription_occurrences`,
`support_messages`.

**Do usuário/conta (15)** — identidade é global no Supabase Auth:
`addresses`, `cart_items`, `consent_events`, `favorite_products`,
`loyalty_transactions`, `notification_preferences`, `notifications`,
`pantry_items`, `pantry_preferences`, `privacy_requests`, `profiles`,
`push_subscriptions`, `shopping_lists`, `subscriptions`, `support_tickets`.

**Configuração global/singleton ou comercial sem loja direta (29)**:
`assistant_settings`, `assistant_usage_events`, `crm_campaigns`,
`crm_customer_profiles`, `crm_deliveries`, `crm_segments`,
`delivery_closures`, `delivery_settings`, `delivery_slots`,
`delivery_zones`, `employee_access`, `employee_invites`,
`loyalty_campaigns`, `loyalty_rewards`, `loyalty_settings`,
`loyalty_tiers`, `notification_provider_settings`, `platform_admins`,
`product_costs`, `rbac_audit_log`, `rbac_permissions`,
`rbac_role_permissions`, `rbac_roles`, `retention_settings`,
`search_synonyms`, `search_terms`, `stock_reservations`, `stock_settings`,
`user_roles`.

Pontos críticos desse grupo:

- **Singletons por construção** (`id boolean PRIMARY KEY CHECK (id)`):
  `delivery_settings`, `stock_settings`, `loyalty_settings`,
  `notification_provider_settings`, `assistant_settings`,
  `retention_settings`. Uma linha só para o banco inteiro — entrega,
  fidelidade, assistente e retenção não têm como variar por loja sem
  redesenho (PK vira `store_id`).
- **Entrega inteira sem loja**: `delivery_settings/slots/zones/closures`
  são globais; `orders` referencia slot sem loja. Slot/zona de uma loja
  valeria para o pedido de outra.
- **`product_costs` sem `store_id`** (só via `product_id`): custo privado
  depende de policy global de admin, não de "admin daquela loja" — a regra
  do AGENTS ("só papel autorizado da mesma loja") ainda não é imponível
  pelo schema.
- **RBAC e funcionários globais**: `rbac_roles/permissions/role_permissions`,
  `employee_access/invites`, `user_roles` não têm loja; cargo vale para o
  banco inteiro. `store_members` (0020) existe mas não é a fonte de
  autorização das policies (ver §2).
- **CRM, busca e assistente globais**: segmentos/campanhas/entregas,
  sinônimos/termos de busca e uso do assistente misturariam lojas
  (termo popular de uma loja apareceria na outra; campanha sem loja
  atingiria cliente de outra).
- **Receitas nem são tabela**: `src/data/recipes.ts` é lista estática no
  código com `productId` do catálogo atual — personalização por loja
  exige migrar para o banco ou aceitar receita igual para todos com
  ingredientes remapeados.

## 2. Isolamento atual: RLS, RPC, storage, jobs, integrações

### RLS / autorização

- RLS está habilitado nas tabelas (98 `ALTER TABLE … ENABLE ROW LEVEL
SECURITY` distintos no grep; Fase 38 registrou 97 tabelas com RLS no
  projeto real) e o desenho dono-só/admin é consistente **para uma loja**.
- Mas a autorização de equipe é global: ~197 ocorrências de `has_role` e
  ~33 de `has_permission` nas migrations, nenhuma escopada por loja.
  `is_store_member(_store_id)` e `is_platform_admin()` (0020) existem e
  **só são usados nas policies de leitura de `platform_admins`/
  `store_members`** — nenhuma policy de tabela comercial chama
  `is_store_member`. Admin de uma loja leria/escreveria a outra.
- Só 6 policies no grep mencionam loja no corpo (leitura pública de
  `products`, `categories`, `product_variants`, `promotions`,
  `promotion_banners`, `promotion_showcases`) e todas no formato permissivo
  "NULL ou loja ativa" — escondem loja inativa, não isolam lojas ativas
  entre si. Vitrine de uma loja mostraria produto ativo da outra.
- `stores`: leitura pública das ativas (anon vê slug/nome/logo/cor/contatos
  de **todas** as lojas ativas — num SaaS, enumerável), escrita só admin
  global. Não há policy "membro edita a própria loja".

### RPCs / funções

- `place_order` (e variantes promo/checkout/loyalty) deriva a loja do
  primeiro produto e recusa carrinho misto (`mixed_stores`, 0011) — bom —
  mas aceita produto com `store_id NULL` misturado a qualquer loja e grava
  `orders.store_id` possivelmente NULL. Não recebe nem valida tenant da
  requisição: quem manda é o produto, não o domínio.
- Promoções/cupom já filtram por loja do pedido com NULL = todas (0013);
  BI (`bi_report`, 0027) aceita `store_id` opcional no filtro e **sem ele
  agrega todas as lojas** (documentado na Fase 36) — correto para
  plataforma, vazamento se um lojista chamar sem filtro.
- Busca (`search_products`, 0010), facetas/contagens (0029),
  `best_sellers`, `slot_availability`: sem parâmetro de loja — agregam o
  banco inteiro.
- Estoque/integração/pagamento têm RPCs com `_store_id` em pontos certos
  (`record_stock_movement`, `integration_enqueue_for_store`,
  `abandoned_cart_upsert`), mas várias derivam do produto/conexão sem
  conferir contra um tenant da sessão; funções `SECURITY DEFINER` (~216
  ocorrências no grep) furam RLS por desenho e precisam de auditoria
  função a função antes de qualquer multi-loja — é a maior superfície de
  risco e não foi auditada linha a linha nesta fase.
- Service role no servidor (`client.server.ts` e server functions de
  checkout/pagamento/estoque/integração/CRM etc.) ignora RLS: o isolamento
  passaria a depender de **toda** query server-side filtrar loja — hoje
  não filtra (ver §3).

### Storage

- Um bucket público único `product-images` (≤8 MB, só raster). Policies de
  escrita: admin global / `media.edit` global, sem prefixo por loja no
  `path` (`media_assets.store_id` existe, mas o objeto no storage não é
  escopado: policy não confere `name LIKE store_id || '/%'` nem o vínculo
  com `media_assets`). Leitura pública lista o bucket inteiro.
- Num SaaS: prefixo `stores/<store_id>/…` obrigatório no path + policy por
  prefixo/membro, ou bucket por loja (mais custo/operação). Mídia atual
  precisaria de migração de paths/URLs (URLs públicas já gravadas em
  produto/banner/logo quebram se o path mudar sem redirect/cópia).

### Jobs / filas / scheduler

- Não há job runner multi-tenant: `pg_cron` está **ausente** no projeto
  atual (Fases 32/38); scheduler de recorrência é manual pelo painel,
  purge LGPD é dry-run/manual, expiração de reserva/lote e outbox de
  integração/CRM dependem de disparo. Nada disso itera por loja, tem
  lock/fairness por tenant, nem limite por loja — um tenant grande
  atrasaria/derrubaria os outros e uma falha não teria dono claro.
- Filas (`integration_inbox/outbox`, `crm_deliveries`) derivam a loja da
  conexão/campanha; sem `store_id` próprio, filtrar/auditar por loja exige
  join e um evento órfão de conexão apagada perde o dono.

### Integrações e pagamentos

- `integration_connections` já é por loja (provider SIP/NexaPDV/genérico,
  `secret_ref` só o nome) — desenho certo, mas **nada está conectado**
  (Fase 21: SIP não integrado) e o segredo por loja moraria no ambiente do
  servidor compartilhado: um deploy, N credenciais, raio de vazamento
  maior; webhook de entrada precisaria resolver a loja pela
  conexão/assinatura, nunca por parâmetro do chamador.
- Pagamentos: config/métodos/transações/conciliação já têm `store_id`,
  mas **nenhum provedor online está selecionado/ativado** (Fase 24).
  Num SaaS, conta de recebimento, taxa, estorno e webhook são por loja
  (split/marketplace é outro produto); reaproveitar uma conta só mistura
  dinheiro de lojistas — decisão comercial/jurídica, não só técnica.
- Notificações externas (e-mail/WhatsApp/push) seguem desativadas sem
  adapter/credencial (Fases 33/35); remetente/número/VAPID por loja é
  custo e homologação por tenant.

## 3. Limites atuais honestos no app (queries, cache, personalização)

- **Queries single-store**: `getCatalog`/`getCatalogLight`/
  `getProductsByIds`/`getProductBySlug`/facetas buscam produtos, categorias,
  entrega e destaques **sem filtro de loja**; admin lista produtos/
  categorias/variações/pedidos/lojas inteiros (limites 5.000/10.000) sem
  escopo. Inserir uma segunda loja ativa hoje mistura catálogos na mesma
  vitrine e no mesmo painel.
- **Branding do banco está desconectado do slug vigente**:
  `DEFAULT_STORE_SLUG = "nexxa-ecommerce"` (`catalog.functions.ts`), mas a
  migration `0028` renomeou a loja para `mercado-matos` — a query de marca
  em `stores` não encontra a linha e a identidade real vem de
  `src/config/store.ts` (env `VITE_STORE_*` com padrão Mercado Matos,
  logo em `src/assets/`). Ou seja: personalização por registro `stores`
  (nome/logo/cor/contatos/timezone) existe no schema e no admin, mas
  **não é a fonte da vitrine hoje**. Não corrigido nesta fase (só docs);
  corrigir é pré-requisito de qualquer personalização por tenant.
- **Cache sem loja**: cache único de produtos em memória
  (`src/lib/catalog.ts`, chave = ID do produto), React Query sem chave de
  tenant, service worker com caches fixos (`-static/-pages/-images`, sem
  loja) e chaves de `localStorage` fixas (`mercado-matos-cart`,
  `-pantry`, `-favorites-lists`, tema, cupom `nexxa-coupon-code`).
  Mesmo domínio servindo duas lojas = carrinho/favorito/cache de uma
  vazando na outra. Domínio/subdomínio por loja isola `localStorage`/SW
  por origem, mas não o cache de servidor/CDN: toda chave de cache
  (página, sitemap, imagem, API) precisa incluir a loja.
- **SEO/PWA/manifest** são gerados da config do deploy (um nome, uma cor,
  um `VITE_SITE_URL`): por tenant exige geração por requisição/domínio e
  sitemap/robots por loja.
- **FKs compostas pendentes**: nenhuma FK composta nas migrations (grep de
  `FOREIGN KEY (a, b)` = 0). Nada impede, por schema: item de pedido com
  produto de outra loja, variação com `store_id` diferente do produto,
  saldo/lote/movimento de estoque com loja ≠ produto, promoção alvo de
  categoria/produto de outra loja, transação com pedido/config de lojas
  diferentes, entregador de uma loja em pedido de outra, mídia de uma loja
  vinculada a produto de outra. Hoje quem segura é código/RPC pontual
  (ex.: `mixed_stores` no `place_order`), não o banco.
- **Identidade do cliente**: conta Auth é global ao projeto; o mesmo
  e-mail comprando em duas lojas seria a mesma conta/perfil/endereços —
  pode ser recurso (conta única) ou problema (LGPD/consentimento por
  lojista, pontos/assinatura/chamado por loja). Decisão de produto
  pendente; o schema atual mistura os dois modelos sem declarar nenhum.

## 4. Desenho-alvo (se o SaaS for aprovado)

1. **Tenant = `stores`** (sem criar `tenants` separado até existir cliente
   com várias lojas; se surgir, `stores.tenant_id` entra depois). Loja é a
   unidade de catálogo/preço/estoque/pedido/entrega/marca/financeiro.
2. **Resolução no servidor, nunca pelo cliente**: domínio/subdomínio →
   `stores.slug` → `store_id` injetado no contexto da requisição;
   `store_id` vindo de body/query/header/localStorage é ignorado/recusado.
   Admin resolve a loja pela associação do usuário (`store_members`),
   plataforma (`platform_admins`) é papel separado e auditado.
3. **Banco como última linha**: `store_id NOT NULL` nas tabelas comerciais,
   FKs compostas `(store_id, …)` ou triggers equivalentes nas derivadas,
   unicidades por loja (slug de produto/categoria inclusive), RLS com
   `is_store_member(store_id)` + permissão RBAC escopada por loja,
   RPCs `SECURITY DEFINER` recebendo/conferindo a loja do contexto.
4. **App escopado**: toda query pública/admin/server filtra a loja do
   contexto (service role inclusive), cache/SW/localStorage/SEO/PWA por
   loja/origem, storage com prefixo por loja.
5. **Operação por tenant**: jobs iteram por loja com lock e limite,
   observabilidade/logs/métricas com `store_id`, backup/restore que
   permita restaurar uma loja sem voltar as outras (ou aceite explícito
   de que restore é do banco inteiro).

## 5. Plano de migração incremental (expand → contract)

Nenhuma etapa aplicada por esta fase. Cada etapa: migration nova numerada,
ambiente identificado, backup + restore provado antes (ver §6), homologação
em descartável com **duas lojas sintéticas** e só então produção com
aprovação separada. Mercado Matos é a loja 1 e não muda de comportamento
em nenhuma etapa (dados, IDs, slug, histórico preservados).

- **Etapa 0 — Decisões e congelamento**: tenant=loja ou tenant≠loja; conta
  do cliente global ou por loja; domínio próprio × subdomínio; quem recebe
  o dinheiro (conta por loja × split); preço do SaaS e o que entra em cada
  plano. Sem isso, schema vira retrabalho. Congelar criação manual de
  segunda loja no banco atual até a Etapa 3.
- **Etapa 1 — Expand (schema aditivo, sem mudar comportamento)**:
  `store_id` nullable nas tabelas comerciais sem loja (entrega, custo,
  CRM, busca, fidelidade, RBAC/funcionários, reservas, suporte,
  assinaturas/pontos conforme decisão da Etapa 0), backfill tudo para
  Mercado Matos, índices `(store_id, …)`, singletons ganham linha por loja
  mantendo leitura atual. App continua single-store.
- **Etapa 2 — App escopado atrás de flag**: resolução de loja por
  domínio/slug no servidor (corrigindo o slug de branding), contexto de
  loja em todas as server functions/queries/cache, admin filtrado pela
  associação do usuário, storage com prefixo novo para uploads novos.
  Flag desligada = comportamento atual byte a byte.
- **Etapa 3 — RLS/RPC por loja em homologação**: policies comerciais com
  `is_store_member` + RBAC por loja, RPCs conferindo loja, leitura pública
  só da loja resolvida (fim do NULL visível e do "vale para todas" —
  promoção global vira decisão explícita de plataforma, se existir).
  Suíte cross-tenant (§7) verde em descartável antes de qualquer dado real
  de segunda loja.
- **Etapa 4 — Contract**: `store_id NOT NULL` onde é comercial, FKs
  compostas/triggers, unicidades por loja (slug/ID), `ON DELETE` revisado
  (loja não se apaga com histórico: desativar/arquivar), remoção dos
  fallbacks legados (select sem loja, NULL curinga). Etapa irreversível
  sem restore — só com backup provado e janela combinada.
- **Etapa 5 — Piloto fechado**: segunda loja real (ou sintética em
  produção, rotulada) com dono ciente, monitoramento por loja, suporte e
  cobrança manuais. Sem cadastro self-service, sem promessa pública.
- **Etapa 6 — SaaS vendável** (outro projeto, não esta fase): onboarding,
  billing do SaaS, planos/limites, domínio próprio com TLS, e-mail/
  WhatsApp/pagamento/ERP por loja homologados, LGPD por lojista
  (controlador/operador), SLA/suporte. Cada item é fase própria.

## 6. Backup, validação e rollback por etapa

- **Antes**: backup lógico do banco **e** do Storage e da config de Auth,
  com **restore provado em ambiente descartável** (contagens por tabela e
  por loja, amostra de pedidos/produtos, login de teste) e evidência
  datada registrada — hoje backup/restore **não está declarado operacional**
  neste repo (Fase 38), então a Etapa 1 já depende de fechar isso.
- **Validação da etapa**: cadeia completa de migrations em descartável +
  rerun idempotente, contagens antes/depois (zero linha comercial sem
  loja após backfill, zero órfão de FK), smoke da vitrine/checkout/admin
  do Mercado Matos idêntico ao anterior e suíte cross-tenant (§7).
- **Rollback preferido**: desligar a flag / reverter o deploy do app e
  desativar a loja nova — schema aditivo fica, dado novo de outra loja fica
  isolado e invisível. SQL reverso só se ainda não houve escrita da
  segunda loja. Restore de backup é último recurso: perde pedidos escritos
  depois do backup (de todas as lojas, no banco compartilhado) e exige
  decisão explícita do dono com o impacto dito antes.
- **Nunca**: migration tenant direto em produção sem homologação, reaplicar
  `0028` em cópia nova antes do dono se cadastrar (concede acesso total por
  e-mail — Fase 38), tocar o banco oficial do NexaPDV, ou apagar
  `stores`/dados/migrations para "voltar atrás".

## 7. Validação cross-tenant mínima (aceite das Etapas 3–5)

Com duas lojas sintéticas A/B, usuários dono/funcionário/cliente de cada
uma e platform admin, provar — em teste automatizado e smoke registrado:

- [ ] Vitrine/busca/facetas/destaques/sitemap da loja A não mostram produto,
      categoria, promoção, banner, termo popular ou mais-vendido de B;
      slug igual nas duas lojas resolve para a loja do domínio.
- [ ] `store_id` forjado em body/query/header/localStorage não troca de
      loja, não lê nem escreve em B (REST direto, RPC, server function,
      CSV, sync, ID direto de produto/pedido/mídia).
- [ ] Admin/funcionário de A não lista, edita, exporta nem vê custo,
      pedido, cliente, CRM, BI, log ou mídia de B; BI sem filtro só para
      plataforma; funcionário revogado perde acesso na hora (Fase 38).
- [ ] Checkout em A com produto/cupom/slot/zona de B é recusado sem criar
      pedido; carrinho misto continua recusado; estoque/reserva de B não
      é consumido por pedido de A.
- [ ] Storage: upload/listagem/remoção de A não alcança prefixo de B;
      URL pública de mídia de B não aparece na vitrine de A.
- [ ] Jobs/filas: scheduler, purge, expiração e outbox processam por loja
      sem duplicar nem vazar; falha em B não bloqueia A além do limite
      combinado.
- [ ] Integração/pagamento: webhook/credencial de A não confirma pedido de
      B; evento replayado não duplica; segredo de uma loja não aparece em
      log/erro/export da outra.
- [ ] Cache: trocar de domínio/loja não serve página, produto, carrinho,
      favorito ou PWA da outra (CDN, SW, localStorage, React Query).
- [ ] LGPD: exportação/exclusão/consentimento do cliente respeitam a loja
      controladora; platform admin acessa com auditoria, não em silêncio.

## 8. Custos a avaliar (sem número inventado)

Este repo não tem tabela de preço de fornecedor nem plano contratado
registrado com valor, então **nenhum custo em R$ é afirmado aqui**. A
avaliação, na decisão, compara três modelos com cotação datada de cada
fornecedor:

| Modelo                                            | Custo fixo por cliente                                   | Custo que escala                                        | Risco/operação                                                        |
| ------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------- |
| **Cópia por cliente** (vigente)                   | Projeto Supabase + deploy + domínio próprios por mercado | Suporte e atualização repetidos N vezes                 | Isolamento máximo; migration/deploy N vezes, frota diverge            |
| **Banco compartilhado multi-tenant** (este plano) | Quase zero marginal de infra                             | Compute/storage/egress/backup do projeto único, suporte | Um erro de isolamento vaza todos; restore/noisy-neighbor afetam todos |
| **Projeto por tenant, app único**                 | Projeto Supabase por mercado, um deploy                  | Orquestração de migrations em N projetos                | Isolamento forte com um código só; operação de frota de bancos        |

Itens para cotar/medir antes de precificar o SaaS: plano Supabase
(compute, storage de mídia, egress, backup/PITR, MAU de Auth), hospedagem
do app e domínios/TLS por cliente, e-mail transacional, WhatsApp oficial,
gateway de pagamento (taxa por transação e quem paga), integração ERP/PDV
por cliente, monitoramento/logs, horas de onboarding/migração de catálogo,
suporte e plantão, jurídico/LGPD e contabilidade do split se houver.
Fórmula mínima de margem: (infra mensal + horas de suporte/onboarding
rateadas + taxas) por loja ativa < mensalidade — com folga para o cliente
que mais usa, não para a média. Custo de **construir** as Etapas 1–4 também
entra: é a maior parte do trabalho das fases anteriores revisitada com
escopo de loja, não um ajuste.

## 9. Ativação em produção: só com aprovação

- Nada desta fase liga multi-empresa, cria segunda loja real, cadastra
  cliente ou muda o Mercado Matos. Produção multi-tenant exige, nesta
  ordem: decisões da Etapa 0 registradas, backup/restore provado,
  Etapas 1–4 homologadas com a suíte da §7 verde, piloto fechado avaliado
  e **aprovação explícita e separada do Miguel** para abrir — aprovação de
  uma etapa não aprova a seguinte, e silêncio não é aprovação.
- Até lá valem as regras vigentes: loja única, `stores`/`store_id` internos
  sem UI multi-empresa, outro e-commerce = cópia em deploy/banco próprios,
  pagamento online e integração ERP/PDV desativados até homologação e
  autorização próprias (Fases 21/24).

## Implementado nesta fase (0031)

Migration aditiva `0031` aplicada no projeto novo após prova descartável 35/35 com dois tenants: planos sem preço, assinaturas, domínios, feature overrides, uso, support grants, auditoria platform, onboarding, RPCs de resolução/feature/limite/export/status e painel superadmin. Matos backfill empresarial/trialing/not_configured, sem cobrança. Isto NÃO ativa operação multi-empresa: queries/RLS de domínio, cache e FK compostas seguem etapas futuras com aprovação separada.
