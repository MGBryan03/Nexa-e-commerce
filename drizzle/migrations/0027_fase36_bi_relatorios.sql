-- Fase 36 — BI / relatórios: RPC única de agregação no servidor.
--
-- Contrato: public.bi_report(_from, _to, _filters) devolve UM jsonb com
-- KPIs, comparativo com o período anterior equivalente, quebras, financeiro,
-- estoque/operação e clientes. Todo dinheiro sai em CENTAVOS INTEIROS
-- (orders/order_items/product_costs guardam numeric em reais e são
-- convertidos com round(x*100); pagamentos/estornos já nascem em centavos).
-- Nenhum dado pessoal sai da RPC: só agregados e identificadores de
-- catálogo (produto/categoria/departamento/cupom/faixa/lote). Região sai
-- como nome da zona ou prefixo de 3 dígitos do CEP, nunca o CEP inteiro.
--
-- Definições (também devolvidas em "definitions" no payload):
--   realizados  = todos os pedidos criados no período (qualquer status);
--   confirmados = status confirmed/preparing/ready_for_delivery/
--                 out_for_delivery/delivered;
--   cancelados  = status cancelled; pendentes = pending_confirmation.
--   bruto       = sum(subtotal) dos confirmados;
--   descontos   = sum(discount) dos confirmados;
--   frete       = sum(delivery_fee) dos confirmados;
--   vendas líquidas = sum(total) dos confirmados (o total gravado do
--                 pedido; a diferença p/ bruto-desconto+frete sai em
--                 reconciliation_diff_cents p/ expor inconsistência);
--   recebidos   = payment_transactions paid/partially_refunded, NÃO
--                 sandbox, com paid_at no período (regime de caixa),
--                 sum(amount_cents - refunded_cents). A versão coorte
--                 (pedidos criados no período) sai ao lado, rotulada;
--   ticket médio = vendas líquidas / confirmados;
--   unidades    = sum(order_items.quantity) dos confirmados.
-- Período é semiaberto [_from, _to); o anterior equivalente é
-- [_from - (_to-_from), _from), com os mesmos filtros.
--
-- Custo/margem: NÃO existe snapshot de custo em order_items (verificado:
-- a Fase 17 gravou sku/ean/variação/peso, não custo). O custo usado é o
-- ATUAL de product_costs.cost_price, rotulado cost_source=
-- 'current_product_costs_no_snapshot' + cobertura (% de unidades e de
-- receita com custo). Margem só sobre itens com custo; NUNCA é lucro
-- líquido (sem impostos, folha, aluguel etc.) e nenhuma chave do payload
-- se chama lucro.
--
-- Schema real usado (verificado nas migrations 0000–0026):
--   * departamento = products.category_slug -> categories (a tabela
--     categories é o departamento; não há coluna department);
--     categoria = products.subcategory (fallback category_name/slug);
--   * canal = orders.fulfillment_type ('delivery'/'pickup');
--   * região = orders.delivery_cep (prefixo) ou delivery_zones
--     (faixa cep_start..cep_end); retirada não tem CEP e sai do filtro;
--   * timezone = stores.timezone (Fase 22), fallback America/Sao_Paulo;
--   * estoque = inventory_balances/stock_movements/stock_lots (Fase 20);
--   * cupons = promotion_redemptions; fidelidade = loyalty_transactions
--     + order_loyalty_redemptions; recorrência = subscriptions +
--     subscription_occurrences; carrinho = abandoned_carts.status.
--
-- Filtros (_filters jsonb, todos opcionais):
--   department, category, product_id  -> pedidos que contêm item que casa;
--     os totais do pedido são do pedido INTEIRO (sem rateio de
--     desconto/frete), já as quebras por item só somam itens que casam;
--   status    -> orders.status exato;
--   channel   -> orders.fulfillment_type ('delivery'/'pickup');
--     'fulfillment_type' é aceito como sinônimo;
--   region    -> prefixo de CEP (1–8 dígitos) OU nome/id de delivery_zones;
--   store_id  -> uuid da loja (sem ele, agrega todas e usa o timezone da
--     primeira loja ativa); timezone -> nome IANA p/ hora/dia da semana;
--   limit     -> tamanho das listas top (padrão 20, teto 100).
-- Chaves desconhecidas são ignoradas; valor inválido levanta
-- 'bi_invalid_filter: ...' (22023). Amplitude máxima: 731 dias.
--
-- Acesso: admin legado (has_role) OU reports.view (has_permission da
-- Fase 29). 'reports' NÃO existia no catálogo RBAC da 0019, então esta
-- migration amplia o CHECK de resource e concede reports.view a
-- proprietario/administrador/financeiro (gerente fica fora: a matriz da
-- Fase 29 nega custo/margem ao gerente e este relatório expõe margem).
-- ATENÇÃO: src/lib/rbac-core.ts precisa ganhar 'reports' na lista de
-- recursos e na matriz, senão o painel não enxerga a permissão.
-- service_role NÃO chama esta RPC (auth.uid() nulo = proibido): quem
-- chama é o usuário logado, via PostgREST, com execute p/ authenticated.
--
-- Idempotente: CREATE OR REPLACE, índices IF NOT EXISTS, seeds
-- ON CONFLICT DO NOTHING e CHECK recriado com o mesmo conteúdo.
-- NÃO aplicada em nenhum ambiente por esta frente; aplicar depois da
-- 0026, em ambiente identificado, após backup com restore provado.

-- ---------------------------------------------------------------------------
-- RBAC: recurso 'reports' + permissão reports.view.
-- ---------------------------------------------------------------------------
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint
             WHERE conname = 'rbac_permissions_resource_check'
               AND conrelid = 'public.rbac_permissions'::regclass) THEN
    ALTER TABLE public.rbac_permissions
      DROP CONSTRAINT rbac_permissions_resource_check;
  END IF;
  ALTER TABLE public.rbac_permissions
    ADD CONSTRAINT rbac_permissions_resource_check CHECK (resource IN (
      'dashboard', 'products', 'categories', 'stock', 'costs', 'prices',
      'orders', 'deliveries', 'customers', 'campaigns', 'payments',
      'refunds', 'media', 'integrations', 'employees', 'audit', 'settings',
      'reports'
    ));
END $$;

INSERT INTO public.rbac_permissions (resource, action)
VALUES ('reports', 'view')
ON CONFLICT (resource, action) DO NOTHING;

INSERT INTO public.rbac_role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM public.rbac_roles r
CROSS JOIN public.rbac_permissions p
WHERE r.slug IN ('proprietario', 'administrador', 'financeiro')
  AND p.resource = 'reports' AND p.action = 'view'
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- Índices de leitura do BI (os que já existiam não são duplicados:
-- orders_store_idx, payment_transactions_order/status,
-- stock_movements_product/type, stock_lots_expiring).
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS orders_bi_created_status_idx
  ON public.orders (created_at DESC, status);
CREATE INDEX IF NOT EXISTS orders_bi_status_created_idx
  ON public.orders (status, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_bi_channel_created_idx
  ON public.orders (fulfillment_type, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_bi_cep_idx
  ON public.orders (delivery_cep) WHERE delivery_cep IS NOT NULL;
CREATE INDEX IF NOT EXISTS orders_bi_delivery_date_idx
  ON public.orders (delivery_date, delivery_slot) WHERE status <> 'cancelled';
CREATE INDEX IF NOT EXISTS order_items_bi_product_idx
  ON public.order_items (product_id, order_id);
CREATE INDEX IF NOT EXISTS payment_transactions_bi_order_status_idx
  ON public.payment_transactions (order_id, status);
CREATE INDEX IF NOT EXISTS payment_transactions_bi_paid_idx
  ON public.payment_transactions (status, paid_at DESC) WHERE NOT sandbox;
CREATE INDEX IF NOT EXISTS payment_refunds_bi_status_processed_idx
  ON public.payment_refunds (status, processed_at DESC) WHERE NOT sandbox;
CREATE INDEX IF NOT EXISTS products_bi_category_idx
  ON public.products (category_slug, subcategory);
CREATE INDEX IF NOT EXISTS promotion_redemptions_bi_redeemed_idx
  ON public.promotion_redemptions (redeemed_at DESC);
CREATE INDEX IF NOT EXISTS abandoned_carts_bi_created_status_idx
  ON public.abandoned_carts (created_at DESC, status);
CREATE INDEX IF NOT EXISTS loyalty_transactions_bi_created_idx
  ON public.loyalty_transactions (created_at DESC, kind, status);

-- ---------------------------------------------------------------------------
-- RPC principal.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.bi_report(
  _from timestamptz,
  _to timestamptz,
  _filters jsonb DEFAULT '{}'::jsonb
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_filters jsonb := coalesce(_filters, '{}'::jsonb);
  v_department text := nullif(btrim(coalesce(
    v_filters->>'department', v_filters->>'department_slug', '')), '');
  v_category text := nullif(btrim(coalesce(
    v_filters->>'category', v_filters->>'category_slug', '')), '');
  v_product_id text := nullif(btrim(coalesce(v_filters->>'product_id', '')), '');
  v_status text := nullif(btrim(coalesce(v_filters->>'status', '')), '');
  v_statuses text[];
  v_channel text := nullif(btrim(coalesce(
    v_filters->>'channel', v_filters->>'fulfillment_type', '')), '');
  v_region text := nullif(btrim(coalesce(v_filters->>'region', '')), '');
  v_region_digits text;
  v_zone_id uuid;
  v_store_id uuid;
  v_tz text;
  v_limit integer := 20;
  v_prev_from timestamptz;
  v_days numeric;
BEGIN
  -- Acesso primeiro: sem admin/reports.view nem valida filtro.
  IF v_uid IS NULL
     OR NOT (public.has_role(v_uid, 'admin')
             OR public.has_permission(v_uid, 'reports.view')) THEN
    RAISE EXCEPTION 'bi_forbidden' USING ERRCODE = '42501';
  END IF;

  IF _from IS NULL OR _to IS NULL OR _to <= _from THEN
    RAISE EXCEPTION 'bi_invalid_filter: period' USING ERRCODE = '22023';
  END IF;
  IF _to - _from > interval '731 days' THEN
    RAISE EXCEPTION 'bi_invalid_filter: period_too_long'
      USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(v_filters) <> 'object' THEN
    RAISE EXCEPTION 'bi_invalid_filter: filters' USING ERRCODE = '22023';
  END IF;
  IF v_status IS NOT NULL AND v_status NOT IN (
    'pending_confirmation', 'confirmed', 'preparing', 'ready_for_delivery',
    'out_for_delivery', 'delivered', 'cancelled') THEN
    RAISE EXCEPTION 'bi_invalid_filter: status' USING ERRCODE = '22023';
  END IF;
  -- 'statuses' (array) é aceito além de 'status' (único).
  IF jsonb_typeof(v_filters->'statuses') = 'array' THEN
    SELECT array_agg(x) INTO v_statuses
    FROM jsonb_array_elements_text(v_filters->'statuses') AS x;
    IF v_statuses IS NOT NULL AND NOT (v_statuses <@ ARRAY[
      'pending_confirmation', 'confirmed', 'preparing',
      'ready_for_delivery', 'out_for_delivery', 'delivered',
      'cancelled']) THEN
      RAISE EXCEPTION 'bi_invalid_filter: statuses' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF v_channel IS NOT NULL AND v_channel NOT IN ('delivery', 'pickup') THEN
    RAISE EXCEPTION 'bi_invalid_filter: channel' USING ERRCODE = '22023';
  END IF;
  IF nullif(v_filters->>'store_id', '') IS NOT NULL THEN
    BEGIN
      v_store_id := (v_filters->>'store_id')::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'bi_invalid_filter: store_id' USING ERRCODE = '22023';
    END;
  END IF;
  IF nullif(v_filters->>'limit', '') IS NOT NULL THEN
    IF (v_filters->>'limit') !~ '^[0-9]{1,3}$' THEN
      RAISE EXCEPTION 'bi_invalid_filter: limit' USING ERRCODE = '22023';
    END IF;
    v_limit := least(greatest((v_filters->>'limit')::integer, 1), 100);
  END IF;

  -- Região: dígitos = prefixo de CEP; senão nome/id de zona existente.
  IF v_region IS NOT NULL THEN
    IF v_region ~ '^[0-9][0-9-]*$' THEN
      v_region_digits := regexp_replace(v_region, '[^0-9]', '', 'g');
      IF char_length(v_region_digits) NOT BETWEEN 1 AND 8 THEN
        RAISE EXCEPTION 'bi_invalid_filter: region' USING ERRCODE = '22023';
      END IF;
    ELSE
      SELECT z.id INTO v_zone_id
      FROM public.delivery_zones z
      WHERE lower(z.name) = lower(v_region) OR z.id::text = v_region
      ORDER BY z.active DESC
      LIMIT 1;
      IF v_zone_id IS NULL THEN
        RAISE EXCEPTION 'bi_invalid_filter: region' USING ERRCODE = '22023';
      END IF;
    END IF;
  END IF;

  -- Timezone: filtro explícito (validado) > loja > America/Sao_Paulo.
  v_tz := nullif(btrim(coalesce(v_filters->>'timezone', '')), '');
  IF v_tz IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = v_tz) THEN
      RAISE EXCEPTION 'bi_invalid_filter: timezone' USING ERRCODE = '22023';
    END IF;
  ELSE
    SELECT s.timezone INTO v_tz
    FROM public.stores s
    WHERE (v_store_id IS NOT NULL AND s.id = v_store_id)
       OR (v_store_id IS NULL AND s.active)
    ORDER BY (s.id = v_store_id) DESC NULLS LAST, s.created_at
    LIMIT 1;
    IF v_tz IS NULL
       OR NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = v_tz) THEN
      v_tz := 'America/Sao_Paulo';
    END IF;
  END IF;

  v_prev_from := _from - (_to - _from);
  v_days := extract(epoch FROM (_to - _from)) / 86400.0;

  RETURN (
  WITH
  -- Pedidos que passam nos filtros NÃO temporais. O período entra depois,
  -- p/ caixa (paid_at) e coorte (created_at) reusarem o mesmo escopo.
  scope_orders AS (
    SELECT o.id, o.user_id, o.status, o.fulfillment_type, o.payment_method,
           o.subtotal, o.discount, o.delivery_fee, o.total,
           o.delivery_cep, o.delivery_date, o.delivery_slot,
           o.delivered_at, o.created_at, o.store_id
    FROM public.orders o
    WHERE (v_store_id IS NULL OR o.store_id = v_store_id)
      AND (v_status IS NULL OR o.status = v_status)
      AND (v_statuses IS NULL OR o.status = ANY (v_statuses))
      AND (v_channel IS NULL OR o.fulfillment_type = v_channel)
      AND (v_region_digits IS NULL
           OR o.delivery_cep LIKE v_region_digits || '%')
      AND (v_zone_id IS NULL OR EXISTS (
             SELECT 1 FROM public.delivery_zones z
             WHERE z.id = v_zone_id
               AND o.delivery_cep BETWEEN z.cep_start AND z.cep_end))
      AND ((v_department IS NULL AND v_category IS NULL
            AND v_product_id IS NULL)
           OR EXISTS (
             SELECT 1
             FROM public.order_items oi
             JOIN public.products p ON p.id = oi.product_id
             WHERE oi.order_id = o.id
               AND (v_product_id IS NULL OR oi.product_id = v_product_id)
               AND (v_department IS NULL
                    OR p.category_slug = v_department
                    OR lower(coalesce(p.category_name, ''))
                       = lower(v_department)
                    OR EXISTS (SELECT 1 FROM public.categories c
                               WHERE c.slug = p.category_slug
                                 AND lower(c.name) = lower(v_department)))
               AND (v_category IS NULL
                    OR p.category_slug = v_category
                    OR lower(coalesce(p.subcategory, ''))
                       = lower(v_category)
                    OR lower(coalesce(p.category_name, ''))
                       = lower(v_category))))
  ),
  period_orders AS (
    SELECT * FROM scope_orders
    WHERE created_at >= _from AND created_at < _to
  ),
  prev_orders AS (
    SELECT * FROM scope_orders
    WHERE created_at >= v_prev_from AND created_at < _from
  ),
  -- Itens que casam com os filtros de item, só de pedidos confirmados.
  confirmed_items AS (
    SELECT oi.order_id, oi.product_id, oi.product_name, oi.quantity,
           round(oi.subtotal * 100)::bigint AS subtotal_cents,
           p.category_slug, p.category_name, p.subcategory
    FROM public.order_items oi
    JOIN period_orders o ON o.id = oi.order_id
    JOIN public.products p ON p.id = oi.product_id
    WHERE o.status IN ('confirmed', 'preparing', 'ready_for_delivery',
                       'out_for_delivery', 'delivered')
      AND (v_product_id IS NULL OR oi.product_id = v_product_id)
      AND (v_department IS NULL
           OR p.category_slug = v_department
           OR lower(coalesce(p.category_name, '')) = lower(v_department)
           OR EXISTS (SELECT 1 FROM public.categories c
                      WHERE c.slug = p.category_slug
                        AND lower(c.name) = lower(v_department)))
      AND (v_category IS NULL
           OR p.category_slug = v_category
           OR lower(coalesce(p.subcategory, '')) = lower(v_category)
           OR lower(coalesce(p.category_name, '')) = lower(v_category))
  ),
  prev_confirmed_items AS (
    SELECT oi.quantity
    FROM public.order_items oi
    JOIN prev_orders o ON o.id = oi.order_id
    JOIN public.products p ON p.id = oi.product_id
    WHERE o.status IN ('confirmed', 'preparing', 'ready_for_delivery',
                       'out_for_delivery', 'delivered')
      AND (v_product_id IS NULL OR oi.product_id = v_product_id)
      AND (v_department IS NULL
           OR p.category_slug = v_department
           OR lower(coalesce(p.category_name, '')) = lower(v_department)
           OR EXISTS (SELECT 1 FROM public.categories c
                      WHERE c.slug = p.category_slug
                        AND lower(c.name) = lower(v_department)))
      AND (v_category IS NULL
           OR p.category_slug = v_category
           OR lower(coalesce(p.subcategory, '')) = lower(v_category)
           OR lower(coalesce(p.category_name, '')) = lower(v_category))
  ),
  kpi AS (
    SELECT
      count(*) AS realizados,
      count(*) FILTER (WHERE status IN ('confirmed', 'preparing',
        'ready_for_delivery', 'out_for_delivery', 'delivered'))
        AS confirmados,
      count(*) FILTER (WHERE status = 'cancelled') AS cancelados,
      count(*) FILTER (WHERE status = 'pending_confirmation') AS pendentes,
      count(*) FILTER (WHERE status = 'delivered') AS entregues,
      coalesce(sum(round(subtotal * 100)::bigint) FILTER (WHERE status IN
        ('confirmed', 'preparing', 'ready_for_delivery',
         'out_for_delivery', 'delivered')), 0) AS bruto_cents,
      coalesce(sum(round(discount * 100)::bigint) FILTER (WHERE status IN
        ('confirmed', 'preparing', 'ready_for_delivery',
         'out_for_delivery', 'delivered')), 0) AS descontos_cents,
      coalesce(sum(round(delivery_fee * 100)::bigint) FILTER (WHERE status IN
        ('confirmed', 'preparing', 'ready_for_delivery',
         'out_for_delivery', 'delivered')), 0) AS frete_cents,
      coalesce(sum(round(total * 100)::bigint) FILTER (WHERE status IN
        ('confirmed', 'preparing', 'ready_for_delivery',
         'out_for_delivery', 'delivered')), 0) AS liquido_cents,
      coalesce(sum(round(total * 100)::bigint) FILTER
        (WHERE status = 'cancelled'), 0) AS cancelado_cents
    FROM period_orders
  ),
  kpi_prev AS (
    SELECT
      count(*) AS realizados,
      count(*) FILTER (WHERE status IN ('confirmed', 'preparing',
        'ready_for_delivery', 'out_for_delivery', 'delivered'))
        AS confirmados,
      count(*) FILTER (WHERE status = 'cancelled') AS cancelados,
      coalesce(sum(round(subtotal * 100)::bigint) FILTER (WHERE status IN
        ('confirmed', 'preparing', 'ready_for_delivery',
         'out_for_delivery', 'delivered')), 0) AS bruto_cents,
      coalesce(sum(round(discount * 100)::bigint) FILTER (WHERE status IN
        ('confirmed', 'preparing', 'ready_for_delivery',
         'out_for_delivery', 'delivered')), 0) AS descontos_cents,
      coalesce(sum(round(delivery_fee * 100)::bigint) FILTER (WHERE status IN
        ('confirmed', 'preparing', 'ready_for_delivery',
         'out_for_delivery', 'delivered')), 0) AS frete_cents,
      coalesce(sum(round(total * 100)::bigint) FILTER (WHERE status IN
        ('confirmed', 'preparing', 'ready_for_delivery',
         'out_for_delivery', 'delivered')), 0) AS liquido_cents
    FROM prev_orders
  ),
  units AS (
    SELECT coalesce(sum(quantity), 0) AS unidades,
           coalesce(sum(subtotal_cents), 0) AS itens_cents
    FROM confirmed_items
  ),
  units_prev AS (
    SELECT coalesce(sum(quantity), 0) AS unidades
    FROM prev_confirmed_items
  ),
  -- Caixa: pago no período, qualquer data de criação do pedido.
  payments_cash AS (
    SELECT pt.method, pt.channel, pt.amount_cents, pt.fee_cents,
           pt.refunded_cents
    FROM public.payment_transactions pt
    JOIN scope_orders o ON o.id = pt.order_id
    WHERE NOT pt.sandbox
      AND pt.status IN ('paid', 'partially_refunded')
      AND pt.paid_at >= _from AND pt.paid_at < _to
  ),
  payments_cash_prev AS (
    SELECT coalesce(sum(amount_cents - refunded_cents), 0) AS recebido_cents
    FROM public.payment_transactions pt
    JOIN scope_orders o ON o.id = pt.order_id
    WHERE NOT pt.sandbox
      AND pt.status IN ('paid', 'partially_refunded')
      AND pt.paid_at >= v_prev_from AND pt.paid_at < _from
  ),
  payments_cohort AS (
    SELECT coalesce(sum(pt.amount_cents - pt.refunded_cents), 0)
             AS recebido_cents,
           coalesce(sum(pt.fee_cents), 0) AS taxas_cents,
           count(*) AS transacoes
    FROM public.payment_transactions pt
    JOIN period_orders o ON o.id = pt.order_id
    WHERE NOT pt.sandbox
      AND pt.status IN ('paid', 'partially_refunded')
  ),
  refunds_done AS (
    SELECT pr.reason, pr.amount_cents
    FROM public.payment_refunds pr
    JOIN scope_orders o ON o.id = pr.order_id
    WHERE NOT pr.sandbox AND pr.status = 'succeeded'
      AND pr.processed_at >= _from AND pr.processed_at < _to
  ),
  refunds_open AS (
    SELECT count(*) AS qtd,
           coalesce(sum(pr.amount_cents), 0) AS valor_cents
    FROM public.payment_refunds pr
    JOIN scope_orders o ON o.id = pr.order_id
    WHERE NOT pr.sandbox AND pr.status IN ('requested', 'processing')
      AND pr.requested_at >= _from AND pr.requested_at < _to
  ),
  -- Custo ATUAL (sem snapshot): margem só do subconjunto com custo.
  cost_agg AS (
    SELECT
      coalesce(sum(ci.quantity), 0) AS unidades_total,
      coalesce(sum(ci.quantity) FILTER (WHERE pc.product_id IS NOT NULL), 0)
        AS unidades_com_custo,
      coalesce(sum(ci.subtotal_cents), 0) AS receita_itens_cents,
      coalesce(sum(ci.subtotal_cents)
        FILTER (WHERE pc.product_id IS NOT NULL), 0)
        AS receita_com_custo_cents,
      coalesce(sum(round(pc.cost_price * 100)::bigint * ci.quantity)
        FILTER (WHERE pc.product_id IS NOT NULL), 0) AS custo_cents
    FROM confirmed_items ci
    LEFT JOIN public.product_costs pc ON pc.product_id = ci.product_id
  ),
  by_product AS (
    SELECT coalesce(jsonb_agg(row ORDER BY (row->>'revenue_cents')::bigint
             DESC, row->>'product_id'), '[]'::jsonb) AS data
    FROM (
      SELECT jsonb_build_object(
        'product_id', ci.product_id,
        'name', max(ci.product_name),
        'department', max(ci.category_slug),
        'category', max(coalesce(ci.subcategory, ci.category_name,
                                 ci.category_slug)),
        'units', sum(ci.quantity),
        'orders', count(DISTINCT ci.order_id),
        'revenue_cents', sum(ci.subtotal_cents),
        'share_pct', CASE WHEN (SELECT itens_cents FROM units) > 0
          THEN round(100.0 * sum(ci.subtotal_cents)
                     / (SELECT itens_cents FROM units), 2) END
      ) AS row
      FROM confirmed_items ci
      GROUP BY ci.product_id
      ORDER BY sum(ci.subtotal_cents) DESC, ci.product_id
      LIMIT v_limit
    ) s
  ),
  by_department AS (
    SELECT coalesce(jsonb_agg(row ORDER BY (row->>'revenue_cents')::bigint
             DESC), '[]'::jsonb) AS data
    FROM (
      SELECT jsonb_build_object(
        'department', ci.category_slug,
        'name', coalesce(max(c.name), max(ci.category_name),
                         ci.category_slug),
        'units', sum(ci.quantity),
        'orders', count(DISTINCT ci.order_id),
        'revenue_cents', sum(ci.subtotal_cents),
        'share_pct', CASE WHEN (SELECT itens_cents FROM units) > 0
          THEN round(100.0 * sum(ci.subtotal_cents)
                     / (SELECT itens_cents FROM units), 2) END
      ) AS row
      FROM confirmed_items ci
      LEFT JOIN public.categories c ON c.slug = ci.category_slug
      GROUP BY ci.category_slug
    ) s
  ),
  by_category AS (
    SELECT coalesce(jsonb_agg(row ORDER BY (row->>'revenue_cents')::bigint
             DESC), '[]'::jsonb) AS data
    FROM (
      SELECT jsonb_build_object(
        'category', coalesce(ci.subcategory, ci.category_name,
                             ci.category_slug),
        'department', ci.category_slug,
        'units', sum(ci.quantity),
        'orders', count(DISTINCT ci.order_id),
        'revenue_cents', sum(ci.subtotal_cents),
        'share_pct', CASE WHEN (SELECT itens_cents FROM units) > 0
          THEN round(100.0 * sum(ci.subtotal_cents)
                     / (SELECT itens_cents FROM units), 2) END
      ) AS row
      FROM confirmed_items ci
      GROUP BY coalesce(ci.subcategory, ci.category_name, ci.category_slug),
               ci.category_slug
    ) s
  ),
  by_status AS (
    SELECT coalesce(jsonb_agg(row ORDER BY row->>'status'), '[]'::jsonb)
             AS data
    FROM (
      SELECT jsonb_build_object(
        'status', status, 'orders', count(*),
        'total_cents', coalesce(sum(round(total * 100)::bigint), 0)) AS row
      FROM period_orders GROUP BY status
    ) s
  ),
  by_channel AS (
    SELECT coalesce(jsonb_agg(row ORDER BY row->>'channel'), '[]'::jsonb)
             AS data
    FROM (
      SELECT jsonb_build_object(
        'channel', fulfillment_type,
        'orders', count(*),
        'confirmed', count(*) FILTER (WHERE status IN ('confirmed',
          'preparing', 'ready_for_delivery', 'out_for_delivery',
          'delivered')),
        'net_sales_cents', coalesce(sum(round(total * 100)::bigint)
          FILTER (WHERE status IN ('confirmed', 'preparing',
            'ready_for_delivery', 'out_for_delivery', 'delivered')), 0),
        'freight_cents', coalesce(sum(round(delivery_fee * 100)::bigint)
          FILTER (WHERE status IN ('confirmed', 'preparing',
            'ready_for_delivery', 'out_for_delivery', 'delivered')), 0)
      ) AS row
      FROM period_orders GROUP BY fulfillment_type
    ) s
  ),
  by_payment_method AS (
    SELECT coalesce(jsonb_agg(row ORDER BY row->>'method'), '[]'::jsonb)
             AS data
    FROM (
      SELECT jsonb_build_object(
        'method', coalesce(payment_method, 'unknown'),
        'confirmed_orders', count(*),
        'net_sales_cents',
          coalesce(sum(round(total * 100)::bigint), 0)) AS row
      FROM period_orders
      WHERE status IN ('confirmed', 'preparing', 'ready_for_delivery',
                       'out_for_delivery', 'delivered')
      GROUP BY coalesce(payment_method, 'unknown')
    ) s
  ),
  by_region AS (
    SELECT coalesce(jsonb_agg(row ORDER BY (row->>'orders')::bigint DESC),
             '[]'::jsonb) AS data
    FROM (
      SELECT jsonb_build_object(
        'zone', coalesce(z.name, 'sem_zona'),
        'orders', count(*),
        'confirmed', count(*) FILTER (WHERE o.status IN ('confirmed',
          'preparing', 'ready_for_delivery', 'out_for_delivery',
          'delivered')),
        'net_sales_cents', coalesce(sum(round(o.total * 100)::bigint)
          FILTER (WHERE o.status IN ('confirmed', 'preparing',
            'ready_for_delivery', 'out_for_delivery', 'delivered')), 0)
      ) AS row
      FROM period_orders o
      LEFT JOIN LATERAL (
        SELECT zz.name FROM public.delivery_zones zz
        WHERE zz.active AND o.delivery_cep IS NOT NULL
          AND o.delivery_cep BETWEEN zz.cep_start AND zz.cep_end
        ORDER BY zz.cep_start LIMIT 1
      ) z ON true
      WHERE o.fulfillment_type = 'delivery'
      GROUP BY coalesce(z.name, 'sem_zona')
    ) s
  ),
  by_cep_prefix AS (
    SELECT coalesce(jsonb_agg(row ORDER BY (row->>'orders')::bigint DESC),
             '[]'::jsonb) AS data
    FROM (
      SELECT jsonb_build_object(
        'cep_prefix_3', left(o.delivery_cep, 3),
        'orders', count(*),
        'net_sales_cents', coalesce(sum(round(o.total * 100)::bigint)
          FILTER (WHERE o.status IN ('confirmed', 'preparing',
            'ready_for_delivery', 'out_for_delivery', 'delivered')), 0)
      ) AS row
      FROM period_orders o
      WHERE o.delivery_cep IS NOT NULL
      GROUP BY left(o.delivery_cep, 3)
      ORDER BY count(*) DESC, left(o.delivery_cep, 3)
      LIMIT v_limit
    ) s
  ),
  hour_agg AS (
    SELECT extract(hour FROM created_at AT TIME ZONE v_tz)::integer AS h,
           count(*) AS pedidos,
           coalesce(sum(round(total * 100)::bigint), 0) AS liquido_cents
    FROM period_orders
    WHERE status IN ('confirmed', 'preparing', 'ready_for_delivery',
                     'out_for_delivery', 'delivered')
    GROUP BY 1
  ),
  by_hour AS (
    SELECT jsonb_agg(jsonb_build_object(
             'hour', g.h,
             'confirmed_orders', coalesce(a.pedidos, 0),
             'net_sales_cents', coalesce(a.liquido_cents, 0))
           ORDER BY g.h) AS data
    FROM generate_series(0, 23) AS g(h)
    LEFT JOIN hour_agg a ON a.h = g.h
  ),
  weekday_agg AS (
    SELECT extract(dow FROM created_at AT TIME ZONE v_tz)::integer AS d,
           count(*) AS pedidos,
           coalesce(sum(round(total * 100)::bigint), 0) AS liquido_cents
    FROM period_orders
    WHERE status IN ('confirmed', 'preparing', 'ready_for_delivery',
                     'out_for_delivery', 'delivered')
    GROUP BY 1
  ),
  by_weekday AS (
    SELECT jsonb_agg(jsonb_build_object(
             'weekday', g.d,
             'label', (ARRAY['domingo', 'segunda', 'terca', 'quarta',
                             'quinta', 'sexta', 'sabado'])[g.d + 1],
             'confirmed_orders', coalesce(a.pedidos, 0),
             'net_sales_cents', coalesce(a.liquido_cents, 0))
           ORDER BY g.d) AS data
    FROM generate_series(0, 6) AS g(d)
    LEFT JOIN weekday_agg a ON a.d = g.d
  ),
  day_agg AS (
    SELECT (created_at AT TIME ZONE v_tz)::date AS dia,
           count(*) AS pedidos,
           count(*) FILTER (WHERE status IN ('confirmed', 'preparing',
             'ready_for_delivery', 'out_for_delivery', 'delivered'))
             AS confirmados,
           count(*) FILTER (WHERE status = 'cancelled') AS cancelados,
           coalesce(sum(round(total * 100)::bigint) FILTER (WHERE status IN
             ('confirmed', 'preparing', 'ready_for_delivery',
              'out_for_delivery', 'delivered')), 0) AS liquido_cents
    FROM period_orders
    GROUP BY 1
  ),
  by_day AS (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
             'date', g.dia::date,
             'orders', coalesce(a.pedidos, 0),
             'confirmed_orders', coalesce(a.confirmados, 0),
             'cancelled_orders', coalesce(a.cancelados, 0),
             'net_sales_cents', coalesce(a.liquido_cents, 0))
           ORDER BY g.dia), '[]'::jsonb) AS data
    FROM generate_series((_from AT TIME ZONE v_tz)::date,
                         ((_to - interval '1 microsecond')
                           AT TIME ZONE v_tz)::date,
                         interval '1 day') AS g(dia)
    LEFT JOIN day_agg a ON a.dia = g.dia::date
  ),
  fees_by_method AS (
    SELECT coalesce(jsonb_agg(row ORDER BY row->>'method'), '[]'::jsonb)
             AS data
    FROM (
      SELECT jsonb_build_object(
        'method', method, 'channel', channel,
        'transactions', count(*),
        'amount_cents', sum(amount_cents),
        'fee_cents', sum(fee_cents),
        'refunded_cents', sum(refunded_cents),
        'received_cents', sum(amount_cents - refunded_cents)) AS row
      FROM payments_cash
      GROUP BY method, channel
    ) s
  ),
  refunds_by_reason AS (
    SELECT coalesce(jsonb_agg(row ORDER BY row->>'reason'), '[]'::jsonb)
             AS data
    FROM (
      SELECT jsonb_build_object(
        'reason', reason, 'refunds', count(*),
        'amount_cents', sum(amount_cents)) AS row
      FROM refunds_done GROUP BY reason
    ) s
  ),
  -- Estoque: escopo de produto (filtros de item/loja; status/canal/região
  -- não se aplicam a saldo).
  product_scope AS (
    SELECT p.id, p.name, p.category_slug, p.min_stock, p.stock_tracking,
           p.active
    FROM public.products p
    WHERE p.active
      AND (v_store_id IS NULL OR p.store_id = v_store_id)
      AND (v_product_id IS NULL OR p.id = v_product_id)
      AND (v_department IS NULL
           OR p.category_slug = v_department
           OR lower(coalesce(p.category_name, '')) = lower(v_department)
           OR EXISTS (SELECT 1 FROM public.categories c
                      WHERE c.slug = p.category_slug
                        AND lower(c.name) = lower(v_department)))
      AND (v_category IS NULL
           OR p.category_slug = v_category
           OR lower(coalesce(p.subcategory, '')) = lower(v_category)
           OR lower(coalesce(p.category_name, '')) = lower(v_category))
  ),
  balances AS (
    SELECT ps.id AS product_id, ps.name, ps.min_stock,
           sum(ib.physical_qty) AS physical_qty,
           sum(ib.reserved_qty) AS reserved_qty,
           sum(ib.blocked_qty) AS blocked_qty,
           max(greatest(ib.min_qty, coalesce(ps.min_stock, 0))) AS min_qty
    FROM product_scope ps
    JOIN public.inventory_balances ib ON ib.product_id = ps.id
    WHERE ps.stock_tracking = 'tracked'
    GROUP BY ps.id, ps.name, ps.min_stock
  ),
  stock_kpi AS (
    SELECT
      (SELECT count(*) FROM product_scope
        WHERE stock_tracking = 'tracked') AS tracked_products,
      (SELECT count(*) FROM product_scope ps
        WHERE ps.stock_tracking = 'tracked'
          AND NOT EXISTS (SELECT 1 FROM public.inventory_balances ib
                          WHERE ib.product_id = ps.id))
        AS tracked_without_balance,
      coalesce(sum(physical_qty), 0) AS physical_units,
      count(*) FILTER (WHERE physical_qty IS NOT NULL
        AND physical_qty - reserved_qty - blocked_qty <= 0)
        AS rupture_products,
      count(*) FILTER (WHERE physical_qty IS NOT NULL AND min_qty > 0
        AND physical_qty <= min_qty) AS below_minimum_products
    FROM balances
  ),
  rupture_list AS (
    SELECT coalesce(jsonb_agg(row ORDER BY row->>'product_id'),
             '[]'::jsonb) AS data
    FROM (
      SELECT jsonb_build_object(
        'product_id', product_id, 'name', name,
        'physical_qty', physical_qty,
        'available_qty', physical_qty - reserved_qty - blocked_qty) AS row
      FROM balances
      WHERE physical_qty IS NOT NULL
        AND physical_qty - reserved_qty - blocked_qty <= 0
      ORDER BY product_id LIMIT v_limit
    ) s
  ),
  below_minimum_list AS (
    SELECT coalesce(jsonb_agg(row ORDER BY row->>'product_id'),
             '[]'::jsonb) AS data
    FROM (
      SELECT jsonb_build_object(
        'product_id', product_id, 'name', name,
        'physical_qty', physical_qty, 'min_qty', min_qty) AS row
      FROM balances
      WHERE physical_qty IS NOT NULL AND min_qty > 0
        AND physical_qty <= min_qty
      ORDER BY product_id LIMIT v_limit
    ) s
  ),
  no_movement AS (
    SELECT ps.id, ps.name
    FROM product_scope ps
    WHERE ps.stock_tracking = 'tracked'
      AND NOT EXISTS (SELECT 1 FROM public.stock_movements sm
                      WHERE sm.product_id = ps.id
                        AND sm.created_at >= _from
                        AND sm.created_at < _to)
  ),
  no_movement_list AS (
    SELECT coalesce(jsonb_agg(row ORDER BY row->>'product_id'),
             '[]'::jsonb) AS data
    FROM (
      SELECT jsonb_build_object('product_id', id, 'name', name) AS row
      FROM no_movement ORDER BY id LIMIT v_limit
    ) s
  ),
  movements AS (
    SELECT sm.movement_type, sm.qty_delta
    FROM public.stock_movements sm
    JOIN product_scope ps ON ps.id = sm.product_id
    WHERE sm.created_at >= _from AND sm.created_at < _to
  ),
  lots AS (
    SELECT sl.product_id, ps.name, sl.lot_code, sl.qty, sl.expires_on,
           sl.status
    FROM public.stock_lots sl
    JOIN product_scope ps ON ps.id = sl.product_id
    WHERE sl.status = 'active' AND sl.qty > 0
  ),
  expiring_list AS (
    SELECT coalesce(jsonb_agg(row ORDER BY row->>'expires_on'),
             '[]'::jsonb) AS data
    FROM (
      SELECT jsonb_build_object(
        'product_id', product_id, 'name', name, 'lot_code', lot_code,
        'qty', qty, 'expires_on', expires_on) AS row
      FROM lots
      WHERE expires_on IS NOT NULL
        AND expires_on <= (now() AT TIME ZONE v_tz)::date + 30
      ORDER BY expires_on, product_id LIMIT v_limit
    ) s
  ),
  -- Operação: atraso = fim da faixa (delivery_date + end_hour no timezone
  -- da loja) já passou. Abertas = snapshot agora; entregues com atraso =
  -- delivered_at depois do fim da faixa, pedidos criados no período.
  late AS (
    SELECT
      (SELECT count(*)
       FROM scope_orders o
       JOIN public.delivery_slots ds ON ds.id = o.delivery_slot
       WHERE o.status IN ('confirmed', 'preparing', 'ready_for_delivery',
                          'out_for_delivery')
         AND ((o.delivery_date
               + make_interval(hours => ds.end_hour))::timestamp
              AT TIME ZONE v_tz) < now()) AS open_late,
      (SELECT count(*)
       FROM period_orders o
       JOIN public.delivery_slots ds ON ds.id = o.delivery_slot
       WHERE o.status = 'delivered' AND o.delivered_at IS NOT NULL
         AND o.delivered_at > ((o.delivery_date
               + make_interval(hours => ds.end_hour))::timestamp
              AT TIME ZONE v_tz)) AS delivered_late,
      (SELECT count(*) FROM period_orders
        WHERE status = 'delivered' AND delivered_at IS NOT NULL)
        AS delivered_with_timestamp
  ),
  slot_occupancy AS (
    SELECT coalesce(jsonb_agg(row ORDER BY row->>'slot_id'), '[]'::jsonb)
             AS data
    FROM (
      SELECT jsonb_build_object(
        'slot_id', ds.id, 'label', ds.label,
        'capacity_per_day', ds.capacity,
        'slot_days', sd.slot_days,
        'capacity_total', ds.capacity * sd.slot_days,
        'orders', coalesce(oc.pedidos, 0),
        'occupancy_pct', CASE WHEN ds.capacity * sd.slot_days > 0
          THEN round(100.0 * coalesce(oc.pedidos, 0)
                     / (ds.capacity * sd.slot_days), 2) END) AS row
      FROM public.delivery_slots ds
      CROSS JOIN LATERAL (
        SELECT count(*) AS slot_days
        FROM generate_series((_from AT TIME ZONE v_tz)::date,
                             ((_to - interval '1 microsecond')
                               AT TIME ZONE v_tz)::date,
                             interval '1 day') AS g(dia)
        WHERE extract(dow FROM g.dia)::integer = ANY (ds.weekdays)
      ) sd
      LEFT JOIN LATERAL (
        SELECT count(*) AS pedidos
        FROM scope_orders o
        WHERE o.delivery_slot = ds.id AND o.status <> 'cancelled'
          AND o.delivery_date >= (_from AT TIME ZONE v_tz)::date
          AND o.delivery_date <= ((_to - interval '1 microsecond')
                                   AT TIME ZONE v_tz)::date
      ) oc ON true
      WHERE ds.active
    ) s
  ),
  -- Clientes: só contagens; nenhum identificador de cliente sai.
  customer_orders AS (
    SELECT user_id, count(*) AS pedidos,
           sum(round(total * 100)::bigint) AS liquido_cents
    FROM period_orders
    WHERE user_id IS NOT NULL
      AND status IN ('confirmed', 'preparing', 'ready_for_delivery',
                     'out_for_delivery', 'delivered')
    GROUP BY user_id
  ),
  customer_first AS (
    SELECT user_id, min(created_at) AS first_at
    FROM scope_orders
    WHERE user_id IS NOT NULL
      AND status IN ('confirmed', 'preparing', 'ready_for_delivery',
                     'out_for_delivery', 'delivered')
    GROUP BY user_id
  ),
  customers AS (
    SELECT
      (SELECT count(*) FROM customer_orders) AS active_customers,
      (SELECT count(*) FROM period_orders
        WHERE user_id IS NULL
          AND status IN ('confirmed', 'preparing', 'ready_for_delivery',
                         'out_for_delivery', 'delivered'))
        AS guest_confirmed_orders,
      (SELECT count(*) FROM customer_orders WHERE pedidos >= 2)
        AS repeat_customers,
      (SELECT count(*) FROM customer_orders WHERE pedidos = 1)
        AS one_order_customers,
      (SELECT count(*) FROM customer_orders WHERE pedidos = 2)
        AS two_order_customers,
      (SELECT count(*) FROM customer_orders WHERE pedidos >= 3)
        AS three_plus_order_customers,
      (SELECT coalesce(round(avg(pedidos), 2), 0) FROM customer_orders)
        AS avg_orders_per_customer,
      (SELECT count(*) FROM customer_orders co
        JOIN customer_first cf ON cf.user_id = co.user_id
        WHERE cf.first_at >= _from) AS new_customers,
      (SELECT count(*) FROM customer_orders co
        JOIN customer_first cf ON cf.user_id = co.user_id
        WHERE cf.first_at < _from) AS returning_customers
  ),
  coupons AS (
    SELECT
      count(*) FILTER (WHERE pr.status = 'redeemed'
        AND pr.redeemed_at >= _from AND pr.redeemed_at < _to) AS redeemed,
      coalesce(sum(pr.discount_cents) FILTER (WHERE pr.status = 'redeemed'
        AND pr.redeemed_at >= _from AND pr.redeemed_at < _to), 0)
        AS discount_cents,
      count(DISTINCT pr.order_id) FILTER (WHERE pr.status = 'redeemed'
        AND pr.redeemed_at >= _from AND pr.redeemed_at < _to)
        AS orders_with_coupon,
      count(*) FILTER (WHERE pr.status = 'released'
        AND pr.released_at >= _from AND pr.released_at < _to) AS released
    FROM public.promotion_redemptions pr
    JOIN scope_orders o ON o.id = pr.order_id
  ),
  coupons_by_code AS (
    SELECT coalesce(jsonb_agg(row ORDER BY (row->>'redemptions')::bigint
             DESC), '[]'::jsonb) AS data
    FROM (
      SELECT jsonb_build_object(
        'coupon_code', pr.coupon_code,
        'redemptions', count(*),
        'discount_cents', sum(pr.discount_cents)) AS row
      FROM public.promotion_redemptions pr
      JOIN scope_orders o ON o.id = pr.order_id
      WHERE pr.status = 'redeemed' AND pr.coupon_code IS NOT NULL
        AND pr.redeemed_at >= _from AND pr.redeemed_at < _to
      GROUP BY pr.coupon_code
      ORDER BY count(*) DESC, pr.coupon_code
      LIMIT v_limit
    ) s
  ),
  loyalty AS (
    SELECT
      coalesce(sum(points) FILTER (WHERE kind = 'earn'
        AND status = 'confirmed'), 0) AS points_earned,
      coalesce(abs(sum(points) FILTER (WHERE kind = 'redeem'
        AND status = 'confirmed')), 0) AS points_redeemed,
      coalesce(abs(sum(points) FILTER (WHERE kind = 'expire'
        AND status = 'confirmed')), 0) AS points_expired,
      count(DISTINCT user_id) FILTER (WHERE status = 'confirmed')
        AS active_customers
    FROM public.loyalty_transactions
    WHERE created_at >= _from AND created_at < _to
  ),
  loyalty_redemptions AS (
    SELECT count(*) AS redemptions,
           coalesce(sum(olr.points), 0) AS points,
           coalesce(sum(olr.discount_cents), 0) AS discount_cents
    FROM public.order_loyalty_redemptions olr
    JOIN scope_orders o ON o.id = olr.order_id
    WHERE olr.reversed_at IS NULL
      AND olr.created_at >= _from AND olr.created_at < _to
  ),
  recurrence AS (
    SELECT
      (SELECT count(*) FROM public.subscriptions s
        WHERE s.status = 'active'
          AND (v_product_id IS NULL OR s.product_id = v_product_id
               OR EXISTS (SELECT 1 FROM public.subscription_items si
                          WHERE si.subscription_id = s.id
                            AND si.product_id = v_product_id)))
        AS active_subscriptions,
      (SELECT count(*) FROM public.subscriptions s
        WHERE s.status = 'paused'
          AND (v_product_id IS NULL OR s.product_id = v_product_id
               OR EXISTS (SELECT 1 FROM public.subscription_items si
                          WHERE si.subscription_id = s.id
                            AND si.product_id = v_product_id)))
        AS paused_subscriptions,
      (SELECT count(*) FROM public.subscriptions s
        WHERE s.created_at >= _from AND s.created_at < _to
          AND (v_product_id IS NULL OR s.product_id = v_product_id
               OR EXISTS (SELECT 1 FROM public.subscription_items si
                          WHERE si.subscription_id = s.id
                            AND si.product_id = v_product_id)))
        AS new_subscriptions,
      (SELECT count(*) FROM public.subscription_occurrences so
        WHERE so.occurrence_date >= (_from AT TIME ZONE v_tz)::date
          AND so.occurrence_date <= ((_to - interval '1 microsecond')
                                      AT TIME ZONE v_tz)::date)
        AS occurrences,
      (SELECT count(*) FROM public.subscription_occurrences so
        WHERE so.status = 'confirmed'
          AND so.occurrence_date >= (_from AT TIME ZONE v_tz)::date
          AND so.occurrence_date <= ((_to - interval '1 microsecond')
                                      AT TIME ZONE v_tz)::date)
        AS confirmed_occurrences,
      (SELECT coalesce(sum(so.total_cents), 0)
        FROM public.subscription_occurrences so
        WHERE so.status = 'confirmed'
          AND so.occurrence_date >= (_from AT TIME ZONE v_tz)::date
          AND so.occurrence_date <= ((_to - interval '1 microsecond')
                                      AT TIME ZONE v_tz)::date)
        AS confirmed_total_cents
  ),
  carts AS (
    SELECT
      count(*) AS total,
      count(*) FILTER (WHERE status = 'active') AS active,
      count(*) FILTER (WHERE status = 'recovered') AS recovered,
      count(*) FILTER (WHERE status = 'converted') AS converted,
      count(*) FILTER (WHERE status = 'expired') AS expired,
      count(*) FILTER (WHERE status = 'discarded') AS discarded,
      coalesce(sum(subtotal_cents) FILTER
        (WHERE status IN ('recovered', 'converted')), 0)
        AS recovered_subtotal_cents
    FROM public.abandoned_carts ac
    WHERE ac.created_at >= _from AND ac.created_at < _to
      AND (v_store_id IS NULL OR ac.store_id = v_store_id)
      AND (v_channel IS NULL OR ac.fulfillment_type = v_channel)
      AND (v_product_id IS NULL OR EXISTS (
             SELECT 1 FROM jsonb_array_elements(ac.items) AS it
             WHERE it->>'product_id' = v_product_id))
  )
  SELECT jsonb_build_object(
    'meta', jsonb_build_object(
      'from', _from, 'to', _to,
      'previous_from', v_prev_from, 'previous_to', _from,
      'timezone', v_tz,
      'currency', 'BRL', 'money_unit', 'cents',
      'generated_at', now(),
      'filters_applied', jsonb_strip_nulls(jsonb_build_object(
        'department', v_department, 'category', v_category,
        'product_id', v_product_id, 'status', v_status,
        'channel', v_channel, 'region', v_region,
        'store_id', v_store_id, 'limit', v_limit))),
    'definitions', jsonb_build_object(
      'period', 'semiaberto [_from, _to); anterior equivalente com a mesma duração',
      'realizados', 'todos os pedidos criados no período, qualquer status',
      'confirmados', 'confirmed/preparing/ready_for_delivery/out_for_delivery/delivered',
      'bruto_cents', 'sum(subtotal) dos confirmados',
      'descontos_cents', 'sum(discount) dos confirmados',
      'frete_cents', 'sum(delivery_fee) dos confirmados',
      'vendas_liquidas_cents', 'sum(total) dos confirmados (total gravado do pedido)',
      'recebidos_cents', 'payment_transactions paid/partially_refunded não sandbox, paid_at no período, amount-refunded (caixa)',
      'recebidos_coorte_cents', 'idem, mas dos pedidos criados no período',
      'ticket_medio_cents', 'vendas líquidas / confirmados',
      'unidades', 'sum(order_items.quantity) dos confirmados (itens que casam com filtros de item)',
      'item_filters', 'department/category/product_id selecionam pedidos que contêm o item; totais do pedido são integrais, sem rateio',
      'department', 'products.category_slug (categories); category = subcategory com fallback category_name/slug',
      'margin', 'receita dos itens com custo menos custo ATUAL de product_costs; sem snapshot histórico, nunca lucro líquido',
      'refunds', 'payment_refunds succeeded não sandbox, processed_at no período; recebidos já é líquido de refunded_cents, não subtrair de novo',
      'stock', 'saldo é snapshot atual; giro usa saldo atual como denominador (estimativa)',
      'late', 'fim da faixa = delivery_date + end_hour no timezone da loja'),
    'summary', jsonb_build_object(
      'realizados', k.realizados,
      'confirmados', k.confirmados,
      'cancelados', k.cancelados,
      'pendentes', k.pendentes,
      'entregues', k.entregues,
      'confirmation_rate_pct', CASE WHEN k.realizados > 0
        THEN round(100.0 * k.confirmados / k.realizados, 2) END,
      'cancellation_rate_pct', CASE WHEN k.realizados > 0
        THEN round(100.0 * k.cancelados / k.realizados, 2) END,
      'bruto_cents', k.bruto_cents,
      'descontos_cents', k.descontos_cents,
      'frete_cents', k.frete_cents,
      'vendas_liquidas_cents', k.liquido_cents,
      'reconciliation_diff_cents',
        k.liquido_cents - (k.bruto_cents - k.descontos_cents
                           + k.frete_cents),
      'cancelado_cents', k.cancelado_cents,
      'recebidos_cents', (SELECT coalesce(sum(amount_cents
                            - refunded_cents), 0) FROM payments_cash),
      'recebidos_coorte_cents', (SELECT recebido_cents
                                  FROM payments_cohort),
      'ticket_medio_cents', CASE WHEN k.confirmados > 0
        THEN round(k.liquido_cents::numeric / k.confirmados)::bigint END,
      'unidades', (SELECT unidades FROM units),
      'itens_cents', (SELECT itens_cents FROM units)),
    'comparison', jsonb_build_object(
      'previous', jsonb_build_object(
        'realizados', p.realizados,
        'confirmados', p.confirmados,
        'cancelados', p.cancelados,
        'bruto_cents', p.bruto_cents,
        'descontos_cents', p.descontos_cents,
        'frete_cents', p.frete_cents,
        'vendas_liquidas_cents', p.liquido_cents,
        'recebidos_cents', (SELECT recebido_cents
                             FROM payments_cash_prev),
        'ticket_medio_cents', CASE WHEN p.confirmados > 0
          THEN round(p.liquido_cents::numeric / p.confirmados)::bigint END,
        'unidades', (SELECT unidades FROM units_prev)),
      'delta_pct', jsonb_build_object(
        'realizados', CASE WHEN p.realizados > 0 THEN round(
          100.0 * (k.realizados - p.realizados) / p.realizados, 2) END,
        'confirmados', CASE WHEN p.confirmados > 0 THEN round(
          100.0 * (k.confirmados - p.confirmados) / p.confirmados, 2) END,
        'vendas_liquidas_cents', CASE WHEN p.liquido_cents > 0 THEN round(
          100.0 * (k.liquido_cents - p.liquido_cents)
          / p.liquido_cents, 2) END,
        'recebidos_cents', CASE WHEN (SELECT recebido_cents
            FROM payments_cash_prev) > 0 THEN round(
          100.0 * ((SELECT coalesce(sum(amount_cents - refunded_cents), 0)
                     FROM payments_cash)
                   - (SELECT recebido_cents FROM payments_cash_prev))
          / (SELECT recebido_cents FROM payments_cash_prev), 2) END,
        'unidades', CASE WHEN (SELECT unidades FROM units_prev) > 0
          THEN round(100.0 * ((SELECT unidades FROM units)
                     - (SELECT unidades FROM units_prev))
                     / (SELECT unidades FROM units_prev), 2) END)),
    'breakdowns', jsonb_build_object(
      'by_product', (SELECT data FROM by_product),
      'by_category', (SELECT data FROM by_category),
      'by_department', (SELECT data FROM by_department),
      'by_status', (SELECT data FROM by_status),
      'by_channel', (SELECT data FROM by_channel),
      'by_payment_method', (SELECT data FROM by_payment_method),
      'by_region', (SELECT data FROM by_region),
      'by_cep_prefix_3', (SELECT data FROM by_cep_prefix)),
    'time', jsonb_build_object(
      'by_hour', (SELECT data FROM by_hour),
      'by_weekday', (SELECT data FROM by_weekday),
      'by_day', (SELECT data FROM by_day)),
    'financial', jsonb_build_object(
      'cost_source', 'current_product_costs_no_snapshot',
      'cost_is_historical', false,
      'cost_coverage_units_pct', CASE WHEN ca.unidades_total > 0
        THEN round(100.0 * ca.unidades_com_custo / ca.unidades_total, 2)
        END,
      'cost_coverage_revenue_pct', CASE WHEN ca.receita_itens_cents > 0
        THEN round(100.0 * ca.receita_com_custo_cents
                   / ca.receita_itens_cents, 2) END,
      'revenue_with_cost_cents', ca.receita_com_custo_cents,
      'cost_cents', ca.custo_cents,
      'gross_margin_cents', ca.receita_com_custo_cents - ca.custo_cents,
      'gross_margin_pct', CASE WHEN ca.receita_com_custo_cents > 0
        THEN round(100.0 * (ca.receita_com_custo_cents - ca.custo_cents)
                   / ca.receita_com_custo_cents, 2) END,
      'payment_fees_cents', (SELECT coalesce(sum(fee_cents), 0)
                              FROM payments_cash),
      'payment_fees_cohort_cents', (SELECT taxas_cents
                                     FROM payments_cohort),
      'fees_by_method', (SELECT data FROM fees_by_method),
      'freight_cents', k.frete_cents,
      'discounts_cents', k.descontos_cents,
      'refunds_succeeded', (SELECT count(*) FROM refunds_done),
      'refunds_succeeded_cents', (SELECT coalesce(sum(amount_cents), 0)
                                   FROM refunds_done),
      'refunds_by_reason', (SELECT data FROM refunds_by_reason),
      'refunds_open', (SELECT qtd FROM refunds_open),
      'refunds_open_cents', (SELECT valor_cents FROM refunds_open)),
    'stock', jsonb_build_object(
      'tracked_products', sk.tracked_products,
      'tracked_without_balance', sk.tracked_without_balance,
      'physical_units', sk.physical_units,
      'sold_units_period', (SELECT unidades FROM units),
      'turnover_ratio', CASE WHEN sk.physical_units > 0
        THEN round((SELECT unidades FROM units)::numeric
                   / sk.physical_units, 4) END,
      'days_of_cover', CASE WHEN (SELECT unidades FROM units) > 0
        THEN round(sk.physical_units
                   / ((SELECT unidades FROM units) / v_days), 1) END,
      'no_movement_products', (SELECT count(*) FROM no_movement),
      'no_movement', (SELECT data FROM no_movement_list),
      'rupture_products', sk.rupture_products,
      'rupture', (SELECT data FROM rupture_list),
      'below_minimum_products', sk.below_minimum_products,
      'below_minimum', (SELECT data FROM below_minimum_list),
      'losses_qty', (SELECT coalesce(abs(sum(qty_delta)), 0)
                      FROM movements
                      WHERE movement_type IN ('loss', 'expiry')
                        AND qty_delta < 0),
      'losses_movements', (SELECT count(*) FROM movements
                            WHERE movement_type IN ('loss', 'expiry')),
      'negative_adjustments_qty', (SELECT coalesce(abs(sum(qty_delta)), 0)
                                    FROM movements
                                    WHERE movement_type = 'adjustment'
                                      AND qty_delta < 0),
      'expiring_30d_lots', (SELECT count(*) FROM lots
                             WHERE expires_on IS NOT NULL
                               AND expires_on
                                   > (now() AT TIME ZONE v_tz)::date
                               AND expires_on
                                   <= (now() AT TIME ZONE v_tz)::date + 30),
      'expiring_30d_qty', (SELECT coalesce(sum(qty), 0) FROM lots
                            WHERE expires_on IS NOT NULL
                              AND expires_on
                                  > (now() AT TIME ZONE v_tz)::date
                              AND expires_on
                                  <= (now() AT TIME ZONE v_tz)::date + 30),
      'expired_active_lots', (SELECT count(*) FROM lots
                               WHERE expires_on IS NOT NULL
                                 AND expires_on
                                     <= (now() AT TIME ZONE v_tz)::date),
      'expired_active_qty', (SELECT coalesce(sum(qty), 0) FROM lots
                              WHERE expires_on IS NOT NULL
                                AND expires_on
                                    <= (now() AT TIME ZONE v_tz)::date),
      'expiring', (SELECT data FROM expiring_list)),
    'operations', jsonb_build_object(
      'open_late_orders', (SELECT open_late FROM late),
      'delivered_late_orders', (SELECT delivered_late FROM late),
      'delivered_late_pct', CASE WHEN (SELECT delivered_with_timestamp
          FROM late) > 0 THEN round(
        100.0 * (SELECT delivered_late FROM late)
        / (SELECT delivered_with_timestamp FROM late), 2) END,
      'slot_occupancy', (SELECT data FROM slot_occupancy)),
    'customers', jsonb_build_object(
      'active_customers', cu.active_customers,
      'guest_confirmed_orders', cu.guest_confirmed_orders,
      'repeat_customers', cu.repeat_customers,
      'repeat_rate_pct', CASE WHEN cu.active_customers > 0
        THEN round(100.0 * cu.repeat_customers / cu.active_customers, 2)
        END,
      'frequency', jsonb_build_object(
        'one_order', cu.one_order_customers,
        'two_orders', cu.two_order_customers,
        'three_plus_orders', cu.three_plus_order_customers,
        'avg_orders_per_customer', cu.avg_orders_per_customer),
      'new_customers', cu.new_customers,
      'returning_customers', cu.returning_customers),
    'promotions', jsonb_build_object(
      'coupon_redemptions', (SELECT redeemed FROM coupons),
      'coupon_discount_cents', (SELECT discount_cents FROM coupons),
      'orders_with_coupon', (SELECT orders_with_coupon FROM coupons),
      'coupon_released', (SELECT released FROM coupons),
      'by_coupon_code', (SELECT data FROM coupons_by_code)),
    'loyalty', jsonb_build_object(
      'points_earned', (SELECT points_earned FROM loyalty),
      'points_redeemed', (SELECT points_redeemed FROM loyalty),
      'points_expired', (SELECT points_expired FROM loyalty),
      'active_customers', (SELECT active_customers FROM loyalty),
      'order_redemptions', (SELECT redemptions
                             FROM loyalty_redemptions),
      'order_redemption_points', (SELECT points
                                   FROM loyalty_redemptions),
      'order_redemption_discount_cents',
        (SELECT discount_cents FROM loyalty_redemptions)),
    'recurrence', jsonb_build_object(
      'active_subscriptions', (SELECT active_subscriptions
                                FROM recurrence),
      'paused_subscriptions', (SELECT paused_subscriptions
                                FROM recurrence),
      'new_subscriptions', (SELECT new_subscriptions FROM recurrence),
      'occurrences', (SELECT occurrences FROM recurrence),
      'confirmed_occurrences', (SELECT confirmed_occurrences
                                 FROM recurrence),
      'confirmed_total_cents', (SELECT confirmed_total_cents
                                 FROM recurrence),
      'confirmation_rate_pct', CASE WHEN (SELECT occurrences
          FROM recurrence) > 0 THEN round(
        100.0 * (SELECT confirmed_occurrences FROM recurrence)
        / (SELECT occurrences FROM recurrence), 2) END),
    'abandoned_carts', jsonb_build_object(
      'total', (SELECT total FROM carts),
      'active', (SELECT active FROM carts),
      'recovered', (SELECT recovered FROM carts),
      'converted', (SELECT converted FROM carts),
      'expired', (SELECT expired FROM carts),
      'discarded', (SELECT discarded FROM carts),
      'recovery_rate_pct', CASE WHEN (SELECT total FROM carts) > 0
        THEN round(100.0 * ((SELECT recovered FROM carts)
                   + (SELECT converted FROM carts))
                   / (SELECT total FROM carts), 2) END,
      'recovered_subtotal_cents', (SELECT recovered_subtotal_cents
                                    FROM carts))
  )
  FROM kpi k, kpi_prev p, cost_agg ca, stock_kpi sk, customers cu
  );
END $$;

REVOKE EXECUTE ON FUNCTION public.bi_report(timestamptz, timestamptz, jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bi_report(timestamptz, timestamptz, jsonb)
  TO authenticated;

COMMENT ON FUNCTION public.bi_report(timestamptz, timestamptz, jsonb) IS
  'Fase 36 BI: agregação no servidor em centavos inteiros, período semiaberto [_from,_to) + anterior equivalente, timezone da loja, admin OU reports.view, sem dado pessoal. Custo é o atual de product_costs (sem snapshot no item), margem só com cobertura rotulada, nunca lucro líquido.';
