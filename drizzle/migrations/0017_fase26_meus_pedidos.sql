-- Fase 26 — Meus Pedidos (Nexxa): acompanhamento e ações do cliente.
--
-- Incremental e NÃO destrutiva: nenhum dado existente é apagado, o
-- status legado (orders.status) e o operacional (0016) continuam como
-- estão. Cria/estende:
--   orders.guest_token_expires_at / guest_token_revoked_at
--                     o token do visitante da 0014 (só SHA-256 gravado)
--                     ganha validade (90 dias) e revogação. Tokens já
--                     emitidos ganham 90 dias a partir desta migration
--                     (link antigo não morre sem aviso); token novo
--                     nasce com validade por trigger, sem mudar o
--                     place_order_checkout. guest_order_lookup (0014)
--                     passa a recusar token expirado/revogado.
--   order_reviews     avaliação pós-entrega, UMA por pedido
--                     (rating 1–5, comentário opcional, janela de
--                     90 dias após a entrega quando delivered_at é
--                     conhecido). Privada: cliente lê a própria,
--                     admin lê todas; não é vitrine pública.
--   order_cancellation_requests
--                     solicitação de cancelamento do cliente
--                     (autenticado ou visitante pelo token).
--   order_customer_info_requests
--                     informação/confirmação que a LOJA pede ao
--                     cliente (endereço, telefone, horário, peso…)
--                     e a resposta dele. Sem isto "confirmar info
--                     solicitada" não tinha onde morar.
--   notifications     centro existente (0001) ganha order_id,
--                     dedupe_key e eventos de pedido novos. Só
--                     in_app: NENHUM WhatsApp/e-mail/push é enviado
--                     por esta fase (channel continua existindo na
--                     tabela, mas nenhum produtor daqui o usa).
-- e as RPCs do cliente (SECURITY DEFINER, dono verificado dentro):
--   my_orders_list / my_orders_get          próprios, com timeline
--                     sanitizada (sem notas internas, sem ator, sem
--                     motivo interno, sem hash de token).
--   my_orders_decide_substitution           aprovar (substituto ou
--                     remoção) / recusar substituição pendente.
--   my_orders_request_cancellation          solicitar cancelamento.
--   my_orders_review_order                  avaliar pós-entrega (1x).
--   my_orders_respond_info_request          confirmar/corrigir info.
--   my_orders_revoke_guest_token / my_orders_rotate_guest_token
--   guest_my_order_*                        as mesmas ações do
--                     visitante, SÓ service_role e pelo HASH do
--                     token (o servidor hasheia; padrão da 0014).
--   admin_request_order_info / admin_cancel_order_info_request /
--   admin_decide_cancellation_request       lado da loja das duas
--                     filas novas (has_role(admin) dentro).
--
-- ATENÇÃO AO DEPLOY: migration NÃO aplicada em nenhum ambiente por
-- esta frente. Aplicar somente em ambiente explicitamente
-- identificado, após backup lógico com restore provado e homologação
-- (regra do projeto, mesma da 0008–0016); produção exige autorização
-- explícita separada e nunca o banco oficial do NexaPDV. ORDEM:
-- depois da 0016 (Fase 25) — usa operational_status/order_events/
-- order_substitutions (0016), guest_token_hash (0014) e
-- payment_transactions (0015). Sem a 0017, o servidor cai no fallback
-- honesto: lista/detalhe do cliente logado leem orders/order_items
-- sob a RLS existente (0002) e o visitante usa guest_order_lookup
-- (0014); ações novas retornam indisponível, nada é simulado.
--
-- Decisões desta fase:
--   * Acesso indevido é indistinguível de inexistente: pedido de
--     outro cliente, substituição de outro pedido e token
--     inválido/expirado/revogado devolvem o mesmo "não encontrado"
--     (order_not_found / guest_link_invalid / NULL no lookup). O
--     cliente autenticado nunca informa user_id: é sempre auth.uid().
--     O visitante nunca chama RPC direto (anon sem EXECUTE): o token
--     em claro só passa pelo servidor, que hasheia e limita taxa.
--   * Timeline é projeção sanitizada de order_events (0016):
--     whitelist de tipos, metadata só com chaves seguras e NUNCA
--     reason/actor_id. order_events continua leitura só admin —
--     cliente não lê a tabela direto, só esta projeção. Notas
--     internas (order_internal_notes, picking.notes,
--     orders.internal_notes legado) nunca entram em lista/detalhe/
--     timeline/notificação. assigned_to/checked_by/packed_by/
--     priority/ops_version/guest_token_hash também não saem daqui.
--     (Residual conhecido, fora do escopo: orders continua com
--     SELECT de tabela p/ authenticated da 0002/0016 — esconder
--     coluna quebraria o select * do painel; a UI do cliente deve
--     usar estas RPCs, não select direto em orders.)
--   * Substituição: aprovar congela o price_diff_cents que o
--     cliente VIU (não recalcula do catálogo); aplicar continua
--     sendo admin_decide_substitution (0016), que já exige nova
--     aprovação se o diff mudar e aprovação financeira se diff <> 0.
--     orders.total nunca muda aqui. Recusar é final para AQUELA
--     proposta (status rejected da 0016): a loja propõe outra ou a
--     remoção — aprovar a remoção é decisão separada
--     (approved_action='removal'), oferecida na mesma tela.
--   * Cancelamento é SOLICITAÇÃO registrada, com desfecho honesto:
--       received/awaiting_payment/confirmed e sem pagamento online
--         capturado -> aprovada na hora e pedido cancelado na mesma
--         transação (estoque/promoção devolvidos pelos triggers
--         0011/0013, uma única vez, como na 0016);
--       picking/awaiting_substitution, ou pagamento capturado
--         (estorno é fluxo financeiro da Fase 24) -> fica pending
--         p/ a loja decidir (admin_decide_cancellation_request);
--       checked/packed/ready/out_for_delivery/delivered/cancelled
--         -> recusado (cancellation_not_allowed), nada é gravado.
--     Uma solicitação aberta por pedido; repetir devolve a mesma.
--   * Avaliação: só delivered, uma por pedido (unique), replay da
--     mesma idempotency_key devolve a existente, segunda avaliação
--     com outra chave é already_reviewed. Comentário não entra em
--     order_events.metadata (pode conter PII digitada pelo cliente).
--   * Info solicitada: uma pendente por pedido+tipo; responder é
--     confirmar (confirmed=true) ou corrigir (confirmed=false +
--     texto). Resposta não altera endereço/telefone do pedido
--     sozinha — quem aplica a correção é a loja, auditado. Pedido
--     vencido (expires_at) não aceita resposta.
--   * Notificações: produtor é trigger/RPC daqui, sempre
--     channel='in_app' e delivery_status='sent' (entregue no centro
--     na hora; 'pending' fingiria fila de envio que não existe).
--     Visitante (user_id NULL) não tem centro: acompanha pela
--     timeline do link. Marcos de status respeitam
--     notification_preferences (0001) quando há linha; eventos
--     acionáveis (substituição/info/cancelamento) sempre entram no
--     centro — são o cliente precisando agir, não marketing.
--     dedupe_key única por usuário: replay/retry não duplica aviso.
--   * Idempotência: toda ação aceita _idempotency_key (8–200) e é
--     segura repetir — mesmo estado final devolve duplicate=true;
--     estado final DIFERENTE é erro explícito, nunca sobrescreve
--     decisão já tomada (nem do cliente, nem da loja).

-- ---------------------------------------------------------------------------
-- Token do visitante: validade + revogação (estende a 0014).
-- ---------------------------------------------------------------------------
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS guest_token_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS guest_token_revoked_at timestamptz;

DO $$ BEGIN
  ALTER TABLE public.orders ADD CONSTRAINT orders_guest_token_expiry_shape
    CHECK ((guest_token_expires_at IS NULL
            AND guest_token_revoked_at IS NULL)
           OR guest_token_hash IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Link já emitido não morre na migration: 90 dias de graça a partir
-- de agora. Token emitido depois nasce com 90 dias pelo trigger.
UPDATE public.orders
SET guest_token_expires_at = now() + interval '90 days'
WHERE guest_token_hash IS NOT NULL
  AND guest_token_expires_at IS NULL
  AND guest_token_revoked_at IS NULL;

-- place_order_checkout (0014) grava o hash num UPDATE depois do
-- INSERT: o trigger cobre os dois caminhos sem tocar naquela RPC.
-- Rotação grava expires_at explícito no mesmo UPDATE e é respeitada.
CREATE OR REPLACE FUNCTION public.orders_guest_token_expiry_default()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NEW.guest_token_hash IS NOT NULL
     AND NEW.guest_token_expires_at IS NULL
     AND NEW.guest_token_revoked_at IS NULL THEN
    NEW.guest_token_expires_at := now() + interval '90 days';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.orders_guest_token_expiry_default()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS orders_guest_token_expiry_default
  ON public.orders;
CREATE TRIGGER orders_guest_token_expiry_default
  BEFORE INSERT OR UPDATE OF guest_token_hash ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.orders_guest_token_expiry_default();

-- Hash/validade/revogação não são editáveis direto pela API: só RPC.
REVOKE UPDATE (guest_token_hash, guest_token_expires_at,
               guest_token_revoked_at)
  ON public.orders FROM PUBLIC, anon, authenticated;

COMMENT ON COLUMN public.orders.guest_token_expires_at IS
  'Fase 26: validade do link do visitante (90 dias da emissão/rotação). NULL sem token.';
COMMENT ON COLUMN public.orders.guest_token_revoked_at IS
  'Fase 26: revogação do link do visitante; token revogado não acompanha nem age, mesmo dentro da validade.';

-- ---------------------------------------------------------------------------
-- notifications (0001): order_id, dedupe e eventos de pedido.
-- O CHECK de event é substituído pela lista completa (antigos + novos).
-- ---------------------------------------------------------------------------
ALTER TABLE public.notifications
  ADD COLUMN IF NOT EXISTS order_id uuid
    REFERENCES public.orders(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS dedupe_key text
    CHECK (dedupe_key IS NULL
      OR char_length(dedupe_key) BETWEEN 1 AND 200);

DO $$ DECLARE constraint_name text;
BEGIN
  SELECT conname INTO constraint_name
  FROM pg_constraint
  WHERE conrelid = 'public.notifications'::regclass AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%recurring_reminder%'
  LIMIT 1;
  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.notifications DROP CONSTRAINT %I',
                   constraint_name);
  END IF;
END $$;
DO $$ BEGIN
  ALTER TABLE public.notifications ADD CONSTRAINT notifications_event_check
    CHECK (event IN (
      'order_confirmed', 'order_preparing', 'order_out_for_delivery',
      'order_delivered', 'back_in_stock', 'recurring_reminder',
      'order_received', 'order_awaiting_payment', 'order_ready',
      'order_cancelled', 'order_substitution_requested',
      'order_substitution_decided', 'order_info_requested',
      'order_cancellation_requested', 'order_cancellation_decided'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE UNIQUE INDEX IF NOT EXISTS notifications_user_dedupe_key
  ON public.notifications (user_id, dedupe_key)
  WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS notifications_order_idx
  ON public.notifications (order_id, created_at DESC)
  WHERE order_id IS NOT NULL;

-- Centro do cliente: lê as próprias e marca lida; gravar é só
-- servidor (trigger/RPC SECURITY DEFINER ou service_role).
REVOKE ALL ON public.notifications FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE ON public.notifications
  FROM authenticated;
GRANT SELECT ON public.notifications TO authenticated;
GRANT UPDATE (read_at) ON public.notifications TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.notifications
  TO service_role;
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Notificação: ler as próprias"
  ON public.notifications;
CREATE POLICY "Notificação: ler as próprias" ON public.notifications
  FOR SELECT TO authenticated USING (user_id = (select auth.uid()));
DROP POLICY IF EXISTS "Notificação: marcar as próprias como lidas"
  ON public.notifications;
CREATE POLICY "Notificação: marcar as próprias como lidas"
  ON public.notifications FOR UPDATE TO authenticated
  USING (user_id = (select auth.uid()))
  WITH CHECK (user_id = (select auth.uid()));

COMMENT ON COLUMN public.notifications.order_id IS
  'Fase 26: pedido do aviso (deep-link p/ Meus Pedidos); NULL em avisos sem pedido.';
COMMENT ON COLUMN public.notifications.dedupe_key IS
  'Fase 26: chave de deduplicação por usuário; produtor repete sem duplicar o aviso.';

-- ---------------------------------------------------------------------------
-- order_reviews: avaliação pós-entrega, uma por pedido, privada.
-- user_id NULL = visitante pelo token (ou conta apagada depois).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.order_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  source text NOT NULL CHECK (source IN ('customer', 'guest')),
  rating integer NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment text CHECK (comment IS NULL
    OR char_length(trim(comment)) BETWEEN 1 AND 1000),
  idempotency_key text NOT NULL
    CHECK (char_length(idempotency_key) BETWEEN 8 AND 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT order_reviews_one_per_order UNIQUE (order_id),
  CONSTRAINT order_reviews_idempotency_key UNIQUE (idempotency_key)
);
CREATE INDEX IF NOT EXISTS order_reviews_user_idx
  ON public.order_reviews (user_id, created_at DESC)
  WHERE user_id IS NOT NULL;

REVOKE ALL ON public.order_reviews FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.order_reviews TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.order_reviews TO service_role;
ALTER TABLE public.order_reviews ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Avaliação: cliente lê a própria"
  ON public.order_reviews;
CREATE POLICY "Avaliação: cliente lê a própria" ON public.order_reviews
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.orders o
                 WHERE o.id = order_id
                   AND o.user_id = (select auth.uid())));
DROP POLICY IF EXISTS "Avaliação: admin lê todas" ON public.order_reviews;
CREATE POLICY "Avaliação: admin lê todas" ON public.order_reviews
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
-- Sem policy de escrita: avaliar é RPC; avaliação não se edita.

CREATE OR REPLACE FUNCTION public.order_reviews_immutable()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  -- Única mudança tolerada: conta apagada zera user_id (FK SET NULL).
  IF TG_OP = 'UPDATE'
     AND NEW.user_id IS NULL AND OLD.user_id IS NOT NULL
     AND NEW.order_id = OLD.order_id AND NEW.rating = OLD.rating
     AND NEW.comment IS NOT DISTINCT FROM OLD.comment
     AND NEW.source = OLD.source
     AND NEW.idempotency_key = OLD.idempotency_key
     AND NEW.created_at = OLD.created_at THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'order_review_immutable'
    USING ERRCODE = 'check_violation';
END $$;
REVOKE ALL ON FUNCTION public.order_reviews_immutable()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS order_reviews_immutable_guard
  ON public.order_reviews;
CREATE TRIGGER order_reviews_immutable_guard
  BEFORE UPDATE OR DELETE ON public.order_reviews
  FOR EACH ROW EXECUTE FUNCTION public.order_reviews_immutable();

COMMENT ON TABLE public.order_reviews IS
  'Fase 26: avaliação pós-entrega do cliente/visitante, uma por pedido, privada (próprio cliente + admin). Escrita só via RPC.';

-- ---------------------------------------------------------------------------
-- order_cancellation_requests: solicitação de cancelamento do cliente.
-- status pending = aguardando a loja; approved = cancelado (automático
-- antes da separação ou decisão da loja); rejected = loja recusou.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.order_cancellation_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  requested_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  request_source text NOT NULL
    CHECK (request_source IN ('customer', 'guest')),
  reason text CHECK (reason IS NULL
    OR char_length(trim(reason)) BETWEEN 1 AND 500),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected')),
  -- automatic = regra da Fase 26 (antes da separação, sem pagamento
  -- capturado); store = decisão da loja sobre solicitação pendente.
  decision_source text CHECK (decision_source IS NULL
    OR decision_source IN ('automatic', 'store')),
  decided_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  decided_at timestamptz,
  decision_reason text CHECK (decision_reason IS NULL
    OR char_length(decision_reason) <= 500),
  idempotency_key text NOT NULL
    CHECK (char_length(idempotency_key) BETWEEN 8 AND 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT order_cancellation_idempotency_key
    UNIQUE (idempotency_key),
  CONSTRAINT order_cancellation_decision_shape CHECK (
    (status = 'pending' AND decided_at IS NULL
      AND decision_source IS NULL AND decided_by IS NULL)
    OR (status <> 'pending' AND decided_at IS NOT NULL
      AND decision_source IS NOT NULL))
);
-- Uma solicitação aberta por pedido; aprovada também trava nova
-- solicitação (o pedido já está cancelado).
CREATE UNIQUE INDEX IF NOT EXISTS order_cancellation_one_open_key
  ON public.order_cancellation_requests (order_id)
  WHERE status IN ('pending', 'approved');
CREATE INDEX IF NOT EXISTS order_cancellation_order_idx
  ON public.order_cancellation_requests (order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS order_cancellation_pending_idx
  ON public.order_cancellation_requests (created_at)
  WHERE status = 'pending';

REVOKE ALL ON public.order_cancellation_requests
  FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.order_cancellation_requests TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.order_cancellation_requests
  TO service_role;
ALTER TABLE public.order_cancellation_requests
  ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Cancelamento: cliente lê o próprio"
  ON public.order_cancellation_requests;
CREATE POLICY "Cancelamento: cliente lê o próprio"
  ON public.order_cancellation_requests FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.orders o
                 WHERE o.id = order_id
                   AND o.user_id = (select auth.uid())));
DROP POLICY IF EXISTS "Cancelamento: admin lê todos"
  ON public.order_cancellation_requests;
CREATE POLICY "Cancelamento: admin lê todos"
  ON public.order_cancellation_requests FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
DROP TRIGGER IF EXISTS order_cancellation_requests_updated_at
  ON public.order_cancellation_requests;
CREATE TRIGGER order_cancellation_requests_updated_at
  BEFORE UPDATE ON public.order_cancellation_requests
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

COMMENT ON TABLE public.order_cancellation_requests IS
  'Fase 26: solicitação de cancelamento do cliente/visitante (pending p/ loja, approved automático ou da loja, rejected). Escrita só via RPC.';

-- ---------------------------------------------------------------------------
-- order_customer_info_requests: a loja pede, o cliente confirma/corrige.
-- message é texto PARA o cliente (a loja escreve sabendo disso);
-- response é texto DO cliente. Nenhum dos dois vai p/ order_events.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.order_customer_info_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN (
    'confirm_address', 'confirm_phone', 'confirm_schedule',
    'confirm_weight', 'other')),
  message text NOT NULL
    CHECK (char_length(trim(message)) BETWEEN 1 AND 500),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'responded', 'cancelled')),
  requested_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  confirmed boolean,
  response text CHECK (response IS NULL
    OR char_length(trim(response)) BETWEEN 1 AND 1000),
  response_source text CHECK (response_source IS NULL
    OR response_source IN ('customer', 'guest')),
  responded_at timestamptz,
  expires_at timestamptz NOT NULL
    DEFAULT (now() + interval '7 days'),
  idempotency_key text NOT NULL
    CHECK (char_length(idempotency_key) BETWEEN 8 AND 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT order_info_idempotency_key UNIQUE (idempotency_key),
  CONSTRAINT order_info_response_shape CHECK (
    (status = 'pending' AND confirmed IS NULL AND response IS NULL
      AND response_source IS NULL AND responded_at IS NULL)
    OR (status = 'responded' AND confirmed IS NOT NULL
      AND response_source IS NOT NULL AND responded_at IS NOT NULL
      AND (confirmed OR response IS NOT NULL)))
);
CREATE UNIQUE INDEX IF NOT EXISTS order_info_one_pending_per_kind_key
  ON public.order_customer_info_requests (order_id, kind)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS order_info_order_idx
  ON public.order_customer_info_requests (order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS order_info_pending_idx
  ON public.order_customer_info_requests (expires_at)
  WHERE status = 'pending';

REVOKE ALL ON public.order_customer_info_requests
  FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.order_customer_info_requests TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.order_customer_info_requests
  TO service_role;
ALTER TABLE public.order_customer_info_requests
  ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Info solicitada: cliente lê a própria"
  ON public.order_customer_info_requests;
CREATE POLICY "Info solicitada: cliente lê a própria"
  ON public.order_customer_info_requests FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.orders o
                 WHERE o.id = order_id
                   AND o.user_id = (select auth.uid())));
DROP POLICY IF EXISTS "Info solicitada: admin lê todas"
  ON public.order_customer_info_requests;
CREATE POLICY "Info solicitada: admin lê todas"
  ON public.order_customer_info_requests FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
DROP TRIGGER IF EXISTS order_customer_info_requests_updated_at
  ON public.order_customer_info_requests;
CREATE TRIGGER order_customer_info_requests_updated_at
  BEFORE UPDATE ON public.order_customer_info_requests
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

COMMENT ON TABLE public.order_customer_info_requests IS
  'Fase 26: confirmação/informação pedida pela loja ao cliente (endereço/telefone/horário/peso/outro) e a resposta dele. Escrita só via RPC.';

-- Substituições (0016): cliente passa a ler as dos próprios pedidos
-- (a RPC de detalhe já devolve; a policy permite leitura direta
-- segura p/ UI futura). Escrita continua só via RPC.
DROP POLICY IF EXISTS "Substituições: cliente lê as próprias"
  ON public.order_substitutions;
CREATE POLICY "Substituições: cliente lê as próprias"
  ON public.order_substitutions FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.orders o
                 WHERE o.id = order_id
                   AND o.user_id = (select auth.uid())));

-- ---------------------------------------------------------------------------
-- Helpers internos (sem EXECUTE p/ API): notificação in-app, projeções
-- sanitizadas e resolução do token. Só as RPCs/triggers SECURITY
-- DEFINER desta fase chamam.
-- ---------------------------------------------------------------------------

-- Grava aviso no centro existente. Só in_app, nunca WhatsApp/e-mail/
-- push. Visitante sem conta (user_id NULL) não recebe: acompanha pelo
-- link. Marcos com preferência (0001) respeitam a preferência quando
-- há linha; sem linha vale o padrão (true). dedupe_key impede aviso
-- duplicado em replay/retry.
CREATE OR REPLACE FUNCTION public.my_orders_notify(
  _order_id uuid, _user_id uuid, _event text,
  _title text, _body text, _dedupe_key text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_pref boolean;
BEGIN
  IF _user_id IS NULL OR _event IS NULL THEN RETURN; END IF;
  IF _event IN ('order_confirmed', 'order_preparing',
                'order_out_for_delivery', 'order_delivered') THEN
    SELECT CASE _event
             WHEN 'order_confirmed' THEN p.order_confirmed
             WHEN 'order_preparing' THEN p.order_preparing
             WHEN 'order_out_for_delivery'
               THEN p.order_out_for_delivery
             WHEN 'order_delivered' THEN p.order_delivered
           END
    INTO v_pref
    FROM public.notification_preferences p WHERE p.user_id = _user_id;
    IF FOUND AND NOT coalesce(v_pref, true) THEN RETURN; END IF;
  END IF;
  INSERT INTO public.notifications (
    user_id, event, title, body, channel, delivery_status,
    order_id, dedupe_key)
  VALUES (_user_id, _event, left(_title, 120), left(_body, 500),
          'in_app', 'sent', _order_id, _dedupe_key)
  ON CONFLICT (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL
  DO NOTHING;
END $$;
REVOKE ALL ON FUNCTION public.my_orders_notify(
  uuid, uuid, text, text, text, text)
  FROM PUBLIC, anon, authenticated, service_role;

-- Rótulo PT de um evento da timeline (projeção p/ o cliente).
CREATE OR REPLACE FUNCTION public.my_orders_timeline_label(
  _event_type text, _to_status text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT CASE
    WHEN _event_type = 'order.created' THEN 'Pedido recebido'
    WHEN _event_type = 'order.cancelled' THEN 'Pedido cancelado'
    WHEN _event_type IN ('order.operational_transition',
                         'order.legacy_status_sync') THEN
      CASE _to_status
        WHEN 'received' THEN 'Pedido recebido'
        WHEN 'awaiting_payment' THEN 'Aguardando pagamento'
        WHEN 'confirmed' THEN 'Pedido confirmado'
        WHEN 'picking' THEN 'Em separação'
        WHEN 'awaiting_substitution' THEN 'Aguardando substituição'
        WHEN 'checked' THEN 'Pedido conferido'
        WHEN 'packed' THEN 'Pedido embalado'
        WHEN 'ready' THEN 'Pronto para entrega/retirada'
        WHEN 'out_for_delivery' THEN 'Saiu para entrega'
        WHEN 'delivered' THEN 'Pedido entregue'
        WHEN 'cancelled' THEN 'Pedido cancelado'
        ELSE 'Pedido atualizado'
      END
    WHEN _event_type = 'order.substitution_requested'
      THEN 'Item indisponível: substituição proposta'
    WHEN _event_type = 'order.substitution_decided'
      THEN 'Substituição decidida'
    WHEN _event_type = 'order.cancellation_requested'
      THEN 'Cancelamento solicitado'
    WHEN _event_type = 'order.cancellation_decided'
      THEN 'Solicitação de cancelamento decidida'
    WHEN _event_type = 'order.info_requested'
      THEN 'A loja pediu uma confirmação'
    WHEN _event_type = 'order.info_responded'
      THEN 'Confirmação enviada à loja'
    WHEN _event_type = 'order.review_submitted'
      THEN 'Avaliação enviada'
    WHEN _event_type = 'order.guest_link_rotated'
      THEN 'Link de acompanhamento renovado'
    WHEN _event_type = 'order.guest_link_revoked'
      THEN 'Link de acompanhamento revogado'
    ELSE 'Pedido atualizado'
  END
$$;
REVOKE ALL ON FUNCTION public.my_orders_timeline_label(text, text)
  FROM PUBLIC, anon, authenticated, service_role;

-- Timeline sanitizada: whitelist de tipos de order_events, sem
-- reason/actor_id, metadata só com chaves seguras. O nascimento do
-- pedido é sintético (orders.created_at) porque a 0016 não grava
-- evento de criação — a hora é real, não inventada.
CREATE OR REPLACE FUNCTION public.my_orders_timeline(_order_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_created timestamptz; v_events jsonb;
BEGIN
  SELECT o.created_at INTO v_created
  FROM public.orders o WHERE o.id = _order_id;
  IF NOT FOUND THEN RETURN '[]'::jsonb; END IF;
  SELECT coalesce(jsonb_agg(ev ORDER BY ev_at, ev_id), '[]'::jsonb)
  INTO v_events
  FROM (
    SELECT e.created_at AS ev_at, e.id::text AS ev_id,
      jsonb_build_object(
        'id', e.id,
        'type', e.event_type,
        'label', public.my_orders_timeline_label(
                   e.event_type, e.to_operational_status),
        'from_status', e.from_operational_status,
        'to_status', e.to_operational_status,
        'at', e.created_at,
        'details', jsonb_strip_nulls(jsonb_build_object(
          'decision', e.metadata -> 'decision',
          'decision_source', e.metadata -> 'decision_source',
          'approved_action', e.metadata -> 'approved_action',
          'preference', e.metadata -> 'preference',
          'price_diff_cents', e.metadata -> 'price_diff_cents',
          'kind', e.metadata -> 'kind',
          'confirmed', e.metadata -> 'confirmed',
          'rating', e.metadata -> 'rating',
          'auto_approved', e.metadata -> 'auto_approved')))
        AS ev
    FROM public.order_events e
    WHERE e.order_id = _order_id
      AND e.event_type IN (
        'order.operational_transition', 'order.legacy_status_sync',
        'order.cancelled', 'order.substitution_requested',
        'order.substitution_decided', 'order.cancellation_requested',
        'order.cancellation_decided', 'order.info_requested',
        'order.info_responded', 'order.review_submitted',
        'order.guest_link_rotated', 'order.guest_link_revoked')
  ) s;
  RETURN jsonb_build_array(jsonb_build_object(
           'id', NULL, 'type', 'order.created',
           'label', 'Pedido recebido',
           'from_status', NULL, 'to_status', 'received',
           'at', v_created, 'details', '{}'::jsonb))
         || v_events;
END $$;
REVOKE ALL ON FUNCTION public.my_orders_timeline(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- Substituições como o cliente pode ver: snapshot original/substituto
-- e diff, sem SKU/EAN internos e sem quem pediu/decidiu.
CREATE OR REPLACE FUNCTION public.my_orders_substitutions_json(
  _order_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id', s.id, 'item_id', s.item_id, 'status', s.status,
           'preference', s.preference,
           'original_name', s.original_name,
           'original_qty', s.original_qty,
           'original_subtotal_cents', s.original_subtotal_cents,
           'substitute_product_id', s.substitute_product_id,
           'substitute_name', s.substitute_name,
           'substitute_variant_name', s.substitute_variant_name,
           'substitute_qty', s.substitute_qty,
           'substitute_unit_price_cents',
             s.substitute_unit_price_cents,
           'price_diff_cents', s.price_diff_cents,
           'reason', s.reason,
           'approved_action', s.approved_action,
           'decision_source', s.decision_source,
           'requested_at', s.requested_at,
           'decided_at', s.decided_at)
         ORDER BY s.created_at), '[]'::jsonb)
  FROM public.order_substitutions s WHERE s.order_id = _order_id
$$;
REVOKE ALL ON FUNCTION public.my_orders_substitutions_json(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.my_orders_info_requests_json(
  _order_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id', r.id, 'kind', r.kind, 'message', r.message,
           -- Vencida continua 'pending' gravada; o cliente vê o
           -- estado efetivo sem precisar de cron p/ expirar.
           'status', CASE WHEN r.status = 'pending'
                           AND r.expires_at <= now()
                          THEN 'expired' ELSE r.status END,
           'confirmed', r.confirmed, 'response', r.response,
           'expires_at', r.expires_at,
           'created_at', r.created_at,
           'responded_at', r.responded_at)
         ORDER BY r.created_at DESC), '[]'::jsonb)
  FROM public.order_customer_info_requests r
  WHERE r.order_id = _order_id
$$;
REVOKE ALL ON FUNCTION public.my_orders_info_requests_json(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.my_orders_cancellation_json(
  _order_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id', c.id, 'status', c.status, 'reason', c.reason,
           'decision_source', c.decision_source,
           'decision_reason', c.decision_reason,
           'created_at', c.created_at, 'decided_at', c.decided_at)
         ORDER BY c.created_at DESC), '[]'::jsonb)
  FROM public.order_cancellation_requests c
  WHERE c.order_id = _order_id
$$;
REVOKE ALL ON FUNCTION public.my_orders_cancellation_json(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- Pagamento online capturado trava o cancelamento automático:
-- cancelar sem estorno deixaria o dinheiro com a loja (Fase 24).
CREATE OR REPLACE FUNCTION public.my_orders_has_captured_payment(
  _order_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.payment_transactions tx
                 WHERE tx.order_id = _order_id
                   AND tx.status IN ('authorized', 'paid',
                                     'partially_refunded'))
$$;
REVOKE ALL ON FUNCTION public.my_orders_has_captured_payment(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- Resolve o hash do token p/ o pedido, ou NULL: formato errado,
-- desconhecido, expirado e revogado são o mesmo NULL.
CREATE OR REPLACE FUNCTION public.my_orders_resolve_guest(
  _guest_token_hash text)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT o.id FROM public.orders o
  WHERE _guest_token_hash ~ '^[0-9a-f]{64}$'
    AND o.guest_token_hash = _guest_token_hash
    AND o.guest_token_revoked_at IS NULL
    AND (o.guest_token_expires_at IS NULL
         OR o.guest_token_expires_at > now())
$$;
REVOKE ALL ON FUNCTION public.my_orders_resolve_guest(text)
  FROM PUBLIC, anon, authenticated, service_role;

-- Detalhe completo do pedido p/ o dono. _include_pii=false é o
-- visitante (minimização da 0014: sem telefone/endereço/CEP).
-- Pressupõe acesso já verificado por quem chama.
CREATE OR REPLACE FUNCTION public.my_orders_detail_json(
  _order_id uuid, _include_pii boolean)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_items jsonb;
  v_review jsonb;
  v_pending_subs integer;
  v_pending_info integer;
  v_open_cancellation boolean;
  v_can_cancel boolean;
  v_cancel_mode text;
  v_can_review boolean;
BEGIN
  SELECT * INTO v_order FROM public.orders o WHERE o.id = _order_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id', oi.id, 'product_id', oi.product_id,
           'name', oi.product_name, 'brand', oi.product_brand,
           'unit', oi.product_unit, 'variant_name', oi.variant_name,
           'quantity', oi.quantity, 'unit_price', oi.unit_price,
           'subtotal', oi.subtotal, 'sale_mode', oi.sale_mode,
           'estimated_grams', oi.estimated_grams,
           'actual_grams', oi.actual_grams,
           'weight_approval_status', oi.weight_approval_status)
         ORDER BY oi.product_name), '[]'::jsonb)
  INTO v_items
  FROM public.order_items oi WHERE oi.order_id = _order_id;

  SELECT jsonb_build_object(
           'id', r.id, 'rating', r.rating, 'comment', r.comment,
           'created_at', r.created_at)
  INTO v_review
  FROM public.order_reviews r WHERE r.order_id = _order_id;

  SELECT count(*) INTO v_pending_subs
  FROM public.order_substitutions s
  WHERE s.order_id = _order_id AND s.status = 'pending';
  SELECT count(*) INTO v_pending_info
  FROM public.order_customer_info_requests r
  WHERE r.order_id = _order_id AND r.status = 'pending'
    AND r.expires_at > now();
  SELECT EXISTS (SELECT 1 FROM public.order_cancellation_requests c
                 WHERE c.order_id = _order_id
                   AND c.status IN ('pending', 'approved'))
  INTO v_open_cancellation;

  v_can_cancel := NOT v_open_cancellation
    AND v_order.operational_status IN (
      'received', 'awaiting_payment', 'confirmed',
      'picking', 'awaiting_substitution');
  v_cancel_mode := CASE
    WHEN NOT v_can_cancel THEN NULL
    WHEN v_order.operational_status IN (
           'received', 'awaiting_payment', 'confirmed')
         AND NOT public.my_orders_has_captured_payment(_order_id)
      THEN 'automatic'
    ELSE 'store_review' END;
  v_can_review := v_order.operational_status = 'delivered'
    AND v_review IS NULL
    AND (v_order.delivered_at IS NULL
         OR v_order.delivered_at > now() - interval '90 days');

  RETURN jsonb_build_object(
    'id', v_order.id,
    'order_number', v_order.order_number,
    'status', v_order.status,
    'operational_status', v_order.operational_status,
    'customer_name', v_order.customer_name,
    'customer_phone', CASE WHEN _include_pii
                           THEN v_order.customer_phone END,
    'fulfillment_type', v_order.fulfillment_type,
    'delivery_address', CASE WHEN _include_pii
                             THEN v_order.delivery_address END,
    'delivery_cep', CASE WHEN _include_pii
                         THEN v_order.delivery_cep END,
    'delivery_date', v_order.delivery_date,
    'delivery_slot', v_order.delivery_slot,
    'delivery_instructions', v_order.delivery_instructions,
    'substitution_preference', v_order.substitution_preference,
    'payment_method', v_order.payment_method,
    'subtotal', v_order.subtotal,
    'delivery_fee', v_order.delivery_fee,
    'discount', v_order.discount,
    'total', v_order.total,
    'notes', v_order.notes,
    'created_at', v_order.created_at,
    'updated_at', v_order.updated_at,
    'confirmed_at', v_order.confirmed_at,
    'ready_at', v_order.ready_at,
    'dispatched_at', v_order.dispatched_at,
    'delivered_at', v_order.delivered_at,
    'cancelled_at', v_order.cancelled_at,
    'items', v_items,
    'timeline', public.my_orders_timeline(_order_id),
    'substitutions', public.my_orders_substitutions_json(_order_id),
    'info_requests', public.my_orders_info_requests_json(_order_id),
    'cancellation_requests',
      public.my_orders_cancellation_json(_order_id),
    'review', v_review,
    'guest_link', jsonb_build_object(
      'active', v_order.guest_token_hash IS NOT NULL
        AND v_order.guest_token_revoked_at IS NULL
        AND (v_order.guest_token_expires_at IS NULL
             OR v_order.guest_token_expires_at > now()),
      'expires_at', v_order.guest_token_expires_at),
    'actions', jsonb_build_object(
      'can_request_cancellation', v_can_cancel,
      'cancellation_mode', v_cancel_mode,
      'can_review', v_can_review,
      'pending_substitutions', v_pending_subs,
      'pending_info_requests', v_pending_info));
END $$;
REVOKE ALL ON FUNCTION public.my_orders_detail_json(uuid, boolean)
  FROM PUBLIC, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Núcleos de ação (internos): autenticado e visitante convergem aqui
-- depois de provar que o pedido é deles. _actor_id NULL = visitante.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.my_orders_core_decide_substitution(
  _order_id uuid, _actor_id uuid, _source text,
  _substitution_id uuid, _decision text, _approved_action text,
  _reason text, _idempotency_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_sub public.order_substitutions%ROWTYPE;
  v_reason text := nullif(trim(coalesce(_reason, '')), '');
  v_action text;
BEGIN
  IF _substitution_id IS NULL
     OR _decision IS NULL OR _decision NOT IN ('approved', 'rejected')
     OR (_approved_action IS NOT NULL
         AND _approved_action NOT IN ('substitute', 'removal'))
     OR (_decision = 'rejected' AND _approved_action IS NOT NULL)
     OR char_length(coalesce(v_reason, '')) > 500
     OR _idempotency_key IS NULL
     OR char_length(_idempotency_key) NOT BETWEEN 8 AND 200 THEN
    RAISE EXCEPTION 'invalid_substitution_decision';
  END IF;

  SELECT * INTO v_order FROM public.orders o
  WHERE o.id = _order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'order_not_found'; END IF;
  SELECT * INTO v_sub FROM public.order_substitutions s
  WHERE s.id = _substitution_id AND s.order_id = _order_id
  FOR UPDATE;
  -- Substituição de outro pedido é indistinguível de inexistente.
  IF NOT FOUND THEN RAISE EXCEPTION 'substitution_not_found'; END IF;

  v_action := CASE WHEN _decision = 'approved' THEN
    coalesce(_approved_action,
             CASE WHEN v_sub.substitute_product_id IS NULL
                  THEN 'removal' ELSE 'substitute' END)
  END;

  -- Replay da mesma decisão: devolve o estado, sem novo evento.
  IF (v_sub.status = 'approved' AND _decision = 'approved'
        AND v_sub.approved_action = v_action)
     OR (v_sub.status = 'rejected' AND _decision = 'rejected') THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'substitution_id', v_sub.id, 'order_id', _order_id,
      'status', v_sub.status,
      'approved_action', v_sub.approved_action,
      'price_diff_cents', v_sub.price_diff_cents,
      'total_changed', false,
      'operational_status', v_order.operational_status);
  END IF;
  IF v_sub.status <> 'pending' THEN
    RAISE EXCEPTION 'substitution_already_decided:%', v_sub.status;
  END IF;
  IF v_order.operational_status NOT IN (
       'picking', 'awaiting_substitution') THEN
    RAISE EXCEPTION 'substitution_not_open:%',
      v_order.operational_status;
  END IF;
  IF v_action = 'substitute'
     AND v_sub.substitute_product_id IS NULL THEN
    RAISE EXCEPTION 'substitute_required';
  END IF;

  -- O diff aprovado é o que o cliente viu: NÃO recalcula do catálogo.
  -- Aplicar/remover continua na loja (admin_decide_substitution),
  -- que exige nova aprovação se o diff mudar e aprovação financeira
  -- se diff <> 0. orders.total não muda aqui.
  UPDATE public.order_substitutions SET
    status = _decision,
    decided_by = _actor_id,
    decided_at = now(),
    decision_source = 'customer',
    approved_action = v_action,
    decision_reason = coalesce(v_reason, decision_reason)
  WHERE id = v_sub.id
  RETURNING * INTO v_sub;

  PERFORM public.order_ops_insert_event(
    _order_id, 'order.substitution_decided',
    v_order.operational_status, v_order.operational_status,
    _actor_id, NULL,
    jsonb_build_object(
      'substitution_id', v_sub.id, 'item_id', v_sub.item_id,
      'preference', v_sub.preference, 'decision', _decision,
      'decision_source', 'customer',
      'approved_action', v_sub.approved_action,
      'price_diff_cents', v_sub.price_diff_cents,
      'via', _source, 'idempotency_key', _idempotency_key));

  RETURN jsonb_build_object('ok', true, 'duplicate', false,
    'substitution_id', v_sub.id, 'order_id', _order_id,
    'status', v_sub.status,
    'approved_action', v_sub.approved_action,
    'price_diff_cents', v_sub.price_diff_cents,
    'requires_financial_approval',
      v_sub.requires_financial_approval,
    'total_changed', false,
    'next_step', CASE WHEN _decision = 'approved'
                      THEN 'awaiting_store_apply'
                      ELSE 'store_will_propose_alternative' END,
    'operational_status', v_order.operational_status);
END $$;
REVOKE ALL ON FUNCTION public.my_orders_core_decide_substitution(
  uuid, uuid, text, uuid, text, text, text, text)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.my_orders_core_request_cancellation(
  _order_id uuid, _actor_id uuid, _source text,
  _reason text, _idempotency_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_existing public.order_cancellation_requests%ROWTYPE;
  v_req public.order_cancellation_requests%ROWTYPE;
  v_reason text := nullif(trim(coalesce(_reason, '')), '');
  v_from text;
  v_automatic boolean;
BEGIN
  IF char_length(coalesce(v_reason, '')) > 500
     OR _idempotency_key IS NULL
     OR char_length(_idempotency_key) NOT BETWEEN 8 AND 200 THEN
    RAISE EXCEPTION 'invalid_cancellation_request';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('order-cancellation:' || _idempotency_key));
  SELECT * INTO v_existing FROM public.order_cancellation_requests c
  WHERE c.idempotency_key = _idempotency_key;
  IF FOUND THEN
    IF v_existing.order_id <> _order_id THEN
      RAISE EXCEPTION 'idempotency_conflict';
    END IF;
    SELECT * INTO v_order FROM public.orders o WHERE o.id = _order_id;
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'request_id', v_existing.id, 'order_id', _order_id,
      'status', v_existing.status,
      'decision_source', v_existing.decision_source,
      'operational_status', v_order.operational_status);
  END IF;

  SELECT * INTO v_order FROM public.orders o
  WHERE o.id = _order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'order_not_found'; END IF;

  -- Já há solicitação aberta/aprovada: repetir devolve a mesma.
  SELECT * INTO v_existing FROM public.order_cancellation_requests c
  WHERE c.order_id = _order_id AND c.status IN ('pending', 'approved')
  ORDER BY c.created_at DESC LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'request_id', v_existing.id, 'order_id', _order_id,
      'status', v_existing.status,
      'decision_source', v_existing.decision_source,
      'operational_status', v_order.operational_status);
  END IF;

  IF v_order.operational_status NOT IN (
       'received', 'awaiting_payment', 'confirmed',
       'picking', 'awaiting_substitution') THEN
    RAISE EXCEPTION 'cancellation_not_allowed:%',
      v_order.operational_status;
  END IF;

  v_from := v_order.operational_status;
  v_automatic := v_from IN ('received', 'awaiting_payment', 'confirmed')
    AND NOT public.my_orders_has_captured_payment(_order_id);

  INSERT INTO public.order_cancellation_requests (
    order_id, requested_by, request_source, reason, status,
    decision_source, decided_at, decision_reason, idempotency_key)
  VALUES (
    _order_id, _actor_id, _source, v_reason,
    CASE WHEN v_automatic THEN 'approved' ELSE 'pending' END,
    CASE WHEN v_automatic THEN 'automatic' END,
    CASE WHEN v_automatic THEN now() END,
    CASE WHEN v_automatic THEN
      'Cancelamento automático antes da separação.' END,
    _idempotency_key)
  RETURNING * INTO v_req;

  IF v_automatic THEN
    -- Mesmo caminho da 0016: muda operacional+legado uma vez e os
    -- triggers 0011/0013 devolvem estoque/promoção. A trava
    -- orders_operational_guard valida a transição.
    UPDATE public.orders SET
      operational_status = 'cancelled',
      status = 'cancelled',
      cancelled_at = now(),
      ops_version = ops_version + 1
    WHERE id = _order_id
    RETURNING * INTO v_order;
  END IF;

  PERFORM public.order_ops_insert_event(
    _order_id, 'order.cancellation_requested',
    v_from, v_order.operational_status, _actor_id, NULL,
    jsonb_build_object(
      'request_id', v_req.id, 'via', _source,
      'auto_approved', v_automatic,
      'idempotency_key', _idempotency_key));

  RETURN jsonb_build_object('ok', true, 'duplicate', false,
    'request_id', v_req.id, 'order_id', _order_id,
    'status', v_req.status,
    'decision_source', v_req.decision_source,
    'next_step', CASE WHEN v_automatic THEN 'order_cancelled'
                      ELSE 'awaiting_store_decision' END,
    'operational_status', v_order.operational_status);
END $$;
REVOKE ALL ON FUNCTION public.my_orders_core_request_cancellation(
  uuid, uuid, text, text, text)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.my_orders_core_review(
  _order_id uuid, _actor_id uuid, _source text,
  _rating integer, _comment text, _idempotency_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_existing public.order_reviews%ROWTYPE;
  v_review public.order_reviews%ROWTYPE;
  v_comment text := nullif(trim(coalesce(_comment, '')), '');
BEGIN
  IF _rating IS NULL OR _rating NOT BETWEEN 1 AND 5
     OR char_length(coalesce(v_comment, '')) > 1000
     OR _idempotency_key IS NULL
     OR char_length(_idempotency_key) NOT BETWEEN 8 AND 200 THEN
    RAISE EXCEPTION 'invalid_review';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('order-review:' || _idempotency_key));
  SELECT * INTO v_existing FROM public.order_reviews r
  WHERE r.idempotency_key = _idempotency_key;
  IF FOUND THEN
    IF v_existing.order_id <> _order_id THEN
      RAISE EXCEPTION 'idempotency_conflict';
    END IF;
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'review_id', v_existing.id, 'order_id', _order_id,
      'rating', v_existing.rating, 'comment', v_existing.comment,
      'created_at', v_existing.created_at);
  END IF;

  SELECT * INTO v_order FROM public.orders o
  WHERE o.id = _order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'order_not_found'; END IF;
  IF v_order.operational_status <> 'delivered' THEN
    RAISE EXCEPTION 'review_not_allowed:%',
      v_order.operational_status;
  END IF;
  IF v_order.delivered_at IS NOT NULL
     AND v_order.delivered_at <= now() - interval '90 days' THEN
    RAISE EXCEPTION 'review_window_closed';
  END IF;
  IF EXISTS (SELECT 1 FROM public.order_reviews r
             WHERE r.order_id = _order_id) THEN
    RAISE EXCEPTION 'already_reviewed';
  END IF;

  INSERT INTO public.order_reviews (
    order_id, user_id, source, rating, comment, idempotency_key)
  VALUES (_order_id, _actor_id, _source, _rating, v_comment,
          _idempotency_key)
  RETURNING * INTO v_review;

  -- Comentário fora do metadata: pode conter PII digitada.
  PERFORM public.order_ops_insert_event(
    _order_id, 'order.review_submitted',
    'delivered', 'delivered', _actor_id, NULL,
    jsonb_build_object('review_id', v_review.id,
                       'rating', v_review.rating, 'via', _source));

  RETURN jsonb_build_object('ok', true, 'duplicate', false,
    'review_id', v_review.id, 'order_id', _order_id,
    'rating', v_review.rating, 'comment', v_review.comment,
    'created_at', v_review.created_at);
END $$;
REVOKE ALL ON FUNCTION public.my_orders_core_review(
  uuid, uuid, text, integer, text, text)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.my_orders_core_respond_info(
  _order_id uuid, _actor_id uuid, _source text,
  _request_id uuid, _confirmed boolean, _response text,
  _idempotency_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_req public.order_customer_info_requests%ROWTYPE;
  v_response text := nullif(trim(coalesce(_response, '')), '');
BEGIN
  IF _request_id IS NULL OR _confirmed IS NULL
     OR (NOT _confirmed AND v_response IS NULL)
     OR char_length(coalesce(v_response, '')) > 1000
     OR _idempotency_key IS NULL
     OR char_length(_idempotency_key) NOT BETWEEN 8 AND 200 THEN
    RAISE EXCEPTION 'invalid_info_response';
  END IF;

  SELECT * INTO v_order FROM public.orders o
  WHERE o.id = _order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'order_not_found'; END IF;
  SELECT * INTO v_req FROM public.order_customer_info_requests r
  WHERE r.id = _request_id AND r.order_id = _order_id
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'info_request_not_found'; END IF;

  -- Replay da mesma resposta devolve o estado; resposta diferente
  -- depois de respondido é erro, nunca sobrescreve.
  IF v_req.status = 'responded' THEN
    IF v_req.confirmed = _confirmed
       AND v_req.response IS NOT DISTINCT FROM v_response THEN
      RETURN jsonb_build_object('ok', true, 'duplicate', true,
        'request_id', v_req.id, 'order_id', _order_id,
        'kind', v_req.kind, 'status', v_req.status,
        'confirmed', v_req.confirmed,
        'responded_at', v_req.responded_at);
    END IF;
    RAISE EXCEPTION 'info_request_already_responded';
  END IF;
  IF v_req.status <> 'pending' THEN
    RAISE EXCEPTION 'info_request_not_open:%', v_req.status;
  END IF;
  IF v_req.expires_at <= now() THEN
    RAISE EXCEPTION 'info_request_expired';
  END IF;

  UPDATE public.order_customer_info_requests SET
    status = 'responded', confirmed = _confirmed,
    response = v_response, response_source = _source,
    responded_at = now()
  WHERE id = v_req.id
  RETURNING * INTO v_req;

  -- Resposta fora do metadata: pode conter endereço/telefone novo.
  PERFORM public.order_ops_insert_event(
    _order_id, 'order.info_responded',
    v_order.operational_status, v_order.operational_status,
    _actor_id, NULL,
    jsonb_build_object('request_id', v_req.id, 'kind', v_req.kind,
                       'confirmed', v_req.confirmed, 'via', _source,
                       'idempotency_key', _idempotency_key));

  RETURN jsonb_build_object('ok', true, 'duplicate', false,
    'request_id', v_req.id, 'order_id', _order_id,
    'kind', v_req.kind, 'status', v_req.status,
    'confirmed', v_req.confirmed,
    'responded_at', v_req.responded_at);
END $$;
REVOKE ALL ON FUNCTION public.my_orders_core_respond_info(
  uuid, uuid, text, uuid, boolean, text, text)
  FROM PUBLIC, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- RPCs do cliente autenticado: dono é sempre auth.uid(), nunca
-- parâmetro. EXECUTE só authenticated (service_role não impersona
-- cliente; visitante usa as guest_* via servidor).
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.my_orders_list(
  _limit integer DEFAULT 20, _offset integer DEFAULT 0,
  _operational_status text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_uid uuid := auth.uid(); v_items jsonb; v_total integer;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF _limit IS NULL OR _limit NOT BETWEEN 1 AND 100
     OR _offset IS NULL OR _offset NOT BETWEEN 0 AND 100000
     OR (_operational_status IS NOT NULL
         AND _operational_status NOT IN (
           'received', 'awaiting_payment', 'confirmed', 'picking',
           'awaiting_substitution', 'checked', 'packed', 'ready',
           'out_for_delivery', 'delivered', 'cancelled')) THEN
    RAISE EXCEPTION 'invalid_pagination';
  END IF;

  SELECT count(*) INTO v_total FROM public.orders o
  WHERE o.user_id = v_uid
    AND (_operational_status IS NULL
         OR o.operational_status = _operational_status);

  SELECT coalesce(jsonb_agg(item ORDER BY created_at DESC), '[]'::jsonb)
  INTO v_items
  FROM (
    SELECT o.created_at,
      jsonb_build_object(
        'id', o.id, 'order_number', o.order_number,
        'status', o.status,
        'operational_status', o.operational_status,
        'fulfillment_type', o.fulfillment_type,
        'delivery_date', o.delivery_date,
        'delivery_slot', o.delivery_slot,
        'payment_method', o.payment_method,
        'total', o.total, 'created_at', o.created_at,
        'delivered_at', o.delivered_at,
        'items_count', (SELECT count(*) FROM public.order_items oi
                        WHERE oi.order_id = o.id),
        'items_quantity',
          (SELECT coalesce(sum(oi.quantity), 0)
           FROM public.order_items oi WHERE oi.order_id = o.id),
        'pending_substitutions',
          (SELECT count(*) FROM public.order_substitutions s
           WHERE s.order_id = o.id AND s.status = 'pending'),
        'pending_info_requests',
          (SELECT count(*)
           FROM public.order_customer_info_requests r
           WHERE r.order_id = o.id AND r.status = 'pending'
             AND r.expires_at > now()),
        'has_review', EXISTS (SELECT 1 FROM public.order_reviews rv
                              WHERE rv.order_id = o.id),
        'can_review', o.operational_status = 'delivered'
          AND NOT EXISTS (SELECT 1 FROM public.order_reviews rv
                          WHERE rv.order_id = o.id)
          AND (o.delivered_at IS NULL
               OR o.delivered_at > now() - interval '90 days'))
        AS item
    FROM public.orders o
    WHERE o.user_id = v_uid
      AND (_operational_status IS NULL
           OR o.operational_status = _operational_status)
    ORDER BY o.created_at DESC
    LIMIT _limit OFFSET _offset
  ) page;

  RETURN jsonb_build_object('items', v_items, 'total', v_total,
                            'limit', _limit, 'offset', _offset);
END $$;
REVOKE ALL ON FUNCTION public.my_orders_list(integer, integer, text)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.my_orders_list(integer, integer, text)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.my_orders_get(_order_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_uid uuid := auth.uid();
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF _order_id IS NULL OR NOT EXISTS (
       SELECT 1 FROM public.orders o
       WHERE o.id = _order_id AND o.user_id = v_uid) THEN
    RAISE EXCEPTION 'order_not_found';
  END IF;
  RETURN public.my_orders_detail_json(_order_id, true);
END $$;
REVOKE ALL ON FUNCTION public.my_orders_get(uuid)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.my_orders_get(uuid)
  TO authenticated;

-- Verificação de dono compartilhada pelas ações autenticadas.
CREATE OR REPLACE FUNCTION public.my_orders_assert_own(
  _order_id uuid)
RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_uid uuid := auth.uid();
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF _order_id IS NULL OR NOT EXISTS (
       SELECT 1 FROM public.orders o
       WHERE o.id = _order_id AND o.user_id = v_uid) THEN
    RAISE EXCEPTION 'order_not_found';
  END IF;
  RETURN v_uid;
END $$;
REVOKE ALL ON FUNCTION public.my_orders_assert_own(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.my_orders_decide_substitution(
  _order_id uuid, _substitution_id uuid, _decision text,
  _approved_action text DEFAULT NULL, _reason text DEFAULT NULL,
  _idempotency_key text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_uid uuid := public.my_orders_assert_own(_order_id);
BEGIN
  RETURN public.my_orders_core_decide_substitution(
    _order_id, v_uid, 'customer', _substitution_id, _decision,
    _approved_action, _reason, _idempotency_key);
END $$;
REVOKE ALL ON FUNCTION public.my_orders_decide_substitution(
  uuid, uuid, text, text, text, text)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.my_orders_decide_substitution(
  uuid, uuid, text, text, text, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.my_orders_request_cancellation(
  _order_id uuid, _reason text DEFAULT NULL,
  _idempotency_key text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_uid uuid := public.my_orders_assert_own(_order_id);
BEGIN
  RETURN public.my_orders_core_request_cancellation(
    _order_id, v_uid, 'customer', _reason, _idempotency_key);
END $$;
REVOKE ALL ON FUNCTION public.my_orders_request_cancellation(
  uuid, text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.my_orders_request_cancellation(
  uuid, text, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.my_orders_review_order(
  _order_id uuid, _rating integer, _comment text DEFAULT NULL,
  _idempotency_key text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_uid uuid := public.my_orders_assert_own(_order_id);
BEGIN
  RETURN public.my_orders_core_review(
    _order_id, v_uid, 'customer', _rating, _comment,
    _idempotency_key);
END $$;
REVOKE ALL ON FUNCTION public.my_orders_review_order(
  uuid, integer, text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.my_orders_review_order(
  uuid, integer, text, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.my_orders_respond_info_request(
  _order_id uuid, _request_id uuid, _confirmed boolean,
  _response text DEFAULT NULL, _idempotency_key text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_uid uuid := public.my_orders_assert_own(_order_id);
BEGIN
  RETURN public.my_orders_core_respond_info(
    _order_id, v_uid, 'customer', _request_id, _confirmed,
    _response, _idempotency_key);
END $$;
REVOKE ALL ON FUNCTION public.my_orders_respond_info_request(
  uuid, uuid, boolean, text, text)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.my_orders_respond_info_request(
  uuid, uuid, boolean, text, text) TO authenticated;

-- Revogar/renovar o link do visitante: dono do pedido ou admin.
-- Renovar recebe só o HASH do token novo (servidor gera e devolve o
-- token em claro uma única vez, como na 0014).
CREATE OR REPLACE FUNCTION public.my_orders_revoke_guest_token(
  _order_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_order public.orders%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'forbidden'; END IF;
  SELECT * INTO v_order FROM public.orders o
  WHERE o.id = _order_id
    AND (o.user_id = v_uid OR public.has_role(v_uid, 'admin'))
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'order_not_found'; END IF;
  IF v_order.guest_token_hash IS NULL THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'order_id', _order_id, 'guest_link_active', false);
  END IF;
  IF v_order.guest_token_revoked_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'order_id', _order_id, 'guest_link_active', false,
      'revoked_at', v_order.guest_token_revoked_at);
  END IF;
  UPDATE public.orders SET guest_token_revoked_at = now()
  WHERE id = _order_id RETURNING * INTO v_order;
  PERFORM public.order_ops_insert_event(
    _order_id, 'order.guest_link_revoked',
    v_order.operational_status, v_order.operational_status,
    v_uid, NULL, jsonb_build_object('via', 'customer'));
  RETURN jsonb_build_object('ok', true, 'duplicate', false,
    'order_id', _order_id, 'guest_link_active', false,
    'revoked_at', v_order.guest_token_revoked_at);
END $$;
REVOKE ALL ON FUNCTION public.my_orders_revoke_guest_token(uuid)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.my_orders_revoke_guest_token(uuid)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.my_orders_rotate_guest_token(
  _order_id uuid, _new_guest_token_hash text,
  _valid_days integer DEFAULT 90)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_order public.orders%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF _new_guest_token_hash IS NULL
     OR _new_guest_token_hash !~ '^[0-9a-f]{64}$'
     OR _valid_days IS NULL OR _valid_days NOT BETWEEN 1 AND 365 THEN
    RAISE EXCEPTION 'invalid_guest_token';
  END IF;
  SELECT * INTO v_order FROM public.orders o
  WHERE o.id = _order_id
    AND (o.user_id = v_uid OR public.has_role(v_uid, 'admin'))
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'order_not_found'; END IF;
  -- Hash repetido de outro pedido colidiria no índice único da 0014.
  IF EXISTS (SELECT 1 FROM public.orders o
             WHERE o.guest_token_hash = _new_guest_token_hash
               AND o.id <> _order_id) THEN
    RAISE EXCEPTION 'invalid_guest_token';
  END IF;
  UPDATE public.orders SET
    guest_token_hash = _new_guest_token_hash,
    guest_token_expires_at = now()
      + make_interval(days => _valid_days),
    guest_token_revoked_at = NULL
  WHERE id = _order_id RETURNING * INTO v_order;
  PERFORM public.order_ops_insert_event(
    _order_id, 'order.guest_link_rotated',
    v_order.operational_status, v_order.operational_status,
    v_uid, NULL,
    jsonb_build_object('via', 'customer',
                       'valid_days', _valid_days));
  RETURN jsonb_build_object('ok', true, 'order_id', _order_id,
    'guest_link_active', true,
    'expires_at', v_order.guest_token_expires_at);
END $$;
REVOKE ALL ON FUNCTION public.my_orders_rotate_guest_token(
  uuid, text, integer) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.my_orders_rotate_guest_token(
  uuid, text, integer) TO authenticated;

-- ---------------------------------------------------------------------------
-- RPCs do visitante: SÓ service_role, pelo HASH do token (servidor
-- hasheia e limita taxa, padrão guest_order_lookup da 0014). Token
-- inválido/expirado/revogado é sempre guest_link_invalid/NULL.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.guest_my_order_get(
  _guest_token_hash text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_order_id uuid :=
  public.my_orders_resolve_guest(_guest_token_hash);
BEGIN
  IF v_order_id IS NULL THEN RETURN NULL; END IF;
  RETURN public.my_orders_detail_json(v_order_id, false);
END $$;
REVOKE ALL ON FUNCTION public.guest_my_order_get(text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guest_my_order_get(text)
  TO service_role;

CREATE OR REPLACE FUNCTION public.guest_my_order_decide_substitution(
  _guest_token_hash text, _substitution_id uuid, _decision text,
  _approved_action text DEFAULT NULL, _reason text DEFAULT NULL,
  _idempotency_key text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_order_id uuid :=
  public.my_orders_resolve_guest(_guest_token_hash);
BEGIN
  IF v_order_id IS NULL THEN
    RAISE EXCEPTION 'guest_link_invalid';
  END IF;
  RETURN public.my_orders_core_decide_substitution(
    v_order_id, NULL, 'guest', _substitution_id, _decision,
    _approved_action, _reason, _idempotency_key);
END $$;
REVOKE ALL ON FUNCTION public.guest_my_order_decide_substitution(
  text, uuid, text, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guest_my_order_decide_substitution(
  text, uuid, text, text, text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.guest_my_order_request_cancellation(
  _guest_token_hash text, _reason text DEFAULT NULL,
  _idempotency_key text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_order_id uuid :=
  public.my_orders_resolve_guest(_guest_token_hash);
BEGIN
  IF v_order_id IS NULL THEN
    RAISE EXCEPTION 'guest_link_invalid';
  END IF;
  RETURN public.my_orders_core_request_cancellation(
    v_order_id, NULL, 'guest', _reason, _idempotency_key);
END $$;
REVOKE ALL ON FUNCTION public.guest_my_order_request_cancellation(
  text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guest_my_order_request_cancellation(
  text, text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.guest_my_order_review(
  _guest_token_hash text, _rating integer,
  _comment text DEFAULT NULL, _idempotency_key text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_order_id uuid :=
  public.my_orders_resolve_guest(_guest_token_hash);
BEGIN
  IF v_order_id IS NULL THEN
    RAISE EXCEPTION 'guest_link_invalid';
  END IF;
  RETURN public.my_orders_core_review(
    v_order_id, NULL, 'guest', _rating, _comment, _idempotency_key);
END $$;
REVOKE ALL ON FUNCTION public.guest_my_order_review(
  text, integer, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guest_my_order_review(
  text, integer, text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.guest_my_order_respond_info(
  _guest_token_hash text, _request_id uuid, _confirmed boolean,
  _response text DEFAULT NULL, _idempotency_key text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_order_id uuid :=
  public.my_orders_resolve_guest(_guest_token_hash);
BEGIN
  IF v_order_id IS NULL THEN
    RAISE EXCEPTION 'guest_link_invalid';
  END IF;
  RETURN public.my_orders_core_respond_info(
    v_order_id, NULL, 'guest', _request_id, _confirmed, _response,
    _idempotency_key);
END $$;
REVOKE ALL ON FUNCTION public.guest_my_order_respond_info(
  text, uuid, boolean, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guest_my_order_respond_info(
  text, uuid, boolean, text, text) TO service_role;

-- O próprio visitante pode matar o link (celular perdido etc.).
-- Depois disso o token não resolve mais nada, nem esta função.
CREATE OR REPLACE FUNCTION public.guest_my_order_revoke_token(
  _guest_token_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_order_id uuid := public.my_orders_resolve_guest(
    _guest_token_hash);
  v_order public.orders%ROWTYPE;
BEGIN
  IF v_order_id IS NULL THEN
    RAISE EXCEPTION 'guest_link_invalid';
  END IF;
  UPDATE public.orders SET guest_token_revoked_at = now()
  WHERE id = v_order_id RETURNING * INTO v_order;
  PERFORM public.order_ops_insert_event(
    v_order_id, 'order.guest_link_revoked',
    v_order.operational_status, v_order.operational_status,
    NULL, NULL, jsonb_build_object('via', 'guest'));
  RETURN jsonb_build_object('ok', true, 'order_id', v_order_id,
    'guest_link_active', false,
    'revoked_at', v_order.guest_token_revoked_at);
END $$;
REVOKE ALL ON FUNCTION public.guest_my_order_revoke_token(text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guest_my_order_revoke_token(text)
  TO service_role;

-- guest_order_lookup (0014) passa a respeitar validade/revogação e
-- devolve também o estado operacional. Mesma assinatura e mesmo
-- formato, com campos a mais (quem já lê ignora o excedente).
CREATE OR REPLACE FUNCTION public.guest_order_lookup(
  _guest_token_hash text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  ord public.orders;
  items jsonb;
BEGIN
  IF _guest_token_hash IS NULL
     OR _guest_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;
  SELECT * INTO ord FROM public.orders
  WHERE guest_token_hash = _guest_token_hash
    AND guest_token_revoked_at IS NULL
    AND (guest_token_expires_at IS NULL
         OR guest_token_expires_at > now());
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'product_id', oi.product_id, 'name', oi.product_name,
           'variant_name', oi.variant_name, 'quantity', oi.quantity,
           'unit_price', oi.unit_price, 'subtotal', oi.subtotal,
           'sale_mode', oi.sale_mode,
           'estimated_grams', oi.estimated_grams)
         ORDER BY oi.product_name), '[]'::jsonb)
  INTO items FROM public.order_items oi WHERE oi.order_id = ord.id;
  RETURN jsonb_build_object(
    'id', ord.id, 'order_number', ord.order_number,
    'status', ord.status,
    'operational_status', ord.operational_status,
    'customer_name', ord.customer_name,
    'fulfillment_type', ord.fulfillment_type,
    'delivery_date', ord.delivery_date,
    'delivery_slot', ord.delivery_slot,
    'delivery_instructions', ord.delivery_instructions,
    'substitution_preference', ord.substitution_preference,
    'payment_method', ord.payment_method,
    'subtotal', ord.subtotal, 'delivery_fee', ord.delivery_fee,
    'discount', ord.discount, 'total', ord.total,
    'notes', ord.notes, 'created_at', ord.created_at,
    'guest_token_expires_at', ord.guest_token_expires_at,
    'items', items);
END $$;
REVOKE ALL ON FUNCTION public.guest_order_lookup(text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guest_order_lookup(text)
  TO service_role;

-- ---------------------------------------------------------------------------
-- Lado da loja das filas novas (has_role(admin) dentro, padrão 0016).
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.admin_request_order_info(
  _order_id uuid, _kind text, _message text,
  _idempotency_key text, _expires_at timestamptz DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_existing public.order_customer_info_requests%ROWTYPE;
  v_req public.order_customer_info_requests%ROWTYPE;
  v_message text := nullif(trim(coalesce(_message, '')), '');
  v_expires timestamptz := coalesce(
    _expires_at, now() + interval '7 days');
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF _order_id IS NULL OR _kind IS NULL OR _kind NOT IN (
       'confirm_address', 'confirm_phone', 'confirm_schedule',
       'confirm_weight', 'other')
     OR v_message IS NULL OR char_length(v_message) > 500
     OR _idempotency_key IS NULL
     OR char_length(_idempotency_key) NOT BETWEEN 8 AND 200
     OR v_expires <= now()
     OR v_expires > now() + interval '30 days' THEN
    RAISE EXCEPTION 'invalid_info_request';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('order-info:' || _idempotency_key));
  SELECT * INTO v_existing
  FROM public.order_customer_info_requests r
  WHERE r.idempotency_key = _idempotency_key;
  IF FOUND THEN
    IF v_existing.order_id <> _order_id THEN
      RAISE EXCEPTION 'idempotency_conflict';
    END IF;
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'request_id', v_existing.id, 'order_id', _order_id,
      'kind', v_existing.kind, 'status', v_existing.status,
      'expires_at', v_existing.expires_at);
  END IF;

  SELECT * INTO v_order FROM public.orders o
  WHERE o.id = _order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'order_not_found'; END IF;
  IF v_order.operational_status = 'cancelled' THEN
    RAISE EXCEPTION 'info_request_not_open:cancelled';
  END IF;

  -- Vencida não bloqueia pedido novo do mesmo tipo (o índice único
  -- parcial enxerga qualquer 'pending'): cancela as vencidas antes.
  UPDATE public.order_customer_info_requests
  SET status = 'cancelled'
  WHERE order_id = _order_id AND kind = _kind
    AND status = 'pending' AND expires_at <= now();

  -- Já há pendente do mesmo tipo: devolve a existente em vez de
  -- empilhar pedido duplicado p/ o cliente.
  SELECT * INTO v_existing
  FROM public.order_customer_info_requests r
  WHERE r.order_id = _order_id AND r.kind = _kind
    AND r.status = 'pending' AND r.expires_at > now()
  ORDER BY r.created_at DESC LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'request_id', v_existing.id, 'order_id', _order_id,
      'kind', v_existing.kind, 'status', v_existing.status,
      'expires_at', v_existing.expires_at);
  END IF;

  INSERT INTO public.order_customer_info_requests (
    order_id, kind, message, requested_by, expires_at,
    idempotency_key)
  VALUES (_order_id, _kind, v_message, auth.uid(), v_expires,
          _idempotency_key)
  RETURNING * INTO v_req;

  PERFORM public.order_ops_insert_event(
    _order_id, 'order.info_requested',
    v_order.operational_status, v_order.operational_status,
    auth.uid(), NULL,
    jsonb_build_object('request_id', v_req.id, 'kind', v_req.kind));

  RETURN jsonb_build_object('ok', true, 'duplicate', false,
    'request_id', v_req.id, 'order_id', _order_id,
    'kind', v_req.kind, 'status', v_req.status,
    'expires_at', v_req.expires_at);
END $$;
REVOKE ALL ON FUNCTION public.admin_request_order_info(
  uuid, text, text, text, timestamptz)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_request_order_info(
  uuid, text, text, text, timestamptz) TO authenticated;

CREATE OR REPLACE FUNCTION public.admin_cancel_order_info_request(
  _request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_req public.order_customer_info_requests%ROWTYPE;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  SELECT * INTO v_req FROM public.order_customer_info_requests r
  WHERE r.id = _request_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'info_request_not_found'; END IF;
  IF v_req.status = 'cancelled' THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'request_id', v_req.id, 'order_id', v_req.order_id,
      'status', v_req.status);
  END IF;
  IF v_req.status <> 'pending' THEN
    RAISE EXCEPTION 'info_request_not_open:%', v_req.status;
  END IF;
  UPDATE public.order_customer_info_requests
  SET status = 'cancelled' WHERE id = v_req.id
  RETURNING * INTO v_req;
  RETURN jsonb_build_object('ok', true, 'duplicate', false,
    'request_id', v_req.id, 'order_id', v_req.order_id,
    'status', v_req.status);
END $$;
REVOKE ALL ON FUNCTION public.admin_cancel_order_info_request(uuid)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_cancel_order_info_request(uuid)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.admin_decide_cancellation_request(
  _request_id uuid, _decision text, _reason text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_req public.order_cancellation_requests%ROWTYPE;
  v_order public.orders%ROWTYPE;
  v_reason text := nullif(trim(coalesce(_reason, '')), '');
  v_from text;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF _request_id IS NULL OR _decision IS NULL
     OR _decision NOT IN ('approved', 'rejected')
     OR char_length(coalesce(v_reason, '')) > 500
     OR (_decision = 'rejected' AND v_reason IS NULL) THEN
    RAISE EXCEPTION 'invalid_cancellation_decision';
  END IF;

  SELECT * INTO v_req FROM public.order_cancellation_requests c
  WHERE c.id = _request_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'cancellation_request_not_found';
  END IF;
  IF v_req.status = _decision THEN
    SELECT * INTO v_order FROM public.orders o
    WHERE o.id = v_req.order_id;
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'request_id', v_req.id, 'order_id', v_req.order_id,
      'status', v_req.status,
      'operational_status', v_order.operational_status);
  END IF;
  IF v_req.status <> 'pending' THEN
    RAISE EXCEPTION 'cancellation_already_decided:%', v_req.status;
  END IF;

  SELECT * INTO v_order FROM public.orders o
  WHERE o.id = v_req.order_id FOR UPDATE;
  v_from := v_order.operational_status;

  IF _decision = 'approved'
     AND v_order.operational_status <> 'cancelled' THEN
    IF NOT public.order_ops_transition_ok(
         v_order.operational_status, 'cancelled',
         v_order.fulfillment_type) THEN
      RAISE EXCEPTION 'cancellation_not_allowed:%',
        v_order.operational_status;
    END IF;
    -- Reusa a porta operacional da 0016 (lock, versão, carimbos,
    -- sync legado, evento, estoque/promoção pelos triggers).
    PERFORM public.admin_transition_order(
      v_order.id, 'cancelled', v_order.ops_version,
      coalesce(v_reason,
               'Cancelamento solicitado pelo cliente e aprovado.'));
    SELECT * INTO v_order FROM public.orders o
    WHERE o.id = v_req.order_id;
  END IF;

  UPDATE public.order_cancellation_requests SET
    status = _decision, decision_source = 'store',
    decided_by = auth.uid(), decided_at = now(),
    decision_reason = v_reason
  WHERE id = v_req.id
  RETURNING * INTO v_req;

  PERFORM public.order_ops_insert_event(
    v_req.order_id, 'order.cancellation_decided',
    v_from, v_order.operational_status, auth.uid(), NULL,
    jsonb_build_object('request_id', v_req.id,
                       'decision', _decision));

  RETURN jsonb_build_object('ok', true, 'duplicate', false,
    'request_id', v_req.id, 'order_id', v_req.order_id,
    'status', v_req.status,
    'operational_status', v_order.operational_status);
END $$;
REVOKE ALL ON FUNCTION public.admin_decide_cancellation_request(
  uuid, text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.admin_decide_cancellation_request(
  uuid, text, text) TO authenticated;

-- ---------------------------------------------------------------------------
-- Produtores de notificação (só centro in-app). Marcos de status são
-- dedupados por pedido+evento: ir e voltar de estado não repete o
-- mesmo aviso. Nenhum trigger aqui envia WhatsApp/e-mail/push.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.my_orders_notify_order_insert()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  PERFORM public.my_orders_notify(
    NEW.id, NEW.user_id, 'order_received',
    'Pedido ' || NEW.order_number || ' recebido',
    'Recebemos seu pedido e já vamos cuidar dele. '
      || 'Acompanhe em Meus Pedidos.',
    'order:' || NEW.id || ':order_received');
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.my_orders_notify_order_insert()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS orders_notify_received ON public.orders;
CREATE TRIGGER orders_notify_received
  AFTER INSERT ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.my_orders_notify_order_insert();

CREATE OR REPLACE FUNCTION public.my_orders_notify_order_status()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_event text; v_title text; v_body text;
BEGIN
  IF NEW.operational_status = OLD.operational_status
     AND NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  -- Operacional manda; legado só traduz quando o operacional não
  -- mudou (caminho de compatibilidade da 0016 já sincroniza os dois,
  -- então na prática o operacional sempre acompanha).
  v_event := CASE
    WHEN NEW.operational_status <> OLD.operational_status THEN
      CASE NEW.operational_status
        WHEN 'awaiting_payment' THEN 'order_awaiting_payment'
        WHEN 'confirmed' THEN 'order_confirmed'
        WHEN 'picking' THEN 'order_preparing'
        WHEN 'checked' THEN 'order_preparing'
        WHEN 'packed' THEN 'order_preparing'
        WHEN 'ready' THEN 'order_ready'
        WHEN 'out_for_delivery' THEN 'order_out_for_delivery'
        WHEN 'delivered' THEN 'order_delivered'
        WHEN 'cancelled' THEN 'order_cancelled'
      END
    ELSE
      CASE NEW.status
        WHEN 'confirmed' THEN 'order_confirmed'
        WHEN 'preparing' THEN 'order_preparing'
        WHEN 'ready_for_delivery' THEN 'order_ready'
        WHEN 'out_for_delivery' THEN 'order_out_for_delivery'
        WHEN 'delivered' THEN 'order_delivered'
        WHEN 'cancelled' THEN 'order_cancelled'
      END
  END;
  IF v_event IS NULL THEN RETURN NEW; END IF;
  v_title := CASE v_event
    WHEN 'order_awaiting_payment'
      THEN 'Pedido ' || NEW.order_number || ' aguardando pagamento'
    WHEN 'order_confirmed'
      THEN 'Pedido ' || NEW.order_number || ' confirmado'
    WHEN 'order_preparing'
      THEN 'Pedido ' || NEW.order_number || ' em preparação'
    WHEN 'order_ready'
      THEN 'Pedido ' || NEW.order_number || ' pronto'
    WHEN 'order_out_for_delivery'
      THEN 'Pedido ' || NEW.order_number || ' saiu para entrega'
    WHEN 'order_delivered'
      THEN 'Pedido ' || NEW.order_number || ' entregue'
    WHEN 'order_cancelled'
      THEN 'Pedido ' || NEW.order_number || ' cancelado'
  END;
  v_body := CASE v_event
    WHEN 'order_awaiting_payment'
      THEN 'Conclua o pagamento para a loja confirmar seu pedido.'
    WHEN 'order_confirmed'
      THEN 'A loja confirmou seu pedido. Acompanhe em Meus Pedidos.'
    WHEN 'order_preparing'
      THEN 'Estamos separando os itens do seu pedido.'
    WHEN 'order_ready' THEN
      CASE WHEN NEW.fulfillment_type = 'pickup'
           THEN 'Seu pedido está pronto para retirada na loja.'
           ELSE 'Seu pedido está pronto e logo sai para entrega.'
      END
    WHEN 'order_out_for_delivery'
      THEN 'Seu pedido saiu para entrega. Fique por perto!'
    WHEN 'order_delivered'
      THEN 'Pedido entregue. Que tal avaliar sua compra '
           || 'em Meus Pedidos?'
    WHEN 'order_cancelled'
      THEN 'Seu pedido foi cancelado. Veja os detalhes '
           || 'em Meus Pedidos.'
  END;
  PERFORM public.my_orders_notify(
    NEW.id, NEW.user_id, v_event, v_title, v_body,
    'order:' || NEW.id || ':' || v_event);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.my_orders_notify_order_status()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS orders_notify_status ON public.orders;
CREATE TRIGGER orders_notify_status
  AFTER UPDATE OF operational_status, status ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.my_orders_notify_order_status();

CREATE OR REPLACE FUNCTION public.my_orders_notify_substitution()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_order public.orders%ROWTYPE;
BEGIN
  SELECT * INTO v_order FROM public.orders o WHERE o.id = NEW.order_id;
  IF NOT FOUND OR v_order.user_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    PERFORM public.my_orders_notify(
      NEW.order_id, v_order.user_id, 'order_substitution_requested',
      'Item indisponível no pedido ' || v_order.order_number,
      CASE NEW.preference
        WHEN 'contact_me' THEN
          'Faltou ' || NEW.original_name
          || '. A loja propôs uma substituição: aprove ou recuse '
          || 'em Meus Pedidos.'
        WHEN 'replace_similar' THEN
          'Faltou ' || NEW.original_name
          || '. Vamos substituir por um item equivalente, como '
          || 'você pediu no checkout.'
        ELSE
          'Faltou ' || NEW.original_name
          || '. Vamos remover o item, como você pediu no checkout.'
      END,
      'substitution:' || NEW.id || ':requested');
  ELSIF NEW.status <> OLD.status
        AND NEW.status IN ('applied', 'removed') THEN
    PERFORM public.my_orders_notify(
      NEW.order_id, v_order.user_id, 'order_substitution_decided',
      'Substituição resolvida no pedido ' || v_order.order_number,
      CASE WHEN NEW.status = 'applied' THEN
             'O item ' || NEW.original_name || ' foi substituído por '
             || coalesce(NEW.substitute_name, 'outro item') || '.'
           ELSE
             'O item ' || NEW.original_name
             || ' foi removido do pedido.'
      END,
      'substitution:' || NEW.id || ':' || NEW.status);
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.my_orders_notify_substitution()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS order_substitutions_notify
  ON public.order_substitutions;
CREATE TRIGGER order_substitutions_notify
  AFTER INSERT OR UPDATE OF status ON public.order_substitutions
  FOR EACH ROW
  EXECUTE FUNCTION public.my_orders_notify_substitution();

CREATE OR REPLACE FUNCTION public.my_orders_notify_info_request()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_order public.orders%ROWTYPE;
BEGIN
  SELECT * INTO v_order FROM public.orders o WHERE o.id = NEW.order_id;
  IF NOT FOUND OR v_order.user_id IS NULL THEN RETURN NEW; END IF;
  PERFORM public.my_orders_notify(
    NEW.order_id, v_order.user_id, 'order_info_requested',
    'A loja pediu uma confirmação do pedido '
      || v_order.order_number,
    'Responda em Meus Pedidos para não atrasar seu pedido.',
    'info:' || NEW.id || ':requested');
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.my_orders_notify_info_request()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS order_info_requests_notify
  ON public.order_customer_info_requests;
CREATE TRIGGER order_info_requests_notify
  AFTER INSERT ON public.order_customer_info_requests
  FOR EACH ROW
  EXECUTE FUNCTION public.my_orders_notify_info_request();

CREATE OR REPLACE FUNCTION public.my_orders_notify_cancellation()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_order public.orders%ROWTYPE;
BEGIN
  SELECT * INTO v_order FROM public.orders o WHERE o.id = NEW.order_id;
  IF NOT FOUND OR v_order.user_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' AND NEW.status = 'pending' THEN
    PERFORM public.my_orders_notify(
      NEW.order_id, v_order.user_id, 'order_cancellation_requested',
      'Cancelamento solicitado do pedido ' || v_order.order_number,
      'Recebemos sua solicitação e a loja vai decidir. '
        || 'Avisaremos por aqui.',
      'cancellation:' || NEW.id || ':requested');
  ELSIF TG_OP = 'UPDATE' AND NEW.status = 'rejected'
        AND OLD.status = 'pending' THEN
    -- Aprovado já gera order_cancelled pelo trigger de status.
    PERFORM public.my_orders_notify(
      NEW.order_id, v_order.user_id, 'order_cancellation_decided',
      'Cancelamento não aprovado do pedido '
        || v_order.order_number,
      'A loja não aprovou o cancelamento e seu pedido segue '
        || 'normalmente. Veja os detalhes em Meus Pedidos.',
      'cancellation:' || NEW.id || ':rejected');
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.my_orders_notify_cancellation()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS order_cancellation_requests_notify
  ON public.order_cancellation_requests;
CREATE TRIGGER order_cancellation_requests_notify
  AFTER INSERT OR UPDATE OF status
  ON public.order_cancellation_requests
  FOR EACH ROW
  EXECUTE FUNCTION public.my_orders_notify_cancellation();

COMMENT ON FUNCTION public.my_orders_list(integer, integer, text) IS
  'Fase 26: lista os pedidos do cliente autenticado (auth.uid) com pendências de substituição/info e can_review.';
COMMENT ON FUNCTION public.my_orders_get(uuid) IS
  'Fase 26: detalhe do próprio pedido com itens, timeline sanitizada, substituições, info solicitada, cancelamento, avaliação e ações. Sem notas internas.';
COMMENT ON FUNCTION public.my_orders_decide_substitution(
  uuid, uuid, text, text, text, text) IS
  'Fase 26: cliente aprova (substituto/remoção) ou recusa substituição pendente; diff congelado, total intacto, aplicar é da loja.';
COMMENT ON FUNCTION public.my_orders_request_cancellation(
  uuid, text, text) IS
  'Fase 26: solicita cancelamento; automático antes da separação sem pagamento capturado, pendente p/ loja em separação/pago, recusado depois de conferido.';
COMMENT ON FUNCTION public.my_orders_review_order(
  uuid, integer, text, text) IS
  'Fase 26: avaliação pós-entrega, uma por pedido, janela de 90 dias.';
COMMENT ON FUNCTION public.my_orders_respond_info_request(
  uuid, uuid, boolean, text, text) IS
  'Fase 26: cliente confirma ou corrige informação pedida pela loja.';
COMMENT ON FUNCTION public.guest_my_order_get(text) IS
  'Fase 26: detalhe do pedido do visitante pelo hash do token (service_role); token inválido/expirado/revogado = NULL.';
COMMENT ON FUNCTION public.admin_request_order_info(
  uuid, text, text, text, timestamptz) IS
  'Fase 26: loja pede confirmação/informação ao cliente do pedido.';
COMMENT ON FUNCTION public.admin_decide_cancellation_request(
  uuid, text, text) IS
  'Fase 26: loja aprova/recusa solicitação de cancelamento pendente; aprovar cancela pela porta operacional da 0016.';
