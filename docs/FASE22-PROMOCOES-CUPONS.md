# Fase 22 — Promoções e cupons

> **Estado real: contrato + servidor prontos, migration NÃO aplicada.**
> A migration `0013` ainda não foi aplicada em nenhum ambiente. Até lá:
> a vitrine não mostra promoção automática nem banner/vitrine de
> campanha (`getActivePromotions` devolve listas vazias com
> `migration_applied=false`), cupom no checkout retorna erro claro de
> **cupom indisponível** e o pedido **sem cupom** continua vendendo pelo
> `place_order` legado. Nenhum desconto é simulado.
>
> Documentos relacionados:
> [`FASE17-NEXXA-WHITE-LABEL.md`](./FASE17-NEXXA-WHITE-LABEL.md)
> (loja/tenant, custo privado),
> [`FASE18-CENTRAL-DE-MIDIA.md`](./FASE18-CENTRAL-DE-MIDIA.md)
> (imagem de banner/vitrine vem da Central de Mídia),
> [`FASE20-ESTOQUE-RESERVAS-INVENTARIO.md`](./FASE20-ESTOQUE-RESERVAS-INVENTARIO.md)
> (`place_order` sobre o ledger de estoque),
> [`FASE21-INTEGRACAO-ERP-PDV.md`](./FASE21-INTEGRACAO-ERP-PDV.md)
> (promoção é domínio de authority na integração; preço base do ERP +
> promoção local é `{"price":"erp","promo":"nexxa"}`).

## 1. Princípios

1. **Preço nunca vem do navegador.** O cliente informa só o código do
   cupom. `validateCoupon` busca produto/variação no banco e recalcula;
   a RPC `place_order_promo` calcula sobre o snapshot `order_items`
   gravado pelo `place_order`. Campo de preço na entrada é erro
   (schemas `.strict()` em `src/lib/promo-schemas.ts`).
2. **Uma semântica só.** O motor puro `src/lib/promo-core.ts`
   (`evaluatePromotions`/`Promotion`) é o contrato: centavos inteiros,
   percentual em basis points (`percentBps`: 1000 = 10%), ordem por
   `priority` decrescente e empate por `id`, cada promoção incide sobre
   o **restante** da linha, half-up por linha, escopo por interseção
   entre tipos de alvo, `exclusiveGroup` só a primeira, não acumulável
   aplicada bloqueia as seguintes exceto `free_shipping`. A RPC em SQL
   replica essa semântica — validar no checkout e cobrar no pedido
   têm de dar o mesmo desconto.
3. **Cupom inválido, pedido não nasce.** Na RPC, cupom inexistente,
   inativo, fora da janela, esgotado, de outro cliente, sem primeira
   compra, abaixo do mínimo, sem desconto no carrinho ou bloqueado por
   outra promoção lança `invalid_coupon:<motivo>` e derruba a transação
   inteira: sem pedido, sem baixa de estoque, sem consumo de uso.
   Promoção automática que não se aplica simplesmente não entra.
4. **Código de cupom não vaza.** A leitura pública (RLS) só enxerga
   promoção automática ativa e na janela. Promoção com `coupon_code`
   só é lida no servidor (`validateCoupon`/RPC) e só o resultado volta.
5. **Limite sob lock.** As promoções aplicáveis são travadas
   `FOR UPDATE` em ordem canônica antes de validar/consumir: dois
   checkouts disputando o último uso serializam, o limite não estoura.
6. **Histórico imutável.** `order_promotions` guarda snapshot (nome,
   tipo, regra, alvos, desconto) e `promotion_redemptions` o uso.
   Cancelar o pedido libera o uso uma única vez
   (`redeemed → released`, idempotente); snapshot e totais do pedido
   cancelado permanecem.
7. **Sem custo.** Não existe coluna de custo nesta fase e
   `product_costs` continua privado (Fase 17): promoção pública nunca
   expõe margem.

## 2. Tipos de promoção

| Tipo              | Desconto                                          | Campos                                           |
| ----------------- | ------------------------------------------------- | ------------------------------------------------ |
| `percent`         | % sobre o elegível                                | `percent_bps`                                    |
| `fixed`           | valor fixo distribuído no elegível                | `amount_cents`                                   |
| `promo_price`     | unidade elegível cai para o preço                 | `promo_price_cents` + alvo produto               |
| `buy_x_pay_y`     | a cada `buy_qty`, `buy−pay` grátis (mais baratas) | `buy_qty`, `pay_qty`                             |
| `progressive_qty` | maior faixa atingida pela qtd. elegível           | `rule.tiers[{min_qty, percent_bps}]`             |
| `combo`           | conjunto por preço fechado, × nº de conjuntos     | `combo_price_cents` + ≥2 alvos produto           |
| `department`      | % ou fixo no departamento                         | alvo `department` + `percent_bps`/`amount_cents` |
| `brand`           | % ou fixo na marca                                | alvo `brand` + `percent_bps`/`amount_cents`      |
| `flash`           | % na janela (datas + janela diária local)         | `percent_bps`, janela                            |
| `first_purchase`  | % ou fixo só na primeira compra                   | `percent_bps`/`amount_cents`                     |
| `customer_coupon` | cupom exclusivo de um cliente                     | `coupon_code` + `customer_id` + desconto         |
| `free_shipping`   | zera o frete, ou abate %/valor dele               | `percent_bps` **ou** `amount_cents` (ou nenhum)  |
| `min_order`       | % ou fixo a partir do subtotal mínimo             | `min_subtotal_cents` + desconto                  |

Regras comuns: `min_qty` (quantidade elegível mínima; não vale para
`free_shipping`/`combo`, como no motor), `max_qty` (limita unidades
descontadas; no combo, o nº de conjuntos), `min_subtotal_cents`
(compara com o subtotal **original**), `priority`, `stackable`,
`exclusive_group`, `audience`
(`all`/`first_purchase`/`specific_customer`), `usage_limit_total`,
`usage_limit_per_customer`, `status`
(`draft`/`active`/`paused`/`ended`) e `store_id` (NULL = todas as
lojas). Qualquer tipo pode ter `coupon_code`: com código, só aplica
via cupom e sai da vitrine pública; sem código, é automática.

## 3. Alvos (escopo)

`promotion_targets`: `product` (`products.id`), `category`
(`products.subcategory`), `department` (`products.category_slug`, o
departamento da loja) e `brand` (`products.brand`, sem caixa). Sem
alvo = pedido inteiro. Tipos diferentes se **intersectam** (produto
A/B **e** marca X); dentro do tipo vale OU. `department` e `brand`
são únicos por promoção (o motor trabalha com um valor de cada);
produto/categoria podem ser vários. No combo, os alvos produto são os
itens do conjunto.

## 4. Janela e timezone

`starts_at`/`ends_at` são instantes absolutos (`timestamptz`, limites
inclusivos; NULL = aberto). `timezone` da promoção (padrão
`America/Sao_Paulo`, ou o `stores.timezone` da loja) interpreta a
janela diária de `flash`: `active_weekdays` (0 = domingo) +
`start_time`/`end_time` locais, início inclusivo e fim exclusivo;
`end_time <= start_time` cruza a meia-noite. Timezone inválido cai
para `America/Sao_Paulo` em vez de derrubar o checkout (o painel
valida o nome IANA antes de salvar).

## 5. Banco (migration 0013)

Aplicar **depois da 0012**, só em ambiente explicitamente
identificado, após backup lógico com restore provado e homologação;
produção exige autorização explícita separada e nunca o banco
oficial do NexaPDV. Incremental e não destrutiva.

- `promotions` — a regra (CHECKs por tipo, percent_bps 1–10000,
  janela, cupom normalizado em maiúsculas). Índice único **parcial**
  de cupom por loja enquanto `status <> 'ended'`: encerrar libera o
  código para reuso sem apagar histórico.
- `promotion_targets` — alvos, únicos por promoção+valor.
- `promotion_banners` / `promotion_showcases` — campanha, título,
  subtítulo, `image_url` https e/ou `image_media_id`
  (`media_assets`, Fase 18), link, ordem, ativo, janela e timezone;
  vitrine tem `layout` (`grid`/`carousel`/`hero`). Imagem é sempre
  da loja/Central de Mídia, nunca foto aleatória.
- `promotion_redemptions` — uso efetivo (`redeemed`/`released`),
  cliente/telefone, cupom e desconto; único parcial
  `(promotion_id, order_id) WHERE status='redeemed'` para
  idempotência. Escrita só pela RPC/trigger.
- `order_promotions` — snapshot do aplicado; `promotion_id` anulável
  (`ON DELETE SET NULL`) para o histórico sobreviver à exclusão.
- `stores.timezone` — timezone da loja (padrão `America/Sao_Paulo`).

RLS: público lê promoção automática ativa na janela (sem cupom, sem
custo), alvos dela, banners e vitrines ativos na janela; escrita só
admin (`has_role(admin)`); resgates e snapshot só admin ou dono do
pedido, sem escrita direta do cliente.

### RPC `place_order_promo`

Mesma assinatura de `place_order` + `_coupon_code text` (opcional),
só `service_role`. Trava as aplicáveis `FOR UPDATE`, pré-valida o
cupom (existe/ativo/janela no timezone da loja/limite total e por
cliente sob lock/primeira compra/cliente exclusivo), chama
`place_order`, revalida com o subtotal real (mínimo), aplica as
candidatas sobre `order_items` na semântica do motor, grava snapshot

- resgate e ajusta `orders.discount`/`total` (nunca negativo;
  desconto de mercadoria ≤ subtotal, de frete ≤ frete). Idempotência:
  retry com a mesma chave devolve o pedido gravado com o snapshot;
  retry com cupom diferente do aplicado é recusado. Retorno é o de
  `place_order` mais `coupon_code`, `promotions[]` e `discount_cents`.

Motivos de `invalid_coupon:<motivo>`: `not_found`, `inactive`,
`not_started`, `expired`, `usage_limit`, `customer_limit`,
`first_purchase_only`, `customer_mismatch`, `min_order`,
`not_applicable`, `exclusive_conflict`.

### Cancelamento

Trigger `orders_release_promotion_on_cancel` +
`release_promotion_on_cancel(order_id)`: ao cancelar, resgates
`redeemed` viram `released` uma única vez (repetir não devolve
limite em dobro) e o uso volta a caber nos limites.

## 6. Servidor (`src/lib/promo.functions.ts`)

- `getActivePromotions({store_id?})` — público: automáticas ativas +
  banners/vitrines, cada promoção com `targets` e `core` (formato
  `Promotion` do motor, para a vitrine avaliar). Sem a migration:
  listas vazias e `migration_applied=false`.
- `validateCoupon({couponCode, items, store_id?, cep?,
customerPhone?})` — recalcula no servidor com produtos do banco +
  motor, junto das automáticas (bloqueio/grupo valem igual à RPC),
  com uso atual e primeira compra contados no servidor. Frete só é
  calculado com CEP (regra do `place_order`); sem CEP,
  `deliveryFeeCents=null`. **Não consome uso** — quem consome é a
  RPC, sob lock. Retorna `ok:true` com desconto ou `ok:false` com
  `error`/`message` (sem a migration: `coupon_unavailable`).
- Painel admin (`requireSupabaseAuth` + `has_role(admin)`):
  `listPromotions`, `getPromotion`, `savePromotion` (cria/edita e
  substitui alvos), `deletePromotion` (com resgate, recusa e manda
  encerrar), `duplicatePromotion` (rascunho; cupom ganha sufixo
  `-COPIA`), `setPromotionStatus`, `activatePromotion`,
  `endPromotion`, `getPromotionPerformance` (resgates reais:
  usos, liberados, pedidos, clientes, desconto total/médio) e CRUD
  de banners/vitrines (`list/save/deletePromotionBanner(s)`,
  `list/save/deletePromotionShowcase(s)`).
- `placeOrder` (`orders.functions.ts`) aceita `couponCode` opcional,
  tenta `place_order_promo` e faz o fallback honesto da §5: sem a
  migration e sem cupom usa o legado; com cupom retorna
  `error:"coupon_unavailable"`; cupom inválido retorna
  `error:"invalid_coupon"` com `couponError` e `message`.

Entradas validadas pelos schemas estritos de
`src/lib/promo-schemas.ts` (mesmas regras dos CHECKs; campo
desconhecido é erro).

## 7. Limites conhecidos / homologação pendente

- A migration **não foi aplicada nem homologada** em banco real:
  RLS, lock sob concorrência, trigger de cancelamento e a paridade
  SQL × motor precisam de prova em ambiente identificado (depois da
  0011/0012) antes de qualquer anúncio de promoção/cupom.
- `validateCoupon` é prévia: entre validar e fechar, limite/janela
  podem mudar — a palavra final é da RPC no fechamento.
- Produto por peso: desconto incide sobre o preço do pacote estimado
  gravado no pedido (como o total); ajuste de peso real segue o
  fluxo da Fase 17.
- `max_qty` consome unidades na ordem determinística do servidor
  (produto/variação/preço); em carrinho com o mesmo produto em
  linhas de preços distintos, a distribuição por linha pode diferir
  da prévia, sem mudar o teto de unidades.
