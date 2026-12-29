-- Fase 25 — Gestão operacional e separação (picking) de pedidos (Nexxa).
--
-- Incremental e NÃO destrutiva: nenhum dado existente é apagado e o
-- status legado (orders.status, 0002) continua existindo e sendo
-- sincronizado — o painel atual, o cliente e as integrações (0012)
-- seguem lendo o mesmo campo. Cria:
--   orders.operational_status  máquina operacional de 11 estados
--                     (received/awaiting_payment/confirmed/picking/
--                     awaiting_substitution/checked/packed/ready/
--                     out_for_delivery/delivered/cancelled) +
--                     priority (low/normal/high), assigned_to,
--                     ops_version (concorrência otimista) e carimbos
--                     de cada etapa (confirmed_at ... cancelled_at,
--                     checked_by/packed_by).
--   order_item_picking   separação item a item: quantidade pedida ×
--                     separada (numeric; item de peso em kg, a partir
--                     de estimated_grams × quantity/1000, como a baixa
--                     da 0011), indisponível, departamento/SKU/EAN
--                     snapshot, estoque snapshot na abertura da
--                     separação (NULL = desconhecido, nunca zero
--                     inventado), notas internas e version por item.
--   order_substitutions  substituição de item indisponível/curto:
--                     snapshot do original e do substituto (nullable),
--                     preferência do cliente (contact_me/
--                     replace_similar/remove_item, da 0014), status
--                     pending/approved/rejected/applied/removed,
--                     price_diff_cents, quem pediu/decidiu e a fonte
--                     da decisão (customer/admin), idempotency_key.
--   order_events         auditoria operacional imutável (transição,
--                     picking, substituição, atribuição, sync legado).
--                     metadata é sanitizada: sem notas internas, sem
--                     PII do cliente, sem chave de segredo/cartão.
-- e as RPCs admin (SECURITY DEFINER, has_role(admin) dentro):
--   order_ops_transition_ok        máquina de estados operacional.
--   admin_transition_order         transição com expected_version,
--                     portões de conferência/embalagem/entrega e
--                     sincronização do status legado.
--   admin_update_picking           separa item (qty/indisponível/
--                     notas, EAN opcional conferido, version).
--   admin_request_substitution     abre substituição idempotente.
--   admin_decide_substitution      aprova/rejeita/aplica/remove
--                     respeitando a preferência do cliente.
--   admin_assign_order             prioridade/responsável com version.
--
-- ATENÇÃO AO DEPLOY: migration NÃO aplicada em nenhum ambiente por esta
-- frente. Aplicar somente em ambiente explicitamente identificado, após
-- backup lógico com restore provado e homologação (regra do projeto,
-- mesma da 0008–0015); produção exige autorização explícita separada e
-- nunca o banco oficial do NexaPDV. ORDEM: depois da 0015 (Fase 24) —
-- usa fulfillment_type/substitution_preference (0014), métodos online
-- pix_online/card_online e payment_transactions (0015), estoque
-- (0011) e peso real (0008). Sem a 0016, o app continua no fluxo
-- legado (orders.status direto); nada operacional é simulado.
--
-- Decisões desta fase:
--   * Mapeamento operacional -> legado (orders.status):
--       received/awaiting_payment -> pending_confirmation
--       confirmed                 -> confirmed
--       picking/awaiting_substitution/checked/packed -> preparing
--       ready                     -> ready_for_delivery
--       out_for_delivery/delivered/cancelled -> idem
--     Backfill inverso: pending_confirmation->received,
--     preparing->picking, ready_for_delivery->ready, demais iguais.
--     Carimbos de pedidos legados NÃO são inventados: ficam NULL
--     (a hora real da etapa antiga é desconhecida).
--   * Pedido novo nasce received (presencial: cash/card_on_delivery/
--     pix — paga na entrega/retirada, fluxo atual) ou
--     awaiting_payment (online: pix_online/card_online). Sem provedor
--     homologado nenhum pagamento é dado como confirmado: sair de
--     awaiting_payment para confirmed exige transação capturada
--     (authorized/paid/partially_refunded, 0015) ou motivo explícito
--     do admin, registrado no evento como payment_override.
--   * Cancelamento NÃO repõe estoque aqui: a RPC só muda o status
--     legado para 'cancelled' uma única vez e os triggers existentes
--     fazem o resto — orders_stock_cancellation (0011, devolve
--     reserva/físico uma vez, idempotente por item) e
--     orders_release_promotion_on_cancel (0013). Repetir não duplica
--     (OLD já 'cancelled' sai fora nos dois). Entregue não cancela e
--     out_for_delivery também não (mesma regra da máquina legada).
--   * Conferência (checked) exige separação completa: nenhum item
--     curto/indisponível sem substituição resolvida (applied/
--     removed), nenhuma substituição pending/approved aberta e
--     nenhum item de peso com weight_approval_status pending/rejected
--     sem resolução — o peso real continua sendo registrado por
--     register_order_item_actual_weight (0008), que é quem recalcula
--     item/pedido; esta fase não mexe em preço de peso.
--   * Substituição NUNCA altera orders.total silenciosamente: grava
--     price_diff_cents (recalculado na decisão) e, se diff <> 0,
--     aplicar/remover exige aprovação financeira explícita do admin
--     (_financial_approved), registrada em financial_approved_by/at.
--     O acerto do dinheiro (estorno/cobrança complementar) é fluxo
--     financeiro da Fase 24, fora desta migration; a RPC devolve
--     total_changed=false e financial_action_required para a UI não
--     fingir que o total já foi ajustado.
--   * Preferência do cliente manda na decisão:
--       remove_item     -> removed (decisão registrada como do
--                          cliente, pela preferência pré-autorizada);
--       replace_similar -> applied direto pelo admin, só se
--                          equivalente (mesmo departamento/categoria
--                          do original); categoria diferente exige
--                          aprovação do cliente (contact_me);
--       contact_me      -> primeiro approved com
--                          decision_source='customer' (admin registra
--                          a decisão do cliente), só depois applied/
--                          removed. Sem esse approved, não aplica.
--     Estoque do substituto é validado quando conhecido
--     (stock_available da 0011); desconhecido (NULL) não bloqueia
--     nem é tratado como infinito — vai sinalizado no evento.
--   * Compatibilidade legada: se orders.status mudar fora da RPC
--     (painel antigo, service_role), um trigger sincroniza
--     operational_status/carimbos/ops_version e grava evento
--     order.legacy_status_sync. Esse caminho NÃO passa pelos portões
--     de picking/conferência (é o comportamento atual preservado até
--     a UI migrar para as RPCs) — o evento deixa a origem visível.
--     Escrita direta nas colunas operacionais não é concedida a
--     authenticated; tabelas novas são leitura admin (RLS) e escrita
--     só via RPC/service_role. order_internal_notes continua só
--     admin (reafirmado abaixo, anon revogado).
--   * O cliente lê o próprio pedido (policy da 0002), então enxerga
--     operational_status/carimbos do pedido dele — desejável para
--     acompanhamento. assigned_to/checked_by/packed_by são UUIDs
--     internos sem nome; escondê-los por coluna exigiria refazer os
--     grants de SELECT de orders e quebraria select * do app, então
--     a UI simplesmente não deve exibi-los ao cliente.

-- ---------------------------------------------------------------------------
-- orders: estado operacional, prioridade, responsável, versão, carimbos.
-- A coluna nasce NULL só para o backfill distinguir "ainda não migrado"
-- de decisão posterior; rodar de novo não sobrescreve estado já gravado.
-- ---------------------------------------------------------------------------
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS operational_status text,
  ADD COLUMN IF NOT EXISTS priority text NOT NULL DEFAULT 'normal',
  ADD COLUMN IF NOT EXISTS assigned_to uuid
    REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS ops_version integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS confirmed_at timestamptz,
  ADD COLUMN IF NOT EXISTS picking_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS checked_at timestamptz,
  ADD COLUMN IF NOT EXISTS packed_at timestamptz,
  ADD COLUMN IF NOT EXISTS ready_at timestamptz,
  ADD COLUMN IF NOT EXISTS dispatched_at timestamptz,
  ADD COLUMN IF NOT EXISTS delivered_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS checked_by uuid
    REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS packed_by uuid
    REFERENCES auth.users(id) ON DELETE SET NULL;

UPDATE public.orders
SET operational_status = CASE status
  WHEN 'pending_confirmation' THEN 'received'
  WHEN 'preparing' THEN 'picking'
  WHEN 'ready_for_delivery' THEN 'ready'
  ELSE status
END
WHERE operational_status IS NULL;

ALTER TABLE public.orders
  ALTER COLUMN operational_status SET DEFAULT 'received',
  ALTER COLUMN operational_status SET NOT NULL;

DO $$ BEGIN
  ALTER TABLE public.orders ADD CONSTRAINT orders_operational_status_check
    CHECK (operational_status IN (
      'received', 'awaiting_payment', 'confirmed', 'picking',
      'awaiting_substitution', 'checked', 'packed', 'ready',
      'out_for_delivery', 'delivered', 'cancelled'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.orders ADD CONSTRAINT orders_priority_check
    CHECK (priority IN ('low', 'normal', 'high'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.orders ADD CONSTRAINT orders_ops_version_check
    CHECK (ops_version >= 1);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Fila operacional: estado + prioridade + janela de entrega/retirada.
CREATE INDEX IF NOT EXISTS orders_operational_queue_idx
  ON public.orders (operational_status, priority, delivery_date,
                    delivery_slot, created_at)
  WHERE operational_status NOT IN ('delivered', 'cancelled');
CREATE INDEX IF NOT EXISTS orders_operational_created_idx
  ON public.orders (operational_status, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_assigned_operational_idx
  ON public.orders (assigned_to, operational_status, created_at)
  WHERE assigned_to IS NOT NULL;

-- Colunas operacionais não são editáveis direto pela API: authenticated
-- mantém só o UPDATE (status, updated_at) legado da 0003 (compat do
-- painel atual); o resto muda pelas RPCs SECURITY DEFINER abaixo.
REVOKE UPDATE (operational_status, priority, assigned_to, ops_version,
               confirmed_at, picking_started_at, checked_at, packed_at,
               ready_at, dispatched_at, delivered_at, cancelled_at,
               checked_by, packed_by)
  ON public.orders FROM PUBLIC, anon, authenticated;

COMMENT ON COLUMN public.orders.operational_status IS
  'Fase 25: estado operacional (received/awaiting_payment/confirmed/picking/awaiting_substitution/checked/packed/ready/out_for_delivery/delivered/cancelled), sincronizado com orders.status legado pelas RPCs/trigger.';
COMMENT ON COLUMN public.orders.ops_version IS
  'Fase 25: versão otimista da operação; toda RPC operacional exige _expected_version e incrementa.';
COMMENT ON COLUMN public.orders.priority IS
  'Fase 25: prioridade operacional low/normal/high (fila de separação).';
COMMENT ON COLUMN public.orders.assigned_to IS
  'Fase 25: responsável pela separação/gestão (profile de admin).';

-- ---------------------------------------------------------------------------
-- order_item_picking: separação por item. Nasce quando o pedido entra
-- em picking (ou awaiting_substitution/checked, por segurança) e para
-- pedidos legados já em picking no backfill. requested_qty é snapshot:
-- unidade = quantity; peso = estimated_grams * quantity / 1000 (kg).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.order_item_picking (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  item_id uuid NOT NULL REFERENCES public.order_items(id) ON DELETE CASCADE,
  requested_qty numeric(14,3) NOT NULL CHECK (requested_qty > 0),
  picked_qty numeric(14,3) NOT NULL DEFAULT 0 CHECK (picked_qty >= 0),
  unavailable boolean NOT NULL DEFAULT false,
  -- Departamento = categories.slug do produto no snapshot (texto livre:
  -- sobrevive a renomear/excluir departamento no catálogo).
  department text CHECK (department IS NULL
    OR char_length(department) BETWEEN 1 AND 80),
  sku text CHECK (sku IS NULL OR char_length(sku) BETWEEN 1 AND 80),
  ean text CHECK (ean IS NULL OR char_length(ean) BETWEEN 1 AND 14),
  -- Disponível (0011) no momento em que a separação abriu.
  -- NULL = estoque desconhecido (não é zero nem infinito).
  stock_snapshot numeric(14,3)
    CHECK (stock_snapshot IS NULL OR stock_snapshot >= 0),
  -- Nota interna da separação: tabela só admin, nunca vai para
  -- order_events.metadata nem para o cliente.
  notes text CHECK (notes IS NULL OR char_length(notes) <= 500),
  picked_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  picked_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT order_item_picking_order_item_key UNIQUE (order_id, item_id),
  CONSTRAINT order_item_picking_picked_lte_requested
    CHECK (picked_qty <= requested_qty),
  -- Indisponível com quantidade completa é contradição: ou separou
  -- tudo, ou falta algo (a falta é o que a substituição resolve).
  CONSTRAINT order_item_picking_unavailable_shape
    CHECK (NOT unavailable OR picked_qty < requested_qty)
);
CREATE INDEX IF NOT EXISTS order_item_picking_order_idx
  ON public.order_item_picking (order_id, department, created_at);
CREATE INDEX IF NOT EXISTS order_item_picking_open_idx
  ON public.order_item_picking (order_id)
  WHERE unavailable OR picked_qty < requested_qty;

REVOKE ALL ON public.order_item_picking FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.order_item_picking TO authenticated;
GRANT ALL ON public.order_item_picking TO service_role;
ALTER TABLE public.order_item_picking ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Separação: admin lê" ON public.order_item_picking;
CREATE POLICY "Separação: admin lê" ON public.order_item_picking
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
-- Sem policy de escrita: separar é RPC admin_update_picking.
DROP TRIGGER IF EXISTS order_item_picking_updated_at
  ON public.order_item_picking;
CREATE TRIGGER order_item_picking_updated_at
  BEFORE UPDATE ON public.order_item_picking
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

COMMENT ON TABLE public.order_item_picking IS
  'Fase 25: separação item a item (pedido × separado, indisponível, departamento/SKU/EAN e estoque snapshot). Item de peso em kg. Escrita só via admin_update_picking.';

-- ---------------------------------------------------------------------------
-- order_substitutions: item curto/indisponível e a decisão sobre ele.
-- Snapshots são texto/número sem FK para produto/variação: o registro
-- sobrevive a exclusão no catálogo (mesma regra do variant_id da 0008).
-- original_* descreve a FALTA (requested - picked), não o item inteiro:
-- original_qty é a quantidade que faltou e original_subtotal_cents é a
-- parte proporcional do subtotal do item. price_diff_cents =
-- substituto - original (negativo na remoção: é o valor a devolver).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.order_substitutions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  item_id uuid NOT NULL REFERENCES public.order_items(id) ON DELETE CASCADE,
  original_product_id text NOT NULL
    CHECK (char_length(original_product_id) BETWEEN 1 AND 80),
  original_variant_id text
    CHECK (original_variant_id IS NULL
      OR char_length(original_variant_id) BETWEEN 1 AND 80),
  original_name text NOT NULL
    CHECK (char_length(original_name) BETWEEN 1 AND 200),
  original_sku text CHECK (original_sku IS NULL
    OR char_length(original_sku) BETWEEN 1 AND 80),
  original_ean text CHECK (original_ean IS NULL
    OR char_length(original_ean) BETWEEN 1 AND 14),
  original_qty numeric(14,3) NOT NULL CHECK (original_qty > 0),
  original_unit_price_cents integer NOT NULL
    CHECK (original_unit_price_cents >= 0),
  original_subtotal_cents integer NOT NULL
    CHECK (original_subtotal_cents >= 0),
  -- Substituto nullable: remove_item não tem substituto, e a remoção
  -- aprovada pelo cliente também não.
  substitute_product_id text
    CHECK (substitute_product_id IS NULL
      OR char_length(substitute_product_id) BETWEEN 1 AND 80),
  substitute_variant_id text
    CHECK (substitute_variant_id IS NULL
      OR char_length(substitute_variant_id) BETWEEN 1 AND 80),
  substitute_name text CHECK (substitute_name IS NULL
    OR char_length(substitute_name) BETWEEN 1 AND 200),
  substitute_variant_name text CHECK (substitute_variant_name IS NULL
    OR char_length(substitute_variant_name) BETWEEN 1 AND 120),
  substitute_sku text CHECK (substitute_sku IS NULL
    OR char_length(substitute_sku) BETWEEN 1 AND 80),
  substitute_ean text CHECK (substitute_ean IS NULL
    OR char_length(substitute_ean) BETWEEN 1 AND 14),
  substitute_qty numeric(14,3)
    CHECK (substitute_qty IS NULL OR substitute_qty > 0),
  substitute_unit_price_cents integer
    CHECK (substitute_unit_price_cents IS NULL
      OR substitute_unit_price_cents >= 0),
  reason text NOT NULL CHECK (char_length(trim(reason)) BETWEEN 1 AND 500),
  preference text NOT NULL CHECK (preference IN (
    'contact_me', 'replace_similar', 'remove_item')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN (
    'pending', 'approved', 'rejected', 'applied', 'removed')),
  price_diff_cents integer NOT NULL DEFAULT 0,
  -- Diff <> 0 nunca é silencioso: aplicar/remover exige aprovação
  -- financeira explícita (RPC) e o acerto é fluxo da Fase 24.
  requires_financial_approval boolean
    GENERATED ALWAYS AS (price_diff_cents <> 0) STORED,
  financial_approved_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  financial_approved_at timestamptz,
  requested_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  decided_at timestamptz,
  decision_source text CHECK (decision_source IS NULL
    OR decision_source IN ('customer', 'admin')),
  -- O que o cliente aprovou no passo 'approved': o substituto
  -- proposto ou a remoção do item. Sem isso, aprovar o substituto
  -- poderia virar remoção (outro diff) sem nova decisão do cliente.
  approved_action text CHECK (approved_action IS NULL
    OR approved_action IN ('substitute', 'removal')),
  decision_reason text CHECK (decision_reason IS NULL
    OR char_length(decision_reason) <= 500),
  idempotency_key text NOT NULL
    CHECK (char_length(idempotency_key) BETWEEN 8 AND 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT order_substitutions_idempotency_key UNIQUE (idempotency_key),
  -- Aplicada tem substituto completo; removida não tem substituto.
  CONSTRAINT order_substitutions_applied_shape CHECK (
    status <> 'applied'
    OR (substitute_product_id IS NOT NULL
        AND substitute_qty IS NOT NULL
        AND substitute_unit_price_cents IS NOT NULL)),
  -- Removida pode manter o snapshot do substituto proposto e não
  -- aceito (contact_me); remove_item nunca tem substituto (abaixo).
  CONSTRAINT order_substitutions_remove_item_shape CHECK (
    preference <> 'remove_item' OR substitute_product_id IS NULL),
  -- Pendente não tem decisão; decidida tem quem/quando/fonte.
  CONSTRAINT order_substitutions_decision_shape CHECK (
    (status = 'pending'
      AND decided_by IS NULL AND decided_at IS NULL
      AND decision_source IS NULL AND approved_action IS NULL)
    OR (status <> 'pending'
      AND decided_at IS NOT NULL AND decision_source IS NOT NULL)),
  CONSTRAINT order_substitutions_approved_action_shape CHECK (
    status <> 'approved' OR approved_action IS NOT NULL),
  CONSTRAINT order_substitutions_financial_shape CHECK (
    (financial_approved_by IS NULL) = (financial_approved_at IS NULL))
);
-- No máximo uma substituição aberta por item: duas pendentes para a
-- mesma falta duplicariam diff e decisão.
CREATE UNIQUE INDEX IF NOT EXISTS order_substitutions_one_open_per_item_key
  ON public.order_substitutions (item_id)
  WHERE status IN ('pending', 'approved');
CREATE INDEX IF NOT EXISTS order_substitutions_order_idx
  ON public.order_substitutions (order_id, status, created_at);
CREATE INDEX IF NOT EXISTS order_substitutions_open_idx
  ON public.order_substitutions (status, requested_at)
  WHERE status IN ('pending', 'approved');

REVOKE ALL ON public.order_substitutions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.order_substitutions TO authenticated;
GRANT ALL ON public.order_substitutions TO service_role;
ALTER TABLE public.order_substitutions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Substituições: admin lê" ON public.order_substitutions;
CREATE POLICY "Substituições: admin lê" ON public.order_substitutions
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
-- Sem policy de escrita: pedir/decidir é RPC.
DROP TRIGGER IF EXISTS order_substitutions_updated_at
  ON public.order_substitutions;
CREATE TRIGGER order_substitutions_updated_at
  BEFORE UPDATE ON public.order_substitutions
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

COMMENT ON COLUMN public.order_substitutions.original_qty IS
  'Quantidade que faltou na separação (unidades, ou kg em item de peso).';
COMMENT ON COLUMN public.order_substitutions.substitute_qty IS
  'Quantidade do substituto na unidade de venda dele (unidades, ou kg se sale_mode=weight); padrão é a quantidade que faltou.';
COMMENT ON TABLE public.order_substitutions IS
  'Fase 25: substituição de item curto/indisponível com snapshot original/substituto, preferência do cliente, price_diff_cents e decisão auditada. Nunca altera orders.total: diff <> 0 exige aprovação financeira e acerto na Fase 24.';

-- ---------------------------------------------------------------------------
-- order_events: auditoria operacional imutável. reason é texto do admin
-- (tabela só admin); metadata é estruturada e sanitizada — notas
-- internas e PII do cliente são barradas por CHECK e nunca copiadas
-- pelas RPCs. ON DELETE RESTRICT: apagar pedido não apaga auditoria.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.order_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  event_type text NOT NULL
    CHECK (event_type ~ '^[a-z0-9][a-z0-9_.-]{0,119}$'),
  from_operational_status text CHECK (from_operational_status IS NULL
    OR from_operational_status IN (
      'received', 'awaiting_payment', 'confirmed', 'picking',
      'awaiting_substitution', 'checked', 'packed', 'ready',
      'out_for_delivery', 'delivered', 'cancelled')),
  to_operational_status text CHECK (to_operational_status IS NULL
    OR to_operational_status IN (
      'received', 'awaiting_payment', 'confirmed', 'picking',
      'awaiting_substitution', 'checked', 'packed', 'ready',
      'out_for_delivery', 'delivered', 'cancelled')),
  actor_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  reason text CHECK (reason IS NULL OR char_length(reason) <= 500),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(metadata) = 'object'
      AND NOT public.payment_jsonb_has_forbidden_keys(metadata)
      AND NOT (metadata ?| ARRAY[
        'notes', 'internal_notes', 'customer_name', 'customer_phone',
        'customer_email', 'delivery_address', 'delivery_instructions'])),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order_idx
  ON public.order_events (order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS order_events_type_idx
  ON public.order_events (event_type, created_at DESC);
CREATE INDEX IF NOT EXISTS order_events_actor_idx
  ON public.order_events (actor_id, created_at DESC)
  WHERE actor_id IS NOT NULL;

REVOKE ALL ON public.order_events FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.order_events TO authenticated;
-- service_role só lê/insere: nem ele atualiza/apaga auditoria (e o
-- trigger abaixo barra UPDATE/DELETE de qualquer papel).
GRANT SELECT, INSERT ON public.order_events TO service_role;
ALTER TABLE public.order_events ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Eventos do pedido: admin lê" ON public.order_events;
CREATE POLICY "Eventos do pedido: admin lê" ON public.order_events
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
REVOKE UPDATE, DELETE ON public.order_events FROM authenticated, anon;

CREATE OR REPLACE FUNCTION public.order_events_immutable()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  RAISE EXCEPTION 'order_events_immutable'
    USING ERRCODE = 'check_violation';
END $$;
REVOKE ALL ON FUNCTION public.order_events_immutable()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS order_events_immutable_guard ON public.order_events;
CREATE TRIGGER order_events_immutable_guard
  BEFORE UPDATE OR DELETE ON public.order_events
  FOR EACH ROW EXECUTE FUNCTION public.order_events_immutable();

COMMENT ON TABLE public.order_events IS
  'Fase 25: auditoria operacional imutável do pedido (transições, picking, substituições, atribuição, sync legado). Metadata sem PII/notas; UPDATE/DELETE barrados por grant e trigger.';

-- Notas internas já são só admin (0002): reafirma e fecha o anon.
REVOKE ALL ON public.order_internal_notes FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.order_internal_notes TO authenticated;
GRANT ALL ON public.order_internal_notes TO service_role;
ALTER TABLE public.order_internal_notes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Notas internas: só admin"
  ON public.order_internal_notes;
CREATE POLICY "Notas internas: só admin" ON public.order_internal_notes
  FOR ALL TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')))
  WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));

-- ---------------------------------------------------------------------------
-- Máquina operacional e mapeamentos com o legado.
-- ready -> out_for_delivery só delivery; ready -> delivered só pickup
-- (retirada não "sai para entrega"); delivered/cancelled são terminais
-- e out_for_delivery só entrega (não cancela, como a máquina legada).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.order_ops_transition_ok(
  _from text, _to text, _fulfillment_type text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT _from = _to OR (_from, _to) IN (
    ('received', 'awaiting_payment'),
    ('received', 'confirmed'),
    ('received', 'cancelled'),
    ('awaiting_payment', 'received'),
    ('awaiting_payment', 'confirmed'),
    ('awaiting_payment', 'cancelled'),
    ('confirmed', 'picking'),
    ('confirmed', 'cancelled'),
    ('picking', 'awaiting_substitution'),
    ('picking', 'checked'),
    ('picking', 'cancelled'),
    ('awaiting_substitution', 'picking'),
    ('awaiting_substitution', 'checked'),
    ('awaiting_substitution', 'cancelled'),
    ('checked', 'packed'),
    ('checked', 'picking'),
    ('checked', 'cancelled'),
    ('packed', 'ready'),
    ('packed', 'checked'),
    ('packed', 'cancelled'),
    ('ready', 'cancelled'),
    ('out_for_delivery', 'delivered'))
  OR (_from = 'ready' AND _to = 'out_for_delivery'
      AND _fulfillment_type = 'delivery')
  OR (_from = 'ready' AND _to = 'delivered'
      AND _fulfillment_type = 'pickup')
$$;
REVOKE ALL ON FUNCTION public.order_ops_transition_ok(text, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.order_ops_transition_ok(text, text, text)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.order_ops_legacy_status(_operational text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT CASE _operational
    WHEN 'received' THEN 'pending_confirmation'
    WHEN 'awaiting_payment' THEN 'pending_confirmation'
    WHEN 'confirmed' THEN 'confirmed'
    WHEN 'picking' THEN 'preparing'
    WHEN 'awaiting_substitution' THEN 'preparing'
    WHEN 'checked' THEN 'preparing'
    WHEN 'packed' THEN 'preparing'
    WHEN 'ready' THEN 'ready_for_delivery'
    WHEN 'out_for_delivery' THEN 'out_for_delivery'
    WHEN 'delivered' THEN 'delivered'
    WHEN 'cancelled' THEN 'cancelled'
  END
$$;
REVOKE ALL ON FUNCTION public.order_ops_legacy_status(text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.order_ops_legacy_status(text)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.order_ops_from_legacy(_legacy text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT CASE _legacy
    WHEN 'pending_confirmation' THEN 'received'
    WHEN 'confirmed' THEN 'confirmed'
    WHEN 'preparing' THEN 'picking'
    WHEN 'ready_for_delivery' THEN 'ready'
    WHEN 'out_for_delivery' THEN 'out_for_delivery'
    WHEN 'delivered' THEN 'delivered'
    WHEN 'cancelled' THEN 'cancelled'
  END
$$;
REVOKE ALL ON FUNCTION public.order_ops_from_legacy(text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.order_ops_from_legacy(text)
  TO authenticated, service_role;

-- Retirada entrega direto de ready: a máquina legada (0002) só tinha
-- out_for_delivery -> delivered. A trava legada passa a aceitar
-- ready_for_delivery -> delivered SOMENTE em pickup; delivery continua
-- obrigado a passar por out_for_delivery.
CREATE OR REPLACE FUNCTION public.validate_order_status()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF public.order_status_transition_ok(OLD.status, NEW.status) THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'ready_for_delivery' AND NEW.status = 'delivered'
     AND NEW.fulfillment_type = 'pickup' THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Transição de status inválida: % -> %',
    OLD.status, NEW.status USING ERRCODE = 'check_violation';
END $$;
REVOKE ALL ON FUNCTION public.validate_order_status()
  FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Helpers internos (sem EXECUTE para a API): evento sanitizado e
-- abertura da separação. Chamados só pelas RPCs/triggers SECURITY
-- DEFINER desta fase.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.order_ops_insert_event(
  _order_id uuid, _event_type text, _from text, _to text,
  _actor_id uuid, _reason text, _metadata jsonb DEFAULT '{}'::jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid; v_metadata jsonb;
BEGIN
  v_metadata := coalesce(_metadata, '{}'::jsonb)
    - ARRAY['notes', 'internal_notes', 'customer_name',
            'customer_phone', 'customer_email', 'delivery_address',
            'delivery_instructions'];
  IF jsonb_typeof(v_metadata) <> 'object'
     OR public.payment_jsonb_has_forbidden_keys(v_metadata) THEN
    v_metadata := '{}'::jsonb;
  END IF;
  INSERT INTO public.order_events (
    order_id, event_type, from_operational_status,
    to_operational_status, actor_id, reason, metadata)
  VALUES (_order_id, _event_type, _from, _to, _actor_id,
          nullif(trim(coalesce(_reason, '')), ''), v_metadata)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.order_ops_insert_event(
  uuid, text, text, text, uuid, text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

-- Abre (uma vez) a separação de todos os itens do pedido. Idempotente:
-- item já aberto não é recriado nem tem snapshot/quantidade resetados.
CREATE OR REPLACE FUNCTION public.order_ops_ensure_picking(_order_id uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_created integer;
BEGIN
  INSERT INTO public.order_item_picking (
    order_id, item_id, requested_qty, department, sku, ean,
    stock_snapshot)
  SELECT oi.order_id, oi.id,
    CASE WHEN oi.sale_mode = 'weight'
              AND oi.estimated_grams IS NOT NULL
         THEN (oi.estimated_grams::numeric * oi.quantity / 1000)
                ::numeric(14,3)
         ELSE oi.quantity::numeric END,
    p.category_slug,
    coalesce(oi.sku, v.sku, p.sku),
    coalesce(oi.ean, v.ean, p.ean),
    CASE WHEN b.id IS NULL THEN NULL
         WHEN public.stock_is_unknown(
                oi.product_id, oi.variant_id, b.physical_qty) THEN NULL
         ELSE public.stock_available_qty(
                oi.product_id, oi.variant_id, b.physical_qty,
                b.reserved_qty, b.blocked_qty) END
  FROM public.order_items oi
  JOIN public.products p ON p.id = oi.product_id
  LEFT JOIN public.product_variants v
    ON v.id = oi.variant_id AND v.product_id = oi.product_id
  LEFT JOIN public.inventory_balances b
    ON b.product_id = oi.product_id
   AND coalesce(b.variant_id, '') = coalesce(oi.variant_id, '')
  WHERE oi.order_id = _order_id
  ON CONFLICT (order_id, item_id) DO NOTHING;
  GET DIAGNOSTICS v_created = ROW_COUNT;
  RETURN v_created;
END $$;
REVOKE ALL ON FUNCTION public.order_ops_ensure_picking(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- Pedidos legados já em separação ganham as linhas de picking agora
-- (picked_qty 0: o que já foi separado antes da fase é desconhecido,
-- não inventado — o operador confirma item a item).
DO $$ DECLARE v_order_id uuid;
BEGIN
  FOR v_order_id IN
    SELECT id FROM public.orders
    WHERE operational_status IN ('picking', 'awaiting_substitution')
  LOOP
    PERFORM public.order_ops_ensure_picking(v_order_id);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- admin_transition_order: única porta operacional de mudança de estado.
-- Lock da linha + expected_version (conflito = erro, nunca sobrescreve
-- decisão de outro operador), máquina de estados, portões, carimbos,
-- sincronização do legado e evento — tudo numa transação. Cancelar só
-- muda o legado para 'cancelled': estoque (0011) e promoção (0013)
-- são devolvidos pelos triggers existentes, uma única vez.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_transition_order(
  _order_id uuid, _to text, _expected_version integer,
  _reason text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_from text;
  v_legacy_from text;
  v_legacy_to text;
  v_reason text := nullif(trim(coalesce(_reason, '')), '');
  v_payment_override boolean := false;
  v_open_items integer;
  v_open_substitutions integer;
  v_weight_pending integer;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF _order_id IS NULL OR _expected_version IS NULL
     OR _to IS NULL OR _to NOT IN (
       'received', 'awaiting_payment', 'confirmed', 'picking',
       'awaiting_substitution', 'checked', 'packed', 'ready',
       'out_for_delivery', 'delivered', 'cancelled')
     OR char_length(coalesce(v_reason, '')) > 500 THEN
    RAISE EXCEPTION 'invalid_operational_transition';
  END IF;

  SELECT * INTO v_order FROM public.orders o
  WHERE o.id = _order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'order_not_found'; END IF;
  IF v_order.ops_version <> _expected_version THEN
    RAISE EXCEPTION 'ops_version_conflict'
      USING ERRCODE = '40001',
            DETAIL = 'expected ' || _expected_version
                     || ', current ' || v_order.ops_version;
  END IF;

  v_from := v_order.operational_status;
  v_legacy_from := v_order.status;
  IF _to = v_from THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'order_id', v_order.id, 'from', v_from, 'to', _to,
      'legacy_status', v_order.status,
      'ops_version', v_order.ops_version);
  END IF;
  IF NOT public.order_ops_transition_ok(
       v_from, _to, v_order.fulfillment_type) THEN
    RAISE EXCEPTION 'invalid_operational_transition:%->%', v_from, _to
      USING ERRCODE = 'check_violation';
  END IF;
  IF _to = 'cancelled' AND v_reason IS NULL THEN
    RAISE EXCEPTION 'cancellation_reason_required';
  END IF;

  -- Pagamento online não confirmado não confirma pedido em silêncio:
  -- exige transação capturada (0015) ou motivo explícito auditado.
  IF _to = 'confirmed'
     AND v_order.payment_method IN ('pix_online', 'card_online')
     AND NOT EXISTS (
       SELECT 1 FROM public.payment_transactions tx
       WHERE tx.order_id = v_order.id
         AND tx.status IN ('authorized', 'paid', 'partially_refunded'))
  THEN
    IF v_reason IS NULL THEN
      RAISE EXCEPTION 'payment_not_confirmed_requires_reason';
    END IF;
    v_payment_override := true;
  END IF;

  IF _to IN ('picking', 'awaiting_substitution', 'checked') THEN
    PERFORM public.order_ops_ensure_picking(v_order.id);
  END IF;

  -- Conferência exige separação completa e resolvida.
  IF _to = 'checked' THEN
    SELECT count(*) INTO v_open_substitutions
    FROM public.order_substitutions s
    WHERE s.order_id = v_order.id
      AND s.status IN ('pending', 'approved');
    IF v_open_substitutions > 0 THEN
      RAISE EXCEPTION 'substitution_unresolved'
        USING DETAIL = v_open_substitutions
                       || ' substitution(s) still open';
    END IF;
    SELECT count(*) INTO v_open_items
    FROM public.order_item_picking pk
    WHERE pk.order_id = v_order.id
      AND pk.picked_qty < pk.requested_qty
      AND NOT EXISTS (
        SELECT 1 FROM public.order_substitutions s
        WHERE s.item_id = pk.item_id
          AND s.status IN ('applied', 'removed'));
    IF v_open_items > 0 THEN
      RAISE EXCEPTION 'picking_incomplete'
        USING DETAIL = v_open_items || ' item(s) short or unavailable';
    END IF;
    SELECT count(*) INTO v_weight_pending
    FROM public.order_items oi
    WHERE oi.order_id = v_order.id
      AND (oi.weight_approval_status = 'pending'
        OR (oi.weight_approval_status = 'rejected'
          AND NOT EXISTS (
            SELECT 1 FROM public.order_substitutions s
            WHERE s.item_id = oi.id
              AND s.status IN ('applied', 'removed'))));
    IF v_weight_pending > 0 THEN
      RAISE EXCEPTION 'weight_approval_pending'
        USING DETAIL = v_weight_pending
          || ' weight item(s) without approved actual weight';
    END IF;
  END IF;

  -- Pronto só sai de embalado (a máquina já garante; trava explícita
  -- para a regra sobreviver a uma futura flexibilização da máquina).
  IF _to = 'ready' AND v_from <> 'packed' THEN
    RAISE EXCEPTION 'ready_requires_packed'
      USING ERRCODE = 'check_violation';
  END IF;

  v_legacy_to := public.order_ops_legacy_status(_to);
  UPDATE public.orders SET
    operational_status = _to,
    status = v_legacy_to,
    ops_version = ops_version + 1,
    confirmed_at = CASE WHEN _to = 'confirmed'
      THEN coalesce(confirmed_at, now()) ELSE confirmed_at END,
    picking_started_at = CASE WHEN _to = 'picking'
      THEN coalesce(picking_started_at, now())
      ELSE picking_started_at END,
    checked_at = CASE WHEN _to = 'checked' THEN now()
      ELSE checked_at END,
    checked_by = CASE WHEN _to = 'checked' THEN auth.uid()
      ELSE checked_by END,
    packed_at = CASE WHEN _to = 'packed' THEN now()
      ELSE packed_at END,
    packed_by = CASE WHEN _to = 'packed' THEN auth.uid()
      ELSE packed_by END,
    ready_at = CASE WHEN _to = 'ready' THEN now() ELSE ready_at END,
    dispatched_at = CASE WHEN _to = 'out_for_delivery' THEN now()
      ELSE dispatched_at END,
    delivered_at = CASE WHEN _to = 'delivered' THEN now()
      ELSE delivered_at END,
    cancelled_at = CASE WHEN _to = 'cancelled' THEN now()
      ELSE cancelled_at END
  WHERE id = v_order.id
  RETURNING * INTO v_order;

  PERFORM public.order_ops_insert_event(
    v_order.id,
    CASE WHEN _to = 'cancelled' THEN 'order.cancelled'
         ELSE 'order.operational_transition' END,
    v_from, _to, auth.uid(), v_reason,
    jsonb_build_object(
      'legacy_from', v_legacy_from,
      'legacy_to', v_legacy_to,
      'fulfillment_type', v_order.fulfillment_type,
      'ops_version', v_order.ops_version,
      'payment_override', v_payment_override));

  RETURN jsonb_build_object('ok', true, 'duplicate', false,
    'order_id', v_order.id, 'from', v_from, 'to', _to,
    'legacy_status', v_order.status,
    'ops_version', v_order.ops_version);
END $$;
REVOKE ALL ON FUNCTION public.admin_transition_order(
  uuid, text, integer, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_transition_order(
  uuid, text, integer, text) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- admin_update_picking: separa um item. _picked_qty é a quantidade
-- separada TOTAL do item (unidades, ou kg no item de peso), nunca
-- acima da pedida. _unavailable/_notes NULL = mantém; _notes '' limpa.
-- _ean opcional: se informado, precisa conferir com o EAN snapshot do
-- item (bipagem errada não separa). Notas ficam na linha de picking
-- (só admin) e NÃO entram no metadata do evento.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_update_picking(
  _order_id uuid, _item_id uuid, _expected_version integer,
  _picked_qty numeric, _unavailable boolean DEFAULT NULL,
  _notes text DEFAULT NULL, _ean text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_picking public.order_item_picking%ROWTYPE;
  v_unavailable boolean;
  v_ean text := nullif(trim(coalesce(_ean, '')), '');
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF _order_id IS NULL OR _item_id IS NULL
     OR _expected_version IS NULL OR _picked_qty IS NULL
     OR _picked_qty < 0
     OR char_length(coalesce(_notes, '')) > 500 THEN
    RAISE EXCEPTION 'invalid_picking_update';
  END IF;

  SELECT * INTO v_order FROM public.orders o
  WHERE o.id = _order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'order_not_found'; END IF;
  IF v_order.operational_status NOT IN (
       'picking', 'awaiting_substitution') THEN
    RAISE EXCEPTION 'picking_not_open:%', v_order.operational_status;
  END IF;

  PERFORM public.order_ops_ensure_picking(v_order.id);
  SELECT * INTO v_picking FROM public.order_item_picking pk
  WHERE pk.order_id = _order_id AND pk.item_id = _item_id
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'picking_item_not_found'; END IF;
  IF v_picking.version <> _expected_version THEN
    RAISE EXCEPTION 'picking_version_conflict'
      USING ERRCODE = '40001',
            DETAIL = 'expected ' || _expected_version
                     || ', current ' || v_picking.version;
  END IF;
  IF _picked_qty > v_picking.requested_qty THEN
    RAISE EXCEPTION 'picked_qty_exceeds_requested';
  END IF;
  v_unavailable := coalesce(_unavailable, v_picking.unavailable);
  IF v_unavailable AND _picked_qty >= v_picking.requested_qty THEN
    RAISE EXCEPTION 'unavailable_conflict';
  END IF;
  IF v_ean IS NOT NULL
     AND (v_picking.ean IS NULL OR v_ean <> v_picking.ean) THEN
    RAISE EXCEPTION 'ean_mismatch';
  END IF;

  UPDATE public.order_item_picking SET
    picked_qty = _picked_qty,
    unavailable = v_unavailable,
    notes = CASE WHEN _notes IS NULL THEN notes
                 ELSE nullif(trim(_notes), '') END,
    picked_by = auth.uid(),
    picked_at = now(),
    version = version + 1
  WHERE id = v_picking.id
  RETURNING * INTO v_picking;

  PERFORM public.order_ops_insert_event(
    v_order.id, 'order.picking_updated',
    v_order.operational_status, v_order.operational_status,
    auth.uid(), NULL,
    jsonb_build_object(
      'item_id', v_picking.item_id,
      'requested_qty', v_picking.requested_qty,
      'picked_qty', v_picking.picked_qty,
      'unavailable', v_picking.unavailable,
      'ean_checked', v_ean IS NOT NULL,
      'picking_version', v_picking.version));

  RETURN jsonb_build_object('ok', true,
    'order_id', v_order.id, 'item_id', v_picking.item_id,
    'requested_qty', v_picking.requested_qty,
    'picked_qty', v_picking.picked_qty,
    'unavailable', v_picking.unavailable,
    'version', v_picking.version,
    'operational_status', v_order.operational_status,
    'ops_version', v_order.ops_version);
END $$;
REVOKE ALL ON FUNCTION public.admin_update_picking(
  uuid, uuid, integer, numeric, boolean, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_update_picking(
  uuid, uuid, integer, numeric, boolean, text, text)
  TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- admin_assign_order: prioridade e/ou responsável. NULL = mantém;
-- _clear_assignee=true desatribui. Responsável precisa ser profile de
-- admin (único papel operacional existente). Pedido terminal não
-- recebe atribuição nova.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_assign_order(
  _order_id uuid, _expected_version integer,
  _priority text DEFAULT NULL, _assigned_to uuid DEFAULT NULL,
  _clear_assignee boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_priority_from text;
  v_assigned_from uuid;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF _order_id IS NULL OR _expected_version IS NULL
     OR (_priority IS NOT NULL
         AND _priority NOT IN ('low', 'normal', 'high'))
     OR (coalesce(_clear_assignee, false) AND _assigned_to IS NOT NULL)
     OR (_priority IS NULL AND _assigned_to IS NULL
         AND NOT coalesce(_clear_assignee, false)) THEN
    RAISE EXCEPTION 'invalid_assignment';
  END IF;
  IF _assigned_to IS NOT NULL AND (
       NOT EXISTS (SELECT 1 FROM public.profiles p
                   WHERE p.id = _assigned_to)
       OR NOT public.has_role(_assigned_to, 'admin')) THEN
    RAISE EXCEPTION 'assignee_not_admin';
  END IF;

  SELECT * INTO v_order FROM public.orders o
  WHERE o.id = _order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'order_not_found'; END IF;
  IF v_order.ops_version <> _expected_version THEN
    RAISE EXCEPTION 'ops_version_conflict'
      USING ERRCODE = '40001',
            DETAIL = 'expected ' || _expected_version
                     || ', current ' || v_order.ops_version;
  END IF;
  IF v_order.operational_status IN ('delivered', 'cancelled') THEN
    RAISE EXCEPTION 'order_terminal:%', v_order.operational_status;
  END IF;

  v_priority_from := v_order.priority;
  v_assigned_from := v_order.assigned_to;
  UPDATE public.orders SET
    priority = coalesce(_priority, priority),
    assigned_to = CASE WHEN coalesce(_clear_assignee, false) THEN NULL
                       ELSE coalesce(_assigned_to, assigned_to) END,
    ops_version = ops_version + 1
  WHERE id = v_order.id
  RETURNING * INTO v_order;

  PERFORM public.order_ops_insert_event(
    v_order.id, 'order.assigned',
    v_order.operational_status, v_order.operational_status,
    auth.uid(), NULL,
    jsonb_build_object(
      'priority_from', v_priority_from,
      'priority_to', v_order.priority,
      'assigned_from', v_assigned_from,
      'assigned_to', v_order.assigned_to,
      'ops_version', v_order.ops_version));

  RETURN jsonb_build_object('ok', true,
    'order_id', v_order.id,
    'priority', v_order.priority,
    'assigned_to', v_order.assigned_to,
    'operational_status', v_order.operational_status,
    'ops_version', v_order.ops_version);
END $$;
REVOKE ALL ON FUNCTION public.admin_assign_order(
  uuid, integer, text, uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_assign_order(
  uuid, integer, text, uuid, boolean) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- admin_request_substitution: abre a substituição de um item que o
-- separador já avaliou como curto/indisponível (picked_by/at gravados
-- e picked_qty < requested_qty). _preference NULL usa a preferência
-- do checkout (orders.substitution_preference, 0014); informar outra
-- registra que o cliente mudou a preferência. Idempotente por
-- _idempotency_key: replay devolve a substituição existente.
-- Abrir substituição move picking -> awaiting_substitution (com
-- ops_version + 1 e evento); o legado continua 'preparing'.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_request_substitution(
  _order_id uuid, _item_id uuid,
  _substitute_product_id text, _substitute_variant_id text,
  _substitute_qty numeric, _reason text, _idempotency_key text,
  _preference text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_item public.order_items%ROWTYPE;
  v_picking public.order_item_picking%ROWTYPE;
  v_existing public.order_substitutions%ROWTYPE;
  v_sub public.order_substitutions%ROWTYPE;
  v_product public.products%ROWTYPE;
  v_variant public.product_variants%ROWTYPE;
  v_original_product public.products%ROWTYPE;
  v_preference text;
  v_reason text := nullif(trim(coalesce(_reason, '')), '');
  v_missing_qty numeric;
  v_substitute_qty numeric;
  v_original_subtotal_cents integer;
  v_substitute_unit_cents integer;
  v_diff_cents integer;
  v_available numeric;
  v_from text;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF _order_id IS NULL OR _item_id IS NULL OR v_reason IS NULL
     OR char_length(v_reason) > 500
     OR _idempotency_key IS NULL
     OR char_length(_idempotency_key) NOT BETWEEN 8 AND 200
     OR (_preference IS NOT NULL AND _preference NOT IN (
       'contact_me', 'replace_similar', 'remove_item'))
     OR (_substitute_qty IS NOT NULL AND _substitute_qty <= 0) THEN
    RAISE EXCEPTION 'invalid_substitution_request';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('order-substitution:' || _idempotency_key));
  SELECT * INTO v_existing FROM public.order_substitutions s
  WHERE s.idempotency_key = _idempotency_key;
  IF FOUND THEN
    IF v_existing.order_id <> _order_id
       OR v_existing.item_id <> _item_id THEN
      RAISE EXCEPTION 'idempotency_conflict';
    END IF;
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'substitution_id', v_existing.id,
      'order_id', v_existing.order_id, 'item_id', v_existing.item_id,
      'status', v_existing.status,
      'preference', v_existing.preference,
      'price_diff_cents', v_existing.price_diff_cents,
      'requires_financial_approval',
        v_existing.requires_financial_approval,
      'total_changed', false);
  END IF;

  SELECT * INTO v_order FROM public.orders o
  WHERE o.id = _order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'order_not_found'; END IF;
  IF v_order.operational_status NOT IN (
       'picking', 'awaiting_substitution') THEN
    RAISE EXCEPTION 'substitution_not_open:%',
      v_order.operational_status;
  END IF;
  v_preference := coalesce(_preference,
                           v_order.substitution_preference);

  SELECT * INTO v_item FROM public.order_items oi
  WHERE oi.id = _item_id AND oi.order_id = _order_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'order_item_not_found'; END IF;

  PERFORM public.order_ops_ensure_picking(v_order.id);
  SELECT * INTO v_picking FROM public.order_item_picking pk
  WHERE pk.order_id = _order_id AND pk.item_id = _item_id
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'picking_item_not_found'; END IF;
  IF v_picking.picked_at IS NULL THEN
    RAISE EXCEPTION 'picking_not_assessed';
  END IF;
  v_missing_qty := v_picking.requested_qty - v_picking.picked_qty;
  IF v_missing_qty <= 0 THEN
    RAISE EXCEPTION 'substitution_not_needed';
  END IF;
  IF EXISTS (SELECT 1 FROM public.order_substitutions s
             WHERE s.item_id = _item_id
               AND s.status IN ('pending', 'approved')) THEN
    RAISE EXCEPTION 'substitution_already_open';
  END IF;

  -- Parte proporcional do subtotal do item referente à falta.
  v_original_subtotal_cents := round(
    v_item.subtotal * 100 * v_missing_qty
    / v_picking.requested_qty)::integer;

  IF v_preference = 'remove_item' THEN
    IF _substitute_product_id IS NOT NULL
       OR _substitute_variant_id IS NOT NULL THEN
      RAISE EXCEPTION 'substitute_not_allowed_for_remove_item';
    END IF;
    v_substitute_qty := NULL;
    v_substitute_unit_cents := NULL;
    v_diff_cents := -v_original_subtotal_cents;
    v_available := NULL;
  ELSE
    IF _substitute_product_id IS NULL THEN
      RAISE EXCEPTION 'substitute_required';
    END IF;
    IF _substitute_product_id = v_item.product_id
       AND coalesce(_substitute_variant_id, '')
           = coalesce(v_item.variant_id, '') THEN
      RAISE EXCEPTION 'substitute_same_as_original';
    END IF;
    SELECT * INTO v_product FROM public.products p
    WHERE p.id = _substitute_product_id;
    IF NOT FOUND OR NOT v_product.active
       OR v_product.status <> 'active' THEN
      RAISE EXCEPTION 'substitute_unavailable';
    END IF;
    IF _substitute_variant_id IS NOT NULL THEN
      SELECT * INTO v_variant FROM public.product_variants v
      WHERE v.id = _substitute_variant_id
        AND v.product_id = _substitute_product_id;
      IF NOT FOUND OR v_variant.status <> 'active' THEN
        RAISE EXCEPTION 'substitute_variant_unavailable';
      END IF;
    END IF;
    -- Equivalente (replace_similar) = mesmo departamento do original.
    -- Outra categoria só com aprovação do cliente (contact_me).
    IF v_preference = 'replace_similar' THEN
      SELECT * INTO v_original_product FROM public.products p
      WHERE p.id = v_item.product_id;
      IF NOT FOUND
         OR v_product.category_slug
            <> v_original_product.category_slug THEN
        RAISE EXCEPTION 'substitute_not_equivalent';
      END IF;
    END IF;
    v_substitute_qty := coalesce(_substitute_qty, v_missing_qty);
    v_substitute_unit_cents := round(100 * CASE
      WHEN v_product.sale_mode = 'weight'
        THEN v_product.price_per_kg
      ELSE coalesce(v_variant.price, v_product.price) END)::integer;
    IF v_substitute_unit_cents IS NULL
       OR v_substitute_unit_cents < 0 THEN
      RAISE EXCEPTION 'substitute_price_unavailable';
    END IF;
    v_diff_cents := round(v_substitute_unit_cents * v_substitute_qty)
      ::integer - v_original_subtotal_cents;
    -- Estoque conhecido insuficiente barra; desconhecido (NULL) não
    -- bloqueia nem vira infinito — vai sinalizado no evento/retorno.
    v_available := public.stock_available(
      _substitute_product_id, _substitute_variant_id);
    IF v_available IS NOT NULL AND v_available < v_substitute_qty THEN
      RAISE EXCEPTION 'substitute_out_of_stock'
        USING DETAIL = 'available ' || v_available
                       || ', needed ' || v_substitute_qty;
    END IF;
  END IF;

  INSERT INTO public.order_substitutions (
    order_id, item_id,
    original_product_id, original_variant_id, original_name,
    original_sku, original_ean, original_qty,
    original_unit_price_cents, original_subtotal_cents,
    substitute_product_id, substitute_variant_id, substitute_name,
    substitute_variant_name, substitute_sku, substitute_ean,
    substitute_qty, substitute_unit_price_cents,
    reason, preference, status, price_diff_cents,
    requested_by, idempotency_key)
  VALUES (
    _order_id, _item_id,
    v_item.product_id, v_item.variant_id, v_item.product_name,
    v_item.sku, v_item.ean, v_missing_qty,
    round(v_original_subtotal_cents / v_missing_qty)::integer,
    v_original_subtotal_cents,
    _substitute_product_id, _substitute_variant_id,
    CASE WHEN v_preference = 'remove_item' THEN NULL
         ELSE v_product.name END,
    CASE WHEN v_preference = 'remove_item' THEN NULL
         ELSE v_variant.name END,
    CASE WHEN v_preference = 'remove_item' THEN NULL
         ELSE coalesce(v_variant.sku, v_product.sku) END,
    CASE WHEN v_preference = 'remove_item' THEN NULL
         ELSE coalesce(v_variant.ean, v_product.ean) END,
    v_substitute_qty, v_substitute_unit_cents,
    v_reason, v_preference, 'pending', v_diff_cents,
    auth.uid(), _idempotency_key)
  RETURNING * INTO v_sub;

  v_from := v_order.operational_status;
  IF v_from = 'picking' THEN
    UPDATE public.orders SET
      operational_status = 'awaiting_substitution',
      ops_version = ops_version + 1
    WHERE id = v_order.id
    RETURNING * INTO v_order;
  END IF;

  PERFORM public.order_ops_insert_event(
    v_order.id, 'order.substitution_requested',
    v_from, v_order.operational_status, auth.uid(), NULL,
    jsonb_build_object(
      'substitution_id', v_sub.id,
      'item_id', v_sub.item_id,
      'preference', v_sub.preference,
      'price_diff_cents', v_sub.price_diff_cents,
      'requires_financial_approval',
        v_sub.requires_financial_approval,
      'substitute_stock_unknown',
        v_preference <> 'remove_item' AND v_available IS NULL,
      'ops_version', v_order.ops_version));

  RETURN jsonb_build_object('ok', true, 'duplicate', false,
    'substitution_id', v_sub.id,
    'order_id', v_sub.order_id, 'item_id', v_sub.item_id,
    'status', v_sub.status, 'preference', v_sub.preference,
    'price_diff_cents', v_sub.price_diff_cents,
    'requires_financial_approval',
      v_sub.requires_financial_approval,
    'substitute_stock_unknown',
      v_preference <> 'remove_item' AND v_available IS NULL,
    'operational_status', v_order.operational_status,
    'ops_version', v_order.ops_version,
    'total_changed', false);
END $$;
REVOKE ALL ON FUNCTION public.admin_request_substitution(
  uuid, uuid, text, text, numeric, text, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_request_substitution(
  uuid, uuid, text, text, numeric, text, text, text)
  TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- admin_decide_substitution: decide uma substituição aberta.
--   _decision: approved / rejected / applied / removed
--   _decision_source: customer / admin (quem decidiu de verdade;
--     decided_by é sempre o admin que registrou)
--   _approved_action: só no approved — 'substitute' (padrão) ou
--     'removal' (cliente aprovou tirar o item, não o substituto)
-- Regras por preferência (ver cabeçalho): remove_item só removed com
-- fonte customer; replace_similar applied direto pelo admin se
-- equivalente; contact_me exige approved prévio com fonte customer
-- antes de applied/removed. O diff é recalculado do catálogo atual;
-- em contact_me, se o diff mudou desde o approved, exige nova
-- aprovação do cliente. Aplicar/remover com diff <> 0 exige
-- _financial_approved=true. orders.total NÃO é alterado aqui.
-- Decisão final sem outra substituição aberta devolve o pedido de
-- awaiting_substitution para picking (ops_version + 1).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_decide_substitution(
  _substitution_id uuid, _decision text, _decision_source text,
  _approved_action text DEFAULT NULL,
  _financial_approved boolean DEFAULT false,
  _reason text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_sub public.order_substitutions%ROWTYPE;
  v_product public.products%ROWTYPE;
  v_variant public.product_variants%ROWTYPE;
  v_original_product public.products%ROWTYPE;
  v_order_id uuid;
  v_reason text := nullif(trim(coalesce(_reason, '')), '');
  v_unit_cents integer;
  v_diff_cents integer;
  v_available numeric;
  v_from text;
  v_final boolean;
  v_approved_action text;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF _substitution_id IS NULL
     OR _decision IS NULL OR _decision NOT IN (
       'approved', 'rejected', 'applied', 'removed')
     OR _decision_source IS NULL
     OR _decision_source NOT IN ('customer', 'admin')
     OR (_approved_action IS NOT NULL
         AND _approved_action NOT IN ('substitute', 'removal'))
     OR (_decision <> 'approved' AND _approved_action IS NOT NULL)
     OR char_length(coalesce(v_reason, '')) > 500 THEN
    RAISE EXCEPTION 'invalid_substitution_decision';
  END IF;

  SELECT s.order_id INTO v_order_id
  FROM public.order_substitutions s WHERE s.id = _substitution_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'substitution_not_found'; END IF;
  SELECT * INTO v_order FROM public.orders o
  WHERE o.id = v_order_id FOR UPDATE;
  SELECT * INTO v_sub FROM public.order_substitutions s
  WHERE s.id = _substitution_id FOR UPDATE;
  IF v_sub.status NOT IN ('pending', 'approved') THEN
    RAISE EXCEPTION 'substitution_already_decided:%', v_sub.status;
  END IF;
  IF v_order.operational_status NOT IN (
       'picking', 'awaiting_substitution') THEN
    RAISE EXCEPTION 'substitution_not_open:%',
      v_order.operational_status;
  END IF;
  IF _decision = 'approved' AND v_sub.status <> 'pending' THEN
    RAISE EXCEPTION 'substitution_already_decided:%', v_sub.status;
  END IF;

  -- Preferência do cliente manda no caminho da decisão.
  IF v_sub.preference = 'remove_item' THEN
    IF _decision = 'applied' OR _decision = 'approved' THEN
      RAISE EXCEPTION 'decision_not_allowed_for_preference';
    END IF;
    IF _decision = 'removed' AND _decision_source <> 'customer' THEN
      RAISE EXCEPTION 'removal_requires_customer_preference';
    END IF;
  ELSIF v_sub.preference = 'replace_similar' THEN
    IF _decision = 'applied' AND v_sub.status = 'pending'
       AND _decision_source <> 'admin' THEN
      RAISE EXCEPTION 'decision_not_allowed_for_preference';
    END IF;
    IF _decision = 'removed' AND NOT (
         v_sub.status = 'approved'
         AND v_sub.decision_source = 'customer') THEN
      RAISE EXCEPTION 'customer_approval_required';
    END IF;
  ELSE -- contact_me
    IF _decision = 'approved' AND _decision_source <> 'customer' THEN
      RAISE EXCEPTION 'customer_approval_required';
    END IF;
    IF _decision IN ('applied', 'removed') AND NOT (
         v_sub.status = 'approved'
         AND v_sub.decision_source = 'customer') THEN
      RAISE EXCEPTION 'customer_approval_required';
    END IF;
  END IF;

  v_approved_action := CASE WHEN _decision = 'approved'
    THEN coalesce(_approved_action, 'substitute')
    ELSE v_sub.approved_action END;
  IF _decision = 'applied' AND v_sub.status = 'approved'
     AND v_sub.approved_action <> 'substitute' THEN
    RAISE EXCEPTION 'approved_action_mismatch';
  END IF;
  IF _decision = 'removed' AND v_sub.status = 'approved'
     AND v_sub.approved_action <> 'removal' THEN
    RAISE EXCEPTION 'approved_action_mismatch';
  END IF;
  IF _decision = 'approved' AND v_approved_action = 'substitute'
     AND v_sub.substitute_product_id IS NULL THEN
    RAISE EXCEPTION 'substitute_required';
  END IF;

  -- Recalcula o diff do catálogo atual (preço pode ter mudado entre
  -- pedir e decidir); remoção devolve a parte proporcional original.
  v_unit_cents := v_sub.substitute_unit_price_cents;
  IF _decision = 'rejected' THEN
    -- Rejeitar é sempre possível: não depende de catálogo/estoque
    -- atuais do substituto e mantém o diff registrado no pedido.
    v_diff_cents := v_sub.price_diff_cents;
  ELSIF _decision = 'removed'
     OR (_decision = 'approved' AND v_approved_action = 'removal')
     OR v_sub.substitute_product_id IS NULL THEN
    v_diff_cents := -v_sub.original_subtotal_cents;
  ELSE
    SELECT * INTO v_product FROM public.products p
    WHERE p.id = v_sub.substitute_product_id;
    IF NOT FOUND OR NOT v_product.active
       OR v_product.status <> 'active' THEN
      RAISE EXCEPTION 'substitute_unavailable';
    END IF;
    IF v_sub.substitute_variant_id IS NOT NULL THEN
      SELECT * INTO v_variant FROM public.product_variants v
      WHERE v.id = v_sub.substitute_variant_id
        AND v.product_id = v_sub.substitute_product_id;
      IF NOT FOUND OR v_variant.status <> 'active' THEN
        RAISE EXCEPTION 'substitute_variant_unavailable';
      END IF;
    END IF;
    IF _decision = 'applied'
       AND v_sub.preference = 'replace_similar' THEN
      SELECT * INTO v_original_product FROM public.products p
      WHERE p.id = v_sub.original_product_id;
      IF NOT FOUND
         OR v_product.category_slug
            <> v_original_product.category_slug THEN
        RAISE EXCEPTION 'substitute_not_equivalent';
      END IF;
    END IF;
    v_unit_cents := round(100 * CASE
      WHEN v_product.sale_mode = 'weight'
        THEN v_product.price_per_kg
      ELSE coalesce(v_variant.price, v_product.price) END)::integer;
    IF v_unit_cents IS NULL OR v_unit_cents < 0 THEN
      RAISE EXCEPTION 'substitute_price_unavailable';
    END IF;
    v_diff_cents := round(v_unit_cents * v_sub.substitute_qty)
      ::integer - v_sub.original_subtotal_cents;
    IF _decision = 'applied' THEN
      v_available := public.stock_available(
        v_sub.substitute_product_id, v_sub.substitute_variant_id);
      IF v_available IS NOT NULL
         AND v_available < v_sub.substitute_qty THEN
        RAISE EXCEPTION 'substitute_out_of_stock'
          USING DETAIL = 'available ' || v_available
                         || ', needed ' || v_sub.substitute_qty;
      END IF;
    END IF;
  END IF;

  -- Cliente aprovou um diff; outro diff exige nova aprovação.
  IF v_sub.preference = 'contact_me'
     AND _decision IN ('applied', 'removed')
     AND v_diff_cents <> v_sub.price_diff_cents THEN
    RAISE EXCEPTION 'price_diff_changed_requires_reapproval'
      USING DETAIL = 'approved ' || v_sub.price_diff_cents
                     || ', current ' || v_diff_cents;
  END IF;

  v_final := _decision IN ('applied', 'removed', 'rejected');
  IF _decision IN ('applied', 'removed')
     AND v_diff_cents <> 0
     AND NOT coalesce(_financial_approved, false) THEN
    RAISE EXCEPTION 'financial_approval_required'
      USING DETAIL = 'price_diff_cents ' || v_diff_cents;
  END IF;

  UPDATE public.order_substitutions SET
    status = _decision,
    price_diff_cents = CASE WHEN _decision = 'rejected'
      THEN price_diff_cents ELSE v_diff_cents END,
    substitute_unit_price_cents = CASE
      WHEN _decision IN ('approved', 'applied') THEN v_unit_cents
      ELSE substitute_unit_price_cents END,
    financial_approved_by = CASE
      WHEN _decision IN ('applied', 'removed')
           AND v_diff_cents <> 0
           AND coalesce(_financial_approved, false)
        THEN auth.uid() ELSE financial_approved_by END,
    financial_approved_at = CASE
      WHEN _decision IN ('applied', 'removed')
           AND v_diff_cents <> 0
           AND coalesce(_financial_approved, false)
        THEN now() ELSE financial_approved_at END,
    decided_by = auth.uid(),
    decided_at = now(),
    decision_source = _decision_source,
    approved_action = v_approved_action,
    decision_reason = coalesce(v_reason, decision_reason)
  WHERE id = v_sub.id
  RETURNING * INTO v_sub;

  v_from := v_order.operational_status;
  IF v_final
     AND v_order.operational_status = 'awaiting_substitution'
     AND NOT EXISTS (SELECT 1 FROM public.order_substitutions s
                     WHERE s.order_id = v_order.id
                       AND s.status IN ('pending', 'approved')) THEN
    UPDATE public.orders SET
      operational_status = 'picking',
      picking_started_at = coalesce(picking_started_at, now()),
      ops_version = ops_version + 1
    WHERE id = v_order.id
    RETURNING * INTO v_order;
  END IF;

  PERFORM public.order_ops_insert_event(
    v_order.id, 'order.substitution_decided',
    v_from, v_order.operational_status, auth.uid(), v_reason,
    jsonb_build_object(
      'substitution_id', v_sub.id,
      'item_id', v_sub.item_id,
      'preference', v_sub.preference,
      'decision', _decision,
      'decision_source', _decision_source,
      'approved_action', v_sub.approved_action,
      'price_diff_cents', v_sub.price_diff_cents,
      'financial_approved',
        coalesce(_financial_approved, false)
        AND _decision IN ('applied', 'removed'),
      'substitute_stock_unknown',
        _decision = 'applied' AND v_available IS NULL,
      'ops_version', v_order.ops_version));

  RETURN jsonb_build_object('ok', true,
    'substitution_id', v_sub.id,
    'order_id', v_sub.order_id, 'item_id', v_sub.item_id,
    'status', v_sub.status, 'preference', v_sub.preference,
    'decision_source', v_sub.decision_source,
    'approved_action', v_sub.approved_action,
    'price_diff_cents', v_sub.price_diff_cents,
    'requires_financial_approval',
      v_sub.requires_financial_approval,
    'financial_action_required',
      _decision IN ('applied', 'removed')
      AND v_sub.price_diff_cents <> 0,
    'operational_status', v_order.operational_status,
    'ops_version', v_order.ops_version,
    'total_changed', false);
END $$;
REVOKE ALL ON FUNCTION public.admin_decide_substitution(
  uuid, text, text, text, boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_decide_substitution(
  uuid, text, text, text, boolean, text) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Pedido novo: estado operacional derivado na inserção. Presencial
-- (cash/card_on_delivery/pix ou sem método) nasce received; online
-- (pix_online/card_online) nasce awaiting_payment — sem provedor
-- homologado, ninguém nasce "pago". Inserção já em outro status
-- legado (service_role/importação) deriva pelo mapeamento inverso.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.orders_operational_insert_default()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NEW.status <> 'pending_confirmation' THEN
    NEW.operational_status := public.order_ops_from_legacy(NEW.status);
  ELSIF NEW.payment_method IN ('pix_online', 'card_online') THEN
    NEW.operational_status := 'awaiting_payment';
  ELSE
    NEW.operational_status := 'received';
  END IF;
  NEW.priority := coalesce(NEW.priority, 'normal');
  NEW.ops_version := coalesce(NEW.ops_version, 1);
  IF NEW.operational_status = 'confirmed' THEN
    NEW.confirmed_at := coalesce(NEW.confirmed_at, now());
  ELSIF NEW.operational_status = 'picking' THEN
    NEW.picking_started_at := coalesce(NEW.picking_started_at, now());
  ELSIF NEW.operational_status = 'ready' THEN
    NEW.ready_at := coalesce(NEW.ready_at, now());
  ELSIF NEW.operational_status = 'out_for_delivery' THEN
    NEW.dispatched_at := coalesce(NEW.dispatched_at, now());
  ELSIF NEW.operational_status = 'delivered' THEN
    NEW.delivered_at := coalesce(NEW.delivered_at, now());
  ELSIF NEW.operational_status = 'cancelled' THEN
    NEW.cancelled_at := coalesce(NEW.cancelled_at, now());
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.orders_operational_insert_default()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS orders_operational_insert_default ON public.orders;
CREATE TRIGGER orders_operational_insert_default
  BEFORE INSERT ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.orders_operational_insert_default();

-- ---------------------------------------------------------------------------
-- Compatibilidade: orders.status mudou FORA da RPC (painel legado,
-- service_role) sem tocar operational_status — sincroniza estado,
-- carimbos e ops_version e registra a origem no evento. Quando a RPC
-- muda os dois juntos, operational_status já vem diferente e este
-- trigger não sobrescreve nada. Este caminho não passa pelos portões
-- de picking/conferência (comportamento atual preservado); cancelar
-- por aqui continua devolvendo estoque/promoção pelos triggers
-- existentes (0011/0013), uma única vez.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.orders_operational_legacy_sync()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_to text;
BEGIN
  IF NEW.status = OLD.status
     OR NEW.operational_status <> OLD.operational_status THEN
    RETURN NEW;
  END IF;
  v_to := public.order_ops_from_legacy(NEW.status);
  IF v_to IS NULL THEN RETURN NEW; END IF;
  NEW.operational_status := v_to;
  NEW.ops_version := OLD.ops_version + 1;
  IF v_to = 'confirmed' THEN
    NEW.confirmed_at := coalesce(NEW.confirmed_at, now());
  ELSIF v_to = 'picking' THEN
    NEW.confirmed_at := coalesce(NEW.confirmed_at, now());
    NEW.picking_started_at := coalesce(NEW.picking_started_at, now());
  ELSIF v_to = 'ready' THEN
    NEW.ready_at := coalesce(NEW.ready_at, now());
  ELSIF v_to = 'out_for_delivery' THEN
    NEW.dispatched_at := coalesce(NEW.dispatched_at, now());
  ELSIF v_to = 'delivered' THEN
    NEW.delivered_at := coalesce(NEW.delivered_at, now());
  ELSIF v_to = 'cancelled' THEN
    NEW.cancelled_at := coalesce(NEW.cancelled_at, now());
  END IF;
  PERFORM public.order_ops_insert_event(
    NEW.id, 'order.legacy_status_sync',
    OLD.operational_status, v_to, auth.uid(), NULL,
    jsonb_build_object(
      'legacy_from', OLD.status,
      'legacy_to', NEW.status,
      'fulfillment_type', NEW.fulfillment_type,
      'ops_version', NEW.ops_version));
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.orders_operational_legacy_sync()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS orders_operational_legacy_sync ON public.orders;
CREATE TRIGGER orders_operational_legacy_sync
  BEFORE UPDATE OF status ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.orders_operational_legacy_sync();

-- ---------------------------------------------------------------------------
-- Trava de consistência para escrita direta em operational_status
-- (RPCs e service_role): transição precisa existir na máquina e o
-- legado precisa ser o mapeamento do novo estado. O sync legado acima
-- não passa por aqui (operational_status não está no SET dele) — é o
-- caminho de compatibilidade documentado no cabeçalho.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.orders_operational_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NEW.operational_status = OLD.operational_status THEN
    RETURN NEW;
  END IF;
  IF NOT public.order_ops_transition_ok(
       OLD.operational_status, NEW.operational_status,
       NEW.fulfillment_type) THEN
    RAISE EXCEPTION 'invalid_operational_transition:%->%',
      OLD.operational_status, NEW.operational_status
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status IS DISTINCT FROM
       public.order_ops_legacy_status(NEW.operational_status) THEN
    RAISE EXCEPTION 'operational_legacy_mismatch:%/%',
      NEW.operational_status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.orders_operational_guard()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS orders_operational_guard ON public.orders;
CREATE TRIGGER orders_operational_guard
  BEFORE UPDATE OF operational_status ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.orders_operational_guard();

COMMENT ON FUNCTION public.order_ops_transition_ok(text, text, text) IS
  'Fase 25: máquina operacional de 11 estados; ready->out_for_delivery só delivery, ready->delivered só pickup, entregue/cancelado terminais.';
COMMENT ON FUNCTION public.admin_transition_order(
  uuid, text, integer, text) IS
  'Fase 25: transição operacional admin com expected_version, portões de conferência (picking completo, substituição resolvida, peso aprovado), ready só de packed, cancelamento delegando estoque/promoção aos triggers 0011/0013 e sync do legado.';
COMMENT ON FUNCTION public.admin_update_picking(
  uuid, uuid, integer, numeric, boolean, text, text) IS
  'Fase 25: separa item (quantidade total separada, indisponível, notas internas, EAN opcional conferido) com version por item; só em picking/awaiting_substitution.';
COMMENT ON FUNCTION public.admin_request_substitution(
  uuid, uuid, text, text, numeric, text, text, text) IS
  'Fase 25: abre substituição idempotente de item curto/indisponível respeitando a preferência do cliente; move o pedido para awaiting_substitution; não altera o total.';
COMMENT ON FUNCTION public.admin_decide_substitution(
  uuid, text, text, text, boolean, text) IS
  'Fase 25: decide substituição (approved/rejected/applied/removed) pela preferência do cliente, recalcula price_diff_cents, exige aprovação financeira se diff <> 0 e nunca altera orders.total silenciosamente.';
COMMENT ON FUNCTION public.admin_assign_order(
  uuid, integer, text, uuid, boolean) IS
  'Fase 25: prioridade/responsável (admin) do pedido com expected_version.';
