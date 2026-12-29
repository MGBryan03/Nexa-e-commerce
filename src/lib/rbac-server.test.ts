import { describe, expect, it } from "vitest";
import {
  accessHasPermission,
  assertPermission,
  assertPermissionSubset,
  getAccessFromDb,
  isMissingRbacMigrationError,
  normalizeAuditRow,
  normalizeInviteRow,
  slugifyRoleName,
  type LooseDb,
  type LooseQuery,
  type LooseResult,
} from "./rbac-server";

/**
 * Fase 29 parte C — acesso efetivo e anti-elevação no servidor, com
 * banco fake (sem Supabase). O contrato de tabelas é o da migration
 * 0019: employee_access + rbac_roles + matriz normalizada.
 */

type Row = Record<string, unknown>;

interface FakeOptions {
  legacyAdmin?: boolean;
  missingTables?: string[];
  tables?: Record<string, Row[]>;
}

function fakeDb(options: FakeOptions = {}): LooseDb {
  const missing = new Set(options.missingTables ?? []);
  const tables = options.tables ?? {};
  const missingError = {
    code: "42P01",
    message: 'relation "public.employee_access" does not exist',
  };

  function query(table: string): LooseQuery {
    const filters: [string, unknown][] = [];
    const run = (): LooseResult => {
      if (missing.has(table)) return { data: null, error: missingError };
      const rows = (tables[table] ?? []).filter((row) =>
        filters.every(([column, value]) => row[column] === value),
      );
      return { data: rows, error: null };
    };
    const q: LooseQuery = {
      select: () => q,
      eq: (column, value) => {
        filters.push([column, value]);
        return q;
      },
      is: () => q,
      in: () => q,
      order: () => q,
      limit: () => q,
      maybeSingle: async () => {
        const result = run();
        if (result.error) return result;
        const rows = result.data as Row[];
        return { data: rows[0] ?? null, error: null };
      },
      single: async () => {
        const result = run();
        if (result.error) return result;
        return { data: (result.data as Row[])[0] ?? null, error: null };
      },
      then: (onFulfilled, onRejected) => Promise.resolve(run()).then(onFulfilled, onRejected),
    };
    return q;
  }

  return {
    from: (table: string) => query(table),
    rpc: async (fn: string) => {
      if (fn === "has_role") return { data: !!options.legacyAdmin, error: null };
      return { data: null, error: { code: "42883", message: `function ${fn} does not exist` } };
    },
  } as LooseDb;
}

const GERENTE_TABLES: Record<string, Row[]> = {
  employee_access: [
    {
      user_id: "user-gerente",
      email: "gerente@loja.com",
      display_name: "Gerente",
      role_id: "role-gerente",
      status: "active",
    },
  ],
  rbac_roles: [{ id: "role-gerente", slug: "gerente", name: "Gerente", is_system: true }],
  rbac_permissions: [
    { id: "p1", resource: "dashboard", action: "view" },
    { id: "p2", resource: "orders", action: "view" },
    { id: "p3", resource: "employees", action: "view" },
  ],
  rbac_role_permissions: [
    { role_id: "role-gerente", permission_id: "p1" },
    { role_id: "role-gerente", permission_id: "p2" },
  ],
};

describe("slugifyRoleName (formato do CHECK da 0019)", () => {
  it("remove acentos e usa underscore, sem hífen", () => {
    expect(slugifyRoleName("Conferente Noturno")).toBe("conferente_noturno");
    expect(slugifyRoleName("Açougue & Frios!")).toBe("acougue_frios");
    expect(slugifyRoleName("  Supervisor  ")).toBe("supervisor");
  });
});

describe("anti auto-elevação (assertPermissionSubset)", () => {
  const gerente = { permissions: ["orders.view", "employees.view"], roleSlug: "gerente" };

  it("aceita subconjunto das próprias permissões", () => {
    expect(() => assertPermissionSubset(gerente, ["orders.view"])).not.toThrow();
    expect(() => assertPermissionSubset(gerente, [])).not.toThrow();
  });

  it("barra conceder permissão que o ator não tem", () => {
    expect(() => assertPermissionSubset(gerente, ["employees.administer"])).toThrow(
      /só pode conceder/,
    );
  });

  it("barra permissão inexistente mesmo para proprietário", () => {
    const owner = { permissions: [], roleSlug: "proprietario" };
    expect(() => assertPermissionSubset(owner, ["orders.view"])).not.toThrow();
    expect(() => assertPermissionSubset(owner, ["orders.voar"])).toThrow(/inexistente/);
  });
});

describe("getAccessFromDb sem a migration aplicada", () => {
  const missing = ["employee_access"];

  it("admin legado tem todas as permissões e migrationApplied=false", async () => {
    const access = await getAccessFromDb(
      fakeDb({ legacyAdmin: true, missingTables: missing }),
      "user-admin",
    );
    expect(access.isStaff).toBe(true);
    expect(access.isLegacyAdmin).toBe(true);
    expect(access.migrationApplied).toBe(false);
    expect(access.roleSlug).toBeNull();
    expect(accessHasPermission(access.permissions, "employees.administer")).toBe(true);
    expect(accessHasPermission(access.permissions, "audit.view")).toBe(true);
  });

  it("quem não é admin legado não entra", async () => {
    const access = await getAccessFromDb(fakeDb({ missingTables: missing }), "user-cliente");
    expect(access.isStaff).toBe(false);
    expect(access.permissions).toEqual([]);
  });
});

describe("getAccessFromDb com a migration aplicada", () => {
  it("funcionário ativo vale pela matriz do banco", async () => {
    const access = await getAccessFromDb(fakeDb({ tables: GERENTE_TABLES }), "user-gerente");
    expect(access.isStaff).toBe(true);
    expect(access.migrationApplied).toBe(true);
    expect(access.roleSlug).toBe("gerente");
    expect(access.permissions).toEqual(["dashboard.view", "orders.view"]);
  });

  it("admin legado ativo (backfill administrador) mantém acesso total", async () => {
    const tables: Record<string, Row[]> = {
      employee_access: [
        {
          user_id: "user-admin",
          email: "dono@loja.com",
          role_id: "role-admin",
          status: "active",
        },
      ],
      rbac_roles: [
        { id: "role-admin", slug: "administrador", name: "Administrador", is_system: true },
      ],
    };
    const access = await getAccessFromDb(fakeDb({ legacyAdmin: true, tables }), "user-admin");
    expect(access.isStaff).toBe(true);
    expect(access.roleSlug).toBe("administrador");
    expect(accessHasPermission(access.permissions, "employees.delete")).toBe(true);
  });

  it("revogado não entra, mesmo com papel legado", async () => {
    const tables: Record<string, Row[]> = {
      employee_access: [
        { user_id: "user-x", email: "x@loja.com", role_id: "role-admin", status: "revoked" },
      ],
      rbac_roles: [
        { id: "role-admin", slug: "administrador", name: "Administrador", is_system: true },
      ],
    };
    const access = await getAccessFromDb(fakeDb({ legacyAdmin: true, tables }), "user-x");
    expect(access.isStaff).toBe(false);
    expect(access.permissions).toEqual([]);
  });

  it("cliente sem linha de funcionário não entra", async () => {
    const access = await getAccessFromDb(fakeDb({ tables: GERENTE_TABLES }), "user-cliente");
    expect(access.isStaff).toBe(false);
    expect(access.migrationApplied).toBe(true);
  });
});

describe("assertPermission (barreira gradual)", () => {
  it("passa para quem tem a permissão e barra quem não tem", async () => {
    const db = fakeDb({ tables: GERENTE_TABLES });
    await expect(assertPermission(db, "user-gerente", "dashboard.view")).resolves.toMatchObject({
      roleSlug: "gerente",
    });
    await expect(assertPermission(db, "user-gerente", "employees.administer")).rejects.toThrow(
      /não tem permissão/,
    );
  });

  it("admin legado passa antes da migration (fallback)", async () => {
    const db = fakeDb({ legacyAdmin: true, missingTables: ["employee_access"] });
    await expect(assertPermission(db, "user-admin", "dashboard.view")).resolves.toMatchObject({
      migrationApplied: false,
    });
  });
});

describe("normalização de convite e auditoria", () => {
  it("status do convite deriva de aceite/revogação/expiração", () => {
    const base = { id: "i1", email: "a@b.com", expires_at: "2999-01-01T00:00:00Z" };
    expect(normalizeInviteRow(base, "gerente")?.status).toBe("pending");
    expect(
      normalizeInviteRow({ ...base, accepted_at: "2026-01-01T00:00:00Z" }, "gerente")?.status,
    ).toBe("accepted");
    expect(
      normalizeInviteRow({ ...base, revoked_at: "2026-01-01T00:00:00Z" }, "gerente")?.status,
    ).toBe("revoked");
    expect(
      normalizeInviteRow({ ...base, expires_at: "2000-01-01T00:00:00Z" }, "gerente")?.status,
    ).toBe("expired");
  });

  it("auditoria expõe ator, entidade e alvo de details.subject_user_id", () => {
    const entry = normalizeAuditRow({
      id: "a1",
      actor_id: "actor-1",
      action: "employee_access.updated",
      entity_type: "employee_access",
      entity_id: "access-1",
      details: { role: "gerente", status: "active", subject_user_id: "user-9" },
      created_at: "2026-12-29T12:00:00Z",
    });
    expect(entry?.actorUserId).toBe("actor-1");
    expect(entry?.targetUserId).toBe("user-9");
    expect(entry?.entityType).toBe("employee_access");
  });

  it("erro de tabela/função ausente é migration não aplicada", () => {
    expect(isMissingRbacMigrationError({ code: "42P01", message: "does not exist" })).toBe(true);
    expect(isMissingRbacMigrationError({ code: "PGRST202", message: "schema cache" })).toBe(true);
    expect(isMissingRbacMigrationError({ code: "23505", message: "duplicate key" })).toBe(false);
    expect(isMissingRbacMigrationError(null)).toBe(false);
  });
});
