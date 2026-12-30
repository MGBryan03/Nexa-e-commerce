-- 0038 — Fases 26–29 (auditoria comercial): preferências/metas do
-- painel do proprietário, editor visual versionado da loja e
-- histórico de preços do cadastro rápido.
--
-- NÃO aplicada por este pacote: aplicar só com autorização separada,
-- backup lógico com restore provado e homologação (coordenador),
-- depois da 0037 (usa assert_fase24_permission). Aditiva/idempotente;
-- não ativa cobrança, integração nem SaaS. Sem versão publicada, a
-- vitrine segue no padrão Mercado Matos (vermelho/logo oficiais).

-- ---------------------------------------------------------------------------
-- 1) Fase 26: ordem/escolha de indicadores + metas dia/mês por usuário.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.admin_dashboard_preferences (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  indicator_order jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(indicator_order) = 'array'
           AND jsonb_array_length(indicator_order) <= 32),
  hidden_indicators jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(hidden_indicators) = 'array'
           AND jsonb_array_length(hidden_indicators) <= 32),
  daily_goal_cents bigint CHECK (daily_goal_cents IS NULL OR daily_goal_cents > 0),
  monthly_goal_cents bigint CHECK (monthly_goal_cents IS NULL OR monthly_goal_cents > 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON public.admin_dashboard_preferences FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.admin_dashboard_preferences TO authenticated;
GRANT ALL ON public.admin_dashboard_preferences TO service_role;
ALTER TABLE public.admin_dashboard_preferences ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Preferências do painel: só o dono"
  ON public.admin_dashboard_preferences;
CREATE POLICY "Preferências do painel: só o dono"
  ON public.admin_dashboard_preferences FOR ALL TO authenticated
  USING (user_id = (select auth.uid())
         AND ((select public.has_role((select auth.uid()), 'admin'))
              OR (select public.has_permission((select auth.uid()), 'dashboard.view'))))
  WITH CHECK (user_id = (select auth.uid())
         AND ((select public.has_role((select auth.uid()), 'admin'))
              OR (select public.has_permission((select auth.uid()), 'dashboard.view'))));

CREATE OR REPLACE FUNCTION public.get_dashboard_preferences()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_row public.admin_dashboard_preferences;
BEGIN
  PERFORM public.assert_fase24_permission('dashboard.view');
  SELECT * INTO v_row FROM public.admin_dashboard_preferences
  WHERE user_id = auth.uid();
  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'order', '[]'::jsonb, 'hidden', '[]'::jsonb,
      'daily_goal_cents', NULL, 'monthly_goal_cents', NULL,
      'persisted', false);
  END IF;
  RETURN jsonb_build_object(
    'order', v_row.indicator_order, 'hidden', v_row.hidden_indicators,
    'daily_goal_cents', v_row.daily_goal_cents,
    'monthly_goal_cents', v_row.monthly_goal_cents,
    'persisted', true, 'updated_at', v_row.updated_at);
END $$;
REVOKE ALL ON FUNCTION public.get_dashboard_preferences() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_dashboard_preferences()
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.save_dashboard_preferences(
  _order jsonb, _hidden jsonb,
  _daily_goal_cents bigint DEFAULT NULL,
  _monthly_goal_cents bigint DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  PERFORM public.assert_fase24_permission('dashboard.view');
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'forbidden'; END IF;
  IF jsonb_typeof(coalesce(_order, '[]'::jsonb)) <> 'array'
     OR jsonb_typeof(coalesce(_hidden, '[]'::jsonb)) <> 'array'
     OR jsonb_array_length(coalesce(_order, '[]'::jsonb)) > 32
     OR jsonb_array_length(coalesce(_hidden, '[]'::jsonb)) > 32 THEN
    RAISE EXCEPTION 'dashboard_preferences_invalid';
  END IF;
  IF (_daily_goal_cents IS NOT NULL AND _daily_goal_cents <= 0)
     OR (_monthly_goal_cents IS NOT NULL AND _monthly_goal_cents <= 0) THEN
    RAISE EXCEPTION 'dashboard_preferences_invalid: meta deve ser positiva';
  END IF;
  INSERT INTO public.admin_dashboard_preferences (
    user_id, indicator_order, hidden_indicators,
    daily_goal_cents, monthly_goal_cents, updated_at)
  VALUES (auth.uid(), coalesce(_order, '[]'::jsonb),
          coalesce(_hidden, '[]'::jsonb),
          _daily_goal_cents, _monthly_goal_cents, now())
  ON CONFLICT (user_id) DO UPDATE SET
    indicator_order = EXCLUDED.indicator_order,
    hidden_indicators = EXCLUDED.hidden_indicators,
    daily_goal_cents = EXCLUDED.daily_goal_cents,
    monthly_goal_cents = EXCLUDED.monthly_goal_cents,
    updated_at = now();
  RETURN public.get_dashboard_preferences();
END $$;
REVOKE ALL ON FUNCTION public.save_dashboard_preferences(jsonb, jsonb, bigint, bigint)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_dashboard_preferences(jsonb, jsonb, bigint, bigint)
  TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2) Fase 27: editor visual versionado (rascunho/agendada/publicada/
--    arquivada). Config é jsonb validado no servidor da aplicação
--    (normalizeStorefrontConfig); aqui só forma/tamanho/estado.
--    Publicar/restaurar cria versão nova — histórico nunca é apagado.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.storefront_editor_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid REFERENCES public.stores(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version > 0),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'scheduled', 'published', 'archived')),
  config jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(config) = 'object'
           AND octet_length(config::text) <= 65536),
  note text CHECK (note IS NULL OR char_length(note) <= 300),
  publish_at timestamptz,
  published_at timestamptz,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT storefront_editor_scheduled_needs_date
    CHECK (status <> 'scheduled' OR publish_at IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS storefront_editor_versions_store_version
  ON public.storefront_editor_versions (coalesce(store_id::text, ''), version);
CREATE INDEX IF NOT EXISTS storefront_editor_versions_status_idx
  ON public.storefront_editor_versions (status, publish_at, published_at DESC);
REVOKE ALL ON public.storefront_editor_versions FROM PUBLIC, anon;
GRANT SELECT ON public.storefront_editor_versions TO authenticated;
GRANT ALL ON public.storefront_editor_versions TO service_role;
ALTER TABLE public.storefront_editor_versions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Editor da loja: quem vê configurações lê versões"
  ON public.storefront_editor_versions;
CREATE POLICY "Editor da loja: quem vê configurações lê versões"
  ON public.storefront_editor_versions FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin'))
         OR (select public.has_permission((select auth.uid()), 'settings.view')));

-- Loja única: store_id nulo resolve para a única loja ativa; com mais
-- de uma ativa (SaaS não ativado) exige o id explícito — nunca chuta.
CREATE OR REPLACE FUNCTION public.resolve_editor_store(_store_id uuid)
RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_id uuid;
BEGIN
  IF _store_id IS NOT NULL THEN
    SELECT id INTO v_id FROM public.stores WHERE id = _store_id;
    IF v_id IS NULL THEN RAISE EXCEPTION 'store_not_found'; END IF;
    RETURN v_id;
  END IF;
  IF (SELECT count(*) FROM public.stores WHERE active) <> 1 THEN
    RAISE EXCEPTION 'store_ambiguous: informe a loja';
  END IF;
  SELECT id INTO v_id FROM public.stores WHERE active;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.resolve_editor_store(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_editor_store(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.storefront_editor_list(_store_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_store uuid;
BEGIN
  PERFORM public.assert_fase24_permission('settings.view');
  v_store := public.resolve_editor_store(_store_id);
  RETURN coalesce((
    SELECT jsonb_agg(to_jsonb(v) ORDER BY v.version DESC)
    FROM (
      SELECT id, store_id, version, status, config, note,
             publish_at, published_at, created_by, created_at, updated_at
      FROM public.storefront_editor_versions
      WHERE store_id = v_store
      ORDER BY version DESC LIMIT 100
    ) v), '[]'::jsonb);
END $$;
REVOKE ALL ON FUNCTION public.storefront_editor_list(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.storefront_editor_list(uuid)
  TO authenticated, service_role;

-- Salva rascunho/agendamento/publicação como versão nova (nunca edita
-- versão antiga: restaurar = publicar cópia da anterior).
CREATE OR REPLACE FUNCTION public.storefront_editor_save(
  _config jsonb,
  _status text DEFAULT 'draft',
  _publish_at timestamptz DEFAULT NULL,
  _note text DEFAULT NULL,
  _store_id uuid DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE
  v_store uuid;
  v_version integer;
  v_row public.storefront_editor_versions;
BEGIN
  PERFORM public.assert_fase24_permission('settings.edit');
  IF _status NOT IN ('draft', 'scheduled', 'published') THEN
    RAISE EXCEPTION 'storefront_editor_invalid: estado inválido';
  END IF;
  IF jsonb_typeof(coalesce(_config, '{}'::jsonb)) <> 'object'
     OR octet_length(coalesce(_config, '{}'::jsonb)::text) > 65536 THEN
    RAISE EXCEPTION 'storefront_editor_invalid: configuração inválida';
  END IF;
  IF _status = 'scheduled' AND (_publish_at IS NULL OR _publish_at <= now()) THEN
    RAISE EXCEPTION 'storefront_editor_invalid: agendamento precisa ser no futuro';
  END IF;
  IF char_length(coalesce(_note, '')) > 300 THEN
    RAISE EXCEPTION 'storefront_editor_invalid: observação muito longa';
  END IF;
  v_store := public.resolve_editor_store(_store_id);
  PERFORM pg_advisory_xact_lock(hashtext('storefront-editor:' || v_store::text));
  SELECT coalesce(max(version), 0) + 1 INTO v_version
  FROM public.storefront_editor_versions WHERE store_id = v_store;
  INSERT INTO public.storefront_editor_versions (
    store_id, version, status, config, note, publish_at,
    published_at, created_by)
  VALUES (
    v_store, v_version, _status, coalesce(_config, '{}'::jsonb),
    nullif(btrim(coalesce(_note, '')), ''),
    CASE WHEN _status = 'scheduled' THEN _publish_at ELSE NULL END,
    CASE WHEN _status = 'published' THEN now() ELSE NULL END,
    auth.uid())
  RETURNING * INTO v_row;
  RETURN to_jsonb(v_row);
END $$;
REVOKE ALL ON FUNCTION public.storefront_editor_save(jsonb, text, timestamptz, text, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.storefront_editor_save(jsonb, text, timestamptz, text, uuid)
  TO authenticated, service_role;

-- Restaurar: publica cópia da versão escolhida como versão nova.
CREATE OR REPLACE FUNCTION public.storefront_editor_restore(
  _version_id uuid,
  _store_id uuid DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_source public.storefront_editor_versions;
BEGIN
  PERFORM public.assert_fase24_permission('settings.edit');
  SELECT * INTO v_source FROM public.storefront_editor_versions
  WHERE id = _version_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'storefront_version_not_found'; END IF;
  RETURN public.storefront_editor_save(
    v_source.config, 'published', NULL,
    'Restaurada da versão ' || v_source.version::text,
    coalesce(_store_id, v_source.store_id));
END $$;
REVOKE ALL ON FUNCTION public.storefront_editor_restore(uuid, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.storefront_editor_restore(uuid, uuid)
  TO authenticated, service_role;

-- Vitrine pública: só a versão vigente (publicada ou agendada vencida,
-- a mais recente). Rascunho/arquivada/futura nunca vazam; sem versão,
-- null e a loja usa o padrão Mercado Matos.
CREATE OR REPLACE FUNCTION public.storefront_published_config(_store_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE v_store uuid; v_row public.storefront_editor_versions;
BEGIN
  BEGIN
    v_store := public.resolve_editor_store(_store_id);
  EXCEPTION WHEN OTHERS THEN
    RETURN NULL;
  END;
  SELECT * INTO v_row FROM public.storefront_editor_versions
  WHERE store_id = v_store
    AND (status = 'published'
         OR (status = 'scheduled' AND publish_at <= now()))
  ORDER BY coalesce(publish_at, published_at, created_at) DESC, version DESC
  LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN jsonb_build_object(
    'version', v_row.version, 'status', v_row.status,
    'config', v_row.config,
    'effective_at', coalesce(v_row.publish_at, v_row.published_at, v_row.created_at));
END $$;
REVOKE ALL ON FUNCTION public.storefront_published_config(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.storefront_published_config(uuid)
  TO anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3) Fase 28: histórico de preços (produto e variação). Trigger grava
--    toda mudança real de preço/preço-por-kg; leitura só do painel.
--    Histórico começa na aplicação desta migration — nada é retroativo
--    inventado.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.product_price_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id text NOT NULL,
  variant_id text,
  old_price_cents bigint CHECK (old_price_cents IS NULL OR old_price_cents >= 0),
  new_price_cents bigint NOT NULL CHECK (new_price_cents >= 0),
  old_price_per_kg_cents bigint
    CHECK (old_price_per_kg_cents IS NULL OR old_price_per_kg_cents >= 0),
  new_price_per_kg_cents bigint
    CHECK (new_price_per_kg_cents IS NULL OR new_price_per_kg_cents >= 0),
  source text NOT NULL DEFAULT 'painel'
    CHECK (char_length(source) BETWEEN 1 AND 60),
  changed_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS product_price_history_product_idx
  ON public.product_price_history (product_id, changed_at DESC);
REVOKE ALL ON public.product_price_history FROM PUBLIC, anon;
GRANT SELECT ON public.product_price_history TO authenticated;
GRANT ALL ON public.product_price_history TO service_role;
ALTER TABLE public.product_price_history ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Histórico de preços: quem vê produtos lê"
  ON public.product_price_history;
CREATE POLICY "Histórico de preços: quem vê produtos lê"
  ON public.product_price_history FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin'))
         OR (select public.has_permission((select auth.uid()), 'products.view')));

CREATE OR REPLACE FUNCTION public.record_product_price_change()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  IF TG_TABLE_NAME = 'products' THEN
    IF OLD.price IS DISTINCT FROM NEW.price
       OR OLD.price_per_kg IS DISTINCT FROM NEW.price_per_kg THEN
      INSERT INTO public.product_price_history (
        product_id, variant_id, old_price_cents, new_price_cents,
        old_price_per_kg_cents, new_price_per_kg_cents, changed_by)
      VALUES (
        NEW.id, NULL,
        round(coalesce(OLD.price, 0) * 100)::bigint,
        round(coalesce(NEW.price, 0) * 100)::bigint,
        CASE WHEN OLD.price_per_kg IS NULL THEN NULL
             ELSE round(OLD.price_per_kg * 100)::bigint END,
        CASE WHEN NEW.price_per_kg IS NULL THEN NULL
             ELSE round(NEW.price_per_kg * 100)::bigint END,
        auth.uid());
    END IF;
  ELSE
    IF OLD.price IS DISTINCT FROM NEW.price THEN
      INSERT INTO public.product_price_history (
        product_id, variant_id, old_price_cents, new_price_cents, changed_by)
      VALUES (
        NEW.product_id, NEW.id,
        round(coalesce(OLD.price, 0) * 100)::bigint,
        round(coalesce(NEW.price, 0) * 100)::bigint,
        auth.uid());
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.record_product_price_change()
  FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS products_price_history ON public.products;
CREATE TRIGGER products_price_history
  AFTER UPDATE OF price, price_per_kg ON public.products
  FOR EACH ROW EXECUTE FUNCTION public.record_product_price_change();
DROP TRIGGER IF EXISTS product_variants_price_history ON public.product_variants;
CREATE TRIGGER product_variants_price_history
  AFTER UPDATE OF price ON public.product_variants
  FOR EACH ROW EXECUTE FUNCTION public.record_product_price_change();

CREATE OR REPLACE FUNCTION public.product_price_history_list(
  _product_id text,
  _limit integer DEFAULT 50
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
BEGIN
  PERFORM public.assert_fase24_permission('products.view');
  RETURN coalesce((
    SELECT jsonb_agg(to_jsonb(h) ORDER BY h.changed_at DESC)
    FROM (
      SELECT id, product_id, variant_id, old_price_cents, new_price_cents,
             old_price_per_kg_cents, new_price_per_kg_cents,
             source, changed_at
      FROM public.product_price_history
      WHERE product_id = _product_id
      ORDER BY changed_at DESC
      LIMIT least(greatest(coalesce(_limit, 50), 1), 200)
    ) h), '[]'::jsonb);
END $$;
REVOKE ALL ON FUNCTION public.product_price_history_list(text, integer)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.product_price_history_list(text, integer)
  TO authenticated, service_role;
