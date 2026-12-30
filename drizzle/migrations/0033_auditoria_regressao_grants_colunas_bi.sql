-- 0033 — Auditoria de regressão global: grants mínimos, colunas sensíveis e BI.
--
-- Contexto provado no projeto real (2026-12-29): default privileges do
-- Supabase concederam TRUNCATE/TRIGGER/REFERENCES e DML amplo a
-- anon/authenticated em dezenas de tabelas. RLS não protege TRUNCATE.
-- Esta migration NÃO apaga dados nem muda policies: revoga grants de
-- tabela/coluna de PUBLIC/anon/authenticated e reconcede somente o DML
-- compatível com as policies existentes, com exceções por coluna:
--   * orders: sem internal_notes/hashes/fingerprint/idempotency_key;
--     UPDATE só status/updated_at.
--   * crm_customer_profiles: SELECT sem internal_notes (nota só pela RPC
--     crm_customers_admin, que exige customers.edit para devolvê-la).
--   * promotions: SELECT público/autenticado sem customer_id (CRUD admin
--     da aplicação usa service role depois de campaigns.*).
--   * notifications: UPDATE só read_at.
--   * subscriptions: UPDATE só nas colunas já liberadas antes.
-- service_role mantém acesso operacional. Defaults futuros do papel
-- postgres deixam de conceder tudo; defaults de supabase_admin não podem
-- ser alterados pelo papel postgres (limitação registrada na auditoria).

BEGIN;

-- ---------------------------------------------------------------------------
-- 1) Revogar tudo de PUBLIC/anon/authenticated (tabela e coluna)
-- ---------------------------------------------------------------------------
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT n.nspname AS schema_name, c.relname AS table_name, a.attname AS column_name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND a.attacl IS NOT NULL
  LOOP
    EXECUTE format(
      'REVOKE ALL PRIVILEGES (%I) ON TABLE %I.%I FROM PUBLIC, anon, authenticated',
      r.column_name, r.schema_name, r.table_name
    );
  END LOOP;
END $$;

-- service_role é o papel operacional do servidor (checkout/admin após
-- autorização); sem grant ele não lê/escreve apesar do bypass de RLS.
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO service_role;

-- ---------------------------------------------------------------------------
-- 2) Reconceder DML conforme policies existentes (anon/authenticated)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  r record;
  v_privilege text;
BEGIN
  FOR r IN
    SELECT DISTINCT p.tablename AS table_name, role_name, p.cmd
    FROM pg_policies p
    CROSS JOIN LATERAL unnest(p.roles) AS role_name
    WHERE p.schemaname = 'public'
      AND role_name IN ('anon', 'authenticated')
  LOOP
    FOREACH v_privilege IN ARRAY
      CASE WHEN r.cmd = 'ALL'
        THEN ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']
        ELSE ARRAY[r.cmd]
      END
    LOOP
      -- Exceções por coluna são concedidas na seção 3.
      IF (r.table_name = 'promotions' AND v_privilege = 'SELECT')
         OR (r.table_name = 'orders' AND r.role_name = 'authenticated'
             AND v_privilege IN ('SELECT', 'UPDATE'))
         OR (r.table_name = 'crm_customer_profiles' AND r.role_name = 'authenticated'
             AND v_privilege = 'SELECT')
         OR (r.table_name = 'notifications' AND r.role_name = 'authenticated'
             AND v_privilege = 'UPDATE')
         OR (r.table_name = 'subscriptions' AND r.role_name = 'authenticated'
             AND v_privilege = 'UPDATE')
      THEN
        CONTINUE;
      END IF;
      EXECUTE format(
        'GRANT %s ON TABLE public.%I TO %I',
        v_privilege, r.table_name, r.role_name
      );
    END LOOP;
  END LOOP;
END $$;

-- Sequências: authenticated pode precisar de USAGE para INSERT com
-- identity/serial sob policy; anon não tem INSERT em nenhuma policy.
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO authenticated;

-- ---------------------------------------------------------------------------
-- 3) Grants por coluna (exceções sensíveis)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_columns text;
BEGIN
  -- promotions sem customer_id para leitura pública/autenticada.
  SELECT string_agg(format('%I', column_name), ', ' ORDER BY ordinal_position)
    INTO v_columns
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'promotions'
    AND column_name <> 'customer_id';
  IF v_columns IS NOT NULL THEN
    EXECUTE format('GRANT SELECT (%s) ON TABLE public.promotions TO anon, authenticated', v_columns);
  END IF;

  -- crm_customer_profiles sem internal_notes no SELECT direto.
  SELECT string_agg(format('%I', column_name), ', ' ORDER BY ordinal_position)
    INTO v_columns
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'crm_customer_profiles'
    AND column_name <> 'internal_notes';
  IF v_columns IS NOT NULL THEN
    EXECUTE format('GRANT SELECT (%s) ON TABLE public.crm_customer_profiles TO authenticated', v_columns);
  END IF;

  -- orders: allowlist operacional/cliente, sem segredos nem notas internas.
  SELECT string_agg(format('%I', column_name), ', ' ORDER BY ordinal_position)
    INTO v_columns
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'orders'
    AND column_name IN (
      'id', 'order_number', 'store_id', 'user_id', 'customer_name',
      'customer_phone', 'delivery_address', 'delivery_cep', 'delivery_date',
      'delivery_slot', 'delivery_fee', 'discount', 'subtotal', 'total',
      'status', 'operational_status', 'payment_method', 'notes',
      'fulfillment_type', 'delivery_instructions', 'substitution_preference',
      'priority', 'assigned_to', 'ops_version', 'coupon_code',
      'delivered_at', 'created_at', 'updated_at'
    );
  IF v_columns IS NOT NULL THEN
    EXECUTE format('GRANT SELECT (%s) ON TABLE public.orders TO authenticated', v_columns);
  END IF;

  SELECT string_agg(format('%I', column_name), ', ' ORDER BY ordinal_position)
    INTO v_columns
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'orders'
    AND column_name IN ('status', 'updated_at');
  IF v_columns IS NOT NULL THEN
    EXECUTE format('GRANT UPDATE (%s) ON TABLE public.orders TO authenticated', v_columns);
  END IF;

  -- notifications: só marcar como lida.
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'notifications'
      AND column_name = 'read_at'
  ) THEN
    GRANT UPDATE (read_at) ON TABLE public.notifications TO authenticated;
  END IF;

  -- subscriptions: preservar exatamente o UPDATE por coluna anterior.
  SELECT string_agg(format('%I', column_name), ', ' ORDER BY ordinal_position)
    INTO v_columns
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'subscriptions'
    AND column_name IN (
      'cep', 'delivery_address', 'delivery_slot', 'frequency_days',
      'frequency_type', 'fulfillment_type', 'interval_days', 'name',
      'next_date', 'notes', 'quantity', 'status', 'updated_at'
    );
  IF v_columns IS NOT NULL THEN
    EXECUTE format('GRANT UPDATE (%s) ON TABLE public.subscriptions TO authenticated', v_columns);
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 4) Default privileges futuros do papel postgres (migrations da aplicação)
-- ---------------------------------------------------------------------------
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL PRIVILEGES ON TABLES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT ALL PRIVILEGES ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL PRIVILEGES ON SEQUENCES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT ALL PRIVILEGES ON SEQUENCES TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO service_role;

-- ---------------------------------------------------------------------------
-- 5) BI: reports.view sem costs.view não recebe custo/margem nem por RPC direta
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.bi_redact_costs(p_value jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public
AS $$
DECLARE
  v_key text;
  v_item jsonb;
  v_result jsonb;
BEGIN
  IF p_value IS NULL THEN
    RETURN NULL;
  END IF;
  IF jsonb_typeof(p_value) = 'object' THEN
    v_result := '{}'::jsonb;
    FOR v_key, v_item IN SELECT key, value FROM jsonb_each(p_value) LOOP
      IF v_key IN (
        'cost_cents', 'costCents', 'gross_margin_cents', 'grossProfitCents',
        'gross_margin_pct', 'marginPercent', 'revenue_with_cost_cents',
        'cost_coverage_units_pct', 'cost_coverage_revenue_pct',
        'cost_value_cents', 'costValueCents', 'cost_source',
        'cost_is_historical', 'margin'
      ) THEN
        CONTINUE;
      END IF;
      v_result := v_result || jsonb_build_object(v_key, public.bi_redact_costs(v_item));
    END LOOP;
    RETURN v_result;
  END IF;
  IF jsonb_typeof(p_value) = 'array' THEN
    SELECT coalesce(jsonb_agg(public.bi_redact_costs(item)), '[]'::jsonb)
      INTO v_result
    FROM jsonb_array_elements(p_value) AS item;
    RETURN v_result;
  END IF;
  RETURN p_value;
END $$;

REVOKE ALL ON FUNCTION public.bi_redact_costs(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bi_redact_costs(jsonb) TO service_role;

DO $$
BEGIN
  IF to_regprocedure('public.bi_report_unredacted(timestamptz,timestamptz,jsonb)') IS NULL
     AND to_regprocedure('public.bi_report(timestamptz,timestamptz,jsonb)') IS NOT NULL THEN
    ALTER FUNCTION public.bi_report(timestamptz, timestamptz, jsonb)
      RENAME TO bi_report_unredacted;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.bi_report(
  _from timestamptz,
  _to timestamptz,
  _filters jsonb DEFAULT '{}'::jsonb
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_costs_visible boolean;
  v_report jsonb;
BEGIN
  -- A função interna repete reports.view/admin; aqui só decidimos a redação.
  v_costs_visible := v_uid IS NOT NULL AND (
    public.has_role(v_uid, 'admin')
    OR public.has_permission(v_uid, 'costs.view')
  );
  v_report := public.bi_report_unredacted(_from, _to, _filters);
  IF NOT v_costs_visible THEN
    v_report := public.bi_redact_costs(v_report);
  END IF;
  RETURN jsonb_set(
    coalesce(v_report, '{}'::jsonb),
    '{meta,costs_visible}',
    to_jsonb(v_costs_visible),
    true
  );
END $$;

REVOKE ALL ON FUNCTION public.bi_report_unredacted(timestamptz, timestamptz, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bi_report_unredacted(timestamptz, timestamptz, jsonb)
  TO service_role;
REVOKE ALL ON FUNCTION public.bi_report(timestamptz, timestamptz, jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bi_report(timestamptz, timestamptz, jsonb)
  TO authenticated, service_role;

COMMENT ON FUNCTION public.bi_report(timestamptz, timestamptz, jsonb) IS
  'BI Fase 36 + 0033: reports.view/admin lê o relatório; custo/margem só com costs.view ou admin legado, inclusive em chamada direta à RPC.';

COMMIT;
