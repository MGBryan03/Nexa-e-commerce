-- Fase 38 — hardening, LGPD e operação.
-- privacy_requests (fila assistida), consent_events (append-only),
-- export_my_data (curado, sem hashes/notas/custo), purge_expired_data
-- (retenção configurável, dry-run), search_path em SECURITY DEFINER.
-- Idempotente; não apaga dado comercial.

CREATE TABLE IF NOT EXISTS public.privacy_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  request_type text NOT NULL CHECK (request_type IN
    ('access','correction','export','deletion','consent_revoke')),
  detail text CHECK (detail IS NULL OR char_length(detail) <= 1000),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','done','rejected')),
  response text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS privacy_requests_user_idx
  ON public.privacy_requests(user_id, created_at DESC);
ALTER TABLE public.privacy_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.privacy_requests FROM PUBLIC, anon;
GRANT SELECT, INSERT ON public.privacy_requests TO authenticated;
GRANT ALL ON public.privacy_requests TO service_role;
DROP POLICY IF EXISTS "privacy: ler as próprias" ON public.privacy_requests;
CREATE POLICY "privacy: ler as próprias" ON public.privacy_requests
  FOR SELECT TO authenticated
  USING (user_id = (select auth.uid()) OR public.has_role((select auth.uid()), 'admin'));
DROP POLICY IF EXISTS "privacy: criar as próprias" ON public.privacy_requests;
CREATE POLICY "privacy: criar as próprias" ON public.privacy_requests
  FOR INSERT TO authenticated WITH CHECK (user_id = (select auth.uid()));
DROP POLICY IF EXISTS "privacy: admin atualiza" ON public.privacy_requests;
CREATE POLICY "privacy: admin atualiza" ON public.privacy_requests
  FOR UPDATE TO authenticated
  USING (public.has_role((select auth.uid()), 'admin'))
  WITH CHECK (public.has_role((select auth.uid()), 'admin'));
GRANT UPDATE (status, response, updated_at) ON public.privacy_requests TO authenticated;

-- Anti-abuso: no máximo 5 solicitações/dia por titular.
CREATE OR REPLACE FUNCTION public.privacy_request_rate_limit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF (SELECT count(*) FROM public.privacy_requests
      WHERE user_id = NEW.user_id AND created_at > now() - interval '1 day') >= 5 THEN
    RAISE EXCEPTION 'privacy_rate_limited';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.privacy_request_rate_limit() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS privacy_requests_rate_limit ON public.privacy_requests;
CREATE TRIGGER privacy_requests_rate_limit BEFORE INSERT ON public.privacy_requests
  FOR EACH ROW EXECUTE FUNCTION public.privacy_request_rate_limit();

CREATE TABLE IF NOT EXISTS public.consent_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  purpose text NOT NULL,
  granted boolean NOT NULL,
  text_version text NOT NULL DEFAULT '2026-12-29',
  source text NOT NULL DEFAULT 'account',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS consent_events_user_idx
  ON public.consent_events(user_id, created_at DESC);
ALTER TABLE public.consent_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.consent_events FROM PUBLIC, anon;
GRANT SELECT ON public.consent_events TO authenticated;
GRANT ALL ON public.consent_events TO service_role;
DROP POLICY IF EXISTS "consent: ler os próprios" ON public.consent_events;
CREATE POLICY "consent: ler os próprios" ON public.consent_events
  FOR SELECT TO authenticated
  USING (user_id = (select auth.uid()) OR public.has_role((select auth.uid()), 'admin'));

CREATE OR REPLACE FUNCTION public.log_marketing_consent_event()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE ch text; old_v boolean; new_v boolean;
BEGIN
  FOREACH ch IN ARRAY ARRAY['marketing_email','marketing_whatsapp','marketing_push','marketing_in_app'] LOOP
    EXECUTE format('SELECT ($1).%I, ($2).%I', ch, ch) INTO old_v, new_v USING OLD, NEW;
    IF TG_OP = 'INSERT' THEN old_v := false; END IF;
    IF old_v IS DISTINCT FROM new_v THEN
      INSERT INTO public.consent_events(user_id, purpose, granted, source)
      VALUES (NEW.user_id, ch, new_v, 'notification_preferences');
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.log_marketing_consent_event() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS notification_preferences_consent_events ON public.notification_preferences;
CREATE TRIGGER notification_preferences_consent_events
  AFTER INSERT OR UPDATE ON public.notification_preferences
  FOR EACH ROW EXECUTE FUNCTION public.log_marketing_consent_event();

CREATE TABLE IF NOT EXISTS public.retention_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  abandoned_cart_days int NOT NULL DEFAULT 30 CHECK (abandoned_cart_days BETWEEN 1 AND 365),
  attempt_days int NOT NULL DEFAULT 7 CHECK (attempt_days BETWEEN 1 AND 90),
  search_term_days int NOT NULL DEFAULT 90 CHECK (search_term_days BETWEEN 7 AND 730),
  notification_days int NOT NULL DEFAULT 365 CHECK (notification_days BETWEEN 30 AND 3650),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.retention_settings(id) VALUES (true) ON CONFLICT (id) DO NOTHING;
ALTER TABLE public.retention_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.retention_settings FROM PUBLIC, anon;
GRANT SELECT, UPDATE ON public.retention_settings TO authenticated;
GRANT ALL ON public.retention_settings TO service_role;
DROP POLICY IF EXISTS "retention: admin" ON public.retention_settings;
CREATE POLICY "retention: admin" ON public.retention_settings
  FOR ALL TO authenticated
  USING (public.has_role((select auth.uid()), 'admin'))
  WITH CHECK (public.has_role((select auth.uid()), 'admin'));

-- Exportação curada do titular: sem hashes, notas internas ou custo.
CREATE OR REPLACE FUNCTION public.export_my_data()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE uid uuid := auth.uid(); result jsonb;
BEGIN
  IF uid IS NULL THEN RAISE EXCEPTION 'not_authenticated'; END IF;
  SELECT jsonb_build_object(
    'exportado_em', now(),
    'perfil', (SELECT to_jsonb(p) - 'id' FROM public.profiles p WHERE p.id = uid),
    'enderecos', COALESCE((SELECT jsonb_agg(to_jsonb(a) - 'user_id')
      FROM public.addresses a WHERE a.user_id = uid), '[]'::jsonb),
    'pedidos', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'numero', o.order_number, 'status', o.status, 'total', o.total,
        'pagamento', o.payment_method, 'criado_em', o.created_at,
        'itens', COALESCE((SELECT jsonb_agg(jsonb_build_object(
            'produto', i.product_name, 'quantidade', i.quantity,
            'preco_unitario', i.unit_price))
          FROM public.order_items i WHERE i.order_id = o.id), '[]'::jsonb)))
      FROM public.orders o WHERE o.user_id = uid), '[]'::jsonb),
    'favoritos', COALESCE((SELECT jsonb_agg(product_id)
      FROM public.favorite_products f WHERE f.user_id = uid), '[]'::jsonb),
    'listas', COALESCE((SELECT jsonb_agg(jsonb_build_object('nome', l.name, 'arquivada', l.archived_at IS NOT NULL))
      FROM public.shopping_lists l WHERE l.user_id = uid), '[]'::jsonb),
    'despensa', COALESCE((SELECT jsonb_agg(jsonb_build_object('item', COALESCE(d.name_snapshot, d.manual_name, d.product_id), 'quantidade', d.qty))
      FROM public.pantry_items d WHERE d.user_id = uid), '[]'::jsonb),
    'consentimentos', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'finalidade', c.purpose, 'concedido', c.granted, 'em', c.created_at,
        'versao', c.text_version))
      FROM public.consent_events c WHERE c.user_id = uid), '[]'::jsonb),
    'solicitacoes_privacidade', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'tipo', r.request_type, 'status', r.status, 'em', r.created_at))
      FROM public.privacy_requests r WHERE r.user_id = uid), '[]'::jsonb)
  ) INTO result;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.export_my_data() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.export_my_data() TO authenticated, service_role;

-- Expurgo de dados temporários vencidos (nunca pedidos/registros comerciais).
CREATE OR REPLACE FUNCTION public.purge_expired_data(_dry_run boolean DEFAULT true)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE s public.retention_settings; counts jsonb;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  SELECT * INTO s FROM public.retention_settings WHERE id;
  counts := jsonb_build_object(
    'abandoned_carts', (SELECT count(*) FROM public.abandoned_carts
      WHERE expires_at <= now() - make_interval(days => s.abandoned_cart_days - 30)),
    'checkout_attempts', (SELECT count(*) FROM public.checkout_attempts
      WHERE created_at <= now() - make_interval(days => s.attempt_days)),
    'assistant_usage_events', (SELECT count(*) FROM public.assistant_usage_events
      WHERE created_at <= now() - make_interval(days => s.attempt_days)),
    'search_terms', (SELECT count(*) FROM public.search_terms
      WHERE last_at <= now() - make_interval(days => s.search_term_days)),
    'notifications_lidas', (SELECT count(*) FROM public.notifications
      WHERE read_at IS NOT NULL AND created_at <= now() - make_interval(days => s.notification_days)),
    'dry_run', _dry_run);
  IF NOT _dry_run THEN
    DELETE FROM public.abandoned_carts
      WHERE expires_at <= now() - make_interval(days => s.abandoned_cart_days - 30);
    DELETE FROM public.checkout_attempts
      WHERE created_at <= now() - make_interval(days => s.attempt_days);
    DELETE FROM public.assistant_usage_events
      WHERE created_at <= now() - make_interval(days => s.attempt_days);
    DELETE FROM public.search_terms
      WHERE last_at <= now() - make_interval(days => s.search_term_days);
    DELETE FROM public.notifications
      WHERE read_at IS NOT NULL AND created_at <= now() - make_interval(days => s.notification_days);
  END IF;
  RETURN counts;
END $$;
REVOKE ALL ON FUNCTION public.purge_expired_data(boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.purge_expired_data(boolean) TO authenticated, service_role;

-- Hardening: toda SECURITY DEFINER pública ganha search_path fixo.
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prosecdef
      AND NOT EXISTS (
        SELECT 1 FROM unnest(COALESCE(p.proconfig, '{}')) c WHERE c LIKE 'search_path=%')
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = public, pg_temp', r.sig);
  END LOOP;
END $$;

-- Busca popular só pelo servidor (rate limit lá), não direto no PostgREST.
REVOKE ALL ON FUNCTION public.record_search_term(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_search_term(text) TO service_role;

-- A1: revogar funcionário revoga também o acesso legado total.
CREATE OR REPLACE FUNCTION public.revoke_legacy_access_on_employee_revoke()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.status IN ('inactive','revoked') AND OLD.status = 'active' THEN
    DELETE FROM public.user_roles WHERE user_id = NEW.user_id AND role = 'admin';
    UPDATE public.platform_admins SET active = false WHERE user_id = NEW.user_id;
    UPDATE public.store_members SET active = false WHERE user_id = NEW.user_id;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.revoke_legacy_access_on_employee_revoke()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS employee_access_revoke_legacy ON public.employee_access;
CREATE TRIGGER employee_access_revoke_legacy
  AFTER UPDATE OF status ON public.employee_access
  FOR EACH ROW EXECUTE FUNCTION public.revoke_legacy_access_on_employee_revoke();

-- Quota do assistente só pelo servidor.
REVOKE ALL ON FUNCTION public.assistant_consume_quota(text, integer, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assistant_consume_quota(text, integer, text, text)
  TO service_role;
