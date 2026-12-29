-- Fase 29 (frente B) — RBAC de funcionários: cargos, permissões,
-- convites e auditoria (Nexxa).
--
-- Incremental e NÃO destrutiva: `user_roles`/`has_role(admin)` legados
-- continuam existindo e valendo (todas as policies das fases anteriores
-- seguem como estão). Esta migration adiciona a camada fina:
--   rbac_roles             cargos (proprietario, gerente, administrador,
--                          estoquista, separador, financeiro,
--                          atendimento, entregador, marketing).
--   rbac_permissions       catálogo recurso × ação (17 × 8).
--   rbac_role_permissions  matriz cargo → permissões (menor privilégio).
--   employee_access        vínculo usuário auth ↔ cargo + status.
--   employee_invites       convite por e-mail; só o SHA-256 do token.
--   rbac_audit_log         auditoria imutável, sem PII sensível.
--
-- Backfill: quem hoje é `user_roles.role='admin'` vira `administrador`
-- ativo em employee_access (preservando user_roles; nada é apagado nem
-- rebaixado). Proprietário NÃO é inventado: nenhum admin legado vira
-- proprietario automaticamente — promover o dono é decisão manual
-- posterior (via service_role/SQL identificado), porque a migration não
-- sabe quem é o dono da loja. Enquanto não houver proprietario, o admin
-- legado mantém os poderes de exceção dos guards (ver abaixo).
--
-- Escrita: authenticated NÃO tem grant direto de INSERT/UPDATE/DELETE em
-- nenhuma tabela desta fase. Toda escrita passa pelas RPCs
-- SECURITY DEFINER (admin_* exigem employees.administer ou admin legado;
-- accept_employee_invite exige token válido + e-mail conferindo com o
-- usuário auth). Não existe autoatribuição pública de cargo.
--
-- Guards (triggers, valem também para escrita direta/service_role):
--   * anti auto-elevação: o ator não concede cargo/permissão além das
--     permissões que ele próprio tem; cargos proprietario/administrador
--     só proprietario ou admin legado concede. Exceções: proprietario,
--     admin legado (durante a migração) e contexto sem auth.uid()
--     (migration/service_role — servidor confiável, nunca expor).
--   * último proprietario ativo não pode ser removido, desativado,
--     revogado nem rebaixado.
--   * ator não altera o próprio cargo/status (exceto proprietario/legado).
--   * rbac_audit_log é imutável: UPDATE/DELETE sempre bloqueados.
--   * permissões do proprietario são imutáveis pela API (sempre todas);
--     cargos de sistema não mudam de slug nem são apagados.
--
-- Token de convite: gerado na RPC admin_invite_employee, devolvido UMA
-- vez ao chamador (que monta o link) e gravado só como
-- encode(sha256(convert_to(token,'UTF8')),'hex') — sha256() é função
-- nativa do Postgres 14+ (pg_catalog), sem depender de pgcrypto nem do
-- schema em que ele esteja instalado. O token em claro nunca é gravado,
-- auditado nem logado por esta migration; a server function que chama a
-- RPC também não pode logá-lo.
--
-- Storage: policies de escrita do bucket product-images (nomes da 0009)
-- passam a aceitar has_permission(media.create/edit/delete) OU
-- has_role(admin) legado, mantendo a restrição de extensão da 0009.
-- Leitura pública do bucket não muda.
--
-- Limitação registrada: has_permission ainda NÃO substitui as policies
-- has_role(admin) das tabelas de domínio (produtos, pedidos etc.).
-- Trocar recurso a recurso é trabalho das fases seguintes; nesta fase
-- a permissão fina vale para o próprio RBAC e para o storage de mídia.
-- Sem isso, um funcionário não-admin ainda não opera o painel inteiro —
-- nada aqui simula o contrário.
--
-- ATENÇÃO AO DEPLOY: migration NÃO aplicada em nenhum ambiente por esta
-- frente. Aplicar somente depois da 0018, em ambiente explicitamente
-- identificado, após backup lógico com restore provado e homologação;
-- produção exige autorização explícita separada e nunca o banco
-- oficial do NexaPDV.

-- ---------------------------------------------------------------------------
-- Catálogo: cargos e permissões.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.rbac_roles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE
    CHECK (slug ~ '^[a-z][a-z0-9_]{1,39}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  description text CHECK (description IS NULL OR char_length(description) <= 300),
  is_system boolean NOT NULL DEFAULT false,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.rbac_permissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  resource text NOT NULL CHECK (resource IN (
    'dashboard', 'products', 'categories', 'stock', 'costs', 'prices',
    'orders', 'deliveries', 'customers', 'campaigns', 'payments',
    'refunds', 'media', 'integrations', 'employees', 'audit', 'settings'
  )),
  action text NOT NULL CHECK (action IN (
    'view', 'create', 'edit', 'archive', 'delete', 'export',
    'approve', 'administer'
  )),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rbac_permissions_resource_action_key UNIQUE (resource, action)
);

CREATE TABLE IF NOT EXISTS public.rbac_role_permissions (
  role_id uuid NOT NULL REFERENCES public.rbac_roles(id) ON DELETE CASCADE,
  permission_id uuid NOT NULL REFERENCES public.rbac_permissions(id) ON DELETE CASCADE,
  granted_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (role_id, permission_id)
);
CREATE INDEX IF NOT EXISTS rbac_role_permissions_permission_idx
  ON public.rbac_role_permissions (permission_id);

-- ---------------------------------------------------------------------------
-- Acesso de funcionário e convites.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.employee_access (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
  -- E-mail normalizado em minúsculas (conferido no aceite do convite).
  email text NOT NULL
    CHECK (email = lower(email))
    CHECK (email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$')
    CHECK (char_length(email) <= 254),
  display_name text CHECK (display_name IS NULL OR char_length(display_name) <= 120),
  role_id uuid NOT NULL REFERENCES public.rbac_roles(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'inactive', 'revoked')),
  invited_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS employee_access_role_status_idx
  ON public.employee_access (role_id, status);
CREATE INDEX IF NOT EXISTS employee_access_email_idx
  ON public.employee_access (email);

CREATE TABLE IF NOT EXISTS public.employee_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL
    CHECK (email = lower(email))
    CHECK (email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$')
    CHECK (char_length(email) <= 254),
  role_id uuid NOT NULL REFERENCES public.rbac_roles(id) ON DELETE RESTRICT,
  -- Só o hash SHA-256 (hex) do token; o token em claro não existe aqui.
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  revoked_at timestamptz,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT employee_invites_not_accepted_and_revoked
    CHECK (accepted_at IS NULL OR revoked_at IS NULL)
);
-- Um convite pendente por e-mail: reconvidar revoga o anterior (RPC).
CREATE UNIQUE INDEX IF NOT EXISTS employee_invites_pending_email_key
  ON public.employee_invites (email)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS employee_invites_role_idx
  ON public.employee_invites (role_id);

-- ---------------------------------------------------------------------------
-- Auditoria imutável. actor_id sem FK de propósito: o registro sobrevive
-- à exclusão do usuário. details nunca carrega PII sensível: as RPCs só
-- gravam slugs/status/permissões, e o CHECK barra chaves proibidas de
-- primeiro nível (defesa em profundidade, não substitui a disciplina).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.rbac_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid,
  action text NOT NULL CHECK (action ~ '^[a-z][a-z0-9_.]{2,79}$'),
  entity_type text NOT NULL CHECK (entity_type ~ '^[a-z][a-z0-9_]{1,39}$'),
  entity_id text CHECK (entity_id IS NULL OR char_length(entity_id) <= 120),
  details jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(details) = 'object')
    CHECK (NOT (details ?| ARRAY[
      'password', 'token', 'token_hash', 'secret', 'cpf', 'cnpj',
      'email', 'phone', 'address', 'card', 'pan', 'cvv'
    ])),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rbac_audit_log_created_idx
  ON public.rbac_audit_log (created_at DESC);
CREATE INDEX IF NOT EXISTS rbac_audit_log_actor_idx
  ON public.rbac_audit_log (actor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS rbac_audit_log_entity_idx
  ON public.rbac_audit_log (entity_type, entity_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Seed: cargos do sistema.
-- ---------------------------------------------------------------------------
INSERT INTO public.rbac_roles (slug, name, description, is_system) VALUES
  ('proprietario', 'Proprietário', 'Dono da loja: acesso total, incluindo funcionários e configurações.', true),
  ('administrador', 'Administrador', 'Quase tudo, exceto administrar/apagar funcionários (isso é do proprietário).', true),
  ('gerente', 'Gerente', 'Operação completa da loja, sem custo, sem delete/administer e sem aprovação financeira.', true),
  ('estoquista', 'Estoquista', 'Recebe e movimenta estoque; consulta produtos e pedidos.', true),
  ('separador', 'Separador', 'Separa pedidos: consulta produtos/estoque e avança a separação.', true),
  ('financeiro', 'Financeiro', 'Pagamentos, estornos, custos e relatórios financeiros.', true),
  ('atendimento', 'Atendimento', 'Atende clientes e pedidos, sem custo nem aprovação financeira.', true),
  ('entregador', 'Entregador', 'Só as próprias entregas (projeção mínima da Fase 27).', true),
  ('marketing', 'Marketing', 'Campanhas, mídia e vitrine, sem custo nem dados financeiros.', true)
ON CONFLICT (slug) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  is_system = true;

-- Catálogo completo recurso × ação. Existir no catálogo não concede nada:
-- quem concede é a matriz abaixo (menor privilégio).
INSERT INTO public.rbac_permissions (resource, action)
SELECT r.resource, a.action
FROM unnest(ARRAY[
  'dashboard', 'products', 'categories', 'stock', 'costs', 'prices',
  'orders', 'deliveries', 'customers', 'campaigns', 'payments',
  'refunds', 'media', 'integrations', 'employees', 'audit', 'settings'
]) AS r(resource)
CROSS JOIN unnest(ARRAY[
  'view', 'create', 'edit', 'archive', 'delete', 'export',
  'approve', 'administer'
]) AS a(action)
ON CONFLICT (resource, action) DO NOTHING;

-- Proprietário: todas as permissões do catálogo.
INSERT INTO public.rbac_role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM public.rbac_roles r
CROSS JOIN public.rbac_permissions p
WHERE r.slug = 'proprietario'
ON CONFLICT DO NOTHING;

-- Administrador: catálogo inteiro menos employees.administer/delete
-- (matriz de src/lib/rbac-core.ts, fonte da verdade): administrar
-- funcionários é do proprietario — e do admin legado, pelo fallback
-- has_role, enquanto o dono não é promovido. Sem employees.administer,
-- administrador não concede cargo/permissão, logo não se eleva.
INSERT INTO public.rbac_role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM public.rbac_roles r
CROSS JOIN public.rbac_permissions p
WHERE r.slug = 'administrador'
  AND NOT (p.resource = 'employees' AND p.action IN ('administer', 'delete'))
ON CONFLICT DO NOTHING;

-- Matriz dos demais cargos (menor privilégio), idêntica a
-- ROLE_PERMISSIONS em src/lib/rbac-core.ts. Seed aditivo: reexecutar
-- não remove concessões feitas depois pela RPC; remover é ato auditado.
INSERT INTO public.rbac_role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM (VALUES
  ('gerente', 'dashboard', ARRAY['view', 'export']),
  ('gerente', 'products', ARRAY['view', 'create', 'edit', 'archive', 'export']),
  ('gerente', 'categories', ARRAY['view', 'create', 'edit', 'archive', 'export']),
  ('gerente', 'stock', ARRAY['view', 'create', 'edit', 'archive', 'export', 'approve']),
  ('gerente', 'prices', ARRAY['view', 'edit', 'export']),
  ('gerente', 'orders', ARRAY['view', 'create', 'edit', 'archive', 'export', 'approve']),
  ('gerente', 'deliveries', ARRAY['view', 'create', 'edit', 'archive', 'export', 'approve']),
  ('gerente', 'customers', ARRAY['view', 'create', 'edit', 'archive', 'export']),
  ('gerente', 'campaigns', ARRAY['view', 'create', 'edit', 'archive', 'export', 'approve']),
  ('gerente', 'payments', ARRAY['view', 'export']),
  ('gerente', 'refunds', ARRAY['view', 'create', 'export']),
  ('gerente', 'media', ARRAY['view', 'create', 'edit', 'archive', 'export']),
  ('gerente', 'integrations', ARRAY['view']),
  ('gerente', 'employees', ARRAY['view']),
  ('gerente', 'audit', ARRAY['view', 'export']),
  ('gerente', 'settings', ARRAY['view']),
  ('financeiro', 'dashboard', ARRAY['view', 'export']),
  ('financeiro', 'products', ARRAY['view']),
  ('financeiro', 'prices', ARRAY['view', 'export']),
  ('financeiro', 'orders', ARRAY['view', 'export']),
  ('financeiro', 'customers', ARRAY['view', 'export']),
  ('financeiro', 'costs', ARRAY['view', 'export', 'approve']),
  ('financeiro', 'payments', ARRAY['view', 'export', 'approve']),
  ('financeiro', 'refunds', ARRAY['view', 'export', 'approve']),
  ('estoquista', 'products', ARRAY['view']),
  ('estoquista', 'stock', ARRAY['view']),
  ('separador', 'products', ARRAY['view']),
  ('separador', 'stock', ARRAY['view']),
  ('separador', 'orders', ARRAY['view', 'edit']),
  ('atendimento', 'dashboard', ARRAY['view']),
  ('atendimento', 'products', ARRAY['view']),
  ('atendimento', 'orders', ARRAY['view', 'create', 'edit']),
  ('atendimento', 'deliveries', ARRAY['view']),
  ('atendimento', 'customers', ARRAY['view', 'create', 'edit']),
  ('atendimento', 'payments', ARRAY['view']),
  ('atendimento', 'refunds', ARRAY['view', 'create']),
  ('entregador', 'deliveries', ARRAY['view', 'edit']),
  ('marketing', 'dashboard', ARRAY['view']),
  ('marketing', 'products', ARRAY['view']),
  ('marketing', 'categories', ARRAY['view']),
  ('marketing', 'campaigns', ARRAY['view', 'create', 'edit', 'archive', 'export']),
  ('marketing', 'media', ARRAY['view', 'create', 'edit', 'archive', 'export'])
) AS m(role_slug, resource, actions)
JOIN public.rbac_roles r ON r.slug = m.role_slug
JOIN public.rbac_permissions p
  ON p.resource = m.resource AND p.action = ANY (m.actions)
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- Backfill: admin legado -> administrador ativo, preservando user_roles.
-- Admin sem e-mail no auth (não deveria existir) fica de fora e continua
-- valendo pelo has_role legado; conferir na homologação.
-- ---------------------------------------------------------------------------
INSERT INTO public.employee_access (user_id, email, display_name, role_id, status)
SELECT
  ur.user_id,
  lower(u.email),
  left(coalesce(nullif(trim(pr.full_name), ''), split_part(u.email, '@', 1)), 120),
  r.id,
  'active'
FROM public.user_roles ur
JOIN auth.users u ON u.id = ur.user_id AND u.email IS NOT NULL
LEFT JOIN public.profiles pr ON pr.id = ur.user_id
JOIN public.rbac_roles r ON r.slug = 'administrador'
WHERE ur.role = 'admin'
ON CONFLICT (user_id) DO NOTHING;

INSERT INTO public.rbac_audit_log (actor_id, action, entity_type, entity_id, details)
VALUES (NULL, 'rbac.seeded', 'rbac', NULL,
  jsonb_build_object('migration', '0019', 'backfill', 'user_roles_admin_to_administrador'));

-- ---------------------------------------------------------------------------
-- Funções de consulta. has_permission é SÓ RBAC (funcionário ativo);
-- o admin legado entra explicitamente com OR has_role(...) onde a
-- compatibilidade é querida (policies abaixo e storage), nunca escondido
-- dentro de has_permission.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.has_permission(_user_id uuid, _permission text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT _user_id IS NOT NULL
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
REVOKE EXECUTE ON FUNCTION public.has_permission(uuid, text) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.has_permission(uuid, text) TO authenticated, service_role;

-- Slug do cargo do usuário logado, ou NULL se não é funcionário ativo.
CREATE OR REPLACE FUNCTION public.current_employee_role()
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT r.slug
  FROM public.employee_access ea
  JOIN public.rbac_roles r ON r.id = ea.role_id
  WHERE ea.user_id = auth.uid() AND ea.status = 'active'
$$;
REVOKE EXECUTE ON FUNCTION public.current_employee_role() FROM public, anon;
GRANT EXECUTE ON FUNCTION public.current_employee_role() TO authenticated, service_role;

-- Helpers internos (sem EXECUTE para a API).
CREATE OR REPLACE FUNCTION public.rbac_is_proprietario(_user_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.employee_access ea
    JOIN public.rbac_roles r ON r.id = ea.role_id
    WHERE ea.user_id = _user_id AND ea.status = 'active' AND r.slug = 'proprietario'
  )
$$;
REVOKE EXECUTE ON FUNCTION public.rbac_is_proprietario(uuid) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rbac_is_proprietario(uuid) TO service_role;

-- Ator com poder de exceção dos guards: proprietario ativo ou admin
-- legado (durante a migração, enquanto o dono não foi promovido).
CREATE OR REPLACE FUNCTION public.rbac_actor_is_privileged(_actor_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT _actor_id IS NOT NULL
     AND (public.rbac_is_proprietario(_actor_id)
          OR public.has_role(_actor_id, 'admin'))
$$;
REVOKE EXECUTE ON FUNCTION public.rbac_actor_is_privileged(uuid) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rbac_actor_is_privileged(uuid) TO service_role;

-- Anti auto-elevação de cargo: ator comum (com employees.administer,
-- checado na RPC) só concede cargo cujas permissões são subconjunto das
-- dele; proprietario/administrador só ator privilegiado concede.
-- auth.uid() NULL = migration/service_role (servidor confiável).
CREATE OR REPLACE FUNCTION public.rbac_assert_can_grant_role(_actor_id uuid, _role_id uuid)
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_slug text;
BEGIN
  IF _actor_id IS NULL OR public.rbac_actor_is_privileged(_actor_id) THEN
    RETURN;
  END IF;
  SELECT slug INTO v_slug FROM public.rbac_roles WHERE id = _role_id;
  IF v_slug IN ('proprietario', 'administrador') THEN
    RAISE EXCEPTION 'permission_escalation_forbidden';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM public.rbac_role_permissions rp
    JOIN public.rbac_permissions p ON p.id = rp.permission_id
    WHERE rp.role_id = _role_id
      AND NOT public.has_permission(_actor_id, p.resource || '.' || p.action)
  ) THEN
    RAISE EXCEPTION 'permission_escalation_forbidden';
  END IF;
END $$;
REVOKE EXECUTE ON FUNCTION public.rbac_assert_can_grant_role(uuid, uuid) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rbac_assert_can_grant_role(uuid, uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- Guards.
-- ---------------------------------------------------------------------------
-- employee_access: último proprietario, auto-alteração, anti-elevação.
-- O aceite de convite sinaliza a concessão já validada (token + e-mail)
-- com o GUC transacional app.rbac_invite_accept; authenticated não tem
-- como setar GUC arbitrário via PostgREST (set_config não é RPC pública)
-- e o GUC só dispensa a checagem de subconjunto NESTE insert/update —
-- último proprietario e auto-alteração continuam valendo.
CREATE OR REPLACE FUNCTION public.guard_employee_access()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_old_slug text;
  v_new_slug text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT slug INTO v_old_slug FROM public.rbac_roles WHERE id = OLD.role_id;
    IF OLD.status = 'active' AND v_old_slug = 'proprietario'
       AND NOT EXISTS (
         SELECT 1 FROM public.employee_access ea
         JOIN public.rbac_roles r ON r.id = ea.role_id
         WHERE ea.status = 'active' AND r.slug = 'proprietario'
           AND ea.user_id <> OLD.user_id
       ) THEN
      RAISE EXCEPTION 'last_proprietario';
    END IF;
    RETURN OLD;
  END IF;

  SELECT slug INTO v_new_slug FROM public.rbac_roles WHERE id = NEW.role_id;

  IF TG_OP = 'UPDATE' THEN
    SELECT slug INTO v_old_slug FROM public.rbac_roles WHERE id = OLD.role_id;
    -- Último proprietario ativo não é desativado/revogado/rebaixado,
    -- nem pelo próprio dono nem por admin legado.
    IF OLD.status = 'active' AND v_old_slug = 'proprietario'
       AND (NEW.status <> 'active' OR v_new_slug <> 'proprietario')
       AND NOT EXISTS (
         SELECT 1 FROM public.employee_access ea
         JOIN public.rbac_roles r ON r.id = ea.role_id
         WHERE ea.status = 'active' AND r.slug = 'proprietario'
           AND ea.user_id <> OLD.user_id
       ) THEN
      RAISE EXCEPTION 'last_proprietario';
    END IF;
    -- Ninguém altera o próprio cargo/status (exceto privilegiado).
    IF v_actor IS NOT NULL AND v_actor = OLD.user_id
       AND NOT public.rbac_actor_is_privileged(v_actor)
       AND (NEW.role_id IS DISTINCT FROM OLD.role_id
            OR NEW.status IS DISTINCT FROM OLD.status) THEN
      RAISE EXCEPTION 'employee_self_change_forbidden';
    END IF;
    NEW.updated_at := now();
  END IF;

  -- Conceder acesso ativo (insert ativo ou ativação/troca de cargo)
  -- exige subconjunto de permissões do ator.
  IF NEW.status = 'active'
     AND coalesce(current_setting('app.rbac_invite_accept', true), '') <> '1' THEN
    IF TG_OP = 'INSERT' THEN
      PERFORM public.rbac_assert_can_grant_role(v_actor, NEW.role_id);
    ELSIF OLD.status <> 'active'
          OR NEW.role_id IS DISTINCT FROM OLD.role_id THEN
      PERFORM public.rbac_assert_can_grant_role(v_actor, NEW.role_id);
    END IF;
  END IF;

  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.guard_employee_access() FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS employee_access_guard ON public.employee_access;
CREATE TRIGGER employee_access_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.employee_access
  FOR EACH ROW EXECUTE FUNCTION public.guard_employee_access();

-- Convite também é concessão: mesmo subconjunto, já na emissão.
CREATE OR REPLACE FUNCTION public.guard_employee_invite()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM public.rbac_assert_can_grant_role(auth.uid(), NEW.role_id);
  ELSIF NEW.role_id IS DISTINCT FROM OLD.role_id
        OR NEW.email IS DISTINCT FROM OLD.email THEN
    PERFORM public.rbac_assert_can_grant_role(auth.uid(), NEW.role_id);
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.guard_employee_invite() FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS employee_invites_guard ON public.employee_invites;
CREATE TRIGGER employee_invites_guard
  BEFORE INSERT OR UPDATE ON public.employee_invites
  FOR EACH ROW EXECUTE FUNCTION public.guard_employee_invite();

-- Matriz: conceder permissão exige tê-la (e employees.administer);
-- proprietario é imutável pela API. Remover exige employees.administer
-- (desescalar não é elevação, mas é ato administrativo auditado).
CREATE OR REPLACE FUNCTION public.guard_role_permission()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_slug text;
  v_permission text;
BEGIN
  SELECT slug INTO v_slug FROM public.rbac_roles
  WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.role_id ELSE NEW.role_id END;
  IF v_actor IS NOT NULL AND v_slug = 'proprietario' THEN
    RAISE EXCEPTION 'proprietario_permissions_immutable';
  END IF;
  IF v_actor IS NULL OR public.rbac_actor_is_privileged(v_actor) THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF NOT public.has_permission(v_actor, 'employees.administer') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT resource || '.' || action INTO v_permission
    FROM public.rbac_permissions WHERE id = NEW.permission_id;
    IF NOT public.has_permission(v_actor, v_permission) THEN
      RAISE EXCEPTION 'permission_escalation_forbidden';
    END IF;
    -- Cargo privilegiado não ganha permissão nova por ator comum.
    IF v_slug = 'administrador' THEN
      RAISE EXCEPTION 'permission_escalation_forbidden';
    END IF;
  ELSE
    -- Não trancar a loja fora do RBAC: employees.administer do
    -- administrador só sai por proprietario/admin legado.
    SELECT resource || '.' || action INTO v_permission
    FROM public.rbac_permissions WHERE id = OLD.permission_id;
    IF v_slug = 'administrador' AND v_permission = 'employees.administer' THEN
      RAISE EXCEPTION 'permission_escalation_forbidden';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.guard_role_permission() FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS rbac_role_permissions_guard ON public.rbac_role_permissions;
CREATE TRIGGER rbac_role_permissions_guard
  BEFORE INSERT OR DELETE ON public.rbac_role_permissions
  FOR EACH ROW EXECUTE FUNCTION public.guard_role_permission();

-- Cargos de sistema: slug/is_system imutáveis e sem DELETE pela API.
CREATE OR REPLACE FUNCTION public.guard_rbac_role()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.is_system AND auth.uid() IS NOT NULL THEN
      RAISE EXCEPTION 'system_role_immutable';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.is_system AND auth.uid() IS NOT NULL
     AND (NEW.slug IS DISTINCT FROM OLD.slug
          OR NEW.is_system IS DISTINCT FROM OLD.is_system) THEN
    RAISE EXCEPTION 'system_role_immutable';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.guard_rbac_role() FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS rbac_roles_guard ON public.rbac_roles;
CREATE TRIGGER rbac_roles_guard
  BEFORE UPDATE OR DELETE ON public.rbac_roles
  FOR EACH ROW EXECUTE FUNCTION public.guard_rbac_role();

-- Auditoria imutável para todos, inclusive service_role.
CREATE OR REPLACE FUNCTION public.guard_rbac_audit_immutable()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  RAISE EXCEPTION 'rbac_audit_immutable';
END $$;
REVOKE EXECUTE ON FUNCTION public.guard_rbac_audit_immutable() FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS rbac_audit_log_immutable_guard ON public.rbac_audit_log;
CREATE TRIGGER rbac_audit_log_immutable_guard
  BEFORE UPDATE OR DELETE ON public.rbac_audit_log
  FOR EACH ROW EXECUTE FUNCTION public.guard_rbac_audit_immutable();

-- ---------------------------------------------------------------------------
-- Grants + RLS. authenticated só lê (filtrado por policy); escrita só
-- pelas RPCs abaixo. anon não tem nada. service_role é o servidor.
-- ---------------------------------------------------------------------------
REVOKE ALL ON public.rbac_roles FROM public, anon;
REVOKE ALL ON public.rbac_permissions FROM public, anon;
REVOKE ALL ON public.rbac_role_permissions FROM public, anon;
REVOKE ALL ON public.employee_access FROM public, anon;
REVOKE ALL ON public.employee_invites FROM public, anon;
REVOKE ALL ON public.rbac_audit_log FROM public, anon;
GRANT SELECT ON public.rbac_roles TO authenticated;
GRANT SELECT ON public.rbac_permissions TO authenticated;
GRANT SELECT ON public.rbac_role_permissions TO authenticated;
GRANT SELECT ON public.employee_access TO authenticated;
GRANT SELECT ON public.employee_invites TO authenticated;
GRANT SELECT ON public.rbac_audit_log TO authenticated;
GRANT ALL ON public.rbac_roles TO service_role;
GRANT ALL ON public.rbac_permissions TO service_role;
GRANT ALL ON public.rbac_role_permissions TO service_role;
GRANT ALL ON public.employee_access TO service_role;
GRANT ALL ON public.employee_invites TO service_role;
-- Auditoria: nem service_role atualiza/apaga (trigger também bloqueia).
GRANT SELECT, INSERT ON public.rbac_audit_log TO service_role;

ALTER TABLE public.rbac_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rbac_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rbac_role_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rbac_audit_log ENABLE ROW LEVEL SECURITY;

-- Catálogo e matriz são legíveis por quem está logado (a UI monta o
-- painel a partir deles; não há dado pessoal aqui).
DROP POLICY IF EXISTS "RBAC: cargos legíveis" ON public.rbac_roles;
CREATE POLICY "RBAC: cargos legíveis" ON public.rbac_roles
  FOR SELECT TO authenticated USING (true);
DROP POLICY IF EXISTS "RBAC: permissões legíveis" ON public.rbac_permissions;
CREATE POLICY "RBAC: permissões legíveis" ON public.rbac_permissions
  FOR SELECT TO authenticated USING (true);
DROP POLICY IF EXISTS "RBAC: matriz legível" ON public.rbac_role_permissions;
CREATE POLICY "RBAC: matriz legível" ON public.rbac_role_permissions
  FOR SELECT TO authenticated USING (true);

-- Funcionário vê o próprio acesso; lista completa só employees.view
-- (ou admin legado, para não trancar quem operava antes da fase).
DROP POLICY IF EXISTS "Funcionários: leitura própria ou employees.view" ON public.employee_access;
CREATE POLICY "Funcionários: leitura própria ou employees.view" ON public.employee_access
  FOR SELECT TO authenticated
  USING (
    user_id = (select auth.uid())
    OR (select public.has_permission((select auth.uid()), 'employees.view'))
    OR (select public.has_role((select auth.uid()), 'admin'))
  );

-- Convites têm e-mail de terceiros: só quem administra funcionários.
DROP POLICY IF EXISTS "Convites: leitura employees.administer" ON public.employee_invites;
CREATE POLICY "Convites: leitura employees.administer" ON public.employee_invites
  FOR SELECT TO authenticated
  USING (
    (select public.has_permission((select auth.uid()), 'employees.administer'))
    OR (select public.has_role((select auth.uid()), 'admin'))
  );

DROP POLICY IF EXISTS "Auditoria RBAC: leitura audit.view" ON public.rbac_audit_log;
CREATE POLICY "Auditoria RBAC: leitura audit.view" ON public.rbac_audit_log
  FOR SELECT TO authenticated
  USING (
    (select public.has_permission((select auth.uid()), 'audit.view'))
    OR (select public.has_role((select auth.uid()), 'admin'))
  );

-- ---------------------------------------------------------------------------
-- RPCs de escrita. Todas SECURITY DEFINER com search_path fixo, checagem
-- de ator dentro da função e auditoria sem PII (slug/status/permissão).
-- ---------------------------------------------------------------------------

-- Emitir convite. Devolve o token em claro UMA vez ao chamador
-- autorizado; no banco fica só o hash. Reconvidar revoga o pendente.
CREATE OR REPLACE FUNCTION public.admin_invite_employee(
  _email text,
  _role_slug text,
  _expires_in_hours integer DEFAULT 72
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_email text := lower(trim(coalesce(_email, '')));
  v_role public.rbac_roles;
  v_token text;
  v_invite public.employee_invites;
BEGIN
  IF v_actor IS NULL
     OR NOT (public.has_permission(v_actor, 'employees.administer')
             OR public.has_role(v_actor, 'admin')) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
     OR char_length(v_email) > 254 THEN
    RAISE EXCEPTION 'invalid_email';
  END IF;
  IF _expires_in_hours IS NULL OR _expires_in_hours NOT BETWEEN 1 AND 720 THEN
    RAISE EXCEPTION 'invalid_expiry';
  END IF;
  SELECT * INTO v_role FROM public.rbac_roles WHERE slug = _role_slug;
  IF NOT FOUND THEN RAISE EXCEPTION 'role_not_found'; END IF;
  IF EXISTS (
    SELECT 1 FROM public.employee_access
    WHERE email = v_email AND status = 'active'
  ) THEN
    RAISE EXCEPTION 'employee_already_active';
  END IF;

  -- Convite pendente anterior do mesmo e-mail é revogado (um por vez).
  UPDATE public.employee_invites
  SET revoked_at = now()
  WHERE email = v_email AND accepted_at IS NULL AND revoked_at IS NULL;

  v_token := replace(gen_random_uuid()::text, '-', '')
          || replace(gen_random_uuid()::text, '-', '');
  -- O guard anti-elevação dispara neste INSERT com o ator real.
  INSERT INTO public.employee_invites
    (email, role_id, token_hash, expires_at, created_by)
  VALUES (
    v_email, v_role.id,
    encode(sha256(convert_to(v_token, 'UTF8')), 'hex'),
    now() + make_interval(hours => _expires_in_hours),
    v_actor
  )
  RETURNING * INTO v_invite;

  INSERT INTO public.rbac_audit_log (actor_id, action, entity_type, entity_id, details)
  VALUES (v_actor, 'employee_invite.created', 'employee_invite', v_invite.id::text,
    jsonb_build_object('role', v_role.slug, 'expires_in_hours', _expires_in_hours));

  RETURN jsonb_build_object(
    'invite_id', v_invite.id,
    'email', v_invite.email,
    'role', v_role.slug,
    'expires_at', v_invite.expires_at,
    'token', v_token
  );
END $$;
REVOKE EXECUTE ON FUNCTION public.admin_invite_employee(text, text, integer) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.admin_invite_employee(text, text, integer) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.admin_revoke_employee_invite(_invite_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_invite public.employee_invites;
BEGIN
  IF v_actor IS NULL
     OR NOT (public.has_permission(v_actor, 'employees.administer')
             OR public.has_role(v_actor, 'admin')) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  UPDATE public.employee_invites
  SET revoked_at = now()
  WHERE id = _invite_id AND accepted_at IS NULL AND revoked_at IS NULL
  RETURNING * INTO v_invite;
  IF NOT FOUND THEN RAISE EXCEPTION 'invite_not_pending'; END IF;

  INSERT INTO public.rbac_audit_log (actor_id, action, entity_type, entity_id, details)
  VALUES (v_actor, 'employee_invite.revoked', 'employee_invite', v_invite.id::text,
    jsonb_build_object('role', (SELECT slug FROM public.rbac_roles WHERE id = v_invite.role_id)));

  RETURN jsonb_build_object('invite_id', v_invite.id, 'revoked_at', v_invite.revoked_at);
END $$;
REVOKE EXECUTE ON FUNCTION public.admin_revoke_employee_invite(uuid) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.admin_revoke_employee_invite(uuid) TO authenticated, service_role;

-- Aceite: só com token válido, não expirado/revogado/usado, e o e-mail
-- do convite igual ao e-mail do usuário auth logado. Sem token, ninguém
-- se atribui cargo. Quem já é funcionário ativo não troca de cargo por
-- convite (isso é ato do administrador via admin_set_employee_access);
-- acesso inativo/revogado é reativado com o cargo do convite.
CREATE OR REPLACE FUNCTION public.accept_employee_invite(_token text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid := auth.uid();
  v_email text;
  v_invite public.employee_invites;
  v_role_slug text;
  v_existing public.employee_access;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'authentication_required'; END IF;
  IF _token IS NULL OR char_length(_token) NOT BETWEEN 32 AND 128 THEN
    RAISE EXCEPTION 'invite_invalid';
  END IF;

  SELECT * INTO v_invite
  FROM public.employee_invites
  WHERE token_hash = encode(sha256(convert_to(_token, 'UTF8')), 'hex')
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'invite_invalid'; END IF;
  IF v_invite.accepted_at IS NOT NULL THEN RAISE EXCEPTION 'invite_already_used'; END IF;
  IF v_invite.revoked_at IS NOT NULL THEN RAISE EXCEPTION 'invite_revoked'; END IF;
  IF v_invite.expires_at <= now() THEN RAISE EXCEPTION 'invite_expired'; END IF;

  SELECT lower(email) INTO v_email FROM auth.users WHERE id = v_user;
  IF v_email IS NULL OR v_email <> v_invite.email THEN
    RAISE EXCEPTION 'invite_email_mismatch';
  END IF;

  SELECT slug INTO v_role_slug FROM public.rbac_roles WHERE id = v_invite.role_id;
  SELECT * INTO v_existing FROM public.employee_access WHERE user_id = v_user FOR UPDATE;
  IF FOUND AND v_existing.status = 'active' THEN
    RAISE EXCEPTION 'employee_access_exists';
  END IF;

  -- Concessão já validada (token + e-mail): dispensa só o subconjunto.
  PERFORM set_config('app.rbac_invite_accept', '1', true);
  IF FOUND THEN
    UPDATE public.employee_access
    SET role_id = v_invite.role_id,
        status = 'active',
        email = v_invite.email,
        invited_by = v_invite.created_by
    WHERE user_id = v_user;
  ELSE
    INSERT INTO public.employee_access
      (user_id, email, display_name, role_id, status, invited_by)
    VALUES (
      v_user, v_invite.email,
      (SELECT left(nullif(trim(full_name), ''), 120)
       FROM public.profiles WHERE id = v_user),
      v_invite.role_id, 'active', v_invite.created_by
    );
  END IF;
  PERFORM set_config('app.rbac_invite_accept', '', true);

  UPDATE public.employee_invites SET accepted_at = now() WHERE id = v_invite.id;

  INSERT INTO public.rbac_audit_log (actor_id, action, entity_type, entity_id, details)
  VALUES (v_user, 'employee_invite.accepted', 'employee_invite', v_invite.id::text,
    jsonb_build_object('role', v_role_slug));

  RETURN jsonb_build_object('role', v_role_slug, 'status', 'active');
END $$;
REVOKE EXECUTE ON FUNCTION public.accept_employee_invite(text) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.accept_employee_invite(text) TO authenticated, service_role;

-- Criar/alterar acesso de usuário já existente (cargo e/ou status).
-- Guards de último proprietario, auto-alteração e subconjunto disparam
-- no INSERT/UPDATE com o ator real.
CREATE OR REPLACE FUNCTION public.admin_set_employee_access(
  _user_id uuid,
  _role_slug text,
  _status text,
  _display_name text DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_role public.rbac_roles;
  v_email text;
  v_access public.employee_access;
BEGIN
  IF v_actor IS NULL
     OR NOT (public.has_permission(v_actor, 'employees.administer')
             OR public.has_role(v_actor, 'admin')) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF _status NOT IN ('active', 'inactive', 'revoked') THEN
    RAISE EXCEPTION 'invalid_status';
  END IF;
  SELECT * INTO v_role FROM public.rbac_roles WHERE slug = _role_slug;
  IF NOT FOUND THEN RAISE EXCEPTION 'role_not_found'; END IF;
  SELECT lower(email) INTO v_email FROM auth.users WHERE id = _user_id;
  IF v_email IS NULL THEN RAISE EXCEPTION 'user_not_found'; END IF;

  INSERT INTO public.employee_access
    (user_id, email, display_name, role_id, status, invited_by)
  VALUES (
    _user_id, v_email,
    left(nullif(trim(coalesce(_display_name, '')), ''), 120),
    v_role.id, _status, v_actor
  )
  ON CONFLICT (user_id) DO UPDATE SET
    role_id = EXCLUDED.role_id,
    status = EXCLUDED.status,
    email = EXCLUDED.email,
    display_name = coalesce(EXCLUDED.display_name, public.employee_access.display_name)
  RETURNING * INTO v_access;

  INSERT INTO public.rbac_audit_log (actor_id, action, entity_type, entity_id, details)
  VALUES (v_actor, 'employee_access.updated', 'employee_access', v_access.id::text,
    jsonb_build_object('role', v_role.slug, 'status', _status,
                       'subject_user_id', _user_id));

  RETURN jsonb_build_object(
    'user_id', v_access.user_id, 'role', v_role.slug, 'status', v_access.status
  );
END $$;
REVOKE EXECUTE ON FUNCTION public.admin_set_employee_access(uuid, text, text, text) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.admin_set_employee_access(uuid, text, text, text) TO authenticated, service_role;

-- Editar a matriz (conceder/revogar permissão de um cargo). O guard
-- barra elevação e qualquer edição no proprietario.
CREATE OR REPLACE FUNCTION public.admin_set_role_permission(
  _role_slug text,
  _permission text,
  _granted boolean
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_role public.rbac_roles;
  v_permission_id uuid;
BEGIN
  IF v_actor IS NULL
     OR NOT (public.has_permission(v_actor, 'employees.administer')
             OR public.has_role(v_actor, 'admin')) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  SELECT * INTO v_role FROM public.rbac_roles WHERE slug = _role_slug;
  IF NOT FOUND THEN RAISE EXCEPTION 'role_not_found'; END IF;
  SELECT id INTO v_permission_id FROM public.rbac_permissions
  WHERE resource = split_part(coalesce(_permission, ''), '.', 1)
    AND action = split_part(coalesce(_permission, ''), '.', 2);
  IF v_permission_id IS NULL THEN RAISE EXCEPTION 'permission_not_found'; END IF;

  IF _granted THEN
    INSERT INTO public.rbac_role_permissions (role_id, permission_id, granted_by)
    VALUES (v_role.id, v_permission_id, v_actor)
    ON CONFLICT DO NOTHING;
  ELSE
    DELETE FROM public.rbac_role_permissions
    WHERE role_id = v_role.id AND permission_id = v_permission_id;
  END IF;

  INSERT INTO public.rbac_audit_log (actor_id, action, entity_type, entity_id, details)
  VALUES (v_actor,
    CASE WHEN _granted THEN 'role_permission.granted' ELSE 'role_permission.revoked' END,
    'rbac_role', v_role.id::text,
    jsonb_build_object('role', v_role.slug, 'permission', _permission));

  RETURN jsonb_build_object(
    'role', v_role.slug, 'permission', _permission, 'granted', _granted
  );
END $$;
REVOKE EXECUTE ON FUNCTION public.admin_set_role_permission(text, text, boolean) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.admin_set_role_permission(text, text, boolean) TO authenticated, service_role;

-- Criar cargo personalizado: subconjunto das permissões do ator
-- (guard_role_permission reforça linha a linha), auditado.
CREATE OR REPLACE FUNCTION public.admin_create_role(
  _name text, _slug text, _permissions text[]
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_role public.rbac_roles;
  v_perm text;
  v_permission_id uuid;
BEGIN
  IF v_actor IS NULL
     OR NOT (public.has_permission(v_actor, 'employees.administer')
             OR public.has_role(v_actor, 'admin')) THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF _name IS NULL OR length(trim(_name)) NOT BETWEEN 2 AND 60
     OR _slug IS NULL OR _slug !~ '^[a-z][a-z0-9-]{1,59}$' THEN
    RAISE EXCEPTION 'invalid_role';
  END IF;
  IF EXISTS (SELECT 1 FROM public.rbac_roles WHERE slug = _slug) THEN
    RAISE EXCEPTION 'role_already_exists';
  END IF;
  INSERT INTO public.rbac_roles (slug, name, description, is_system, created_by)
  VALUES (_slug, trim(_name), 'Cargo personalizado', false, v_actor)
  RETURNING * INTO v_role;
  FOREACH v_perm IN ARRAY coalesce(_permissions, ARRAY[]::text[]) LOOP
    SELECT id INTO v_permission_id FROM public.rbac_permissions
    WHERE resource = split_part(v_perm, '.', 1)
      AND action = split_part(v_perm, '.', 2);
    IF v_permission_id IS NULL THEN RAISE EXCEPTION 'permission_not_found'; END IF;
    INSERT INTO public.rbac_role_permissions (role_id, permission_id, granted_by)
    VALUES (v_role.id, v_permission_id, v_actor) ON CONFLICT DO NOTHING;
  END LOOP;
  INSERT INTO public.rbac_audit_log (actor_id, action, entity_type, entity_id, details)
  VALUES (v_actor, 'role.created', 'rbac_role', v_role.id::text,
    jsonb_build_object('role', v_role.slug,
      'permissions', to_jsonb(coalesce(_permissions, ARRAY[]::text[]))));
  RETURN jsonb_build_object('role', v_role.slug, 'name', v_role.name);
END $$;
REVOKE EXECUTE ON FUNCTION public.admin_create_role(text, text, text[]) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.admin_create_role(text, text, text[]) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Storage product-images: escrita por permissão fina OU admin legado.
-- Nomes das policies são os da 0009 (drop/create); os nomes legados
-- 0002/0005/0006 são removidos de novo por defesa (policy permissiva
-- antiga combinaria com OR e furaria a restrição). Leitura pública da
-- 0009 não é tocada.
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS "Fotos produtos: admin envia" ON storage.objects;
DROP POLICY IF EXISTS "Fotos produtos: admin edita" ON storage.objects;
DROP POLICY IF EXISTS "Fotos produtos: admin apaga" ON storage.objects;
DROP POLICY IF EXISTS "Admins upload product images" ON storage.objects;
DROP POLICY IF EXISTS "Admins update product images" ON storage.objects;
DROP POLICY IF EXISTS "Admins delete product images" ON storage.objects;

DROP POLICY IF EXISTS "Mídias: admin envia" ON storage.objects;
CREATE POLICY "Mídias: admin envia" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'product-images'
    AND ((select public.has_permission((select auth.uid()), 'media.create'))
         OR (select public.has_role((select auth.uid()), 'admin')))
    AND name ~* '\.(jpe?g|png|webp|gif|avif)$'
    AND name !~ '\.\.'
  );
DROP POLICY IF EXISTS "Mídias: admin edita" ON storage.objects;
CREATE POLICY "Mídias: admin edita" ON storage.objects
  FOR UPDATE TO authenticated
  USING (
    bucket_id = 'product-images'
    AND ((select public.has_permission((select auth.uid()), 'media.edit'))
         OR (select public.has_role((select auth.uid()), 'admin')))
  )
  WITH CHECK (
    bucket_id = 'product-images'
    AND ((select public.has_permission((select auth.uid()), 'media.edit'))
         OR (select public.has_role((select auth.uid()), 'admin')))
    AND name ~* '\.(jpe?g|png|webp|gif|avif)$'
    AND name !~ '\.\.'
  );
-- Apagar não exige extensão permitida (limpeza de legado, como na 0009).
DROP POLICY IF EXISTS "Mídias: admin apaga" ON storage.objects;
CREATE POLICY "Mídias: admin apaga" ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'product-images'
    AND ((select public.has_permission((select auth.uid()), 'media.delete'))
         OR (select public.has_role((select auth.uid()), 'admin')))
  );

COMMENT ON TABLE public.rbac_roles IS 'Fase 29 RBAC: cargos de funcionário (slug único; cargos de sistema imutáveis pela API).';
COMMENT ON TABLE public.rbac_permissions IS 'Fase 29 RBAC: catálogo recurso × ação; existir no catálogo não concede nada, quem concede é rbac_role_permissions.';
COMMENT ON TABLE public.rbac_role_permissions IS 'Fase 29 RBAC: matriz cargo → permissões (menor privilégio). Escrita só via admin_set_role_permission; proprietario imutável pela API.';
COMMENT ON TABLE public.employee_access IS 'Fase 29 RBAC: vínculo usuário auth ↔ cargo/status. Admin legado vira administrador no backfill; user_roles preservado.';
COMMENT ON TABLE public.employee_invites IS 'Fase 29 RBAC: convite por e-mail, só SHA-256 do token, expira e é de uso único; aceite exige e-mail igual ao do usuário auth.';
COMMENT ON TABLE public.rbac_audit_log IS 'Fase 29 RBAC: auditoria imutável (UPDATE/DELETE bloqueados por trigger), details sem PII sensível.';
COMMENT ON FUNCTION public.has_permission(uuid, text) IS 'Fase 29: funcionário ativo tem a permissão recurso.ação? Só RBAC; admin legado entra com OR has_role onde querido.';
COMMENT ON FUNCTION public.current_employee_role() IS 'Fase 29: slug do cargo do usuário logado se funcionário ativo, senão NULL.';
COMMENT ON FUNCTION public.accept_employee_invite(text) IS 'Fase 29: aceita convite por token (hash SHA-256, expira/revoga/uso único, e-mail confere com auth). Sem autoatribuição pública.';
COMMENT ON FUNCTION public.admin_invite_employee(text, text, integer) IS 'Fase 29: emite convite (employees.administer ou admin legado) e devolve o token em claro uma única vez; nunca logar o retorno.';
