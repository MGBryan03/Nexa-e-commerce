-- ===========================================================================
-- Fase 33 — CRM, campanhas/consentimento e atendimento (support tickets).
--
-- ATENÇÃO: migration NÃO aplicada em nenhum ambiente por esta frente.
-- Aplicar somente depois da 0023, em ambiente explicitamente identificado,
-- após backup lógico com restore provado e homologação; produção exige
-- autorização explícita separada e nunca o banco oficial do NexaPDV.
-- Idempotente: pode ser reexecutada sem duplicar objetos nem apagar dados.
--
-- Contrato:
--   * profiles.birth_date é VOLUNTÁRIA (NULL = não informado); só o dono
--     lê/edita pelo RLS existente de profiles. Data futura é recusada.
--   * Marketing é OPT-IN por canal: notification_preferences ganha
--     marketing_email/whatsapp/push/in_app (default false), channel_push e
--     timestamps de consentimento/opt-out mantidos por trigger (o cliente
--     não forja timestamp). Ligar o marketing de um canal liga o canal
--     (channel_email/whatsapp/push); desligar o canal desliga o marketing
--     dele (opt-out registrado). Envio de marketing exige marketing_<canal>
--     E channel_<canal> (in_app não tem channel_*: basta o opt-in).
--   * crm_customer_profiles / crm_segments / crm_campaigns: CRUD direto
--     sob RLS RBAC (has_permission OU admin legado, via crm_can).
--     Campanha travada fora de draft/scheduled: status queued/processing/
--     completed/failed/cancelled só muda pelas RPCs (GUC app.crm_system,
--     padrão app.rbac_invite_accept da 0019) ou service_role.
--   * notification_provider_settings: singleton, email/whatsapp/push
--     nascem enabled=false, provider/secret_ref NULL. secret_ref guarda SÓ
--     o NOME da variável/cofre (padrão 0012/0015); credencial nunca no
--     banco. enabled exige provider + secret_ref (CHECK). frequency_cap:
--     no máximo frequency_cap_max entregas de marketing por cliente em
--     frequency_cap_days dias (0 dias = sem teto), contando todos os
--     canais, na fila e já enviadas/entregues.
--   * crm_deliveries é a outbox: uma linha por destinatário da campanha,
--     inclusive quem foi barrado (blocked_consent / suppressed_frequency /
--     disabled), dedupe_key única 'campaign:user:channel', payload SEM
--     PII (só conteúdo da campanha; destino é resolvido pelo adapter a
--     partir de user_id, nunca gravado aqui).
--   * crm_enqueue_campaign (campaigns.approve): valida status
--     draft/scheduled, scheduled_at vencido (futuro = campaign_not_due;
--     quem agenda chama a RPC na hora), segmento ativo, cupom ativo na
--     promotions (se houver) e classifica cada destinatário por
--     consentimento -> teto de frequência -> provedor desligado
--     (disabled; in_app sempre entra queued). Marca confirmed_by/at.
--   * crm_process_outbox (service_role): claim FOR UPDATE SKIP LOCKED.
--     in_app grava notifications (event crm_campaign, dedupe por campanha)
--     e marca sent — envio real, dentro do banco. Externo com provedor
--     DESLIGADO não é reivindicado (fica queued/disabled, sem queimar
--     tentativa). Externo com provedor LIGADO mas sem adapter no banco:
--     failed/provider_not_configured com backoff até max_attempts —
--     NUNCA simula sent externo. Ou seja: só ligue o provedor quando o
--     adapter existir; o adapter reivindica as queued externas direto
--     como service_role e reporta via crm_delivery_result, sem rodar o
--     process_outbox sobre elas. Consentimento e teto são REconferidos
--     no processamento (opt-out posterior ao enqueue barra o envio).
--     disabled volta a queued quando o provedor é ligado.
--   * Atendimento: support_tickets/support_messages só nascem pelas RPCs
--     (sem INSERT/UPDATE direto de authenticated). Cliente lê os próprios
--     tickets e mensagens visibility='customer'; nota interna nunca vaza.
--     Resposta da equipe visível ao cliente gera notification in_app real
--     (event support_reply) + delivery transactional sent.
--   * Auditoria em rbac_audit_log (triggers + RPCs), details SEM PII:
--     só ids, status, canal, tipo e contagens — nunca corpo, assunto,
--     nota interna, tags (só a quantidade), telefone ou e-mail.
--   * crm_customers_admin mascara telefone (*** + 4 últimos) e omite
--     birth_date/internal_notes sem customers.edit/export (admin legado e
--     service_role veem completo; service_role só é alcançado pelo
--     servidor após assert de permissão).
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- Helpers internos.
-- ---------------------------------------------------------------------------

-- Permissão RBAC do chamador OU admin legado. auth.uid() NULL só ocorre
-- para service_role/postgres (anon não tem EXECUTE nas RPCs nem policies),
-- tratado como servidor confiável, padrão da 0019/0023.
CREATE OR REPLACE FUNCTION public.crm_can(_permission text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT auth.uid() IS NULL
      OR public.has_permission(auth.uid(), _permission)
      OR public.has_role(auth.uid(), 'admin')
$$;
REVOKE ALL ON FUNCTION public.crm_can(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.crm_can(text) TO authenticated, service_role;

-- Auditoria sem PII. Só RPCs/triggers SECURITY DEFINER chamam.
CREATE OR REPLACE FUNCTION public.crm_audit(
  _action text, _entity_type text, _entity_id text, _details jsonb)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  INSERT INTO public.rbac_audit_log (actor_id, action, entity_type, entity_id, details)
  VALUES (auth.uid(), _action, _entity_type, _entity_id,
          coalesce(_details, '{}'::jsonb))
$$;
REVOKE ALL ON FUNCTION public.crm_audit(text, text, text, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.crm_audit(text, text, text, jsonb)
  TO service_role;

-- Inteiro de criteria jsonb, com faixa. Ausente/NULL devolve o default.
CREATE OR REPLACE FUNCTION public.crm_criteria_int(
  _criteria jsonb, _key text, _default integer,
  _min integer, _max integer)
RETURNS integer LANGUAGE plpgsql IMMUTABLE SET search_path = public AS $$
DECLARE v text := _criteria ->> _key;
BEGIN
  IF v IS NULL THEN RETURN _default; END IF;
  IF jsonb_typeof(_criteria -> _key) <> 'number' OR v !~ '^[0-9]+$' THEN
    RAISE EXCEPTION 'invalid_criteria:%_not_integer', _key;
  END IF;
  IF v::bigint < _min OR v::bigint > _max THEN
    RAISE EXCEPTION 'invalid_criteria:%_out_of_range', _key;
  END IF;
  RETURN v::integer;
END $$;
REVOKE ALL ON FUNCTION public.crm_criteria_int(jsonb, text, integer, integer, integer)
  FROM PUBLIC, anon, authenticated;

-- Valida criteria de segmento e devolve o kind. Parâmetros irrelevantes
-- para o kind são validados (tipo/faixa) e ignorados na seleção.
CREATE OR REPLACE FUNCTION public.crm_validate_segment_criteria(_criteria jsonb)
RETURNS text LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_kind text;
  v_key text;
BEGIN
  IF _criteria IS NULL OR jsonb_typeof(_criteria) <> 'object' THEN
    RAISE EXCEPTION 'invalid_criteria:not_object';
  END IF;
  FOR v_key IN SELECT jsonb_object_keys(_criteria) LOOP
    IF v_key NOT IN ('kind', 'days', 'min_orders', 'min_points',
                     'category_slug', 'month') THEN
      RAISE EXCEPTION 'invalid_criteria:unknown_key_%', v_key;
    END IF;
  END LOOP;
  v_kind := _criteria ->> 'kind';
  IF v_kind IS NULL OR v_kind NOT IN ('new', 'recurrent', 'inactive',
      'abandoned_cart', 'loyalty', 'category', 'birthday') THEN
    RAISE EXCEPTION 'invalid_criteria:kind';
  END IF;
  PERFORM public.crm_criteria_int(_criteria, 'days', NULL, 1, 3650);
  PERFORM public.crm_criteria_int(_criteria, 'min_orders', NULL, 0, 10000);
  PERFORM public.crm_criteria_int(_criteria, 'min_points', NULL, 0, 100000000);
  PERFORM public.crm_criteria_int(_criteria, 'month', NULL, 1, 12);
  IF _criteria ? 'category_slug' THEN
    IF jsonb_typeof(_criteria -> 'category_slug') <> 'string'
       OR (_criteria ->> 'category_slug') !~ '^[a-z0-9][a-z0-9-]{0,79}$' THEN
      RAISE EXCEPTION 'invalid_criteria:category_slug';
    END IF;
  END IF;
  IF v_kind = 'category' THEN
    IF NOT (_criteria ? 'category_slug') THEN
      RAISE EXCEPTION 'invalid_criteria:category_slug_required';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.categories
                   WHERE slug = _criteria ->> 'category_slug') THEN
      RAISE EXCEPTION 'invalid_criteria:category_not_found';
    END IF;
  END IF;
  RETURN v_kind;
END $$;
REVOKE ALL ON FUNCTION public.crm_validate_segment_criteria(jsonb)
  FROM PUBLIC, anon, authenticated;



-- Backoff exponencial com teto: 5min, 15min, 45min, ... até 12h.
CREATE OR REPLACE FUNCTION public.crm_backoff_interval(_attempts integer)
RETURNS interval LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT make_interval(mins =>
    least(5 * power(3, greatest(coalesce(_attempts, 1), 1) - 1), 720)::integer)
$$;
REVOKE ALL ON FUNCTION public.crm_backoff_interval(integer)
  FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- profiles.birth_date voluntária.
-- ---------------------------------------------------------------------------
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS birth_date date;
DO $$ BEGIN
  ALTER TABLE public.profiles ADD CONSTRAINT profiles_birth_date_range_check
    CHECK (birth_date IS NULL OR birth_date >= date '1900-01-01');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE OR REPLACE FUNCTION public.crm_validate_birth_date()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NEW.birth_date IS NOT NULL
     AND NEW.birth_date > (now() AT TIME ZONE 'America/Sao_Paulo')::date THEN
    RAISE EXCEPTION 'invalid_birth_date:future';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.crm_validate_birth_date()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS profiles_birth_date_validate ON public.profiles;
CREATE TRIGGER profiles_birth_date_validate
  BEFORE INSERT OR UPDATE OF birth_date ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.crm_validate_birth_date();
COMMENT ON COLUMN public.profiles.birth_date IS
  'Fase 33: data de nascimento VOLUNTÁRIA (NULL = não informado), p/ campanha de aniversário.';

-- ---------------------------------------------------------------------------
-- notification_preferences: opt-in de marketing por canal + timestamps.
-- ---------------------------------------------------------------------------
ALTER TABLE public.notification_preferences
  ADD COLUMN IF NOT EXISTS marketing_email boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS marketing_whatsapp boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS marketing_push boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS marketing_in_app boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS channel_push boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS marketing_email_consent_at timestamptz,
  ADD COLUMN IF NOT EXISTS marketing_email_optout_at timestamptz,
  ADD COLUMN IF NOT EXISTS marketing_whatsapp_consent_at timestamptz,
  ADD COLUMN IF NOT EXISTS marketing_whatsapp_optout_at timestamptz,
  ADD COLUMN IF NOT EXISTS marketing_push_consent_at timestamptz,
  ADD COLUMN IF NOT EXISTS marketing_push_optout_at timestamptz,
  ADD COLUMN IF NOT EXISTS marketing_in_app_consent_at timestamptz,
  ADD COLUMN IF NOT EXISTS marketing_in_app_optout_at timestamptz;

-- Timestamps são do servidor: transição liga -> consent_at=now() e limpa
-- optout; desliga -> optout_at=now() (consent_at fica como histórico);
-- sem transição, timestamp enviado pelo cliente é ignorado (preserva OLD).
-- Nome com "_a_" de propósito: BEFORE triggers rodam em ordem alfabética e
-- este precisa sincronizar channel_whatsapp ANTES do trigger da 0001
-- (notification_preferences_consent) registrar whatsapp_consent_at.
CREATE OR REPLACE FUNCTION public.crm_marketing_consent_timestamps()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.marketing_email THEN
      NEW.channel_email := true;
      NEW.marketing_email_consent_at := now();
    ELSE NEW.marketing_email_consent_at := NULL; END IF;
    NEW.marketing_email_optout_at := NULL;
    IF NEW.marketing_whatsapp THEN
      NEW.channel_whatsapp := true;
      NEW.marketing_whatsapp_consent_at := now();
    ELSE NEW.marketing_whatsapp_consent_at := NULL; END IF;
    NEW.marketing_whatsapp_optout_at := NULL;
    IF NEW.marketing_push THEN
      NEW.channel_push := true;
      NEW.marketing_push_consent_at := now();
    ELSE NEW.marketing_push_consent_at := NULL; END IF;
    NEW.marketing_push_optout_at := NULL;
    IF NEW.marketing_in_app THEN
      NEW.marketing_in_app_consent_at := now();
    ELSE NEW.marketing_in_app_consent_at := NULL; END IF;
    NEW.marketing_in_app_optout_at := NULL;
    RETURN NEW;
  END IF;

  -- Desligar o canal (sem mexer no marketing no mesmo update) é opt-out.
  IF OLD.channel_email AND NOT NEW.channel_email
     AND NEW.marketing_email = OLD.marketing_email THEN
    NEW.marketing_email := false;
  END IF;
  IF OLD.channel_whatsapp AND NOT NEW.channel_whatsapp
     AND NEW.marketing_whatsapp = OLD.marketing_whatsapp THEN
    NEW.marketing_whatsapp := false;
  END IF;
  IF OLD.channel_push AND NOT NEW.channel_push
     AND NEW.marketing_push = OLD.marketing_push THEN
    NEW.marketing_push := false;
  END IF;

  IF NEW.marketing_email AND NOT OLD.marketing_email THEN
    NEW.channel_email := true;
    NEW.marketing_email_consent_at := now();
    NEW.marketing_email_optout_at := NULL;
  ELSIF NOT NEW.marketing_email AND OLD.marketing_email THEN
    NEW.marketing_email_optout_at := now();
    NEW.marketing_email_consent_at := OLD.marketing_email_consent_at;
  ELSE
    NEW.marketing_email_consent_at := OLD.marketing_email_consent_at;
    NEW.marketing_email_optout_at := OLD.marketing_email_optout_at;
  END IF;

  IF NEW.marketing_whatsapp AND NOT OLD.marketing_whatsapp THEN
    NEW.channel_whatsapp := true;
    NEW.marketing_whatsapp_consent_at := now();
    NEW.marketing_whatsapp_optout_at := NULL;
  ELSIF NOT NEW.marketing_whatsapp AND OLD.marketing_whatsapp THEN
    NEW.marketing_whatsapp_optout_at := now();
    NEW.marketing_whatsapp_consent_at := OLD.marketing_whatsapp_consent_at;
  ELSE
    NEW.marketing_whatsapp_consent_at := OLD.marketing_whatsapp_consent_at;
    NEW.marketing_whatsapp_optout_at := OLD.marketing_whatsapp_optout_at;
  END IF;

  IF NEW.marketing_push AND NOT OLD.marketing_push THEN
    NEW.channel_push := true;
    NEW.marketing_push_consent_at := now();
    NEW.marketing_push_optout_at := NULL;
  ELSIF NOT NEW.marketing_push AND OLD.marketing_push THEN
    NEW.marketing_push_optout_at := now();
    NEW.marketing_push_consent_at := OLD.marketing_push_consent_at;
  ELSE
    NEW.marketing_push_consent_at := OLD.marketing_push_consent_at;
    NEW.marketing_push_optout_at := OLD.marketing_push_optout_at;
  END IF;

  IF NEW.marketing_in_app AND NOT OLD.marketing_in_app THEN
    NEW.marketing_in_app_consent_at := now();
    NEW.marketing_in_app_optout_at := NULL;
  ELSIF NOT NEW.marketing_in_app AND OLD.marketing_in_app THEN
    NEW.marketing_in_app_optout_at := now();
    NEW.marketing_in_app_consent_at := OLD.marketing_in_app_consent_at;
  ELSE
    NEW.marketing_in_app_consent_at := OLD.marketing_in_app_consent_at;
    NEW.marketing_in_app_optout_at := OLD.marketing_in_app_optout_at;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.crm_marketing_consent_timestamps()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS notification_preferences_a_marketing_consent
  ON public.notification_preferences;
CREATE TRIGGER notification_preferences_a_marketing_consent
  BEFORE INSERT OR UPDATE ON public.notification_preferences
  FOR EACH ROW EXECUTE FUNCTION public.crm_marketing_consent_timestamps();

-- Auditoria de consentimento: uma linha por canal alterado, sem PII
-- (actor é o próprio cliente; entity é o user_id).
CREATE OR REPLACE FUNCTION public.crm_consent_audit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.marketing_email IS DISTINCT FROM OLD.marketing_email THEN
    IF NEW.marketing_email OR TG_OP = 'UPDATE' THEN
      PERFORM public.crm_audit('crm_consent.updated', 'crm_consent',
        NEW.user_id::text,
        jsonb_build_object('channel', 'email', 'enabled', NEW.marketing_email));
    END IF;
  END IF;
  IF TG_OP = 'INSERT' OR NEW.marketing_whatsapp IS DISTINCT FROM OLD.marketing_whatsapp THEN
    IF NEW.marketing_whatsapp OR TG_OP = 'UPDATE' THEN
      PERFORM public.crm_audit('crm_consent.updated', 'crm_consent',
        NEW.user_id::text,
        jsonb_build_object('channel', 'whatsapp', 'enabled', NEW.marketing_whatsapp));
    END IF;
  END IF;
  IF TG_OP = 'INSERT' OR NEW.marketing_push IS DISTINCT FROM OLD.marketing_push THEN
    IF NEW.marketing_push OR TG_OP = 'UPDATE' THEN
      PERFORM public.crm_audit('crm_consent.updated', 'crm_consent',
        NEW.user_id::text,
        jsonb_build_object('channel', 'push', 'enabled', NEW.marketing_push));
    END IF;
  END IF;
  IF TG_OP = 'INSERT' OR NEW.marketing_in_app IS DISTINCT FROM OLD.marketing_in_app THEN
    IF NEW.marketing_in_app OR TG_OP = 'UPDATE' THEN
      PERFORM public.crm_audit('crm_consent.updated', 'crm_consent',
        NEW.user_id::text,
        jsonb_build_object('channel', 'in_app', 'enabled', NEW.marketing_in_app));
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.crm_consent_audit()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS notification_preferences_marketing_audit
  ON public.notification_preferences;
CREATE TRIGGER notification_preferences_marketing_audit
  AFTER INSERT OR UPDATE ON public.notification_preferences
  FOR EACH ROW EXECUTE FUNCTION public.crm_consent_audit();

-- ---------------------------------------------------------------------------
-- Tabelas CRM / atendimento.
-- ---------------------------------------------------------------------------

-- Perfil de atendimento do cliente (equipe). internal_notes NUNCA é do
-- cliente: sem policy de leitura própria nesta tabela.
CREATE TABLE IF NOT EXISTS public.crm_customer_profiles (
  customer_id uuid PRIMARY KEY
    REFERENCES public.profiles(id) ON DELETE CASCADE,
  service_status text NOT NULL DEFAULT 'active'
    CHECK (service_status IN ('active', 'vip', 'attention', 'suspended', 'inactive')),
  tags text[] NOT NULL DEFAULT '{}'::text[]
    CHECK (cardinality(tags) <= 50),
  internal_notes text
    CHECK (internal_notes IS NULL OR char_length(internal_notes) <= 4000),
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS crm_customer_profiles_status_idx
  ON public.crm_customer_profiles (service_status);
CREATE INDEX IF NOT EXISTS crm_customer_profiles_tags_idx
  ON public.crm_customer_profiles USING gin (tags);

CREATE TABLE IF NOT EXISTS public.crm_segments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 2 AND 120),
  description text CHECK (description IS NULL OR char_length(description) <= 500),
  criteria jsonb NOT NULL DEFAULT '{"kind": "new", "days": 30}'::jsonb
    CHECK (jsonb_typeof(criteria) = 'object'),
  active boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS crm_segments_active_idx
  ON public.crm_segments (active, created_at DESC);

CREATE TABLE IF NOT EXISTS public.crm_campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 2 AND 120),
  campaign_type text NOT NULL DEFAULT 'offer'
    CHECK (campaign_type IN ('offer', 'coupon', 'replenishment', 'birthday',
                             'reminder', 'loyalty')),
  segment_id uuid REFERENCES public.crm_segments(id) ON DELETE SET NULL,
  channel text NOT NULL DEFAULT 'in_app'
    CHECK (channel IN ('in_app', 'email', 'whatsapp', 'push')),
  -- subject vira título da notification in_app (teto 120 da 0001);
  -- body vira o corpo (teto 500 da 0001). Não truncar em silêncio.
  subject text CHECK (subject IS NULL
    OR char_length(btrim(subject)) BETWEEN 1 AND 120),
  body text NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 500),
  coupon_code text CHECK (coupon_code IS NULL
    OR coupon_code ~ '^[A-Z0-9][A-Z0-9_-]{2,39}$'),
  scheduled_at timestamptz,
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'scheduled', 'queued', 'processing',
                       'completed', 'cancelled', 'failed')),
  confirmed_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  confirmed_at timestamptz,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT crm_campaigns_scheduled_requires_at
    CHECK (status <> 'scheduled' OR scheduled_at IS NOT NULL),
  CONSTRAINT crm_campaigns_confirmed_pair
    CHECK ((confirmed_by IS NULL) = (confirmed_at IS NULL))
);
CREATE INDEX IF NOT EXISTS crm_campaigns_status_idx
  ON public.crm_campaigns (status, scheduled_at NULLS LAST, created_at DESC);
CREATE INDEX IF NOT EXISTS crm_campaigns_segment_idx
  ON public.crm_campaigns (segment_id);

-- Singleton de provedores externos. Nasce tudo desligado e sem provedor.
CREATE TABLE IF NOT EXISTS public.notification_provider_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  email_enabled boolean NOT NULL DEFAULT false,
  email_provider text CHECK (email_provider IS NULL
    OR email_provider ~ '^[a-z][a-z0-9_-]{1,63}$'),
  email_secret_ref text CHECK (email_secret_ref IS NULL
    OR email_secret_ref ~ '^[A-Z][A-Z0-9_]{2,127}$'),
  whatsapp_enabled boolean NOT NULL DEFAULT false,
  whatsapp_provider text CHECK (whatsapp_provider IS NULL
    OR whatsapp_provider ~ '^[a-z][a-z0-9_-]{1,63}$'),
  whatsapp_secret_ref text CHECK (whatsapp_secret_ref IS NULL
    OR whatsapp_secret_ref ~ '^[A-Z][A-Z0-9_]{2,127}$'),
  push_enabled boolean NOT NULL DEFAULT false,
  push_provider text CHECK (push_provider IS NULL
    OR push_provider ~ '^[a-z][a-z0-9_-]{1,63}$'),
  push_secret_ref text CHECK (push_secret_ref IS NULL
    OR push_secret_ref ~ '^[A-Z][A-Z0-9_]{2,127}$'),
  frequency_cap_days integer NOT NULL DEFAULT 7
    CHECK (frequency_cap_days BETWEEN 0 AND 365),
  frequency_cap_max integer NOT NULL DEFAULT 2
    CHECK (frequency_cap_max BETWEEN 1 AND 100),
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT notification_provider_email_gate
    CHECK (NOT email_enabled
      OR (email_provider IS NOT NULL AND email_secret_ref IS NOT NULL)),
  CONSTRAINT notification_provider_whatsapp_gate
    CHECK (NOT whatsapp_enabled
      OR (whatsapp_provider IS NOT NULL AND whatsapp_secret_ref IS NOT NULL)),
  CONSTRAINT notification_provider_push_gate
    CHECK (NOT push_enabled
      OR (push_provider IS NOT NULL AND push_secret_ref IS NOT NULL))
);
INSERT INTO public.notification_provider_settings (id)
VALUES (true)
ON CONFLICT (id) DO NOTHING;

-- Outbox de entregas. campaign_id NULL só em transactional (atendimento).
CREATE TABLE IF NOT EXISTS public.crm_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid REFERENCES public.crm_campaigns(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  channel text NOT NULL
    CHECK (channel IN ('in_app', 'email', 'whatsapp', 'push')),
  kind text NOT NULL DEFAULT 'marketing'
    CHECK (kind IN ('marketing', 'transactional')),
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'disabled', 'blocked_consent',
                      'suppressed_frequency', 'sent', 'failed',
                      'delivered', 'bounced', 'cancelled')),
  dedupe_key text NOT NULL UNIQUE
    CHECK (char_length(dedupe_key) BETWEEN 1 AND 200),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 3
    CHECK (max_attempts BETWEEN 1 AND 10),
  next_attempt_at timestamptz,
  last_error text CHECK (last_error IS NULL OR char_length(last_error) <= 500),
  provider_message_id text CHECK (provider_message_id IS NULL
    OR char_length(provider_message_id) <= 200),
  scheduled_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  delivered_at timestamptz,
  -- Sem PII: só conteúdo da campanha / ids. Destino nunca é gravado aqui.
  payload jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(payload) = 'object')
    CHECK (NOT (payload ?| ARRAY[
      'email', 'phone', 'name', 'address', 'cpf', 'cnpj', 'token',
      'secret', 'password', 'card', 'pan', 'cvv'])),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT crm_deliveries_marketing_requires_campaign
    CHECK (kind <> 'marketing' OR campaign_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS crm_deliveries_claim_idx
  ON public.crm_deliveries (status, scheduled_at, next_attempt_at);
CREATE INDEX IF NOT EXISTS crm_deliveries_campaign_idx
  ON public.crm_deliveries (campaign_id, status);
CREATE INDEX IF NOT EXISTS crm_deliveries_user_idx
  ON public.crm_deliveries (user_id, kind, status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.support_tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  order_id uuid REFERENCES public.orders(id) ON DELETE SET NULL,
  category text NOT NULL DEFAULT 'other'
    CHECK (category IN ('order', 'delivery', 'payment', 'product',
                        'account', 'loyalty', 'other')),
  priority text NOT NULL DEFAULT 'normal'
    CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  status text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'in_progress', 'waiting_customer',
                      'resolved', 'closed')),
  subject text NOT NULL CHECK (char_length(btrim(subject)) BETWEEN 3 AND 160),
  assignee_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  resolved_at timestamptz,
  last_message_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS support_tickets_customer_idx
  ON public.support_tickets (customer_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS support_tickets_queue_idx
  ON public.support_tickets (status, priority, last_message_at DESC);
CREATE INDEX IF NOT EXISTS support_tickets_assignee_idx
  ON public.support_tickets (assignee_id, status)
  WHERE assignee_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS support_tickets_order_idx
  ON public.support_tickets (order_id) WHERE order_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.support_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id uuid NOT NULL REFERENCES public.support_tickets(id) ON DELETE CASCADE,
  author_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  author_type text NOT NULL CHECK (author_type IN ('customer', 'staff')),
  visibility text NOT NULL DEFAULT 'customer'
    CHECK (visibility IN ('customer', 'internal')),
  body text NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 4000),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT support_messages_customer_not_internal
    CHECK (author_type <> 'customer' OR visibility = 'customer')
);
CREATE INDEX IF NOT EXISTS support_messages_ticket_idx
  ON public.support_messages (ticket_id, created_at);

-- notifications (0001/0017): novos eventos do CRM/atendimento.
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
      'order_cancellation_requested', 'order_cancellation_decided',
      'crm_campaign', 'support_reply'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ---------------------------------------------------------------------------
-- Guards e auditoria das tabelas (valem p/ escrita direta via RLS também).
-- ---------------------------------------------------------------------------

-- Tags normalizadas (trim/minúsculas/sem duplicar), 1..40 chars cada.
CREATE OR REPLACE FUNCTION public.crm_guard_customer_profile()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE v_tag text;
BEGIN
  IF auth.uid() IS NOT NULL THEN
    NEW.updated_by := auth.uid();
  END IF;
  SELECT coalesce(array_agg(DISTINCT t ORDER BY t), '{}'::text[])
    INTO NEW.tags
  FROM (SELECT lower(btrim(x)) AS t FROM unnest(NEW.tags) AS x) s
  WHERE t <> '';
  FOREACH v_tag IN ARRAY NEW.tags LOOP
    IF char_length(v_tag) > 40 THEN
      RAISE EXCEPTION 'invalid_tag:too_long';
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.crm_guard_customer_profile()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS crm_customer_profiles_guard
  ON public.crm_customer_profiles;
CREATE TRIGGER crm_customer_profiles_guard
  BEFORE INSERT OR UPDATE ON public.crm_customer_profiles
  FOR EACH ROW EXECUTE FUNCTION public.crm_guard_customer_profile();

CREATE OR REPLACE FUNCTION public.crm_guard_segment()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF TG_OP = 'INSERT' AND auth.uid() IS NOT NULL THEN
    NEW.created_by := auth.uid();
  ELSIF TG_OP = 'UPDATE' THEN
    NEW.created_by := OLD.created_by;
  END IF;
  PERFORM public.crm_validate_segment_criteria(NEW.criteria);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.crm_guard_segment()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS crm_segments_guard ON public.crm_segments;
CREATE TRIGGER crm_segments_guard
  BEFORE INSERT OR UPDATE ON public.crm_segments
  FOR EACH ROW EXECUTE FUNCTION public.crm_guard_segment();

CREATE OR REPLACE FUNCTION public.crm_guard_campaign()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_system boolean :=
    coalesce(current_setting('app.crm_system', true), '') = '1';
  v_content_changed boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF auth.uid() IS NOT NULL AND NOT v_system
       AND OLD.status NOT IN ('draft', 'cancelled') THEN
      RAISE EXCEPTION 'campaign_locked:%', OLD.status;
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF auth.uid() IS NOT NULL THEN
      NEW.created_by := auth.uid();
      IF NEW.status NOT IN ('draft', 'scheduled') THEN
        RAISE EXCEPTION 'invalid_campaign_status_on_create:%', NEW.status;
      END IF;
      IF NEW.confirmed_by IS NOT NULL OR NEW.confirmed_at IS NOT NULL THEN
        RAISE EXCEPTION 'invalid_campaign:confirmed_on_create';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE
  NEW.created_by := OLD.created_by;
  IF auth.uid() IS NULL OR v_system THEN
    RETURN NEW;
  END IF;
  IF OLD.status IN ('queued', 'processing', 'completed', 'failed', 'cancelled') THEN
    RAISE EXCEPTION 'campaign_locked:%', OLD.status;
  END IF;
  IF NEW.status NOT IN ('draft', 'scheduled', 'cancelled') THEN
    RAISE EXCEPTION 'invalid_campaign_transition:%_to_%', OLD.status, NEW.status;
  END IF;
  v_content_changed :=
    NEW.name IS DISTINCT FROM OLD.name
    OR NEW.campaign_type IS DISTINCT FROM OLD.campaign_type
    OR NEW.segment_id IS DISTINCT FROM OLD.segment_id
    OR NEW.channel IS DISTINCT FROM OLD.channel
    OR NEW.subject IS DISTINCT FROM OLD.subject
    OR NEW.body IS DISTINCT FROM OLD.body
    OR NEW.coupon_code IS DISTINCT FROM OLD.coupon_code
    OR NEW.scheduled_at IS DISTINCT FROM OLD.scheduled_at;
  IF v_content_changed AND OLD.status <> 'draft' AND NEW.status <> 'draft' THEN
    RAISE EXCEPTION 'campaign_locked:scheduled_content';
  END IF;
  IF (NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by
      OR NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at)
     AND NOT public.crm_can('campaigns.approve') THEN
    RAISE EXCEPTION 'forbidden:campaigns.approve';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.crm_guard_campaign()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS crm_campaigns_guard ON public.crm_campaigns;
CREATE TRIGGER crm_campaigns_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.crm_campaigns
  FOR EACH ROW EXECUTE FUNCTION public.crm_guard_campaign();

CREATE OR REPLACE FUNCTION public.crm_guard_provider_settings()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'provider_settings_singleton:cannot_delete';
  END IF;
  IF auth.uid() IS NOT NULL THEN
    NEW.updated_by := auth.uid();
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.crm_guard_provider_settings()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS notification_provider_settings_guard
  ON public.notification_provider_settings;
CREATE TRIGGER notification_provider_settings_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.notification_provider_settings
  FOR EACH ROW EXECUTE FUNCTION public.crm_guard_provider_settings();

CREATE OR REPLACE FUNCTION public.crm_guard_ticket()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NEW.status IN ('resolved', 'closed') THEN
    NEW.resolved_at := coalesce(NEW.resolved_at, now());
  ELSE
    NEW.resolved_at := NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.crm_guard_ticket()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS support_tickets_a_resolved_sync
  ON public.support_tickets;
CREATE TRIGGER support_tickets_a_resolved_sync
  BEFORE INSERT OR UPDATE ON public.support_tickets
  FOR EACH ROW EXECUTE FUNCTION public.crm_guard_ticket();

-- Mensagem nova: atualiza last_message_at do ticket e audita sem o corpo.
CREATE OR REPLACE FUNCTION public.crm_after_support_message()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  UPDATE public.support_tickets
  SET last_message_at = NEW.created_at
  WHERE id = NEW.ticket_id;
  PERFORM public.crm_audit('support_message.created', 'support_ticket',
    NEW.ticket_id::text,
    jsonb_build_object('message_id', NEW.id,
                       'author_type', NEW.author_type,
                       'visibility', NEW.visibility));
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.crm_after_support_message()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS support_messages_after_insert
  ON public.support_messages;
CREATE TRIGGER support_messages_after_insert
  AFTER INSERT ON public.support_messages
  FOR EACH ROW EXECUTE FUNCTION public.crm_after_support_message();

-- Auditoria genérica das entidades CRM/atendimento, details sem PII.
CREATE OR REPLACE FUNCTION public.crm_entity_audit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_row jsonb := to_jsonb(coalesce(NEW, OLD));
  v_details jsonb;
  v_entity text;
  v_id text;
BEGIN
  IF TG_TABLE_NAME = 'crm_customer_profiles' THEN
    v_entity := 'crm_customer_profile';
    v_id := v_row ->> 'customer_id';
    v_details := jsonb_build_object(
      'service_status', v_row ->> 'service_status',
      'tags_count', coalesce(jsonb_array_length(v_row -> 'tags'), 0),
      'has_internal_notes', (v_row ->> 'internal_notes') IS NOT NULL);
  ELSIF TG_TABLE_NAME = 'crm_segments' THEN
    v_entity := 'crm_segment';
    v_id := v_row ->> 'id';
    v_details := jsonb_build_object(
      'kind', v_row -> 'criteria' ->> 'kind',
      'active', (v_row ->> 'active')::boolean);
  ELSIF TG_TABLE_NAME = 'crm_campaigns' THEN
    v_entity := 'crm_campaign';
    v_id := v_row ->> 'id';
    v_details := jsonb_build_object(
      'status', v_row ->> 'status',
      'channel', v_row ->> 'channel',
      'campaign_type', v_row ->> 'campaign_type',
      'segment_id', v_row ->> 'segment_id',
      'has_coupon', (v_row ->> 'coupon_code') IS NOT NULL);
    IF TG_OP = 'UPDATE' THEN
      v_details := v_details || jsonb_build_object(
        'previous_status', OLD.status);
    END IF;
  ELSIF TG_TABLE_NAME = 'support_tickets' THEN
    v_entity := 'support_ticket';
    v_id := v_row ->> 'id';
    v_details := jsonb_build_object(
      'status', v_row ->> 'status',
      'priority', v_row ->> 'priority',
      'category', v_row ->> 'category',
      'assignee_id', v_row ->> 'assignee_id',
      'has_order', (v_row ->> 'order_id') IS NOT NULL);
    IF TG_OP = 'UPDATE' THEN
      -- Só audita mudança relevante; last_message_at/updated_at não.
      IF NEW.status IS NOT DISTINCT FROM OLD.status
         AND NEW.priority IS NOT DISTINCT FROM OLD.priority
         AND NEW.assignee_id IS NOT DISTINCT FROM OLD.assignee_id
         AND NEW.category IS NOT DISTINCT FROM OLD.category THEN
        RETURN NEW;
      END IF;
      v_details := v_details || jsonb_build_object(
        'previous_status', OLD.status);
    END IF;
  ELSE
    RETURN coalesce(NEW, OLD);
  END IF;
  PERFORM public.crm_audit(
    v_entity || '.' || CASE TG_OP
      WHEN 'INSERT' THEN 'created'
      WHEN 'UPDATE' THEN 'updated'
      ELSE 'deleted' END,
    v_entity, v_id, v_details);
  RETURN coalesce(NEW, OLD);
END $$;
REVOKE ALL ON FUNCTION public.crm_entity_audit()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS crm_customer_profiles_audit
  ON public.crm_customer_profiles;
CREATE TRIGGER crm_customer_profiles_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.crm_customer_profiles
  FOR EACH ROW EXECUTE FUNCTION public.crm_entity_audit();
DROP TRIGGER IF EXISTS crm_segments_audit ON public.crm_segments;
CREATE TRIGGER crm_segments_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.crm_segments
  FOR EACH ROW EXECUTE FUNCTION public.crm_entity_audit();
DROP TRIGGER IF EXISTS crm_campaigns_audit ON public.crm_campaigns;
CREATE TRIGGER crm_campaigns_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.crm_campaigns
  FOR EACH ROW EXECUTE FUNCTION public.crm_entity_audit();
DROP TRIGGER IF EXISTS support_tickets_audit ON public.support_tickets;
CREATE TRIGGER support_tickets_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.support_tickets
  FOR EACH ROW EXECUTE FUNCTION public.crm_entity_audit();

DROP TRIGGER IF EXISTS crm_customer_profiles_updated_at
  ON public.crm_customer_profiles;
CREATE TRIGGER crm_customer_profiles_updated_at
  BEFORE UPDATE ON public.crm_customer_profiles
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
DROP TRIGGER IF EXISTS crm_segments_updated_at ON public.crm_segments;
CREATE TRIGGER crm_segments_updated_at
  BEFORE UPDATE ON public.crm_segments
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
DROP TRIGGER IF EXISTS crm_campaigns_updated_at ON public.crm_campaigns;
CREATE TRIGGER crm_campaigns_updated_at
  BEFORE UPDATE ON public.crm_campaigns
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
DROP TRIGGER IF EXISTS notification_provider_settings_updated_at
  ON public.notification_provider_settings;
CREATE TRIGGER notification_provider_settings_updated_at
  BEFORE UPDATE ON public.notification_provider_settings
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
DROP TRIGGER IF EXISTS crm_deliveries_updated_at ON public.crm_deliveries;
CREATE TRIGGER crm_deliveries_updated_at
  BEFORE UPDATE ON public.crm_deliveries
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
DROP TRIGGER IF EXISTS support_tickets_updated_at ON public.support_tickets;
CREATE TRIGGER support_tickets_updated_at
  BEFORE UPDATE ON public.support_tickets
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Grants mínimos + RLS (RBAC ou admin legado; dono nos próprios tickets).
-- ---------------------------------------------------------------------------
REVOKE ALL ON public.crm_customer_profiles FROM PUBLIC, anon;
REVOKE ALL ON public.crm_segments FROM PUBLIC, anon;
REVOKE ALL ON public.crm_campaigns FROM PUBLIC, anon;
REVOKE ALL ON public.notification_provider_settings FROM PUBLIC, anon;
REVOKE ALL ON public.crm_deliveries FROM PUBLIC, anon;
REVOKE ALL ON public.support_tickets FROM PUBLIC, anon;
REVOKE ALL ON public.support_messages FROM PUBLIC, anon;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.crm_customer_profiles
  TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.crm_segments
  TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.crm_campaigns
  TO authenticated;
GRANT SELECT, UPDATE ON public.notification_provider_settings
  TO authenticated;
-- Outbox e atendimento: leitura sob RLS; escrita só RPC/service_role.
GRANT SELECT ON public.crm_deliveries TO authenticated;
GRANT SELECT ON public.support_tickets TO authenticated;
GRANT SELECT ON public.support_messages TO authenticated;

GRANT ALL ON public.crm_customer_profiles TO service_role;
GRANT ALL ON public.crm_segments TO service_role;
GRANT ALL ON public.crm_campaigns TO service_role;
GRANT ALL ON public.notification_provider_settings TO service_role;
GRANT ALL ON public.crm_deliveries TO service_role;
GRANT ALL ON public.support_tickets TO service_role;
GRANT ALL ON public.support_messages TO service_role;

ALTER TABLE public.crm_customer_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_segments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notification_provider_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.support_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.support_messages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "CRM perfil: leitura customers.view"
  ON public.crm_customer_profiles;
CREATE POLICY "CRM perfil: leitura customers.view"
  ON public.crm_customer_profiles FOR SELECT TO authenticated
  USING (public.crm_can('customers.view'));
DROP POLICY IF EXISTS "CRM perfil: criar customers.edit"
  ON public.crm_customer_profiles;
CREATE POLICY "CRM perfil: criar customers.edit"
  ON public.crm_customer_profiles FOR INSERT TO authenticated
  WITH CHECK (public.crm_can('customers.edit'));
DROP POLICY IF EXISTS "CRM perfil: editar customers.edit"
  ON public.crm_customer_profiles;
CREATE POLICY "CRM perfil: editar customers.edit"
  ON public.crm_customer_profiles FOR UPDATE TO authenticated
  USING (public.crm_can('customers.edit'))
  WITH CHECK (public.crm_can('customers.edit'));
DROP POLICY IF EXISTS "CRM perfil: apagar customers.delete"
  ON public.crm_customer_profiles;
CREATE POLICY "CRM perfil: apagar customers.delete"
  ON public.crm_customer_profiles FOR DELETE TO authenticated
  USING (public.crm_can('customers.delete'));

DROP POLICY IF EXISTS "CRM segmento: leitura campaigns/customers.view"
  ON public.crm_segments;
CREATE POLICY "CRM segmento: leitura campaigns/customers.view"
  ON public.crm_segments FOR SELECT TO authenticated
  USING (public.crm_can('campaigns.view')
      OR public.crm_can('customers.view'));
DROP POLICY IF EXISTS "CRM segmento: criar campaigns.create"
  ON public.crm_segments;
CREATE POLICY "CRM segmento: criar campaigns.create"
  ON public.crm_segments FOR INSERT TO authenticated
  WITH CHECK (public.crm_can('campaigns.create'));
DROP POLICY IF EXISTS "CRM segmento: editar campaigns.edit"
  ON public.crm_segments;
CREATE POLICY "CRM segmento: editar campaigns.edit"
  ON public.crm_segments FOR UPDATE TO authenticated
  USING (public.crm_can('campaigns.edit'))
  WITH CHECK (public.crm_can('campaigns.edit'));
DROP POLICY IF EXISTS "CRM segmento: apagar campaigns.delete"
  ON public.crm_segments;
CREATE POLICY "CRM segmento: apagar campaigns.delete"
  ON public.crm_segments FOR DELETE TO authenticated
  USING (public.crm_can('campaigns.delete'));

DROP POLICY IF EXISTS "CRM campanha: leitura campaigns.view"
  ON public.crm_campaigns;
CREATE POLICY "CRM campanha: leitura campaigns.view"
  ON public.crm_campaigns FOR SELECT TO authenticated
  USING (public.crm_can('campaigns.view'));
DROP POLICY IF EXISTS "CRM campanha: criar campaigns.create"
  ON public.crm_campaigns;
CREATE POLICY "CRM campanha: criar campaigns.create"
  ON public.crm_campaigns FOR INSERT TO authenticated
  WITH CHECK (public.crm_can('campaigns.create'));
DROP POLICY IF EXISTS "CRM campanha: editar campaigns.edit"
  ON public.crm_campaigns;
CREATE POLICY "CRM campanha: editar campaigns.edit"
  ON public.crm_campaigns FOR UPDATE TO authenticated
  USING (public.crm_can('campaigns.edit'))
  WITH CHECK (public.crm_can('campaigns.edit'));
DROP POLICY IF EXISTS "CRM campanha: apagar campaigns.delete"
  ON public.crm_campaigns;
CREATE POLICY "CRM campanha: apagar campaigns.delete"
  ON public.crm_campaigns FOR DELETE TO authenticated
  USING (public.crm_can('campaigns.delete'));

DROP POLICY IF EXISTS "Provedores: leitura settings/campaigns.view"
  ON public.notification_provider_settings;
CREATE POLICY "Provedores: leitura settings/campaigns.view"
  ON public.notification_provider_settings FOR SELECT TO authenticated
  USING (public.crm_can('settings.view')
      OR public.crm_can('campaigns.view'));
DROP POLICY IF EXISTS "Provedores: editar settings.edit"
  ON public.notification_provider_settings;
CREATE POLICY "Provedores: editar settings.edit"
  ON public.notification_provider_settings FOR UPDATE TO authenticated
  USING (public.crm_can('settings.edit'))
  WITH CHECK (public.crm_can('settings.edit'));

DROP POLICY IF EXISTS "CRM entregas: leitura campaigns.view"
  ON public.crm_deliveries;
CREATE POLICY "CRM entregas: leitura campaigns.view"
  ON public.crm_deliveries FOR SELECT TO authenticated
  USING (public.crm_can('campaigns.view'));

DROP POLICY IF EXISTS "Atendimento: ler próprios ou customers.view"
  ON public.support_tickets;
CREATE POLICY "Atendimento: ler próprios ou customers.view"
  ON public.support_tickets FOR SELECT TO authenticated
  USING (customer_id = (select auth.uid())
      OR public.crm_can('customers.view'));

DROP POLICY IF EXISTS "Atendimento msg: próprias visíveis ou equipe"
  ON public.support_messages;
CREATE POLICY "Atendimento msg: próprias visíveis ou equipe"
  ON public.support_messages FOR SELECT TO authenticated
  USING (public.crm_can('customers.view')
      OR (visibility = 'customer' AND EXISTS (
        SELECT 1 FROM public.support_tickets t
        WHERE t.id = support_messages.ticket_id
          AND t.customer_id = (select auth.uid()))));

-- Consentimento de marketing vigente para o canal (opt-in + canal ligado).
CREATE OR REPLACE FUNCTION public.crm_marketing_consent_ok(
  _user_id uuid, _channel text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT coalesce((
    SELECT CASE _channel
      WHEN 'email'    THEN np.marketing_email AND np.channel_email
      WHEN 'whatsapp' THEN np.marketing_whatsapp AND np.channel_whatsapp
      WHEN 'push'     THEN np.marketing_push AND np.channel_push
      WHEN 'in_app'   THEN np.marketing_in_app
      ELSE false END
    FROM public.notification_preferences np
    WHERE np.user_id = _user_id), false)
$$;
REVOKE ALL ON FUNCTION public.crm_marketing_consent_ok(uuid, text)
  FROM PUBLIC, anon, authenticated;

-- Entregas de marketing recentes do cliente (todos os canais) p/ o teto.
CREATE OR REPLACE FUNCTION public.crm_recent_marketing_count(
  _user_id uuid, _days integer, _exclude_delivery uuid DEFAULT NULL)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT CASE WHEN coalesce(_days, 0) <= 0 THEN 0 ELSE (
    SELECT count(*)::integer FROM public.crm_deliveries d
    WHERE d.user_id = _user_id
      AND d.kind = 'marketing'
      AND d.status IN ('queued', 'sent', 'delivered')
      AND coalesce(d.sent_at, d.scheduled_at, d.created_at)
          >= now() - make_interval(days => _days)
      AND (_exclude_delivery IS NULL OR d.id <> _exclude_delivery)
  ) END
$$;
REVOKE ALL ON FUNCTION public.crm_recent_marketing_count(uuid, integer, uuid)
  FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Seleção de segmento (interna; preview/enqueue são as portas).
-- Pedidos contam só não cancelados. Defaults: new 30d, recurrent >=2,
-- inactive sem pedido há 60d (já comprou), abandoned_cart 30d,
-- loyalty saldo disponível >= min_points (ou min_orders) default 1,
-- category >=1 pedido da categoria, birthday mês atual (SP) ou, com
-- days, aniversário nos próximos N dias; month explícito manda.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.crm_segment_user_ids(_criteria jsonb)
RETURNS SETOF uuid LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_kind text := public.crm_validate_segment_criteria(_criteria);
  v_days integer;
  v_min_orders integer;
  v_month integer := public.crm_criteria_int(_criteria, 'month', NULL, 1, 12);
  v_category text := _criteria ->> 'category_slug';
  v_threshold integer;
  v_today date := (now() AT TIME ZONE 'America/Sao_Paulo')::date;
BEGIN
  IF v_kind = 'new' THEN
    v_days := public.crm_criteria_int(_criteria, 'days', 30, 1, 3650);
    v_min_orders := public.crm_criteria_int(_criteria, 'min_orders', 0, 0, 10000);
    RETURN QUERY
      SELECT p.id FROM public.profiles p
      WHERE p.created_at >= now() - make_interval(days => v_days)
        AND (v_min_orders = 0 OR (
          SELECT count(*) FROM public.orders o
          WHERE o.user_id = p.id AND o.status <> 'cancelled') >= v_min_orders);

  ELSIF v_kind = 'recurrent' THEN
    v_days := public.crm_criteria_int(_criteria, 'days', NULL, 1, 3650);
    v_min_orders := public.crm_criteria_int(_criteria, 'min_orders', 2, 0, 10000);
    RETURN QUERY
      SELECT o.user_id FROM public.orders o
      WHERE o.user_id IS NOT NULL AND o.status <> 'cancelled'
        AND (v_days IS NULL
             OR o.created_at >= now() - make_interval(days => v_days))
      GROUP BY o.user_id
      HAVING count(*) >= greatest(v_min_orders, 1);

  ELSIF v_kind = 'inactive' THEN
    v_days := public.crm_criteria_int(_criteria, 'days', 60, 1, 3650);
    v_min_orders := public.crm_criteria_int(_criteria, 'min_orders', 1, 0, 10000);
    RETURN QUERY
      SELECT o.user_id FROM public.orders o
      WHERE o.user_id IS NOT NULL AND o.status <> 'cancelled'
      GROUP BY o.user_id
      HAVING count(*) >= greatest(v_min_orders, 1)
         AND max(o.created_at) < now() - make_interval(days => v_days);

  ELSIF v_kind = 'abandoned_cart' THEN
    v_days := public.crm_criteria_int(_criteria, 'days', 30, 1, 3650);
    RETURN QUERY
      SELECT DISTINCT ac.user_id FROM public.abandoned_carts ac
      JOIN public.profiles p ON p.id = ac.user_id
      WHERE ac.status = 'active'
        AND ac.last_seen_at >= now() - make_interval(days => v_days)
        AND jsonb_array_length(ac.items) > 0;

  ELSIF v_kind = 'loyalty' THEN
    v_threshold := coalesce(
      public.crm_criteria_int(_criteria, 'min_points', NULL, 0, 100000000),
      public.crm_criteria_int(_criteria, 'min_orders', NULL, 0, 10000),
      1);
    RETURN QUERY
      SELECT p.id FROM public.profiles p
      CROSS JOIN LATERAL public.loyalty_balance(p.id) b
      WHERE b.available >= v_threshold;

  ELSIF v_kind = 'category' THEN
    v_days := public.crm_criteria_int(_criteria, 'days', NULL, 1, 3650);
    v_min_orders := public.crm_criteria_int(_criteria, 'min_orders', 1, 0, 10000);
    RETURN QUERY
      SELECT o.user_id
      FROM public.orders o
      JOIN public.order_items oi ON oi.order_id = o.id
      JOIN public.products pr ON pr.id = oi.product_id
      WHERE o.user_id IS NOT NULL AND o.status <> 'cancelled'
        AND pr.category_slug = v_category
        AND (v_days IS NULL
             OR o.created_at >= now() - make_interval(days => v_days))
      GROUP BY o.user_id
      HAVING count(DISTINCT o.id) >= greatest(v_min_orders, 1);

  ELSIF v_kind = 'birthday' THEN
    v_days := public.crm_criteria_int(_criteria, 'days', NULL, 1, 3650);
    IF v_month IS NOT NULL THEN
      RETURN QUERY
        SELECT p.id FROM public.profiles p
        WHERE p.birth_date IS NOT NULL
          AND extract(month FROM p.birth_date)::integer = v_month;
    ELSIF v_days IS NOT NULL THEN
      RETURN QUERY
        WITH base AS (
          SELECT p.id,
            make_date(extract(year FROM v_today)::integer,
                      extract(month FROM p.birth_date)::integer, 1)
            + (least(extract(day FROM p.birth_date)::integer,
                     extract(day FROM
                       make_date(extract(year FROM v_today)::integer,
                                 extract(month FROM p.birth_date)::integer, 1)
                       + interval '1 month - 1 day')::integer) - 1)
              AS occ_this_year,
            make_date(extract(year FROM v_today)::integer + 1,
                      extract(month FROM p.birth_date)::integer, 1)
            + (least(extract(day FROM p.birth_date)::integer,
                     extract(day FROM
                       make_date(extract(year FROM v_today)::integer + 1,
                                 extract(month FROM p.birth_date)::integer, 1)
                       + interval '1 month - 1 day')::integer) - 1)
              AS occ_next_year
          FROM public.profiles p
          WHERE p.birth_date IS NOT NULL
        )
        SELECT b.id FROM base b
        WHERE (CASE WHEN b.occ_this_year >= v_today
                    THEN b.occ_this_year ELSE b.occ_next_year END)
              BETWEEN v_today AND v_today + v_days;
    ELSE
      RETURN QUERY
        SELECT p.id FROM public.profiles p
        WHERE p.birth_date IS NOT NULL
          AND extract(month FROM p.birth_date)::integer
              = extract(month FROM v_today)::integer;
    END IF;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.crm_segment_user_ids(jsonb)
  FROM PUBLIC, anon, authenticated;

-- Recalcula status da campanha a partir das entregas (uso interno).
-- processing é transitório dentro da transação do process_outbox; ao
-- fim, com pendência volta a queued, sem pendência completed/failed.
CREATE OR REPLACE FUNCTION public.crm_refresh_campaign_status(_campaign_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_status text;
  v_next text;
BEGIN
  SELECT status INTO v_status FROM public.crm_campaigns
  WHERE id = _campaign_id FOR UPDATE;
  IF NOT FOUND OR v_status NOT IN ('queued', 'processing') THEN
    RETURN v_status;
  END IF;
  IF EXISTS (SELECT 1 FROM public.crm_deliveries d
             WHERE d.campaign_id = _campaign_id
               AND (d.status IN ('queued', 'disabled')
                    OR (d.status = 'failed'
                        AND d.attempts < d.max_attempts))) THEN
    v_next := 'queued';
  ELSIF EXISTS (SELECT 1 FROM public.crm_deliveries d
                WHERE d.campaign_id = _campaign_id
                  AND d.status IN ('sent', 'delivered')) THEN
    v_next := 'completed';
  ELSIF EXISTS (SELECT 1 FROM public.crm_deliveries d
                WHERE d.campaign_id = _campaign_id
                  AND d.status = 'failed') THEN
    v_next := 'failed';
  ELSE
    v_next := 'completed';
  END IF;
  IF v_next IS DISTINCT FROM v_status THEN
    PERFORM set_config('app.crm_system', '1', true);
    UPDATE public.crm_campaigns SET status = v_next WHERE id = _campaign_id;
    PERFORM set_config('app.crm_system', '', true);
  END IF;
  RETURN v_next;
END $$;
REVOKE ALL ON FUNCTION public.crm_refresh_campaign_status(uuid)
  FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- RPCs de leitura CRM.
-- ---------------------------------------------------------------------------

-- Lista de clientes p/ o painel: agregados de pedidos não cancelados,
-- fidelidade (loyalty_balance da 0023), tickets abertos e consentimentos.
CREATE OR REPLACE FUNCTION public.crm_customers_admin(
  _search text DEFAULT NULL,
  _limit integer DEFAULT 50,
  _offset integer DEFAULT 0)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_limit integer := least(greatest(coalesce(_limit, 50), 1), 200);
  v_offset integer := greatest(coalesce(_offset, 0), 0);
  v_search text := nullif(btrim(coalesce(_search, '')), '');
  v_like text;
  v_unmasked boolean;
  v_total bigint;
  v_customers jsonb;
BEGIN
  IF NOT public.crm_can('customers.view') THEN
    RAISE EXCEPTION 'forbidden:customers.view';
  END IF;
  v_unmasked := public.crm_can('customers.edit')
             OR public.crm_can('customers.export');
  v_like := CASE WHEN v_search IS NULL THEN NULL ELSE
    '%' || replace(replace(replace(v_search, '\', '\\'), '%', '\%'),
                   '_', '\_') || '%' END;

  SELECT count(*) INTO v_total
  FROM public.profiles p
  WHERE v_search IS NULL
     OR p.full_name ILIKE v_like
     OR p.phone LIKE v_like
     OR p.id::text = v_search;

  WITH page AS (
    SELECT p.*
    FROM public.profiles p
    WHERE v_search IS NULL
       OR p.full_name ILIKE v_like
       OR p.phone LIKE v_like
       OR p.id::text = v_search
    ORDER BY coalesce(p.full_name, ''), p.created_at DESC, p.id
    LIMIT v_limit OFFSET v_offset
  )
  SELECT coalesce(jsonb_agg(row ORDER BY ord_name, ord_created DESC, ord_id),
                  '[]'::jsonb)
  INTO v_customers
  FROM (
    SELECT
      coalesce(p.full_name, '') AS ord_name,
      p.created_at AS ord_created,
      p.id AS ord_id,
      jsonb_build_object(
        'customer_id', p.id,
        'full_name', p.full_name,
        'phone', CASE WHEN p.phone IS NULL THEN NULL
                      WHEN v_unmasked THEN p.phone
                      ELSE '***' || right(p.phone, 4) END,
        'phone_masked', p.phone IS NOT NULL AND NOT v_unmasked,
        'birth_date', CASE WHEN v_unmasked THEN p.birth_date END,
        'has_birth_date', p.birth_date IS NOT NULL,
        'created_at', p.created_at,
        'service_status', coalesce(cp.service_status, 'active'),
        'tags', coalesce(to_jsonb(cp.tags), '[]'::jsonb),
        'internal_notes', CASE WHEN public.crm_can('customers.edit')
                               THEN cp.internal_notes END,
        'orders_count', coalesce(oa.orders_count, 0),
        'orders_total', coalesce(oa.orders_total, 0),
        'avg_ticket', CASE WHEN coalesce(oa.orders_count, 0) > 0
          THEN round(oa.orders_total / oa.orders_count, 2) END,
        'first_order_at', oa.first_order_at,
        'last_order_at', oa.last_order_at,
        'orders_last_30d', coalesce(oa.orders_last_30d, 0),
        'orders_last_90d', coalesce(oa.orders_last_90d, 0),
        'avg_days_between_orders', CASE
          WHEN coalesce(oa.orders_count, 0) > 1 THEN
            round((extract(epoch FROM (oa.last_order_at - oa.first_order_at))
                   / 86400.0 / (oa.orders_count - 1))::numeric, 1)
          END,
        'loyalty_points', coalesce(lb.available, 0),
        'loyalty_pending', coalesce(lb.pending, 0),
        'open_tickets', coalesce(tk.open_tickets, 0),
        'consents', jsonb_build_object(
          'marketing_email', coalesce(np.marketing_email, false),
          'marketing_whatsapp', coalesce(np.marketing_whatsapp, false),
          'marketing_push', coalesce(np.marketing_push, false),
          'marketing_in_app', coalesce(np.marketing_in_app, false),
          'channel_email', coalesce(np.channel_email, true),
          'channel_whatsapp', coalesce(np.channel_whatsapp, false),
          'channel_push', coalesce(np.channel_push, false))
      ) AS row
    FROM page p
    LEFT JOIN public.crm_customer_profiles cp ON cp.customer_id = p.id
    LEFT JOIN public.notification_preferences np ON np.user_id = p.id
    LEFT JOIN LATERAL (
      SELECT count(*)::integer AS orders_count,
             coalesce(sum(o.total), 0) AS orders_total,
             min(o.created_at) AS first_order_at,
             max(o.created_at) AS last_order_at,
             count(*) FILTER (
               WHERE o.created_at >= now() - interval '30 days')::integer
               AS orders_last_30d,
             count(*) FILTER (
               WHERE o.created_at >= now() - interval '90 days')::integer
               AS orders_last_90d
      FROM public.orders o
      WHERE o.user_id = p.id AND o.status <> 'cancelled'
    ) oa ON true
    LEFT JOIN LATERAL public.loyalty_balance(p.id) lb ON true
    LEFT JOIN LATERAL (
      SELECT count(*)::integer AS open_tickets
      FROM public.support_tickets t
      WHERE t.customer_id = p.id
        AND t.status IN ('open', 'in_progress', 'waiting_customer')
    ) tk ON true
  ) s;

  RETURN jsonb_build_object(
    'total', v_total, 'limit', v_limit, 'offset', v_offset,
    'customers', v_customers);
END $$;
REVOKE ALL ON FUNCTION public.crm_customers_admin(text, integer, integer)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.crm_customers_admin(text, integer, integer)
  TO authenticated, service_role;

-- Prévia de segmento: só contagem + amostra de ids, sem PII.
CREATE OR REPLACE FUNCTION public.crm_segment_preview(_criteria jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_ids uuid[];
BEGIN
  IF NOT (public.crm_can('campaigns.view')
          OR public.crm_can('customers.view')) THEN
    RAISE EXCEPTION 'forbidden:campaigns.view';
  END IF;
  SELECT coalesce(array_agg(DISTINCT u), '{}'::uuid[]) INTO v_ids
  FROM public.crm_segment_user_ids(_criteria) AS u;
  RETURN jsonb_build_object(
    'count', coalesce(array_length(v_ids, 1), 0),
    'sample_ids', coalesce(to_jsonb(v_ids[1:20]), '[]'::jsonb),
    'criteria', _criteria);
END $$;
REVOKE ALL ON FUNCTION public.crm_segment_preview(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.crm_segment_preview(jsonb)
  TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Campanhas: enqueue / cancel / outbox / resultado do adapter.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.crm_enqueue_campaign(_campaign_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_campaign public.crm_campaigns;
  v_segment public.crm_segments;
  v_settings public.notification_provider_settings;
  v_provider_enabled boolean;
  v_segment_count integer := 0;
  v_inserted integer := 0;
  v_queued integer := 0;
  v_disabled integer := 0;
  v_blocked integer := 0;
  v_suppressed integer := 0;
  v_status text;
BEGIN
  IF NOT public.crm_can('campaigns.approve') THEN
    RAISE EXCEPTION 'forbidden:campaigns.approve';
  END IF;
  SELECT * INTO v_campaign FROM public.crm_campaigns
  WHERE id = _campaign_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'campaign_not_found';
  END IF;
  IF v_campaign.status NOT IN ('draft', 'scheduled') THEN
    RAISE EXCEPTION 'campaign_not_enqueueable:%', v_campaign.status;
  END IF;
  IF v_campaign.scheduled_at IS NOT NULL
     AND v_campaign.scheduled_at > now() THEN
    RAISE EXCEPTION 'campaign_not_due';
  END IF;
  IF v_campaign.segment_id IS NULL THEN
    RAISE EXCEPTION 'campaign_without_segment';
  END IF;
  SELECT * INTO v_segment FROM public.crm_segments
  WHERE id = v_campaign.segment_id;
  IF NOT FOUND OR NOT v_segment.active THEN
    RAISE EXCEPTION 'segment_inactive';
  END IF;
  -- Cupom anunciado precisa existir e estar ativo p/ todos do segmento;
  -- cupom exclusivo de um cliente (customer_id) não vai p/ campanha.
  IF v_campaign.coupon_code IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.promotions pr
    WHERE pr.coupon_code = v_campaign.coupon_code
      AND pr.status = 'active'
      AND pr.customer_id IS NULL
      AND (pr.starts_at IS NULL OR pr.starts_at <= now())
      AND (pr.ends_at IS NULL OR pr.ends_at >= now())) THEN
    RAISE EXCEPTION 'invalid_coupon:not_active';
  END IF;
  SELECT * INTO v_settings FROM public.notification_provider_settings
  WHERE id;
  v_provider_enabled := CASE v_campaign.channel
    WHEN 'email' THEN coalesce(v_settings.email_enabled, false)
    WHEN 'whatsapp' THEN coalesce(v_settings.whatsapp_enabled, false)
    WHEN 'push' THEN coalesce(v_settings.push_enabled, false)
    ELSE true END;

  SELECT count(DISTINCT u)::integer INTO v_segment_count
  FROM public.crm_segment_user_ids(v_segment.criteria) AS u;

  WITH audience AS (
    SELECT DISTINCT u AS user_id
    FROM public.crm_segment_user_ids(v_segment.criteria) AS u
  ),
  classified AS (
    SELECT a.user_id,
      CASE
        WHEN coalesce(cp.service_status, 'active') = 'suspended'
          THEN 'blocked_consent'
        WHEN NOT public.crm_marketing_consent_ok(a.user_id, v_campaign.channel)
          THEN 'blocked_consent'
        WHEN coalesce(v_settings.frequency_cap_days, 0) > 0
         AND public.crm_recent_marketing_count(
               a.user_id, v_settings.frequency_cap_days)
             >= coalesce(v_settings.frequency_cap_max, 2)
          THEN 'suppressed_frequency'
        WHEN NOT v_provider_enabled THEN 'disabled'
        ELSE 'queued'
      END AS status,
      CASE WHEN coalesce(cp.service_status, 'active') = 'suspended'
           THEN 'service_suspended' END AS reason
    FROM audience a
    LEFT JOIN public.crm_customer_profiles cp
      ON cp.customer_id = a.user_id
  ),
  inserted AS (
    INSERT INTO public.crm_deliveries (
      campaign_id, user_id, channel, kind, status, dedupe_key,
      next_attempt_at, last_error, scheduled_at, payload)
    SELECT v_campaign.id, c.user_id, v_campaign.channel, 'marketing',
      c.status,
      v_campaign.id::text || ':' || c.user_id::text || ':'
        || v_campaign.channel,
      CASE WHEN c.status = 'queued' THEN now() END,
      c.reason,
      now(),
      jsonb_build_object(
        'campaign_id', v_campaign.id,
        'campaign_type', v_campaign.campaign_type,
        'channel', v_campaign.channel,
        'subject', v_campaign.subject,
        'body', v_campaign.body,
        'coupon_code', v_campaign.coupon_code)
    FROM classified c
    ON CONFLICT (dedupe_key) DO NOTHING
    RETURNING status
  )
  SELECT count(*)::integer,
         count(*) FILTER (WHERE status = 'queued')::integer,
         count(*) FILTER (WHERE status = 'disabled')::integer,
         count(*) FILTER (WHERE status = 'blocked_consent')::integer,
         count(*) FILTER (WHERE status = 'suppressed_frequency')::integer
  INTO v_inserted, v_queued, v_disabled, v_blocked, v_suppressed
  FROM inserted;

  PERFORM set_config('app.crm_system', '1', true);
  UPDATE public.crm_campaigns
  SET status = 'queued',
      confirmed_by = coalesce(confirmed_by, auth.uid()),
      confirmed_at = coalesce(confirmed_at, now())
  WHERE id = v_campaign.id;
  PERFORM set_config('app.crm_system', '', true);
  v_status := public.crm_refresh_campaign_status(v_campaign.id);

  PERFORM public.crm_audit('crm_campaign.enqueued', 'crm_campaign',
    v_campaign.id::text,
    jsonb_build_object(
      'channel', v_campaign.channel,
      'campaign_type', v_campaign.campaign_type,
      'segment_count', v_segment_count,
      'queued', v_queued, 'disabled', v_disabled,
      'blocked_consent', v_blocked,
      'suppressed_frequency', v_suppressed,
      'already_existed', v_segment_count - v_inserted,
      'status', v_status));

  RETURN jsonb_build_object(
    'campaign_id', v_campaign.id,
    'status', v_status,
    'segment_count', v_segment_count,
    'inserted', v_inserted,
    'already_existed', v_segment_count - v_inserted,
    'queued', v_queued,
    'disabled', v_disabled,
    'blocked_consent', v_blocked,
    'suppressed_frequency', v_suppressed);
END $$;
REVOKE ALL ON FUNCTION public.crm_enqueue_campaign(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.crm_enqueue_campaign(uuid)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.crm_cancel_campaign(_campaign_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_campaign public.crm_campaigns;
  v_cancelled integer := 0;
BEGIN
  IF NOT public.crm_can('campaigns.edit') THEN
    RAISE EXCEPTION 'forbidden:campaigns.edit';
  END IF;
  SELECT * INTO v_campaign FROM public.crm_campaigns
  WHERE id = _campaign_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'campaign_not_found';
  END IF;
  IF v_campaign.status = 'cancelled' THEN
    RETURN jsonb_build_object('campaign_id', v_campaign.id,
      'status', 'cancelled', 'already_cancelled', true,
      'deliveries_cancelled', 0);
  END IF;
  IF v_campaign.status IN ('completed', 'failed') THEN
    RAISE EXCEPTION 'campaign_not_cancellable:%', v_campaign.status;
  END IF;
  UPDATE public.crm_deliveries
  SET status = 'cancelled', next_attempt_at = NULL
  WHERE campaign_id = v_campaign.id
    AND status IN ('queued', 'disabled');
  GET DIAGNOSTICS v_cancelled = ROW_COUNT;
  PERFORM set_config('app.crm_system', '1', true);
  UPDATE public.crm_campaigns SET status = 'cancelled'
  WHERE id = v_campaign.id;
  PERFORM set_config('app.crm_system', '', true);
  PERFORM public.crm_audit('crm_campaign.cancelled', 'crm_campaign',
    v_campaign.id::text,
    jsonb_build_object('previous_status', v_campaign.status,
                       'deliveries_cancelled', v_cancelled));
  RETURN jsonb_build_object('campaign_id', v_campaign.id,
    'status', 'cancelled', 'already_cancelled', false,
    'deliveries_cancelled', v_cancelled);
END $$;
REVOKE ALL ON FUNCTION public.crm_cancel_campaign(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.crm_cancel_campaign(uuid)
  TO authenticated, service_role;

-- Processa a outbox. service_role apenas (grant); auth.uid() presente é
-- recusado mesmo assim. Nunca marca sent externo sem adapter real.
CREATE OR REPLACE FUNCTION public.crm_process_outbox(
  _limit integer DEFAULT 100)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_limit integer := least(greatest(coalesce(_limit, 100), 1), 500);
  v_settings public.notification_provider_settings;
  v_rec record;
  v_claimed integer := 0;
  v_sent_in_app integer := 0;
  v_failed integer := 0;
  v_retry integer := 0;
  v_blocked integer := 0;
  v_suppressed integer := 0;
  v_revived integer := 0;
  v_attempts integer;
  v_campaign_ids uuid[] := '{}'::uuid[];
  v_body text;
BEGIN
  IF auth.uid() IS NOT NULL THEN
    RAISE EXCEPTION 'forbidden:service_role_only';
  END IF;
  SELECT * INTO v_settings FROM public.notification_provider_settings
  WHERE id;

  -- Provedor ligado depois do enqueue: disabled volta p/ a fila.
  UPDATE public.crm_deliveries d
  SET status = 'queued', next_attempt_at = now(), last_error = NULL
  FROM public.crm_campaigns c
  WHERE c.id = d.campaign_id
    AND c.status IN ('queued', 'processing')
    AND d.status = 'disabled'
    AND d.scheduled_at <= now()
    AND CASE d.channel
      WHEN 'email' THEN coalesce(v_settings.email_enabled, false)
      WHEN 'whatsapp' THEN coalesce(v_settings.whatsapp_enabled, false)
      WHEN 'push' THEN coalesce(v_settings.push_enabled, false)
      ELSE true END;
  GET DIAGNOSTICS v_revived = ROW_COUNT;

  FOR v_rec IN
    SELECT d.id, d.campaign_id, d.user_id, d.channel, d.kind,
           d.attempts, d.max_attempts, d.payload,
           c.name AS campaign_name, c.subject AS campaign_subject,
           c.body AS campaign_body, c.coupon_code AS campaign_coupon
    FROM public.crm_deliveries d
    JOIN public.crm_campaigns c ON c.id = d.campaign_id
    WHERE c.status IN ('queued', 'processing')
      AND d.scheduled_at <= now()
      AND ((d.status = 'queued'
            AND coalesce(d.next_attempt_at, d.scheduled_at) <= now())
        OR (d.status = 'failed' AND d.attempts < d.max_attempts
            AND d.next_attempt_at IS NOT NULL
            AND d.next_attempt_at <= now()))
      -- Externo com provedor desligado fica na fila, sem queimar tentativa.
      AND CASE d.channel
        WHEN 'email' THEN coalesce(v_settings.email_enabled, false)
        WHEN 'whatsapp' THEN coalesce(v_settings.whatsapp_enabled, false)
        WHEN 'push' THEN coalesce(v_settings.push_enabled, false)
        ELSE true END
    ORDER BY d.scheduled_at, d.created_at, d.id
    LIMIT v_limit
    FOR UPDATE OF d SKIP LOCKED
  LOOP
    v_claimed := v_claimed + 1;
    IF NOT (v_rec.campaign_id = ANY (v_campaign_ids)) THEN
      v_campaign_ids := v_campaign_ids || v_rec.campaign_id;
    END IF;

    -- Opt-out (ou suspensão) depois do enqueue barra o envio.
    IF v_rec.kind = 'marketing' AND (
      NOT public.crm_marketing_consent_ok(v_rec.user_id, v_rec.channel)
      OR EXISTS (SELECT 1 FROM public.crm_customer_profiles cp
                 WHERE cp.customer_id = v_rec.user_id
                   AND cp.service_status = 'suspended')) THEN
      UPDATE public.crm_deliveries
      SET status = 'blocked_consent', next_attempt_at = NULL,
          last_error = 'consent_revoked'
      WHERE id = v_rec.id;
      v_blocked := v_blocked + 1;
      CONTINUE;
    END IF;

    -- Teto reconferido: outra campanha pode ter enviado nesse meio-tempo.
    IF v_rec.kind = 'marketing'
       AND coalesce(v_settings.frequency_cap_days, 0) > 0
       AND public.crm_recent_marketing_count(
             v_rec.user_id, v_settings.frequency_cap_days, v_rec.id)
           >= coalesce(v_settings.frequency_cap_max, 2) THEN
      UPDATE public.crm_deliveries
      SET status = 'suppressed_frequency', next_attempt_at = NULL
      WHERE id = v_rec.id;
      v_suppressed := v_suppressed + 1;
      CONTINUE;
    END IF;

    IF v_rec.channel = 'in_app' THEN
      v_body := v_rec.campaign_body;
      IF v_rec.campaign_coupon IS NOT NULL
         AND char_length(v_body) + char_length(v_rec.campaign_coupon) + 9 <= 500
         AND position(v_rec.campaign_coupon IN v_body) = 0 THEN
        v_body := v_body || E'\nCupom: ' || v_rec.campaign_coupon;
      END IF;
      INSERT INTO public.notifications (
        user_id, event, title, body, channel, delivery_status, dedupe_key)
      VALUES (
        v_rec.user_id, 'crm_campaign',
        left(coalesce(nullif(btrim(v_rec.campaign_subject), ''),
                      v_rec.campaign_name), 120),
        left(v_body, 500), 'in_app', 'sent',
        'crm_campaign:' || v_rec.campaign_id::text)
      ON CONFLICT (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL
      DO NOTHING;
      UPDATE public.crm_deliveries
      SET status = 'sent', attempts = attempts + 1, sent_at = now(),
          next_attempt_at = NULL, last_error = NULL
      WHERE id = v_rec.id;
      v_sent_in_app := v_sent_in_app + 1;
    ELSE
      -- Provedor ligado, mas não há adapter no banco: falha honesta com
      -- retry/backoff, nunca sent simulado.
      v_attempts := v_rec.attempts + 1;
      UPDATE public.crm_deliveries
      SET status = 'failed',
          attempts = v_attempts,
          last_error = 'provider_not_configured',
          next_attempt_at = CASE WHEN v_attempts < v_rec.max_attempts
            THEN now() + public.crm_backoff_interval(v_attempts) END
      WHERE id = v_rec.id;
      v_failed := v_failed + 1;
      IF v_attempts < v_rec.max_attempts THEN
        v_retry := v_retry + 1;
      END IF;
    END IF;
  END LOOP;

  FOR i IN 1 .. coalesce(array_length(v_campaign_ids, 1), 0) LOOP
    PERFORM public.crm_refresh_campaign_status(v_campaign_ids[i]);
  END LOOP;

  IF v_claimed > 0 OR v_revived > 0 THEN
    PERFORM public.crm_audit('crm_outbox.processed', 'crm_outbox', NULL,
      jsonb_build_object('claimed', v_claimed,
        'sent_in_app', v_sent_in_app, 'failed', v_failed,
        'retry_scheduled', v_retry, 'blocked_consent', v_blocked,
        'suppressed_frequency', v_suppressed, 'revived_disabled', v_revived));
  END IF;

  RETURN jsonb_build_object(
    'claimed', v_claimed,
    'sent_in_app', v_sent_in_app,
    'failed', v_failed,
    'retry_scheduled', v_retry,
    'blocked_consent', v_blocked,
    'suppressed_frequency', v_suppressed,
    'revived_disabled', v_revived);
END $$;
REVOKE ALL ON FUNCTION public.crm_process_outbox(integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.crm_process_outbox(integer)
  TO service_role;

-- Resultado reportado pelo adapter externo (service_role). Transições
-- idempotentes; failed agenda retry com backoff até max_attempts.
CREATE OR REPLACE FUNCTION public.crm_delivery_result(
  _id uuid,
  _status text,
  _provider_message_id text DEFAULT NULL,
  _error text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_delivery public.crm_deliveries;
  v_attempts integer;
BEGIN
  IF auth.uid() IS NOT NULL THEN
    RAISE EXCEPTION 'forbidden:service_role_only';
  END IF;
  IF _status NOT IN ('sent', 'delivered', 'bounced', 'failed') THEN
    RAISE EXCEPTION 'invalid_delivery_status:%', _status;
  END IF;
  SELECT * INTO v_delivery FROM public.crm_deliveries
  WHERE id = _id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'delivery_not_found';
  END IF;
  IF v_delivery.status IN ('blocked_consent', 'suppressed_frequency',
                           'cancelled', 'disabled') THEN
    RAISE EXCEPTION 'invalid_delivery_transition:%_to_%',
      v_delivery.status, _status;
  END IF;
  IF v_delivery.status = 'delivered' AND _status <> 'delivered' THEN
    RAISE EXCEPTION 'invalid_delivery_transition:delivered_to_%', _status;
  END IF;
  IF v_delivery.status = 'bounced' AND _status <> 'bounced' THEN
    RAISE EXCEPTION 'invalid_delivery_transition:bounced_to_%', _status;
  END IF;
  IF v_delivery.status = 'sent' AND _status = 'failed' THEN
    RAISE EXCEPTION 'invalid_delivery_transition:sent_to_failed';
  END IF;

  v_attempts := v_delivery.attempts
    + CASE WHEN v_delivery.status IN ('queued', 'failed') THEN 1 ELSE 0 END;

  UPDATE public.crm_deliveries SET
    status = _status,
    attempts = v_attempts,
    provider_message_id = coalesce(
      left(nullif(btrim(coalesce(_provider_message_id, '')), ''), 200),
      provider_message_id),
    last_error = CASE WHEN _status IN ('failed', 'bounced')
      THEN left(coalesce(nullif(btrim(coalesce(_error, '')), ''),
                         _status), 500)
      ELSE NULL END,
    sent_at = CASE WHEN _status IN ('sent', 'delivered')
      THEN coalesce(sent_at, now()) ELSE sent_at END,
    delivered_at = CASE WHEN _status = 'delivered'
      THEN coalesce(delivered_at, now()) ELSE delivered_at END,
    next_attempt_at = CASE
      WHEN _status = 'failed' AND v_attempts < max_attempts
        THEN now() + public.crm_backoff_interval(v_attempts)
      ELSE NULL END
  WHERE id = _id
  RETURNING * INTO v_delivery;

  IF v_delivery.campaign_id IS NOT NULL THEN
    PERFORM public.crm_refresh_campaign_status(v_delivery.campaign_id);
  END IF;
  PERFORM public.crm_audit('crm_delivery.result', 'crm_delivery',
    v_delivery.id::text,
    jsonb_build_object('status', _status, 'channel', v_delivery.channel,
                       'kind', v_delivery.kind,
                       'attempts', v_delivery.attempts));
  RETURN jsonb_build_object(
    'id', v_delivery.id, 'status', v_delivery.status,
    'attempts', v_delivery.attempts,
    'max_attempts', v_delivery.max_attempts,
    'next_attempt_at', v_delivery.next_attempt_at,
    'sent_at', v_delivery.sent_at,
    'delivered_at', v_delivery.delivered_at);
END $$;
REVOKE ALL ON FUNCTION public.crm_delivery_result(uuid, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.crm_delivery_result(uuid, text, text, text)
  TO service_role;

-- ---------------------------------------------------------------------------
-- Atendimento: criar / responder / atualizar (equipe).
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.support_create_ticket(
  _order_id uuid DEFAULT NULL,
  _category text DEFAULT 'other',
  _priority text DEFAULT 'normal',
  _subject text DEFAULT NULL,
  _body text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_ticket public.support_tickets;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'forbidden:authenticated_only';
  END IF;
  IF coalesce(_category, 'other') NOT IN ('order', 'delivery', 'payment',
      'product', 'account', 'loyalty', 'other') THEN
    RAISE EXCEPTION 'invalid_ticket_category:%', _category;
  END IF;
  IF coalesce(_priority, 'normal')
       NOT IN ('low', 'normal', 'high', 'urgent') THEN
    RAISE EXCEPTION 'invalid_ticket_priority:%', _priority;
  END IF;
  IF char_length(btrim(coalesce(_subject, ''))) NOT BETWEEN 3 AND 160 THEN
    RAISE EXCEPTION 'invalid_ticket_subject';
  END IF;
  IF char_length(btrim(coalesce(_body, ''))) NOT BETWEEN 1 AND 4000 THEN
    RAISE EXCEPTION 'invalid_ticket_body';
  END IF;
  IF _order_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.orders o
    WHERE o.id = _order_id AND o.user_id = v_uid) THEN
    -- Não vaza existência de pedido alheio.
    RAISE EXCEPTION 'order_not_found';
  END IF;
  IF (SELECT count(*) FROM public.support_tickets t
      WHERE t.customer_id = v_uid
        AND t.status IN ('open', 'in_progress', 'waiting_customer')) >= 10 THEN
    RAISE EXCEPTION 'too_many_open_tickets';
  END IF;
  INSERT INTO public.support_tickets (
    customer_id, order_id, category, priority, subject)
  VALUES (v_uid, _order_id, coalesce(_category, 'other'),
          coalesce(_priority, 'normal'), btrim(_subject))
  RETURNING * INTO v_ticket;
  INSERT INTO public.support_messages (
    ticket_id, author_id, author_type, visibility, body)
  VALUES (v_ticket.id, v_uid, 'customer', 'customer', btrim(_body));
  RETURN jsonb_build_object(
    'ticket_id', v_ticket.id, 'status', v_ticket.status,
    'category', v_ticket.category, 'priority', v_ticket.priority,
    'order_id', v_ticket.order_id, 'created_at', v_ticket.created_at);
END $$;
REVOKE ALL ON FUNCTION public.support_create_ticket(uuid, text, text, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.support_create_ticket(uuid, text, text, text, text)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.support_reply_ticket(
  _ticket_id uuid,
  _body text,
  _internal boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_ticket public.support_tickets;
  v_message public.support_messages;
  v_is_customer boolean;
  v_is_staff boolean;
  v_status text;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'forbidden:authenticated_only';
  END IF;
  IF char_length(btrim(coalesce(_body, ''))) NOT BETWEEN 1 AND 4000 THEN
    RAISE EXCEPTION 'invalid_ticket_body';
  END IF;
  SELECT * INTO v_ticket FROM public.support_tickets
  WHERE id = _ticket_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ticket_not_found';
  END IF;
  v_is_customer := v_ticket.customer_id = v_uid;
  v_is_staff := public.has_permission(v_uid, 'customers.edit')
             OR public.has_role(v_uid, 'admin');
  IF coalesce(_internal, false) AND NOT v_is_staff THEN
    RAISE EXCEPTION 'forbidden:internal_note';
  END IF;
  IF NOT v_is_customer AND NOT v_is_staff THEN
    RAISE EXCEPTION 'ticket_not_found';
  END IF;
  IF v_ticket.status = 'closed' THEN
    RAISE EXCEPTION 'ticket_closed';
  END IF;

  IF v_is_customer AND NOT coalesce(_internal, false) THEN
    INSERT INTO public.support_messages (
      ticket_id, author_id, author_type, visibility, body)
    VALUES (v_ticket.id, v_uid, 'customer', 'customer', btrim(_body))
    RETURNING * INTO v_message;
    -- Cliente respondeu: resolved/waiting_customer volta p/ a fila.
    v_status := CASE WHEN v_ticket.status IN ('resolved', 'waiting_customer')
                     THEN 'open' ELSE v_ticket.status END;
    IF v_status IS DISTINCT FROM v_ticket.status THEN
      UPDATE public.support_tickets SET status = v_status
      WHERE id = v_ticket.id;
    END IF;
    RETURN jsonb_build_object(
      'ticket_id', v_ticket.id, 'message_id', v_message.id,
      'author_type', 'customer', 'visibility', 'customer',
      'status', v_status);
  END IF;

  -- Equipe (nota interna ou resposta visível).
  INSERT INTO public.support_messages (
    ticket_id, author_id, author_type, visibility, body)
  VALUES (v_ticket.id, v_uid, 'staff',
          CASE WHEN coalesce(_internal, false)
               THEN 'internal' ELSE 'customer' END,
          btrim(_body))
  RETURNING * INTO v_message;
  v_status := v_ticket.status;
  IF NOT coalesce(_internal, false)
     AND v_ticket.status IN ('open', 'waiting_customer', 'resolved') THEN
    v_status := 'waiting_customer';
    UPDATE public.support_tickets SET status = v_status
    WHERE id = v_ticket.id;
  END IF;
  IF NOT coalesce(_internal, false) THEN
    -- Aviso in_app real ao cliente + registro transactional sent.
    INSERT INTO public.notifications (
      user_id, event, title, body, channel, delivery_status,
      order_id, dedupe_key)
    VALUES (
      v_ticket.customer_id, 'support_reply',
      'Resposta do atendimento',
      left('Nova resposta no chamado: ' || v_ticket.subject, 500),
      'in_app', 'sent', v_ticket.order_id,
      'support_reply:' || v_message.id::text)
    ON CONFLICT (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL
    DO NOTHING;
    INSERT INTO public.crm_deliveries (
      campaign_id, user_id, channel, kind, status, dedupe_key,
      attempts, sent_at, payload)
    VALUES (
      NULL, v_ticket.customer_id, 'in_app', 'transactional', 'sent',
      'support_reply:' || v_message.id::text || ':in_app',
      1, now(),
      jsonb_build_object('ticket_id', v_ticket.id,
                         'message_id', v_message.id))
    ON CONFLICT (dedupe_key) DO NOTHING;
  END IF;
  RETURN jsonb_build_object(
    'ticket_id', v_ticket.id, 'message_id', v_message.id,
    'author_type', 'staff',
    'visibility', v_message.visibility,
    'status', v_status);
END $$;
REVOKE ALL ON FUNCTION public.support_reply_ticket(uuid, text, boolean)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.support_reply_ticket(uuid, text, boolean)
  TO authenticated, service_role;

-- Atualização da equipe. NULL = manter; _clear_assignee desatribui.
CREATE OR REPLACE FUNCTION public.support_admin_update(
  _ticket_id uuid,
  _status text DEFAULT NULL,
  _priority text DEFAULT NULL,
  _assignee_id uuid DEFAULT NULL,
  _clear_assignee boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_ticket public.support_tickets;
BEGIN
  IF NOT public.crm_can('customers.edit') THEN
    RAISE EXCEPTION 'forbidden:customers.edit';
  END IF;
  IF _status IS NOT NULL AND _status NOT IN ('open', 'in_progress',
      'waiting_customer', 'resolved', 'closed') THEN
    RAISE EXCEPTION 'invalid_ticket_status:%', _status;
  END IF;
  IF _priority IS NOT NULL
     AND _priority NOT IN ('low', 'normal', 'high', 'urgent') THEN
    RAISE EXCEPTION 'invalid_ticket_priority:%', _priority;
  END IF;
  IF _assignee_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.employee_access ea
    WHERE ea.user_id = _assignee_id AND ea.status = 'active'
    UNION ALL
    SELECT 1 FROM public.user_roles ur
    WHERE ur.user_id = _assignee_id AND ur.role = 'admin') THEN
    RAISE EXCEPTION 'invalid_assignee';
  END IF;
  UPDATE public.support_tickets SET
    status = coalesce(_status, status),
    priority = coalesce(_priority, priority),
    assignee_id = CASE WHEN coalesce(_clear_assignee, false) THEN NULL
                       ELSE coalesce(_assignee_id, assignee_id) END
  WHERE id = _ticket_id
  RETURNING * INTO v_ticket;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ticket_not_found';
  END IF;
  RETURN jsonb_build_object(
    'ticket_id', v_ticket.id, 'status', v_ticket.status,
    'priority', v_ticket.priority, 'assignee_id', v_ticket.assignee_id,
    'resolved_at', v_ticket.resolved_at,
    'updated_at', v_ticket.updated_at);
END $$;
REVOKE ALL ON FUNCTION public.support_admin_update(uuid, text, text, uuid, boolean)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.support_admin_update(uuid, text, text, uuid, boolean)
  TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Consentimento de marketing do próprio cliente (timestamps/auditoria
-- ficam nos triggers de notification_preferences).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.crm_set_marketing_consent(
  _channel text, _enabled boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_column text;
  v_row public.notification_preferences;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'forbidden:authenticated_only';
  END IF;
  v_column := CASE _channel
    WHEN 'email' THEN 'marketing_email'
    WHEN 'whatsapp' THEN 'marketing_whatsapp'
    WHEN 'push' THEN 'marketing_push'
    WHEN 'in_app' THEN 'marketing_in_app'
    ELSE NULL END;
  IF v_column IS NULL OR _enabled IS NULL THEN
    RAISE EXCEPTION 'invalid_marketing_channel:%', _channel;
  END IF;
  EXECUTE format(
    'INSERT INTO public.notification_preferences (user_id, %I)
     VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET %I = EXCLUDED.%I',
    v_column, v_column, v_column)
  USING v_uid, _enabled;
  SELECT * INTO v_row FROM public.notification_preferences
  WHERE user_id = v_uid;
  RETURN jsonb_build_object(
    'channel', _channel,
    'enabled', CASE _channel
      WHEN 'email' THEN v_row.marketing_email
      WHEN 'whatsapp' THEN v_row.marketing_whatsapp
      WHEN 'push' THEN v_row.marketing_push
      ELSE v_row.marketing_in_app END,
    'marketing_email', v_row.marketing_email,
    'marketing_whatsapp', v_row.marketing_whatsapp,
    'marketing_push', v_row.marketing_push,
    'marketing_in_app', v_row.marketing_in_app,
    'channel_email', v_row.channel_email,
    'channel_whatsapp', v_row.channel_whatsapp,
    'channel_push', v_row.channel_push,
    'consent_at', CASE _channel
      WHEN 'email' THEN v_row.marketing_email_consent_at
      WHEN 'whatsapp' THEN v_row.marketing_whatsapp_consent_at
      WHEN 'push' THEN v_row.marketing_push_consent_at
      ELSE v_row.marketing_in_app_consent_at END,
    'optout_at', CASE _channel
      WHEN 'email' THEN v_row.marketing_email_optout_at
      WHEN 'whatsapp' THEN v_row.marketing_whatsapp_optout_at
      WHEN 'push' THEN v_row.marketing_push_optout_at
      ELSE v_row.marketing_in_app_optout_at END);
END $$;
REVOKE ALL ON FUNCTION public.crm_set_marketing_consent(text, boolean)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.crm_set_marketing_consent(text, boolean)
  TO authenticated, service_role;

COMMENT ON TABLE public.crm_customer_profiles IS
  'Fase 33: perfil de atendimento (status/tags/notas internas), só equipe RBAC.';
COMMENT ON TABLE public.crm_segments IS
  'Fase 33: segmentos por criteria jsonb (kind new/recurrent/inactive/abandoned_cart/loyalty/category/birthday).';
COMMENT ON TABLE public.crm_campaigns IS
  'Fase 33: campanhas; enqueue exige campaigns.approve e consentimento por canal.';
COMMENT ON TABLE public.notification_provider_settings IS
  'Fase 33: singleton de provedores externos, nasce desligado; secret_ref é só o nome da variável/cofre.';
COMMENT ON TABLE public.crm_deliveries IS
  'Fase 33: outbox de entregas sem PII no payload; sent externo só via adapter real (crm_delivery_result).';
COMMENT ON TABLE public.support_tickets IS
  'Fase 33: chamados de atendimento; escrita só pelas RPCs support_*.';
COMMENT ON TABLE public.support_messages IS
  'Fase 33: mensagens do chamado; visibility=internal nunca é do cliente.';
COMMENT ON FUNCTION public.crm_process_outbox(integer) IS
  'Fase 33: service_role; in_app envia de verdade, externo sem adapter falha provider_not_configured com backoff, provedor desligado fica na fila.';
