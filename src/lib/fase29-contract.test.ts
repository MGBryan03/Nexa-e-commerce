import { readFileSync } from "node:fs";
import { ALL_PERMISSIONS, ROLE_PERMISSIONS } from "./rbac-core";
import { describe, expect, it } from "vitest";

/**
 * Fase 29 (frente B) — contrato da migration 0019 (RBAC), sem backend:
 * lê o SQL como texto (padrão fase27-contract). A migration NÃO foi
 * aplicada; RLS real, trigger disparando, aceite de convite e policy de
 * storage só a homologação em ambiente identificado prova.
 */

const sql = readFileSync("drizzle/migrations/0019_fase29_rbac.sql", "utf8");

const ROLES = [
  "proprietario",
  "gerente",
  "administrador",
  "estoquista",
  "separador",
  "financeiro",
  "atendimento",
  "entregador",
  "marketing",
];
const RESOURCES = [
  "dashboard",
  "products",
  "categories",
  "stock",
  "costs",
  "prices",
  "orders",
  "deliveries",
  "customers",
  "campaigns",
  "payments",
  "refunds",
  "media",
  "integrations",
  "employees",
  "audit",
  "settings",
];
const ACTIONS = ["view", "create", "edit", "archive", "delete", "export", "approve", "administer"];
const TABLES = [
  "rbac_roles",
  "rbac_permissions",
  "rbac_role_permissions",
  "employee_access",
  "employee_invites",
  "rbac_audit_log",
];

/** Matriz semeada: role -> resource -> ações (linhas VALUES da migration). */
function seededMatrix(): Map<string, Map<string, string[]>> {
  const matrix = new Map<string, Map<string, string[]>>();
  const row = /\('([a-z]+)', '([a-z]+)', ARRAY\[([^\]]+)\]\)/g;
  for (const match of sql.matchAll(row)) {
    const [, role = "", resource = "", actions = ""] = match;
    if (!matrix.has(role)) matrix.set(role, new Map());
    matrix.get(role)!.set(
      resource,
      [...actions.matchAll(/'([a-z]+)'/g)].map((a) => a[1] ?? ""),
    );
  }
  return matrix;
}

function sqlFunction(name: string): string {
  const start = sql.indexOf(`FUNCTION public.${name}(`);
  expect(start, `função ${name} existe`).toBeGreaterThan(-1);
  const ends = [sql.indexOf("\nEND $$;", start), sql.indexOf("\n$$;", start)].filter((i) => i > -1);
  return sql.slice(start, Math.min(...ends));
}

describe("migration 0019 — tabelas", () => {
  it("cria as seis tabelas com RLS e sem grant para anon", () => {
    for (const table of TABLES) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS public.${table}`);
      expect(sql).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`);
      expect(sql).toContain(`REVOKE ALL ON public.${table} FROM public, anon`);
      expect(sql).not.toMatch(new RegExp(`GRANT[^;]*ON public\\.${table} TO anon`));
    }
  });

  it("authenticated só lê: escrita direta não tem grant em nenhuma tabela", () => {
    for (const table of TABLES) {
      expect(sql).toContain(`GRANT SELECT ON public.${table} TO authenticated`);
      expect(sql).not.toMatch(
        new RegExp(`GRANT (INSERT|UPDATE|DELETE|ALL)[^;]*ON public\\.${table} TO authenticated`),
      );
    }
  });

  it("chaves e checks do contrato", () => {
    expect(sql).toContain("slug text NOT NULL UNIQUE");
    expect(sql).toContain("is_system boolean NOT NULL DEFAULT false");
    expect(sql).toContain("created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL");
    expect(sql).toContain(
      "CONSTRAINT rbac_permissions_resource_action_key UNIQUE (resource, action)",
    );
    expect(sql).toContain("PRIMARY KEY (role_id, permission_id)");
    expect(sql).toContain("user_id uuid NOT NULL UNIQUE REFERENCES auth.users(id)");
    expect(sql).toContain("CHECK (status IN ('active', 'inactive', 'revoked'))");
    expect(sql).toContain("invited_by uuid REFERENCES auth.users(id) ON DELETE SET NULL");
    expect(sql).toContain("token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$')");
    expect(sql).toContain("employee_invites_pending_email_key");
    expect(sql).toContain("WHERE accepted_at IS NULL AND revoked_at IS NULL");
    // Token em claro nunca é coluna.
    expect(sql).not.toMatch(/^\s+token text/m);
  });

  it("catálogo cobre os 17 recursos × 8 ações e os 9 cargos", () => {
    for (const resource of RESOURCES) expect(sql).toContain(`'${resource}'`);
    for (const action of ACTIONS) expect(sql).toContain(`'${action}'`);
    for (const role of ROLES) expect(sql).toContain(`('${role}',`);
    expect(sql).toContain("ON CONFLICT (resource, action) DO NOTHING");
    expect(sql).toContain("ON CONFLICT (slug) DO UPDATE");
  });
});

describe("migration 0019 — matriz de menor privilégio", () => {
  const matrix = seededMatrix();

  it("proprietário recebe o catálogo inteiro; administrador, menos employees.administer/delete", () => {
    expect(sql).toMatch(/CROSS JOIN public\.rbac_permissions p\s+WHERE r\.slug = 'proprietario'/);
    expect(sql).toContain("WHERE r.slug = 'administrador'");
    expect(sql).toContain(
      "NOT (p.resource = 'employees' AND p.action IN ('administer', 'delete'))",
    );
    expect(ROLE_PERMISSIONS.proprietario).toEqual(ALL_PERMISSIONS);
    expect(ROLE_PERMISSIONS.administrador).not.toContain("employees.administer");
    expect(ROLE_PERMISSIONS.administrador).not.toContain("employees.delete");
    expect(matrix.has("proprietario")).toBe(false);
    expect(matrix.has("administrador")).toBe(false);
  });

  it("seed dos demais cargos é idêntico a ROLE_PERMISSIONS do rbac-core", () => {
    for (const role of ROLES.filter((r) => r !== "proprietario" && r !== "administrador")) {
      const seeded = [...(matrix.get(role) ?? new Map())].flatMap(
        ([resource, actions]: [string, string[]]) =>
          actions.map((action) => `${resource}.${action}`),
      );
      expect(new Set(seeded), role).toEqual(
        // reports.* entrou na Fase 36 (migration 0027), fora do seed da 0019.
        new Set(
          ROLE_PERMISSIONS[role as keyof typeof ROLE_PERMISSIONS].filter(
            (p) => !p.startsWith("reports."),
          ),
        ),
      );
    }
  });

  it("menor privilégio: custo, funcionários e aprovação financeira restritos", () => {
    for (const role of [
      "gerente",
      "estoquista",
      "separador",
      "atendimento",
      "entregador",
      "marketing",
    ]) {
      expect(matrix.get(role)!.has("costs"), `${role} sem costs`).toBe(false);
    }
    expect(matrix.get("gerente")!.get("employees")).toEqual(["view"]);
    expect(matrix.get("gerente")!.get("refunds")).not.toContain("approve");
    expect([...matrix.get("entregador")!.keys()]).toEqual(["deliveries"]);
    expect(matrix.get("separador")!.has("customers")).toBe(false);
    expect(matrix.get("marketing")!.get("media")).not.toContain("delete");
    expect(matrix.get("financeiro")!.get("refunds")).toContain("approve");
  });

  it("nenhuma linha da matriz inventa recurso/ação fora do catálogo", () => {
    for (const [role, grants] of matrix) {
      expect(ROLES, `cargo ${role}`).toContain(role);
      for (const [resource, actions] of grants) {
        expect(RESOURCES, `recurso ${resource}`).toContain(resource);
        for (const action of actions) expect(ACTIONS).toContain(action);
      }
    }
  });
});

describe("migration 0019 — backfill e funções", () => {
  it("admin legado vira administrador ativo preservando user_roles", () => {
    expect(sql).toContain("FROM public.user_roles ur");
    expect(sql).toContain("WHERE ur.role = 'admin'");
    expect(sql).toContain("JOIN public.rbac_roles r ON r.slug = 'administrador'");
    expect(sql).toContain("ON CONFLICT (user_id) DO NOTHING");
    expect(sql).not.toMatch(/DELETE FROM public\.user_roles/);
    expect(sql).not.toMatch(/UPDATE public\.user_roles/);
    // Nenhum admin legado é promovido a proprietário automaticamente.
    const backfill = sql.slice(
      sql.indexOf(
        "INSERT INTO public.employee_access (user_id, email, display_name, role_id, status)",
      ),
      sql.indexOf("'rbac.seeded'"),
    );
    expect(backfill).not.toContain("'proprietario'");
  });

  it("has_permission é definer, search_path fixo e só funcionário ativo", () => {
    const fn = sqlFunction("has_permission");
    expect(fn).toContain("SECURITY DEFINER SET search_path = public");
    expect(fn).toContain("ea.status = 'active'");
    expect(fn).toContain("split_part(_permission, '.', 1)");
    // Legado não entra escondido: quem quer compatibilidade usa OR.
    expect(fn).not.toContain("has_role");
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.has_permission(uuid, text) TO authenticated",
    );
    expect(sql).toContain(
      "REVOKE EXECUTE ON FUNCTION public.has_permission(uuid, text) FROM public, anon",
    );
  });

  it("current_employee_role devolve slug só de funcionário ativo", () => {
    const fn = sqlFunction("current_employee_role");
    expect(fn).toContain("SECURITY DEFINER SET search_path = public");
    expect(fn).toContain("ea.user_id = auth.uid() AND ea.status = 'active'");
  });
});

describe("migration 0019 — guards", () => {
  it("anti auto-elevação por subconjunto, com exceção proprietario/legado", () => {
    const fn = sqlFunction("rbac_assert_can_grant_role");
    expect(fn).toContain("rbac_actor_is_privileged(_actor_id)");
    expect(fn).toContain("v_slug IN ('proprietario', 'administrador')");
    expect(fn).toContain("NOT public.has_permission(_actor_id, p.resource || '.' || p.action)");
    expect(fn).toContain("permission_escalation_forbidden");
    expect(sqlFunction("rbac_actor_is_privileged")).toContain("has_role(_actor_id, 'admin')");
    // Guard dispara em acesso, convite e matriz.
    expect(sql).toContain("CREATE TRIGGER employee_access_guard");
    expect(sql).toContain("CREATE TRIGGER employee_invites_guard");
    expect(sql).toContain("CREATE TRIGGER rbac_role_permissions_guard");
  });

  it("último proprietário ativo não sai, desativa nem rebaixa", () => {
    const guard = sqlFunction("guard_employee_access");
    expect(guard).toContain("last_proprietario");
    expect(guard).toContain("TG_OP = 'DELETE'");
    expect(guard).toContain("NEW.status <> 'active' OR v_new_slug <> 'proprietario'");
    expect(guard).toContain("employee_self_change_forbidden");
  });

  it("auditoria imutável e details sem chaves de PII sensível", () => {
    expect(sqlFunction("guard_rbac_audit_immutable")).toContain("rbac_audit_immutable");
    expect(sql).toContain("BEFORE UPDATE OR DELETE ON public.rbac_audit_log");
    expect(sql).toContain("GRANT SELECT, INSERT ON public.rbac_audit_log TO service_role");
    for (const key of ["password", "token", "cpf", "email", "secret"]) {
      expect(sql).toContain(`'${key}'`);
    }
    // Nenhuma RPC audita e-mail/token: details só slug/status/permissão.
    for (const line of sql
      .split("\n")
      .filter((l) => l.includes("jsonb_build_object") && l.includes("'role'"))) {
      expect(line).not.toContain("email");
      expect(line).not.toContain("token");
    }
  });

  it("proprietário e cargos de sistema imutáveis pela API", () => {
    expect(sqlFunction("guard_role_permission")).toContain("proprietario_permissions_immutable");
    expect(sqlFunction("guard_rbac_role")).toContain("system_role_immutable");
  });
});

describe("migration 0019 — RPCs", () => {
  const ADMIN_RPCS = [
    "admin_invite_employee",
    "admin_revoke_employee_invite",
    "admin_set_employee_access",
    "admin_set_role_permission",
  ];

  it("RPCs admin exigem employees.administer ou admin legado, sem anon", () => {
    for (const rpc of ADMIN_RPCS) {
      const fn = sqlFunction(rpc);
      expect(fn, rpc).toContain("SECURITY DEFINER SET search_path = public");
      expect(fn, rpc).toContain("has_permission(v_actor, 'employees.administer')");
      expect(fn, rpc).toContain("has_role(v_actor, 'admin')");
      expect(sql).toMatch(
        new RegExp(`REVOKE EXECUTE ON FUNCTION public\\.${rpc}\\([^)]*\\) FROM public, anon`),
      );
    }
  });

  it("convite grava só SHA-256 e devolve o token uma vez", () => {
    const fn = sqlFunction("admin_invite_employee");
    expect(fn).toContain("encode(sha256(convert_to(v_token, 'UTF8')), 'hex')");
    expect(fn).toContain("employee_already_active");
    expect(fn).toContain("SET revoked_at = now()");
    // sha256 nativo do Postgres: sem depender de pgcrypto/schema.
    expect(sql).not.toContain("CREATE EXTENSION");
    expect(sql).not.toContain("digest(");
  });

  it("aceite exige token válido, prazo, não revogado/usado e e-mail do auth", () => {
    const fn = sqlFunction("accept_employee_invite");
    expect(fn).toContain("authentication_required");
    expect(fn).toContain("encode(sha256(convert_to(_token, 'UTF8')), 'hex')");
    expect(fn).toContain("FOR UPDATE");
    expect(fn).toContain("invite_already_used");
    expect(fn).toContain("invite_revoked");
    expect(fn).toContain("invite_expired");
    expect(fn).toContain("invite_email_mismatch");
    expect(fn).toContain("FROM auth.users WHERE id = v_user");
    expect(fn).toContain("employee_access_exists");
    expect(fn).toContain("set_config('app.rbac_invite_accept', '1', true)");
    // Sem autoatribuição pública: anon não executa.
    expect(sql).toContain(
      "REVOKE EXECUTE ON FUNCTION public.accept_employee_invite(text) FROM public, anon",
    );
    expect(sql).not.toMatch(
      /GRANT EXECUTE ON FUNCTION public\.accept_employee_invite\(text\) TO anon/,
    );
  });

  it("toda escrita das RPCs audita", () => {
    for (const action of [
      "employee_invite.created",
      "employee_invite.revoked",
      "employee_invite.accepted",
      "employee_access.updated",
      "role_permission.granted",
      "role_permission.revoked",
    ]) {
      expect(sql).toContain(`'${action}'`);
    }
  });
});

describe("migration 0019 — RLS de leitura e storage", () => {
  it("leitura própria ou employees.view; convites/auditoria restritos", () => {
    expect(sql).toContain('"Funcionários: leitura própria ou employees.view"');
    expect(sql).toContain("user_id = (select auth.uid())");
    expect(sql).toContain("has_permission((select auth.uid()), 'employees.view')");
    expect(sql).toContain('"Convites: leitura employees.administer"');
    expect(sql).toContain('"Auditoria RBAC: leitura audit.view"');
    expect(sql).toContain("has_permission((select auth.uid()), 'audit.view')");
  });

  it("storage product-images: media.* OU admin legado, nomes da 0009", () => {
    for (const [policy, permission] of [
      ["Mídias: admin envia", "media.create"],
      ["Mídias: admin edita", "media.edit"],
      ["Mídias: admin apaga", "media.delete"],
    ]) {
      expect(sql).toContain(`DROP POLICY IF EXISTS "${policy}" ON storage.objects`);
      expect(sql).toContain(`CREATE POLICY "${policy}" ON storage.objects`);
      expect(sql).toContain(`has_permission((select auth.uid()), '${permission}')`);
    }
    expect(sql).toContain("OR (select public.has_role((select auth.uid()), 'admin'))");
    // Policies permissivas legadas removidas e restrição de extensão mantida.
    expect(sql).toContain(
      'DROP POLICY IF EXISTS "Admins upload product images" ON storage.objects',
    );
    expect(sql).toContain("name ~* '\\.(jpe?g|png|webp|gif|avif)$'");
    // Leitura pública do bucket (0009) não é recriada nem removida aqui.
    expect(sql).not.toContain('DROP POLICY IF EXISTS "Mídias: leitura pública do bucket"');
  });
});
