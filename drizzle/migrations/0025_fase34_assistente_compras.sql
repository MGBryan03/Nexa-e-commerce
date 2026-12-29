-- ===========================================================================
-- Fase 34 — Assistente de compras (determinístico; provedor de IA desligado).
--
-- ATENÇÃO: migration NÃO aplicada em nenhum ambiente por esta frente.
-- Aplicar somente depois da 0024 (depende de has_permission/has_role e
-- rbac_audit_log da 0019), em ambiente explicitamente identificado, após
-- backup lógico com restore provado e homologação; produção exige
-- autorização explícita separada e nunca o banco oficial do NexaPDV.
-- Idempotente: pode ser reexecutada sem duplicar objetos nem apagar dados.
--
-- Contrato:
--   * assistant_settings: singleton que nasce com provider_enabled=false,
--     provider/secret_ref NULL e tetos de custo zerados. secret_ref guarda
--     SÓ o NOME da variável/cofre do segredo (padrão 0012/0015/0024);
--     credencial nunca no banco, no frontend ou em log. Ligar o provedor
--     exige provider + secret_ref + tetos de custo > 0 (CHECK + trigger),
--     e mesmo assim NADA chama provedor algum até existir adapter no
--     servidor (src/lib/assistant.functions.ts mantém providerEnabled
--     false e o plano determinístico identificado).
--   * assistant_usage_events: só key_hash (sha256 do IP, calculado no
--     servidor), goal, mode e created_at. Sem IP, sem texto do pedido,
--     sem PII, sem produto/preço. Sem acesso direto de anon/authenticated
--     (RLS ligada, nenhuma policy, nenhum grant): só a RPC de quota
--     (SECURITY DEFINER) e service_role escrevem/leem.
--   * assistant_consume_quota(_key_hash, _limit[, _goal, _mode]): janela
--     deslizante de 1 hora por chave, com advisory lock por chave e
--     retenção oportunista de 7 dias da própria chave. O limite efetivo
--     é o menor entre o pedido pelo servidor e
--     assistant_settings.rate_limit_per_hour. EXECUTE para anon/
--     authenticated porque o servidor chama com a chave publicável;
--     chamada direta só consome quota da chave escolhida pelo chamador
--     (hash validado, limite limitado, nenhum dado exposto).
--   * Settings sob RLS RBAC: leitura settings.view, edição settings.edit
--     (has_permission da 0019 OU admin legado, padrão das fases 29/33).
--     Sem INSERT/DELETE para authenticated: singleton não se apaga nem
--     se duplica (trigger também barra DELETE).
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- Tabelas.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.assistant_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  provider_enabled boolean NOT NULL DEFAULT false,
  provider text CHECK (provider IS NULL
    OR provider ~ '^[a-z][a-z0-9_-]{1,63}$'),
  secret_ref text CHECK (secret_ref IS NULL
    OR secret_ref ~ '^[A-Z][A-Z0-9_]{2,127}$'),
  rate_limit_per_hour integer NOT NULL DEFAULT 30
    CHECK (rate_limit_per_hour BETWEEN 1 AND 10000),
  cost_cap_cents_month integer NOT NULL DEFAULT 0
    CHECK (cost_cap_cents_month BETWEEN 0 AND 100000000),
  cost_cap_cents_per_request integer NOT NULL DEFAULT 0
    CHECK (cost_cap_cents_per_request BETWEEN 0 AND 1000000),
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT assistant_settings_provider_gate
    CHECK (NOT provider_enabled
      OR (provider IS NOT NULL AND secret_ref IS NOT NULL
          AND cost_cap_cents_month > 0
          AND cost_cap_cents_per_request > 0))
);

INSERT INTO public.assistant_settings (id)
VALUES (true)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.assistant_usage_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key_hash text NOT NULL CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  goal text NOT NULL DEFAULT 'custom'
    CHECK (goal IN ('weekly', 'barbecue', 'lasagna', 'economical',
                    'cleaning', 'alternatives', 'custom')),
  mode text NOT NULL DEFAULT 'deterministic'
    CHECK (mode IN ('deterministic', 'provider')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS assistant_usage_events_key_created_idx
  ON public.assistant_usage_events (key_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS assistant_usage_events_created_idx
  ON public.assistant_usage_events (created_at DESC);

-- ---------------------------------------------------------------------------
-- Guards: singleton protegido e provedor nunca liga sem provider+secret_ref
-- (defesa em profundidade além do CHECK, com erro nomeado p/ a UI).
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.assistant_guard_settings()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'assistant_settings_singleton:cannot_delete';
  END IF;
  IF NEW.provider_enabled
     AND (NEW.provider IS NULL OR NEW.secret_ref IS NULL) THEN
    RAISE EXCEPTION 'assistant_provider_requires_provider_and_secret_ref';
  END IF;
  IF NEW.provider_enabled
     AND (NEW.cost_cap_cents_month <= 0
          OR NEW.cost_cap_cents_per_request <= 0) THEN
    RAISE EXCEPTION 'assistant_provider_requires_cost_caps';
  END IF;
  IF auth.uid() IS NOT NULL THEN
    NEW.updated_by := auth.uid();
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.assistant_guard_settings()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS assistant_settings_guard
  ON public.assistant_settings;
CREATE TRIGGER assistant_settings_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.assistant_settings
  FOR EACH ROW EXECUTE FUNCTION public.assistant_guard_settings();

-- Auditoria da configuração sem segredo e sem secret_ref: só estado/tetos.
CREATE OR REPLACE FUNCTION public.assistant_audit_settings()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  INSERT INTO public.rbac_audit_log (actor_id, action, entity_type, entity_id, details)
  VALUES (auth.uid(), 'assistant.settings_updated', 'assistant_settings', 'singleton',
          jsonb_build_object(
            'provider_enabled', NEW.provider_enabled,
            'rate_limit_per_hour', NEW.rate_limit_per_hour,
            'cost_cap_cents_month', NEW.cost_cap_cents_month,
            'cost_cap_cents_per_request', NEW.cost_cap_cents_per_request));
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.assistant_audit_settings()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS assistant_settings_audit
  ON public.assistant_settings;
CREATE TRIGGER assistant_settings_audit
  AFTER UPDATE ON public.assistant_settings
  FOR EACH ROW EXECUTE FUNCTION public.assistant_audit_settings();

-- ---------------------------------------------------------------------------
-- Grants mínimos + RLS.
-- ---------------------------------------------------------------------------

REVOKE ALL ON public.assistant_settings FROM PUBLIC, anon;
REVOKE ALL ON public.assistant_usage_events FROM PUBLIC, anon, authenticated;

GRANT SELECT, UPDATE ON public.assistant_settings TO authenticated;
GRANT ALL ON public.assistant_settings TO service_role;
GRANT ALL ON public.assistant_usage_events TO service_role;

ALTER TABLE public.assistant_settings ENABLE ROW LEVEL SECURITY;
-- Sem policy de propósito: usage não tem acesso direto de anon/authenticated.
ALTER TABLE public.assistant_usage_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Assistente: leitura settings.view"
  ON public.assistant_settings;
CREATE POLICY "Assistente: leitura settings.view"
  ON public.assistant_settings FOR SELECT TO authenticated
  USING ((select public.has_permission((select auth.uid()), 'settings.view'))
      OR (select public.has_role((select auth.uid()), 'admin')));

DROP POLICY IF EXISTS "Assistente: editar settings.edit"
  ON public.assistant_settings;
CREATE POLICY "Assistente: editar settings.edit"
  ON public.assistant_settings FOR UPDATE TO authenticated
  USING ((select public.has_permission((select auth.uid()), 'settings.edit'))
      OR (select public.has_role((select auth.uid()), 'admin')))
  WITH CHECK ((select public.has_permission((select auth.uid()), 'settings.edit'))
      OR (select public.has_role((select auth.uid()), 'admin')));

-- ---------------------------------------------------------------------------
-- Quota persistente: janela deslizante de 1 hora por chave (hash do IP).
-- Conta só usos PERMITIDOS; registra o uso ao permitir. Sem PII/texto.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.assistant_consume_quota(
  _key_hash text,
  _limit integer,
  _goal text DEFAULT 'custom',
  _mode text DEFAULT 'deterministic'
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_settings_limit integer;
  v_limit integer;
  v_used integer;
  v_oldest timestamptz;
BEGIN
  IF _key_hash IS NULL OR _key_hash !~ '^[0-9a-f]{64}$'
     OR _limit IS NULL OR _limit < 1 OR _limit > 10000
     OR coalesce(_goal, 'custom') NOT IN ('weekly', 'barbecue', 'lasagna',
          'economical', 'cleaning', 'alternatives', 'custom')
     OR coalesce(_mode, 'deterministic') NOT IN ('deterministic', 'provider') THEN
    RETURN jsonb_build_object('allowed', false, 'error', 'invalid_quota_request');
  END IF;

  SELECT rate_limit_per_hour INTO v_settings_limit
  FROM public.assistant_settings WHERE id = true;
  v_limit := least(_limit, coalesce(v_settings_limit, _limit));

  PERFORM pg_advisory_xact_lock(hashtext('assistant-quota:' || _key_hash));

  -- Retenção oportunista da própria chave (sem cron presumido).
  DELETE FROM public.assistant_usage_events
  WHERE key_hash = _key_hash
    AND created_at < now() - interval '7 days';

  SELECT count(*), min(created_at) INTO v_used, v_oldest
  FROM public.assistant_usage_events
  WHERE key_hash = _key_hash
    AND created_at > now() - interval '1 hour';

  IF v_used >= v_limit THEN
    RETURN jsonb_build_object(
      'allowed', false, 'remaining', 0, 'limit', v_limit,
      'retry_after_seconds', GREATEST(1, ceil(extract(epoch FROM
        (v_oldest + interval '1 hour' - now())))::integer));
  END IF;

  INSERT INTO public.assistant_usage_events (key_hash, goal, mode)
  VALUES (_key_hash, coalesce(_goal, 'custom'), coalesce(_mode, 'deterministic'));

  RETURN jsonb_build_object(
    'allowed', true, 'remaining', v_limit - v_used - 1, 'limit', v_limit,
    'retry_after_seconds', 0);
END $$;

REVOKE ALL ON FUNCTION public.assistant_consume_quota(text, integer, text, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.assistant_consume_quota(text, integer, text, text)
  TO anon, authenticated, service_role;

COMMENT ON TABLE public.assistant_settings IS
  'Fase 34: singleton do assistente. Provedor nasce desligado; secret_ref é só o nome da variável/cofre, nunca a credencial.';
COMMENT ON TABLE public.assistant_usage_events IS
  'Fase 34: uso do assistente só com key_hash (sha256 do IP), goal, mode e created_at. Sem IP, texto ou PII; sem acesso direto de anon/authenticated.';
COMMENT ON FUNCTION public.assistant_consume_quota(text, integer, text, text) IS
  'Fase 34: quota de 1 hora por key_hash (janela deslizante, advisory lock, retenção de 7 dias da chave).';
