-- Fase 23 — Checkout profissional (Nexxa), unidade B (banco + servidor).
--
-- Incremental e NÃO destrutiva: nenhum dado existente é apagado. Faz:
--   cart_items        ganha variant_id/sale_mode/estimated_grams e a
--                     identidade da linha passa a ser
--                     (user, produto, variação, modo, gramas) — a PK
--                     legada (user_id, product_id) impedia duas linhas do
--                     mesmo produto (variações/pesos diferentes); ela vira
--                     PK substituta `id` + índice único da identidade,
--                     preservando todas as linhas atuais.
--   orders            ganha fulfillment_type (delivery/pickup),
--                     delivery_instructions, substitution_preference,
--                     delivery_cep, guest_token_hash (SÓ o SHA-256; o
--                     token em claro é devolvido uma única vez pelo
--                     servidor e nunca gravado) e checkout_fingerprint
--                     (SHA-256 do conteúdo canônico, p/ detectar reuso
--                     da mesma idempotency_key com carrinho diferente).
--                     delivery_address deixa de ser NOT NULL: retirada
--                     não tem endereço nem CEP nem frete (CHECKs).
--   abandoned_carts   carrinho abandonado com consentimento explícito:
--                     sem consentimento, contato NÃO é gravado (CHECK);
--                     status active/recovered/converted/expired/discarded;
--                     recuperação por token (só hash gravado).
--   checkout_attempts antiabuso: só o HASH da chave (IP/telefone nunca em
--                     claro), ação e instante; base do rate limit.
--   RPCs (service_role apenas):
--     place_order_checkout  wrapper que DELEGA para place_order_promo
--                     (0013) ou place_order legado — preço/estoque/
--                     capacidade continuam numa transação só, sem dupla
--                     criação; grava fulfillment/instruções/substituição/
--                     token/fingerprint no pedido criado e, na retirada,
--                     zera frete/endereço/CEP. Idempotência persistente:
--                     advisory lock por idempotency_key + pedido
--                     existente devolvido como duplicate (token NÃO é
--                     reemitido) e fingerprint divergente é conflito.
--     guest_order_lookup    pedido do visitante pelo hash do token.
--     abandoned_cart_upsert / abandoned_cart_recover
--     checkout_rate_limit   janela deslizante sobre checkout_attempts.
--
-- ATENÇÃO AO DEPLOY: migration NÃO aplicada em nenhum ambiente por esta
-- frente. Aplicar somente em ambiente explicitamente identificado, após
-- backup lógico com restore provado e homologação (regra do projeto);
-- produção exige autorização explícita separada e nunca o banco oficial
-- do NexaPDV. ORDEM: depois da 0013 (o wrapper delega p/ place_order_
-- promo quando ela existe; sem a 0013 ele delega p/ place_order e cupom
-- é recusado, nunca ignorado). Sem a 0014, o servidor cai no fluxo
-- legado honesto: entrega vende como antes (instruções/substituição vão
-- para notes), retirada retorna pickup_unavailable e nenhum token de
-- visitante é emitido — nada é simulado.
--
-- Retirada (pickup) e capacidade: a faixa (delivery_slots) é o recurso
-- compartilhado de preparo — retirada e entrega disputam a MESMA
-- capacidade da faixa, validada dentro do place_order delegado (lock
-- por data/faixa + contagem de pedidos não cancelados). A delegação usa
-- um CEP-âncora de uma zona ativa só para atravessar a validação de
-- zona do legado; o pedido gravado sai com delivery_cep/address NULL e
-- delivery_fee = 0, e desconto de frete grátis (free_shipping) não
-- vaza para a mercadoria: automático é removido do snapshot/resgate e
-- cupom de frete grátis em retirada derruba a transação
-- (invalid_coupon:not_applicable), como qualquer cupom inaplicável.

-- ---------------------------------------------------------------------------
-- cart_items: variação/modo/peso + identidade única da linha.
-- ---------------------------------------------------------------------------
ALTER TABLE public.cart_items
  ADD COLUMN IF NOT EXISTS id uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS variant_id text
    REFERENCES public.product_variants(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS sale_mode text NOT NULL DEFAULT 'unit',
  ADD COLUMN IF NOT EXISTS estimated_grams integer;

DO $$ BEGIN
  ALTER TABLE public.cart_items ADD CONSTRAINT cart_items_sale_mode_check
    CHECK (sale_mode IN ('unit', 'weight'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.cart_items ADD CONSTRAINT cart_items_estimated_grams_check
    CHECK (estimated_grams IS NULL OR estimated_grams BETWEEN 1 AND 1000000);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- Peso sem gramas (ou unidade com gramas) é linha ambígua: a identidade
-- abaixo não distinguiria dois pacotes de pesos diferentes.
DO $$ BEGIN
  ALTER TABLE public.cart_items ADD CONSTRAINT cart_items_weight_grams_check
    CHECK ((sale_mode = 'weight') = (estimated_grams IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Troca da PK preservando os dados: linhas atuais têm variant NULL,
-- sale_mode 'unit', gramas NULL — a identidade nova é um refinamento da
-- antiga, então nenhuma linha colide no índice único.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint
             WHERE conrelid = 'public.cart_items'::regclass
               AND contype = 'p'
               AND pg_get_constraintdef(oid) LIKE '%user_id%product_id%') THEN
    ALTER TABLE public.cart_items DROP CONSTRAINT cart_items_pkey;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conrelid = 'public.cart_items'::regclass
                   AND contype = 'p') THEN
    ALTER TABLE public.cart_items ADD CONSTRAINT cart_items_pkey PRIMARY KEY (id);
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS cart_items_line_identity_key
  ON public.cart_items (
    user_id, product_id, coalesce(variant_id, ''), sale_mode,
    coalesce(estimated_grams, 0));
CREATE INDEX IF NOT EXISTS cart_items_user_idx
  ON public.cart_items (user_id, updated_at DESC);

-- Variação precisa pertencer ao produto da linha (FK sozinha não garante).
CREATE OR REPLACE FUNCTION public.validate_cart_item_variant()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NEW.variant_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.product_variants v
    WHERE v.id = NEW.variant_id AND v.product_id = NEW.product_id) THEN
    RAISE EXCEPTION 'cart_item_variant_mismatch' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.validate_cart_item_variant()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS cart_items_variant_guard ON public.cart_items;
CREATE TRIGGER cart_items_variant_guard
  BEFORE INSERT OR UPDATE OF product_id, variant_id ON public.cart_items
  FOR EACH ROW EXECUTE FUNCTION public.validate_cart_item_variant();

-- ---------------------------------------------------------------------------
-- orders: fulfillment, instruções, substituição, CEP, token, fingerprint.
-- ---------------------------------------------------------------------------
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS fulfillment_type text NOT NULL DEFAULT 'delivery',
  ADD COLUMN IF NOT EXISTS delivery_instructions text,
  ADD COLUMN IF NOT EXISTS substitution_preference text NOT NULL
    DEFAULT 'contact_me',
  ADD COLUMN IF NOT EXISTS delivery_cep text,
  ADD COLUMN IF NOT EXISTS guest_token_hash text,
  ADD COLUMN IF NOT EXISTS checkout_fingerprint text;

-- Retirada não tem endereço: a coluna passa a aceitar NULL e os CHECKs
-- abaixo amarram endereço/CEP/frete ao tipo de fulfillment.
ALTER TABLE public.orders ALTER COLUMN delivery_address DROP NOT NULL;

DO $$ BEGIN
  ALTER TABLE public.orders ADD CONSTRAINT orders_fulfillment_type_check
    CHECK (fulfillment_type IN ('delivery', 'pickup'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.orders ADD CONSTRAINT orders_substitution_preference_check
    CHECK (substitution_preference IN
      ('contact_me', 'replace_similar', 'remove_item'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.orders ADD CONSTRAINT orders_delivery_instructions_check
    CHECK (delivery_instructions IS NULL
      OR char_length(delivery_instructions) <= 500);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.orders ADD CONSTRAINT orders_delivery_cep_check
    CHECK (delivery_cep IS NULL OR delivery_cep ~ '^[0-9]{8}$');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.orders ADD CONSTRAINT orders_guest_token_hash_check
    CHECK (guest_token_hash IS NULL
      OR guest_token_hash ~ '^[0-9a-f]{64}$');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.orders ADD CONSTRAINT orders_checkout_fingerprint_check
    CHECK (checkout_fingerprint IS NULL
      OR checkout_fingerprint ~ '^[0-9a-f]{64}$');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- Entrega exige endereço; retirada não carrega endereço/CEP nem frete.
-- (O wrapper delega com valores temporários e corrige no MESMO UPDATE
-- que marca pickup, então o CHECK nunca vê estado intermediário.)
DO $$ BEGIN
  ALTER TABLE public.orders ADD CONSTRAINT orders_fulfillment_shape_check
    CHECK (
      (fulfillment_type = 'delivery' AND delivery_address IS NOT NULL)
      OR (fulfillment_type = 'pickup' AND delivery_address IS NULL
          AND delivery_cep IS NULL AND delivery_fee = 0));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE UNIQUE INDEX IF NOT EXISTS orders_guest_token_hash_key
  ON public.orders (guest_token_hash) WHERE guest_token_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS orders_checkout_fingerprint_idx
  ON public.orders (checkout_fingerprint, created_at DESC)
  WHERE checkout_fingerprint IS NOT NULL;
CREATE INDEX IF NOT EXISTS orders_fulfillment_slot_idx
  ON public.orders (fulfillment_type, delivery_date, delivery_slot)
  WHERE status <> 'cancelled';

COMMENT ON COLUMN public.orders.guest_token_hash IS
  'SHA-256 (hex) do token de acompanhamento do visitante. O token em claro só existe na resposta única do placeOrder; nunca gravado.';
COMMENT ON COLUMN public.orders.checkout_fingerprint IS
  'SHA-256 (hex) do conteúdo canônico do checkout (telefone/itens/faixa/fulfillment/cupom), sem PII em claro.';

-- ---------------------------------------------------------------------------
-- abandoned_carts: consentimento manda no contato; recuperação por token.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.abandoned_carts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL,
  user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  -- SHA-256 da sessão do navegador: a sessão em claro nunca é gravada.
  session_key_hash text NOT NULL CHECK (session_key_hash ~ '^[0-9a-f]{64}$'),
  customer_name text CHECK (customer_name IS NULL
    OR char_length(customer_name) BETWEEN 2 AND 120),
  customer_phone text CHECK (customer_phone IS NULL
    OR char_length(customer_phone) <= 30),
  customer_email text CHECK (customer_email IS NULL
    OR char_length(customer_email) <= 254),
  -- Consentimento explícito p/ contato de recuperação (LGPD). Sem ele,
  -- telefone/e-mail NÃO são gravados (CHECK abaixo + RPC + servidor).
  consent boolean NOT NULL DEFAULT false,
  consent_at timestamptz,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'recovered', 'converted', 'expired', 'discarded')),
  -- Snapshot das linhas {product_id, variant_id?, quantity,
  -- estimated_grams?}: preço NÃO é confiado daqui, é recalculado na volta.
  items jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) <= 200),
  subtotal_cents integer NOT NULL DEFAULT 0 CHECK (subtotal_cents >= 0),
  fulfillment_type text NOT NULL DEFAULT 'delivery'
    CHECK (fulfillment_type IN ('delivery', 'pickup')),
  -- SHA-256 do token do link de recuperação; emitido uma vez.
  recovery_token_hash text CHECK (recovery_token_hash IS NULL
    OR recovery_token_hash ~ '^[0-9a-f]{64}$'),
  recovered_at timestamptz,
  converted_order_id uuid REFERENCES public.orders(id) ON DELETE SET NULL,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 days'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT abandoned_carts_consent_contact_check
    CHECK (consent OR (customer_phone IS NULL AND customer_email IS NULL)),
  CONSTRAINT abandoned_carts_consent_at_check
    CHECK ((consent AND consent_at IS NOT NULL) OR NOT consent)
);
-- Uma linha ativa por sessão: upsert atualiza, não empilha.
CREATE UNIQUE INDEX IF NOT EXISTS abandoned_carts_active_session_key
  ON public.abandoned_carts (session_key_hash) WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS abandoned_carts_recovery_token_key
  ON public.abandoned_carts (recovery_token_hash)
  WHERE recovery_token_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS abandoned_carts_status_idx
  ON public.abandoned_carts (status, last_seen_at DESC);
REVOKE ALL ON public.abandoned_carts FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.abandoned_carts TO service_role;
ALTER TABLE public.abandoned_carts ENABLE ROW LEVEL SECURITY;
-- Sem policies: só service_role (server functions) lê/escreve.
DROP TRIGGER IF EXISTS abandoned_carts_updated_at ON public.abandoned_carts;
CREATE TRIGGER abandoned_carts_updated_at
  BEFORE UPDATE ON public.abandoned_carts
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ---------------------------------------------------------------------------
-- checkout_attempts: antiabuso sem PII (só hash da chave + ação + hora).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.checkout_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_key_hash text NOT NULL CHECK (attempt_key_hash ~ '^[0-9a-f]{64}$'),
  action text NOT NULL CHECK (action IN
    ('place_order', 'quote', 'cep_lookup', 'guest_lookup', 'abandoned_cart')),
  order_id uuid REFERENCES public.orders(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS checkout_attempts_key_idx
  ON public.checkout_attempts (attempt_key_hash, action, created_at DESC);
CREATE INDEX IF NOT EXISTS checkout_attempts_created_idx
  ON public.checkout_attempts (created_at);
REVOKE ALL ON public.checkout_attempts FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.checkout_attempts TO service_role;
ALTER TABLE public.checkout_attempts ENABLE ROW LEVEL SECURITY;
-- Sem policies: só service_role. Retenção: checkout_rate_limit apaga
-- oportunisticamente as linhas da chave com mais de 7 dias.

-- ---------------------------------------------------------------------------
-- checkout_rate_limit: janela deslizante. Conta as tentativas PERMITIDAS
-- da chave+ação na janela; se couber, registra esta e permite. Tentativa
-- bloqueada não é registrada (senão o spam manteria a janela cheia para
-- sempre). Advisory lock por chave+ação serializa contar+inserir.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.checkout_rate_limit(
  _attempt_key_hash text, _action text,
  _limit integer, _window_seconds integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  used integer;
  oldest timestamptz;
BEGIN
  IF _attempt_key_hash IS NULL OR _attempt_key_hash !~ '^[0-9a-f]{64}$'
     OR _limit IS NULL OR _limit < 1 OR _limit > 10000
     OR _window_seconds IS NULL OR _window_seconds < 1
     OR _window_seconds > 86400 THEN
    RETURN jsonb_build_object('allowed', false, 'error', 'invalid_rate_limit');
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtext('checkout-rate:' || _action || ':' || _attempt_key_hash));
  -- Retenção oportunista da própria chave (sem cron).
  DELETE FROM public.checkout_attempts
  WHERE attempt_key_hash = _attempt_key_hash
    AND created_at < now() - interval '7 days';
  SELECT count(*), min(created_at) INTO used, oldest
  FROM public.checkout_attempts
  WHERE attempt_key_hash = _attempt_key_hash AND action = _action
    AND created_at > now() - make_interval(secs => _window_seconds);
  IF used >= _limit THEN
    RETURN jsonb_build_object(
      'allowed', false, 'remaining', 0,
      'retry_after_seconds', GREATEST(1, ceil(extract(epoch FROM
        (oldest + make_interval(secs => _window_seconds) - now())))::integer));
  END IF;
  INSERT INTO public.checkout_attempts (attempt_key_hash, action)
  VALUES (_attempt_key_hash, _action);
  RETURN jsonb_build_object(
    'allowed', true, 'remaining', _limit - used - 1,
    'retry_after_seconds', 0);
END $$;
REVOKE ALL ON FUNCTION public.checkout_rate_limit(text, text, integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.checkout_rate_limit(text, text, integer, integer)
  TO service_role;

-- ---------------------------------------------------------------------------
-- guest_order_lookup: acompanhamento do visitante pelo HASH do token.
-- Devolve só o necessário p/ acompanhar (sem telefone/endereço/CEP):
-- quem tem o token já é o dono do pedido, mas minimizar não custa.
-- Token desconhecido/malformado -> NULL (sem distinguir os dois casos).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guest_order_lookup(_guest_token_hash text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  ord public.orders;
  items jsonb;
BEGIN
  IF _guest_token_hash IS NULL OR _guest_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;
  SELECT * INTO ord FROM public.orders
  WHERE guest_token_hash = _guest_token_hash;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'product_id', oi.product_id, 'name', oi.product_name,
           'variant_name', oi.variant_name, 'quantity', oi.quantity,
           'unit_price', oi.unit_price, 'subtotal', oi.subtotal,
           'sale_mode', oi.sale_mode, 'estimated_grams', oi.estimated_grams)
         ORDER BY oi.product_name), '[]'::jsonb)
  INTO items FROM public.order_items oi WHERE oi.order_id = ord.id;
  RETURN jsonb_build_object(
    'id', ord.id, 'order_number', ord.order_number, 'status', ord.status,
    'customer_name', ord.customer_name,
    'fulfillment_type', ord.fulfillment_type,
    'delivery_date', ord.delivery_date, 'delivery_slot', ord.delivery_slot,
    'delivery_instructions', ord.delivery_instructions,
    'substitution_preference', ord.substitution_preference,
    'payment_method', ord.payment_method,
    'subtotal', ord.subtotal, 'delivery_fee', ord.delivery_fee,
    'discount', ord.discount, 'total', ord.total,
    'notes', ord.notes, 'created_at', ord.created_at, 'items', items);
END $$;
REVOKE ALL ON FUNCTION public.guest_order_lookup(text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guest_order_lookup(text) TO service_role;

-- ---------------------------------------------------------------------------
-- abandoned_cart_upsert: uma linha ativa por sessão (lock + índice
-- parcial). Sem consentimento o contato é DESCARTADO aqui também (o
-- servidor já descarta; o CHECK é a última linha). O token de
-- recuperação só é gravado quando ainda não existe um: link já enviado
-- continua válido e o servidor só devolve o token quando
-- recovery_token_created = true (emissão única).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.abandoned_cart_upsert(
  _session_key_hash text, _user_id uuid, _store_id uuid,
  _customer_name text, _customer_phone text, _customer_email text,
  _consent boolean, _items jsonb, _subtotal_cents integer,
  _fulfillment_type text, _recovery_token_hash text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  row public.abandoned_carts;
  token_created boolean := false;
BEGIN
  IF _session_key_hash IS NULL OR _session_key_hash !~ '^[0-9a-f]{64}$'
     OR jsonb_typeof(coalesce(_items, 'null'::jsonb)) <> 'array'
     OR jsonb_array_length(_items) > 200 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_abandoned_cart');
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtext('abandoned-cart:' || _session_key_hash));
  -- Expira a ativa vencida da sessão antes de decidir (sem cron).
  UPDATE public.abandoned_carts SET status = 'expired'
  WHERE session_key_hash = _session_key_hash AND status = 'active'
    AND expires_at <= now();
  SELECT * INTO row FROM public.abandoned_carts
  WHERE session_key_hash = _session_key_hash AND status = 'active'
  FOR UPDATE;
  IF FOUND THEN
    token_created := row.recovery_token_hash IS NULL
      AND _recovery_token_hash IS NOT NULL AND coalesce(_consent, false);
    UPDATE public.abandoned_carts SET
      store_id = coalesce(_store_id, store_id),
      user_id = coalesce(_user_id, user_id),
      customer_name = coalesce(nullif(trim(coalesce(_customer_name, '')), ''),
                               customer_name),
      customer_phone = CASE WHEN coalesce(_consent, false)
        THEN nullif(trim(coalesce(_customer_phone, '')), '') ELSE NULL END,
      customer_email = CASE WHEN coalesce(_consent, false)
        THEN nullif(trim(coalesce(_customer_email, '')), '') ELSE NULL END,
      consent = coalesce(_consent, false),
      consent_at = CASE WHEN coalesce(_consent, false)
        THEN coalesce(consent_at, now()) ELSE NULL END,
      items = _items,
      subtotal_cents = GREATEST(coalesce(_subtotal_cents, 0), 0),
      fulfillment_type = CASE WHEN _fulfillment_type IN ('delivery', 'pickup')
        THEN _fulfillment_type ELSE fulfillment_type END,
      recovery_token_hash = CASE WHEN token_created
        THEN _recovery_token_hash ELSE recovery_token_hash END,
      last_seen_at = now(),
      expires_at = now() + interval '30 days'
    WHERE id = row.id
    RETURNING * INTO row;
  ELSE
    token_created := _recovery_token_hash IS NOT NULL
      AND coalesce(_consent, false);
    INSERT INTO public.abandoned_carts (
      store_id, user_id, session_key_hash, customer_name, customer_phone,
      customer_email, consent, consent_at, items, subtotal_cents,
      fulfillment_type, recovery_token_hash)
    VALUES (
      _store_id, _user_id, _session_key_hash,
      nullif(trim(coalesce(_customer_name, '')), ''),
      CASE WHEN coalesce(_consent, false)
        THEN nullif(trim(coalesce(_customer_phone, '')), '') ELSE NULL END,
      CASE WHEN coalesce(_consent, false)
        THEN nullif(trim(coalesce(_customer_email, '')), '') ELSE NULL END,
      coalesce(_consent, false),
      CASE WHEN coalesce(_consent, false) THEN now() END,
      _items, GREATEST(coalesce(_subtotal_cents, 0), 0),
      CASE WHEN _fulfillment_type IN ('delivery', 'pickup')
        THEN _fulfillment_type ELSE 'delivery' END,
      CASE WHEN token_created THEN _recovery_token_hash END)
    RETURNING * INTO row;
  END IF;
  RETURN jsonb_build_object(
    'ok', true, 'id', row.id, 'status', row.status,
    'consent', row.consent,
    'recovery_token_created', token_created,
    'expires_at', row.expires_at);
END $$;
REVOKE ALL ON FUNCTION public.abandoned_cart_upsert(
  text, uuid, uuid, text, text, text, boolean, jsonb, integer, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.abandoned_cart_upsert(
  text, uuid, uuid, text, text, text, boolean, jsonb, integer, text, text)
  TO service_role;

-- ---------------------------------------------------------------------------
-- abandoned_cart_recover: link de recuperação (hash). Só recupera com
-- consentimento vigente e dentro da validade; repetir o clique devolve
-- os itens de novo (already_recovered) sem mudar estado. Convertido/
-- expirado/descartado/sem consentimento -> NULL, sem distinguir.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.abandoned_cart_recover(
  _recovery_token_hash text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  row public.abandoned_carts;
  already boolean := false;
BEGIN
  IF _recovery_token_hash IS NULL
     OR _recovery_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;
  SELECT * INTO row FROM public.abandoned_carts
  WHERE recovery_token_hash = _recovery_token_hash
  FOR UPDATE;
  IF NOT FOUND OR NOT row.consent OR row.expires_at <= now()
     OR row.status NOT IN ('active', 'recovered') THEN
    RETURN NULL;
  END IF;
  already := row.status = 'recovered';
  IF NOT already THEN
    UPDATE public.abandoned_carts
    SET status = 'recovered', recovered_at = now(), last_seen_at = now()
    WHERE id = row.id
    RETURNING * INTO row;
  END IF;
  RETURN jsonb_build_object(
    'ok', true, 'id', row.id, 'status', row.status,
    'already_recovered', already, 'items', row.items,
    'subtotal_cents', row.subtotal_cents,
    'fulfillment_type', row.fulfillment_type,
    'customer_name', row.customer_name);
END $$;
REVOKE ALL ON FUNCTION public.abandoned_cart_recover(text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.abandoned_cart_recover(text) TO service_role;

-- ---------------------------------------------------------------------------
-- place_order_checkout: wrapper da Fase 23. NÃO reimplementa preço/
-- estoque/faixa: delega para place_order_promo (0013, com cupom e
-- promoções automáticas) ou place_order legado, na MESMA transação —
-- ou nasce um pedido completo, ou não nasce nenhum (sem dupla criação).
-- Depois da delegação grava fulfillment/instruções/substituição/CEP/
-- guest_token_hash/fingerprint e, na retirada, zera frete/endereço/CEP
-- e remove desconto de frete grátis que não faz sentido sem entrega.
-- Idempotência: advisory lock por chave serializa tentativas
-- concorrentes; pedido existente volta como duplicate SEM reemitir
-- token e sem sobrescrever os campos do checkout original; mesma chave
-- com fingerprint diferente é idempotency_conflict (nada novo nasce).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.place_order_checkout(
  _idempotency_key uuid, _user_id uuid, _customer_name text,
  _customer_phone text, _cep text, _delivery_address text,
  _delivery_date date, _delivery_slot text, _payment_method text,
  _notes text, _items jsonb, _coupon_code text DEFAULT NULL,
  _fulfillment_type text DEFAULT 'delivery',
  _delivery_instructions text DEFAULT NULL,
  _substitution_preference text DEFAULT 'contact_me',
  _guest_token_hash text DEFAULT NULL,
  _checkout_fingerprint text DEFAULT NULL,
  _abandoned_session_key_hash text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  fulfillment text := coalesce(nullif(trim(coalesce(_fulfillment_type, '')), ''),
                               'delivery');
  substitution text := coalesce(
    nullif(trim(coalesce(_substitution_preference, '')), ''), 'contact_me');
  coupon text := nullif(upper(trim(coalesce(_coupon_code, ''))), '');
  cep_digits text := regexp_replace(coalesce(_cep, ''), '\D', '', 'g');
  delegate_cep text;
  delegate_address text;
  existing public.orders;
  ord public.orders;
  result jsonb;
  applied jsonb := '[]'::jsonb;
  shipping_discount_cents integer := 0;
  has_promo boolean := to_regprocedure(
    'public.place_order_promo(uuid,uuid,text,text,text,text,date,text,text,text,jsonb,text)')
    IS NOT NULL;
BEGIN
  IF fulfillment NOT IN ('delivery', 'pickup')
     OR substitution NOT IN ('contact_me', 'replace_similar', 'remove_item')
     OR (_guest_token_hash IS NOT NULL
         AND _guest_token_hash !~ '^[0-9a-f]{64}$')
     OR (_checkout_fingerprint IS NOT NULL
         AND _checkout_fingerprint !~ '^[0-9a-f]{64}$')
     OR (_abandoned_session_key_hash IS NOT NULL
         AND _abandoned_session_key_hash !~ '^[0-9a-f]{64}$')
     OR char_length(coalesce(_delivery_instructions, '')) > 500 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_checkout');
  END IF;
  IF fulfillment = 'delivery'
     AND (length(cep_digits) <> 8
          OR nullif(trim(coalesce(_delivery_address, '')), '') IS NULL) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_checkout');
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('place-order-checkout:' || _idempotency_key::text));
  SELECT * INTO existing FROM public.orders
  WHERE idempotency_key = _idempotency_key;
  IF FOUND THEN
    IF existing.checkout_fingerprint IS NOT NULL
       AND _checkout_fingerprint IS NOT NULL
       AND existing.checkout_fingerprint <> _checkout_fingerprint THEN
      RETURN jsonb_build_object(
        'ok', false, 'error', 'idempotency_conflict', 'id', existing.id,
        'order_number', existing.order_number);
    END IF;
    IF has_promo AND to_regclass('public.order_promotions') IS NOT NULL THEN
      EXECUTE 'SELECT coalesce(jsonb_agg(jsonb_build_object('
        || '''promotion_id'', op.promotion_id, ''name'', op.promotion_name,'
        || '''type'', op.promotion_type, ''coupon_code'', op.coupon_code,'
        || '''discount_cents'', op.discount_cents) ORDER BY op.created_at),'
        || '''[]''::jsonb) FROM public.order_promotions op WHERE op.order_id = $1'
        INTO applied USING existing.id;
    END IF;
    RETURN jsonb_build_object(
      'ok', true, 'duplicate', true, 'id', existing.id,
      'order_number', existing.order_number, 'subtotal', existing.subtotal,
      'delivery_fee', existing.delivery_fee, 'discount', existing.discount,
      'total', existing.total, 'coupon_code', coupon,
      'promotions', applied, 'fulfillment_type', existing.fulfillment_type,
      'guest_token_set', existing.guest_token_hash IS NOT NULL);
  END IF;

  IF fulfillment = 'pickup' THEN
    -- CEP-âncora só p/ atravessar a validação de zona do legado; o
    -- pedido final sai sem CEP/endereço/frete (UPDATE abaixo). Sem
    -- nenhuma zona ativa não há como delegar: erro honesto, sem simular.
    SELECT cep_start INTO delegate_cep FROM public.delivery_zones
    WHERE active ORDER BY fee_override NULLS LAST, cep_start LIMIT 1;
    IF delegate_cep IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'error', 'pickup_unavailable');
    END IF;
    delegate_address := 'Retirada na loja';
  ELSE
    delegate_cep := cep_digits;
    delegate_address := _delivery_address;
  END IF;

  IF has_promo THEN
    result := public.place_order_promo(
      _idempotency_key, _user_id, _customer_name, _customer_phone,
      delegate_cep, delegate_address, _delivery_date, _delivery_slot,
      _payment_method, _notes, _items, coupon);
  ELSE
    IF coupon IS NOT NULL THEN
      -- Sem a 0013, cupom nunca é ignorado em silêncio.
      RAISE EXCEPTION 'invalid_coupon:coupon_unavailable';
    END IF;
    result := public.place_order(
      _idempotency_key, _user_id, _customer_name, _customer_phone,
      delegate_cep, delegate_address, _delivery_date, _delivery_slot,
      _payment_method, _notes, _items);
  END IF;
  IF coalesce((result->>'ok')::boolean, false) IS NOT TRUE THEN
    RETURN result;
  END IF;
  IF coalesce((result->>'duplicate')::boolean, false) THEN
    -- Corrida resolvida no legado (chave criada fora deste wrapper):
    -- não sobrescreve checkout/token do pedido original.
    SELECT * INTO existing FROM public.orders
    WHERE id = (result->>'id')::uuid;
    RETURN result || jsonb_build_object(
      'fulfillment_type', existing.fulfillment_type,
      'guest_token_set', existing.guest_token_hash IS NOT NULL);
  END IF;

  SELECT * INTO ord FROM public.orders
  WHERE id = (result->>'id')::uuid FOR UPDATE;

  IF fulfillment = 'pickup' AND has_promo
     AND to_regclass('public.order_promotions') IS NOT NULL THEN
    -- Cupom de frete grátis em retirada: inaplicável, derruba tudo
    -- (mesma semântica de qualquer cupom inaplicável da 0013).
    IF coupon IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.order_promotions op
      JOIN public.promotions p ON p.id = op.promotion_id
      WHERE op.order_id = ord.id AND op.coupon_code = coupon
        AND p.type = 'free_shipping') THEN
      RAISE EXCEPTION 'invalid_coupon:not_applicable';
    END IF;
    -- Automática de frete grátis: sai do snapshot e libera o resgate,
    -- para o desconto não vazar do frete (zerado) p/ a mercadoria.
    SELECT coalesce(sum(op.discount_cents), 0)::integer
    INTO shipping_discount_cents
    FROM public.order_promotions op
    JOIN public.promotions p ON p.id = op.promotion_id
    WHERE op.order_id = ord.id AND p.type = 'free_shipping';
    IF shipping_discount_cents > 0 THEN
      UPDATE public.promotion_redemptions r
      SET status = 'released', released_at = now(),
          release_reason = 'pickup_no_shipping'
      FROM public.promotions p
      WHERE r.order_id = ord.id AND r.status = 'redeemed'
        AND p.id = r.promotion_id AND p.type = 'free_shipping';
      DELETE FROM public.order_promotions op
      USING public.promotions p
      WHERE op.order_id = ord.id AND p.id = op.promotion_id
        AND p.type = 'free_shipping';
      applied := coalesce((
        SELECT jsonb_agg(elem) FROM jsonb_array_elements(
          coalesce(result->'promotions', '[]'::jsonb)) elem
        WHERE elem->>'type' <> 'free_shipping'), '[]'::jsonb);
      result := result || jsonb_build_object('promotions', applied);
    END IF;
  END IF;

  UPDATE public.orders SET
    fulfillment_type = fulfillment,
    delivery_instructions =
      nullif(trim(coalesce(_delivery_instructions, '')), ''),
    substitution_preference = substitution,
    delivery_cep = CASE WHEN fulfillment = 'pickup' THEN NULL
                        ELSE cep_digits END,
    delivery_address = CASE WHEN fulfillment = 'pickup' THEN NULL
                            ELSE delivery_address END,
    delivery_fee = CASE WHEN fulfillment = 'pickup' THEN 0
                        ELSE delivery_fee END,
    discount = CASE WHEN fulfillment = 'pickup'
      THEN GREATEST(0, round(discount
             - shipping_discount_cents / 100.0, 2))
      ELSE discount END,
    total = CASE WHEN fulfillment = 'pickup'
      THEN GREATEST(0, round(subtotal
             - GREATEST(0, round(discount
                 - shipping_discount_cents / 100.0, 2)), 2))
      ELSE total END,
    guest_token_hash = coalesce(guest_token_hash, _guest_token_hash),
    checkout_fingerprint =
      coalesce(checkout_fingerprint, _checkout_fingerprint)
  WHERE id = ord.id
  RETURNING * INTO ord;

  IF _abandoned_session_key_hash IS NOT NULL THEN
    UPDATE public.abandoned_carts
    SET status = 'converted', converted_order_id = ord.id,
        last_seen_at = now()
    WHERE session_key_hash = _abandoned_session_key_hash
      AND status IN ('active', 'recovered');
  END IF;

  RETURN result || jsonb_build_object(
    'subtotal', ord.subtotal, 'delivery_fee', ord.delivery_fee,
    'discount', ord.discount, 'total', ord.total,
    'fulfillment_type', ord.fulfillment_type,
    'guest_token_set', ord.guest_token_hash IS NOT NULL);
END $$;
REVOKE ALL ON FUNCTION public.place_order_checkout(
  uuid, uuid, text, text, text, text, date, text, text, text, jsonb, text,
  text, text, text, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.place_order_checkout(
  uuid, uuid, text, text, text, text, date, text, text, text, jsonb, text,
  text, text, text, text, text, text)
  TO service_role;
