-- Fase 39 — SaaS (estrutura interna multi-tenant, aditiva).
--
-- Escopo: planos, assinatura, domínios, feature overrides, uso, acesso de
-- suporte temporário, auditoria de plataforma e onboarding por tenant
-- (tenant = public.stores). NÃO cria UI multi-empresa, NÃO muda a marca
-- Mercado Matos, NÃO cobra nada: os três planos nascem com price_cents NULL
-- (sem preço definido) e a assinatura do Mercado Matos nasce trialing /
-- billing not_configured, sem provedor e sem vencimento inventado.
-- Nenhuma tabela/coluna/dado existente é apagado ou alterado de forma
-- destrutiva; `stores.active` continua sendo o gate público legado e os
-- RPCs de status mantêm active/status coerentes. Acesso de suporte é
-- registro + helper (has_support_access): esta migration NÃO alarga o RLS
-- das tabelas de domínio existentes. Idempotente.

-- ---------------------------------------------------------------------------
-- Helpers de identidade (0020 já criou is_platform_admin/is_store_member;
-- aqui só garantimos a mesma assinatura e adicionamos o membro direto,
-- sem o atalho de platform admin, para o RLS "ler o próprio tenant").
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_platform_admin(_user_id uuid DEFAULT auth.uid())
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
  SELECT _user_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.platform_admins WHERE user_id = _user_id AND active)
$$;

CREATE OR REPLACE FUNCTION public.is_tenant_member(
  _store_id uuid, _user_id uuid DEFAULT auth.uid())
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
  SELECT _user_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.store_members
    WHERE store_id = _store_id AND user_id = _user_id AND active)
$$;

-- Platform admin logado ou service_role do PostgREST (claim do JWT).
-- SQL direto como postgres já é operação de banco e não precisa do RPC.
CREATE OR REPLACE FUNCTION public.is_platform_operator()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
  SELECT public.is_platform_admin()
      OR coalesce(
           nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role',
           nullif(current_setting('request.jwt.claim.role', true), '')) = 'service_role'
$$;
REVOKE ALL ON FUNCTION public.is_platform_operator() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_platform_operator() TO service_role;

-- ---------------------------------------------------------------------------
-- stores: status/onboarding do tenant (active legado preservado)
-- ---------------------------------------------------------------------------
ALTER TABLE public.stores
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS onboarding_status text NOT NULL DEFAULT 'not_started',
  ADD COLUMN IF NOT EXISTS status_reason text,
  ADD COLUMN IF NOT EXISTS suspended_at timestamptz,
  ADD COLUMN IF NOT EXISTS deactivated_at timestamptz,
  ADD COLUMN IF NOT EXISTS closed_at timestamptz;
DO $$ BEGIN
  ALTER TABLE public.stores ADD CONSTRAINT stores_status_check
    CHECK (status IN ('provisioning','active','suspended','deactivated','closed'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.stores ADD CONSTRAINT stores_onboarding_status_check
    CHECK (onboarding_status IN ('not_started','in_progress','completed','blocked'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.stores ADD CONSTRAINT stores_status_reason_len
    CHECK (status_reason IS NULL OR char_length(status_reason) <= 500);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS stores_status_idx ON public.stores (status);

-- ---------------------------------------------------------------------------
-- Planos SaaS (preço NULL = não definido, nunca cobrar)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.saas_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE
    CHECK (slug IN ('essencial','profissional','empresarial')),
  name text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 80),
  description text CHECK (description IS NULL OR char_length(description) <= 500),
  price_cents integer CHECK (price_cents IS NULL OR price_cents >= 0),
  currency text NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$'),
  billing_interval text NOT NULL DEFAULT 'month'
    CHECK (billing_interval IN ('month','year')),
  features jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(features) = 'object'),
  limits jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(limits) = 'object'),
  active boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- features: chave -> boolean. limits: chave -> inteiro ou null (ilimitado);
-- chaves de limits são as mesmas de tenant_usage_counts().
INSERT INTO public.saas_plans (slug, name, description, price_cents, features, limits, sort_order)
VALUES
  ('essencial', 'Essencial', 'Catálogo, pedidos e PWA para começar.', NULL,
   '{"catalogo":true,"pedidos":true,"pwa":true,"entrega_local":true,
     "promocoes_cupons":false,"fidelidade":false,"crm":false,
     "bi_relatorios":false,"assistente_compras":false,
     "integracoes_erp":false,"dominio_personalizado":false,
     "suporte_prioritario":false}'::jsonb,
   '{"products":1000,"categories":100,"orders_month":1000,"members":5,"domains":1}'::jsonb, 1),
  ('profissional', 'Profissional', 'Promoções, fidelidade, BI e domínio próprio.', NULL,
   '{"catalogo":true,"pedidos":true,"pwa":true,"entrega_local":true,
     "promocoes_cupons":true,"fidelidade":true,"crm":false,
     "bi_relatorios":true,"assistente_compras":true,
     "integracoes_erp":false,"dominio_personalizado":true,
     "suporte_prioritario":false}'::jsonb,
   '{"products":5000,"categories":300,"orders_month":5000,"members":15,"domains":3}'::jsonb, 2),
  ('empresarial', 'Empresarial', 'Todos os recursos, sem limites numéricos.', NULL,
   '{"catalogo":true,"pedidos":true,"pwa":true,"entrega_local":true,
     "promocoes_cupons":true,"fidelidade":true,"crm":true,
     "bi_relatorios":true,"assistente_compras":true,
     "integracoes_erp":true,"dominio_personalizado":true,
     "suporte_prioritario":true}'::jsonb,
   '{"products":null,"categories":null,"orders_month":null,"members":null,"domains":null}'::jsonb, 3)
ON CONFLICT (slug) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Assinatura do tenant (histórico preservado: RESTRICT, nunca cascade)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.tenant_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE RESTRICT,
  plan_id uuid NOT NULL REFERENCES public.saas_plans(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'trialing'
    CHECK (status IN ('trialing','active','past_due','suspended','cancelled','closed')),
  billing_status text NOT NULL DEFAULT 'not_configured'
    CHECK (billing_status IN ('not_configured','pending','paid','overdue','waived')),
  price_cents_snapshot integer
    CHECK (price_cents_snapshot IS NULL OR price_cents_snapshot >= 0),
  currency text NOT NULL DEFAULT 'BRL' CHECK (currency ~ '^[A-Z]{3}$'),
  trial_starts_at timestamptz,
  trial_ends_at timestamptz,
  current_period_start timestamptz,
  current_period_end timestamptz,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  cancelled_at timestamptz,
  provider text CHECK (provider IS NULL OR char_length(provider) <= 60),
  provider_customer_ref text
    CHECK (provider_customer_ref IS NULL OR char_length(provider_customer_ref) <= 200),
  provider_subscription_ref text
    CHECK (provider_subscription_ref IS NULL OR char_length(provider_subscription_ref) <= 200),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(metadata) = 'object'),
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (trial_ends_at IS NULL OR trial_starts_at IS NULL
         OR trial_ends_at > trial_starts_at),
  CHECK (current_period_end IS NULL OR current_period_start IS NULL
         OR current_period_end > current_period_start)
);
-- No máximo uma assinatura vigente por tenant.
CREATE UNIQUE INDEX IF NOT EXISTS tenant_subscriptions_one_current
  ON public.tenant_subscriptions (store_id)
  WHERE status IN ('trialing','active','past_due','suspended');
CREATE INDEX IF NOT EXISTS tenant_subscriptions_store_idx
  ON public.tenant_subscriptions (store_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Domínios do tenant (host normalizado, token só como hash)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.tenant_domains (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  domain text NOT NULL UNIQUE CHECK (
    domain = lower(domain)
    AND domain ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'),
  kind text NOT NULL DEFAULT 'custom' CHECK (kind IN ('subdomain','custom')),
  is_primary boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','verified','active','disabled','failed')),
  verification_token_hash text
    CHECK (verification_token_hash IS NULL
           OR char_length(verification_token_hash) BETWEEN 32 AND 256),
  verified_at timestamptz,
  ssl_status text NOT NULL DEFAULT 'pending'
    CHECK (ssl_status IN ('pending','active','failed','not_applicable')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS tenant_domains_one_primary
  ON public.tenant_domains (store_id)
  WHERE is_primary AND status <> 'disabled';
CREATE INDEX IF NOT EXISTS tenant_domains_store_idx
  ON public.tenant_domains (store_id, status);

-- ---------------------------------------------------------------------------
-- Overrides de feature por tenant (vencem o plano, podem expirar)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.tenant_feature_overrides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  feature text NOT NULL CHECK (feature ~ '^[a-z][a-z0-9_]{1,63}$'),
  enabled boolean NOT NULL,
  reason text CHECK (reason IS NULL OR char_length(reason) <= 500),
  expires_at timestamptz,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (store_id, feature)
);

-- ---------------------------------------------------------------------------
-- Snapshots de uso (só contagens, sem PII; gerados por RPC)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.tenant_usage_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  period_start date NOT NULL,
  period_end date NOT NULL,
  metrics jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(metrics) = 'object'),
  captured_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (store_id, period_start, period_end),
  CHECK (period_end >= period_start)
);
CREATE INDEX IF NOT EXISTS tenant_usage_snapshots_store_idx
  ON public.tenant_usage_snapshots (store_id, period_start DESC);

-- ---------------------------------------------------------------------------
-- Acesso de suporte temporário (expira sozinho, revogável, auditado)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.support_access_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  granted_to uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  granted_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  scope text NOT NULL DEFAULT 'read_only'
    CHECK (scope IN ('read_only','support')),
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 3 AND 500),
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','revoked','expired')),
  starts_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  revoke_reason text CHECK (revoke_reason IS NULL OR char_length(revoke_reason) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > starts_at),
  CHECK (expires_at <= starts_at + interval '7 days'),
  CHECK (status <> 'revoked' OR revoked_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS support_access_grants_lookup_idx
  ON public.support_access_grants (store_id, granted_to, status, expires_at);

-- ---------------------------------------------------------------------------
-- Auditoria de plataforma (append-only; sem segredo/hash/ref de provedor)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.platform_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id uuid,
  actor_role text NOT NULL DEFAULT 'system'
    CHECK (actor_role IN ('platform_admin','tenant_member','service','system')),
  action text NOT NULL CHECK (char_length(action) BETWEEN 3 AND 120),
  store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL,
  target_table text CHECK (target_table IS NULL OR char_length(target_table) <= 80),
  target_id uuid,
  before_data jsonb,
  after_data jsonb,
  reason text CHECK (reason IS NULL OR char_length(reason) <= 500),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS platform_audit_log_store_idx
  ON public.platform_audit_log (store_id, created_at DESC);
CREATE INDEX IF NOT EXISTS platform_audit_log_actor_idx
  ON public.platform_audit_log (actor_user_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Onboarding do tenant
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.tenant_onboarding (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL UNIQUE REFERENCES public.stores(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'not_started'
    CHECK (status IN ('not_started','in_progress','completed','blocked')),
  current_step text CHECK (current_step IS NULL OR char_length(current_step) <= 80),
  checklist jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(checklist) = 'object'),
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- updated_at nas tabelas novas que têm a coluna.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['saas_plans','tenant_subscriptions','tenant_domains',
                           'tenant_feature_overrides','tenant_onboarding'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', t || '_updated_at', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE ON public.%I
         FOR EACH ROW EXECUTE FUNCTION public.set_updated_at()',
      t || '_updated_at', t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Auditoria automática das tabelas SaaS (exceto snapshots e o próprio log).
-- Remove chaves sensíveis antes de gravar before/after.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.audit_saas_change()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE
  v_before jsonb := CASE WHEN TG_OP IN ('UPDATE','DELETE')
    THEN to_jsonb(OLD) - 'verification_token_hash'
         - 'provider_customer_ref' - 'provider_subscription_ref' END;
  v_after jsonb := CASE WHEN TG_OP IN ('INSERT','UPDATE')
    THEN to_jsonb(NEW) - 'verification_token_hash'
         - 'provider_customer_ref' - 'provider_subscription_ref' END;
  v_row jsonb := coalesce(v_after, v_before);
BEGIN
  INSERT INTO public.platform_audit_log
    (actor_user_id, actor_role, action, store_id, target_table, target_id,
     before_data, after_data)
  VALUES (
    auth.uid(),
    CASE WHEN public.is_platform_admin() THEN 'platform_admin'
         WHEN auth.uid() IS NOT NULL THEN 'tenant_member'
         WHEN coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role',
                       nullif(current_setting('request.jwt.claim.role', true), '')) = 'service_role'
           THEN 'service'
         ELSE 'system' END,
    TG_TABLE_NAME || '.' || lower(TG_OP),
    NULLIF(v_row ->> 'store_id', '')::uuid,
    TG_TABLE_NAME,
    NULLIF(v_row ->> 'id', '')::uuid,
    v_before, v_after);
  RETURN coalesce(NEW, OLD);
END $$;
REVOKE ALL ON FUNCTION public.audit_saas_change() FROM PUBLIC, anon, authenticated;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['saas_plans','tenant_subscriptions','tenant_domains',
                           'tenant_feature_overrides','support_access_grants',
                           'tenant_onboarding'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', t || '_audit', t);
    EXECUTE format(
      'CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON public.%I
         FOR EACH ROW EXECUTE FUNCTION public.audit_saas_change()',
      t || '_audit', t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- RLS: platform admin manda; membro do tenant só lê a própria assinatura e
-- os próprios domínios; planos ativos são legíveis por usuário logado.
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['saas_plans','tenant_subscriptions','tenant_domains',
                           'tenant_feature_overrides','tenant_usage_snapshots',
                           'support_access_grants','platform_audit_log',
                           'tenant_onboarding'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon', t);
    EXECUTE format('GRANT ALL ON public.%I TO service_role', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.saas_plans TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.tenant_subscriptions TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.tenant_domains TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.tenant_feature_overrides TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.tenant_usage_snapshots TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.support_access_grants TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.tenant_onboarding TO authenticated;
-- Auditoria: só leitura (platform, via policy); escrita só por trigger/RPC.
GRANT SELECT ON public.platform_audit_log TO authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.platform_audit_log FROM authenticated;

DROP POLICY IF EXISTS "saas_plans: platform" ON public.saas_plans;
CREATE POLICY "saas_plans: platform" ON public.saas_plans
  FOR ALL TO authenticated
  USING (public.is_platform_admin()) WITH CHECK (public.is_platform_admin());
DROP POLICY IF EXISTS "saas_plans: leitura logado" ON public.saas_plans;
CREATE POLICY "saas_plans: leitura logado" ON public.saas_plans
  FOR SELECT TO authenticated USING (active);

DROP POLICY IF EXISTS "tenant_subscriptions: platform" ON public.tenant_subscriptions;
CREATE POLICY "tenant_subscriptions: platform" ON public.tenant_subscriptions
  FOR ALL TO authenticated
  USING (public.is_platform_admin()) WITH CHECK (public.is_platform_admin());
DROP POLICY IF EXISTS "tenant_subscriptions: membro lê a própria" ON public.tenant_subscriptions;
CREATE POLICY "tenant_subscriptions: membro lê a própria" ON public.tenant_subscriptions
  FOR SELECT TO authenticated USING (public.is_tenant_member(store_id));

DROP POLICY IF EXISTS "tenant_domains: platform" ON public.tenant_domains;
CREATE POLICY "tenant_domains: platform" ON public.tenant_domains
  FOR ALL TO authenticated
  USING (public.is_platform_admin()) WITH CHECK (public.is_platform_admin());
DROP POLICY IF EXISTS "tenant_domains: membro lê os próprios" ON public.tenant_domains;
CREATE POLICY "tenant_domains: membro lê os próprios" ON public.tenant_domains
  FOR SELECT TO authenticated USING (public.is_tenant_member(store_id));

DROP POLICY IF EXISTS "tenant_feature_overrides: platform" ON public.tenant_feature_overrides;
CREATE POLICY "tenant_feature_overrides: platform" ON public.tenant_feature_overrides
  FOR ALL TO authenticated
  USING (public.is_platform_admin()) WITH CHECK (public.is_platform_admin());

DROP POLICY IF EXISTS "tenant_usage_snapshots: platform" ON public.tenant_usage_snapshots;
CREATE POLICY "tenant_usage_snapshots: platform" ON public.tenant_usage_snapshots
  FOR ALL TO authenticated
  USING (public.is_platform_admin()) WITH CHECK (public.is_platform_admin());

DROP POLICY IF EXISTS "support_access_grants: platform" ON public.support_access_grants;
CREATE POLICY "support_access_grants: platform" ON public.support_access_grants
  FOR ALL TO authenticated
  USING (public.is_platform_admin()) WITH CHECK (public.is_platform_admin());

DROP POLICY IF EXISTS "platform_audit_log: platform lê" ON public.platform_audit_log;
CREATE POLICY "platform_audit_log: platform lê" ON public.platform_audit_log
  FOR SELECT TO authenticated USING (public.is_platform_admin());

DROP POLICY IF EXISTS "tenant_onboarding: platform" ON public.tenant_onboarding;
CREATE POLICY "tenant_onboarding: platform" ON public.tenant_onboarding
  FOR ALL TO authenticated
  USING (public.is_platform_admin()) WITH CHECK (public.is_platform_admin());

-- ---------------------------------------------------------------------------
-- Resolução de tenant por domínio (roteamento público: só loja ativa e
-- domínio ativo; devolve apenas identidade pública da loja)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.normalize_domain(_host text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
  SELECT NULLIF(
    regexp_replace(
      regexp_replace(
        regexp_replace(
          regexp_replace(lower(trim(coalesce(_host, ''))),
                         '^[a-z][a-z0-9+.-]*://', ''),
          '[/?#].*$', ''),
        ':[0-9]+$', ''),
      '\.$', ''), '')
$$;
REVOKE ALL ON FUNCTION public.normalize_domain(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.normalize_domain(text)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.resolve_tenant_by_domain(_host text)
RETURNS TABLE (store_id uuid, slug text, name text, domain text,
               is_primary boolean, store_status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT s.id, s.slug, s.name, d.domain, d.is_primary, s.status
  FROM public.tenant_domains d
  JOIN public.stores s ON s.id = d.store_id
  WHERE d.domain = public.normalize_domain(_host)
    AND d.status = 'active'
    AND s.active AND s.status = 'active'
$$;
REVOKE ALL ON FUNCTION public.resolve_tenant_by_domain(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resolve_tenant_by_domain(text)
  TO anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Feature habilitada: override vigente vence; senão o plano da assinatura
-- vigente. Sem assinatura vigente ou loja fora do ar = false.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.tenant_feature_enabled(
  _store_id uuid, _feature text)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE v_override boolean; v_plan_value text;
BEGIN
  IF _store_id IS NULL OR _feature IS NULL THEN RETURN false; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.stores
                 WHERE id = _store_id
                   AND status IN ('provisioning','active')) THEN
    RETURN false;
  END IF;
  SELECT enabled INTO v_override
  FROM public.tenant_feature_overrides
  WHERE store_id = _store_id AND feature = _feature
    AND (expires_at IS NULL OR expires_at > now());
  IF FOUND THEN RETURN v_override; END IF;
  SELECT p.features ->> _feature INTO v_plan_value
  FROM public.tenant_subscriptions sub
  JOIN public.saas_plans p ON p.id = sub.plan_id
  WHERE sub.store_id = _store_id
    AND sub.status IN ('trialing','active','past_due');
  RETURN coalesce(v_plan_value = 'true', false);
END $$;
REVOKE ALL ON FUNCTION public.tenant_feature_enabled(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tenant_feature_enabled(uuid, text)
  TO anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Uso e limites (só contagens; platform, membro do tenant ou service)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.tenant_usage_counts(_store_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE v_tz text; v_counts jsonb;
BEGIN
  IF NOT (public.is_platform_operator() OR public.is_tenant_member(_store_id)) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  SELECT coalesce(nullif(timezone, ''), 'America/Sao_Paulo') INTO v_tz
  FROM public.stores WHERE id = _store_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'tenant_not_found'; END IF;
  SELECT jsonb_build_object(
    'products', (SELECT count(*) FROM public.products WHERE store_id = _store_id),
    'products_active', (SELECT count(*) FROM public.products
                        WHERE store_id = _store_id AND active),
    'categories', (SELECT count(*) FROM public.categories WHERE store_id = _store_id),
    'orders_total', (SELECT count(*) FROM public.orders WHERE store_id = _store_id),
    'orders_month', (SELECT count(*) FROM public.orders
                     WHERE store_id = _store_id
                       AND date_trunc('month', created_at AT TIME ZONE v_tz)
                         = date_trunc('month', now() AT TIME ZONE v_tz)),
    'members', (SELECT count(*) FROM public.store_members
                WHERE store_id = _store_id AND active),
    'domains', (SELECT count(*) FROM public.tenant_domains
                WHERE store_id = _store_id AND status <> 'disabled')
  ) INTO v_counts;
  RETURN v_counts;
END $$;
REVOKE ALL ON FUNCTION public.tenant_usage_counts(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tenant_usage_counts(uuid)
  TO authenticated, service_role;

-- Levanta tenant_limit_exceeded quando used + additional passa do limite do
-- plano; limite ausente/null = ilimitado. Não escreve nada (quem cria o
-- recurso chama isto antes, na mesma transação do servidor).
CREATE OR REPLACE FUNCTION public.assert_tenant_limit(
  _store_id uuid, _resource text, _additional integer DEFAULT 1)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE v_used bigint; v_limit bigint; v_counts jsonb;
BEGIN
  IF _resource NOT IN ('products','categories','orders_month','members','domains') THEN
    RAISE EXCEPTION 'unknown_resource: %', _resource;
  END IF;
  IF _additional IS NULL OR _additional < 0 THEN
    RAISE EXCEPTION 'invalid_additional';
  END IF;
  v_counts := public.tenant_usage_counts(_store_id);
  v_used := coalesce((v_counts ->> _resource)::bigint, 0);
  SELECT NULLIF(p.limits ->> _resource, '')::bigint INTO v_limit
  FROM public.tenant_subscriptions sub
  JOIN public.saas_plans p ON p.id = sub.plan_id
  WHERE sub.store_id = _store_id
    AND sub.status IN ('trialing','active','past_due','suspended');
  IF v_limit IS NOT NULL AND v_used + _additional > v_limit THEN
    RAISE EXCEPTION 'tenant_limit_exceeded: % %/%', _resource, v_used, v_limit;
  END IF;
  RETURN jsonb_build_object('resource', _resource, 'used', v_used,
                            'limit', v_limit, 'additional', _additional,
                            'allowed', true);
END $$;
REVOKE ALL ON FUNCTION public.assert_tenant_limit(uuid, text, integer)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assert_tenant_limit(uuid, text, integer)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.capture_tenant_usage_snapshot(
  _store_id uuid,
  _period_start date DEFAULT date_trunc('month', now())::date,
  _period_end date DEFAULT (date_trunc('month', now()) + interval '1 month - 1 day')::date)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE v_metrics jsonb; v_id uuid;
BEGIN
  IF NOT public.is_platform_operator() THEN RAISE EXCEPTION 'forbidden'; END IF;
  v_metrics := public.tenant_usage_counts(_store_id);
  INSERT INTO public.tenant_usage_snapshots
    (store_id, period_start, period_end, metrics, captured_at)
  VALUES (_store_id, _period_start, _period_end, v_metrics, now())
  ON CONFLICT (store_id, period_start, period_end)
  DO UPDATE SET metrics = EXCLUDED.metrics, captured_at = now()
  RETURNING id INTO v_id;
  RETURN jsonb_build_object('snapshot_id', v_id, 'store_id', _store_id,
    'period_start', _period_start, 'period_end', _period_end,
    'metrics', v_metrics);
END $$;
REVOKE ALL ON FUNCTION public.capture_tenant_usage_snapshot(uuid, date, date)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.capture_tenant_usage_snapshot(uuid, date, date)
  TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Acesso de suporte: criar/revogar/expirar (auditado) + helper de leitura
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.has_support_access(
  _store_id uuid, _user_id uuid DEFAULT auth.uid(), _scope text DEFAULT NULL)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
  SELECT _user_id IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.support_access_grants g
    JOIN public.stores s ON s.id = g.store_id
    WHERE g.store_id = _store_id AND g.granted_to = _user_id
      AND g.status = 'active'
      AND now() >= g.starts_at AND now() < g.expires_at
      AND (_scope IS NULL OR g.scope = _scope OR g.scope = 'support')
      AND s.status IN ('provisioning','active'))
$$;
REVOKE ALL ON FUNCTION public.has_support_access(uuid, uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.has_support_access(uuid, uuid, text)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.platform_create_support_grant(
  _store_id uuid, _granted_to uuid, _reason text,
  _hours integer DEFAULT 4, _scope text DEFAULT 'read_only')
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE v_id uuid;
BEGIN
  IF NOT public.is_platform_operator() THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF _hours IS NULL OR _hours NOT BETWEEN 1 AND 168 THEN
    RAISE EXCEPTION 'invalid_hours';
  END IF;
  IF _scope NOT IN ('read_only','support') THEN
    RAISE EXCEPTION 'invalid_scope';
  END IF;
  INSERT INTO public.support_access_grants
    (store_id, granted_to, granted_by, scope, reason, expires_at)
  VALUES (_store_id, _granted_to, auth.uid(), _scope, _reason,
          now() + make_interval(hours => _hours))
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.platform_create_support_grant(uuid, uuid, text, integer, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.platform_create_support_grant(uuid, uuid, text, integer, text)
  TO authenticated, service_role;

-- Revoga: platform, ou o proprietário do próprio tenant.
CREATE OR REPLACE FUNCTION public.platform_revoke_support_grant(
  _grant_id uuid, _reason text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE v_store uuid;
BEGIN
  SELECT store_id INTO v_store FROM public.support_access_grants
  WHERE id = _grant_id AND status = 'active';
  IF NOT FOUND THEN RETURN false; END IF;
  IF NOT (public.is_platform_operator() OR EXISTS (
        SELECT 1 FROM public.store_members
        WHERE store_id = v_store AND user_id = auth.uid()
          AND active AND role = 'proprietario')) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  UPDATE public.support_access_grants
     SET status = 'revoked', revoked_at = now(), revoked_by = auth.uid(),
         revoke_reason = _reason
   WHERE id = _grant_id AND status = 'active';
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION public.platform_revoke_support_grant(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.platform_revoke_support_grant(uuid, text)
  TO authenticated, service_role;

-- Marca expirados os grants vencidos (o helper já nega pelo relógio mesmo
-- sem isto; rodar periodicamente só mantém o status/auditoria em dia).
CREATE OR REPLACE FUNCTION public.expire_support_access_grants()
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE v_count integer;
BEGIN
  IF NOT public.is_platform_operator() THEN RAISE EXCEPTION 'forbidden'; END IF;
  UPDATE public.support_access_grants
     SET status = 'expired'
   WHERE status = 'active' AND expires_at <= now();
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION public.expire_support_access_grants() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.expire_support_access_grants()
  TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Export de metadados do tenant (sem PII: sem contato, endereço, e-mail,
-- ids de usuário, refs de provedor ou hashes). Platform ou proprietário.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.export_tenant_metadata(_store_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE v_result jsonb;
BEGIN
  IF NOT (public.is_platform_operator() OR EXISTS (
        SELECT 1 FROM public.store_members
        WHERE store_id = _store_id AND user_id = auth.uid()
          AND active AND role = 'proprietario')) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  SELECT jsonb_build_object(
    'exportado_em', now(),
    'loja', (SELECT jsonb_build_object(
        'slug', slug, 'nome', name, 'status', status,
        'onboarding_status', onboarding_status, 'ativa', active,
        'timezone', timezone, 'criada_em', created_at)
      FROM public.stores WHERE id = _store_id),
    'assinatura', (SELECT jsonb_build_object(
        'plano', p.slug, 'plano_nome', p.name,
        'preco_centavos', sub.price_cents_snapshot,
        'moeda', sub.currency, 'status', sub.status,
        'billing_status', sub.billing_status,
        'trial_inicio', sub.trial_starts_at, 'trial_fim', sub.trial_ends_at,
        'periodo_inicio', sub.current_period_start,
        'periodo_fim', sub.current_period_end,
        'cancelar_no_fim_do_periodo', sub.cancel_at_period_end)
      FROM public.tenant_subscriptions sub
      JOIN public.saas_plans p ON p.id = sub.plan_id
      WHERE sub.store_id = _store_id
        AND sub.status IN ('trialing','active','past_due','suspended')),
    'dominios', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'dominio', domain, 'tipo', kind, 'principal', is_primary,
        'status', status, 'ssl_status', ssl_status) ORDER BY domain)
      FROM public.tenant_domains WHERE store_id = _store_id), '[]'::jsonb),
    'feature_overrides', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'feature', feature, 'habilitada', enabled,
        'expira_em', expires_at) ORDER BY feature)
      FROM public.tenant_feature_overrides WHERE store_id = _store_id),
      '[]'::jsonb),
    'onboarding', (SELECT jsonb_build_object(
        'status', status, 'etapa_atual', current_step,
        'iniciado_em', started_at, 'concluido_em', completed_at)
      FROM public.tenant_onboarding WHERE store_id = _store_id),
    'membros_por_papel', coalesce((SELECT jsonb_object_agg(role, total)
      FROM (SELECT role, count(*) AS total FROM public.store_members
            WHERE store_id = _store_id AND active GROUP BY role) m),
      '{}'::jsonb),
    'uso', public.tenant_usage_counts(_store_id),
    'suporte_ativo', (SELECT count(*) FROM public.support_access_grants
      WHERE store_id = _store_id AND status = 'active'
        AND now() >= starts_at AND now() < expires_at)
  ) INTO v_result;
  IF v_result -> 'loja' IS NULL THEN RAISE EXCEPTION 'tenant_not_found'; END IF;
  INSERT INTO public.platform_audit_log
    (actor_user_id, actor_role, action, store_id)
  VALUES (auth.uid(),
    CASE WHEN public.is_platform_admin() THEN 'platform_admin'
         WHEN auth.uid() IS NOT NULL THEN 'tenant_member'
         ELSE 'service' END,
    'tenant.export_metadata', _store_id);
  RETURN v_result;
END $$;
REVOKE ALL ON FUNCTION public.export_tenant_metadata(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.export_tenant_metadata(uuid)
  TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Suspender / desativar / encerrar / reativar tenant (só platform).
-- Controlado e reversível exceto 'closed' (terminal via RPC): nada é
-- apagado; encerrar cancela assinatura, desativa domínios e revoga suporte.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.platform_set_tenant_status(
  _store_id uuid, _status text, _reason text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
DECLARE v_old text; v_sub record;
BEGIN
  IF NOT public.is_platform_operator() THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF _status NOT IN ('provisioning','active','suspended','deactivated','closed') THEN
    RAISE EXCEPTION 'invalid_status: %', _status;
  END IF;
  IF _status IN ('suspended','deactivated','closed')
     AND coalesce(char_length(trim(_reason)), 0) < 3 THEN
    RAISE EXCEPTION 'reason_required';
  END IF;
  SELECT status INTO v_old FROM public.stores WHERE id = _store_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'tenant_not_found'; END IF;
  IF v_old = 'closed' AND _status <> 'closed' THEN
    RAISE EXCEPTION 'tenant_closed_is_terminal';
  END IF;
  IF v_old = _status THEN
    RETURN jsonb_build_object('store_id', _store_id, 'status', _status,
                              'changed', false);
  END IF;

  SELECT * INTO v_sub FROM public.tenant_subscriptions
  WHERE store_id = _store_id
    AND status IN ('trialing','active','past_due','suspended')
  FOR UPDATE;

  IF _status = 'active' AND v_sub.id IS NULL THEN
    RAISE EXCEPTION 'tenant_without_subscription';
  END IF;

  UPDATE public.stores SET
    status = _status,
    active = (_status = 'active'),
    status_reason = _reason,
    suspended_at = CASE WHEN _status = 'suspended' THEN now()
                        WHEN _status = 'active' THEN NULL ELSE suspended_at END,
    deactivated_at = CASE WHEN _status = 'deactivated' THEN now()
                          WHEN _status = 'active' THEN NULL ELSE deactivated_at END,
    closed_at = CASE WHEN _status = 'closed' THEN now() ELSE closed_at END
  WHERE id = _store_id;

  IF _status IN ('suspended','deactivated') AND v_sub.id IS NOT NULL
     AND v_sub.status <> 'suspended' THEN
    UPDATE public.tenant_subscriptions SET
      status = 'suspended',
      metadata = metadata || jsonb_build_object(
        'status_before_suspension', v_sub.status)
    WHERE id = v_sub.id;
  ELSIF _status = 'closed' AND v_sub.id IS NOT NULL THEN
    UPDATE public.tenant_subscriptions SET
      status = 'closed', cancelled_at = coalesce(cancelled_at, now())
    WHERE id = v_sub.id;
  ELSIF _status = 'active' AND v_sub.id IS NOT NULL
        AND v_sub.status = 'suspended' THEN
    UPDATE public.tenant_subscriptions SET
      status = CASE WHEN metadata ->> 'status_before_suspension'
                         IN ('trialing','active','past_due')
                    THEN metadata ->> 'status_before_suspension'
                    ELSE 'active' END,
      metadata = metadata - 'status_before_suspension'
    WHERE id = v_sub.id;
  END IF;

  IF _status IN ('deactivated','closed') THEN
    UPDATE public.support_access_grants SET
      status = 'revoked', revoked_at = now(), revoked_by = auth.uid(),
      revoke_reason = coalesce(_reason, 'tenant_' || _status)
    WHERE store_id = _store_id AND status = 'active';
  END IF;
  IF _status = 'closed' THEN
    UPDATE public.tenant_domains SET status = 'disabled', is_primary = false
    WHERE store_id = _store_id AND status <> 'disabled';
  END IF;

  INSERT INTO public.platform_audit_log
    (actor_user_id, actor_role, action, store_id, target_table, target_id,
     before_data, after_data, reason)
  VALUES (auth.uid(),
    CASE WHEN public.is_platform_admin() THEN 'platform_admin' ELSE 'service' END,
    'tenant.status_change', _store_id, 'stores', _store_id,
    jsonb_build_object('status', v_old),
    jsonb_build_object('status', _status), _reason);

  RETURN jsonb_build_object('store_id', _store_id, 'previous_status', v_old,
                            'status', _status, 'changed', true);
END $$;
REVOKE ALL ON FUNCTION public.platform_set_tenant_status(uuid, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.platform_set_tenant_status(uuid, text, text)
  TO authenticated, service_role;

-- Grants dos helpers de identidade (0020 já fez; reafirma sem alargar).
REVOKE EXECUTE ON FUNCTION public.is_platform_admin(uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.is_tenant_member(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_platform_admin(uuid)
  TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_tenant_member(uuid, uuid)
  TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Backfill Mercado Matos: loja operando, assinatura trialing sem preço e
-- sem cobrança (plano empresarial = nenhum recurso/limite retirado de quem
-- já opera; grandfathered, decisão comercial pode trocar o plano depois).
-- ---------------------------------------------------------------------------
DO $$
DECLARE v_store uuid; v_plan uuid;
BEGIN
  SELECT id INTO v_store FROM public.stores WHERE slug = 'mercado-matos';
  IF v_store IS NULL THEN RETURN; END IF;

  UPDATE public.stores
     SET status = CASE WHEN active THEN 'active' ELSE status END,
         onboarding_status = 'completed'
   WHERE id = v_store;

  INSERT INTO public.tenant_onboarding
    (store_id, status, current_step, checklist, started_at, completed_at)
  VALUES (v_store, 'completed', 'operando',
          '{"loja_operando":true,"backfill_fase39":true}'::jsonb, now(), now())
  ON CONFLICT (store_id) DO NOTHING;

  SELECT id INTO v_plan FROM public.saas_plans WHERE slug = 'empresarial';
  IF NOT EXISTS (SELECT 1 FROM public.tenant_subscriptions
                 WHERE store_id = v_store
                   AND status IN ('trialing','active','past_due','suspended')) THEN
    INSERT INTO public.tenant_subscriptions
      (store_id, plan_id, status, billing_status, price_cents_snapshot,
       trial_starts_at, trial_ends_at, metadata)
    VALUES (v_store, v_plan, 'trialing', 'not_configured', NULL,
            now(), NULL,
            '{"backfill":"fase39","billing":"disabled","grandfathered":true}'::jsonb);
  END IF;
END $$;

COMMENT ON TABLE public.saas_plans IS
  'Fase 39: planos SaaS internos; price_cents NULL = sem preço definido, nunca cobrar.';
COMMENT ON TABLE public.tenant_subscriptions IS
  'Fase 39: assinatura por tenant (stores). Matos: trialing/not_configured, sem cobrança.';
COMMENT ON TABLE public.support_access_grants IS
  'Fase 39: acesso de suporte temporário auditado; helper has_support_access, sem alargar RLS de domínio.';
COMMENT ON FUNCTION public.resolve_tenant_by_domain(text) IS
  'Fase 39: resolve host -> tenant somente com domínio ativo e loja ativa.';
