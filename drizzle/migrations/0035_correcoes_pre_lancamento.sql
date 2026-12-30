-- 0035 — pacote de correções pré-lançamento (aditiva, idempotente).
--
-- NÃO aplicada por este pacote: aplicar só com autorização separada,
-- backup lógico e homologação (coordenador). Nada aqui ativa cobrança,
-- integração, SaaS multi-empresa ou enforcement que trave as contas
-- atuais: MFA e rotação de senha nascem em `report`.
--
-- Inventário read-only que motivou o desenho (30/12/2026): 1 loja ativa,
-- 210 produtos já com store_id, 0 pedidos, payment_methods_config com 5
-- linhas NULL (3 presenciais ativas, 2 online inativas),
-- payment_provider_configs com 1 linha NULL, demais store_id NULL = 0,
-- 2 platform_admins, 2 admins legados, 0 fatores MFA verificados,
-- pg_cron ausente, 201 produtos sem imagem. O backfill real esperado é
-- só nas configs de pagamento; o restante é fence para o futuro.

-- ---------------------------------------------------------------------------
-- Rollout de segurança (singleton) + flags por conta + checklist de lançamento
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.security_rollout (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  mfa_enforcement text NOT NULL DEFAULT 'report'
    CHECK (mfa_enforcement IN ('off','report','enforce')),
  password_rotation_enforcement text NOT NULL DEFAULT 'report'
    CHECK (password_rotation_enforcement IN ('off','report','enforce')),
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.security_rollout (id) VALUES (true) ON CONFLICT (id) DO NOTHING;
ALTER TABLE public.security_rollout ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.security_rollout FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.security_rollout TO authenticated;
GRANT ALL ON public.security_rollout TO service_role;
DROP POLICY IF EXISTS "security_rollout: leitura autenticada" ON public.security_rollout;
CREATE POLICY "security_rollout: leitura autenticada" ON public.security_rollout
  FOR SELECT TO authenticated USING (true);
DROP POLICY IF EXISTS "security_rollout: plataforma gerencia" ON public.security_rollout;
CREATE POLICY "security_rollout: plataforma gerencia" ON public.security_rollout
  FOR ALL TO authenticated
  USING (public.is_platform_admin())
  WITH CHECK (public.is_platform_admin());
DROP TRIGGER IF EXISTS security_rollout_updated_at ON public.security_rollout;
CREATE TRIGGER security_rollout_updated_at BEFORE UPDATE ON public.security_rollout
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE IF NOT EXISTS public.account_security_flags (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  must_change_password boolean NOT NULL DEFAULT false,
  reason text CHECK (reason IS NULL OR char_length(reason) <= 200),
  flagged_at timestamptz,
  password_changed_at timestamptz,
  mfa_verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.account_security_flags ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.account_security_flags FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.account_security_flags TO authenticated;
GRANT ALL ON public.account_security_flags TO service_role;
DROP POLICY IF EXISTS "account_security_flags: dono lê a própria" ON public.account_security_flags;
CREATE POLICY "account_security_flags: dono lê a própria" ON public.account_security_flags
  FOR SELECT TO authenticated USING (user_id = auth.uid());
DROP POLICY IF EXISTS "account_security_flags: admin/plataforma gerencia" ON public.account_security_flags;
CREATE POLICY "account_security_flags: admin/plataforma gerencia" ON public.account_security_flags
  FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin') OR public.is_platform_admin())
  WITH CHECK (public.has_role(auth.uid(), 'admin') OR public.is_platform_admin());
DROP TRIGGER IF EXISTS account_security_flags_updated_at ON public.account_security_flags;
CREATE TRIGGER account_security_flags_updated_at BEFORE UPDATE ON public.account_security_flags
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- Seed em modo report: marca quem deve trocar a senha (platform admins
-- ativos + admins legados) SEM bloquear login/painel. Idempotente: quem
-- já trocou (flag existente) não é remarcado por reaplicar a migration.
INSERT INTO public.account_security_flags (user_id, must_change_password, reason, flagged_at)
SELECT user_id, true, 'rotacao_senhas_pre_lancamento', now() FROM (
  SELECT user_id FROM public.platform_admins WHERE active
  UNION
  SELECT user_id FROM public.user_roles WHERE role = 'admin'
) admins
ON CONFLICT (user_id) DO NOTHING;

-- Dono registra a própria troca de senha (limpa a flag). Só a própria
-- linha, só com sessão; não concede nenhum outro poder.
CREATE OR REPLACE FUNCTION public.mark_password_changed()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'unauthenticated'; END IF;
  INSERT INTO public.account_security_flags
    (user_id, must_change_password, password_changed_at)
  VALUES (auth.uid(), false, now())
  ON CONFLICT (user_id) DO UPDATE
    SET must_change_password = false, password_changed_at = now();
END $$;
REVOKE ALL ON FUNCTION public.mark_password_changed() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mark_password_changed() TO authenticated, service_role;

CREATE TABLE IF NOT EXISTS public.launch_readiness_items (
  key text PRIMARY KEY CHECK (key ~ '^[a-z0-9_]+$'),
  title text NOT NULL CHECK (char_length(title) BETWEEN 3 AND 200),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','confirmed','blocked')),
  owner text NOT NULL DEFAULT 'proprietario' CHECK (char_length(owner) <= 80),
  evidence_note text CHECK (evidence_note IS NULL OR char_length(evidence_note) <= 1000),
  sort_order integer NOT NULL DEFAULT 0,
  confirmed_at timestamptz,
  confirmed_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.launch_readiness_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.launch_readiness_items FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.launch_readiness_items TO authenticated;
GRANT ALL ON public.launch_readiness_items TO service_role;
DROP POLICY IF EXISTS "launch_readiness_items: admin/plataforma gerencia" ON public.launch_readiness_items;
CREATE POLICY "launch_readiness_items: admin/plataforma gerencia" ON public.launch_readiness_items
  FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin') OR public.is_platform_admin())
  WITH CHECK (public.has_role(auth.uid(), 'admin') OR public.is_platform_admin());
DROP TRIGGER IF EXISTS launch_readiness_items_updated_at ON public.launch_readiness_items;
CREATE TRIGGER launch_readiness_items_updated_at BEFORE UPDATE ON public.launch_readiness_items
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- Checklist bloqueante de lançamento: nasce pending/blocked com a
-- evidência factual conhecida; confirmar exige evidência registrada.
INSERT INTO public.launch_readiness_items (key, title, status, owner, evidence_note, sort_order) VALUES
  ('senhas_mfa', 'Senhas definitivas trocadas e MFA/AAL2 nas contas de acesso total', 'pending', 'proprietario+desenvolvedor', 'Inventário 30/12/2026: 2 platform_admins, 2 admins legados, 0 fatores MFA verificados; flags semeadas em report.', 10),
  ('dominio_hosting_https', 'Domínio, hosting e HTTPS definitivos', 'pending', 'proprietario', 'Publicação/hosting e domínio final ainda não definidos.', 20),
  ('backup_restore', 'Backup lógico com restore provado em descartável', 'pending', 'desenvolvedor', 'Scripts em scripts/backup/; backup de produção com restore provado ainda sem evidência.', 30),
  ('estoque_precos', 'Estoque e preços reais conferidos', 'pending', 'proprietario', '210 produtos ativos; estoque desconhecido com política confirm.', 40),
  ('entrega_regras', 'Regras de entrega/retirada confirmadas (zonas, faixas, taxas, horários)', 'pending', 'proprietario', NULL, 50),
  ('fotos_contatos_cnpj', 'Fotos dos produtos, contatos e CNPJ/dados da loja', 'blocked', 'proprietario', 'Inventário 30/12/2026: 201 de 210 produtos sem imagem.', 60),
  ('funcionarios_acessos', 'Funcionários e acessos (RBAC) revisados', 'pending', 'proprietario', NULL, 70),
  ('juridico_lgpd', 'Termos, privacidade e LGPD validados juridicamente', 'pending', 'proprietario', 'Textos em revisão, versão 2026-12-29.', 80),
  ('aparelho_real', 'Homologação em aparelho real (PWA, impressão/fluxos críticos)', 'pending', 'proprietario+desenvolvedor', NULL, 90),
  ('provedores', 'Provedores de pagamento/integração homologados (se forem ativados)', 'blocked', 'proprietario+desenvolvedor', 'Pagamento online e integrações desativados, sem provedor homologado.', 100),
  ('agendador_recurrencia', 'Agendador externo do cron de recorrência configurado', 'pending', 'desenvolvedor', 'pg_cron ausente; endpoint /api/cron/recorrencia pronto, scheduler externo não configurado.', 110)
ON CONFLICT (key) DO NOTHING;

-- ---------------------------------------------------------------------------
-- AAL2 no banco: gate SOMENTE em enforce, só para a própria sessão
-- autenticada. service_role, SQL direto/migration (auth.uid() NULL) e
-- consulta sobre terceiro (_user_id <> auth.uid(), ex.: assignee/ator)
-- são preservados. Em report/off nada muda para as contas atuais.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_aal2()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce(auth.jwt() ->> 'aal', '') = 'aal2'
$$;
REVOKE ALL ON FUNCTION public.is_aal2() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_aal2() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.mfa_enforcement_allows(_user_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE
    WHEN auth.uid() IS NULL THEN true
    WHEN _user_id IS DISTINCT FROM auth.uid() THEN true
    WHEN coalesce(auth.jwt() ->> 'role', '') = 'service_role' THEN true
    WHEN current_user = 'service_role' THEN true
    WHEN coalesce((SELECT mfa_enforcement FROM public.security_rollout WHERE id), 'report') <> 'enforce' THEN true
    ELSE public.is_aal2()
  END
$$;
REVOKE ALL ON FUNCTION public.mfa_enforcement_allows(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mfa_enforcement_allows(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.has_role(_user_id uuid, _role public.app_role)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.mfa_enforcement_allows(_user_id)
     AND EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = _user_id AND role = _role)
$$;
REVOKE EXECUTE ON FUNCTION public.has_role(uuid, public.app_role) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.has_role(uuid, public.app_role) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.has_permission(_user_id uuid, _permission text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.mfa_enforcement_allows(_user_id)
     AND _user_id IS NOT NULL
     AND _permission ~ '^[a-z_]+\.[a-z]+$'
     AND EXISTS (
       SELECT 1
       FROM public.employee_access ea
       JOIN public.rbac_role_permissions rp ON rp.role_id = ea.role_id
       JOIN public.rbac_permissions p ON p.id = rp.permission_id
       WHERE ea.user_id = _user_id
         AND ea.status = 'active'
         AND p.resource = split_part(_permission, '.', 1)
         AND p.action = split_part(_permission, '.', 2)
     )
$$;
REVOKE EXECUTE ON FUNCTION public.has_permission(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.has_permission(uuid, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.is_platform_admin(_user_id uuid DEFAULT auth.uid())
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.mfa_enforcement_allows(_user_id)
     AND _user_id IS NOT NULL AND public.can_inspect_user(_user_id) AND EXISTS (
       SELECT 1 FROM public.platform_admins WHERE user_id = _user_id AND active)
$$;
REVOKE EXECUTE ON FUNCTION public.is_platform_admin(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_platform_admin(uuid) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- SaaS Etapa 1a (expand, sem contract): backfill store_id NULL -> loja
-- única ativa nas 19 tabelas comerciais com a coluna. Sem NOT NULL, sem
-- FK nova, sem policy destrutiva. Pré-voo falha fechado:
--   * mais de 1 loja ativa -> aborta (0 lojas: pula backfill/carimbo de
--     dados, para a cadeia em descartável sem loja não quebrar);
--   * colisões de unicidade que o backfill criaria;
--   * promoção ativa/integração NULL que o guard de feature da 0032
--     recusaria ao carimbar (sem assinatura/feature vigente).
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_count integer;
  v_store uuid;
BEGIN
  SELECT count(*) INTO v_count FROM public.stores WHERE active;
  IF v_count > 1 THEN
    RAISE EXCEPTION 'preflight_0035: % lojas ativas; Etapa 1a exige exatamente 1', v_count;
  END IF;
  IF v_count = 0 THEN
    RAISE NOTICE 'preflight_0035: nenhuma loja ativa; backfill pulado';
    RETURN;
  END IF;
  SELECT id INTO v_store FROM public.stores WHERE active;

  IF EXISTS (SELECT 1 FROM public.payment_methods_config n
             JOIN public.payment_methods_config s
               ON s.store_id = v_store AND s.method = n.method
             WHERE n.store_id IS NULL) THEN
    RAISE EXCEPTION 'preflight_0035: colisão payment_methods_config (método já existe para a loja)';
  END IF;
  IF EXISTS (SELECT 1 FROM public.payment_provider_configs WHERE store_id IS NULL)
     AND EXISTS (SELECT 1 FROM public.payment_provider_configs WHERE store_id = v_store) THEN
    RAISE EXCEPTION 'preflight_0035: colisão payment_provider_configs (já existe config da loja)';
  END IF;
  IF EXISTS (SELECT 1 FROM public.products n JOIN public.products s
               ON s.store_id = v_store AND s.sku = n.sku
             WHERE n.store_id IS NULL AND n.sku IS NOT NULL) THEN
    RAISE EXCEPTION 'preflight_0035: colisão products.sku';
  END IF;
  IF EXISTS (SELECT 1 FROM public.product_variants n JOIN public.product_variants s
               ON s.store_id = v_store AND s.sku = n.sku
             WHERE n.store_id IS NULL AND n.sku IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.product_variants n JOIN public.product_variants s
               ON s.store_id = v_store AND s.ean = n.ean
             WHERE n.store_id IS NULL AND n.ean IS NOT NULL) THEN
    RAISE EXCEPTION 'preflight_0035: colisão product_variants sku/ean';
  END IF;
  IF EXISTS (SELECT 1 FROM public.promotions n JOIN public.promotions s
               ON s.store_id = v_store AND s.coupon_code = n.coupon_code
               AND s.status <> 'ended'
             WHERE n.store_id IS NULL AND n.coupon_code IS NOT NULL AND n.status <> 'ended') THEN
    RAISE EXCEPTION 'preflight_0035: colisão promotions.coupon_code';
  END IF;
  IF EXISTS (SELECT 1 FROM public.promotions WHERE store_id IS NULL AND status = 'active')
     AND NOT public.tenant_feature_enabled(v_store, 'promocoes_cupons') THEN
    RAISE EXCEPTION 'preflight_0035: promoção ativa global seria recusada pelo guard de feature da 0032 ao carimbar; resolva assinatura/feature ou pause antes';
  END IF;
  IF EXISTS (SELECT 1 FROM public.integration_connections WHERE store_id IS NULL)
     AND NOT public.tenant_feature_enabled(v_store, 'integracoes_erp') THEN
    RAISE EXCEPTION 'preflight_0035: integração global seria recusada pelo guard de feature da 0032 ao carimbar; resolva assinatura/feature antes';
  END IF;

    UPDATE public.abandoned_carts SET store_id = v_store WHERE store_id IS NULL;
    UPDATE public.categories SET store_id = v_store WHERE store_id IS NULL;
    UPDATE public.couriers SET store_id = v_store WHERE store_id IS NULL;
    UPDATE public.integration_connections SET store_id = v_store WHERE store_id IS NULL;
    UPDATE public.inventory_balances SET store_id = v_store WHERE store_id IS NULL;
    UPDATE public.inventory_counts SET store_id = v_store WHERE store_id IS NULL;
    UPDATE public.media_assets SET store_id = v_store WHERE store_id IS NULL;
    UPDATE public.orders SET store_id = v_store WHERE store_id IS NULL;
    UPDATE public.payment_methods_config SET store_id = v_store WHERE store_id IS NULL;
    UPDATE public.payment_provider_configs SET store_id = v_store WHERE store_id IS NULL;
    UPDATE public.payment_transactions SET store_id = v_store WHERE store_id IS NULL;
    UPDATE public.product_variants SET store_id = v_store WHERE store_id IS NULL;
    UPDATE public.products SET store_id = v_store WHERE store_id IS NULL;
    UPDATE public.promotion_banners SET store_id = v_store WHERE store_id IS NULL;
    UPDATE public.promotion_showcases SET store_id = v_store WHERE store_id IS NULL;
    UPDATE public.promotions SET store_id = v_store WHERE store_id IS NULL;
    UPDATE public.reconciliation_entries SET store_id = v_store WHERE store_id IS NULL;
    UPDATE public.stock_lots SET store_id = v_store WHERE store_id IS NULL;
    UPDATE public.stock_movements SET store_id = v_store WHERE store_id IS NULL;
END $$;

-- Índices store_id faltantes (os demais já existem desde 0008-0015).
CREATE INDEX IF NOT EXISTS abandoned_carts_store_id_idx ON public.abandoned_carts (store_id);
CREATE INDEX IF NOT EXISTS couriers_store_id_idx ON public.couriers (store_id);
CREATE INDEX IF NOT EXISTS inventory_counts_store_id_idx ON public.inventory_counts (store_id);
CREATE INDEX IF NOT EXISTS media_assets_store_id_idx ON public.media_assets (store_id);
CREATE INDEX IF NOT EXISTS payment_transactions_store_id_idx ON public.payment_transactions (store_id);
CREATE INDEX IF NOT EXISTS reconciliation_entries_store_id_idx ON public.reconciliation_entries (store_id);
CREATE INDEX IF NOT EXISTS stock_lots_store_id_idx ON public.stock_lots (store_id);
CREATE INDEX IF NOT EXISTS stock_movements_store_id_idx ON public.stock_movements (store_id);

-- Carimbo/fence da loja única. Nome zz_* de propósito: roda DEPOIS dos
-- guards de limite/feature/cross-store da 0032 (ordem alfabética de
-- triggers BEFORE), preservando o comportamento atual deles — em
-- especial promoção/integração NULL sem assinatura SaaS não quebra na
-- criação; a linha nasce carimbada para a loja única.
--   NULL + exatamente 1 ativa -> carimba; NULL + !=1 ativa -> recusa;
--   store_id diferente da única ativa -> recusa; explícito com !=1
--   ativa -> preservado (etapa multi-loja futura decide).
CREATE OR REPLACE FUNCTION public.stamp_single_store()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_count integer;
  v_store uuid;
  v_new_store uuid := NULLIF(to_jsonb(NEW) ->> 'store_id', '')::uuid;
BEGIN
  SELECT count(*) INTO v_count FROM public.stores WHERE active;
  IF v_count = 1 THEN
    SELECT id INTO v_store FROM public.stores WHERE active;
    IF v_new_store IS NULL THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object('store_id', v_store));
    ELSIF v_new_store <> v_store THEN
      RAISE EXCEPTION 'single_store_fence: store_id diferente da loja única ativa';
    END IF;
  ELSIF v_new_store IS NULL THEN
    RAISE EXCEPTION 'single_store_fence: sem exatamente 1 loja ativa para carimbar store_id';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.stamp_single_store() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.stamp_single_store() TO service_role;

DROP TRIGGER IF EXISTS zz_single_store_stamp ON public.abandoned_carts;
CREATE TRIGGER zz_single_store_stamp
  BEFORE INSERT OR UPDATE OF store_id ON public.abandoned_carts
  FOR EACH ROW EXECUTE FUNCTION public.stamp_single_store();
DROP TRIGGER IF EXISTS zz_single_store_stamp ON public.categories;
CREATE TRIGGER zz_single_store_stamp
  BEFORE INSERT OR UPDATE OF store_id ON public.categories
  FOR EACH ROW EXECUTE FUNCTION public.stamp_single_store();
DROP TRIGGER IF EXISTS zz_single_store_stamp ON public.couriers;
CREATE TRIGGER zz_single_store_stamp
  BEFORE INSERT OR UPDATE OF store_id ON public.couriers
  FOR EACH ROW EXECUTE FUNCTION public.stamp_single_store();
DROP TRIGGER IF EXISTS zz_single_store_stamp ON public.integration_connections;
CREATE TRIGGER zz_single_store_stamp
  BEFORE INSERT OR UPDATE OF store_id ON public.integration_connections
  FOR EACH ROW EXECUTE FUNCTION public.stamp_single_store();
DROP TRIGGER IF EXISTS zz_single_store_stamp ON public.inventory_balances;
CREATE TRIGGER zz_single_store_stamp
  BEFORE INSERT OR UPDATE OF store_id ON public.inventory_balances
  FOR EACH ROW EXECUTE FUNCTION public.stamp_single_store();
DROP TRIGGER IF EXISTS zz_single_store_stamp ON public.inventory_counts;
CREATE TRIGGER zz_single_store_stamp
  BEFORE INSERT OR UPDATE OF store_id ON public.inventory_counts
  FOR EACH ROW EXECUTE FUNCTION public.stamp_single_store();
DROP TRIGGER IF EXISTS zz_single_store_stamp ON public.media_assets;
CREATE TRIGGER zz_single_store_stamp
  BEFORE INSERT OR UPDATE OF store_id ON public.media_assets
  FOR EACH ROW EXECUTE FUNCTION public.stamp_single_store();
DROP TRIGGER IF EXISTS zz_single_store_stamp ON public.orders;
CREATE TRIGGER zz_single_store_stamp
  BEFORE INSERT OR UPDATE OF store_id ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.stamp_single_store();
DROP TRIGGER IF EXISTS zz_single_store_stamp ON public.payment_methods_config;
CREATE TRIGGER zz_single_store_stamp
  BEFORE INSERT OR UPDATE OF store_id ON public.payment_methods_config
  FOR EACH ROW EXECUTE FUNCTION public.stamp_single_store();
DROP TRIGGER IF EXISTS zz_single_store_stamp ON public.payment_provider_configs;
CREATE TRIGGER zz_single_store_stamp
  BEFORE INSERT OR UPDATE OF store_id ON public.payment_provider_configs
  FOR EACH ROW EXECUTE FUNCTION public.stamp_single_store();
DROP TRIGGER IF EXISTS zz_single_store_stamp ON public.payment_transactions;
CREATE TRIGGER zz_single_store_stamp
  BEFORE INSERT OR UPDATE OF store_id ON public.payment_transactions
  FOR EACH ROW EXECUTE FUNCTION public.stamp_single_store();
DROP TRIGGER IF EXISTS zz_single_store_stamp ON public.product_variants;
CREATE TRIGGER zz_single_store_stamp
  BEFORE INSERT OR UPDATE OF store_id ON public.product_variants
  FOR EACH ROW EXECUTE FUNCTION public.stamp_single_store();
DROP TRIGGER IF EXISTS zz_single_store_stamp ON public.products;
CREATE TRIGGER zz_single_store_stamp
  BEFORE INSERT OR UPDATE OF store_id ON public.products
  FOR EACH ROW EXECUTE FUNCTION public.stamp_single_store();
DROP TRIGGER IF EXISTS zz_single_store_stamp ON public.promotion_banners;
CREATE TRIGGER zz_single_store_stamp
  BEFORE INSERT OR UPDATE OF store_id ON public.promotion_banners
  FOR EACH ROW EXECUTE FUNCTION public.stamp_single_store();
DROP TRIGGER IF EXISTS zz_single_store_stamp ON public.promotion_showcases;
CREATE TRIGGER zz_single_store_stamp
  BEFORE INSERT OR UPDATE OF store_id ON public.promotion_showcases
  FOR EACH ROW EXECUTE FUNCTION public.stamp_single_store();
DROP TRIGGER IF EXISTS zz_single_store_stamp ON public.promotions;
CREATE TRIGGER zz_single_store_stamp
  BEFORE INSERT OR UPDATE OF store_id ON public.promotions
  FOR EACH ROW EXECUTE FUNCTION public.stamp_single_store();
DROP TRIGGER IF EXISTS zz_single_store_stamp ON public.reconciliation_entries;
CREATE TRIGGER zz_single_store_stamp
  BEFORE INSERT OR UPDATE OF store_id ON public.reconciliation_entries
  FOR EACH ROW EXECUTE FUNCTION public.stamp_single_store();
DROP TRIGGER IF EXISTS zz_single_store_stamp ON public.stock_lots;
CREATE TRIGGER zz_single_store_stamp
  BEFORE INSERT OR UPDATE OF store_id ON public.stock_lots
  FOR EACH ROW EXECUTE FUNCTION public.stamp_single_store();
DROP TRIGGER IF EXISTS zz_single_store_stamp ON public.stock_movements;
CREATE TRIGGER zz_single_store_stamp
  BEFORE INSERT OR UPDATE OF store_id ON public.stock_movements
  FOR EACH ROW EXECUTE FUNCTION public.stamp_single_store();

COMMENT ON TABLE public.security_rollout IS
  '0035: rollout MFA/rotação de senha (off|report|enforce), nasce report — não trava contas atuais.';
COMMENT ON TABLE public.account_security_flags IS
  '0035: flags por conta (must_change_password etc.); dono lê a própria, admin/plataforma gerencia.';
COMMENT ON TABLE public.launch_readiness_items IS
  '0035: checklist bloqueante de lançamento (pending|confirmed|blocked, dono, evidência).';
