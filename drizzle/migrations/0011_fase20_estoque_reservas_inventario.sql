-- Fase 20 — Estoque, reservas e inventário (ledger auditável).
--
-- Incremental e NÃO destrutiva: nenhuma tabela/coluna é apagada e o estoque
-- legado (products.stock / product_variants.stock, inteiro, NULL =
-- desconhecido) NÃO é removido — ele vira CACHE de leitura
-- (floor(physical_qty) quando o saldo é controlado) para catálogo/carrinho
-- continuarem funcionando sem conhecer o ledger. A fonte da verdade passa a
-- ser inventory_balances + stock_movements (imutável), como manda o contrato
-- de sincronização (docs/SINCRONIZACAO-NEXAPDV.md §6: estoque por eventos de
-- movimentação com idempotência, nunca last-writer de saldo;
-- available = physical − reserved − blocked; saldo desconhecido não é zero
-- nem infinito).
--
-- ATENÇÃO AO DEPLOY: migration NÃO aplicada em nenhum ambiente por esta
-- frente. Aplicar somente em ambiente explicitamente identificado, após
-- backup lógico com restore provado e homologação (regra do projeto, mesma
-- da 0008/0009/0010); produção exige autorização explícita separada e nunca
-- o banco oficial do NexaPDV. O place_order é redefinido com a MESMA
-- assinatura da 0008: o código atual continua chamando igual; os campos
-- novos por item (reservation_id, unknown_stock_confirmed) são opcionais.
--
-- Decisões desta fase:
--   * Quantidades são numeric(14,3) (fracionado: kg com 3 casas). Item de
--     peso baixa estimated_grams/1000 * quantity kg; o peso real aprovado
--     (register_order_item_actual_weight, 0008) NÃO reajusta o saldo nesta
--     fase — diferença de peso vira ajuste auditado do admin se necessário.
--   * Estoque desconhecido (physical_qty NULL ou stock_tracking='unknown'
--     no produto sem variação) segue stock_settings.unknown_stock_policy:
--     'unavailable' recusa; 'confirm' (padrão, preserva o legado que vendia
--     sem controle) só vende/reserva com unknown_stock_confirmed=true no
--     item. Reserva sobre desconhecido incrementa reserved_qty sem inventar
--     físico; a baixa registra o movimento sem criar saldo.
--   * Lotes vencidos não contam como disponível: stock_available subtrai a
--     parte ainda não bloqueada de lotes vencidos e expire_stock_lots()
--     bloqueia essa quantidade (movement 'expiry' idempotente). Não há
--     alocação FEFO automática nesta fase: lote é registro + vencimento,
--     a baixa de venda é no saldo, não no lote.
--   * ERP NexaPDV como fonte (erp_source_of_truth='nexapdv'): venda/reserva
--     online continuam permitidas (reserva é do Nexxa, §3 do contrato),
--     movimentação externa entra só por record_external_stock_movement
--     (service_role, idempotente por external_ref) e ajuste local é
--     bloqueado quando allow_local_adjustments=false.
--   * Inventário (inventory_counts) registra esperado × contado ×
--     divergência; aplicar a divergência é adjust_stock auditado do admin
--     (origin 'inventory_count'), nunca escrita direta no saldo.

-- ---------------------------------------------------------------------------
-- Configuração singleton do estoque
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.stock_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  -- Legado vendia com stock NULL sem perguntar: o padrão 'confirm' mantém a
  -- venda possível, mas exige confirmação explícita por item a partir daqui.
  unknown_stock_policy text NOT NULL DEFAULT 'confirm'
    CHECK (unknown_stock_policy IN ('unavailable', 'confirm')),
  reservation_ttl_minutes integer NOT NULL DEFAULT 30
    CHECK (reservation_ttl_minutes BETWEEN 1 AND 10080),
  erp_source_of_truth text NOT NULL DEFAULT 'nexxa'
    CHECK (erp_source_of_truth IN ('nexxa', 'nexapdv')),
  allow_local_adjustments boolean NOT NULL DEFAULT true,
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.stock_settings (id) VALUES (true) ON CONFLICT (id) DO NOTHING;

REVOKE ALL ON public.stock_settings FROM PUBLIC, anon;
GRANT SELECT, UPDATE ON public.stock_settings TO authenticated;
GRANT ALL ON public.stock_settings TO service_role;
ALTER TABLE public.stock_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Estoque config: admin lê" ON public.stock_settings;
CREATE POLICY "Estoque config: admin lê" ON public.stock_settings
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Estoque config: admin edita" ON public.stock_settings;
CREATE POLICY "Estoque config: admin edita" ON public.stock_settings
  FOR UPDATE TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')))
  WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));
DROP TRIGGER IF EXISTS stock_settings_updated_at ON public.stock_settings;
CREATE TRIGGER stock_settings_updated_at BEFORE UPDATE ON public.stock_settings
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ---------------------------------------------------------------------------
-- products.stock_tracking: 'tracked' (saldo controlado) × 'unknown'
-- Backfill sem sobrescrever decisão futura: a coluna nasce NULL, o backfill
-- preenche só NULLs (stock NULL = unknown, stock informado = tracked) e só
-- depois ganha DEFAULT 'unknown' + NOT NULL. Rodar a migration de novo não
-- desfaz um 'unknown' deliberado de produto com cache preenchido.
-- ---------------------------------------------------------------------------
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS stock_tracking text
    CHECK (stock_tracking IN ('tracked', 'unknown'));
UPDATE public.products
SET stock_tracking = CASE WHEN stock IS NULL THEN 'unknown' ELSE 'tracked' END
WHERE stock_tracking IS NULL;
ALTER TABLE public.products
  ALTER COLUMN stock_tracking SET DEFAULT 'unknown',
  ALTER COLUMN stock_tracking SET NOT NULL;
CREATE INDEX IF NOT EXISTS products_stock_tracking_idx
  ON public.products (store_id, stock_tracking) WHERE active;

-- Produto criado já com stock informado nasce controlado (o DEFAULT
-- 'unknown' só vale para quem não informou saldo). Não há trigger de UPDATE:
-- o cache products.stock é escrito pelas funções desta fase sem mexer no
-- tracking, e mudar tracking é decisão explícita do admin.
CREATE OR REPLACE FUNCTION public.default_product_stock_tracking()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NEW.stock IS NOT NULL AND NEW.stock_tracking = 'unknown' THEN
    NEW.stock_tracking := 'tracked';
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.default_product_stock_tracking()
  FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS products_stock_tracking_default ON public.products;
CREATE TRIGGER products_stock_tracking_default BEFORE INSERT ON public.products
  FOR EACH ROW EXECUTE FUNCTION public.default_product_stock_tracking();

-- ---------------------------------------------------------------------------
-- Saldo por produto (+variação): físico/reservado/bloqueado fracionados.
-- physical_qty NULL = desconhecido (não é zero). Não há CHECK
-- reserved+blocked <= physical: produto 'unknown' pode ter físico-cache
-- não confiável menor que o reservado confirmado. Quem garante disponível
-- não negativo no controlado são as funções, sob lock ordenado, e o
-- CHECK physical_qty >= 0 barra baixa maior que o físico.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.inventory_balances (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id text NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  variant_id text REFERENCES public.product_variants(id) ON DELETE CASCADE,
  store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL,
  physical_qty numeric(14,3) CHECK (physical_qty IS NULL OR physical_qty >= 0),
  reserved_qty numeric(14,3) NOT NULL DEFAULT 0 CHECK (reserved_qty >= 0),
  blocked_qty numeric(14,3) NOT NULL DEFAULT 0 CHECK (blocked_qty >= 0),
  min_qty numeric(14,3) NOT NULL DEFAULT 0 CHECK (min_qty >= 0),
  unit text NOT NULL DEFAULT 'un' CHECK (unit IN ('un', 'kg', 'g', 'pct', 'l', 'ml')),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- Um saldo por produto+variação; variant_id NULL (produto simples) entra na
-- unicidade via coalesce, senão NULLs duplicariam sem a constraint perceber.
CREATE UNIQUE INDEX IF NOT EXISTS inventory_balances_product_variant_key
  ON public.inventory_balances (product_id, (coalesce(variant_id, '')));
CREATE INDEX IF NOT EXISTS inventory_balances_store_idx
  ON public.inventory_balances (store_id, product_id);
CREATE INDEX IF NOT EXISTS inventory_balances_low_idx
  ON public.inventory_balances (product_id)
  WHERE physical_qty IS NOT NULL AND physical_qty <= min_qty;

-- Saldo é sensível e só muda pelas funções SECURITY DEFINER (com movimento):
-- admin lê, ninguém escreve direto via PostgREST.
REVOKE ALL ON public.inventory_balances FROM PUBLIC, anon;
GRANT SELECT ON public.inventory_balances TO authenticated;
GRANT ALL ON public.inventory_balances TO service_role;
ALTER TABLE public.inventory_balances ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Saldos: admin lê" ON public.inventory_balances;
CREATE POLICY "Saldos: admin lê" ON public.inventory_balances
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));

-- version/updated_at automáticos + variação precisa pertencer ao produto
-- (a FK sozinha aceitaria variação de outro produto) e store_id acompanha
-- o produto/variação quando não informado.
CREATE OR REPLACE FUNCTION public.guard_inventory_balance()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE v public.product_variants;
BEGIN
  IF NEW.variant_id IS NOT NULL THEN
    SELECT * INTO v FROM public.product_variants WHERE id = NEW.variant_id;
    IF NOT FOUND OR v.product_id <> NEW.product_id THEN
      RAISE EXCEPTION 'variant_product_mismatch';
    END IF;
    NEW.store_id := coalesce(NEW.store_id, v.store_id);
  END IF;
  IF NEW.store_id IS NULL THEN
    SELECT store_id INTO NEW.store_id FROM public.products WHERE id = NEW.product_id;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    NEW.version := OLD.version + 1;
    NEW.updated_at := now();
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.guard_inventory_balance()
  FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS inventory_balances_guard ON public.inventory_balances;
CREATE TRIGGER inventory_balances_guard BEFORE INSERT OR UPDATE
  ON public.inventory_balances
  FOR EACH ROW EXECUTE FUNCTION public.guard_inventory_balance();

-- ---------------------------------------------------------------------------
-- Lotes (validade): registro por produto/variação. qty é a quantidade do
-- lote; blocked_qty é quanto dela expire_stock_lots() já moveu para o
-- blocked_qty do saldo (o restante vencido continua fora do disponível).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.stock_lots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id text NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  variant_id text REFERENCES public.product_variants(id) ON DELETE CASCADE,
  store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL,
  lot_code text NOT NULL CHECK (char_length(lot_code) BETWEEN 1 AND 80),
  qty numeric(14,3) NOT NULL CHECK (qty >= 0),
  blocked_qty numeric(14,3) NOT NULL DEFAULT 0 CHECK (blocked_qty >= 0),
  expires_on date,
  received_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'expired', 'blocked', 'depleted')),
  supplier text CHECK (supplier IS NULL OR char_length(supplier) <= 160),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stock_lots_blocked_lte_qty CHECK (blocked_qty <= qty)
);
CREATE UNIQUE INDEX IF NOT EXISTS stock_lots_product_variant_code_key
  ON public.stock_lots (product_id, (coalesce(variant_id, '')), lot_code);
CREATE INDEX IF NOT EXISTS stock_lots_expiring_idx
  ON public.stock_lots (expires_on, product_id)
  WHERE status = 'active' AND expires_on IS NOT NULL;

REVOKE ALL ON public.stock_lots FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.stock_lots TO authenticated;
GRANT ALL ON public.stock_lots TO service_role;
ALTER TABLE public.stock_lots ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Lotes: admin lê" ON public.stock_lots;
CREATE POLICY "Lotes: admin lê" ON public.stock_lots
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Lotes: admin cria" ON public.stock_lots;
CREATE POLICY "Lotes: admin cria" ON public.stock_lots
  FOR INSERT TO authenticated
  WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Lotes: admin edita" ON public.stock_lots;
CREATE POLICY "Lotes: admin edita" ON public.stock_lots
  FOR UPDATE TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')))
  WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Lotes: admin apaga" ON public.stock_lots;
CREATE POLICY "Lotes: admin apaga" ON public.stock_lots
  FOR DELETE TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
DROP TRIGGER IF EXISTS stock_lots_updated_at ON public.stock_lots;
CREATE TRIGGER stock_lots_updated_at BEFORE UPDATE ON public.stock_lots
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Reservas: active (segura reserved_qty até expires_at) -> consumed (virou
-- pedido, físico baixado), released (liberada/cancelada) ou expired (TTL).
-- idempotency_key é a chave do chamador; checkout_key amarra a reserva a um
-- checkout (uma ativa por checkout, para o duplo clique não reservar 2x).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.stock_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'consumed', 'released', 'expired')),
  idempotency_key text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 200),
  checkout_key text CHECK (checkout_key IS NULL OR char_length(checkout_key) BETWEEN 1 AND 200),
  order_id uuid REFERENCES public.orders(id) ON DELETE SET NULL,
  user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  released_at timestamptz,
  release_reason text CHECK (release_reason IS NULL OR char_length(release_reason) <= 200),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stock_reservations_idempotency_key UNIQUE (idempotency_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS stock_reservations_checkout_active_key
  ON public.stock_reservations (checkout_key)
  WHERE checkout_key IS NOT NULL AND status = 'active';
CREATE INDEX IF NOT EXISTS stock_reservations_expiring_idx
  ON public.stock_reservations (expires_at) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS stock_reservations_order_idx
  ON public.stock_reservations (order_id) WHERE order_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.stock_reservation_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reservation_id uuid NOT NULL REFERENCES public.stock_reservations(id) ON DELETE CASCADE,
  -- Snapshot sem FK (como order_items.variant_id): o histórico da reserva
  -- sobrevive à exclusão do produto/variação no catálogo.
  product_id text NOT NULL,
  variant_id text,
  qty numeric(14,3) NOT NULL CHECK (qty > 0),
  unit text NOT NULL DEFAULT 'un' CHECK (unit IN ('un', 'kg', 'g', 'pct', 'l', 'ml')),
  unknown_stock_confirmed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS stock_reservation_items_key
  ON public.stock_reservation_items (reservation_id, product_id, (coalesce(variant_id, '')));
CREATE INDEX IF NOT EXISTS stock_reservation_items_product_idx
  ON public.stock_reservation_items (product_id, variant_id);

-- Reserva só nasce/muda pelas RPCs: admin lê, escrita direta não existe.
REVOKE ALL ON public.stock_reservations, public.stock_reservation_items FROM PUBLIC, anon;
GRANT SELECT ON public.stock_reservations, public.stock_reservation_items TO authenticated;
GRANT ALL ON public.stock_reservations, public.stock_reservation_items TO service_role;
ALTER TABLE public.stock_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_reservation_items ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Reservas: admin lê" ON public.stock_reservations;
CREATE POLICY "Reservas: admin lê" ON public.stock_reservations
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Itens de reserva: admin lê" ON public.stock_reservation_items;
CREATE POLICY "Itens de reserva: admin lê" ON public.stock_reservation_items
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
DROP TRIGGER IF EXISTS stock_reservations_updated_at ON public.stock_reservations;
CREATE TRIGGER stock_reservations_updated_at BEFORE UPDATE ON public.stock_reservations
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Movimentações: o ledger. Imutável (trigger barra UPDATE/DELETE para
-- qualquer papel, inclusive service_role via SQL comum) e auditável: deltas
-- de físico/reservado/bloqueado + saldo resultante + quem/origem/motivo.
-- Correção é movimento novo compensando, nunca edição do passado.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.stock_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id text NOT NULL,
  variant_id text,
  store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL,
  movement_type text NOT NULL CHECK (movement_type IN (
    'entry', 'exit', 'sale', 'reservation', 'release', 'cancellation',
    'return', 'loss', 'expiry', 'adjustment', 'block', 'unblock')),
  qty_delta numeric(14,3) NOT NULL DEFAULT 0,
  reserved_delta numeric(14,3) NOT NULL DEFAULT 0,
  blocked_delta numeric(14,3) NOT NULL DEFAULT 0,
  physical_after numeric(14,3),
  reserved_after numeric(14,3),
  blocked_after numeric(14,3),
  reason text CHECK (reason IS NULL OR char_length(reason) <= 500),
  origin text NOT NULL DEFAULT 'manual' CHECK (origin IN (
    'manual', 'checkout', 'reservation', 'cancellation', 'return',
    'external_nexapdv', 'inventory_count', 'expiry', 'system')),
  actor_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  order_id uuid REFERENCES public.orders(id) ON DELETE SET NULL,
  order_item_id uuid REFERENCES public.order_items(id) ON DELETE SET NULL,
  reservation_id uuid REFERENCES public.stock_reservations(id) ON DELETE SET NULL,
  lot_id uuid REFERENCES public.stock_lots(id) ON DELETE SET NULL,
  external_ref text CHECK (external_ref IS NULL OR char_length(external_ref) BETWEEN 1 AND 200),
  idempotency_key text CHECK (idempotency_key IS NULL OR char_length(idempotency_key) BETWEEN 1 AND 300),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Única exceção ao delta: devolução sem retorno ao físico
  -- (authorize_stock_return _restock=false) registra o item devolvido
  -- com qty_delta=0 e metadata restock=false, sem mexer no saldo.
  CONSTRAINT stock_movements_has_delta CHECK (
    qty_delta <> 0 OR reserved_delta <> 0 OR blocked_delta <> 0
    OR (movement_type = 'return' AND qty_delta = 0
        AND metadata->>'restock' = 'false'))
);
-- Replay não duplica efeito: mesma chave de idempotência ou mesmo evento
-- externo (external_ref do NexaPDV) só entra uma vez no ledger.
CREATE UNIQUE INDEX IF NOT EXISTS stock_movements_idempotency_key
  ON public.stock_movements (idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS stock_movements_external_ref_key
  ON public.stock_movements (external_ref) WHERE external_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS stock_movements_product_idx
  ON public.stock_movements (product_id, variant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS stock_movements_order_idx
  ON public.stock_movements (order_id) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS stock_movements_type_idx
  ON public.stock_movements (movement_type, created_at DESC);

REVOKE ALL ON public.stock_movements FROM PUBLIC, anon;
GRANT SELECT ON public.stock_movements TO authenticated;
GRANT ALL ON public.stock_movements TO service_role;
ALTER TABLE public.stock_movements ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Movimentações: admin lê" ON public.stock_movements;
CREATE POLICY "Movimentações: admin lê" ON public.stock_movements
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));

CREATE OR REPLACE FUNCTION public.guard_stock_movement_immutable()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  RAISE EXCEPTION 'stock_movements_immutable';
END $$;
REVOKE EXECUTE ON FUNCTION public.guard_stock_movement_immutable()
  FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS stock_movements_immutable ON public.stock_movements;
CREATE TRIGGER stock_movements_immutable BEFORE UPDATE OR DELETE
  ON public.stock_movements
  FOR EACH ROW EXECUTE FUNCTION public.guard_stock_movement_immutable();

-- ---------------------------------------------------------------------------
-- Inventário físico: contagem com esperado (saldo no momento) × contado ×
-- divergência gerada. Contar não ajusta saldo sozinho (ver cabeçalho).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.inventory_counts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'in_progress', 'completed', 'cancelled')),
  started_by uuid REFERENCES auth.users(id) ON DELETE SET NULL DEFAULT auth.uid(),
  completed_at timestamptz,
  notes text CHECK (notes IS NULL OR char_length(notes) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS inventory_counts_status_idx
  ON public.inventory_counts (status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.inventory_count_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  count_id uuid NOT NULL REFERENCES public.inventory_counts(id) ON DELETE CASCADE,
  product_id text NOT NULL,
  variant_id text,
  expected_qty numeric(14,3),
  counted_qty numeric(14,3) CHECK (counted_qty IS NULL OR counted_qty >= 0),
  divergence_qty numeric(14,3)
    GENERATED ALWAYS AS (counted_qty - expected_qty) STORED,
  unit text NOT NULL DEFAULT 'un' CHECK (unit IN ('un', 'kg', 'g', 'pct', 'l', 'ml')),
  notes text CHECK (notes IS NULL OR char_length(notes) <= 500),
  counted_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  counted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS inventory_count_items_key
  ON public.inventory_count_items (count_id, product_id, (coalesce(variant_id, '')));

REVOKE ALL ON public.inventory_counts, public.inventory_count_items FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.inventory_counts, public.inventory_count_items TO authenticated;
GRANT ALL ON public.inventory_counts, public.inventory_count_items TO service_role;
ALTER TABLE public.inventory_counts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_count_items ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Inventários: admin gerencia" ON public.inventory_counts;
CREATE POLICY "Inventários: admin gerencia" ON public.inventory_counts
  FOR ALL TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')))
  WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Itens de inventário: admin gerencia" ON public.inventory_count_items;
CREATE POLICY "Itens de inventário: admin gerencia" ON public.inventory_count_items
  FOR ALL TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')))
  WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));
DROP TRIGGER IF EXISTS inventory_counts_updated_at ON public.inventory_counts;
CREATE TRIGGER inventory_counts_updated_at BEFORE UPDATE ON public.inventory_counts
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
DROP TRIGGER IF EXISTS inventory_count_items_updated_at ON public.inventory_count_items;
CREATE TRIGGER inventory_count_items_updated_at BEFORE UPDATE ON public.inventory_count_items
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Backfill dos saldos a partir do legado (sem apagar o cache):
--   * produto simples: physical = products.stock (NULL continua NULL =
--     desconhecido), min = products.min_stock, unidade kg se venda por peso;
--   * variação: physical = product_variants.stock, min da variação/produto.
-- ON CONFLICT DO NOTHING: rodar de novo não sobrescreve saldo já movimentado.
-- ---------------------------------------------------------------------------
INSERT INTO public.inventory_balances
  (product_id, variant_id, store_id, physical_qty, min_qty, unit)
SELECT p.id, NULL, p.store_id, p.stock::numeric(14,3),
       coalesce(p.min_stock, 0)::numeric(14,3),
       CASE WHEN p.sale_mode = 'weight' THEN 'kg' ELSE p.unit END
FROM public.products p
ON CONFLICT (product_id, (coalesce(variant_id, ''))) DO NOTHING;

INSERT INTO public.inventory_balances
  (product_id, variant_id, store_id, physical_qty, min_qty, unit)
SELECT v.product_id, v.id, coalesce(v.store_id, p.store_id),
       v.stock::numeric(14,3),
       coalesce(v.min_stock, p.min_stock, 0)::numeric(14,3),
       CASE WHEN p.sale_mode = 'weight' THEN 'kg' ELSE p.unit END
FROM public.product_variants v
JOIN public.products p ON p.id = v.product_id
ON CONFLICT (product_id, (coalesce(variant_id, ''))) DO NOTHING;

-- Saldo de abertura no ledger: o físico herdado do legado entra como
-- movement 'entry' origin 'system', para o histórico explicar de onde o
-- saldo veio. Desconhecido (NULL) e zero não geram movimento inventado.
INSERT INTO public.stock_movements
  (product_id, variant_id, store_id, movement_type, qty_delta,
   physical_after, reserved_after, blocked_after, reason, origin,
   idempotency_key, metadata)
SELECT b.product_id, b.variant_id, b.store_id, 'entry', b.physical_qty,
       b.physical_qty, b.reserved_qty, b.blocked_qty,
       'Saldo de abertura herdado do estoque legado (Fase 20)', 'system',
       'fase20-backfill:' || b.product_id || ':' || coalesce(b.variant_id, ''),
       jsonb_build_object('source', 'legacy_stock_cache')
FROM public.inventory_balances b
WHERE b.physical_qty IS NOT NULL AND b.physical_qty > 0
ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

-- Produto/variação novos já nascem com saldo (a partir do stock informado,
-- NULL = desconhecido); ensure_inventory_balance cobre qualquer buraco.
CREATE OR REPLACE FUNCTION public.create_product_stock_balance()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO public.inventory_balances
    (product_id, variant_id, store_id, physical_qty, min_qty, unit)
  VALUES (NEW.id, NULL, NEW.store_id, NEW.stock::numeric(14,3),
          coalesce(NEW.min_stock, 0)::numeric(14,3),
          CASE WHEN NEW.sale_mode = 'weight' THEN 'kg' ELSE NEW.unit END)
  ON CONFLICT (product_id, (coalesce(variant_id, ''))) DO NOTHING;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.create_product_stock_balance()
  FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS products_stock_balance ON public.products;
CREATE TRIGGER products_stock_balance AFTER INSERT ON public.products
  FOR EACH ROW EXECUTE FUNCTION public.create_product_stock_balance();

CREATE OR REPLACE FUNCTION public.create_variant_stock_balance()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE p public.products;
BEGIN
  SELECT * INTO p FROM public.products WHERE id = NEW.product_id;
  INSERT INTO public.inventory_balances
    (product_id, variant_id, store_id, physical_qty, min_qty, unit)
  VALUES (NEW.product_id, NEW.id, coalesce(NEW.store_id, p.store_id),
          NEW.stock::numeric(14,3),
          coalesce(NEW.min_stock, p.min_stock, 0)::numeric(14,3),
          CASE WHEN p.sale_mode = 'weight' THEN 'kg' ELSE p.unit END)
  ON CONFLICT (product_id, (coalesce(variant_id, ''))) DO NOTHING;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.create_variant_stock_balance()
  FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS product_variants_stock_balance ON public.product_variants;
CREATE TRIGGER product_variants_stock_balance AFTER INSERT ON public.product_variants
  FOR EACH ROW EXECUTE FUNCTION public.create_variant_stock_balance();

-- ---------------------------------------------------------------------------
-- Helpers internos (sem EXECUTE para anon/authenticated; só as RPCs
-- SECURITY DEFINER abaixo, rodando como dono, chamam).
-- Ordem canônica de locks em toda a fase, para não deadlockar:
--   reservas (por id) -> saldos (product_id, variant_id) -> produtos/variações.
-- ---------------------------------------------------------------------------

-- Garante o saldo (cria do legado se faltar) e devolve a linha TRAVADA
-- (FOR UPDATE). Quem chama vários itens deve chamar em ordem
-- (product_id, coalesce(variant_id,'')) para manter a ordem canônica.
CREATE OR REPLACE FUNCTION public.ensure_inventory_balance(
  _product_id text, _variant_id text)
RETURNS public.inventory_balances
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE b public.inventory_balances; p public.products; v public.product_variants;
BEGIN
  SELECT * INTO p FROM public.products WHERE id = _product_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'product_not_found'; END IF;
  IF _variant_id IS NOT NULL THEN
    SELECT * INTO v FROM public.product_variants
    WHERE id = _variant_id AND product_id = _product_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'variant_not_found'; END IF;
  END IF;
  INSERT INTO public.inventory_balances
    (product_id, variant_id, store_id, physical_qty, min_qty, unit)
  VALUES (_product_id, _variant_id, coalesce(v.store_id, p.store_id),
          (CASE WHEN _variant_id IS NOT NULL THEN v.stock ELSE p.stock END)::numeric(14,3),
          coalesce(v.min_stock, p.min_stock, 0)::numeric(14,3),
          CASE WHEN p.sale_mode = 'weight' THEN 'kg' ELSE p.unit END)
  ON CONFLICT (product_id, (coalesce(variant_id, ''))) DO NOTHING;
  SELECT * INTO b FROM public.inventory_balances
  WHERE product_id = _product_id
    AND coalesce(variant_id, '') = coalesce(_variant_id, '')
  FOR UPDATE;
  RETURN b;
END $$;
REVOKE ALL ON FUNCTION public.ensure_inventory_balance(text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_inventory_balance(text, text) TO service_role;

-- Quantidade de lotes vencidos ainda NÃO bloqueada no saldo: fora do
-- disponível mesmo antes de expire_stock_lots() rodar.
CREATE OR REPLACE FUNCTION public.stock_expired_lot_pending_qty(
  _product_id text, _variant_id text)
RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce(sum(qty - blocked_qty), 0)::numeric(14,3)
  FROM public.stock_lots
  WHERE product_id = _product_id
    AND coalesce(variant_id, '') = coalesce(_variant_id, '')
    AND status IN ('active', 'expired')
    AND expires_on IS NOT NULL AND expires_on < current_date
$$;
REVOKE ALL ON FUNCTION public.stock_expired_lot_pending_qty(text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.stock_expired_lot_pending_qty(text, text) TO service_role;

-- Disponível a partir de um saldo: físico − reservado − bloqueado − lote
-- vencido ainda não bloqueado, nunca negativo; NULL se físico desconhecido.
CREATE OR REPLACE FUNCTION public.stock_available_qty(
  _product_id text, _variant_id text,
  _physical numeric, _reserved numeric, _blocked numeric)
RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE WHEN _physical IS NULL THEN NULL
    ELSE greatest(_physical - _reserved - _blocked
      - public.stock_expired_lot_pending_qty(_product_id, _variant_id), 0)::numeric(14,3)
  END
$$;
REVOKE ALL ON FUNCTION public.stock_available_qty(text, text, numeric, numeric, numeric)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.stock_available_qty(text, text, numeric, numeric, numeric)
  TO service_role;

-- Desconhecido: sem físico, ou produto simples marcado 'unknown' (cache
-- pode até ter número, mas ninguém controla: não vender como se soubesse).
CREATE OR REPLACE FUNCTION public.stock_is_unknown(
  _product_id text, _variant_id text, _physical numeric)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT _physical IS NULL OR (
    _variant_id IS NULL AND EXISTS (
      SELECT 1 FROM public.products
      WHERE id = _product_id AND stock_tracking = 'unknown'))
$$;
REVOKE ALL ON FUNCTION public.stock_is_unknown(text, text, numeric)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.stock_is_unknown(text, text, numeric) TO service_role;

-- Cache legado acompanha o físico controlado: floor(physical) inteiro.
-- Desconhecido não mexe no cache (NULL continua NULL na vitrine).
CREATE OR REPLACE FUNCTION public.sync_stock_cache(
  _product_id text, _variant_id text, _physical numeric)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF _physical IS NULL THEN RETURN; END IF;
  IF _variant_id IS NOT NULL THEN
    UPDATE public.product_variants
    SET stock = floor(_physical)::integer
    WHERE id = _variant_id;
  ELSE
    UPDATE public.products
    SET stock = floor(_physical)::integer
    WHERE id = _product_id AND stock_tracking = 'tracked';
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.sync_stock_cache(text, text, numeric)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_stock_cache(text, text, numeric) TO service_role;

-- Insere o movimento do ledger (único caminho de escrita em stock_movements
-- além do backfill). Devolve o id; conflito de idempotência estoura para o
-- chamador decidir (a maioria checa antes e devolve duplicate).
CREATE OR REPLACE FUNCTION public.record_stock_movement(
  _product_id text, _variant_id text, _store_id uuid, _movement_type text,
  _qty_delta numeric, _reserved_delta numeric, _blocked_delta numeric,
  _physical_after numeric, _reserved_after numeric, _blocked_after numeric,
  _reason text, _origin text, _actor_id uuid,
  _order_id uuid DEFAULT NULL, _order_item_id uuid DEFAULT NULL,
  _reservation_id uuid DEFAULT NULL, _lot_id uuid DEFAULT NULL,
  _external_ref text DEFAULT NULL, _idempotency_key text DEFAULT NULL,
  _metadata jsonb DEFAULT '{}'::jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE mid uuid;
BEGIN
  INSERT INTO public.stock_movements
    (product_id, variant_id, store_id, movement_type, qty_delta,
     reserved_delta, blocked_delta, physical_after, reserved_after,
     blocked_after, reason, origin, actor_id, order_id, order_item_id,
     reservation_id, lot_id, external_ref, idempotency_key, metadata)
  VALUES (_product_id, _variant_id, _store_id, _movement_type,
     coalesce(_qty_delta, 0), coalesce(_reserved_delta, 0),
     coalesce(_blocked_delta, 0), _physical_after, _reserved_after,
     _blocked_after, _reason, coalesce(_origin, 'manual'), _actor_id,
     _order_id, _order_item_id, _reservation_id, _lot_id,
     _external_ref, _idempotency_key, coalesce(_metadata, '{}'::jsonb))
  RETURNING id INTO mid;
  RETURN mid;
END $$;
REVOKE ALL ON FUNCTION public.record_stock_movement(
  text, text, uuid, text, numeric, numeric, numeric, numeric, numeric,
  numeric, text, text, uuid, uuid, uuid, uuid, uuid, text, text, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_stock_movement(
  text, text, uuid, text, numeric, numeric, numeric, numeric, numeric,
  numeric, text, text, uuid, uuid, uuid, uuid, uuid, text, text, jsonb)
  TO service_role;

-- Quem pode operar reserva/expiração: servidor (service_role, auth.uid()
-- nulo) ou admin autenticado. Cliente comum nunca reserva direto por RPC:
-- a reserva do checkout nasce no servidor (place_order / server function).
CREATE OR REPLACE FUNCTION public.assert_stock_operator()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.assert_stock_operator() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_stock_operator() TO service_role;

-- ---------------------------------------------------------------------------
-- RPCs públicas da fase (todas SECURITY DEFINER, search_path fixo)
-- ---------------------------------------------------------------------------

-- Disponível atual (NULL = desconhecido). Leitura para admin/servidor; a
-- vitrine pública continua usando o cache products.stock.
CREATE OR REPLACE FUNCTION public.stock_available(
  _product_id text, _variant_id text DEFAULT NULL)
RETURNS numeric LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE p public.products; v public.product_variants; b public.inventory_balances;
  physical numeric;
BEGIN
  SELECT * INTO p FROM public.products WHERE id = _product_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'product_not_found'; END IF;
  IF _variant_id IS NOT NULL THEN
    SELECT * INTO v FROM public.product_variants
    WHERE id = _variant_id AND product_id = _product_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'variant_not_found'; END IF;
  END IF;
  SELECT * INTO b FROM public.inventory_balances
  WHERE product_id = _product_id
    AND coalesce(variant_id, '') = coalesce(_variant_id, '');
  IF FOUND THEN
    IF public.stock_is_unknown(_product_id, _variant_id, b.physical_qty) THEN
      RETURN NULL;
    END IF;
    RETURN public.stock_available_qty(
      _product_id, _variant_id, b.physical_qty, b.reserved_qty, b.blocked_qty);
  END IF;
  -- Sem saldo ainda (produto anterior à fase sem backfill): deriva do legado.
  physical := (CASE WHEN _variant_id IS NOT NULL THEN v.stock ELSE p.stock END)::numeric;
  IF public.stock_is_unknown(_product_id, _variant_id, physical) THEN
    RETURN NULL;
  END IF;
  RETURN public.stock_available_qty(_product_id, _variant_id, physical, 0, 0);
END $$;
REVOKE ALL ON FUNCTION public.stock_available(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.stock_available(text, text)
  TO authenticated, service_role;

-- Expira reservas ativas vencidas: libera o reservado uma vez (status sai
-- de 'active' na mesma transação; repetir não libera de novo). Devolve
-- quantas expiraram. Chamado por cron/servidor e no início de
-- reserve_stock/place_order, para TTL valer mesmo sem cron.
CREATE OR REPLACE FUNCTION public.expire_stock_reservations()
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE ids uuid[]; r record; it record; b public.inventory_balances;
  actual numeric; n integer := 0;
BEGIN
  PERFORM public.assert_stock_operator();
  SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO ids FROM (
    SELECT id FROM public.stock_reservations
    WHERE status = 'active' AND expires_at <= now()
    ORDER BY id FOR UPDATE SKIP LOCKED
  ) due;
  IF cardinality(ids) = 0 THEN RETURN 0; END IF;
  -- Trava os saldos afetados em ordem canônica antes de mexer neles.
  PERFORM 1 FROM public.inventory_balances bal
  WHERE EXISTS (SELECT 1 FROM public.stock_reservation_items i
                WHERE i.reservation_id = ANY (ids)
                  AND i.product_id = bal.product_id
                  AND coalesce(i.variant_id, '') = coalesce(bal.variant_id, ''))
  ORDER BY bal.product_id, coalesce(bal.variant_id, '') FOR UPDATE;
  FOR r IN SELECT * FROM public.stock_reservations WHERE id = ANY (ids) ORDER BY id LOOP
    FOR it IN SELECT * FROM public.stock_reservation_items
              WHERE reservation_id = r.id
              ORDER BY product_id, coalesce(variant_id, '') LOOP
      SELECT * INTO b FROM public.inventory_balances
      WHERE product_id = it.product_id
        AND coalesce(variant_id, '') = coalesce(it.variant_id, '')
      FOR UPDATE;
      IF FOUND AND b.reserved_qty > 0 THEN
        actual := least(b.reserved_qty, it.qty);
        UPDATE public.inventory_balances
        SET reserved_qty = reserved_qty - actual WHERE id = b.id
        RETURNING * INTO b;
        PERFORM public.record_stock_movement(
          it.product_id, it.variant_id, b.store_id, 'expiry',
          0, -actual, 0, b.physical_qty, b.reserved_qty, b.blocked_qty,
          'Reserva expirada (TTL)', 'reservation', auth.uid(),
          r.order_id, NULL, r.id, NULL, NULL,
          'reservation-expire:' || r.id || ':' || it.id,
          jsonb_build_object('reserved_qty', it.qty));
      END IF;
    END LOOP;
    UPDATE public.stock_reservations
    SET status = 'expired', released_at = now(), release_reason = 'ttl_expired'
    WHERE id = r.id;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION public.expire_stock_reservations() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.expire_stock_reservations()
  TO authenticated, service_role;

-- Bloqueia a quantidade de lotes vencidos: o físico continua existindo,
-- mas sai do disponível (blocked_qty) com movement 'expiry' idempotente.
-- Se o disponível livre não cobre o lote inteiro (parte já reservada),
-- bloqueia o que dá e o restante continua fora do disponível pela fórmula
-- de stock_available; rodar de novo bloqueia o resto quando liberar.
CREATE OR REPLACE FUNCTION public.expire_stock_lots()
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE lot record; b public.inventory_balances;
  remainder numeric; capacity numeric; to_block numeric; n integer := 0;
BEGIN
  PERFORM public.assert_stock_operator();
  -- Saldos primeiro (ordem canônica), lotes depois.
  FOR lot IN
    SELECT DISTINCT product_id, variant_id FROM public.stock_lots
    WHERE status IN ('active', 'expired') AND expires_on IS NOT NULL
      AND expires_on < current_date AND qty > blocked_qty
    ORDER BY product_id, coalesce(variant_id, '')
  LOOP
    PERFORM public.ensure_inventory_balance(lot.product_id, lot.variant_id);
  END LOOP;
  FOR lot IN
    SELECT * FROM public.stock_lots
    WHERE status IN ('active', 'expired') AND expires_on IS NOT NULL
      AND expires_on < current_date AND qty > blocked_qty
    ORDER BY product_id, coalesce(variant_id, ''), id
    FOR UPDATE SKIP LOCKED
  LOOP
    remainder := lot.qty - lot.blocked_qty;
    SELECT * INTO b FROM public.inventory_balances
    WHERE product_id = lot.product_id
      AND coalesce(variant_id, '') = coalesce(lot.variant_id, '')
    FOR UPDATE;
    capacity := CASE WHEN b.physical_qty IS NULL THEN remainder
      ELSE greatest(b.physical_qty - b.reserved_qty - b.blocked_qty, 0) END;
    to_block := least(remainder, capacity);
    IF to_block > 0 THEN
      UPDATE public.inventory_balances
      SET blocked_qty = blocked_qty + to_block WHERE id = b.id
      RETURNING * INTO b;
    END IF;
    UPDATE public.stock_lots
    SET status = 'expired', blocked_qty = blocked_qty + to_block
    WHERE id = lot.id;
    IF to_block > 0 THEN
      PERFORM public.record_stock_movement(
        lot.product_id, lot.variant_id, b.store_id, 'expiry',
        0, 0, to_block, b.physical_qty, b.reserved_qty, b.blocked_qty,
        'Lote vencido bloqueado: ' || lot.lot_code, 'expiry', auth.uid(),
        NULL, NULL, NULL, lot.id, NULL,
        'lot-expiry:' || lot.id || ':' || (lot.blocked_qty + to_block)::text,
        jsonb_build_object('lot_code', lot.lot_code, 'lot_qty', lot.qty,
                           'expires_on', lot.expires_on,
                           'unblocked_remainder', remainder - to_block));
    END IF;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION public.expire_stock_lots() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.expire_stock_lots() TO authenticated, service_role;

-- Reserva itens do checkout: valida disponível/policy sob lock ordenado,
-- incrementa reserved_qty e grava movement 'reservation' por item, tudo ou
-- nada (problema em um item = nenhum efeito desta chamada). Idempotente por
-- _idempotency_key; _checkout_key ativo existente devolve a mesma reserva.
-- Item: {product_id, variant_id?, qty|quantity (fracionado, na unidade do
-- saldo: kg para peso), unknown_stock_confirmed?}.
CREATE OR REPLACE FUNCTION public.reserve_stock(
  _items jsonb, _idempotency_key text,
  _ttl_minutes integer DEFAULT NULL, _checkout_key text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE cfg public.stock_settings; existing public.stock_reservations;
  it record; p public.products; v public.product_variants;
  b public.inventory_balances; problems jsonb := '[]'::jsonb;
  ttl integer; res public.stock_reservations; avail numeric;
BEGIN
  PERFORM public.assert_stock_operator();
  IF _idempotency_key IS NULL OR char_length(trim(_idempotency_key)) = 0 THEN
    RAISE EXCEPTION 'invalid_idempotency_key';
  END IF;
  IF jsonb_typeof(_items) <> 'array' OR jsonb_array_length(_items) = 0
     OR jsonb_array_length(_items) > 200 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'empty_items');
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(_items) x
             WHERE jsonb_typeof(x) <> 'object'
                OR coalesce(x->>'product_id', '') = ''
                OR coalesce(x->>'qty', x->>'quantity', '') !~ '^[0-9]+(\.[0-9]{1,3})?$'
                OR coalesce(x->>'qty', x->>'quantity')::numeric <= 0
                OR coalesce(x->>'qty', x->>'quantity')::numeric > 999999) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_items');
  END IF;
  SELECT * INTO cfg FROM public.stock_settings WHERE id;
  ttl := coalesce(_ttl_minutes, cfg.reservation_ttl_minutes);
  IF ttl < 1 OR ttl > 10080 THEN RAISE EXCEPTION 'invalid_ttl'; END IF;

  PERFORM public.expire_stock_reservations();
  SELECT * INTO existing FROM public.stock_reservations
  WHERE idempotency_key = _idempotency_key;
  IF FOUND THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'reservation_id', existing.id, 'status', existing.status,
      'expires_at', existing.expires_at);
  END IF;
  IF _checkout_key IS NOT NULL THEN
    SELECT * INTO existing FROM public.stock_reservations
    WHERE checkout_key = _checkout_key AND status = 'active';
    IF FOUND THEN
      RETURN jsonb_build_object('ok', true, 'duplicate', true,
        'reservation_id', existing.id, 'status', existing.status,
        'expires_at', existing.expires_at);
    END IF;
  END IF;

  -- Validação completa antes de qualquer efeito, saldos travados em ordem.
  FOR it IN
    SELECT x->>'product_id' AS pid, nullif(x->>'variant_id', '') AS vid,
           sum(coalesce(x->>'qty', x->>'quantity')::numeric)::numeric(14,3) AS qty,
           bool_and(coalesce(x->>'unknown_stock_confirmed', '') = 'true') AS confirmed
    FROM jsonb_array_elements(_items) x GROUP BY 1, 2
    ORDER BY 1, coalesce(nullif(x->>'variant_id', ''), '')
  LOOP
    SELECT * INTO p FROM public.products WHERE id = it.pid AND active;
    IF NOT FOUND THEN
      problems := problems || jsonb_build_object(
        'product_id', it.pid, 'variant_id', it.vid, 'reason', 'unavailable');
      CONTINUE;
    END IF;
    IF it.vid IS NOT NULL THEN
      SELECT * INTO v FROM public.product_variants
      WHERE id = it.vid AND product_id = it.pid AND status = 'active';
      IF NOT FOUND THEN
        problems := problems || jsonb_build_object(
          'product_id', it.pid, 'variant_id', it.vid, 'reason', 'variant_unavailable');
        CONTINUE;
      END IF;
    END IF;
    b := public.ensure_inventory_balance(it.pid, it.vid);
    IF public.stock_is_unknown(it.pid, it.vid, b.physical_qty) THEN
      IF cfg.unknown_stock_policy = 'unavailable' THEN
        problems := problems || jsonb_build_object(
          'product_id', it.pid, 'variant_id', it.vid,
          'reason', 'unknown_stock_unavailable');
      ELSIF NOT it.confirmed THEN
        problems := problems || jsonb_build_object(
          'product_id', it.pid, 'variant_id', it.vid,
          'reason', 'unknown_stock_confirmation_required');
      END IF;
    ELSE
      avail := public.stock_available_qty(
        it.pid, it.vid, b.physical_qty, b.reserved_qty, b.blocked_qty);
      IF avail < it.qty THEN
        problems := problems || jsonb_build_object(
          'product_id', it.pid, 'variant_id', it.vid,
          'reason', 'out_of_stock', 'available', avail);
      END IF;
    END IF;
  END LOOP;
  IF jsonb_array_length(problems) > 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'items', 'problems', problems);
  END IF;

  INSERT INTO public.stock_reservations
    (status, idempotency_key, checkout_key, user_id, expires_at)
  VALUES ('active', _idempotency_key, _checkout_key, auth.uid(),
          now() + make_interval(mins => ttl))
  RETURNING * INTO res;

  FOR it IN
    SELECT x->>'product_id' AS pid, nullif(x->>'variant_id', '') AS vid,
           sum(coalesce(x->>'qty', x->>'quantity')::numeric)::numeric(14,3) AS qty,
           bool_and(coalesce(x->>'unknown_stock_confirmed', '') = 'true') AS confirmed
    FROM jsonb_array_elements(_items) x GROUP BY 1, 2
    ORDER BY 1, coalesce(nullif(x->>'variant_id', ''), '')
  LOOP
    SELECT * INTO b FROM public.inventory_balances
    WHERE product_id = it.pid AND coalesce(variant_id, '') = coalesce(it.vid, '')
    FOR UPDATE;
    INSERT INTO public.stock_reservation_items
      (reservation_id, product_id, variant_id, qty, unit, unknown_stock_confirmed)
    VALUES (res.id, it.pid, it.vid, it.qty, b.unit, it.confirmed);
    UPDATE public.inventory_balances
    SET reserved_qty = reserved_qty + it.qty WHERE id = b.id
    RETURNING * INTO b;
    PERFORM public.record_stock_movement(
      it.pid, it.vid, b.store_id, 'reservation',
      0, it.qty, 0, b.physical_qty, b.reserved_qty, b.blocked_qty,
      'Reserva de checkout', 'reservation', auth.uid(),
      NULL, NULL, res.id, NULL, NULL,
      'reservation:' || res.id || ':' || it.pid || ':' || coalesce(it.vid, ''),
      jsonb_build_object('checkout_key', _checkout_key,
        'unknown_stock', public.stock_is_unknown(it.pid, it.vid, b.physical_qty)));
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'duplicate', false,
    'reservation_id', res.id, 'status', res.status, 'expires_at', res.expires_at,
    'items', (SELECT coalesce(jsonb_agg(jsonb_build_object(
        'product_id', i.product_id, 'variant_id', i.variant_id, 'qty', i.qty)
        ORDER BY i.product_id, coalesce(i.variant_id, '')), '[]'::jsonb)
      FROM public.stock_reservation_items i WHERE i.reservation_id = res.id));
END $$;
REVOKE ALL ON FUNCTION public.reserve_stock(jsonb, text, integer, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reserve_stock(jsonb, text, integer, text)
  TO authenticated, service_role;

-- Libera reserva ativa (devolve o reservado). Repetir é duplicate sem
-- efeito; consumida não libera (volta por cancelamento/devolução).
CREATE OR REPLACE FUNCTION public.release_stock_reservation(
  _reservation_id uuid, _reason text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE res public.stock_reservations; it record;
  b public.inventory_balances; actual numeric;
BEGIN
  PERFORM public.assert_stock_operator();
  SELECT * INTO res FROM public.stock_reservations
  WHERE id = _reservation_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'reservation_not_found');
  END IF;
  IF res.status IN ('released', 'expired') THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'reservation_id', res.id, 'status', res.status);
  END IF;
  IF res.status = 'consumed' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'reservation_already_consumed',
      'reservation_id', res.id, 'status', res.status);
  END IF;
  FOR it IN SELECT * FROM public.stock_reservation_items
            WHERE reservation_id = res.id
            ORDER BY product_id, coalesce(variant_id, '') LOOP
    SELECT * INTO b FROM public.inventory_balances
    WHERE product_id = it.product_id
      AND coalesce(variant_id, '') = coalesce(it.variant_id, '')
    FOR UPDATE;
    IF FOUND AND b.reserved_qty > 0 THEN
      actual := least(b.reserved_qty, it.qty);
      UPDATE public.inventory_balances
      SET reserved_qty = reserved_qty - actual WHERE id = b.id
      RETURNING * INTO b;
      PERFORM public.record_stock_movement(
        it.product_id, it.variant_id, b.store_id, 'release',
        0, -actual, 0, b.physical_qty, b.reserved_qty, b.blocked_qty,
        coalesce(nullif(trim(_reason), ''), 'Reserva liberada'),
        'reservation', auth.uid(), res.order_id, NULL, res.id, NULL, NULL,
        'reservation-release:' || res.id || ':' || it.id, '{}'::jsonb);
    END IF;
  END LOOP;
  UPDATE public.stock_reservations
  SET status = 'released', released_at = now(),
      release_reason = coalesce(nullif(trim(_reason), ''), 'released')
  WHERE id = res.id;
  RETURN jsonb_build_object('ok', true, 'duplicate', false,
    'reservation_id', res.id, 'status', 'released');
END $$;
REVOKE ALL ON FUNCTION public.release_stock_reservation(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.release_stock_reservation(uuid, text)
  TO authenticated, service_role;

-- Consome a reserva no pedido: reservado vira baixa do físico uma única
-- vez (movement 'sale' com os dois deltas). Repetir no mesmo pedido é
-- duplicate; em outro pedido é erro. Vencida expira e não consome.
CREATE OR REPLACE FUNCTION public.consume_stock_reservation(
  _reservation_id uuid, _order_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE res public.stock_reservations; it record;
  b public.inventory_balances; actual numeric;
BEGIN
  PERFORM public.assert_stock_operator();
  SELECT * INTO res FROM public.stock_reservations
  WHERE id = _reservation_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'reservation_not_found');
  END IF;
  IF res.status = 'consumed' THEN
    IF res.order_id = _order_id THEN
      RETURN jsonb_build_object('ok', true, 'duplicate', true,
        'reservation_id', res.id, 'status', res.status, 'order_id', res.order_id);
    END IF;
    RETURN jsonb_build_object('ok', false, 'error', 'reservation_already_consumed',
      'reservation_id', res.id, 'order_id', res.order_id);
  END IF;
  IF res.status <> 'active' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'reservation_not_active',
      'reservation_id', res.id, 'status', res.status);
  END IF;
  IF res.expires_at <= now() THEN
    FOR it IN SELECT * FROM public.stock_reservation_items
              WHERE reservation_id = res.id
              ORDER BY product_id, coalesce(variant_id, '') LOOP
      SELECT * INTO b FROM public.inventory_balances
      WHERE product_id = it.product_id
        AND coalesce(variant_id, '') = coalesce(it.variant_id, '')
      FOR UPDATE;
      IF FOUND AND b.reserved_qty > 0 THEN
        actual := least(b.reserved_qty, it.qty);
        UPDATE public.inventory_balances
        SET reserved_qty = reserved_qty - actual WHERE id = b.id
        RETURNING * INTO b;
        PERFORM public.record_stock_movement(
          it.product_id, it.variant_id, b.store_id, 'expiry',
          0, -actual, 0, b.physical_qty, b.reserved_qty, b.blocked_qty,
          'Reserva expirada (TTL)', 'reservation', auth.uid(),
          res.order_id, NULL, res.id, NULL, NULL,
          'reservation-expire:' || res.id || ':' || it.id, '{}'::jsonb);
      END IF;
    END LOOP;
    UPDATE public.stock_reservations
    SET status = 'expired', released_at = now(), release_reason = 'ttl_expired'
    WHERE id = res.id;
    RETURN jsonb_build_object('ok', false, 'error', 'reservation_expired',
      'reservation_id', res.id, 'status', 'expired');
  END IF;

  FOR it IN SELECT * FROM public.stock_reservation_items
            WHERE reservation_id = res.id
            ORDER BY product_id, coalesce(variant_id, '') LOOP
    b := public.ensure_inventory_balance(it.product_id, it.variant_id);
    actual := least(b.reserved_qty, it.qty);
    UPDATE public.inventory_balances
    SET reserved_qty = reserved_qty - actual,
        -- Desconhecido não baixa físico-cache não confiável (nem inventa).
        physical_qty = CASE
          WHEN public.stock_is_unknown(it.product_id, it.variant_id, physical_qty)
          THEN physical_qty ELSE physical_qty - it.qty END
    WHERE id = b.id
    RETURNING * INTO b;
    PERFORM public.record_stock_movement(
      it.product_id, it.variant_id, b.store_id, 'sale',
      -it.qty, -actual, 0, b.physical_qty, b.reserved_qty, b.blocked_qty,
      'Baixa da reserva no pedido', 'checkout', auth.uid(),
      _order_id, NULL, res.id, NULL, NULL,
      'reservation-consume:' || res.id || ':' || it.id,
      jsonb_build_object('unknown_stock',
        public.stock_is_unknown(it.product_id, it.variant_id, b.physical_qty)));
    PERFORM public.sync_stock_cache(it.product_id, it.variant_id, b.physical_qty);
  END LOOP;
  UPDATE public.stock_reservations
  SET status = 'consumed', order_id = _order_id, consumed_at = now()
  WHERE id = res.id;
  RETURN jsonb_build_object('ok', true, 'duplicate', false,
    'reservation_id', res.id, 'status', 'consumed', 'order_id', _order_id);
END $$;
REVOKE ALL ON FUNCTION public.consume_stock_reservation(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.consume_stock_reservation(uuid, uuid)
  TO authenticated, service_role;

-- Ajuste manual do admin (entrada/saída/perda/vencimento/correção/
-- inventário pelo delta, sempre com motivo). _movement_type grava o tipo
-- REAL no ledger (entry/exit/loss/expiry/adjustment) com sinal coerente:
-- entry > 0, exit/loss/expiry < 0, adjustment <> 0 — nada de tipo
-- prefixado no motivo. Em produto desconhecido, um delta positivo
-- ESTABELECE o físico contado e marca 'tracked' (é o caminho
-- inventário -> controlado); delta negativo sobre desconhecido é recusado,
-- porque não há saldo do qual subtrair. Bloqueado quando
-- allow_local_adjustments=false (ex.: ERP NexaPDV é a fonte do físico).
-- DROP da assinatura antiga (sem _movement_type) antes do CREATE: sem ele
-- as duas coexistiriam como overloads e a chamada por nome via PostgREST
-- ficaria ambígua. Chamadores antigos por nome continuam valendo pelo
-- DEFAULT 'adjustment'.
DROP FUNCTION IF EXISTS public.adjust_stock(text, text, numeric, text, text, text);
CREATE OR REPLACE FUNCTION public.adjust_stock(
  _product_id text, _variant_id text, _qty_delta numeric, _reason text,
  _idempotency_key text DEFAULT NULL, _origin text DEFAULT 'manual',
  _movement_type text DEFAULT 'adjustment')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE cfg public.stock_settings; b public.inventory_balances;
  existing public.stock_movements; mid uuid; new_physical numeric; unknown boolean;
  movement_type text := coalesce(_movement_type, 'adjustment');
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF movement_type NOT IN ('entry', 'exit', 'loss', 'expiry', 'adjustment') THEN
    RAISE EXCEPTION 'invalid_movement_type';
  END IF;
  IF _qty_delta IS NULL OR _qty_delta = 0 THEN RAISE EXCEPTION 'invalid_qty_delta'; END IF;
  IF (movement_type = 'entry' AND _qty_delta < 0)
     OR (movement_type IN ('exit', 'loss', 'expiry') AND _qty_delta > 0) THEN
    RAISE EXCEPTION 'movement_sign_mismatch';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN RAISE EXCEPTION 'reason_required'; END IF;
  IF coalesce(_origin, 'manual') NOT IN ('manual', 'inventory_count') THEN
    RAISE EXCEPTION 'invalid_origin';
  END IF;
  IF _idempotency_key IS NOT NULL THEN
    SELECT * INTO existing FROM public.stock_movements
    WHERE idempotency_key = _idempotency_key;
    IF FOUND THEN
      RETURN jsonb_build_object('ok', true, 'duplicate', true,
        'movement_id', existing.id, 'movement_type', existing.movement_type,
        'physical_qty', existing.physical_after);
    END IF;
  END IF;
  SELECT * INTO cfg FROM public.stock_settings WHERE id;
  IF NOT cfg.allow_local_adjustments THEN
    RAISE EXCEPTION 'local_adjustments_disabled';
  END IF;
  b := public.ensure_inventory_balance(_product_id, _variant_id);
  unknown := public.stock_is_unknown(_product_id, _variant_id, b.physical_qty);
  IF unknown THEN
    IF _qty_delta < 0 THEN RAISE EXCEPTION 'unknown_stock_adjustment'; END IF;
    new_physical := _qty_delta;
  ELSE
    new_physical := b.physical_qty + _qty_delta;
    IF new_physical < b.reserved_qty + b.blocked_qty THEN
      RAISE EXCEPTION 'insufficient_stock';
    END IF;
  END IF;
  UPDATE public.inventory_balances SET physical_qty = new_physical
  WHERE id = b.id RETURNING * INTO b;
  IF _variant_id IS NULL THEN
    UPDATE public.products SET stock_tracking = 'tracked' WHERE id = _product_id;
  END IF;
  mid := public.record_stock_movement(
    _product_id, _variant_id, b.store_id, movement_type,
    _qty_delta, 0, 0, b.physical_qty, b.reserved_qty, b.blocked_qty,
    trim(_reason), coalesce(_origin, 'manual'), auth.uid(),
    NULL, NULL, NULL, NULL, NULL, _idempotency_key,
    jsonb_build_object('established_from_unknown', unknown));
  PERFORM public.sync_stock_cache(_product_id, _variant_id, b.physical_qty);
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'movement_id', mid,
    'movement_type', movement_type, 'physical_qty', b.physical_qty,
    'available_qty', public.stock_available_qty(
      _product_id, _variant_id, b.physical_qty, b.reserved_qty, b.blocked_qty));
END $$;
REVOKE ALL ON FUNCTION public.adjust_stock(text, text, numeric, text, text, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.adjust_stock(text, text, numeric, text, text, text, text)
  TO authenticated, service_role;

-- Bloqueio/desbloqueio manual (avaria em conferência, retenção): muda só o
-- disponível, nunca o físico. Movement 'block'/'unblock' com motivo.
CREATE OR REPLACE FUNCTION public.set_stock_blocked(
  _product_id text, _variant_id text, _blocked_delta numeric, _reason text,
  _idempotency_key text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE cfg public.stock_settings; b public.inventory_balances;
  existing public.stock_movements; mid uuid; new_blocked numeric;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF _blocked_delta IS NULL OR _blocked_delta = 0 THEN
    RAISE EXCEPTION 'invalid_blocked_delta';
  END IF;
  IF coalesce(trim(_reason), '') = '' THEN RAISE EXCEPTION 'reason_required'; END IF;
  IF _idempotency_key IS NOT NULL THEN
    SELECT * INTO existing FROM public.stock_movements
    WHERE idempotency_key = _idempotency_key;
    IF FOUND THEN
      RETURN jsonb_build_object('ok', true, 'duplicate', true,
        'movement_id', existing.id, 'blocked_qty', existing.blocked_after);
    END IF;
  END IF;
  SELECT * INTO cfg FROM public.stock_settings WHERE id;
  IF NOT cfg.allow_local_adjustments THEN
    RAISE EXCEPTION 'local_adjustments_disabled';
  END IF;
  b := public.ensure_inventory_balance(_product_id, _variant_id);
  new_blocked := b.blocked_qty + _blocked_delta;
  IF new_blocked < 0 THEN RAISE EXCEPTION 'blocked_qty_negative'; END IF;
  IF NOT public.stock_is_unknown(_product_id, _variant_id, b.physical_qty)
     AND b.reserved_qty + new_blocked > b.physical_qty THEN
    RAISE EXCEPTION 'insufficient_available';
  END IF;
  UPDATE public.inventory_balances SET blocked_qty = new_blocked
  WHERE id = b.id RETURNING * INTO b;
  mid := public.record_stock_movement(
    _product_id, _variant_id, b.store_id,
    CASE WHEN _blocked_delta > 0 THEN 'block' ELSE 'unblock' END,
    0, 0, _blocked_delta, b.physical_qty, b.reserved_qty, b.blocked_qty,
    trim(_reason), 'manual', auth.uid(),
    NULL, NULL, NULL, NULL, NULL, _idempotency_key, '{}'::jsonb);
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'movement_id', mid,
    'blocked_qty', b.blocked_qty,
    'available_qty', public.stock_available_qty(
      _product_id, _variant_id, b.physical_qty, b.reserved_qty, b.blocked_qty));
END $$;
REVOKE ALL ON FUNCTION public.set_stock_blocked(text, text, numeric, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_stock_blocked(text, text, numeric, text, text)
  TO authenticated, service_role;

-- Movimentação vinda do ERP (NexaPDV): só service_role (server-to-server,
-- nunca browser), só quando erp_source_of_truth='nexapdv' e idempotente por
-- external_ref (replay = duplicate sem efeito, mesmo se o payload divergir:
-- payload_mismatch avisa para a fila de conferência). Venda de balcão do PDV
-- entra como 'sale' negativa; venda ONLINE já baixada aqui NÃO deve ser
-- reenviada como movimento externo (anti dupla contagem, contrato §6).
-- 'block'/'unblock' mexem no bloqueado; os demais tipos, no físico.
CREATE OR REPLACE FUNCTION public.record_external_stock_movement(
  _product_id text, _variant_id text, _movement_type text, _qty_delta numeric,
  _external_ref text, _reason text DEFAULT NULL,
  _metadata jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE cfg public.stock_settings; b public.inventory_balances;
  existing public.stock_movements; mid uuid; unknown boolean;
  new_physical numeric; new_blocked numeric;
BEGIN
  IF coalesce(auth.role(), '') <> 'service_role' THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF coalesce(trim(_external_ref), '') = '' THEN
    RAISE EXCEPTION 'external_ref_required';
  END IF;
  IF _movement_type NOT IN ('entry', 'exit', 'sale', 'return', 'loss',
      'expiry', 'adjustment', 'block', 'unblock') THEN
    RAISE EXCEPTION 'invalid_movement_type';
  END IF;
  IF _qty_delta IS NULL OR _qty_delta = 0
     OR (_movement_type IN ('entry', 'return', 'block') AND _qty_delta < 0)
     OR (_movement_type IN ('exit', 'sale', 'loss', 'expiry', 'unblock')
         AND _qty_delta > 0) THEN
    RAISE EXCEPTION 'invalid_qty_delta';
  END IF;
  SELECT * INTO existing FROM public.stock_movements
  WHERE external_ref = _external_ref;
  IF FOUND THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'movement_id', existing.id,
      'payload_mismatch', existing.product_id <> _product_id
        OR coalesce(existing.variant_id, '') <> coalesce(_variant_id, '')
        OR existing.movement_type <> _movement_type
        OR (CASE WHEN _movement_type IN ('block', 'unblock')
                 THEN existing.blocked_delta ELSE existing.qty_delta END)
           <> _qty_delta);
  END IF;
  SELECT * INTO cfg FROM public.stock_settings WHERE id;
  IF cfg.erp_source_of_truth <> 'nexapdv' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'erp_source_not_nexapdv');
  END IF;
  b := public.ensure_inventory_balance(_product_id, _variant_id);
  unknown := public.stock_is_unknown(_product_id, _variant_id, b.physical_qty);
  IF _movement_type IN ('block', 'unblock') THEN
    new_blocked := b.blocked_qty + _qty_delta;
    IF new_blocked < 0 THEN RAISE EXCEPTION 'blocked_qty_negative'; END IF;
    IF NOT unknown AND b.reserved_qty + new_blocked > b.physical_qty THEN
      RAISE EXCEPTION 'insufficient_available';
    END IF;
    UPDATE public.inventory_balances SET blocked_qty = new_blocked
    WHERE id = b.id RETURNING * INTO b;
    mid := public.record_stock_movement(
      _product_id, _variant_id, b.store_id, _movement_type,
      0, 0, _qty_delta, b.physical_qty, b.reserved_qty, b.blocked_qty,
      _reason, 'external_nexapdv', NULL,
      NULL, NULL, NULL, NULL, _external_ref, 'external:' || _external_ref,
      coalesce(_metadata, '{}'::jsonb));
  ELSE
    IF unknown THEN
      IF _qty_delta < 0 THEN RAISE EXCEPTION 'unknown_stock_movement'; END IF;
      new_physical := _qty_delta;
    ELSE
      new_physical := b.physical_qty + _qty_delta;
      IF new_physical < b.reserved_qty + b.blocked_qty THEN
        RAISE EXCEPTION 'insufficient_stock';
      END IF;
    END IF;
    UPDATE public.inventory_balances SET physical_qty = new_physical
    WHERE id = b.id RETURNING * INTO b;
    IF _variant_id IS NULL THEN
      UPDATE public.products SET stock_tracking = 'tracked' WHERE id = _product_id;
    END IF;
    mid := public.record_stock_movement(
      _product_id, _variant_id, b.store_id, _movement_type,
      _qty_delta, 0, 0, b.physical_qty, b.reserved_qty, b.blocked_qty,
      _reason, 'external_nexapdv', NULL,
      NULL, NULL, NULL, NULL, _external_ref, 'external:' || _external_ref,
      coalesce(_metadata, '{}'::jsonb)
        || jsonb_build_object('established_from_unknown', unknown));
    PERFORM public.sync_stock_cache(_product_id, _variant_id, b.physical_qty);
  END IF;
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'movement_id', mid,
    'physical_qty', b.physical_qty, 'blocked_qty', b.blocked_qty,
    'available_qty', public.stock_available_qty(
      _product_id, _variant_id, b.physical_qty, b.reserved_qty, b.blocked_qty));
END $$;
REVOKE ALL ON FUNCTION public.record_external_stock_movement(
  text, text, text, numeric, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_external_stock_movement(
  text, text, text, numeric, text, text, jsonb) TO service_role;

-- Devolução autorizada: só admin, só pedido ENTREGUE, parcial por item,
-- nunca mais do que foi entregue (devoluções anteriores somam, com ou sem
-- retorno ao físico). _qty na unidade do saldo (kg no item de peso, teto
-- pelo peso real/estimado). Não reabre pedido nem mexe em pontos.
-- _restock=true (padrão): o item volta ao físico. _restock=false
-- (danificado/vencido/descarte): NÃO mexe no físico/cache, mas registra
-- movement 'return' com qty_delta=0 e metadata restock=false/condition/
-- returned_qty — é esse registro que marca o item como devolvido, conta
-- no teto do entregue e torna a repetição idempotente pela chave.
-- DROP da assinatura antiga (sem _restock/_condition) antes do CREATE,
-- pelo mesmo motivo do adjust_stock: overload ambíguo no PostgREST.
-- Se uma versão anterior desta migration já criou a tabela, a constraint
-- antiga barraria o qty_delta=0: troca pela nova (idempotente).
ALTER TABLE public.stock_movements
  DROP CONSTRAINT IF EXISTS stock_movements_has_delta;
ALTER TABLE public.stock_movements
  ADD CONSTRAINT stock_movements_has_delta CHECK (
    qty_delta <> 0 OR reserved_delta <> 0 OR blocked_delta <> 0
    OR (movement_type = 'return' AND qty_delta = 0
        AND metadata->>'restock' = 'false'));
DROP FUNCTION IF EXISTS public.authorize_stock_return(uuid, uuid, numeric, text, text);
CREATE OR REPLACE FUNCTION public.authorize_stock_return(
  _order_id uuid, _order_item_id uuid, _qty numeric, _reason text,
  _idempotency_key text DEFAULT NULL, _restock boolean DEFAULT true,
  _condition text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE cfg public.stock_settings; o public.orders; item public.order_items;
  b public.inventory_balances; existing public.stock_movements; mid uuid;
  max_qty numeric; already numeric;
  restock boolean := coalesce(_restock, true);
  condition text := coalesce(nullif(trim(_condition), ''),
    CASE WHEN coalesce(_restock, true) THEN 'resellable' ELSE 'discarded' END);
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF condition NOT IN ('resellable', 'damaged', 'expired', 'discarded')
     OR (restock AND condition <> 'resellable')
     OR (NOT restock AND condition = 'resellable') THEN
    RAISE EXCEPTION 'invalid_return_condition';
  END IF;
  IF _qty IS NULL OR _qty <= 0 THEN RAISE EXCEPTION 'invalid_qty'; END IF;
  IF coalesce(trim(_reason), '') = '' THEN RAISE EXCEPTION 'reason_required'; END IF;
  IF _idempotency_key IS NOT NULL THEN
    SELECT * INTO existing FROM public.stock_movements
    WHERE idempotency_key = _idempotency_key;
    IF FOUND THEN
      RETURN jsonb_build_object('ok', true, 'duplicate', true,
        'movement_id', existing.id,
        'restock', coalesce((existing.metadata->>'restock')::boolean, true),
        'condition', existing.metadata->>'condition');
    END IF;
  END IF;
  SELECT * INTO cfg FROM public.stock_settings WHERE id;
  IF NOT cfg.allow_local_adjustments THEN
    RAISE EXCEPTION 'local_adjustments_disabled';
  END IF;
  SELECT * INTO o FROM public.orders WHERE id = _order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'order_not_found'; END IF;
  IF o.status <> 'delivered' THEN RAISE EXCEPTION 'order_not_delivered'; END IF;
  SELECT * INTO item FROM public.order_items
  WHERE id = _order_item_id AND order_id = _order_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'order_item_not_found'; END IF;
  max_qty := CASE WHEN item.sale_mode = 'weight'
    THEN coalesce(item.actual_grams, item.estimated_grams, 0)
         * item.quantity / 1000.0
    ELSE item.quantity::numeric END;
  -- Teto conta TODA devolução registrada: com retorno, qty_delta; sem
  -- retorno (qty_delta=0), o returned_qty da metadata. Sem isso o mesmo
  -- item descartado poderia ser "devolvido" de novo sem limite.
  SELECT coalesce(sum(CASE
      WHEN coalesce((metadata->>'restock')::boolean, true) THEN qty_delta
      ELSE coalesce((metadata->>'returned_qty')::numeric, 0) END), 0)
    INTO already FROM public.stock_movements
  WHERE movement_type = 'return' AND order_item_id = _order_item_id;
  IF already + _qty > max_qty THEN RAISE EXCEPTION 'return_qty_exceeded'; END IF;
  b := public.ensure_inventory_balance(item.product_id, item.variant_id);
  IF restock
     AND NOT public.stock_is_unknown(item.product_id, item.variant_id, b.physical_qty) THEN
    UPDATE public.inventory_balances
    SET physical_qty = physical_qty + _qty WHERE id = b.id
    RETURNING * INTO b;
  END IF;
  mid := public.record_stock_movement(
    item.product_id, item.variant_id, b.store_id, 'return',
    CASE WHEN restock THEN _qty ELSE 0 END,
    0, 0, b.physical_qty, b.reserved_qty, b.blocked_qty,
    trim(_reason), 'return', auth.uid(),
    _order_id, _order_item_id, NULL, NULL, NULL, _idempotency_key,
    jsonb_build_object('restock', restock, 'condition', condition,
      'returned_qty', _qty, 'returned_total', already + _qty,
      'max_qty', max_qty, 'unknown_stock',
      public.stock_is_unknown(item.product_id, item.variant_id, b.physical_qty)));
  IF restock THEN
    PERFORM public.sync_stock_cache(item.product_id, item.variant_id, b.physical_qty);
  END IF;
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'movement_id', mid,
    'restock', restock, 'condition', condition,
    'physical_qty', b.physical_qty, 'returned_total', already + _qty,
    'remaining_qty', max_qty - already - _qty);
END $$;
REVOKE ALL ON FUNCTION public.authorize_stock_return(
  uuid, uuid, numeric, text, text, boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.authorize_stock_return(
  uuid, uuid, numeric, text, text, boolean, text) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- place_order: MESMA assinatura/contrato da 0008, agora sobre o ledger.
-- Além de {product_id, quantity, variant_id?, estimated_grams?}, cada item
-- aceita:
--   * reservation_id: consome uma reserva ATIVA existente (criada por
--     reserve_stock) cujos itens batem exatamente com as linhas que a
--     referenciam — sem nova reserva e sem baixa dupla;
--   * unknown_stock_confirmed: confirmação exigida pela policy 'confirm'
--     para vender item de estoque desconhecido.
-- Sem reserva prévia, as linhas diretas criam uma reserva 'consumed'
-- vinculada ao pedido e baixam o físico uma vez (movement 'sale' por
-- produto/variação), atualizando o cache legado floor(physical) quando
-- controlado. Problema em qualquer item retorna problems SEM efeito de
-- pedido/reserva/baixa (só a expiração de TTL e a criação de saldo que
-- faltava, ambas idempotentes, podem ter acontecido).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.place_order(
  _idempotency_key uuid, _user_id uuid, _customer_name text, _customer_phone text,
  _cep text, _delivery_address text, _delivery_date date, _delivery_slot text,
  _payment_method text, _notes text, _items jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  existing public.orders;
  cfg public.delivery_settings;
  stock_cfg public.stock_settings;
  z public.delivery_zones;
  s public.delivery_slots;
  local_now timestamp := (now() AT TIME ZONE 'America/Sao_Paulo');
  cep_digits text := regexp_replace(coalesce(_cep, ''), '\D', '', 'g');
  phone_digits text := regexp_replace(coalesce(_customer_phone, ''), '\D', '', 'g');
  used int;
  it record;
  agg record;
  p public.products;
  v public.product_variants;
  b public.inventory_balances;
  res public.stock_reservations;
  line_price numeric(10,2);
  grams int;
  order_store uuid;
  sub numeric(10,2) := 0;
  fee numeric(10,2);
  new_order public.orders;
  problems jsonb := '[]'::jsonb;
  avail numeric;
  consume_result jsonb;
  consumed_ids uuid[] := '{}';
  direct_reservation_id uuid;
  mismatch boolean;
BEGIN
  SELECT * INTO existing FROM public.orders WHERE idempotency_key = _idempotency_key;
  IF FOUND THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true, 'id', existing.id, 'order_number', existing.order_number,
      'subtotal', existing.subtotal, 'delivery_fee', existing.delivery_fee, 'discount', existing.discount, 'total', existing.total);
  END IF;
  IF jsonb_typeof(_items) <> 'array' OR jsonb_array_length(_items) = 0 OR jsonb_array_length(_items) > 200 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'empty_cart');
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(_items) x
             WHERE nullif(x->>'reservation_id', '') IS NOT NULL
               AND (x->>'reservation_id') !~
                 '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_items');
  END IF;

  -- TTL vale mesmo sem cron: reserva vencida libera antes de validar.
  PERFORM public.expire_stock_reservations();
  SELECT * INTO stock_cfg FROM public.stock_settings WHERE id;

  SELECT * INTO cfg FROM public.delivery_settings WHERE id;
  IF length(cep_digits) <> 8 THEN RETURN jsonb_build_object('ok', false, 'error', 'invalid_cep'); END IF;
  SELECT * INTO z FROM public.delivery_zones WHERE active AND cep_digits BETWEEN cep_start AND cep_end
    ORDER BY fee_override NULLS LAST LIMIT 1;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'out_of_area'); END IF;

  SELECT * INTO s FROM public.delivery_slots WHERE id = _delivery_slot AND active;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'invalid_slot'); END IF;
  IF NOT (extract(dow FROM _delivery_date)::int = ANY (s.weekdays))
     OR EXISTS (SELECT 1 FROM public.delivery_closures WHERE day = _delivery_date) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'closed_day');
  END IF;
  IF _delivery_date + make_interval(hours => s.start_hour) < local_now + make_interval(mins => cfg.min_lead_minutes)
     OR _delivery_date > local_now::date + cfg.max_days_ahead THEN
    RETURN jsonb_build_object('ok', false, 'error', 'slot_unavailable');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('slot:' || _delivery_date::text || ':' || _delivery_slot));
  IF EXISTS (SELECT 1 FROM public.orders WHERE delivery_date = _delivery_date AND delivery_slot = _delivery_slot
      AND status <> 'cancelled' AND regexp_replace(customer_phone, '\D', '', 'g') = phone_digits) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'duplicate_booking');
  END IF;
  SELECT count(*) INTO used FROM public.orders WHERE delivery_date = _delivery_date AND delivery_slot = _delivery_slot AND status <> 'cancelled';
  IF used >= s.capacity THEN RETURN jsonb_build_object('ok', false, 'error', 'slot_full'); END IF;

  -- Locks em ordem canônica: reservas referenciadas (por id), saldos
  -- (produto/variação), produtos e variações. Dois checkouts disputando a
  -- última unidade serializam no saldo, sem oversell e sem deadlock.
  PERFORM 1 FROM public.stock_reservations
  WHERE id IN (SELECT DISTINCT nullif(x->>'reservation_id', '')::uuid
               FROM jsonb_array_elements(_items) x
               WHERE nullif(x->>'reservation_id', '') IS NOT NULL)
  ORDER BY id FOR UPDATE;
  FOR agg IN
    SELECT DISTINCT x->>'product_id' AS pid, nullif(x->>'variant_id', '') AS vid
    FROM jsonb_array_elements(_items) x
    ORDER BY 1, coalesce(nullif(x->>'variant_id', ''), '')
  LOOP
    IF EXISTS (SELECT 1 FROM public.products WHERE id = agg.pid)
       AND (agg.vid IS NULL OR EXISTS (
         SELECT 1 FROM public.product_variants
         WHERE id = agg.vid AND product_id = agg.pid)) THEN
      PERFORM public.ensure_inventory_balance(agg.pid, agg.vid);
    END IF;
  END LOOP;
  PERFORM 1 FROM public.products
  WHERE id IN (SELECT DISTINCT x->>'product_id' FROM jsonb_array_elements(_items) x)
  ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.product_variants
  WHERE id IN (SELECT DISTINCT nullif(x->>'variant_id', '')
               FROM jsonb_array_elements(_items) x
               WHERE nullif(x->>'variant_id', '') IS NOT NULL)
  ORDER BY id FOR UPDATE;

  -- Linhas agrupadas por produto+variação+gramas+reserva (repetida soma).
  FOR it IN
    SELECT x->>'product_id' AS pid,
           nullif(x->>'variant_id', '') AS vid,
           nullif(x->>'estimated_grams', '')::int AS grams,
           nullif(x->>'reservation_id', '')::uuid AS reservation_id,
           sum((x->>'quantity')::int)::int AS qty
    FROM jsonb_array_elements(_items) x GROUP BY 1, 2, 3, 4
    ORDER BY 1, coalesce(nullif(x->>'variant_id', ''), '')
  LOOP
    SELECT * INTO p FROM public.products WHERE id = it.pid AND active;
    IF NOT FOUND THEN
      problems := problems || jsonb_build_object('product_id', it.pid, 'reason', 'unavailable');
      CONTINUE;
    END IF;
    IF order_store IS NULL THEN
      order_store := p.store_id;
    ELSIF p.store_id IS DISTINCT FROM order_store THEN
      problems := problems || jsonb_build_object('product_id', it.pid, 'reason', 'mixed_stores');
      CONTINUE;
    END IF;
    IF it.qty IS NULL OR it.qty < 1 OR it.qty > 999 THEN
      problems := problems || jsonb_build_object('product_id', it.pid, 'reason', 'invalid_quantity');
      CONTINUE;
    END IF;

    v := NULL;
    IF it.vid IS NOT NULL THEN
      SELECT * INTO v FROM public.product_variants
      WHERE id = it.vid AND product_id = p.id AND status = 'active';
      IF NOT FOUND THEN
        problems := problems || jsonb_build_object('product_id', it.pid, 'variant_id', it.vid, 'reason', 'variant_unavailable');
        CONTINUE;
      END IF;
    END IF;

    grams := NULL;
    IF p.sale_mode = 'weight' THEN
      grams := coalesce(it.grams, p.default_grams);
      IF grams IS NULL OR grams < 1
         OR (p.min_increment_grams IS NOT NULL AND grams % p.min_increment_grams <> 0)
         OR p.price_per_kg IS NULL THEN
        problems := problems || jsonb_build_object('product_id', it.pid, 'reason', 'invalid_weight');
        CONTINUE;
      END IF;
      line_price := round(p.price_per_kg * grams / 1000.0, 2);
    ELSE
      line_price := coalesce(v.price, p.price);
    END IF;
    sub := sub + round(line_price * it.qty, 2);
  END LOOP;

  -- Estoque das linhas DIRETAS (sem reserva prévia), agregado por
  -- produto/variação: disponível = físico − reservado − bloqueado − lote
  -- vencido; desconhecido segue a policy. Linha com reservation_id já está
  -- reservada: validar de novo contaria a reserva contra ela mesma.
  FOR agg IN
    SELECT g.pid, g.vid, sum(g.stock_qty)::numeric(14,3) AS stock_qty,
           bool_and(g.confirmed) AS confirmed
    FROM (
      SELECT x->>'product_id' AS pid, nullif(x->>'variant_id', '') AS vid,
             CASE WHEN pr.sale_mode = 'weight'
                  THEN coalesce(nullif(x->>'estimated_grams', '')::int,
                                pr.default_grams) * (x->>'quantity')::int / 1000.0
                  ELSE (x->>'quantity')::int::numeric END AS stock_qty,
             coalesce(x->>'unknown_stock_confirmed', '') = 'true' AS confirmed
      FROM jsonb_array_elements(_items) x
      JOIN public.products pr ON pr.id = x->>'product_id' AND pr.active
      LEFT JOIN public.product_variants vr
        ON vr.id = nullif(x->>'variant_id', '') AND vr.product_id = pr.id
           AND vr.status = 'active'
      WHERE nullif(x->>'reservation_id', '') IS NULL
        AND (nullif(x->>'variant_id', '') IS NULL OR vr.id IS NOT NULL)
        AND (x->>'quantity')::int BETWEEN 1 AND 999
        AND (pr.sale_mode <> 'weight' OR (
          coalesce(nullif(x->>'estimated_grams', '')::int, pr.default_grams) >= 1
          AND pr.price_per_kg IS NOT NULL
          AND (pr.min_increment_grams IS NULL
               OR coalesce(nullif(x->>'estimated_grams', '')::int, pr.default_grams)
                  % pr.min_increment_grams = 0)))
    ) g
    GROUP BY g.pid, g.vid
    ORDER BY g.pid, coalesce(g.vid, '')
  LOOP
    SELECT * INTO b FROM public.inventory_balances
    WHERE product_id = agg.pid
      AND coalesce(variant_id, '') = coalesce(agg.vid, '')
    FOR UPDATE;
    IF NOT FOUND THEN
      problems := problems || jsonb_build_object(
        'product_id', agg.pid, 'variant_id', agg.vid, 'reason', 'unavailable');
    ELSIF public.stock_is_unknown(agg.pid, agg.vid, b.physical_qty) THEN
      IF stock_cfg.unknown_stock_policy = 'unavailable' THEN
        problems := problems || jsonb_build_object(
          'product_id', agg.pid, 'variant_id', agg.vid,
          'reason', 'unknown_stock_unavailable');
      ELSIF NOT agg.confirmed THEN
        problems := problems || jsonb_build_object(
          'product_id', agg.pid, 'variant_id', agg.vid,
          'reason', 'unknown_stock_confirmation_required');
      END IF;
    ELSE
      avail := public.stock_available_qty(
        agg.pid, agg.vid, b.physical_qty, b.reserved_qty, b.blocked_qty);
      IF avail < agg.stock_qty THEN
        problems := problems || jsonb_build_object(
          'product_id', agg.pid, 'variant_id', agg.vid,
          'reason', 'out_of_stock', 'available', avail);
      END IF;
    END IF;
  END LOOP;

  -- Reserva referenciada precisa estar ativa e bater EXATAMENTE com as
  -- linhas que a referenciam (produto/variação/quantidade de saldo):
  -- consumir reserva maior baixaria item que não está no pedido.
  FOR agg IN
    SELECT DISTINCT nullif(x->>'reservation_id', '')::uuid AS reservation_id
    FROM jsonb_array_elements(_items) x
    WHERE nullif(x->>'reservation_id', '') IS NOT NULL
    ORDER BY 1
  LOOP
    SELECT * INTO res FROM public.stock_reservations WHERE id = agg.reservation_id;
    IF NOT FOUND THEN
      problems := problems || jsonb_build_object(
        'reservation_id', agg.reservation_id, 'reason', 'reservation_not_found');
      CONTINUE;
    END IF;
    IF res.status <> 'active' OR res.expires_at <= now() THEN
      problems := problems || jsonb_build_object(
        'reservation_id', agg.reservation_id, 'reason', 'reservation_not_active',
        'status', res.status);
      CONTINUE;
    END IF;
    WITH ord AS (
      SELECT g.pid AS product_id, g.vid AS variant_id,
             sum(g.stock_qty)::numeric(14,3) AS qty
      FROM (
        SELECT x->>'product_id' AS pid, nullif(x->>'variant_id', '') AS vid,
               CASE WHEN pr.sale_mode = 'weight'
                    THEN coalesce(nullif(x->>'estimated_grams', '')::int,
                                  pr.default_grams) * (x->>'quantity')::int / 1000.0
                    ELSE (x->>'quantity')::int::numeric END AS stock_qty
        FROM jsonb_array_elements(_items) x
        JOIN public.products pr ON pr.id = x->>'product_id'
        WHERE nullif(x->>'reservation_id', '')::uuid = agg.reservation_id
      ) g GROUP BY g.pid, g.vid
    ), res_items AS (
      SELECT product_id, variant_id, qty FROM public.stock_reservation_items
      WHERE reservation_id = agg.reservation_id
    )
    SELECT EXISTS (SELECT * FROM ord EXCEPT SELECT * FROM res_items)
        OR EXISTS (SELECT * FROM res_items EXCEPT SELECT * FROM ord)
    INTO mismatch;
    IF mismatch THEN
      problems := problems || jsonb_build_object(
        'reservation_id', agg.reservation_id, 'reason', 'reservation_mismatch');
    END IF;
  END LOOP;

  IF jsonb_array_length(problems) > 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'items', 'problems', problems);
  END IF;
  IF sub < cfg.min_order THEN
    RETURN jsonb_build_object('ok', false, 'error', 'below_minimum', 'min_order', cfg.min_order);
  END IF;

  fee := CASE WHEN cfg.free_threshold IS NOT NULL AND sub >= cfg.free_threshold THEN 0
              ELSE coalesce(z.fee_override, cfg.delivery_fee) END;

  INSERT INTO public.orders (idempotency_key, user_id, store_id, customer_name, customer_phone, delivery_address,
    delivery_date, delivery_slot, subtotal, delivery_fee, discount, total, payment_method, notes)
  VALUES (_idempotency_key, _user_id, order_store, _customer_name, _customer_phone, _delivery_address,
    _delivery_date, _delivery_slot, sub, fee, 0, sub + fee, _payment_method, NULLIF(_notes, ''))
  RETURNING * INTO new_order;

  INSERT INTO public.order_items (order_id, product_id, product_name, product_brand, product_unit,
    quantity, unit_price, subtotal, sku, ean, variant_id, variant_name, sale_mode,
    estimated_grams, weight_approval_status)
  SELECT new_order.id, pr.id, pr.name, pr.brand, pr.unit, q.qty,
    CASE WHEN pr.sale_mode = 'weight'
         THEN round(pr.price_per_kg * coalesce(q.grams, pr.default_grams) / 1000.0, 2)
         ELSE coalesce(vr.price, pr.price) END,
    round((CASE WHEN pr.sale_mode = 'weight'
         THEN round(pr.price_per_kg * coalesce(q.grams, pr.default_grams) / 1000.0, 2)
         ELSE coalesce(vr.price, pr.price) END) * q.qty, 2),
    coalesce(vr.sku, pr.sku), coalesce(vr.ean, pr.ean), vr.id, vr.name, pr.sale_mode,
    CASE WHEN pr.sale_mode = 'weight' THEN coalesce(q.grams, pr.default_grams) END,
    CASE WHEN pr.sale_mode = 'weight' THEN 'pending' ELSE 'not_required' END
  FROM (SELECT x->>'product_id' AS pid,
               nullif(x->>'variant_id', '') AS vid,
               nullif(x->>'estimated_grams', '')::int AS grams,
               sum((x->>'quantity')::int)::int AS qty
        FROM jsonb_array_elements(_items) x GROUP BY 1, 2, 3) q
  JOIN public.products pr ON pr.id = q.pid
  LEFT JOIN public.product_variants vr ON vr.id = q.vid AND vr.product_id = pr.id;

  -- Reservas prévias: consome (baixa uma vez). Falha aqui derruba a
  -- transação inteira, pedido inclusive: nunca pedido sem baixa nem
  -- baixa sem pedido.
  FOR agg IN
    SELECT DISTINCT nullif(x->>'reservation_id', '')::uuid AS reservation_id
    FROM jsonb_array_elements(_items) x
    WHERE nullif(x->>'reservation_id', '') IS NOT NULL
    ORDER BY 1
  LOOP
    consume_result := public.consume_stock_reservation(agg.reservation_id, new_order.id);
    IF NOT coalesce((consume_result->>'ok')::boolean, false) THEN
      RAISE EXCEPTION 'reservation_consume_failed:%',
        coalesce(consume_result->>'error', 'unknown');
    END IF;
    consumed_ids := consumed_ids || agg.reservation_id;
  END LOOP;

  -- Linhas diretas: reserva já consumida do pedido + baixa do físico uma
  -- vez por produto/variação (movement 'sale'), cache legado atualizado.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(_items) x
             WHERE nullif(x->>'reservation_id', '') IS NULL) THEN
    INSERT INTO public.stock_reservations
      (status, idempotency_key, order_id, user_id, expires_at, consumed_at, metadata)
    VALUES ('consumed', 'place-order:' || _idempotency_key::text, new_order.id,
            _user_id, now(), now(),
            jsonb_build_object('source', 'place_order'))
    RETURNING id INTO direct_reservation_id;

    FOR agg IN
      SELECT g.pid, g.vid, sum(g.stock_qty)::numeric(14,3) AS stock_qty,
             bool_and(g.confirmed) AS confirmed
      FROM (
        SELECT x->>'product_id' AS pid, nullif(x->>'variant_id', '') AS vid,
               CASE WHEN pr.sale_mode = 'weight'
                    THEN coalesce(nullif(x->>'estimated_grams', '')::int,
                                  pr.default_grams) * (x->>'quantity')::int / 1000.0
                    ELSE (x->>'quantity')::int::numeric END AS stock_qty,
               coalesce(x->>'unknown_stock_confirmed', '') = 'true' AS confirmed
        FROM jsonb_array_elements(_items) x
        JOIN public.products pr ON pr.id = x->>'product_id'
        WHERE nullif(x->>'reservation_id', '') IS NULL
      ) g
      GROUP BY g.pid, g.vid
      ORDER BY g.pid, coalesce(g.vid, '')
    LOOP
      SELECT * INTO b FROM public.inventory_balances
      WHERE product_id = agg.pid
        AND coalesce(variant_id, '') = coalesce(agg.vid, '')
      FOR UPDATE;
      INSERT INTO public.stock_reservation_items
        (reservation_id, product_id, variant_id, qty, unit, unknown_stock_confirmed)
      VALUES (direct_reservation_id, agg.pid, agg.vid, agg.stock_qty, b.unit,
              agg.confirmed);
      UPDATE public.inventory_balances
      SET physical_qty = CASE
            WHEN public.stock_is_unknown(agg.pid, agg.vid, physical_qty)
            THEN physical_qty ELSE physical_qty - agg.stock_qty END
      WHERE id = b.id
      RETURNING * INTO b;
      PERFORM public.record_stock_movement(
        agg.pid, agg.vid, b.store_id, 'sale',
        -agg.stock_qty, 0, 0, b.physical_qty, b.reserved_qty, b.blocked_qty,
        'Venda no pedido ' || new_order.order_number, 'checkout', _user_id,
        new_order.id, NULL, direct_reservation_id, NULL, NULL,
        'place-order-sale:' || new_order.id || ':' || agg.pid || ':'
          || coalesce(agg.vid, ''),
        jsonb_build_object('unknown_stock',
          public.stock_is_unknown(agg.pid, agg.vid, b.physical_qty),
          'unknown_stock_confirmed', agg.confirmed));
      PERFORM public.sync_stock_cache(agg.pid, agg.vid, b.physical_qty);
    END LOOP;
  END IF;

  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'id', new_order.id, 'order_number', new_order.order_number,
    'subtotal', new_order.subtotal, 'delivery_fee', new_order.delivery_fee, 'discount', new_order.discount, 'total', new_order.total,
    'stock_reservation_id', direct_reservation_id,
    'consumed_reservation_ids', to_jsonb(consumed_ids));
END $$;
REVOKE ALL ON FUNCTION public.place_order(uuid, uuid, text, text, text, text, date, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.place_order(uuid, uuid, text, text, text, text, date, text, text, text, jsonb) TO service_role;

-- ---------------------------------------------------------------------------
-- Cancelamento do pedido devolve o estoque uma única vez:
--   * reserva ativa vinculada: libera o reservado;
--   * reserva consumida (baixa já feita): devolve ao físico.
-- Repetir o cancelamento não duplica (OLD já 'cancelled' sai fora, status
-- da reserva sai de active/consumed e o movement tem idempotency_key por
-- item). Pedido entregue não cancela: a máquina de estados da 0002 já
-- barra, e aqui a trava é explícita de novo (defesa em profundidade) —
-- entregue volta só por authorize_stock_return. Pedido anterior à fase
-- (sem reserva) não gera devolução inventada.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.handle_order_stock_cancellation()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE res record; it record; b public.inventory_balances; actual numeric;
  idem text;
BEGIN
  IF NEW.status <> 'cancelled' OR OLD.status = 'cancelled' THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'delivered' THEN
    RAISE EXCEPTION 'delivered_order_cannot_be_cancelled';
  END IF;
  PERFORM 1 FROM public.stock_reservations
  WHERE order_id = NEW.id AND status IN ('active', 'consumed')
  ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.inventory_balances bal
  WHERE EXISTS (SELECT 1 FROM public.stock_reservation_items i
                JOIN public.stock_reservations r ON r.id = i.reservation_id
                WHERE r.order_id = NEW.id AND r.status IN ('active', 'consumed')
                  AND i.product_id = bal.product_id
                  AND coalesce(i.variant_id, '') = coalesce(bal.variant_id, ''))
  ORDER BY bal.product_id, coalesce(bal.variant_id, '') FOR UPDATE;

  FOR res IN SELECT * FROM public.stock_reservations
             WHERE order_id = NEW.id AND status IN ('active', 'consumed')
             ORDER BY id LOOP
    FOR it IN SELECT * FROM public.stock_reservation_items
              WHERE reservation_id = res.id
              ORDER BY product_id, coalesce(variant_id, '') LOOP
      idem := 'order-cancel:' || NEW.id || ':' || it.id;
      IF EXISTS (SELECT 1 FROM public.stock_movements
                 WHERE idempotency_key = idem) THEN
        CONTINUE;
      END IF;
      SELECT * INTO b FROM public.inventory_balances
      WHERE product_id = it.product_id
        AND coalesce(variant_id, '') = coalesce(it.variant_id, '')
      FOR UPDATE;
      IF NOT FOUND THEN CONTINUE; END IF;
      IF res.status = 'active' THEN
        actual := least(b.reserved_qty, it.qty);
        IF actual > 0 THEN
          UPDATE public.inventory_balances
          SET reserved_qty = reserved_qty - actual WHERE id = b.id
          RETURNING * INTO b;
        END IF;
        PERFORM public.record_stock_movement(
          it.product_id, it.variant_id, b.store_id, 'cancellation',
          0, -actual, 0, b.physical_qty, b.reserved_qty, b.blocked_qty,
          'Cancelamento do pedido ' || NEW.order_number, 'cancellation',
          auth.uid(), NEW.id, NULL, res.id, NULL, NULL, idem,
          jsonb_build_object('reservation_status_before', res.status));
      ELSE
        IF NOT public.stock_is_unknown(it.product_id, it.variant_id, b.physical_qty) THEN
          UPDATE public.inventory_balances
          SET physical_qty = physical_qty + it.qty WHERE id = b.id
          RETURNING * INTO b;
        END IF;
        PERFORM public.record_stock_movement(
          it.product_id, it.variant_id, b.store_id, 'cancellation',
          it.qty, 0, 0, b.physical_qty, b.reserved_qty, b.blocked_qty,
          'Cancelamento do pedido ' || NEW.order_number, 'cancellation',
          auth.uid(), NEW.id, NULL, res.id, NULL, NULL, idem,
          jsonb_build_object('reservation_status_before', res.status,
            'unknown_stock',
            public.stock_is_unknown(it.product_id, it.variant_id, b.physical_qty)));
        PERFORM public.sync_stock_cache(it.product_id, it.variant_id, b.physical_qty);
      END IF;
    END LOOP;
    UPDATE public.stock_reservations
    SET status = 'released', released_at = now(),
        release_reason = 'order_cancelled',
        metadata = metadata || jsonb_build_object(
          'cancelled_order_id', NEW.id, 'status_before_cancel', res.status)
    WHERE id = res.id;
  END LOOP;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.handle_order_stock_cancellation()
  FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS orders_stock_cancellation ON public.orders;
CREATE TRIGGER orders_stock_cancellation AFTER UPDATE OF status ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.handle_order_stock_cancellation();

COMMENT ON TABLE public.stock_settings IS
  'Fase 20: configuração singleton do estoque (policy de desconhecido, TTL de reserva, fonte ERP, ajuste local). Só admin lê/edita.';
COMMENT ON COLUMN public.products.stock_tracking IS
  'Fase 20: tracked = saldo controlado no ledger; unknown = físico desconhecido (products.stock é só cache, pode estar NULL).';
COMMENT ON COLUMN public.products.stock IS
  'Cache legado inteiro = floor(inventory_balances.physical_qty) quando tracked; NULL = estoque não controlado. Fonte da verdade é o ledger da Fase 20.';
COMMENT ON TABLE public.inventory_balances IS
  'Fase 20: saldo físico/reservado/bloqueado fracionado por produto/variação. physical_qty NULL = desconhecido. Escrita só pelas RPCs com movement.';
COMMENT ON TABLE public.stock_movements IS
  'Fase 20: ledger imutável de movimentações (entry/exit/sale/reservation/release/cancellation/return/loss/expiry/adjustment/block/unblock). Correção é movimento novo.';
COMMENT ON TABLE public.stock_reservations IS
  'Fase 20: reservas com TTL (active/consumed/released/expired), idempotentes por idempotency_key e uma ativa por checkout_key.';
COMMENT ON TABLE public.stock_lots IS
  'Fase 20: lotes/validade. Lote vencido sai do disponível e expire_stock_lots() bloqueia a quantidade com movement expiry.';
COMMENT ON TABLE public.inventory_counts IS
  'Fase 20: contagem de inventário (esperado × contado × divergência). Aplicar divergência é adjust_stock auditado, nunca escrita direta.';
