-- Fase 24 — Pagamentos e conciliação (Nexxa).
--
-- Incremental e NÃO destrutiva: nenhum dado existente é apagado e o
-- fluxo atual (pagar na entrega/retirada) continua valendo sem nenhuma
-- integração ligada. Cria:
--   payment_provider_configs  provedor por loja: nasce provider NULL e
--                     enabled=false (integração DESATIVADA), environment
--                     sandbox/production, secret_ref/webhook_secret_ref
--                     guardam SÓ O NOME da variável/cofre — credencial
--                     NUNCA mora no banco, no git ou na UI.
--   payment_methods_config    métodos habilitados por loja (fonte da
--                     verdade dos métodos, sem duplicar em jsonb):
--                     presenciais (cash/card_on_delivery/pix) nascem
--                     HABILITADOS, preservando o fluxo atual; online
--                     (pix_online/card_online) nascem DESABILITADOS.
--   payment_transactions      cobrança de um pedido com status
--                     FINANCEIRO próprio (separado de orders.status),
--                     valores em centavos, idempotência, QR Pix,
--                     checkout hospedado, troco e sandbox.
--   payment_events            inbox de webhook idempotente
--                     (unique provider+provider_event_id), assinatura
--                     válida/inválida, só HASH do payload + payload
--                     sanitizado sem segredo e sem dado de cartão.
--   payment_refunds           estornos solicitados/processados.
--   reconciliation_entries    divergências provedor × local.
--   payment_audit_log         auditoria imutável (admin/sistema/webhook).
-- e as RPCs (service_role apenas):
--   record_payment_event        webhook normalizado pelo servidor:
--                     valida assinatura/valor/pedido/transição, é
--                     idempotente (duplicado não reprocessa) e evento
--                     fora de ordem não regride o status financeiro.
--   manual_confirm_presencial   admin confirma recebimento presencial
--                     (entrega/retirada: dinheiro, cartão na maquininha
--                     ou Pix presencial) pelo total do PEDIDO, nunca
--                     por valor vindo do cliente.
--   request_refund              admin solicita estorno; online fica
--                     'requested' até o webhook confirmar, presencial
--                     é registrado como devolução já feita.
--
-- ATENÇÃO AO DEPLOY: migration NÃO aplicada em nenhum ambiente por esta
-- frente. Aplicar somente em ambiente explicitamente identificado, após
-- backup lógico com restore provado e homologação (regra do projeto,
-- mesma da 0008–0014); produção exige autorização explícita separada e
-- nunca o banco oficial do NexaPDV. ORDEM: aplicar DEPOIS da 0014
-- (Fase 23) — manual_confirm_presencial lê orders.fulfillment_type e
-- orders.payment_method passa a aceitar pix_online/card_online. Sem a
-- 0015, o app continua vendendo só no presencial (fallback honesto):
-- nenhum pagamento online é simulado como confirmado.
--
-- Decisões desta fase:
--   * Dinheiro em CENTAVOS inteiros (*_cents); orders.total continua
--     numeric(10,2) em reais — conversão uma única vez na RPC
--     (round(total*100)). net_cents = amount_cents - fee_cents (CHECK),
--     refunded_cents <= amount_cents (CHECK), nenhum valor negativo.
--   * NENHUMA coluna de cartão existe (sem PAN/CVV/validade/portador):
--     cartão online é só checkout HOSPEDADO do provedor
--     (hosted_checkout_url https); o dado do cartão nunca passa por
--     aqui. jsonb de config/payload/detalhe com chave de segredo ou de
--     cartão é barrado por CHECK recursivo.
--   * Status financeiro é separado do status operacional do pedido:
--     webhook NUNCA muda orders.status; pedido pago e pedido entregue
--     são fatos diferentes, conciliados à parte.
--   * Ligar a integração exige provider + secret_ref +
--     credentials_configured; em production exige também
--     homologated_at. Configurar ≠ homologar ≠ ligar em produção
--     (mesmo portão da Fase 21). Sandbox nasce como padrão.
--   * Escrita é só RPC SECURITY DEFINER ou service_role: admin LÊ tudo
--     (RLS has_role), cliente lê só a própria transação/estorno (sem
--     segredo, porque segredo não existe na tabela), ninguém escreve
--     direto via PostgREST. Métodos habilitados são leitura pública
--     (o checkout do visitante precisa listar), sem nenhum segredo.

-- ---------------------------------------------------------------------------
-- Validador jsonb: chave de segredo OU de cartão em qualquer nível.
-- secret_ref/webhook_secret_ref (só o nome) e flags booleanas como
-- credentials_configured NÃO são barrados; o valor do segredo e dado de
-- cartão (PAN/CVV) são.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.payment_jsonb_has_forbidden_keys(_value jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE SET search_path = public AS $$
DECLARE k text; v jsonb; normalized text;
BEGIN
  IF _value IS NULL THEN RETURN false; END IF;
  IF jsonb_typeof(_value) = 'object' THEN
    FOR k, v IN SELECT key, value FROM jsonb_each(_value) LOOP
      normalized := regexp_replace(lower(k), '[^a-z0-9]', '', 'g');
      IF normalized IN ('password', 'passwd', 'secret', 'clientsecret',
          'token', 'accesstoken', 'refreshtoken', 'apikey', 'apisecret',
          'authorization', 'privatekey', 'credential', 'credentials',
          'hmacsecret', 'webhooksecret', 'sessioncookie', 'cookie',
          'pan', 'cardnumber', 'cardnum', 'cardpan', 'cvv', 'cvc',
          'cvv2', 'securitycode', 'cardexpiry', 'cardexpiration',
          'cardholder', 'cardholdername', 'trackdata') THEN
        RETURN true;
      END IF;
      IF public.payment_jsonb_has_forbidden_keys(v) THEN RETURN true; END IF;
    END LOOP;
  ELSIF jsonb_typeof(_value) = 'array' THEN
    FOR v IN SELECT value FROM jsonb_array_elements(_value) LOOP
      IF public.payment_jsonb_has_forbidden_keys(v) THEN RETURN true; END IF;
    END LOOP;
  END IF;
  RETURN false;
END $$;
REVOKE EXECUTE ON FUNCTION public.payment_jsonb_has_forbidden_keys(jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.payment_jsonb_has_forbidden_keys(jsonb)
  TO authenticated, service_role;

-- Transições do status FINANCEIRO (espelho de payment-schemas.ts).
-- failed/expired/cancelled/refunded são terminais; evento fora de ordem
-- (ex.: 'processing' depois de 'paid') nunca regride a transação.
CREATE OR REPLACE FUNCTION public.payment_status_transition_ok(
  _from text, _to text
) RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT _from = _to OR (_from, _to) IN (
    ('pending', 'processing'), ('pending', 'authorized'),
    ('pending', 'paid'), ('pending', 'failed'),
    ('pending', 'expired'), ('pending', 'cancelled'),
    ('processing', 'authorized'), ('processing', 'paid'),
    ('processing', 'failed'), ('processing', 'expired'),
    ('processing', 'cancelled'),
    ('authorized', 'paid'), ('authorized', 'failed'),
    ('authorized', 'cancelled'), ('authorized', 'refunded'),
    ('paid', 'partially_refunded'), ('paid', 'refunded'),
    ('paid', 'disputed'),
    ('partially_refunded', 'refunded'),
    ('partially_refunded', 'disputed'),
    ('disputed', 'paid'), ('disputed', 'partially_refunded'),
    ('disputed', 'refunded'))
$$;
REVOKE EXECUTE ON FUNCTION public.payment_status_transition_ok(text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.payment_status_transition_ok(text, text)
  TO service_role;

-- ---------------------------------------------------------------------------
-- payment_provider_configs: uma configuração por loja (store_id NULL =
-- padrão global). Nasce desativada e sem provedor; o seed abaixo grava
-- exatamente esse estado inicial.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payment_provider_configs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL,
  -- NULL = nenhum provedor escolhido (estado inicial). Slug livre: o
  -- provedor concreto é decisão de homologação, não desta migration.
  provider text CHECK (provider IS NULL
    OR provider ~ '^[a-z][a-z0-9_-]{1,63}$'),
  display_name text CHECK (display_name IS NULL
    OR char_length(trim(display_name)) BETWEEN 2 AND 120),
  environment text NOT NULL DEFAULT 'sandbox'
    CHECK (environment IN ('sandbox', 'production')),
  enabled boolean NOT NULL DEFAULT false,
  -- SÓ o NOME da variável/cofre (ex.: PAYMENT_PROVIDER_SECRET). O valor
  -- vive em variável de ambiente/cofre do servidor, fora do banco.
  secret_ref text
    CHECK (secret_ref IS NULL OR secret_ref ~ '^[A-Z][A-Z0-9_]{2,127}$'),
  webhook_secret_ref text
    CHECK (webhook_secret_ref IS NULL
      OR webhook_secret_ref ~ '^[A-Z][A-Z0-9_]{2,127}$'),
  -- Configuração NÃO secreta (URLs de retorno https, expiração do Pix,
  -- descritor na fatura...). Chave de segredo/cartão é barrada.
  config jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(config) = 'object'
           AND NOT public.payment_jsonb_has_forbidden_keys(config)),
  credentials_configured boolean NOT NULL DEFAULT false,
  homologated_at timestamptz,
  last_error text CHECK (last_error IS NULL OR char_length(last_error) <= 1000),
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Sem provedor não há o que referenciar nem ligar.
  CONSTRAINT payment_provider_configs_no_provider_shape CHECK (
    provider IS NOT NULL
    OR (NOT enabled AND secret_ref IS NULL AND webhook_secret_ref IS NULL
        AND NOT credentials_configured)),
  -- Ligar exige provedor + referência de segredo + credencial
  -- configurada; produção exige também homologação registrada.
  CONSTRAINT payment_provider_configs_enabled_requires_gate CHECK (
    NOT enabled
    OR (provider IS NOT NULL AND secret_ref IS NOT NULL
        AND credentials_configured
        AND (environment = 'sandbox' OR homologated_at IS NOT NULL)))
);
CREATE UNIQUE INDEX IF NOT EXISTS payment_provider_configs_one_per_store_key
  ON public.payment_provider_configs (
    coalesce(store_id, '00000000-0000-0000-0000-000000000000'::uuid));
CREATE INDEX IF NOT EXISTS payment_provider_configs_enabled_idx
  ON public.payment_provider_configs (store_id, environment)
  WHERE enabled;

REVOKE ALL ON public.payment_provider_configs FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.payment_provider_configs TO authenticated;
GRANT ALL ON public.payment_provider_configs TO service_role;
ALTER TABLE public.payment_provider_configs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Pagamentos: admin lê provedor"
  ON public.payment_provider_configs;
CREATE POLICY "Pagamentos: admin lê provedor"
  ON public.payment_provider_configs
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
-- Sem policy de escrita: configurar/ligar é service_role (server
-- function com has_role(admin) antes), nunca PostgREST direto.
DROP TRIGGER IF EXISTS payment_provider_configs_updated_at
  ON public.payment_provider_configs;
CREATE TRIGGER payment_provider_configs_updated_at
  BEFORE UPDATE ON public.payment_provider_configs
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- Seed do estado inicial: integração DESATIVADA, sem provedor, sandbox.
INSERT INTO public.payment_provider_configs (store_id, provider, environment, enabled)
SELECT NULL, NULL, 'sandbox', false
WHERE NOT EXISTS (
  SELECT 1 FROM public.payment_provider_configs WHERE store_id IS NULL);

COMMENT ON TABLE public.payment_provider_configs IS
  'Fase 24: provedor de pagamento por loja. Nasce provider NULL/enabled=false/sandbox. secret_ref e webhook_secret_ref guardam só o NOME da variável/cofre; credencial nunca mora aqui.';
COMMENT ON COLUMN public.payment_provider_configs.secret_ref IS
  'Só o NOME da variável/cofre da credencial do provedor (ex.: PAYMENT_PROVIDER_SECRET), nunca o valor.';

-- ---------------------------------------------------------------------------
-- payment_methods_config: métodos habilitados por loja (store_id NULL =
-- padrão global). Presencial nasce habilitado (fluxo atual preservado),
-- online nasce desabilitado até provedor homologado e ligado.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payment_methods_config (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL,
  method text NOT NULL CHECK (method IN (
    'cash', 'card_on_delivery', 'pix', 'pix_online', 'card_online')),
  channel text NOT NULL CHECK (channel IN ('presencial', 'online')),
  label text NOT NULL CHECK (char_length(trim(label)) BETWEEN 2 AND 80),
  enabled boolean NOT NULL DEFAULT false,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_methods_config_channel_shape CHECK (
    (channel = 'online') = (method IN ('pix_online', 'card_online')))
);
CREATE UNIQUE INDEX IF NOT EXISTS payment_methods_config_one_per_store_method_key
  ON public.payment_methods_config (
    coalesce(store_id, '00000000-0000-0000-0000-000000000000'::uuid), method);
CREATE INDEX IF NOT EXISTS payment_methods_config_enabled_idx
  ON public.payment_methods_config (store_id, sort_order)
  WHERE enabled;

REVOKE ALL ON public.payment_methods_config FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.payment_methods_config TO anon, authenticated;
GRANT ALL ON public.payment_methods_config TO service_role;
ALTER TABLE public.payment_methods_config ENABLE ROW LEVEL SECURITY;
-- Leitura pública: só método/canal/rótulo/habilitado, nenhum segredo.
DROP POLICY IF EXISTS "Pagamentos: métodos são públicos"
  ON public.payment_methods_config;
CREATE POLICY "Pagamentos: métodos são públicos"
  ON public.payment_methods_config
  FOR SELECT TO anon, authenticated USING (true);
DROP TRIGGER IF EXISTS payment_methods_config_updated_at
  ON public.payment_methods_config;
CREATE TRIGGER payment_methods_config_updated_at
  BEFORE UPDATE ON public.payment_methods_config
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- Seed global: presencial habilitado, online desabilitado.
INSERT INTO public.payment_methods_config
  (store_id, method, channel, label, enabled, sort_order)
SELECT NULL, seed.method, seed.channel, seed.label, seed.enabled, seed.sort_order
FROM (VALUES
  ('cash', 'presencial', 'Dinheiro', true, 10),
  ('card_on_delivery', 'presencial', 'Cartão na entrega/retirada', true, 20),
  ('pix', 'presencial', 'Pix na entrega/retirada', true, 30),
  ('pix_online', 'online', 'Pix online', false, 40),
  ('card_online', 'online', 'Cartão online', false, 50)
) AS seed(method, channel, label, enabled, sort_order)
WHERE NOT EXISTS (
  SELECT 1 FROM public.payment_methods_config existing
  WHERE existing.store_id IS NULL AND existing.method = seed.method);

COMMENT ON TABLE public.payment_methods_config IS
  'Fase 24: métodos de pagamento habilitados por loja. Presencial (cash/card_on_delivery/pix) nasce habilitado; online (pix_online/card_online) nasce desabilitado.';

-- ---------------------------------------------------------------------------
-- orders.payment_method passa a aceitar os métodos online. Os valores
-- legados (pix/card_on_delivery/cash) continuam válidos: pedido antigo
-- não muda de significado.
-- ---------------------------------------------------------------------------
DO $$ DECLARE constraint_name text;
BEGIN
  SELECT conname INTO constraint_name
  FROM pg_constraint
  WHERE conrelid = 'public.orders'::regclass AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%card_on_delivery%'
  LIMIT 1;
  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.orders DROP CONSTRAINT %I',
                   constraint_name);
  END IF;
END $$;
DO $$ BEGIN
  ALTER TABLE public.orders ADD CONSTRAINT orders_payment_method_check
    CHECK (payment_method IS NULL OR payment_method IN (
      'pix', 'card_on_delivery', 'cash', 'pix_online', 'card_online'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ---------------------------------------------------------------------------
-- payment_transactions: a cobrança. Status financeiro separado de
-- orders.status. Sem nenhuma coluna de cartão/segredo.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payment_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL,
  provider_config_id uuid
    REFERENCES public.payment_provider_configs(id) ON DELETE SET NULL,
  method text NOT NULL CHECK (method IN (
    'cash', 'card_on_delivery', 'pix', 'pix_online', 'card_online')),
  channel text NOT NULL CHECK (channel IN ('presencial', 'online')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN (
    'pending', 'processing', 'authorized', 'paid', 'failed', 'expired',
    'cancelled', 'partially_refunded', 'refunded', 'disputed')),
  currency text NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$'),
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  fee_cents integer NOT NULL DEFAULT 0 CHECK (fee_cents >= 0),
  net_cents integer NOT NULL CHECK (net_cents >= 0),
  refunded_cents integer NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0),
  -- Provedor só existe no online; presencial é provider NULL.
  provider text CHECK (provider IS NULL
    OR provider ~ '^[a-z][a-z0-9_-]{1,63}$'),
  provider_charge_id text CHECK (provider_charge_id IS NULL
    OR char_length(provider_charge_id) BETWEEN 1 AND 200),
  idempotency_key text NOT NULL
    CHECK (char_length(idempotency_key) BETWEEN 8 AND 200),
  -- Pix online: payload do QR e copia-e-cola (podem ser a mesma string
  -- EMV) + expiração. Cliente lê a própria transação e paga por aqui.
  pix_qr_payload text CHECK (pix_qr_payload IS NULL
    OR char_length(pix_qr_payload) <= 2000),
  pix_copy_paste text CHECK (pix_copy_paste IS NULL
    OR char_length(pix_copy_paste) <= 2000),
  pix_expires_at timestamptz,
  -- Cartão online: SÓ a URL do checkout hospedado do provedor (https).
  hosted_checkout_url text CHECK (hosted_checkout_url IS NULL
    OR (char_length(hosted_checkout_url) <= 2000
        AND hosted_checkout_url ~ '^https://')),
  -- Troco: "troco para R$ X" do dinheiro presencial.
  change_for_cents integer CHECK (change_for_cents IS NULL
    OR change_for_cents >= 0),
  sandbox boolean NOT NULL DEFAULT true,
  failure_code text CHECK (failure_code IS NULL
    OR failure_code ~ '^[a-z0-9][a-z0-9_-]{0,79}$'),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(metadata) = 'object'
           AND NOT public.payment_jsonb_has_forbidden_keys(metadata)),
  authorized_at timestamptz,
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_transactions_channel_shape CHECK (
    (channel = 'online') = (method IN ('pix_online', 'card_online'))),
  CONSTRAINT payment_transactions_net_check
    CHECK (net_cents = amount_cents - fee_cents),
  CONSTRAINT payment_transactions_fee_check
    CHECK (fee_cents <= amount_cents),
  CONSTRAINT payment_transactions_refunded_check
    CHECK (refunded_cents <= amount_cents),
  CONSTRAINT payment_transactions_refunded_status_check CHECK (
    (status = 'refunded' AND refunded_cents = amount_cents)
    OR (status = 'partially_refunded'
        AND refunded_cents > 0 AND refunded_cents < amount_cents)
    OR (status NOT IN ('refunded', 'partially_refunded')
        AND (refunded_cents = 0 OR status IN ('disputed', 'paid')))),
  -- Forma por canal/método: online tem provedor e não tem troco;
  -- presencial não tem provedor/cobrança/QR/checkout e nunca é sandbox.
  CONSTRAINT payment_transactions_online_shape CHECK (
    channel <> 'online'
    OR (provider IS NOT NULL AND change_for_cents IS NULL)),
  CONSTRAINT payment_transactions_presencial_shape CHECK (
    channel <> 'presencial'
    OR (provider IS NULL AND provider_charge_id IS NULL
        AND provider_config_id IS NULL AND pix_qr_payload IS NULL
        AND pix_copy_paste IS NULL AND pix_expires_at IS NULL
        AND hosted_checkout_url IS NULL AND NOT sandbox)),
  CONSTRAINT payment_transactions_pix_shape CHECK (
    method = 'pix_online'
    OR (pix_qr_payload IS NULL AND pix_copy_paste IS NULL
        AND pix_expires_at IS NULL)),
  CONSTRAINT payment_transactions_hosted_shape CHECK (
    hosted_checkout_url IS NULL OR channel = 'online'),
  CONSTRAINT payment_transactions_change_shape CHECK (
    change_for_cents IS NULL
    OR (method = 'cash' AND change_for_cents >= amount_cents)),
  CONSTRAINT payment_transactions_paid_at_shape CHECK (
    status NOT IN ('paid', 'partially_refunded', 'disputed')
    OR paid_at IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS payment_transactions_idempotency_key
  ON public.payment_transactions (idempotency_key);
-- Cobrança do provedor é única POR provedor (ids colidem entre eles).
CREATE UNIQUE INDEX IF NOT EXISTS payment_transactions_provider_charge_key
  ON public.payment_transactions (provider, provider_charge_id)
  WHERE provider IS NOT NULL AND provider_charge_id IS NOT NULL;
-- Um pedido só pode ter UMA transação que capturou dinheiro: segunda
-- cobrança paga do mesmo pedido é barrada aqui e vira divergência na
-- conciliação, nunca receita duplicada silenciosa.
CREATE UNIQUE INDEX IF NOT EXISTS payment_transactions_one_captured_per_order_key
  ON public.payment_transactions (order_id)
  WHERE status IN ('authorized', 'paid', 'partially_refunded',
                   'refunded', 'disputed');
CREATE INDEX IF NOT EXISTS payment_transactions_order_idx
  ON public.payment_transactions (order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS payment_transactions_status_idx
  ON public.payment_transactions (status, created_at DESC);
CREATE INDEX IF NOT EXISTS payment_transactions_provider_status_idx
  ON public.payment_transactions (provider, status, created_at DESC)
  WHERE provider IS NOT NULL;
CREATE INDEX IF NOT EXISTS payment_transactions_pix_expiring_idx
  ON public.payment_transactions (pix_expires_at)
  WHERE method = 'pix_online' AND status IN ('pending', 'processing');

REVOKE ALL ON public.payment_transactions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.payment_transactions TO authenticated;
GRANT ALL ON public.payment_transactions TO service_role;
ALTER TABLE public.payment_transactions ENABLE ROW LEVEL SECURITY;
-- Admin lê tudo; cliente lê só a do próprio pedido. Não há segredo na
-- tabela (QR/checkout são do próprio cliente). Escrita: RPC/service.
DROP POLICY IF EXISTS "Pagamentos: admin ou dono lê transação"
  ON public.payment_transactions;
CREATE POLICY "Pagamentos: admin ou dono lê transação"
  ON public.payment_transactions
  FOR SELECT TO authenticated
  USING (
    (select public.has_role((select auth.uid()), 'admin'))
    OR EXISTS (SELECT 1 FROM public.orders o
               WHERE o.id = order_id AND o.user_id = (select auth.uid())));
DROP TRIGGER IF EXISTS payment_transactions_updated_at
  ON public.payment_transactions;
CREATE TRIGGER payment_transactions_updated_at
  BEFORE UPDATE ON public.payment_transactions
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

COMMENT ON TABLE public.payment_transactions IS
  'Fase 24: cobrança do pedido com status financeiro separado de orders.status, centavos inteiros, sem coluna de cartão/segredo. Cartão online é só hosted_checkout_url do provedor.';

-- ---------------------------------------------------------------------------
-- payment_events: inbox de webhook. Unique provider+evento é a
-- idempotência; replay incrementa duplicate_count sem reprocessar.
-- Payload bruto NUNCA é gravado: só o SHA-256 e a versão sanitizada
-- (sem chave de segredo/cartão, CHECK).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{1,63}$'),
  provider_event_id text NOT NULL
    CHECK (char_length(provider_event_id) BETWEEN 1 AND 200),
  event_type text NOT NULL
    CHECK (event_type ~ '^[a-z0-9][a-z0-9_.-]{0,119}$'),
  transaction_id uuid
    REFERENCES public.payment_transactions(id) ON DELETE SET NULL,
  order_id uuid REFERENCES public.orders(id) ON DELETE SET NULL,
  provider_charge_id text CHECK (provider_charge_id IS NULL
    OR char_length(provider_charge_id) BETWEEN 1 AND 200),
  signature_valid boolean NOT NULL,
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  sanitized_payload jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(sanitized_payload) = 'object'
           AND NOT public.payment_jsonb_has_forbidden_keys(sanitized_payload)),
  reported_status text CHECK (reported_status IS NULL OR reported_status IN (
    'pending', 'processing', 'authorized', 'paid', 'failed', 'expired',
    'cancelled', 'partially_refunded', 'refunded', 'disputed')),
  amount_cents integer CHECK (amount_cents IS NULL OR amount_cents >= 0),
  processing_status text NOT NULL DEFAULT 'processed'
    CHECK (processing_status IN ('processed', 'duplicate', 'rejected')),
  rejection_reason text CHECK (rejection_reason IS NULL
    OR rejection_reason ~ '^[a-z0-9][a-z0-9_-]{0,79}$'),
  duplicate_count integer NOT NULL DEFAULT 0 CHECK (duplicate_count >= 0),
  occurred_at timestamptz,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  CONSTRAINT payment_events_rejected_shape CHECK (
    (processing_status = 'rejected') = (rejection_reason IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS payment_events_provider_event_key
  ON public.payment_events (provider, provider_event_id);
CREATE INDEX IF NOT EXISTS payment_events_transaction_idx
  ON public.payment_events (transaction_id, received_at DESC)
  WHERE transaction_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS payment_events_order_idx
  ON public.payment_events (order_id, received_at DESC)
  WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS payment_events_processing_idx
  ON public.payment_events (processing_status, received_at DESC);
CREATE INDEX IF NOT EXISTS payment_events_charge_idx
  ON public.payment_events (provider, provider_charge_id)
  WHERE provider_charge_id IS NOT NULL;

REVOKE ALL ON public.payment_events FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.payment_events TO authenticated;
GRANT ALL ON public.payment_events TO service_role;
ALTER TABLE public.payment_events ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Pagamentos: admin lê eventos" ON public.payment_events;
CREATE POLICY "Pagamentos: admin lê eventos" ON public.payment_events
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));

COMMENT ON TABLE public.payment_events IS
  'Fase 24: inbox idempotente de webhook (unique provider+provider_event_id). Só payload_hash SHA-256 e sanitized_payload sem segredo/cartão; payload bruto nunca é gravado.';

-- ---------------------------------------------------------------------------
-- payment_refunds: estorno é linha própria (parcial, repetido, com
-- idempotência), nunca só um número solto na transação.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payment_refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id uuid NOT NULL
    REFERENCES public.payment_transactions(id) ON DELETE RESTRICT,
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  provider text CHECK (provider IS NULL
    OR provider ~ '^[a-z][a-z0-9_-]{1,63}$'),
  provider_refund_id text CHECK (provider_refund_id IS NULL
    OR char_length(provider_refund_id) BETWEEN 1 AND 200),
  idempotency_key text NOT NULL
    CHECK (char_length(idempotency_key) BETWEEN 8 AND 200),
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  reason text NOT NULL CHECK (reason IN (
    'customer_request', 'order_cancelled', 'duplicate_charge',
    'amount_error', 'product_issue', 'other')),
  note text CHECK (note IS NULL OR char_length(note) <= 500),
  status text NOT NULL DEFAULT 'requested' CHECK (status IN (
    'requested', 'processing', 'succeeded', 'failed', 'cancelled')),
  failure_code text CHECK (failure_code IS NULL
    OR failure_code ~ '^[a-z0-9][a-z0-9_-]{0,79}$'),
  sandbox boolean NOT NULL DEFAULT true,
  requested_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_refunds_processed_shape CHECK (
    (status IN ('succeeded', 'failed', 'cancelled'))
    = (processed_at IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS payment_refunds_idempotency_key
  ON public.payment_refunds (idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS payment_refunds_provider_refund_key
  ON public.payment_refunds (provider, provider_refund_id)
  WHERE provider IS NOT NULL AND provider_refund_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS payment_refunds_transaction_idx
  ON public.payment_refunds (transaction_id, created_at DESC);
CREATE INDEX IF NOT EXISTS payment_refunds_order_idx
  ON public.payment_refunds (order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS payment_refunds_status_idx
  ON public.payment_refunds (status, created_at DESC);

REVOKE ALL ON public.payment_refunds FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.payment_refunds TO authenticated;
GRANT ALL ON public.payment_refunds TO service_role;
ALTER TABLE public.payment_refunds ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Pagamentos: admin ou dono lê estorno"
  ON public.payment_refunds;
CREATE POLICY "Pagamentos: admin ou dono lê estorno"
  ON public.payment_refunds
  FOR SELECT TO authenticated
  USING (
    (select public.has_role((select auth.uid()), 'admin'))
    OR EXISTS (SELECT 1 FROM public.orders o
               WHERE o.id = order_id AND o.user_id = (select auth.uid())));
DROP TRIGGER IF EXISTS payment_refunds_updated_at ON public.payment_refunds;
CREATE TRIGGER payment_refunds_updated_at
  BEFORE UPDATE ON public.payment_refunds
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ---------------------------------------------------------------------------
-- reconciliation_entries: divergência provedor × local é registro
-- resolvível, não log perdido. dedupe_key torna a reexecução da
-- conciliação idempotente.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.reconciliation_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL,
  provider text CHECK (provider IS NULL
    OR provider ~ '^[a-z][a-z0-9_-]{1,63}$'),
  transaction_id uuid
    REFERENCES public.payment_transactions(id) ON DELETE SET NULL,
  order_id uuid REFERENCES public.orders(id) ON DELETE SET NULL,
  provider_charge_id text CHECK (provider_charge_id IS NULL
    OR char_length(provider_charge_id) BETWEEN 1 AND 200),
  entry_type text NOT NULL CHECK (entry_type IN (
    'matched', 'amount_mismatch', 'fee_mismatch', 'status_mismatch',
    'missing_local', 'missing_provider', 'duplicate_charge',
    'refund_mismatch', 'paid_for_cancelled_order', 'unknown_charge')),
  status text NOT NULL DEFAULT 'divergent'
    CHECK (status IN ('matched', 'divergent', 'resolved', 'ignored')),
  expected_amount_cents integer
    CHECK (expected_amount_cents IS NULL OR expected_amount_cents >= 0),
  reported_amount_cents integer
    CHECK (reported_amount_cents IS NULL OR reported_amount_cents >= 0),
  difference_cents integer,
  expected_status text CHECK (expected_status IS NULL OR expected_status IN (
    'pending', 'processing', 'authorized', 'paid', 'failed', 'expired',
    'cancelled', 'partially_refunded', 'refunded', 'disputed')),
  reported_status text CHECK (reported_status IS NULL OR reported_status IN (
    'pending', 'processing', 'authorized', 'paid', 'failed', 'expired',
    'cancelled', 'partially_refunded', 'refunded', 'disputed')),
  settlement_date date,
  dedupe_key text NOT NULL CHECK (char_length(dedupe_key) BETWEEN 8 AND 300),
  details jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(details) = 'object'
           AND NOT public.payment_jsonb_has_forbidden_keys(details)),
  resolved_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  resolved_at timestamptz,
  resolution_note text CHECK (resolution_note IS NULL
    OR char_length(resolution_note) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT reconciliation_entries_difference_check CHECK (
    difference_cents IS NULL
    OR (expected_amount_cents IS NOT NULL
        AND reported_amount_cents IS NOT NULL
        AND difference_cents
          = reported_amount_cents - expected_amount_cents)),
  CONSTRAINT reconciliation_entries_matched_shape CHECK (
    (entry_type = 'matched') = (status = 'matched')
    OR status IN ('resolved', 'ignored')),
  CONSTRAINT reconciliation_entries_resolved_shape CHECK (
    (status IN ('resolved', 'ignored')) = (resolved_at IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS reconciliation_entries_dedupe_key
  ON public.reconciliation_entries (dedupe_key);
CREATE INDEX IF NOT EXISTS reconciliation_entries_status_idx
  ON public.reconciliation_entries (status, created_at DESC);
CREATE INDEX IF NOT EXISTS reconciliation_entries_provider_charge_idx
  ON public.reconciliation_entries (provider, provider_charge_id)
  WHERE provider_charge_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS reconciliation_entries_order_idx
  ON public.reconciliation_entries (order_id, created_at DESC)
  WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS reconciliation_entries_settlement_idx
  ON public.reconciliation_entries (settlement_date, status)
  WHERE settlement_date IS NOT NULL;

REVOKE ALL ON public.reconciliation_entries FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.reconciliation_entries TO authenticated;
GRANT ALL ON public.reconciliation_entries TO service_role;
ALTER TABLE public.reconciliation_entries ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Pagamentos: admin lê conciliação"
  ON public.reconciliation_entries;
CREATE POLICY "Pagamentos: admin lê conciliação"
  ON public.reconciliation_entries
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
DROP TRIGGER IF EXISTS reconciliation_entries_updated_at
  ON public.reconciliation_entries;
CREATE TRIGGER reconciliation_entries_updated_at
  BEFORE UPDATE ON public.reconciliation_entries
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ---------------------------------------------------------------------------
-- payment_audit_log: quem fez o quê no dinheiro. Imutável: sem grant de
-- UPDATE/DELETE e trigger barra até service_role distraído.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payment_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  actor_type text NOT NULL
    CHECK (actor_type IN ('admin', 'system', 'webhook', 'customer')),
  action text NOT NULL CHECK (action ~ '^[a-z0-9][a-z0-9_.-]{0,119}$'),
  entity_type text NOT NULL CHECK (entity_type IN (
    'provider_config', 'method_config', 'transaction', 'event',
    'refund', 'reconciliation')),
  entity_id uuid,
  order_id uuid REFERENCES public.orders(id) ON DELETE SET NULL,
  transaction_id uuid
    REFERENCES public.payment_transactions(id) ON DELETE SET NULL,
  before_status text CHECK (before_status IS NULL
    OR char_length(before_status) <= 40),
  after_status text CHECK (after_status IS NULL
    OR char_length(after_status) <= 40),
  amount_cents integer CHECK (amount_cents IS NULL OR amount_cents >= 0),
  details jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(details) = 'object'
           AND NOT public.payment_jsonb_has_forbidden_keys(details)),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payment_audit_log_entity_idx
  ON public.payment_audit_log (entity_type, entity_id, created_at DESC);
CREATE INDEX IF NOT EXISTS payment_audit_log_order_idx
  ON public.payment_audit_log (order_id, created_at DESC)
  WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS payment_audit_log_transaction_idx
  ON public.payment_audit_log (transaction_id, created_at DESC)
  WHERE transaction_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS payment_audit_log_actor_idx
  ON public.payment_audit_log (actor_id, created_at DESC)
  WHERE actor_id IS NOT NULL;

REVOKE ALL ON public.payment_audit_log FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.payment_audit_log TO authenticated;
GRANT ALL ON public.payment_audit_log TO service_role;
ALTER TABLE public.payment_audit_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Pagamentos: admin lê auditoria"
  ON public.payment_audit_log;
CREATE POLICY "Pagamentos: admin lê auditoria"
  ON public.payment_audit_log
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));

CREATE OR REPLACE FUNCTION public.payment_audit_log_immutable()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  RAISE EXCEPTION 'payment_audit_log_immutable'
    USING ERRCODE = 'check_violation';
END $$;
REVOKE ALL ON FUNCTION public.payment_audit_log_immutable()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS payment_audit_log_immutable_guard
  ON public.payment_audit_log;
CREATE TRIGGER payment_audit_log_immutable_guard
  BEFORE UPDATE OR DELETE ON public.payment_audit_log
  FOR EACH ROW EXECUTE FUNCTION public.payment_audit_log_immutable();

-- ---------------------------------------------------------------------------
-- Helpers internos das RPCs (sem EXECUTE para a API): auditoria e
-- divergência de conciliação idempotente por dedupe_key.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.payment_audit_insert(
  _actor_id uuid, _actor_type text, _action text, _entity_type text,
  _entity_id uuid, _order_id uuid, _transaction_id uuid,
  _before_status text, _after_status text, _amount_cents integer,
  _details jsonb DEFAULT '{}'::jsonb
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE audit_id uuid;
BEGIN
  INSERT INTO public.payment_audit_log (
    actor_id, actor_type, action, entity_type, entity_id, order_id,
    transaction_id, before_status, after_status, amount_cents, details)
  VALUES (
    _actor_id, _actor_type, _action, _entity_type, _entity_id, _order_id,
    _transaction_id, _before_status, _after_status, _amount_cents,
    CASE WHEN public.payment_jsonb_has_forbidden_keys(
                coalesce(_details, '{}'::jsonb))
         THEN '{}'::jsonb ELSE coalesce(_details, '{}'::jsonb) END)
  RETURNING id INTO audit_id;
  RETURN audit_id;
END $$;
REVOKE ALL ON FUNCTION public.payment_audit_insert(
  uuid, text, text, text, uuid, uuid, uuid, text, text, integer, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.payment_reconciliation_insert(
  _provider text, _transaction_id uuid, _order_id uuid,
  _provider_charge_id text, _entry_type text,
  _expected_amount_cents integer, _reported_amount_cents integer,
  _expected_status text, _reported_status text, _dedupe_key text,
  _details jsonb DEFAULT '{}'::jsonb
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE entry_id uuid;
BEGIN
  INSERT INTO public.reconciliation_entries (
    provider, transaction_id, order_id, provider_charge_id, entry_type,
    status, expected_amount_cents, reported_amount_cents,
    difference_cents, expected_status, reported_status, dedupe_key,
    details)
  VALUES (
    _provider, _transaction_id, _order_id, _provider_charge_id,
    _entry_type, 'divergent', _expected_amount_cents,
    _reported_amount_cents,
    CASE WHEN _expected_amount_cents IS NOT NULL
              AND _reported_amount_cents IS NOT NULL
         THEN _reported_amount_cents - _expected_amount_cents END,
    _expected_status, _reported_status, _dedupe_key,
    CASE WHEN public.payment_jsonb_has_forbidden_keys(
                coalesce(_details, '{}'::jsonb))
         THEN '{}'::jsonb ELSE coalesce(_details, '{}'::jsonb) END)
  ON CONFLICT (dedupe_key) DO NOTHING
  RETURNING id INTO entry_id;
  RETURN entry_id;
END $$;
REVOKE ALL ON FUNCTION public.payment_reconciliation_insert(
  text, uuid, uuid, text, text, integer, integer, text, text, text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- record_payment_event: webhook já normalizado e com assinatura
-- verificada pelo SERVIDOR (o segredo do webhook nunca chega ao banco;
-- aqui entra só o veredito signature_valid + hash do payload bruto).
--
-- Contrato de retorno (jsonb):
--   ok=true,  processing_status='processed'  evento aplicado (ou mesmo
--             status de novo: already_in_status=true, sem efeito).
--   ok=true,  duplicate=true                 replay provider+evento:
--             duplicate_count++, NADA é reprocessado. Se o hash do
--             replay difere do original, payload_mismatch=true e uma
--             divergência é registrada (o original continua valendo).
--   ok=true,  ignored=true, processing_status='rejected',
--             reason='out_of_order'          evento válido mas atrasado
--             (ex.: processing depois de paid): ack p/ o provedor não
--             reenviar, status financeiro NÃO regride.
--   ok=false, error=...                      assinatura inválida, valor
--             divergente, cobrança desconhecida, estorno inválido:
--             evento gravado como rejected + divergência quando cabe.
-- _refund_amount_cents é o total ACUMULADO estornado reportado pelo
-- provedor (não o incremento): replay e fora-de-ordem ficam detectáveis.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_payment_event(
  _provider text, _provider_event_id text, _event_type text,
  _provider_charge_id text, _signature_valid boolean,
  _payload_hash text, _sanitized_payload jsonb,
  _reported_status text, _amount_cents integer,
  _fee_cents integer DEFAULT NULL,
  _provider_refund_id text DEFAULT NULL,
  _refund_amount_cents integer DEFAULT NULL,
  _occurred_at timestamptz DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  existing public.payment_events;
  tx public.payment_transactions;
  ord public.orders;
  evt public.payment_events;
  payload jsonb := coalesce(_sanitized_payload, '{}'::jsonb);
  payload_forbidden boolean;
  new_refunded integer;
  refund_row public.payment_refunds;
  before_status text;
  refund_increment integer;
BEGIN
  IF _provider IS NULL OR _provider !~ '^[a-z][a-z0-9_-]{1,63}$'
     OR nullif(trim(coalesce(_provider_event_id, '')), '') IS NULL
     OR char_length(_provider_event_id) > 200
     OR _event_type IS NULL
     OR _event_type !~ '^[a-z0-9][a-z0-9_.-]{0,119}$'
     OR _signature_valid IS NULL
     OR _payload_hash IS NULL OR _payload_hash !~ '^[0-9a-f]{64}$'
     OR jsonb_typeof(payload) <> 'object'
     OR (_reported_status IS NOT NULL AND _reported_status NOT IN (
          'pending', 'processing', 'authorized', 'paid', 'failed',
          'expired', 'cancelled', 'partially_refunded', 'refunded',
          'disputed'))
     OR (_amount_cents IS NOT NULL AND _amount_cents < 0)
     OR (_fee_cents IS NOT NULL AND _fee_cents < 0)
     OR (_refund_amount_cents IS NOT NULL AND _refund_amount_cents < 0) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_payment_event');
  END IF;
  payload_forbidden := public.payment_jsonb_has_forbidden_keys(payload);
  IF payload_forbidden THEN
    -- Payload com chave de segredo/cartão nunca é gravado: fica só o
    -- hash e o evento rejeitado.
    payload := '{}'::jsonb;
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('payment-event:' || _provider || ':' || _provider_event_id));
  SELECT * INTO existing FROM public.payment_events
  WHERE provider = _provider AND provider_event_id = _provider_event_id
  FOR UPDATE;
  IF FOUND THEN
    UPDATE public.payment_events
    SET duplicate_count = duplicate_count + 1
    WHERE id = existing.id
    RETURNING * INTO existing;
    IF existing.payload_hash <> _payload_hash THEN
      PERFORM public.payment_reconciliation_insert(
        _provider, existing.transaction_id, existing.order_id,
        _provider_charge_id, 'status_mismatch',
        existing.amount_cents, _amount_cents,
        existing.reported_status, _reported_status,
        'event-payload-mismatch:' || _provider || ':' || _provider_event_id,
        jsonb_build_object('event_id', existing.id));
      PERFORM public.payment_audit_insert(
        NULL, 'webhook', 'payment.event.payload_mismatch', 'event',
        existing.id, existing.order_id, existing.transaction_id,
        existing.processing_status, 'duplicate', _amount_cents, '{}'::jsonb);
      RETURN jsonb_build_object(
        'ok', true, 'duplicate', true, 'payload_mismatch', true,
        'event_id', existing.id,
        'processing_status', existing.processing_status,
        'transaction_id', existing.transaction_id);
    END IF;
    RETURN jsonb_build_object(
      'ok', true, 'duplicate', true, 'payload_mismatch', false,
      'event_id', existing.id,
      'processing_status', existing.processing_status,
      'transaction_id', existing.transaction_id,
      'duplicate_count', existing.duplicate_count);
  END IF;

  -- Assinatura inválida: registra a tentativa e recusa. Nada muda.
  IF NOT _signature_valid OR payload_forbidden THEN
    INSERT INTO public.payment_events (
      provider, provider_event_id, event_type, provider_charge_id,
      signature_valid, payload_hash, sanitized_payload, reported_status,
      amount_cents, processing_status, rejection_reason, occurred_at,
      processed_at)
    VALUES (
      _provider, _provider_event_id, _event_type, _provider_charge_id,
      _signature_valid, _payload_hash, payload, _reported_status,
      _amount_cents, 'rejected',
      CASE WHEN NOT _signature_valid THEN 'invalid_signature'
           ELSE 'forbidden_payload_keys' END,
      _occurred_at, now())
    RETURNING * INTO evt;
    PERFORM public.payment_audit_insert(
      NULL, 'webhook', 'payment.event.rejected', 'event', evt.id,
      NULL, NULL, NULL, 'rejected', _amount_cents,
      jsonb_build_object('reason', evt.rejection_reason,
                         'provider', _provider));
    RETURN jsonb_build_object(
      'ok', false, 'error', evt.rejection_reason, 'event_id', evt.id,
      'processing_status', 'rejected');
  END IF;

  IF nullif(trim(coalesce(_provider_charge_id, '')), '') IS NULL
     OR _reported_status IS NULL THEN
    INSERT INTO public.payment_events (
      provider, provider_event_id, event_type, provider_charge_id,
      signature_valid, payload_hash, sanitized_payload, reported_status,
      amount_cents, processing_status, rejection_reason, occurred_at,
      processed_at)
    VALUES (
      _provider, _provider_event_id, _event_type, _provider_charge_id,
      true, _payload_hash, payload, _reported_status, _amount_cents,
      'rejected', 'missing_charge_or_status', _occurred_at, now())
    RETURNING * INTO evt;
    RETURN jsonb_build_object(
      'ok', false, 'error', 'missing_charge_or_status',
      'event_id', evt.id, 'processing_status', 'rejected');
  END IF;

  SELECT * INTO tx FROM public.payment_transactions
  WHERE provider = _provider AND provider_charge_id = _provider_charge_id
  FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO public.payment_events (
      provider, provider_event_id, event_type, provider_charge_id,
      signature_valid, payload_hash, sanitized_payload, reported_status,
      amount_cents, processing_status, rejection_reason, occurred_at,
      processed_at)
    VALUES (
      _provider, _provider_event_id, _event_type, _provider_charge_id,
      true, _payload_hash, payload, _reported_status, _amount_cents,
      'rejected', 'unknown_charge', _occurred_at, now())
    RETURNING * INTO evt;
    PERFORM public.payment_reconciliation_insert(
      _provider, NULL, NULL, _provider_charge_id, 'missing_local',
      NULL, _amount_cents, NULL, _reported_status,
      'missing-local:' || _provider || ':' || _provider_event_id,
      jsonb_build_object('event_id', evt.id, 'event_type', _event_type));
    PERFORM public.payment_audit_insert(
      NULL, 'webhook', 'payment.event.rejected', 'event', evt.id,
      NULL, NULL, NULL, 'rejected', _amount_cents,
      jsonb_build_object('reason', 'unknown_charge',
                         'provider', _provider));
    RETURN jsonb_build_object(
      'ok', false, 'error', 'unknown_charge', 'event_id', evt.id,
      'processing_status', 'rejected');
  END IF;

  SELECT * INTO ord FROM public.orders WHERE id = tx.order_id;

  -- Valor reportado tem que ser o valor da cobrança: divergência é
  -- conciliação, nunca ajuste silencioso do valor local.
  IF _amount_cents IS NOT NULL AND _amount_cents <> tx.amount_cents THEN
    INSERT INTO public.payment_events (
      provider, provider_event_id, event_type, transaction_id, order_id,
      provider_charge_id, signature_valid, payload_hash,
      sanitized_payload, reported_status, amount_cents,
      processing_status, rejection_reason, occurred_at, processed_at)
    VALUES (
      _provider, _provider_event_id, _event_type, tx.id, tx.order_id,
      _provider_charge_id, true, _payload_hash, payload,
      _reported_status, _amount_cents, 'rejected', 'amount_mismatch',
      _occurred_at, now())
    RETURNING * INTO evt;
    PERFORM public.payment_reconciliation_insert(
      _provider, tx.id, tx.order_id, _provider_charge_id,
      'amount_mismatch', tx.amount_cents, _amount_cents,
      tx.status, _reported_status,
      'amount-mismatch:' || _provider || ':' || _provider_event_id,
      jsonb_build_object('event_id', evt.id));
    PERFORM public.payment_audit_insert(
      NULL, 'webhook', 'payment.event.rejected', 'event', evt.id,
      tx.order_id, tx.id, tx.status, 'rejected', _amount_cents,
      jsonb_build_object('reason', 'amount_mismatch'));
    RETURN jsonb_build_object(
      'ok', false, 'error', 'amount_mismatch', 'event_id', evt.id,
      'processing_status', 'rejected', 'transaction_id', tx.id,
      'transaction_status', tx.status);
  END IF;

  -- Estorno: total acumulado coerente com o status reportado.
  new_refunded := tx.refunded_cents;
  IF _reported_status IN ('partially_refunded', 'refunded') THEN
    new_refunded := coalesce(_refund_amount_cents,
      CASE WHEN _reported_status = 'refunded' THEN tx.amount_cents END);
    IF new_refunded IS NULL OR new_refunded <= 0
       OR new_refunded > tx.amount_cents
       OR (_reported_status = 'refunded'
           AND new_refunded <> tx.amount_cents)
       OR (_reported_status = 'partially_refunded'
           AND new_refunded >= tx.amount_cents) THEN
      INSERT INTO public.payment_events (
        provider, provider_event_id, event_type, transaction_id, order_id,
        provider_charge_id, signature_valid, payload_hash,
        sanitized_payload, reported_status, amount_cents,
        processing_status, rejection_reason, occurred_at, processed_at)
      VALUES (
        _provider, _provider_event_id, _event_type, tx.id, tx.order_id,
        _provider_charge_id, true, _payload_hash, payload,
        _reported_status, _amount_cents, 'rejected', 'invalid_refund',
        _occurred_at, now())
      RETURNING * INTO evt;
      PERFORM public.payment_reconciliation_insert(
        _provider, tx.id, tx.order_id, _provider_charge_id,
        'refund_mismatch', tx.refunded_cents, _refund_amount_cents,
        tx.status, _reported_status,
        'refund-mismatch:' || _provider || ':' || _provider_event_id,
        jsonb_build_object('event_id', evt.id));
      RETURN jsonb_build_object(
        'ok', false, 'error', 'invalid_refund', 'event_id', evt.id,
        'processing_status', 'rejected', 'transaction_id', tx.id,
        'transaction_status', tx.status);
    END IF;
    IF new_refunded < tx.refunded_cents THEN
      -- Acumulado menor que o já registrado = evento atrasado.
      INSERT INTO public.payment_events (
        provider, provider_event_id, event_type, transaction_id, order_id,
        provider_charge_id, signature_valid, payload_hash,
        sanitized_payload, reported_status, amount_cents,
        processing_status, rejection_reason, occurred_at, processed_at)
      VALUES (
        _provider, _provider_event_id, _event_type, tx.id, tx.order_id,
        _provider_charge_id, true, _payload_hash, payload,
        _reported_status, _amount_cents, 'rejected', 'out_of_order',
        _occurred_at, now())
      RETURNING * INTO evt;
      RETURN jsonb_build_object(
        'ok', true, 'ignored', true, 'reason', 'out_of_order',
        'event_id', evt.id, 'processing_status', 'rejected',
        'transaction_id', tx.id, 'transaction_status', tx.status);
    END IF;
  END IF;

  -- Mesmo status de novo (outro evento): processado, sem efeito.
  IF _reported_status = tx.status
     AND new_refunded = tx.refunded_cents THEN
    INSERT INTO public.payment_events (
      provider, provider_event_id, event_type, transaction_id, order_id,
      provider_charge_id, signature_valid, payload_hash,
      sanitized_payload, reported_status, amount_cents,
      processing_status, occurred_at, processed_at)
    VALUES (
      _provider, _provider_event_id, _event_type, tx.id, tx.order_id,
      _provider_charge_id, true, _payload_hash, payload,
      _reported_status, _amount_cents, 'processed', _occurred_at, now())
    RETURNING * INTO evt;
    RETURN jsonb_build_object(
      'ok', true, 'already_in_status', true, 'event_id', evt.id,
      'processing_status', 'processed', 'transaction_id', tx.id,
      'transaction_status', tx.status);
  END IF;

  -- Fora de ordem / transição impossível: ack, sem regredir.
  IF NOT public.payment_status_transition_ok(tx.status, _reported_status) THEN
    INSERT INTO public.payment_events (
      provider, provider_event_id, event_type, transaction_id, order_id,
      provider_charge_id, signature_valid, payload_hash,
      sanitized_payload, reported_status, amount_cents,
      processing_status, rejection_reason, occurred_at, processed_at)
    VALUES (
      _provider, _provider_event_id, _event_type, tx.id, tx.order_id,
      _provider_charge_id, true, _payload_hash, payload,
      _reported_status, _amount_cents, 'rejected', 'out_of_order',
      _occurred_at, now())
    RETURNING * INTO evt;
    PERFORM public.payment_audit_insert(
      NULL, 'webhook', 'payment.event.out_of_order', 'event', evt.id,
      tx.order_id, tx.id, tx.status, _reported_status, _amount_cents,
      jsonb_build_object('reason', 'out_of_order'));
    RETURN jsonb_build_object(
      'ok', true, 'ignored', true, 'reason', 'out_of_order',
      'event_id', evt.id, 'processing_status', 'rejected',
      'transaction_id', tx.id, 'transaction_status', tx.status);
  END IF;

  -- Taxa: aceita na captura; divergência depois de pago é conciliação.
  IF _fee_cents IS NOT NULL AND _fee_cents > tx.amount_cents THEN
    INSERT INTO public.payment_events (
      provider, provider_event_id, event_type, transaction_id, order_id,
      provider_charge_id, signature_valid, payload_hash,
      sanitized_payload, reported_status, amount_cents,
      processing_status, rejection_reason, occurred_at, processed_at)
    VALUES (
      _provider, _provider_event_id, _event_type, tx.id, tx.order_id,
      _provider_charge_id, true, _payload_hash, payload,
      _reported_status, _amount_cents, 'rejected', 'invalid_fee',
      _occurred_at, now())
    RETURNING * INTO evt;
    RETURN jsonb_build_object(
      'ok', false, 'error', 'invalid_fee', 'event_id', evt.id,
      'processing_status', 'rejected', 'transaction_id', tx.id,
      'transaction_status', tx.status);
  END IF;
  IF _fee_cents IS NOT NULL AND _fee_cents <> tx.fee_cents
     AND tx.status IN ('paid', 'partially_refunded', 'refunded',
                       'disputed') THEN
    PERFORM public.payment_reconciliation_insert(
      _provider, tx.id, tx.order_id, _provider_charge_id, 'fee_mismatch',
      tx.fee_cents, _fee_cents, tx.status, _reported_status,
      'fee-mismatch:' || _provider || ':' || _provider_event_id,
      jsonb_build_object('event_type', _event_type));
  END IF;

  before_status := tx.status;
  refund_increment := new_refunded - tx.refunded_cents;
  INSERT INTO public.payment_events (
    provider, provider_event_id, event_type, transaction_id, order_id,
    provider_charge_id, signature_valid, payload_hash,
    sanitized_payload, reported_status, amount_cents,
    processing_status, occurred_at, processed_at)
  VALUES (
    _provider, _provider_event_id, _event_type, tx.id, tx.order_id,
    _provider_charge_id, true, _payload_hash, payload,
    _reported_status, _amount_cents, 'processed', _occurred_at, now())
  RETURNING * INTO evt;

  UPDATE public.payment_transactions SET
    status = _reported_status,
    refunded_cents = new_refunded,
    fee_cents = CASE
      WHEN _fee_cents IS NOT NULL
           AND tx.status NOT IN ('paid', 'partially_refunded',
                                 'refunded', 'disputed')
      THEN _fee_cents ELSE fee_cents END,
    net_cents = amount_cents - CASE
      WHEN _fee_cents IS NOT NULL
           AND tx.status NOT IN ('paid', 'partially_refunded',
                                 'refunded', 'disputed')
      THEN _fee_cents ELSE fee_cents END,
    authorized_at = CASE WHEN _reported_status = 'authorized'
      THEN coalesce(authorized_at, _occurred_at, now())
      ELSE authorized_at END,
    paid_at = CASE WHEN _reported_status IN (
        'paid', 'partially_refunded', 'disputed')
      THEN coalesce(paid_at, _occurred_at, now()) ELSE paid_at END,
    failure_code = CASE WHEN _reported_status IN (
        'failed', 'expired', 'cancelled')
      THEN coalesce(failure_code, _reported_status) ELSE failure_code END
  WHERE id = tx.id
  RETURNING * INTO tx;

  -- Estorno confirmado fecha a linha de estorno correspondente (ou cria
  -- a do estorno iniciado pelo provedor, idempotente pelo evento).
  IF _reported_status IN ('partially_refunded', 'refunded')
     AND new_refunded > 0 THEN
    SELECT * INTO refund_row FROM public.payment_refunds
    WHERE transaction_id = tx.id
      AND ((_provider_refund_id IS NOT NULL
            AND provider = _provider
            AND provider_refund_id = _provider_refund_id)
           OR (_provider_refund_id IS NULL
               AND status IN ('requested', 'processing')
               AND amount_cents = refund_increment))
    ORDER BY created_at
    LIMIT 1
    FOR UPDATE;
    IF FOUND THEN
      UPDATE public.payment_refunds SET
        status = 'succeeded', processed_at = coalesce(processed_at, now()),
        provider = coalesce(provider, _provider),
        provider_refund_id = coalesce(provider_refund_id,
                                      _provider_refund_id)
      WHERE id = refund_row.id;
    ELSE
      INSERT INTO public.payment_refunds (
        transaction_id, order_id, provider, provider_refund_id,
        idempotency_key, amount_cents, reason, status, sandbox,
        processed_at)
      VALUES (
        tx.id, tx.order_id, _provider, _provider_refund_id,
        'webhook:' || _provider || ':' || _provider_event_id,
        new_refunded, 'other', 'succeeded', tx.sandbox, now())
      ON CONFLICT (idempotency_key) DO NOTHING;
    END IF;
  END IF;

  -- Dinheiro capturado de pedido cancelado é fato financeiro + alerta
  -- de conciliação (candidato a estorno), nunca some em silêncio.
  IF ord.status = 'cancelled'
     AND _reported_status IN ('authorized', 'paid') THEN
    PERFORM public.payment_reconciliation_insert(
      _provider, tx.id, tx.order_id, _provider_charge_id,
      'paid_for_cancelled_order', tx.amount_cents, _amount_cents,
      tx.status, _reported_status,
      'paid-cancelled:' || _provider || ':' || _provider_event_id,
      jsonb_build_object('event_id', evt.id,
                         'order_status', ord.status));
  END IF;

  PERFORM public.payment_audit_insert(
    NULL, 'webhook', 'payment.event.processed', 'transaction', tx.id,
    tx.order_id, tx.id, before_status, tx.status,
    tx.amount_cents,
    jsonb_build_object('event_id', evt.id, 'event_type', _event_type,
                       'provider', _provider,
                       'refunded_cents', tx.refunded_cents));
  RETURN jsonb_build_object(
    'ok', true, 'event_id', evt.id, 'processing_status', 'processed',
    'transaction_id', tx.id, 'order_id', tx.order_id,
    'transaction_status', tx.status,
    'amount_cents', tx.amount_cents, 'fee_cents', tx.fee_cents,
    'net_cents', tx.net_cents, 'refunded_cents', tx.refunded_cents,
    'paid_at', tx.paid_at);
END $$;
REVOKE ALL ON FUNCTION public.record_payment_event(
  text, text, text, text, boolean, text, jsonb, text, integer, integer,
  text, integer, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_payment_event(
  text, text, text, text, boolean, text, jsonb, text, integer, integer,
  text, integer, timestamptz)
  TO service_role;

-- ---------------------------------------------------------------------------
-- manual_confirm_presencial: admin confirma o recebimento NA ENTREGA ou
-- NA RETIRADA (dinheiro, cartão na maquininha ou Pix presencial). O
-- valor é o total do PEDIDO (round(total*100)); valor recebido/troco só
-- validam o dinheiro, nunca definem o valor da transação. Método online
-- NÃO é confirmável manualmente — online só confirma por webhook.
-- Idempotente pela idempotency_key e pelo pedido já pago presencial.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.manual_confirm_presencial(
  _order_id uuid, _actor_id uuid, _method text, _idempotency_key text,
  _received_amount_cents integer DEFAULT NULL,
  _change_for_cents integer DEFAULT NULL,
  _note text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  ord public.orders;
  tx public.payment_transactions;
  amount integer;
  change_for integer;
BEGIN
  IF _order_id IS NULL OR _actor_id IS NULL
     OR _method IS NULL
     OR _method NOT IN ('cash', 'card_on_delivery', 'pix')
     OR _idempotency_key IS NULL
     OR char_length(_idempotency_key) NOT BETWEEN 8 AND 200
     OR (_received_amount_cents IS NOT NULL
         AND _received_amount_cents < 0)
     OR (_change_for_cents IS NOT NULL AND _change_for_cents < 0)
     OR char_length(coalesce(_note, '')) > 500
     OR coalesce(_note, '') ~ '[0-9]{13,}' THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'invalid_manual_confirmation');
  END IF;
  IF NOT public.has_role(_actor_id, 'admin') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'forbidden');
  END IF;
  IF _change_for_cents IS NOT NULL AND _method <> 'cash' THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'change_only_for_cash');
  END IF;
  IF _received_amount_cents IS NOT NULL AND _change_for_cents IS NOT NULL
     AND _received_amount_cents <> _change_for_cents THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'received_change_mismatch');
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('manual-confirm-presencial:' || _order_id::text));
  SELECT * INTO ord FROM public.orders WHERE id = _order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'order_not_found');
  END IF;
  IF ord.status = 'cancelled' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'order_cancelled');
  END IF;
  IF ord.fulfillment_type NOT IN ('delivery', 'pickup') THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'invalid_fulfillment');
  END IF;
  amount := round(ord.total * 100)::integer;
  IF amount <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_order_total');
  END IF;
  IF _method = 'cash' AND _received_amount_cents IS NOT NULL
     AND _received_amount_cents < amount THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'received_below_total',
      'amount_cents', amount);
  END IF;
  IF _method <> 'cash' AND _received_amount_cents IS NOT NULL
     AND _received_amount_cents <> amount THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'received_mismatch',
      'amount_cents', amount);
  END IF;
  change_for := CASE
    WHEN _method = 'cash' THEN coalesce(
      _change_for_cents,
      CASE WHEN _received_amount_cents > amount
           THEN _received_amount_cents END)
  END;
  IF change_for IS NOT NULL AND change_for < amount THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'change_below_total',
      'amount_cents', amount);
  END IF;

  -- Replay da mesma confirmação: devolve a transação, sem duplicar.
  SELECT * INTO tx FROM public.payment_transactions
  WHERE idempotency_key = _idempotency_key
  FOR UPDATE;
  IF FOUND THEN
    IF tx.order_id <> _order_id OR tx.channel <> 'presencial' THEN
      RETURN jsonb_build_object(
        'ok', false, 'error', 'idempotency_conflict');
    END IF;
    IF tx.status = 'paid' THEN
      RETURN jsonb_build_object(
        'ok', true, 'duplicate', true, 'transaction_id', tx.id,
        'order_id', tx.order_id, 'transaction_status', tx.status,
        'amount_cents', tx.amount_cents, 'paid_at', tx.paid_at);
    END IF;
  END IF;

  -- Pedido já capturado (presencial ou online): nunca cobra de novo.
  SELECT * INTO tx FROM public.payment_transactions
  WHERE order_id = _order_id
    AND status IN ('authorized', 'paid', 'partially_refunded',
                   'refunded', 'disputed')
  ORDER BY created_at
  LIMIT 1
  FOR UPDATE;
  IF FOUND THEN
    IF tx.channel = 'presencial' AND tx.status = 'paid' THEN
      RETURN jsonb_build_object(
        'ok', true, 'duplicate', true, 'transaction_id', tx.id,
        'order_id', tx.order_id, 'transaction_status', tx.status,
        'amount_cents', tx.amount_cents, 'paid_at', tx.paid_at);
    END IF;
    RETURN jsonb_build_object(
      'ok', false, 'error', 'order_already_paid',
      'transaction_id', tx.id, 'transaction_status', tx.status);
  END IF;

  -- Cobrança online pendente pode capturar a qualquer momento:
  -- confirmar presencial por cima criaria cobrança dupla.
  IF EXISTS (SELECT 1 FROM public.payment_transactions
             WHERE order_id = _order_id AND channel = 'online'
               AND status IN ('pending', 'processing')) THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'online_payment_pending');
  END IF;

  -- Transação presencial pendente do mesmo método é confirmada; sem
  -- ela, nasce paga (fluxo atual: pedido sem transação prévia).
  SELECT * INTO tx FROM public.payment_transactions
  WHERE order_id = _order_id AND channel = 'presencial'
    AND method = _method AND status IN ('pending', 'processing')
  ORDER BY created_at DESC
  LIMIT 1
  FOR UPDATE;
  IF FOUND THEN
    IF tx.amount_cents <> amount THEN
      RETURN jsonb_build_object(
        'ok', false, 'error', 'amount_mismatch',
        'transaction_id', tx.id, 'amount_cents', tx.amount_cents,
        'order_total_cents', amount);
    END IF;
    UPDATE public.payment_transactions SET
      status = 'paid', paid_at = now(),
      change_for_cents = coalesce(change_for, change_for_cents),
      fee_cents = 0, net_cents = amount_cents
    WHERE id = tx.id
    RETURNING * INTO tx;
  ELSE
    INSERT INTO public.payment_transactions (
      order_id, store_id, method, channel, status, amount_cents,
      fee_cents, net_cents, idempotency_key, change_for_cents,
      sandbox, paid_at)
    VALUES (
      _order_id, ord.store_id, _method, 'presencial', 'paid', amount,
      0, amount, _idempotency_key, change_for, false, now())
    RETURNING * INTO tx;
  END IF;

  PERFORM public.payment_audit_insert(
    _actor_id, 'admin', 'payment.manual_confirm_presencial',
    'transaction', tx.id, tx.order_id, tx.id, NULL, 'paid',
    tx.amount_cents,
    jsonb_build_object(
      'method', _method,
      'fulfillment_type', ord.fulfillment_type,
      'order_payment_method', ord.payment_method,
      'received_amount_cents', _received_amount_cents,
      'change_for_cents', tx.change_for_cents,
      'note', nullif(trim(coalesce(_note, '')), '')));
  RETURN jsonb_build_object(
    'ok', true, 'duplicate', false, 'transaction_id', tx.id,
    'order_id', tx.order_id, 'transaction_status', tx.status,
    'amount_cents', tx.amount_cents, 'fee_cents', tx.fee_cents,
    'net_cents', tx.net_cents,
    'change_for_cents', tx.change_for_cents, 'paid_at', tx.paid_at);
END $$;
REVOKE ALL ON FUNCTION public.manual_confirm_presencial(
  uuid, uuid, text, text, integer, integer, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.manual_confirm_presencial(
  uuid, uuid, text, text, integer, integer, text)
  TO service_role;

-- ---------------------------------------------------------------------------
-- request_refund: admin solicita estorno (total ou parcial). Online
-- fica 'requested' até o provedor confirmar via record_payment_event —
-- solicitar NÃO é estornar. Presencial registra a devolução já feita
-- pelo admin (succeeded + transação atualizada na mesma transação).
-- Teto: refunded + estornos abertos + novo <= amount, sob lock.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.request_refund(
  _transaction_id uuid, _actor_id uuid, _amount_cents integer,
  _reason text, _idempotency_key text, _note text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  tx public.payment_transactions;
  refund_row public.payment_refunds;
  open_refunds integer;
  new_refunded integer;
  new_status text;
BEGIN
  IF _transaction_id IS NULL OR _actor_id IS NULL
     OR _amount_cents IS NULL OR _amount_cents <= 0
     OR _reason IS NULL OR _reason NOT IN (
          'customer_request', 'order_cancelled', 'duplicate_charge',
          'amount_error', 'product_issue', 'other')
     OR _idempotency_key IS NULL
     OR char_length(_idempotency_key) NOT BETWEEN 8 AND 200
     OR char_length(coalesce(_note, '')) > 500
     OR coalesce(_note, '') ~ '[0-9]{13,}' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_refund');
  END IF;
  IF NOT public.has_role(_actor_id, 'admin') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'forbidden');
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('request-refund:' || _transaction_id::text));
  SELECT * INTO refund_row FROM public.payment_refunds
  WHERE idempotency_key = _idempotency_key
  FOR UPDATE;
  IF FOUND THEN
    IF refund_row.transaction_id <> _transaction_id
       OR refund_row.amount_cents <> _amount_cents THEN
      RETURN jsonb_build_object(
        'ok', false, 'error', 'idempotency_conflict');
    END IF;
    SELECT * INTO tx FROM public.payment_transactions
    WHERE id = _transaction_id;
    RETURN jsonb_build_object(
      'ok', true, 'duplicate', true, 'refund_id', refund_row.id,
      'refund_status', refund_row.status,
      'transaction_id', tx.id, 'transaction_status', tx.status,
      'amount_cents', refund_row.amount_cents,
      'refunded_cents', tx.refunded_cents);
  END IF;

  SELECT * INTO tx FROM public.payment_transactions
  WHERE id = _transaction_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'transaction_not_found');
  END IF;
  IF tx.status NOT IN ('paid', 'partially_refunded') THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'transaction_not_refundable',
      'transaction_status', tx.status);
  END IF;
  SELECT coalesce(sum(amount_cents), 0)::integer INTO open_refunds
  FROM public.payment_refunds
  WHERE transaction_id = tx.id AND status IN ('requested', 'processing');
  IF tx.refunded_cents + open_refunds + _amount_cents > tx.amount_cents THEN
    RETURN jsonb_build_object(
      'ok', false, 'error', 'refund_exceeds_amount',
      'amount_cents', tx.amount_cents,
      'refunded_cents', tx.refunded_cents,
      'open_refunds_cents', open_refunds);
  END IF;

  IF tx.channel = 'presencial' THEN
    INSERT INTO public.payment_refunds (
      transaction_id, order_id, provider, idempotency_key,
      amount_cents, reason, note, status, sandbox, requested_by,
      processed_at)
    VALUES (
      tx.id, tx.order_id, NULL, _idempotency_key, _amount_cents,
      _reason, nullif(trim(coalesce(_note, '')), ''), 'succeeded',
      false, _actor_id, now())
    RETURNING * INTO refund_row;
    new_refunded := tx.refunded_cents + _amount_cents;
    new_status := CASE WHEN new_refunded = tx.amount_cents
                       THEN 'refunded' ELSE 'partially_refunded' END;
    UPDATE public.payment_transactions SET
      refunded_cents = new_refunded, status = new_status
    WHERE id = tx.id
    RETURNING * INTO tx;
  ELSE
    INSERT INTO public.payment_refunds (
      transaction_id, order_id, provider, idempotency_key,
      amount_cents, reason, note, status, sandbox, requested_by)
    VALUES (
      tx.id, tx.order_id, tx.provider, _idempotency_key, _amount_cents,
      _reason, nullif(trim(coalesce(_note, '')), ''), 'requested',
      tx.sandbox, _actor_id)
    RETURNING * INTO refund_row;
  END IF;

  PERFORM public.payment_audit_insert(
    _actor_id, 'admin', 'payment.refund.requested', 'refund',
    refund_row.id, tx.order_id, tx.id, NULL, refund_row.status,
    _amount_cents,
    jsonb_build_object('reason', _reason, 'channel', tx.channel,
                       'transaction_status', tx.status,
                       'refunded_cents', tx.refunded_cents));
  RETURN jsonb_build_object(
    'ok', true, 'duplicate', false, 'refund_id', refund_row.id,
    'refund_status', refund_row.status, 'transaction_id', tx.id,
    'order_id', tx.order_id, 'transaction_status', tx.status,
    'amount_cents', refund_row.amount_cents,
    'refunded_cents', tx.refunded_cents, 'sandbox', tx.sandbox);
END $$;
REVOKE ALL ON FUNCTION public.request_refund(
  uuid, uuid, integer, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.request_refund(
  uuid, uuid, integer, text, text, text)
  TO service_role;

COMMENT ON FUNCTION public.record_payment_event(
  text, text, text, text, boolean, text, jsonb, text, integer, integer,
  text, integer, timestamptz) IS
  'Fase 24: webhook normalizado (service_role). Idempotente por provider+evento, valida assinatura/valor/transição, fora de ordem não regride, divergência vira reconciliation_entries.';
COMMENT ON FUNCTION public.manual_confirm_presencial(
  uuid, uuid, text, text, integer, integer, text) IS
  'Fase 24: admin confirma recebimento presencial na entrega/retirada pelo total do pedido. Online nunca é confirmado manualmente.';
COMMENT ON FUNCTION public.request_refund(
  uuid, uuid, integer, text, text, text) IS
  'Fase 24: admin solicita estorno. Online fica requested até o webhook; presencial registra devolução já feita.';
