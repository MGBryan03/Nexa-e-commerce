-- Ajuste de produto (29/12/2026): NÃO é white-label multi-empresa.
-- Este deploy é o site/catálogo de compras de um único mercado
-- (Mercado Matos). `stores`/`platform_admins`/`store_members` ficam como
-- estrutura interna já aplicada (sem apagar dados/migrations); não há UI
-- de várias empresas. Vender outro e-commerce = copiar o código e adaptar
-- nome/logo/cores/banco no deploy do outro mercado.
--
-- Acessos totais e iguais:
--   miguel2002.oliveira@outlook.com  -> desenvolvedor (acesso a tudo)
--   mercadomatos.adm@gmail.com       -> proprietário/super admin (tudo)
-- Ambos: user_roles admin (legado), RBAC com todas as permissões,
-- platform_admins ativo e store_members proprietário da loja única.
-- Idempotente; conta ausente é ignorada (criar conta é ato fora daqui).

-- Cargo desenvolvedor com todas as permissões (mesmo alcance do proprietário).
INSERT INTO public.rbac_roles (slug, name, description, is_system)
VALUES ('desenvolvedor', 'Desenvolvedor', 'Desenvolvedor do sistema: acesso total, igual ao proprietário.', true)
ON CONFLICT (slug) DO UPDATE
  SET name = EXCLUDED.name, description = EXCLUDED.description, is_system = true;

INSERT INTO public.rbac_role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM public.rbac_roles r
CROSS JOIN public.rbac_permissions p
WHERE r.slug IN ('desenvolvedor', 'proprietario')
ON CONFLICT DO NOTHING;

DO $$
DECLARE
  v_store_id uuid;
  v_user record;
BEGIN
  SELECT id INTO v_store_id FROM public.stores WHERE slug = 'mercado-matos';
  IF v_store_id IS NULL THEN
    -- Cópia nova: a loja herdada da Fase 17 ainda tem o slug interno antigo.
    UPDATE public.stores
       SET slug = 'mercado-matos', name = 'Mercado Matos'
     WHERE slug = 'nexxa-ecommerce'
    RETURNING id INTO v_store_id;
  END IF;
  IF v_store_id IS NULL THEN
    INSERT INTO public.stores (slug, name, active)
    VALUES ('mercado-matos', 'Mercado Matos', true)
    RETURNING id INTO v_store_id;
  END IF;

  -- Identidade oficial no registro da loja única.
  UPDATE public.stores
     SET name = 'Mercado Matos', primary_color = '#e00202', active = true
   WHERE id = v_store_id;

  FOR v_user IN
    SELECT u.id, lower(u.email) AS email,
           CASE lower(u.email)
             WHEN 'miguel2002.oliveira@outlook.com' THEN 'desenvolvedor'
             ELSE 'proprietario'
           END AS role_slug,
           CASE lower(u.email)
             WHEN 'miguel2002.oliveira@outlook.com' THEN 'Miguel (desenvolvedor)'
             ELSE 'Mercado Matos (proprietário)'
           END AS display_name
      FROM auth.users u
     WHERE lower(u.email) IN (
       'miguel2002.oliveira@outlook.com',
       'mercadomatos.adm@gmail.com'
     )
  LOOP
    INSERT INTO public.user_roles (user_id, role)
    VALUES (v_user.id, 'admin')
    ON CONFLICT DO NOTHING;

    INSERT INTO public.platform_admins (user_id, active)
    VALUES (v_user.id, true)
    ON CONFLICT (user_id) DO UPDATE SET active = true;

    INSERT INTO public.store_members (store_id, user_id, role, active)
    VALUES (v_store_id, v_user.id, 'proprietario', true)
    ON CONFLICT (store_id, user_id)
      DO UPDATE SET role = 'proprietario', active = true;

    INSERT INTO public.employee_access (user_id, email, display_name, role_id, status)
    SELECT v_user.id, v_user.email, v_user.display_name, r.id, 'active'
      FROM public.rbac_roles r
     WHERE r.slug = v_user.role_slug
    ON CONFLICT (user_id) DO UPDATE
      SET email = EXCLUDED.email,
          display_name = EXCLUDED.display_name,
          role_id = EXCLUDED.role_id,
          status = 'active';
  END LOOP;
END $$;

COMMENT ON TABLE public.stores IS
  'Loja única deste deploy (Mercado Matos). Estrutura interna herdada; não é white-label multi-empresa. Outro mercado = cópia do código em deploy/banco próprios.';
COMMENT ON TABLE public.platform_admins IS
  'Acesso total interno (desenvolvedor e proprietário do Mercado Matos, mesmos acessos). Não administra várias empresas neste deploy.';
