-- Fase 39 — hardening corretivo da camada SaaS (auditoria independente).
--
-- Escopo: fecha vazamentos e falhas de enforcement da 0031 SEM ativar
-- multi-empresa e sem apagar dado nenhum. NÃO resolve o isolamento de
-- domínio (RLS global has_role/RBAC, store_id nullable, FKs compostas,
-- storage sem prefixo, queries single-store): isso continua sendo as
-- Etapas 1–3 de docs/FASE39-SAAS-MULTITENANT.md, com aprovação separada.
-- Idempotente. Pré-voo antes de aplicar no projeto real (a migration falha
-- fechada se houver dado fora do contrato):
--   * tenant_domains active/verified sem verified_at;
--   * provider_customer_ref/provider_subscription_ref duplicados;
--   * saas_plans.features/limits com chave desconhecida ou tipo inválido.

-- ---------------------------------------------------------------------------
-- Oráculos de identidade: usuário logado só inspeciona a si mesmo;
-- platform admin e contexto sem auth.uid() (service_role/cron/SQL direto,
-- sem EXECUTE para anon) inspecionam qualquer um. has_role/has_permission
-- NÃO entram aqui: policies e RPCs internos consultam terceiros legítimos
-- (ex.: assignee em 0016) e revogar EXECUTE quebraria as policies.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.can_inspect_user(_user_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT auth.uid() IS NULL
      OR _user_id = auth.uid()
      OR EXISTS (SELECT 1 FROM public.platform_admins
                 WHERE user_id = auth.uid() AND active)
$$;
REVOKE ALL ON FUNCTION public.can_inspect_user(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.can_inspect_user(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.is_platform_admin(_user_id uuid DEFAULT auth.uid())
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _user_id IS NOT NULL AND public.can_inspect_user(_user_id) AND EXISTS (
    SELECT 1 FROM public.platform_admins WHERE user_id = _user_id AND active)
$$;

CREATE OR REPLACE FUNCTION public.is_tenant_member(
  _store_id uuid, _user_id uuid DEFAULT auth.uid())
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _user_id IS NOT NULL AND public.can_inspect_user(_user_id) AND EXISTS (
    SELECT 1 FROM public.store_members
    WHERE store_id = _store_id AND user_id = _user_id AND active)
$$;

CREATE OR REPLACE FUNCTION public.is_store_member(
  _store_id uuid, _user_id uuid DEFAULT auth.uid())
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _user_id IS NOT NULL AND public.can_inspect_user(_user_id) AND (
    EXISTS (SELECT 1 FROM public.platform_admins
            WHERE user_id = _user_id AND active)
    OR EXISTS (SELECT 1 FROM public.store_members
               WHERE store_id = _store_id AND user_id = _user_id AND active))
$$;

CREATE OR REPLACE FUNCTION public.has_support_access(
  _store_id uuid, _user_id uuid DEFAULT auth.uid(), _scope text DEFAULT NULL)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public AS $$
  SELECT _user_id IS NOT NULL AND public.can_inspect_user(_user_id) AND EXISTS (
    SELECT 1
    FROM public.support_access_grants g
    JOIN public.stores s ON s.id = g.store_id
    WHERE g.store_id = _store_id AND g.granted_to = _user_id
      AND g.status = 'active'
      AND now() >= g.starts_at AND now() < g.expires_at
      AND (_scope IS NULL OR g.scope = _scope OR g.scope = 'support')
      AND s.status IN ('provisioning','active'))
$$;

REVOKE EXECUTE ON FUNCTION public.is_platform_admin(uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.is_tenant_member(uuid, uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.is_store_member(uuid, uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.has_support_access(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_platform_admin(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_tenant_member(uuid, uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_store_member(uuid, uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.has_support_access(uuid, uuid, text) TO authenticated, service_role;
-- has_role era executável por anon (oráculo público de admin).
REVOKE EXECUTE ON FUNCTION public.has_role(uuid, public.app_role) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.has_role(uuid, public.app_role) TO authenticated, service_role;
-- Feature de tenant não é consulta pública.
REVOKE EXECUTE ON FUNCTION public.tenant_feature_enabled(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tenant_feature_enabled(uuid, text) TO authenticated, service_role;

-- search_path das funções da 0031 sem pg_temp (definer não precisa dele).
ALTER FUNCTION public.is_platform_operator() SET search_path = public;
ALTER FUNCTION public.audit_saas_change() SET search_path = public;
ALTER FUNCTION public.normalize_domain(text) SET search_path = public;
ALTER FUNCTION public.resolve_tenant_by_domain(text) SET search_path = public;
ALTER FUNCTION public.tenant_usage_counts(uuid) SET search_path = public;
ALTER FUNCTION public.capture_tenant_usage_snapshot(uuid, date, date) SET search_path = public;
ALTER FUNCTION public.platform_create_support_grant(uuid, uuid, text, integer, text) SET search_path = public;
ALTER FUNCTION public.platform_revoke_support_grant(uuid, text) SET search_path = public;
ALTER FUNCTION public.expire_support_access_grants() SET search_path = public;
ALTER FUNCTION public.export_tenant_metadata(uuid) SET search_path = public;
ALTER FUNCTION public.platform_set_tenant_status(uuid, text, text) SET search_path = public;

-- Idem para as SECURITY DEFINER que a 0030 deixou com pg_temp.
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prosecdef
      AND EXISTS (SELECT 1 FROM unnest(COALESCE(p.proconfig, '{}')) c
                  WHERE c LIKE 'search_path=%pg_temp%')
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = public', r.sig);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Contrato de planos: chaves conhecidas, features booleanas, limites
-- inteiros >= 0 ou null. Override só de feature conhecida.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.saas_features_valid(_features jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT jsonb_typeof(_features) = 'object' AND NOT EXISTS (
    SELECT 1 FROM jsonb_each(_features) e
    WHERE e.key NOT IN ('catalogo','pedidos','pwa','entrega_local',
      'promocoes_cupons','fidelidade','crm','bi_relatorios',
      'assistente_compras','integracoes_erp','dominio_personalizado',
      'suporte_prioritario')
       OR jsonb_typeof(e.value) <> 'boolean')
$$;
CREATE OR REPLACE FUNCTION public.saas_limits_valid(_limits jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT jsonb_typeof(_limits) = 'object' AND NOT EXISTS (
    SELECT 1 FROM jsonb_each(_limits) e
    WHERE e.key NOT IN ('products','categories','orders_month','members','domains')
       OR NOT (jsonb_typeof(e.value) = 'null'
               OR (jsonb_typeof(e.value) = 'number'
                   AND e.value::text ~ '^[0-9]+$')))
$$;
REVOKE ALL ON FUNCTION public.saas_features_valid(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.saas_limits_valid(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.saas_features_valid(jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.saas_limits_valid(jsonb) TO service_role;

DO $$ BEGIN
  ALTER TABLE public.saas_plans ADD CONSTRAINT saas_plans_features_valid
    CHECK (public.saas_features_valid(features));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.saas_plans ADD CONSTRAINT saas_plans_limits_valid
    CHECK (public.saas_limits_valid(limits));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.tenant_feature_overrides
    ADD CONSTRAINT tenant_feature_overrides_known_feature
    CHECK (feature IN ('catalogo','pedidos','pwa','entrega_local',
      'promocoes_cupons','fidelidade','crm','bi_relatorios',
      'assistente_compras','integracoes_erp','dominio_personalizado',
      'suporte_prioritario'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- Domínio só fica verified/active (e SSL active) com verificação registrada.
DO $$ BEGIN
  ALTER TABLE public.tenant_domains
    ADD CONSTRAINT tenant_domains_verified_requires_proof
    CHECK ((status NOT IN ('verified','active') AND ssl_status <> 'active')
           OR verified_at IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- Ref de provedor é identidade de cobrança: única por provedor.
CREATE UNIQUE INDEX IF NOT EXISTS tenant_subscriptions_provider_customer_key
  ON public.tenant_subscriptions (provider, provider_customer_ref)
  WHERE provider IS NOT NULL AND provider_customer_ref IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS tenant_subscriptions_provider_subscription_key
  ON public.tenant_subscriptions (provider, provider_subscription_ref)
  WHERE provider IS NOT NULL AND provider_subscription_ref IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Assinatura vigente de verdade: plano ativo, trial não expirado, período
-- ativo não expirado. past_due mantém acesso (graça de cobrança; suspender
-- é ato explícito via platform_set_tenant_status).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.tenant_valid_subscription(_store_id uuid)
RETURNS TABLE (subscription_id uuid, plan_id uuid, features jsonb, limits jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT sub.id, p.id, p.features, p.limits
  FROM public.tenant_subscriptions sub
  JOIN public.saas_plans p ON p.id = sub.plan_id AND p.active
  JOIN public.stores s ON s.id = sub.store_id
  WHERE sub.store_id = _store_id
    AND (s.status = 'provisioning' OR (s.status = 'active' AND s.active))
    AND sub.status IN ('trialing','active','past_due')
    AND (sub.status <> 'trialing' OR sub.trial_ends_at IS NULL
         OR sub.trial_ends_at > now())
    AND (sub.status <> 'active' OR sub.current_period_end IS NULL
         OR sub.current_period_end > now())
$$;
REVOKE ALL ON FUNCTION public.tenant_valid_subscription(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tenant_valid_subscription(uuid) TO service_role;

-- Override NÃO ressuscita assinatura cancelada/expirada/ausente.
CREATE OR REPLACE FUNCTION public.tenant_feature_enabled(
  _store_id uuid, _feature text)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_override boolean; v_features jsonb;
BEGIN
  IF _store_id IS NULL OR _feature IS NULL THEN RETURN false; END IF;
  SELECT features INTO v_features
  FROM public.tenant_valid_subscription(_store_id);
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT enabled INTO v_override
  FROM public.tenant_feature_overrides
  WHERE store_id = _store_id AND feature = _feature
    AND (expires_at IS NULL OR expires_at > now());
  IF FOUND THEN RETURN v_override; END IF;
  RETURN coalesce(v_features -> _feature = 'true'::jsonb, false);
END $$;
REVOKE ALL ON FUNCTION public.tenant_feature_enabled(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tenant_feature_enabled(uuid, text)
  TO authenticated, service_role;

-- Sem assinatura vigente NÃO é ilimitado: é proibido (fail-closed).
CREATE OR REPLACE FUNCTION public.assert_tenant_limit(
  _store_id uuid, _resource text, _additional integer DEFAULT 1)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_used bigint; v_limit bigint; v_counts jsonb; v_limits jsonb;
BEGIN
  IF _resource NOT IN ('products','categories','orders_month','members','domains') THEN
    RAISE EXCEPTION 'unknown_resource: %', _resource;
  END IF;
  IF _additional IS NULL OR _additional < 0 THEN
    RAISE EXCEPTION 'invalid_additional';
  END IF;
  SELECT limits INTO v_limits FROM public.tenant_valid_subscription(_store_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'tenant_without_valid_subscription'; END IF;
  v_counts := public.tenant_usage_counts(_store_id);
  v_used := coalesce((v_counts ->> _resource)::bigint, 0);
  v_limit := CASE WHEN jsonb_typeof(v_limits -> _resource) = 'number'
                  THEN (v_limits ->> _resource)::bigint END;
  IF v_limit IS NOT NULL AND v_used + _additional > v_limit THEN
    RAISE EXCEPTION 'tenant_limit_exceeded: % %/%', _resource, v_used, v_limit;
  END IF;
  RETURN jsonb_build_object('resource', _resource, 'used', v_used,
                            'limit', v_limit, 'additional', _additional,
                            'allowed', true);
END $$;
REVOKE ALL ON FUNCTION public.assert_tenant_limit(uuid, text, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assert_tenant_limit(uuid, text, integer)
  TO authenticated, service_role;

-- Resolução pública exige loja ativa E assinatura vigente; host com
-- userinfo/espaço/underscore não é host.
CREATE OR REPLACE FUNCTION public.normalize_domain(_host text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT CASE WHEN coalesce(_host, '') ~ '[@_[:space:]]' THEN NULL ELSE
    NULLIF(
      regexp_replace(
        regexp_replace(
          regexp_replace(
            regexp_replace(lower(trim(coalesce(_host, ''))),
                           '^[a-z][a-z0-9+.-]*://', ''),
            '[/?#].*$', ''),
          ':[0-9]+$', ''),
        '\.$', ''), '')
  END
$$;
REVOKE ALL ON FUNCTION public.normalize_domain(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.normalize_domain(text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.resolve_tenant_by_domain(_host text)
RETURNS TABLE (store_id uuid, slug text, name text, domain text,
               is_primary boolean, store_status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT s.id, s.slug, s.name, d.domain, d.is_primary, s.status
  FROM public.tenant_domains d
  JOIN public.stores s ON s.id = d.store_id
  WHERE d.domain = public.normalize_domain(_host)
    AND d.status = 'active' AND d.verified_at IS NOT NULL
    AND s.active AND s.status = 'active'
    AND EXISTS (SELECT 1 FROM public.tenant_valid_subscription(s.id))
$$;
REVOKE ALL ON FUNCTION public.resolve_tenant_by_domain(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resolve_tenant_by_domain(text)
  TO anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Leitura do próprio tenant sem segredo: membro NÃO lê a tabela direto
-- (provider refs / token hash / metadata são só da plataforma); lê via RPC
-- com colunas seguras. Onboarding/overrides/snapshots/grants próprios o
-- membro lê direto (sem segredo nessas linhas).
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS "tenant_subscriptions: membro lê a própria"
  ON public.tenant_subscriptions;
DROP POLICY IF EXISTS "tenant_domains: membro lê os próprios"
  ON public.tenant_domains;

DROP POLICY IF EXISTS "tenant_onboarding: membro lê o próprio" ON public.tenant_onboarding;
CREATE POLICY "tenant_onboarding: membro lê o próprio" ON public.tenant_onboarding
  FOR SELECT TO authenticated USING (public.is_tenant_member(store_id));
DROP POLICY IF EXISTS "tenant_feature_overrides: membro lê os próprios"
  ON public.tenant_feature_overrides;
CREATE POLICY "tenant_feature_overrides: membro lê os próprios"
  ON public.tenant_feature_overrides
  FOR SELECT TO authenticated USING (public.is_tenant_member(store_id));
DROP POLICY IF EXISTS "tenant_usage_snapshots: membro lê os próprios"
  ON public.tenant_usage_snapshots;
CREATE POLICY "tenant_usage_snapshots: membro lê os próprios"
  ON public.tenant_usage_snapshots
  FOR SELECT TO authenticated USING (public.is_tenant_member(store_id));
-- Transparência do suporte: proprietário da loja e o próprio grantee veem.
DROP POLICY IF EXISTS "support_access_grants: dono e grantee leem"
  ON public.support_access_grants;
CREATE POLICY "support_access_grants: dono e grantee leem"
  ON public.support_access_grants
  FOR SELECT TO authenticated
  USING (granted_to = auth.uid() OR EXISTS (
    SELECT 1 FROM public.store_members
    WHERE store_id = support_access_grants.store_id
      AND user_id = auth.uid() AND active AND role = 'proprietario'));

CREATE OR REPLACE FUNCTION public.my_tenant_subscription(_store_id uuid)
RETURNS TABLE (store_id uuid, plan_slug text, plan_name text, status text,
  billing_status text, price_cents_snapshot integer, currency text,
  trial_starts_at timestamptz, trial_ends_at timestamptz,
  current_period_start timestamptz, current_period_end timestamptz,
  cancel_at_period_end boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT (public.is_platform_operator() OR public.is_tenant_member(_store_id)) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  RETURN QUERY
  SELECT sub.store_id, p.slug, p.name, sub.status, sub.billing_status,
         sub.price_cents_snapshot, sub.currency, sub.trial_starts_at,
         sub.trial_ends_at, sub.current_period_start, sub.current_period_end,
         sub.cancel_at_period_end
  FROM public.tenant_subscriptions sub
  JOIN public.saas_plans p ON p.id = sub.plan_id
  WHERE sub.store_id = _store_id
    AND sub.status IN ('trialing','active','past_due','suspended');
END $$;
REVOKE ALL ON FUNCTION public.my_tenant_subscription(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.my_tenant_subscription(uuid)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.my_tenant_domains(_store_id uuid)
RETURNS TABLE (domain text, kind text, is_primary boolean, status text,
  verified_at timestamptz, ssl_status text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT (public.is_platform_operator() OR public.is_tenant_member(_store_id)) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  RETURN QUERY
  SELECT d.domain, d.kind, d.is_primary, d.status, d.verified_at, d.ssl_status
  FROM public.tenant_domains d WHERE d.store_id = _store_id ORDER BY d.domain;
END $$;
REVOKE ALL ON FUNCTION public.my_tenant_domains(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.my_tenant_domains(uuid)
  TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Suporte: sem auto-grant, só tenant operável. (Consentimento do dono
-- continua sendo processo: dono vê e revoga; ver relatório da auditoria.)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.platform_create_support_grant(
  _store_id uuid, _granted_to uuid, _reason text,
  _hours integer DEFAULT 4, _scope text DEFAULT 'read_only')
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid;
BEGIN
  IF NOT public.is_platform_operator() THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF _hours IS NULL OR _hours NOT BETWEEN 1 AND 168 THEN
    RAISE EXCEPTION 'invalid_hours';
  END IF;
  IF _scope NOT IN ('read_only','support') THEN
    RAISE EXCEPTION 'invalid_scope';
  END IF;
  IF auth.uid() IS NOT NULL AND _granted_to = auth.uid() THEN
    RAISE EXCEPTION 'support_self_grant_forbidden';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.stores
                 WHERE id = _store_id
                   AND status IN ('provisioning','active')) THEN
    RAISE EXCEPTION 'tenant_not_operable';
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

-- Snapshot não rotula o futuro nem período invertido com contagem de hoje.
CREATE OR REPLACE FUNCTION public.capture_tenant_usage_snapshot(
  _store_id uuid,
  _period_start date DEFAULT date_trunc('month', now())::date,
  _period_end date DEFAULT (date_trunc('month', now()) + interval '1 month - 1 day')::date)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_metrics jsonb; v_id uuid;
BEGIN
  IF NOT public.is_platform_operator() THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF _period_start IS NULL OR _period_end IS NULL
     OR _period_end < _period_start OR _period_start > current_date THEN
    RAISE EXCEPTION 'invalid_period';
  END IF;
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
-- Coerência stores.active x status e onboarding_status x tenant_onboarding.
-- Backfill preserva o gate público: quem estava invisível continua invisível.
-- ---------------------------------------------------------------------------
UPDATE public.stores SET status = 'suspended'
 WHERE active = false AND status = 'active';
UPDATE public.stores SET active = false
 WHERE active = true AND status <> 'active';
UPDATE public.stores s SET onboarding_status = o.status
  FROM public.tenant_onboarding o
 WHERE o.store_id = s.id AND s.onboarding_status <> o.status;

CREATE OR REPLACE FUNCTION public.sync_store_status_active()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'active' AND NEW.active = false THEN
      NEW.status := 'suspended';
    ELSIF NEW.status <> 'active' THEN
      NEW.active := false;
    END IF;
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    NEW.active := (NEW.status = 'active');
  ELSIF NEW.active IS DISTINCT FROM OLD.active THEN
    NEW.status := CASE WHEN NEW.active THEN 'active'
                       WHEN OLD.status = 'active' THEN 'suspended'
                       ELSE OLD.status END;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.sync_store_status_active() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS stores_sync_status_active ON public.stores;
CREATE TRIGGER stores_sync_status_active
  BEFORE INSERT OR UPDATE OF status, active ON public.stores
  FOR EACH ROW EXECUTE FUNCTION public.sync_store_status_active();

-- Ativar tenant exige assinatura vigente (suspensa pela própria suspensão
-- do tenant pode restaurar; cancelada/expirada, não).
CREATE OR REPLACE FUNCTION public.guard_store_activation()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.status = 'active' AND OLD.status <> 'active' AND NOT EXISTS (
    SELECT 1 FROM public.tenant_subscriptions sub
    JOIN public.saas_plans p ON p.id = sub.plan_id AND p.active
    WHERE sub.store_id = NEW.id
      AND sub.status IN ('trialing','active','past_due','suspended')
      AND (sub.status <> 'trialing' OR sub.trial_ends_at IS NULL
           OR sub.trial_ends_at > now())
      AND (sub.status <> 'active' OR sub.current_period_end IS NULL
           OR sub.current_period_end > now())) THEN
    RAISE EXCEPTION 'tenant_without_valid_subscription';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_store_activation() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS stores_guard_activation ON public.stores;
CREATE TRIGGER stores_guard_activation
  BEFORE UPDATE OF status ON public.stores
  FOR EACH ROW EXECUTE FUNCTION public.guard_store_activation();

CREATE OR REPLACE FUNCTION public.sync_tenant_onboarding_status()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  UPDATE public.stores SET onboarding_status = NEW.status
   WHERE id = NEW.store_id AND onboarding_status <> NEW.status;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.sync_tenant_onboarding_status() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS tenant_onboarding_sync_store ON public.tenant_onboarding;
CREATE TRIGGER tenant_onboarding_sync_store
  AFTER INSERT OR UPDATE OF status ON public.tenant_onboarding
  FOR EACH ROW EXECUTE FUNCTION public.sync_tenant_onboarding_status();

-- Auditoria sem duplicar segredo/PII e cobrindo mudança de status da loja.
CREATE OR REPLACE FUNCTION public.audit_saas_change()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_before jsonb := CASE WHEN TG_OP IN ('UPDATE','DELETE')
    THEN to_jsonb(OLD) - 'verification_token_hash'
         - 'provider_customer_ref' - 'provider_subscription_ref'
         - 'metadata' - 'checklist'
         - 'contact_email' - 'contact_whatsapp' - 'address' END;
  v_after jsonb := CASE WHEN TG_OP IN ('INSERT','UPDATE')
    THEN to_jsonb(NEW) - 'verification_token_hash'
         - 'provider_customer_ref' - 'provider_subscription_ref'
         - 'metadata' - 'checklist'
         - 'contact_email' - 'contact_whatsapp' - 'address' END;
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
    coalesce(NULLIF(v_row ->> 'store_id', '')::uuid,
             CASE WHEN TG_TABLE_NAME = 'stores'
                  THEN NULLIF(v_row ->> 'id', '')::uuid END),
    TG_TABLE_NAME,
    NULLIF(v_row ->> 'id', '')::uuid,
    v_before, v_after);
  RETURN coalesce(NEW, OLD);
END $$;
REVOKE ALL ON FUNCTION public.audit_saas_change() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS stores_audit_status ON public.stores;
CREATE TRIGGER stores_audit_status
  AFTER UPDATE OF status, active, onboarding_status ON public.stores
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status
        OR OLD.active IS DISTINCT FROM NEW.active
        OR OLD.onboarding_status IS DISTINCT FROM NEW.onboarding_status)
  EXECUTE FUNCTION public.audit_saas_change();

-- ---------------------------------------------------------------------------
-- Enforcement de limite/feature no banco (não só RPC consultiva).
-- Linha legada com store_id NULL continua fora (single-store); linha com
-- tenant exige assinatura vigente e respeita teto/feature do plano.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.tenant_plan_limit(_store_id uuid, _resource text)
RETURNS bigint LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE v_limits jsonb;
BEGIN
  SELECT limits INTO v_limits FROM public.tenant_valid_subscription(_store_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'tenant_without_valid_subscription'; END IF;
  RETURN CASE WHEN jsonb_typeof(v_limits -> _resource) = 'number'
              THEN (v_limits ->> _resource)::bigint END;
END $$;
REVOKE ALL ON FUNCTION public.tenant_plan_limit(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tenant_plan_limit(uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.guard_tenant_resource_limit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_new jsonb := to_jsonb(NEW);
  v_old jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END;
  v_store uuid := NULLIF(v_new ->> 'store_id', '')::uuid;
  v_resource text;
  v_limit bigint;
  v_used bigint;
  v_tz text;
BEGIN
  IF v_store IS NULL THEN RETURN NEW; END IF;
  v_resource := CASE TG_TABLE_NAME
    WHEN 'products' THEN 'products'
    WHEN 'categories' THEN 'categories'
    WHEN 'store_members' THEN 'members'
    WHEN 'tenant_domains' THEN 'domains'
    WHEN 'orders' THEN 'orders_month' END;
  IF TG_OP = 'UPDATE' THEN
    IF TG_TABLE_NAME = 'store_members'
       AND NOT ((v_old ->> 'active')::boolean = false AND (v_new ->> 'active')::boolean = true)
       AND v_new ->> 'store_id' IS NOT DISTINCT FROM v_old ->> 'store_id' THEN
      RETURN NEW;
    END IF;
    IF TG_TABLE_NAME = 'tenant_domains'
       AND NOT (v_old ->> 'status' = 'disabled' AND v_new ->> 'status' <> 'disabled')
       AND v_new ->> 'store_id' IS NOT DISTINCT FROM v_old ->> 'store_id' THEN
      RETURN NEW;
    END IF;
    IF TG_TABLE_NAME NOT IN ('store_members','tenant_domains')
       AND v_new ->> 'store_id' IS NOT DISTINCT FROM v_old ->> 'store_id' THEN
      RETURN NEW;
    END IF;
  END IF;
  IF TG_TABLE_NAME = 'store_members' AND (v_new ->> 'active')::boolean = false THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'tenant_domains' AND v_new ->> 'status' = 'disabled' THEN RETURN NEW; END IF;

  PERFORM pg_advisory_xact_lock(hashtext('tenant-limit:' || v_store || ':' || v_resource));
  v_limit := public.tenant_plan_limit(v_store, v_resource);
  IF v_limit IS NULL THEN RETURN NEW; END IF;
  v_used := CASE TG_TABLE_NAME
    WHEN 'products' THEN (SELECT count(*) FROM public.products WHERE store_id = v_store)
    WHEN 'categories' THEN (SELECT count(*) FROM public.categories WHERE store_id = v_store)
    WHEN 'store_members' THEN (SELECT count(*) FROM public.store_members
                               WHERE store_id = v_store AND active)
    WHEN 'tenant_domains' THEN (SELECT count(*) FROM public.tenant_domains
                                WHERE store_id = v_store AND status <> 'disabled')
    WHEN 'orders' THEN NULL END;
  IF TG_TABLE_NAME = 'orders' THEN
    SELECT coalesce(nullif(timezone, ''), 'America/Sao_Paulo') INTO v_tz
    FROM public.stores WHERE id = v_store;
    SELECT count(*) INTO v_used FROM public.orders
     WHERE store_id = v_store
       AND date_trunc('month', created_at AT TIME ZONE v_tz)
         = date_trunc('month', now() AT TIME ZONE v_tz);
  END IF;
  IF v_used >= v_limit THEN
    RAISE EXCEPTION 'tenant_limit_exceeded: % %/%', v_resource, v_used, v_limit;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_tenant_resource_limit() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS products_tenant_limit ON public.products;
CREATE TRIGGER products_tenant_limit
  BEFORE INSERT OR UPDATE OF store_id ON public.products
  FOR EACH ROW EXECUTE FUNCTION public.guard_tenant_resource_limit();
DROP TRIGGER IF EXISTS categories_tenant_limit ON public.categories;
CREATE TRIGGER categories_tenant_limit
  BEFORE INSERT OR UPDATE OF store_id ON public.categories
  FOR EACH ROW EXECUTE FUNCTION public.guard_tenant_resource_limit();
DROP TRIGGER IF EXISTS store_members_tenant_limit ON public.store_members;
CREATE TRIGGER store_members_tenant_limit
  BEFORE INSERT OR UPDATE OF store_id, active ON public.store_members
  FOR EACH ROW EXECUTE FUNCTION public.guard_tenant_resource_limit();
DROP TRIGGER IF EXISTS tenant_domains_tenant_limit ON public.tenant_domains;
CREATE TRIGGER tenant_domains_tenant_limit
  BEFORE INSERT OR UPDATE OF store_id, status ON public.tenant_domains
  FOR EACH ROW EXECUTE FUNCTION public.guard_tenant_resource_limit();
DROP TRIGGER IF EXISTS orders_tenant_limit ON public.orders;
CREATE TRIGGER orders_tenant_limit
  BEFORE INSERT OR UPDATE OF store_id ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.guard_tenant_resource_limit();

CREATE OR REPLACE FUNCTION public.guard_tenant_feature()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_new jsonb := to_jsonb(NEW);
BEGIN
  IF TG_TABLE_NAME = 'promotions' THEN
    IF v_new ->> 'status' <> 'active' THEN RETURN NEW; END IF;
    IF v_new ->> 'store_id' IS NULL THEN
      -- Promoção global ("vale para todas") é decisão de plataforma.
      IF auth.uid() IS NOT NULL AND NOT public.is_platform_operator() THEN
        RAISE EXCEPTION 'global_promotion_requires_platform';
      END IF;
      RETURN NEW;
    END IF;
    IF NOT public.tenant_feature_enabled((v_new ->> 'store_id')::uuid, 'promocoes_cupons') THEN
      RAISE EXCEPTION 'tenant_feature_disabled: promocoes_cupons';
    END IF;
  ELSIF TG_TABLE_NAME = 'integration_connections' THEN
    IF v_new ->> 'store_id' IS NOT NULL
       AND NOT public.tenant_feature_enabled((v_new ->> 'store_id')::uuid, 'integracoes_erp') THEN
      RAISE EXCEPTION 'tenant_feature_disabled: integracoes_erp';
    END IF;
  ELSIF TG_TABLE_NAME = 'tenant_domains' THEN
    IF v_new ->> 'kind' = 'custom' AND v_new ->> 'status' <> 'disabled'
       AND NOT public.tenant_feature_enabled((v_new ->> 'store_id')::uuid, 'dominio_personalizado') THEN
      RAISE EXCEPTION 'tenant_feature_disabled: dominio_personalizado';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_tenant_feature() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS promotions_tenant_feature ON public.promotions;
CREATE TRIGGER promotions_tenant_feature
  BEFORE INSERT OR UPDATE OF store_id, status ON public.promotions
  FOR EACH ROW EXECUTE FUNCTION public.guard_tenant_feature();
DROP TRIGGER IF EXISTS integration_connections_tenant_feature
  ON public.integration_connections;
CREATE TRIGGER integration_connections_tenant_feature
  BEFORE INSERT OR UPDATE OF store_id, status ON public.integration_connections
  FOR EACH ROW EXECUTE FUNCTION public.guard_tenant_feature();
DROP TRIGGER IF EXISTS tenant_domains_tenant_feature ON public.tenant_domains;
CREATE TRIGGER tenant_domains_tenant_feature
  BEFORE INSERT OR UPDATE OF store_id, kind, status ON public.tenant_domains
  FOR EACH ROW EXECUTE FUNCTION public.guard_tenant_feature();

-- ---------------------------------------------------------------------------
-- Integridade cross-tenant de linhas filhas (substituto parcial das FKs
-- compostas futuras): filho e pai com store_id divergente não entram.
-- NULL de um dos lados continua legado permitido.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_cross_store()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_new jsonb := to_jsonb(NEW);
  v_store uuid := NULLIF(v_new ->> 'store_id', '')::uuid;
  v_parent_store uuid; v_other_store uuid;
BEGIN
  IF TG_TABLE_NAME IN ('product_variants','inventory_balances',
                       'stock_lots','stock_movements') THEN
    SELECT store_id INTO v_parent_store FROM public.products WHERE id = v_new ->> 'product_id';
    IF v_store IS NOT NULL AND v_parent_store IS NOT NULL
       AND v_store <> v_parent_store THEN
      RAISE EXCEPTION 'cross_tenant_row: % produto de outra loja', TG_TABLE_NAME;
    END IF;
    IF v_new ->> 'variant_id' IS NOT NULL THEN
      SELECT store_id INTO v_other_store
      FROM public.product_variants WHERE id = v_new ->> 'variant_id';
      IF v_store IS NOT NULL AND v_other_store IS NOT NULL
         AND v_store <> v_other_store THEN
        RAISE EXCEPTION 'cross_tenant_row: % variação de outra loja', TG_TABLE_NAME;
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME = 'order_items' THEN
    SELECT store_id INTO v_parent_store FROM public.orders WHERE id = (v_new ->> 'order_id')::uuid;
    SELECT store_id INTO v_other_store FROM public.products WHERE id = v_new ->> 'product_id';
    IF v_parent_store IS NOT NULL AND v_other_store IS NOT NULL
       AND v_parent_store <> v_other_store THEN
      RAISE EXCEPTION 'cross_tenant_row: item de pedido com produto de outra loja';
    END IF;
  ELSIF TG_TABLE_NAME = 'payment_transactions' THEN
    SELECT store_id INTO v_parent_store FROM public.orders WHERE id = (v_new ->> 'order_id')::uuid;
    IF v_store IS NOT NULL AND v_parent_store IS NOT NULL
       AND v_store <> v_parent_store THEN
      RAISE EXCEPTION 'cross_tenant_row: transação de outra loja que o pedido';
    END IF;
    IF v_new ->> 'provider_config_id' IS NOT NULL THEN
      SELECT store_id INTO v_other_store
      FROM public.payment_provider_configs WHERE id = (v_new ->> 'provider_config_id')::uuid;
      IF v_store IS NOT NULL AND v_other_store IS NOT NULL
         AND v_store <> v_other_store THEN
        RAISE EXCEPTION 'cross_tenant_row: transação com config de outra loja';
      END IF;
    END IF;
  ELSIF TG_TABLE_NAME = 'delivery_assignments' THEN
    SELECT store_id INTO v_parent_store FROM public.orders WHERE id = (v_new ->> 'order_id')::uuid;
    SELECT store_id INTO v_other_store FROM public.couriers WHERE id = (v_new ->> 'courier_id')::uuid;
    IF v_parent_store IS NOT NULL AND v_other_store IS NOT NULL
       AND v_parent_store <> v_other_store THEN
      RAISE EXCEPTION 'cross_tenant_row: entregador de outra loja';
    END IF;
  ELSIF TG_TABLE_NAME = 'promotion_targets' THEN
    SELECT store_id INTO v_parent_store FROM public.promotions WHERE id = (v_new ->> 'promotion_id')::uuid;
    IF v_new ->> 'product_id' IS NOT NULL THEN
      SELECT store_id INTO v_other_store FROM public.products WHERE id = v_new ->> 'product_id';
    ELSIF coalesce(v_new ->> 'category_slug', v_new ->> 'department_slug') IS NOT NULL THEN
      SELECT store_id INTO v_other_store FROM public.categories
       WHERE slug = coalesce(v_new ->> 'category_slug', v_new ->> 'department_slug');
    END IF;
    IF v_parent_store IS NOT NULL AND v_other_store IS NOT NULL
       AND v_parent_store <> v_other_store THEN
      RAISE EXCEPTION 'cross_tenant_row: alvo de promoção de outra loja';
    END IF;
  ELSIF TG_TABLE_NAME = 'media_links' THEN
    SELECT store_id INTO v_parent_store FROM public.media_assets WHERE id = (v_new ->> 'media_id')::uuid;
    IF v_new ->> 'entity_type' = 'product' THEN
      SELECT store_id INTO v_other_store FROM public.products WHERE id = v_new ->> 'entity_id';
    ELSIF v_new ->> 'entity_type' = 'category' THEN
      SELECT store_id INTO v_other_store FROM public.categories WHERE slug = v_new ->> 'entity_id';
    END IF;
    IF v_parent_store IS NOT NULL AND v_other_store IS NOT NULL
       AND v_parent_store <> v_other_store THEN
      RAISE EXCEPTION 'cross_tenant_row: mídia de outra loja';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_cross_store() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS product_variants_cross_store ON public.product_variants;
CREATE TRIGGER product_variants_cross_store
  BEFORE INSERT OR UPDATE OF product_id, store_id ON public.product_variants
  FOR EACH ROW EXECUTE FUNCTION public.guard_cross_store();
DROP TRIGGER IF EXISTS inventory_balances_cross_store ON public.inventory_balances;
CREATE TRIGGER inventory_balances_cross_store
  BEFORE INSERT OR UPDATE OF product_id, variant_id, store_id
  ON public.inventory_balances
  FOR EACH ROW EXECUTE FUNCTION public.guard_cross_store();
DROP TRIGGER IF EXISTS stock_lots_cross_store ON public.stock_lots;
CREATE TRIGGER stock_lots_cross_store
  BEFORE INSERT OR UPDATE OF product_id, variant_id, store_id ON public.stock_lots
  FOR EACH ROW EXECUTE FUNCTION public.guard_cross_store();
DROP TRIGGER IF EXISTS stock_movements_cross_store ON public.stock_movements;
CREATE TRIGGER stock_movements_cross_store
  BEFORE INSERT OR UPDATE OF product_id, variant_id, store_id
  ON public.stock_movements
  FOR EACH ROW EXECUTE FUNCTION public.guard_cross_store();
DROP TRIGGER IF EXISTS order_items_cross_store ON public.order_items;
CREATE TRIGGER order_items_cross_store
  BEFORE INSERT OR UPDATE OF order_id, product_id ON public.order_items
  FOR EACH ROW EXECUTE FUNCTION public.guard_cross_store();
DROP TRIGGER IF EXISTS payment_transactions_cross_store ON public.payment_transactions;
CREATE TRIGGER payment_transactions_cross_store
  BEFORE INSERT OR UPDATE OF order_id, store_id, provider_config_id
  ON public.payment_transactions
  FOR EACH ROW EXECUTE FUNCTION public.guard_cross_store();
DROP TRIGGER IF EXISTS delivery_assignments_cross_store ON public.delivery_assignments;
CREATE TRIGGER delivery_assignments_cross_store
  BEFORE INSERT OR UPDATE OF order_id, courier_id ON public.delivery_assignments
  FOR EACH ROW EXECUTE FUNCTION public.guard_cross_store();
DROP TRIGGER IF EXISTS promotion_targets_cross_store ON public.promotion_targets;
CREATE TRIGGER promotion_targets_cross_store
  BEFORE INSERT OR UPDATE OF promotion_id, product_id, category_slug, department_slug
  ON public.promotion_targets
  FOR EACH ROW EXECUTE FUNCTION public.guard_cross_store();
DROP TRIGGER IF EXISTS media_links_cross_store ON public.media_links;
CREATE TRIGGER media_links_cross_store
  BEFORE INSERT OR UPDATE OF media_id, entity_type, entity_id ON public.media_links
  FOR EACH ROW EXECUTE FUNCTION public.guard_cross_store();

-- Mover linha comercial de tenant é ato de plataforma, não de admin global.
CREATE OR REPLACE FUNCTION public.guard_store_reassignment()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.store_id IS DISTINCT FROM OLD.store_id
     AND auth.uid() IS NOT NULL AND NOT public.is_platform_operator() THEN
    RAISE EXCEPTION 'store_reassignment_requires_platform';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_store_reassignment() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS products_store_reassignment ON public.products;
CREATE TRIGGER products_store_reassignment
  BEFORE UPDATE OF store_id ON public.products
  FOR EACH ROW EXECUTE FUNCTION public.guard_store_reassignment();
DROP TRIGGER IF EXISTS categories_store_reassignment ON public.categories;
CREATE TRIGGER categories_store_reassignment
  BEFORE UPDATE OF store_id ON public.categories
  FOR EACH ROW EXECUTE FUNCTION public.guard_store_reassignment();
DROP TRIGGER IF EXISTS orders_store_reassignment ON public.orders;
CREATE TRIGGER orders_store_reassignment
  BEFORE UPDATE OF store_id ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.guard_store_reassignment();

COMMENT ON FUNCTION public.tenant_valid_subscription(uuid) IS
  'Fase 39/0032: assinatura vigente (plano ativo, trial/período não expirados, loja operável).';
COMMENT ON FUNCTION public.my_tenant_subscription(uuid) IS
  'Fase 39/0032: assinatura do próprio tenant sem provider refs/metadata.';
COMMENT ON FUNCTION public.my_tenant_domains(uuid) IS
  'Fase 39/0032: domínios do próprio tenant sem verification_token_hash.';

-- Platform admin puro (sem admin global da loja) gerencia tenants: ler todas,
-- criar e editar stores. Sem DELETE: encerrar é status, nunca apagar histórico.
DROP POLICY IF EXISTS "Lojas: plataforma vê todas" ON public.stores;
CREATE POLICY "Lojas: plataforma vê todas" ON public.stores
  FOR SELECT TO authenticated USING (public.is_platform_admin());
DROP POLICY IF EXISTS "Lojas: plataforma cria" ON public.stores;
CREATE POLICY "Lojas: plataforma cria" ON public.stores
  FOR INSERT TO authenticated WITH CHECK (public.is_platform_admin());
DROP POLICY IF EXISTS "Lojas: plataforma edita" ON public.stores;
CREATE POLICY "Lojas: plataforma edita" ON public.stores
  FOR UPDATE TO authenticated
  USING (public.is_platform_admin()) WITH CHECK (public.is_platform_admin());
