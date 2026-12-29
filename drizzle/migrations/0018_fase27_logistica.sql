-- Fase 27 — Central de logística, regiões e entregadores (Nexxa).
--
-- Incremental e NÃO destrutiva: nenhum dado existente é apagado. Faz:
--   delivery_settings  ganha delivery_enabled/pickup_enabled e dados
--                      de retirada (endereço/instruções exibidos).
--   delivery_slots     ganha sort_order e grants/policies de INSERT/
--                      DELETE para admin (antes só UPDATE: criar faixa
--                      nova era impossível pelo painel).
--   delivery_zones     trigger anti-sobreposição entre regiões ATIVAS
--                      (sobreposição tornaria taxa/cobertura ambíguas
--                      no place_order, que escolhe uma zona pelo CEP).
--                      A zona semeada na 0002 NÃO é apagada: é dado da
--                      loja, o admin revisa/desativa no painel.
--   delivery_closures  ganha created_at/created_by (auditoria).
--   couriers           cadastro de entregadores. Identidade = conta
--                      auth vinculada (user_id) + active: desativar
--                      revoga o acesso na hora, sem papel novo no enum
--                      app_role e sem dar admin ao entregador.
--   delivery_assignments atribuição pedido->entregador com histórico
--                      (assigned/out_for_delivery/delivered/failed/
--                      cancelled/reassigned), sequência manual de rota,
--                      ocorrência, tentativa frustrada e comprovação.
--                      Uma atribuição ATIVA por pedido (índice parcial).
--   delivery_events    auditoria imutável da logística, sem PII.
--   orders             ganha hash do código de recebimento (só o
--                      SHA-256; o código em claro é gerado no servidor,
--                      mostrado uma vez ao admin e, se o cliente tem
--                      conta, enviado ao centro de notificações dele),
--                      validade e contador de tentativas.
--   RPCs SECURITY DEFINER: escrita só por elas (admin ou entregador
--                      dono da atribuição, checado dentro da RPC).
--                      Entregador NÃO ganha SELECT em orders: a lista
--                      dele é projeção mínima via courier_my_deliveries
--                      (só atribuições dele; sem notas internas/custo).
--
-- Tentativa frustrada: a máquina operacional da 0016 não tem
-- out_for_delivery -> ready, e esta fase NÃO inventa essa transição.
-- O pedido permanece out_for_delivery com a atribuição failed até o
-- admin reatribuir (nova atribuição pode iniciar com o pedido já fora)
-- ou confirmar manualmente com motivo. Limitação registrada no doc.
--
-- Rotas/mapas: sem provedor configurado não há distância, tempo,
-- otimização nem GPS — só sequência manual e link de navegação pelo
-- endereço (core). Rastreamento futuro exige consentimento, janela da
-- entrega e retenção definida antes de qualquer coleta.
--
-- ATENÇÃO AO DEPLOY: migration NÃO aplicada em nenhum ambiente por
-- esta frente. Aplicar somente depois da 0017, em ambiente
-- explicitamente identificado, após backup lógico com restore provado
-- e homologação; produção exige autorização explícita separada e
-- nunca o banco oficial do NexaPDV. Sem a 0018, o painel lê a
-- configuração legada (0002) e a fila mapeada, e atribuição/despacho/
-- confirmação falham com a mensagem da migration — nada simulado.

-- ---------------------------------------------------------------------------
-- Configuração de entrega/retirada.
-- ---------------------------------------------------------------------------
ALTER TABLE public.delivery_settings
  ADD COLUMN IF NOT EXISTS delivery_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS pickup_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS pickup_address text
    CHECK (pickup_address IS NULL OR char_length(pickup_address) <= 300),
  ADD COLUMN IF NOT EXISTS pickup_instructions text
    CHECK (pickup_instructions IS NULL
      OR char_length(pickup_instructions) <= 500);

ALTER TABLE public.delivery_slots
  ADD COLUMN IF NOT EXISTS sort_order integer NOT NULL DEFAULT 0;
GRANT INSERT, DELETE ON public.delivery_slots TO authenticated;
DROP POLICY IF EXISTS "Faixas: admin cria" ON public.delivery_slots;
CREATE POLICY "Faixas: admin cria" ON public.delivery_slots
  FOR INSERT TO authenticated
  WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Faixas: admin apaga" ON public.delivery_slots;
CREATE POLICY "Faixas: admin apaga" ON public.delivery_slots
  FOR DELETE TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));

ALTER TABLE public.delivery_closures
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS created_by uuid
    REFERENCES auth.users(id) ON DELETE SET NULL;

-- Regiões ativas não se sobrepõem: o place_order resolve UMA zona pelo
-- CEP; duas ativas cobrindo o mesmo CEP = taxa/cobertura ambíguas.
CREATE OR REPLACE FUNCTION public.delivery_zones_no_overlap()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NEW.active AND EXISTS (
    SELECT 1 FROM public.delivery_zones z
    WHERE z.id <> NEW.id AND z.active
      AND NEW.cep_start <= z.cep_end AND z.cep_start <= NEW.cep_end
  ) THEN
    RAISE EXCEPTION 'delivery_zone_overlap'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.delivery_zones_no_overlap()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS delivery_zones_overlap_guard ON public.delivery_zones;
CREATE TRIGGER delivery_zones_overlap_guard
  BEFORE INSERT OR UPDATE OF cep_start, cep_end, active
  ON public.delivery_zones
  FOR EACH ROW EXECUTE FUNCTION public.delivery_zones_no_overlap();

-- ---------------------------------------------------------------------------
-- Entregadores e atribuições.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.couriers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Conta de login do entregador (criada em /conta). NULL = pré-cadastro
  -- nominal sem acesso à área do entregador.
  user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL,
  display_name text NOT NULL
    CHECK (char_length(trim(display_name)) BETWEEN 2 AND 120),
  phone text CHECK (phone IS NULL OR char_length(phone) <= 30),
  vehicle text CHECK (vehicle IS NULL OR char_length(vehicle) <= 80),
  active boolean NOT NULL DEFAULT true,
  available boolean NOT NULL DEFAULT true,
  notes text CHECK (notes IS NULL OR char_length(notes) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS couriers_user_id_key
  ON public.couriers (user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS couriers_active_idx
  ON public.couriers (active, available, display_name);

CREATE TABLE IF NOT EXISTS public.delivery_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  courier_id uuid NOT NULL REFERENCES public.couriers(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'assigned'
    CHECK (status IN ('assigned', 'out_for_delivery', 'delivered',
                      'failed', 'cancelled', 'reassigned')),
  route_sequence integer CHECK (route_sequence IS NULL
    OR route_sequence BETWEEN 1 AND 999),
  assigned_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  delivered_at timestamptz,
  failed_at timestamptz,
  occurrence text CHECK (occurrence IS NULL
    OR char_length(occurrence) <= 500),
  failure_reason text CHECK (failure_reason IS NULL
    OR char_length(failure_reason) <= 500),
  proof_method text CHECK (proof_method IS NULL
    OR proof_method IN ('code', 'manual_override')),
  receiver_name text CHECK (receiver_name IS NULL
    OR char_length(receiver_name) <= 120),
  confirm_idempotency_key text
    CHECK (confirm_idempotency_key IS NULL
      OR char_length(confirm_idempotency_key) BETWEEN 8 AND 120),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- Uma atribuição ativa por pedido: reatribuir encerra a anterior.
CREATE UNIQUE INDEX IF NOT EXISTS delivery_assignments_active_order_key
  ON public.delivery_assignments (order_id)
  WHERE status IN ('assigned', 'out_for_delivery');
CREATE INDEX IF NOT EXISTS delivery_assignments_courier_idx
  ON public.delivery_assignments (courier_id, status, route_sequence);
CREATE INDEX IF NOT EXISTS delivery_assignments_order_idx
  ON public.delivery_assignments (order_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.delivery_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  assignment_id uuid REFERENCES public.delivery_assignments(id)
    ON DELETE RESTRICT,
  courier_id uuid REFERENCES public.couriers(id) ON DELETE SET NULL,
  actor_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  event_type text NOT NULL
    CHECK (event_type ~ '^[a-z0-9][a-z0-9_.-]{0,119}$'),
  occurrence text CHECK (occurrence IS NULL
    OR char_length(occurrence) <= 500),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(metadata) = 'object'
      AND NOT (metadata ?| ARRAY[
        'notes', 'internal_notes', 'customer_name', 'customer_phone',
        'customer_email', 'delivery_address', 'delivery_instructions',
        'proof_code', 'receiver_name'])),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS delivery_events_order_idx
  ON public.delivery_events (order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS delivery_events_courier_idx
  ON public.delivery_events (courier_id, created_at DESC)
  WHERE courier_id IS NOT NULL;

-- Código de recebimento: só hash, validade e tentativas no pedido.
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS delivery_proof_code_hash text
    CHECK (delivery_proof_code_hash IS NULL
      OR delivery_proof_code_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN IF NOT EXISTS delivery_proof_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS delivery_proof_attempts integer
    NOT NULL DEFAULT 0 CHECK (delivery_proof_attempts >= 0),
  ADD COLUMN IF NOT EXISTS delivery_proof_generated_at timestamptz;
REVOKE UPDATE (delivery_proof_code_hash, delivery_proof_expires_at,
               delivery_proof_attempts, delivery_proof_generated_at)
  ON public.orders FROM PUBLIC, anon, authenticated;

-- RLS: leitura admin (tudo) e entregador (só o próprio registro e as
-- próprias atribuições/eventos). Escrita só via RPC abaixo.
REVOKE ALL ON public.couriers, public.delivery_assignments,
  public.delivery_events FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.couriers, public.delivery_assignments,
  public.delivery_events TO authenticated;
GRANT ALL ON public.couriers, public.delivery_assignments
  TO service_role;
GRANT SELECT, INSERT ON public.delivery_events TO service_role;
ALTER TABLE public.couriers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delivery_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delivery_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Entregadores: admin lê" ON public.couriers;
CREATE POLICY "Entregadores: admin lê" ON public.couriers
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Entregadores: lê o próprio" ON public.couriers;
CREATE POLICY "Entregadores: lê o próprio" ON public.couriers
  FOR SELECT TO authenticated
  USING (user_id = (select auth.uid()));

DROP POLICY IF EXISTS "Atribuições: admin lê" ON public.delivery_assignments;
CREATE POLICY "Atribuições: admin lê" ON public.delivery_assignments
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Atribuições: entregador lê as próprias"
  ON public.delivery_assignments;
CREATE POLICY "Atribuições: entregador lê as próprias"
  ON public.delivery_assignments
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.couriers c
    WHERE c.id = courier_id AND c.user_id = (select auth.uid())));

DROP POLICY IF EXISTS "Eventos logística: admin lê" ON public.delivery_events;
CREATE POLICY "Eventos logística: admin lê" ON public.delivery_events
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Eventos logística: entregador lê os próprios"
  ON public.delivery_events;
CREATE POLICY "Eventos logística: entregador lê os próprios"
  ON public.delivery_events
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.couriers c
    WHERE c.id = courier_id AND c.user_id = (select auth.uid())));

CREATE OR REPLACE FUNCTION public.delivery_events_immutable()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  RAISE EXCEPTION 'delivery_events_immutable'
    USING ERRCODE = 'check_violation';
END $$;
REVOKE ALL ON FUNCTION public.delivery_events_immutable()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS delivery_events_immutable_guard
  ON public.delivery_events;
CREATE TRIGGER delivery_events_immutable_guard
  BEFORE UPDATE OR DELETE ON public.delivery_events
  FOR EACH ROW EXECUTE FUNCTION public.delivery_events_immutable();

DROP TRIGGER IF EXISTS couriers_updated_at ON public.couriers;
CREATE TRIGGER couriers_updated_at BEFORE UPDATE ON public.couriers
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
DROP TRIGGER IF EXISTS delivery_assignments_updated_at
  ON public.delivery_assignments;
CREATE TRIGGER delivery_assignments_updated_at
  BEFORE UPDATE ON public.delivery_assignments
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Helpers internos.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.current_courier_id()
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT id FROM public.couriers
  WHERE user_id = auth.uid() AND active
  LIMIT 1
$$;
REVOKE ALL ON FUNCTION public.current_courier_id() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.current_courier_id()
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.delivery_insert_event(
  _order_id uuid, _assignment_id uuid, _courier_id uuid,
  _event_type text, _occurrence text DEFAULT NULL,
  _metadata jsonb DEFAULT '{}'::jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid; v_metadata jsonb;
BEGIN
  v_metadata := coalesce(_metadata, '{}'::jsonb)
    - ARRAY['notes', 'internal_notes', 'customer_name', 'customer_phone',
            'customer_email', 'delivery_address', 'delivery_instructions',
            'proof_code', 'receiver_name'];
  IF jsonb_typeof(v_metadata) <> 'object' THEN
    v_metadata := '{}'::jsonb;
  END IF;
  INSERT INTO public.delivery_events (
    order_id, assignment_id, courier_id, actor_id, event_type,
    occurrence, metadata)
  VALUES (_order_id, _assignment_id, _courier_id, auth.uid(), _event_type,
          nullif(trim(coalesce(_occurrence, '')), ''), v_metadata)
  RETURNING id INTO v_id;
  -- Espelho no histórico operacional (0016), sem PII.
  PERFORM public.order_ops_insert_event(
    _order_id, 'delivery.' || _event_type, NULL, NULL, auth.uid(),
    NULL, jsonb_build_object('assignment_id', _assignment_id,
                             'courier_id', _courier_id));
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.delivery_insert_event(
  uuid, uuid, uuid, text, text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

-- Pedido cancelado encerra atribuição ativa (sem apagar histórico).
CREATE OR REPLACE FUNCTION public.delivery_cancel_assignment_on_order_cancel()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_assignment public.delivery_assignments;
BEGIN
  IF NEW.operational_status = 'cancelled'
     AND OLD.operational_status IS DISTINCT FROM 'cancelled' THEN
    UPDATE public.delivery_assignments
    SET status = 'cancelled', version = version + 1
    WHERE order_id = NEW.id AND status IN ('assigned', 'out_for_delivery')
    RETURNING * INTO v_assignment;
    IF v_assignment.id IS NOT NULL THEN
      PERFORM public.delivery_insert_event(
        NEW.id, v_assignment.id, v_assignment.courier_id,
        'assignment_cancelled', 'Pedido cancelado.');
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.delivery_cancel_assignment_on_order_cancel()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS orders_delivery_cancel_guard ON public.orders;
CREATE TRIGGER orders_delivery_cancel_guard
  AFTER UPDATE OF operational_status ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.delivery_cancel_assignment_on_order_cancel();

-- ---------------------------------------------------------------------------
-- RPCs admin.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_upsert_courier(
  _id uuid, _display_name text, _phone text, _user_id uuid,
  _vehicle text, _active boolean, _available boolean, _notes text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_row public.couriers;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF _user_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.profiles WHERE id = _user_id) THEN
    RAISE EXCEPTION 'courier_user_not_found' USING ERRCODE = 'check_violation';
  END IF;
  IF _id IS NULL THEN
    INSERT INTO public.couriers (
      display_name, phone, user_id, vehicle, active, available, notes)
    VALUES (trim(_display_name), nullif(trim(coalesce(_phone, '')), ''),
            _user_id, nullif(trim(coalesce(_vehicle, '')), ''),
            coalesce(_active, true), coalesce(_available, true),
            nullif(trim(coalesce(_notes, '')), ''))
    RETURNING * INTO v_row;
  ELSE
    UPDATE public.couriers SET
      display_name = trim(_display_name),
      phone = nullif(trim(coalesce(_phone, '')), ''),
      user_id = _user_id,
      vehicle = nullif(trim(coalesce(_vehicle, '')), ''),
      active = coalesce(_active, active),
      available = coalesce(_available, available),
      notes = nullif(trim(coalesce(_notes, '')), '')
    WHERE id = _id
    RETURNING * INTO v_row;
    IF v_row.id IS NULL THEN
      RAISE EXCEPTION 'courier_not_found' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN to_jsonb(v_row);
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'courier_user_already_linked'
    USING ERRCODE = 'check_violation';
END $$;
REVOKE ALL ON FUNCTION public.admin_upsert_courier(
  uuid, text, text, uuid, text, boolean, boolean, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_upsert_courier(
  uuid, text, text, uuid, text, boolean, boolean, text)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.admin_assign_delivery(
  _order_id uuid, _courier_id uuid, _route_sequence integer,
  _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_order public.orders;
  v_courier public.couriers;
  v_current public.delivery_assignments;
  v_new public.delivery_assignments;
  v_sequence integer;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO v_order FROM public.orders WHERE id = _order_id FOR UPDATE;
  IF v_order.id IS NULL THEN
    RAISE EXCEPTION 'order_not_found' USING ERRCODE = 'check_violation';
  END IF;
  IF v_order.fulfillment_type <> 'delivery' THEN
    RAISE EXCEPTION 'order_not_delivery' USING ERRCODE = 'check_violation';
  END IF;
  IF v_order.operational_status NOT IN
       ('packed', 'ready', 'out_for_delivery') THEN
    RAISE EXCEPTION 'order_not_ready_for_assignment'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO v_courier FROM public.couriers WHERE id = _courier_id;
  IF v_courier.id IS NULL OR NOT v_courier.active THEN
    RAISE EXCEPTION 'courier_inactive' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT v_courier.available THEN
    RAISE EXCEPTION 'courier_unavailable' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO v_current FROM public.delivery_assignments
  WHERE order_id = _order_id AND status IN ('assigned', 'out_for_delivery')
  FOR UPDATE;
  IF v_current.id IS NOT NULL AND v_current.courier_id = _courier_id THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
                              'assignment', to_jsonb(v_current));
  END IF;
  IF v_current.id IS NOT NULL AND v_current.status = 'out_for_delivery' THEN
    RAISE EXCEPTION 'courier_already_out' USING ERRCODE = 'check_violation';
  END IF;
  IF v_current.id IS NOT NULL THEN
    UPDATE public.delivery_assignments
    SET status = 'reassigned', version = version + 1
    WHERE id = v_current.id;
    PERFORM public.delivery_insert_event(
      _order_id, v_current.id, v_current.courier_id, 'reassigned',
      _reason);
  END IF;
  v_sequence := coalesce(_route_sequence, (
    SELECT coalesce(max(route_sequence), 0) + 1
    FROM public.delivery_assignments a
    JOIN public.orders o ON o.id = a.order_id
    WHERE a.courier_id = _courier_id
      AND a.status IN ('assigned', 'out_for_delivery')
      AND o.delivery_date = v_order.delivery_date));
  INSERT INTO public.delivery_assignments (
    order_id, courier_id, route_sequence, assigned_by)
  VALUES (_order_id, _courier_id, v_sequence, auth.uid())
  RETURNING * INTO v_new;
  PERFORM public.delivery_insert_event(
    _order_id, v_new.id, _courier_id, 'assigned', _reason,
    jsonb_build_object('route_sequence', v_sequence));
  RETURN jsonb_build_object('ok', true, 'duplicate', false,
                            'assignment', to_jsonb(v_new));
END $$;
REVOKE ALL ON FUNCTION public.admin_assign_delivery(uuid, uuid, integer, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_assign_delivery(uuid, uuid, integer, text)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.admin_unassign_delivery(
  _assignment_id uuid, _reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_row public.delivery_assignments;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF nullif(trim(coalesce(_reason, '')), '') IS NULL THEN
    RAISE EXCEPTION 'reason_required' USING ERRCODE = 'check_violation';
  END IF;
  UPDATE public.delivery_assignments
  SET status = 'cancelled', occurrence = trim(_reason),
      version = version + 1
  WHERE id = _assignment_id AND status = 'assigned'
  RETURNING * INTO v_row;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'assignment_not_unassignable'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM public.delivery_insert_event(
    v_row.order_id, v_row.id, v_row.courier_id, 'unassigned', _reason);
  RETURN jsonb_build_object('ok', true, 'assignment', to_jsonb(v_row));
END $$;
REVOKE ALL ON FUNCTION public.admin_unassign_delivery(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_unassign_delivery(uuid, text)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.admin_reorder_route(
  _courier_id uuid, _assignment_ids uuid[])
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_count integer;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT count(*) INTO v_count FROM public.delivery_assignments
  WHERE id = ANY (_assignment_ids) AND courier_id = _courier_id
    AND status IN ('assigned', 'out_for_delivery');
  IF v_count <> coalesce(array_length(_assignment_ids, 1), 0) THEN
    RAISE EXCEPTION 'route_assignment_mismatch'
      USING ERRCODE = 'check_violation';
  END IF;
  UPDATE public.delivery_assignments a
  SET route_sequence = pos.ordinality, version = version + 1
  FROM unnest(_assignment_ids) WITH ORDINALITY AS pos(id, ordinality)
  WHERE a.id = pos.id;
  RETURN jsonb_build_object('ok', true, 'count', v_count);
END $$;
REVOKE ALL ON FUNCTION public.admin_reorder_route(uuid, uuid[])
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_reorder_route(uuid, uuid[])
  TO authenticated, service_role;

-- Grava só o HASH do código gerado no servidor. O código em claro não
-- passa por esta RPC (nem por log de parâmetros): quem chama mostra o
-- código uma vez ao admin e, se o cliente tem conta, insere a
-- notificação destinada a ele pelo centro de notificações.
CREATE OR REPLACE FUNCTION public.admin_set_delivery_proof_code(
  _order_id uuid, _code_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_order public.orders;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF _code_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid_proof_code' USING ERRCODE = 'check_violation';
  END IF;
  UPDATE public.orders SET
    delivery_proof_code_hash = _code_hash,
    delivery_proof_expires_at = now() + interval '7 days',
    delivery_proof_attempts = 0,
    delivery_proof_generated_at = now()
  WHERE id = _order_id AND fulfillment_type = 'delivery'
    AND operational_status NOT IN ('delivered', 'cancelled')
  RETURNING * INTO v_order;
  IF v_order.id IS NULL THEN
    RAISE EXCEPTION 'order_not_found' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM public.delivery_insert_event(
    _order_id, NULL, NULL, 'proof_code_generated', NULL);
  RETURN jsonb_build_object('ok', true,
    'expires_at', v_order.delivery_proof_expires_at,
    'customer_user_id', v_order.user_id,
    'order_number', v_order.order_number);
END $$;
REVOKE ALL ON FUNCTION public.admin_set_delivery_proof_code(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_set_delivery_proof_code(uuid, text)
  TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- RPCs do entregador (só as próprias atribuições).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.courier_my_deliveries()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_courier uuid; v_result jsonb;
BEGIN
  v_courier := public.current_courier_id();
  IF v_courier IS NULL THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT coalesce(jsonb_agg(row ORDER BY
           row->>'delivery_date', row->>'delivery_slot',
           (row->>'route_sequence')::integer NULLS LAST), '[]'::jsonb)
  INTO v_result
  FROM (
    SELECT jsonb_build_object(
      'assignment_id', a.id,
      'assignment_status', a.status,
      'route_sequence', a.route_sequence,
      'order_id', o.id,
      'order_number', o.order_number,
      'operational_status', o.operational_status,
      'customer_name', o.customer_name,
      'customer_phone', o.customer_phone,
      'delivery_address', o.delivery_address,
      'delivery_cep', o.delivery_cep,
      'delivery_instructions', o.delivery_instructions,
      'delivery_date', o.delivery_date,
      'delivery_slot', o.delivery_slot,
      'payment_method', o.payment_method,
      'total', o.total,
      'items', coalesce((
        SELECT jsonb_agg(jsonb_build_object(
                 'product_name', i.product_name,
                 'quantity', i.quantity,
                 'product_unit', i.product_unit)
               ORDER BY i.product_name)
        FROM public.order_items i WHERE i.order_id = o.id), '[]'::jsonb)
    ) AS row
    FROM public.delivery_assignments a
    JOIN public.orders o ON o.id = a.order_id
    WHERE a.courier_id = v_courier
      AND a.status IN ('assigned', 'out_for_delivery')
  ) s;
  RETURN jsonb_build_object('courier_id', v_courier, 'deliveries', v_result);
END $$;
REVOKE ALL ON FUNCTION public.courier_my_deliveries() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.courier_my_deliveries()
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.courier_start_delivery(
  _assignment_id uuid, _idempotency_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_courier uuid;
  v_assignment public.delivery_assignments;
  v_order public.orders;
BEGIN
  v_courier := public.current_courier_id();
  IF v_courier IS NULL THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO v_assignment FROM public.delivery_assignments
  WHERE id = _assignment_id AND courier_id = v_courier FOR UPDATE;
  IF v_assignment.id IS NULL THEN
    RAISE EXCEPTION 'assignment_not_found' USING ERRCODE = 'check_violation';
  END IF;
  IF v_assignment.status = 'out_for_delivery' THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true);
  END IF;
  IF v_assignment.status <> 'assigned' THEN
    RAISE EXCEPTION 'assignment_not_startable'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO v_order FROM public.orders
  WHERE id = v_assignment.order_id FOR UPDATE;
  -- ready = primeira saída; out_for_delivery = nova tentativa após
  -- frustrada/reatribuição (máquina da 0016 não volta para ready).
  IF v_order.operational_status NOT IN ('ready', 'out_for_delivery') THEN
    RAISE EXCEPTION 'order_not_ready' USING ERRCODE = 'check_violation';
  END IF;
  UPDATE public.delivery_assignments
  SET status = 'out_for_delivery', started_at = coalesce(started_at, now()),
      version = version + 1
  WHERE id = _assignment_id;
  UPDATE public.orders SET
    operational_status = 'out_for_delivery',
    status = 'out_for_delivery',
    dispatched_at = coalesce(dispatched_at, now()),
    ops_version = ops_version + 1
  WHERE id = v_order.id;
  PERFORM public.delivery_insert_event(
    v_order.id, _assignment_id, v_courier, 'started', NULL,
    jsonb_build_object('idempotency_key', _idempotency_key));
  RETURN jsonb_build_object('ok', true, 'duplicate', false);
END $$;
REVOKE ALL ON FUNCTION public.courier_start_delivery(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.courier_start_delivery(uuid, text)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.courier_report_occurrence(
  _assignment_id uuid, _occurrence text, _failed boolean,
  _idempotency_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_courier uuid; v_assignment public.delivery_assignments;
BEGIN
  v_courier := public.current_courier_id();
  IF v_courier IS NULL THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF nullif(trim(coalesce(_occurrence, '')), '') IS NULL THEN
    RAISE EXCEPTION 'occurrence_required' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO v_assignment FROM public.delivery_assignments
  WHERE id = _assignment_id AND courier_id = v_courier FOR UPDATE;
  IF v_assignment.id IS NULL THEN
    RAISE EXCEPTION 'assignment_not_found' USING ERRCODE = 'check_violation';
  END IF;
  IF _failed THEN
    IF v_assignment.status = 'failed' THEN
      RETURN jsonb_build_object('ok', true, 'duplicate', true);
    END IF;
    IF v_assignment.status <> 'out_for_delivery' THEN
      RAISE EXCEPTION 'assignment_not_out' USING ERRCODE = 'check_violation';
    END IF;
    UPDATE public.delivery_assignments SET
      status = 'failed', failed_at = now(),
      failure_reason = trim(_occurrence), occurrence = trim(_occurrence),
      version = version + 1
    WHERE id = _assignment_id;
    PERFORM public.delivery_insert_event(
      v_assignment.order_id, _assignment_id, v_courier, 'failed',
      _occurrence,
      jsonb_build_object('idempotency_key', _idempotency_key));
  ELSE
    IF v_assignment.status NOT IN ('assigned', 'out_for_delivery') THEN
      RAISE EXCEPTION 'assignment_closed' USING ERRCODE = 'check_violation';
    END IF;
    UPDATE public.delivery_assignments
    SET occurrence = trim(_occurrence), version = version + 1
    WHERE id = _assignment_id;
    PERFORM public.delivery_insert_event(
      v_assignment.order_id, _assignment_id, v_courier, 'occurrence',
      _occurrence,
      jsonb_build_object('idempotency_key', _idempotency_key));
  END IF;
  RETURN jsonb_build_object('ok', true, 'duplicate', false);
END $$;
REVOKE ALL ON FUNCTION public.courier_report_occurrence(
  uuid, text, boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.courier_report_occurrence(
  uuid, text, boolean, text) TO authenticated, service_role;

-- Confirmação com código: código errado NÃO levanta exceção (o contador
-- de tentativas precisa persistir); retorna ok=false com o motivo.
CREATE OR REPLACE FUNCTION public.courier_confirm_delivery(
  _assignment_id uuid, _code_hash text, _receiver_name text,
  _occurrence text, _idempotency_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_courier uuid;
  v_assignment public.delivery_assignments;
  v_order public.orders;
BEGIN
  v_courier := public.current_courier_id();
  IF v_courier IS NULL THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO v_assignment FROM public.delivery_assignments
  WHERE id = _assignment_id AND courier_id = v_courier FOR UPDATE;
  IF v_assignment.id IS NULL THEN
    RAISE EXCEPTION 'assignment_not_found' USING ERRCODE = 'check_violation';
  END IF;
  IF v_assignment.status = 'delivered' THEN
    IF v_assignment.confirm_idempotency_key = _idempotency_key THEN
      RETURN jsonb_build_object('ok', true, 'duplicate', true);
    END IF;
    RETURN jsonb_build_object('ok', false, 'error', 'already_delivered');
  END IF;
  IF v_assignment.status <> 'out_for_delivery' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'assignment_not_out');
  END IF;
  SELECT * INTO v_order FROM public.orders
  WHERE id = v_assignment.order_id FOR UPDATE;
  IF v_order.delivery_proof_code_hash IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'proof_code_not_set');
  END IF;
  IF v_order.delivery_proof_expires_at IS NOT NULL
     AND v_order.delivery_proof_expires_at < now() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'proof_code_expired');
  END IF;
  IF v_order.delivery_proof_attempts >= 5 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'proof_code_locked');
  END IF;
  IF _code_hash IS DISTINCT FROM v_order.delivery_proof_code_hash THEN
    UPDATE public.orders
    SET delivery_proof_attempts = delivery_proof_attempts + 1
    WHERE id = v_order.id;
    PERFORM public.delivery_insert_event(
      v_order.id, _assignment_id, v_courier, 'proof_code_rejected', NULL);
    RETURN jsonb_build_object('ok', false, 'error', 'proof_code_invalid',
      'attempts', v_order.delivery_proof_attempts + 1);
  END IF;
  UPDATE public.delivery_assignments SET
    status = 'delivered', delivered_at = now(),
    proof_method = 'code',
    receiver_name = nullif(trim(coalesce(_receiver_name, '')), ''),
    occurrence = coalesce(nullif(trim(coalesce(_occurrence, '')), ''),
                          occurrence),
    confirm_idempotency_key = _idempotency_key,
    version = version + 1
  WHERE id = _assignment_id;
  UPDATE public.orders SET
    operational_status = 'delivered', status = 'delivered',
    delivered_at = coalesce(delivered_at, now()),
    ops_version = ops_version + 1
  WHERE id = v_order.id;
  PERFORM public.delivery_insert_event(
    v_order.id, _assignment_id, v_courier, 'delivered', _occurrence,
    jsonb_build_object('proof_method', 'code'));
  RETURN jsonb_build_object('ok', true, 'duplicate', false);
END $$;
REVOKE ALL ON FUNCTION public.courier_confirm_delivery(
  uuid, text, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.courier_confirm_delivery(
  uuid, text, text, text, text) TO authenticated, service_role;

-- Confirmação manual do admin (ex.: cliente sem código): motivo
-- obrigatório, método registrado, nunca silenciosa.
CREATE OR REPLACE FUNCTION public.admin_confirm_delivery_manual(
  _assignment_id uuid, _receiver_name text, _reason text,
  _idempotency_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_assignment public.delivery_assignments;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF nullif(trim(coalesce(_reason, '')), '') IS NULL THEN
    RAISE EXCEPTION 'reason_required' USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO v_assignment FROM public.delivery_assignments
  WHERE id = _assignment_id FOR UPDATE;
  IF v_assignment.id IS NULL THEN
    RAISE EXCEPTION 'assignment_not_found' USING ERRCODE = 'check_violation';
  END IF;
  IF v_assignment.status = 'delivered' THEN
    IF v_assignment.confirm_idempotency_key = _idempotency_key THEN
      RETURN jsonb_build_object('ok', true, 'duplicate', true);
    END IF;
    RETURN jsonb_build_object('ok', false, 'error', 'already_delivered');
  END IF;
  IF v_assignment.status <> 'out_for_delivery' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'assignment_not_out');
  END IF;
  UPDATE public.delivery_assignments SET
    status = 'delivered', delivered_at = now(),
    proof_method = 'manual_override',
    receiver_name = nullif(trim(coalesce(_receiver_name, '')), ''),
    occurrence = trim(_reason),
    confirm_idempotency_key = _idempotency_key,
    version = version + 1
  WHERE id = _assignment_id;
  UPDATE public.orders SET
    operational_status = 'delivered', status = 'delivered',
    delivered_at = coalesce(delivered_at, now()),
    ops_version = ops_version + 1
  WHERE id = v_assignment.order_id;
  PERFORM public.delivery_insert_event(
    v_assignment.order_id, _assignment_id, v_assignment.courier_id,
    'delivered_manual_override', _reason,
    jsonb_build_object('proof_method', 'manual_override'));
  RETURN jsonb_build_object('ok', true, 'duplicate', false);
END $$;
REVOKE ALL ON FUNCTION public.admin_confirm_delivery_manual(
  uuid, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_confirm_delivery_manual(
  uuid, text, text, text) TO authenticated, service_role;

COMMENT ON TABLE public.couriers IS
  'Fase 27: entregadores; user_id vincula a conta de login, active=false revoga acesso. Sem papel admin.';
COMMENT ON TABLE public.delivery_assignments IS
  'Fase 27: atribuição pedido->entregador com histórico, sequência manual e comprovação (código/manual). Uma ativa por pedido.';
COMMENT ON TABLE public.delivery_events IS
  'Fase 27: auditoria imutável de logística, sem PII nem código de recebimento.';
