-- Fase 31: Minha Despensa 2.0.
--
-- Contrato:
-- - pantry_items evolui SEM perder linha: ganha id uuid próprio (a PK deixa
--   de ser (user_id, product_id)), client_key única por usuário (chave do
--   aparelho, idempotência do merge visitante -> conta), item manual XOR
--   produto, quantidade fracionada 0..999 (0 = acabou, fica p/ recompra),
--   unidade, categoria doméstica, mínimo, datas informadas (compra/abertura/
--   validade), frequência de consumo informada, notas, informed_at (quando
--   a quantidade foi confirmada) e archived_at (sai dos alertas sem apagar
--   histórico). name_snapshot/unit são preenchidos do catálogo no backfill.
-- - product_id passa a ser anulável com FK ON DELETE SET NULL: produto que
--   sai do catálogo não apaga o item da despensa; o snapshot mantém o nome.
--   Por isso o XOR admite product_id e manual_name nulos SOMENTE quando há
--   name_snapshot (produto apagado depois de salvo).
-- - Um item por (usuário, produto) continua garantido por índice único
--   parcial: merge duplicado não cria duas linhas do mesmo produto.
-- - pantry_events: histórico de movimentos (consumo/ajuste/reposição/
--   importação/arquivamento). É a base honesta da estimativa: só evento de
--   consumo conta como consumo; compra não prova nada. Histórico é
--   imutável para o cliente (SELECT/INSERT, sem UPDATE/DELETE).
-- - pantry_preferences: alertas e janelas do cliente (defaults iguais aos
--   de DEFAULT_PANTRY_PREFERENCES em src/lib/pantry-core.ts).
-- - pantry_order_imports: trava de idempotência da importação de pedido
--   entregue — um pedido entra na despensa uma única vez por usuário.
-- - RPC import_delivered_order_to_pantry(uuid): só pedido do próprio
--   usuário e já entregue; soma as quantidades uma única vez (repetir
--   devolve already_imported sem somar de novo) e registra os eventos.
-- - RPC pantry_apply_change(uuid, text, numeric, text): consumo/ajuste/
--   reposição (e arquivar/restaurar) atômicos no item do próprio usuário,
--   atualizando quantidade + informed_at e gravando o evento na mesma
--   transação. É o caminho de escrita de quantidade; o CRUD direto da
--   tabela continua existindo para merge/metadados do próprio dono.
-- - RLS owner-only em tudo; anon não tem grant nas tabelas nem nas RPCs.
--
-- Como nas fases anteriores, aplicar só em ambiente identificado, com backup
-- e homologação; provada descartável e aplicada em gslydyfzyzukxkpjzhxx (Fase 31).

-- ---------------------------------------------------------- pantry_items

ALTER TABLE public.pantry_items
  ADD COLUMN IF NOT EXISTS id uuid DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS client_key text,
  ADD COLUMN IF NOT EXISTS manual_name text,
  ADD COLUMN IF NOT EXISTS name_snapshot text,
  ADD COLUMN IF NOT EXISTS unit text NOT NULL DEFAULT 'un',
  ADD COLUMN IF NOT EXISTS category text NOT NULL DEFAULT 'outros',
  ADD COLUMN IF NOT EXISTS min_qty numeric(10,3),
  ADD COLUMN IF NOT EXISTS acquired_on date,
  ADD COLUMN IF NOT EXISTS opened_on date,
  ADD COLUMN IF NOT EXISTS expires_on date,
  ADD COLUMN IF NOT EXISTS consumption_frequency_days numeric(10,3),
  ADD COLUMN IF NOT EXISTS notes text,
  ADD COLUMN IF NOT EXISTS informed_at timestamptz,
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

-- Backfill das linhas existentes (nada é apagado nem renomeado).
UPDATE public.pantry_items SET id = gen_random_uuid() WHERE id IS NULL;
UPDATE public.pantry_items
SET client_key = 'product:' || product_id
WHERE client_key IS NULL;
UPDATE public.pantry_items pi
SET name_snapshot = p.name,
    unit = p.unit
FROM public.products p
WHERE p.id = pi.product_id
  AND pi.name_snapshot IS NULL;

-- PK passa a ser o id próprio (item manual não tem product_id).
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.pantry_items'::regclass
      AND contype = 'p'
      AND pg_get_constraintdef(oid) NOT LIKE '%(id)%'
  ) THEN
    ALTER TABLE public.pantry_items DROP CONSTRAINT pantry_items_pkey;
    ALTER TABLE public.pantry_items
      ADD CONSTRAINT pantry_items_pkey PRIMARY KEY (id);
  END IF;
END $$;


ALTER TABLE public.pantry_items
  ALTER COLUMN id SET NOT NULL,
  ALTER COLUMN client_key SET NOT NULL,
  ALTER COLUMN product_id DROP NOT NULL;

-- Quantidade fracionada 0..999 (era inteiro 1..99).
ALTER TABLE public.pantry_items DROP CONSTRAINT IF EXISTS pantry_items_qty_check;
ALTER TABLE public.pantry_items
  ALTER COLUMN qty TYPE numeric(10,3) USING qty::numeric(10,3),
  ALTER COLUMN qty SET DEFAULT 1;

-- Origens novas: manual, favorito e lista de compras.
ALTER TABLE public.pantry_items DROP CONSTRAINT IF EXISTS pantry_items_source_check;

-- Produto apagado do catálogo não apaga a despensa do cliente.
ALTER TABLE public.pantry_items
  DROP CONSTRAINT IF EXISTS pantry_items_product_id_fkey;
ALTER TABLE public.pantry_items
  ADD CONSTRAINT pantry_items_product_id_fkey
  FOREIGN KEY (product_id) REFERENCES public.products(id) ON DELETE SET NULL;

DO $$ BEGIN
  ALTER TABLE public.pantry_items ADD CONSTRAINT pantry_items_qty_check
    CHECK (qty BETWEEN 0 AND 999);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.pantry_items ADD CONSTRAINT pantry_items_source_check
    CHECK (source IN (
      'catalog','order','recipe','subscription','manual','favorite','list'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.pantry_items ADD CONSTRAINT pantry_items_category_check
    CHECK (category IN (
      'alimentacao','bebidas','higiene','limpeza','geladeira','freezer','outros'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.pantry_items ADD CONSTRAINT pantry_items_client_key_check
    CHECK (char_length(client_key) BETWEEN 1 AND 128);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.pantry_items ADD CONSTRAINT pantry_items_manual_name_check
    CHECK (manual_name IS NULL OR char_length(btrim(manual_name)) BETWEEN 1 AND 120);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.pantry_items ADD CONSTRAINT pantry_items_unit_check
    CHECK (char_length(btrim(unit)) BETWEEN 1 AND 12);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.pantry_items ADD CONSTRAINT pantry_items_min_qty_check
    CHECK (min_qty IS NULL OR min_qty BETWEEN 0 AND 999);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.pantry_items ADD CONSTRAINT pantry_items_frequency_check
    CHECK (consumption_frequency_days IS NULL
           OR consumption_frequency_days BETWEEN 1 AND 3650);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.pantry_items ADD CONSTRAINT pantry_items_notes_check
    CHECK (notes IS NULL OR char_length(notes) <= 500);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- Produto XOR manual; ambos nulos só com snapshot (produto apagado depois).
DO $$ BEGIN
  ALTER TABLE public.pantry_items ADD CONSTRAINT pantry_items_product_xor_manual
    CHECK (
      NOT (product_id IS NOT NULL AND manual_name IS NOT NULL)
      AND (product_id IS NOT NULL OR manual_name IS NOT NULL OR name_snapshot IS NOT NULL)
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE UNIQUE INDEX IF NOT EXISTS pantry_items_user_client_key_key
  ON public.pantry_items (user_id, client_key);
CREATE UNIQUE INDEX IF NOT EXISTS pantry_items_user_product_key
  ON public.pantry_items (user_id, product_id)
  WHERE product_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS pantry_items_user_active_idx
  ON public.pantry_items (user_id, archived_at, category, created_at);

DROP TRIGGER IF EXISTS pantry_items_updated_at ON public.pantry_items;
CREATE TRIGGER pantry_items_updated_at
  BEFORE UPDATE ON public.pantry_items
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

COMMENT ON COLUMN public.pantry_items.client_key IS
  'Chave gerada no aparelho; idempotência do merge visitante -> conta.';
COMMENT ON COLUMN public.pantry_items.name_snapshot IS
  'Nome visto ao salvar; mantém o item legível se o produto sair do catálogo.';
COMMENT ON COLUMN public.pantry_items.qty IS
  'Quantidade em casa, fracionada, 0..999. Zero = acabou (fica p/ recompra).';
COMMENT ON COLUMN public.pantry_items.category IS
  'Categoria doméstica (alimentacao/bebidas/higiene/limpeza/geladeira/freezer/outros).';
COMMENT ON COLUMN public.pantry_items.expires_on IS
  'Validade informada pelo cliente; única base de alerta de validade.';
COMMENT ON COLUMN public.pantry_items.consumption_frequency_days IS
  'Dias para consumir 1 unidade, informado pelo cliente; null = não informado.';
COMMENT ON COLUMN public.pantry_items.informed_at IS
  'Quando a quantidade foi informada/confirmada; data-base da projeção.';

-- --------------------------------------------------------- pantry_events

CREATE TABLE IF NOT EXISTS public.pantry_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  item_id uuid REFERENCES public.pantry_items(id) ON DELETE SET NULL,
  client_key text NOT NULL CHECK (char_length(client_key) BETWEEN 1 AND 128),
  -- Snapshot sem FK: o histórico sobrevive à saída do produto/item.
  product_id text,
  name_snapshot text,
  kind text NOT NULL CHECK (kind IN (
    'added','consumed','adjusted','restocked','order_imported',
    'archived','restored','discarded')),
  qty_delta numeric(10,3) NOT NULL CHECK (qty_delta BETWEEN -999 AND 999),
  qty_after numeric(10,3) CHECK (qty_after IS NULL OR qty_after BETWEEN 0 AND 999),
  note text CHECK (note IS NULL OR char_length(note) <= 500),
  order_id uuid REFERENCES public.orders(id) ON DELETE SET NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.pantry_events IS
  'Fase 31: movimentos da despensa. Só kind=consumed alimenta a estimativa; compra não prova consumo.';
CREATE INDEX IF NOT EXISTS pantry_events_user_occurred_idx
  ON public.pantry_events (user_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS pantry_events_item_occurred_idx
  ON public.pantry_events (item_id, occurred_at);
CREATE INDEX IF NOT EXISTS pantry_events_user_client_key_idx
  ON public.pantry_events (user_id, client_key, occurred_at);

-- ---------------------------------------------------- pantry_preferences

CREATE TABLE IF NOT EXISTS public.pantry_preferences (
  user_id uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  alerts_enabled boolean NOT NULL DEFAULT true,
  low_stock_alerts boolean NOT NULL DEFAULT true,
  expiry_alerts boolean NOT NULL DEFAULT true,
  repurchase_alerts boolean NOT NULL DEFAULT true,
  expiry_warning_days integer NOT NULL DEFAULT 7
    CHECK (expiry_warning_days BETWEEN 0 AND 90),
  running_out_warning_days integer NOT NULL DEFAULT 7
    CHECK (running_out_warning_days BETWEEN 0 AND 90),
  default_category text NOT NULL DEFAULT 'outros'
    CHECK (default_category IN (
      'alimentacao','bebidas','higiene','limpeza','geladeira','freezer','outros')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.pantry_preferences IS
  'Fase 31: preferências de alerta da despensa; defaults = DEFAULT_PANTRY_PREFERENCES.';

DROP TRIGGER IF EXISTS pantry_preferences_updated_at ON public.pantry_preferences;
CREATE TRIGGER pantry_preferences_updated_at
  BEFORE UPDATE ON public.pantry_preferences
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- -------------------------------------------------- pantry_order_imports

CREATE TABLE IF NOT EXISTS public.pantry_order_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  items_count integer NOT NULL DEFAULT 0 CHECK (items_count >= 0),
  imported_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, order_id)
);
COMMENT ON TABLE public.pantry_order_imports IS
  'Fase 31: trava de idempotência — pedido entregue entra na despensa uma única vez por usuário.';

-- ------------------------------------------------------------- grants/RLS

GRANT SELECT, INSERT, UPDATE, DELETE ON public.pantry_items TO authenticated;
GRANT SELECT, INSERT, DELETE ON public.pantry_events TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.pantry_preferences TO authenticated;
GRANT SELECT, DELETE ON public.pantry_order_imports TO authenticated;
GRANT ALL ON public.pantry_items, public.pantry_events,
  public.pantry_preferences, public.pantry_order_imports TO service_role;
-- anon (e public): nenhum grant nas tabelas da despensa.
REVOKE ALL ON public.pantry_items, public.pantry_events,
  public.pantry_preferences, public.pantry_order_imports FROM anon, public;

ALTER TABLE public.pantry_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pantry_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pantry_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pantry_order_imports ENABLE ROW LEVEL SECURITY;

-- As políticas owner-only de pantry_items já existem desde a 0002; recriar
-- com o mesmo nome mantém a migration reaplicável sem duplicar política.
DROP POLICY IF EXISTS "Despensa: ler a própria" ON public.pantry_items;
CREATE POLICY "Despensa: ler a própria" ON public.pantry_items
  FOR SELECT TO authenticated USING (user_id = auth.uid());
DROP POLICY IF EXISTS "Despensa: criar a própria" ON public.pantry_items;
CREATE POLICY "Despensa: criar a própria" ON public.pantry_items
  FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
DROP POLICY IF EXISTS "Despensa: editar a própria" ON public.pantry_items;
CREATE POLICY "Despensa: editar a própria" ON public.pantry_items
  FOR UPDATE TO authenticated
  USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
DROP POLICY IF EXISTS "Despensa: apagar a própria" ON public.pantry_items;
CREATE POLICY "Despensa: apagar a própria" ON public.pantry_items
  FOR DELETE TO authenticated USING (user_id = auth.uid());

DROP POLICY IF EXISTS "Eventos da despensa: ler os próprios" ON public.pantry_events;
CREATE POLICY "Eventos da despensa: ler os próprios" ON public.pantry_events
  FOR SELECT TO authenticated USING (user_id = auth.uid());
-- Evento manual só no próprio nome e, se apontar item, item próprio.
-- Sem política de UPDATE: histórico não se reescreve. DELETE só p/ apagar a própria despensa (privacidade).
DROP POLICY IF EXISTS "Eventos da despensa: registrar os próprios" ON public.pantry_events;
CREATE POLICY "Eventos da despensa: registrar os próprios" ON public.pantry_events
  FOR INSERT TO authenticated WITH CHECK (
    user_id = auth.uid()
    AND (item_id IS NULL OR EXISTS (
      SELECT 1 FROM public.pantry_items pi
      WHERE pi.id = item_id AND pi.user_id = auth.uid()
    ))
  );

DROP POLICY IF EXISTS "Preferências da despensa: ler as próprias" ON public.pantry_preferences;
CREATE POLICY "Preferências da despensa: ler as próprias" ON public.pantry_preferences
  FOR SELECT TO authenticated USING (user_id = auth.uid());
DROP POLICY IF EXISTS "Preferências da despensa: criar as próprias" ON public.pantry_preferences;
CREATE POLICY "Preferências da despensa: criar as próprias" ON public.pantry_preferences
  FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
DROP POLICY IF EXISTS "Preferências da despensa: editar as próprias" ON public.pantry_preferences;
CREATE POLICY "Preferências da despensa: editar as próprias" ON public.pantry_preferences
  FOR UPDATE TO authenticated
  USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
DROP POLICY IF EXISTS "Preferências da despensa: apagar as próprias" ON public.pantry_preferences;
CREATE POLICY "Preferências da despensa: apagar as próprias" ON public.pantry_preferences
  FOR DELETE TO authenticated USING (user_id = auth.uid());

DROP POLICY IF EXISTS "Eventos da despensa: apagar os próprios" ON public.pantry_events;
CREATE POLICY "Eventos da despensa: apagar os próprios" ON public.pantry_events
  FOR DELETE TO authenticated USING (user_id = auth.uid());

-- Importação só é escrita pela RPC (security definer); cliente lê/apaga a sua.
DROP POLICY IF EXISTS "Importações da despensa: ler as próprias" ON public.pantry_order_imports;
CREATE POLICY "Importações da despensa: ler as próprias" ON public.pantry_order_imports
  FOR SELECT TO authenticated USING (user_id = auth.uid());
DROP POLICY IF EXISTS "Importações da despensa: apagar as próprias" ON public.pantry_order_imports;
CREATE POLICY "Importações da despensa: apagar as próprias" ON public.pantry_order_imports
  FOR DELETE TO authenticated USING (user_id = auth.uid());

-- ------------------------------------------------------------------- RPCs

-- Importa um pedido entregue do próprio usuário para a despensa, uma
-- única vez: a linha em pantry_order_imports é inserida antes de somar,
-- então chamada repetida (ou concorrente) devolve already_imported sem
-- somar de novo. Quantidade soma com teto 999 e o evento registra o
-- delta realmente aplicado.
CREATE OR REPLACE FUNCTION public.import_delivered_order_to_pantry(_order_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_order record;
  v_import_id uuid;
  v_item record;
  v_existing record;
  v_before numeric;
  v_after numeric;
  v_items integer := 0;
  v_total_added numeric := 0;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'not_authenticated' USING ERRCODE = '42501';
  END IF;

  SELECT o.id, o.status, o.delivered_at
    INTO v_order
    FROM public.orders o
   WHERE o.id = _order_id AND o.user_id = v_uid
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'order_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_order.status <> 'delivered' THEN
    RAISE EXCEPTION 'order_not_delivered' USING ERRCODE = 'check_violation';
  END IF;

  INSERT INTO public.pantry_order_imports (user_id, order_id)
  VALUES (v_uid, _order_id)
  ON CONFLICT (user_id, order_id) DO NOTHING
  RETURNING id INTO v_import_id;
  IF v_import_id IS NULL THEN
    RETURN jsonb_build_object(
      'imported', false,
      'already_imported', true,
      'order_id', _order_id,
      'items', 0,
      'total_added', 0
    );
  END IF;

  FOR v_item IN
    SELECT oi.product_id,
           max(oi.product_name) AS product_name,
           max(oi.product_unit) AS product_unit,
           sum(oi.quantity)::numeric AS quantity
      FROM public.order_items oi
     WHERE oi.order_id = _order_id
     GROUP BY oi.product_id
     ORDER BY oi.product_id
  LOOP
    SELECT pi.id, pi.client_key, pi.qty
      INTO v_existing
      FROM public.pantry_items pi
     WHERE pi.user_id = v_uid AND pi.product_id = v_item.product_id
     FOR UPDATE;

    IF FOUND THEN
      v_before := v_existing.qty;
      v_after := least(999, v_before + v_item.quantity);
      UPDATE public.pantry_items
         SET qty = v_after,
             name_snapshot = v_item.product_name,
             archived_at = NULL,
             informed_at = now()
       WHERE id = v_existing.id;
    ELSE
      v_before := 0;
      v_after := least(999, v_item.quantity);
      INSERT INTO public.pantry_items (
        user_id, client_key, product_id, name_snapshot, qty, unit,
        source, acquired_on, informed_at
      ) VALUES (
        v_uid,
        'product:' || v_item.product_id,
        v_item.product_id,
        v_item.product_name,
        v_after,
        v_item.product_unit,
        'order',
        (coalesce(v_order.delivered_at, now()) AT TIME ZONE 'America/Sao_Paulo')::date,
        now()
      )
      RETURNING id, client_key INTO v_existing;
    END IF;

    INSERT INTO public.pantry_events (
      user_id, item_id, client_key, product_id, name_snapshot,
      kind, qty_delta, qty_after, order_id
    ) VALUES (
      v_uid, v_existing.id, v_existing.client_key, v_item.product_id,
      v_item.product_name, 'order_imported',
      v_after - v_before, v_after, _order_id
    );

    v_items := v_items + 1;
    v_total_added := v_total_added + (v_after - v_before);
  END LOOP;

  UPDATE public.pantry_order_imports
     SET items_count = v_items
   WHERE id = v_import_id;

  RETURN jsonb_build_object(
    'imported', true,
    'already_imported', false,
    'order_id', _order_id,
    'items', v_items,
    'total_added', v_total_added
  );
END $$;
COMMENT ON FUNCTION public.import_delivered_order_to_pantry(uuid) IS
  'Fase 31: importa pedido entregue do próprio usuário p/ a despensa uma única vez (idempotente), somando quantidades e registrando eventos.';
REVOKE EXECUTE ON FUNCTION public.import_delivered_order_to_pantry(uuid)
  FROM public, anon;
GRANT EXECUTE ON FUNCTION public.import_delivered_order_to_pantry(uuid)
  TO authenticated, service_role;

-- Consumo/ajuste/reposição (e arquivar/restaurar) atômicos no item do
-- próprio usuário: quantidade, informed_at e evento na mesma transação,
-- com a linha travada. Semântica de _qty por tipo:
--   consumed  -> quanto consumiu (> 0); não desce abaixo de 0
--   restocked -> quanto repôs (> 0); não passa de 999 e desarquiva
--   adjusted  -> nova quantidade absoluta (0..999)
--   archived/restored -> _qty ignorado (pode ser null)
CREATE OR REPLACE FUNCTION public.pantry_apply_change(
  _item_id uuid,
  _kind text,
  _qty numeric,
  _note text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_item record;
  v_before numeric;
  v_after numeric;
  v_note text := nullif(btrim(coalesce(_note, '')), '');
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'not_authenticated' USING ERRCODE = '42501';
  END IF;
  IF _kind NOT IN ('consumed','adjusted','restocked','archived','restored') THEN
    RAISE EXCEPTION 'invalid_pantry_change_kind' USING ERRCODE = 'check_violation';
  END IF;
  IF v_note IS NOT NULL AND char_length(v_note) > 500 THEN
    RAISE EXCEPTION 'pantry_note_too_long' USING ERRCODE = 'check_violation';
  END IF;
  IF _kind IN ('consumed','restocked') AND (_qty IS NULL OR _qty <= 0 OR _qty > 999) THEN
    RAISE EXCEPTION 'invalid_pantry_qty' USING ERRCODE = 'check_violation';
  END IF;
  IF _kind = 'adjusted' AND (_qty IS NULL OR _qty < 0 OR _qty > 999) THEN
    RAISE EXCEPTION 'invalid_pantry_qty' USING ERRCODE = 'check_violation';
  END IF;

  SELECT pi.id, pi.client_key, pi.product_id, pi.name_snapshot,
         pi.manual_name, pi.qty, pi.archived_at
    INTO v_item
    FROM public.pantry_items pi
   WHERE pi.id = _item_id AND pi.user_id = v_uid
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'pantry_item_not_found' USING ERRCODE = 'P0002';
  END IF;

  v_before := v_item.qty;
  v_after := round(CASE _kind
    WHEN 'consumed'  THEN greatest(0, v_before - _qty)
    WHEN 'restocked' THEN least(999, v_before + _qty)
    WHEN 'adjusted'  THEN _qty
    ELSE v_before
  END, 3);

  UPDATE public.pantry_items
     SET qty = v_after,
         informed_at = CASE WHEN _kind IN ('archived','restored')
                            THEN informed_at ELSE now() END,
         archived_at = CASE _kind
                         WHEN 'archived' THEN now()
                         WHEN 'restored' THEN NULL
                         WHEN 'restocked' THEN NULL
                         ELSE archived_at
                       END
   WHERE id = v_item.id;

  INSERT INTO public.pantry_events (
    user_id, item_id, client_key, product_id, name_snapshot,
    kind, qty_delta, qty_after, note
  ) VALUES (
    v_uid, v_item.id, v_item.client_key, v_item.product_id,
    coalesce(v_item.name_snapshot, v_item.manual_name),
    _kind,
    v_after - v_before,
    CASE WHEN _kind IN ('archived','restored') THEN NULL ELSE v_after END,
    v_note
  );

  RETURN jsonb_build_object(
    'item_id', v_item.id,
    'kind', _kind,
    'qty_before', v_before,
    'qty_after', v_after,
    'qty_delta', v_after - v_before
  );
END $$;
COMMENT ON FUNCTION public.pantry_apply_change(uuid, text, numeric, text) IS
  'Fase 31: consumo/ajuste/reposição/arquivar/restaurar atômicos no item do próprio usuário, com evento na mesma transação.';
REVOKE EXECUTE ON FUNCTION public.pantry_apply_change(uuid, text, numeric, text)
  FROM public, anon;
GRANT EXECUTE ON FUNCTION public.pantry_apply_change(uuid, text, numeric, text)
  TO authenticated, service_role;
