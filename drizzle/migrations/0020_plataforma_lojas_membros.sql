-- Fase homologação: plataforma white-label (superadmin Nexxa) x loja.
-- platform_admins administra empresas; store_members só a própria loja.
CREATE TABLE IF NOT EXISTS public.platform_admins (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.store_members (
  store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'proprietario' CHECK (role IN ('proprietario','administrador','funcionario')),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, user_id)
);
CREATE OR REPLACE FUNCTION public.is_platform_admin(_user_id uuid DEFAULT auth.uid())
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT _user_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.platform_admins WHERE user_id = _user_id AND active)
$$;
CREATE OR REPLACE FUNCTION public.is_store_member(_store_id uuid, _user_id uuid DEFAULT auth.uid())
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT _user_id IS NOT NULL AND (
    public.is_platform_admin(_user_id) OR EXISTS (
      SELECT 1 FROM public.store_members
      WHERE store_id = _store_id AND user_id = _user_id AND active))
$$;
ALTER TABLE public.platform_admins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.store_members ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public.platform_admins, public.store_members TO authenticated;
GRANT ALL ON public.platform_admins, public.store_members TO service_role;
DROP POLICY IF EXISTS "platform_admins: leitura própria ou plataforma" ON public.platform_admins;
CREATE POLICY "platform_admins: leitura própria ou plataforma" ON public.platform_admins
  FOR SELECT TO authenticated USING (user_id = auth.uid() OR public.is_platform_admin());
DROP POLICY IF EXISTS "store_members: leitura própria ou plataforma" ON public.store_members;
CREATE POLICY "store_members: leitura própria ou plataforma" ON public.store_members
  FOR SELECT TO authenticated USING (user_id = auth.uid() OR public.is_platform_admin());
REVOKE EXECUTE ON FUNCTION public.is_platform_admin(uuid) FROM public, anon;
REVOKE EXECUTE ON FUNCTION public.is_store_member(uuid, uuid) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.is_platform_admin(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_store_member(uuid, uuid) TO authenticated, service_role;
