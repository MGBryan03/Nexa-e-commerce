import { redactForLog } from "@/lib/security-core";
import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { isPermission, isRbacRoleSlug } from "@/lib/rbac-core";
import {
  PRIVILEGED_ROLE_SLUGS,
  RBAC_MIGRATION_MESSAGE,
  RBAC_TABLES,
  accessHasPermission,
  assertPermission,
  assertPermissionSubset,
  coreRoles,
  dbFail,
  getAccessFromDb,
  isMissingRbacMigrationError,
  isOwnerRoleSlug,
  loadRolePermissionMap,
  looseDb,
  normalizeAuditRow,
  normalizeEmployeeRow,
  normalizeInviteRow,
  prettifySlug,
  slugifyRoleName,
  type DbError,
  type EmployeeStatus,
  type LooseDb,
  type RbacAccess,
  type RbacAuditEntry,
  type RbacEmployee,
  type RbacInvite,
  type RbacRole,
} from "@/lib/rbac-server";

/**
 * Fase 29 — server functions de RBAC (funcionários, cargos, convites,
 * auditoria). Todas com `requireSupabaseAuth` e permissão validada no
 * servidor via `assertPermission` (src/lib/rbac-server.ts) — esconder
 * botão na UI nunca é a trava.
 *
 * Escrita só pelas RPCs SECURITY DEFINER da migration 0019 (authenticated
 * não tem grant direto nas tabelas): admin_invite_employee,
 * admin_set_employee_access, admin_set_role_permission,
 * accept_employee_invite. As RPCs auditam em rbac_audit_log e os guards
 * do banco repetem anti-elevação/último proprietário; aqui as mesmas
 * regras são checadas antes para erro claro em português:
 * - ator só concede subconjunto das próprias permissões;
 * - proprietario/administrador só proprietário ou admin legado concede;
 * - ninguém altera o próprio cargo/status;
 * - último proprietário ativo nunca é demovido/desativado/revogado;
 * - cargo proprietario não é editável (matriz imutável pela API).
 *
 * Permissões exigidas (matriz em rbac-core.ts / seed da 0019):
 * - leitura da tela: `employees.view` (auditoria: `audit.view`);
 * - convidar/trocar cargo/ativar/desativar/editar matriz:
 *   `employees.administer`;
 * - revogar: `employees.delete` (mais restrito que a RPC, de propósito:
 *   revogar é a ação destrutiva e a matriz reserva o delete).
 *
 * Convite: o token é gerado na RPC, devolvido UMA vez a quem convidou
 * e gravado no banco só como SHA-256; nunca logar o retorno. Sem a
 * migration aplicada, leitura cai no fallback do admin legado
 * (`migrationApplied=false`) e mutação é erro honesto.
 *
 * Cargo personalizado vai pela RPC `admin_create_role` da 0019.
 */

export type { RbacAccess, RbacAuditEntry, RbacEmployee, RbacInvite, RbacRole };

type Row = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Validação de entrada (estrita, mensagens em português)
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Dados inválidos.");
  return value as Row;
}

function reqString(value: unknown, label: string, max = 200): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max)
    throw new Error(`${label} inválido.`);
  return value.trim();
}

function reqPermissions(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 200) throw new Error("Lista de permissões inválida.");
  const permissions = [...new Set(value.map((v) => reqString(v, "Permissão", 60)))];
  const invalid = permissions.filter((p) => !isPermission(p));
  if (invalid.length) throw new Error(`Permissão inexistente: ${invalid.join(", ")}.`);
  return permissions;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// ---------------------------------------------------------------------------
// Erros das RPCs da 0019 → português
// ---------------------------------------------------------------------------

const RPC_ERROR_MESSAGES: Record<string, string> = {
  forbidden: "Você não tem permissão para esta ação no painel.",
  invalid_email: "E-mail inválido.",
  invalid_expiry: "Validade do convite inválida.",
  invalid_status: "Status inválido.",
  role_not_found: "Cargo não encontrado.",
  permission_not_found: "Permissão inexistente.",
  employee_already_active: "Este e-mail já é de um funcionário ativo.",
  invite_not_pending: "Este convite não está mais pendente.",
  invite_invalid: "Convite não encontrado. Confira o token recebido.",
  invite_already_used: "Este convite já foi aceito.",
  invite_revoked: "Este convite foi substituído por um novo. Use o token mais recente.",
  invite_expired: "Este convite expirou. Peça um novo convite à loja.",
  invite_email_mismatch:
    "Este convite é para outro e-mail. Entre com o e-mail convidado para aceitar.",
  employee_access_exists:
    "Você já é funcionário ativo; troca de cargo é feita por quem administra a equipe.",
  authentication_required: "Entre na sua conta para aceitar o convite.",
  user_not_found: "Usuário não encontrado.",
  permission_escalation_forbidden:
    "Você só pode conceder cargos e permissões dentro do seu próprio acesso.",
  last_proprietario: "O último proprietário ativo não pode perder o acesso de proprietário.",
  employee_self_change_forbidden: "Você não pode alterar o próprio cargo ou status.",
  system_role_immutable: "Cargo do sistema não pode ser alterado dessa forma.",
  rbac_audit_immutable: "A auditoria é imutável.",
  proprietario_permissions_immutable:
    "As permissões do cargo proprietário são fixas (acesso total).",
};

function rpcFail(where: string, error: DbError, fallback: string): never {
  if (isMissingRbacMigrationError(error)) throw new Error(RBAC_MIGRATION_MESSAGE);
  const message = (error.message ?? "").toLowerCase();
  for (const [code, text] of Object.entries(RPC_ERROR_MESSAGES))
    if (message.includes(code)) throw new Error(text);
  dbFail(where, error, fallback);
}

async function callRpc(
  db: LooseDb,
  where: string,
  fn: string,
  args: Record<string, unknown>,
  fallback: string,
): Promise<Row> {
  const { data, error } = await db.rpc(fn, args);
  if (error) rpcFail(where, error, fallback);
  return data && typeof data === "object" && !Array.isArray(data) ? (data as Row) : {};
}

// ---------------------------------------------------------------------------
// Leituras internas (sob RLS)
// ---------------------------------------------------------------------------

interface RoleRow {
  id: string;
  slug: string;
  name: string;
  isSystem: boolean;
}

async function loadRoleRows(db: LooseDb): Promise<RoleRow[] | null> {
  const { data, error } = await db
    .from<Row[]>(RBAC_TABLES.roles)
    .select("id, slug, name, is_system")
    .limit(500);
  if (error) {
    if (isMissingRbacMigrationError(error)) return null;
    dbFail("listRoles", error, "Não foi possível carregar os cargos.");
  }
  const rows: RoleRow[] = [];
  for (const row of data ?? []) {
    const id = typeof row["id"] === "string" ? row["id"] : null;
    const slug = typeof row["slug"] === "string" ? row["slug"] : null;
    if (!id || !slug) continue;
    rows.push({
      id,
      slug,
      name: typeof row["name"] === "string" && row["name"] ? row["name"] : prettifySlug(slug),
      isSystem: row["is_system"] === true,
    });
  }
  const order = new Map(coreRoles().map((r, i) => [r.slug, i]));
  rows.sort(
    (a, b) =>
      (order.get(a.slug) ?? 999) - (order.get(b.slug) ?? 999) || a.name.localeCompare(b.name),
  );
  return rows;
}

async function loadRoles(db: LooseDb): Promise<RbacRole[]> {
  const [rows, map] = await Promise.all([loadRoleRows(db), loadRolePermissionMap(db)]);
  if (!rows) return coreRoles();
  return rows.map((row) => ({
    slug: row.slug,
    name: row.name,
    isSystem: row.isSystem,
    permissions: map?.get(row.id) ?? [],
  }));
}

async function loadEmployees(
  db: LooseDb,
  slugByRoleId: Map<string, string>,
): Promise<RbacEmployee[]> {
  const { data, error } = await db
    .from<Row[]>(RBAC_TABLES.employees)
    .select("*")
    .order("created_at", { ascending: true })
    .limit(1000);
  if (error) dbFail("listEmployees", error, "Não foi possível carregar os funcionários.");
  return (data ?? [])
    .map((row) => normalizeEmployeeRow(row, slugByRoleId.get(String(row["role_id"])) ?? ""))
    .filter((e): e is RbacEmployee => e !== null);
}

async function loadInvites(db: LooseDb, slugByRoleId: Map<string, string>): Promise<RbacInvite[]> {
  // RLS: convites só são legíveis com employees.administer (ou legado);
  // sem isso a lista volta vazia do banco, sem erro.
  const { data, error } = await db
    .from<Row[]>(RBAC_TABLES.invites)
    .select("*")
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) {
    if (isMissingRbacMigrationError(error)) return [];
    dbFail("listInvites", error, "Não foi possível carregar os convites.");
  }
  return (data ?? [])
    .map((row) => normalizeInviteRow(row, slugByRoleId.get(String(row["role_id"])) ?? ""))
    .filter((i): i is RbacInvite => i !== null);
}

async function loadAudit(db: LooseDb): Promise<RbacAuditEntry[]> {
  const { data, error } = await db
    .from<Row[]>(RBAC_TABLES.audit)
    .select("*")
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) {
    if (isMissingRbacMigrationError(error)) return [];
    dbFail("listAudit", error, "Não foi possível carregar a auditoria.");
  }
  return (data ?? []).map(normalizeAuditRow).filter((a): a is RbacAuditEntry => a !== null);
}

async function findRole(db: LooseDb, slug: string): Promise<RbacRole> {
  const roles = await loadRoles(db);
  const role = roles.find((r) => r.slug === slug);
  if (!role) throw new Error("Cargo não encontrado.");
  return role;
}

async function findEmployee(db: LooseDb, userId: string): Promise<RbacEmployee> {
  const rows = await loadRoleRows(db);
  const slugByRoleId = new Map((rows ?? []).map((r) => [r.id, r.slug]));
  const { data, error } = await db
    .from<Row>(RBAC_TABLES.employees)
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) dbFail("findEmployee", error, "Não foi possível carregar o funcionário.");
  const employee = data
    ? normalizeEmployeeRow(data, slugByRoleId.get(String(data["role_id"])) ?? "")
    : null;
  if (!employee) throw new Error("Funcionário não encontrado.");
  return employee;
}

/** Ator de mutação: permissão + migration aplicada (erro honesto sem ela). */
async function requireActor(db: LooseDb, userId: string, permission: string): Promise<RbacAccess> {
  const access = await assertPermission(db, userId, permission);
  if (!access.migrationApplied) throw new Error(RBAC_MIGRATION_MESSAGE);
  return access;
}

/** Proprietário de fato: cargo proprietário ou admin legado (exceção da 0019). */
function actorIsPrivileged(access: RbacAccess): boolean {
  return isOwnerRoleSlug(access.roleSlug) || access.isLegacyAdmin;
}

function assertCanGrantRole(access: RbacAccess, role: RbacRole): void {
  if (PRIVILEGED_ROLE_SLUGS.has(role.slug) && !actorIsPrivileged(access))
    throw new Error(
      "Somente um proprietário (ou o administrador legado) pode conceder os cargos proprietário e administrador.",
    );
  assertPermissionSubset(access, role.permissions);
}

function assertNotSelf(actorId: string, targetUserId: string): void {
  if (actorId === targetUserId) throw new Error("Você não pode alterar o próprio cargo ou status.");
}

/** Último proprietário ativo é intocável também nesta camada (banco repete). */
async function guardLastOwner(
  db: LooseDb,
  target: RbacEmployee,
  removingOwnerAccess: boolean,
): Promise<void> {
  if (!removingOwnerAccess || !target.active || !isOwnerRoleSlug(target.roleSlug)) return;
  const rows = await loadRoleRows(db);
  const slugByRoleId = new Map((rows ?? []).map((r) => [r.id, r.slug]));
  const employees = await loadEmployees(db, slugByRoleId);
  const activeOwners = employees.filter((e) => e.active && isOwnerRoleSlug(e.roleSlug));
  if (activeOwners.length <= 1)
    throw new Error("O último proprietário ativo não pode perder o acesso de proprietário.");
}

async function setEmployeeAccess(
  db: LooseDb,
  userId: string,
  roleSlug: string,
  status: EmployeeStatus,
): Promise<void> {
  await callRpc(
    db,
    "setEmployeeAccess",
    "admin_set_employee_access",
    { _user_id: userId, _role_slug: roleSlug, _status: status },
    "Não foi possível atualizar o funcionário.",
  );
}

// ---------------------------------------------------------------------------
// Leitura
// ---------------------------------------------------------------------------

export const getMyAccess = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<RbacAccess> => {
    return getAccessFromDb(context.supabase, context.userId);
  });

export interface ListRbacResult {
  roles: RbacRole[];
  employees: RbacEmployee[];
  invites: RbacInvite[];
  audit: RbacAuditEntry[];
  migrationApplied: boolean;
  /** Ator pode administrar (convidar/editar): UI liga/desliga ações. */
  canAdminister: boolean;
  canRevoke: boolean;
}

export const listRbac = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<ListRbacResult> => {
    const db = looseDb(context.supabase);
    const access = await getAccessFromDb(db, context.userId);
    const canEmployees =
      access.isStaff && accessHasPermission(access.permissions, "employees.view");
    const canAudit = access.isStaff && accessHasPermission(access.permissions, "audit.view");
    if (!canEmployees && !canAudit)
      throw new Error("Você não tem permissão para ver funcionários ou auditoria.");
    const canAdminister = accessHasPermission(access.permissions, "employees.administer");
    const canRevoke = accessHasPermission(access.permissions, "employees.delete");

    if (!access.migrationApplied) {
      // Matriz do sistema é real (core); funcionários/convites/auditoria
      // ainda não existem neste ambiente — listas vazias + flag.
      return {
        roles: canEmployees ? coreRoles() : [],
        employees: [],
        invites: [],
        audit: [],
        migrationApplied: false,
        canAdminister: false,
        canRevoke: false,
      };
    }

    const roleRows = (await loadRoleRows(db)) ?? [];
    const slugByRoleId = new Map(roleRows.map((r) => [r.id, r.slug]));
    const [roles, employees, invites, audit] = await Promise.all([
      canEmployees ? loadRoles(db) : Promise.resolve([] as RbacRole[]),
      canEmployees ? loadEmployees(db, slugByRoleId) : Promise.resolve([] as RbacEmployee[]),
      canEmployees ? loadInvites(db, slugByRoleId) : Promise.resolve([] as RbacInvite[]),
      canAudit ? loadAudit(db) : Promise.resolve([] as RbacAuditEntry[]),
    ]);
    return {
      roles,
      employees,
      invites,
      audit,
      migrationApplied: true,
      canAdminister,
      canRevoke,
    };
  });

// ---------------------------------------------------------------------------
// Mutações (via RPCs da 0019)
// ---------------------------------------------------------------------------

export const inviteEmployee = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { email: string; roleSlug: string }) => {
    const row = asRecord(d);
    const email = reqString(row["email"], "E-mail", 200).toLowerCase();
    if (!EMAIL_RE.test(email)) throw new Error("E-mail inválido.");
    return { email, roleSlug: reqString(row["roleSlug"], "Cargo", 60) };
  })
  .handler(async ({ context, data }) => {
    const db = looseDb(context.supabase);
    const access = await requireActor(db, context.userId, "employees.administer");
    const role = await findRole(db, data.roleSlug);
    assertCanGrantRole(access, role);
    const result = await callRpc(
      db,
      "inviteEmployee",
      "admin_invite_employee",
      { _email: data.email, _role_slug: role.slug, _expires_in_hours: 72 },
      "Não foi possível criar o convite.",
    );
    const token = typeof result["token"] === "string" ? result["token"] : null;
    if (!token) throw new Error("O servidor não devolveu o token do convite. Tente de novo.");
    // Token em claro só nesta resposta, uma única vez. Nunca logar.
    return {
      token,
      email: data.email,
      roleSlug: role.slug,
      expiresAt: typeof result["expires_at"] === "string" ? result["expires_at"] : null,
    };
  });

export const createRole = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { name: string; permissions: string[] }) => {
    const row = asRecord(d);
    return {
      name: reqString(row["name"], "Nome do cargo", 60),
      permissions: reqPermissions(row["permissions"]),
    };
  })
  .handler(async ({ context, data }): Promise<RbacRole> => {
    const db = looseDb(context.supabase);
    const access = await requireActor(db, context.userId, "employees.administer");
    assertPermissionSubset(access, data.permissions);
    const slug = slugifyRoleName(data.name);
    if (slug.length < 2 || !/^[a-z]/.test(slug))
      throw new Error("Nome do cargo inválido: use letras, começando por uma letra.");
    if (isRbacRoleSlug(slug))
      throw new Error("Este nome corresponde a um cargo do sistema; escolha outro.");
    const roles = await loadRoles(db);
    if (roles.some((r) => r.slug === slug)) throw new Error("Já existe um cargo com este nome.");

    // Criação só pela RPC da 0019; sem migration, erro honesto.
    const { data: created, error } = await db.rpc("admin_create_role", {
      _name: data.name,
      _slug: slug,
      _permissions: data.permissions,
    });
    if (error) {
      if (isMissingRbacMigrationError(error))
        throw new Error(
          "Criar cargo personalizado ainda não é possível neste ambiente: a migration da Fase 29 (0019) não foi aplicada. Nenhum cargo foi criado.",
        );
      rpcFail("createRole", error, "Não foi possível criar o cargo.");
    }
    const createdSlug =
      created && typeof created === "object" && typeof (created as Row)["slug"] === "string"
        ? ((created as Row)["slug"] as string)
        : slug;
    return { slug: createdSlug, name: data.name, permissions: data.permissions, isSystem: false };
  });

export const updateRolePermissions = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { roleSlug: string; permissions: string[] }) => {
    const row = asRecord(d);
    return {
      roleSlug: reqString(row["roleSlug"], "Cargo", 60),
      permissions: reqPermissions(row["permissions"]),
    };
  })
  .handler(async ({ context, data }): Promise<RbacRole> => {
    const db = looseDb(context.supabase);
    const access = await requireActor(db, context.userId, "employees.administer");
    if (isOwnerRoleSlug(data.roleSlug))
      throw new Error("As permissões do cargo proprietário são fixas (acesso total).");
    if (data.roleSlug === access.roleSlug && !actorIsPrivileged(access))
      throw new Error("Você não pode alterar as permissões do próprio cargo.");
    assertPermissionSubset(access, data.permissions);
    const role = await findRole(db, data.roleSlug);

    // A RPC da 0019 concede/revoga uma permissão por vez (e audita cada
    // uma): aplica só o diff. Falha no meio deixa o já aplicado gravado
    // e auditado — o erro diz isso, sem fingir atomicidade.
    const current = new Set(role.permissions);
    const next = new Set(data.permissions);
    const changes = [
      ...data.permissions.filter((p) => !current.has(p)).map((p) => ({ p, granted: true })),
      ...role.permissions.filter((p) => !next.has(p)).map((p) => ({ p, granted: false })),
    ];
    let applied = 0;
    for (const change of changes) {
      const { error } = await db.rpc("admin_set_role_permission", {
        _role_slug: role.slug,
        _permission: change.p,
        _granted: change.granted,
      });
      if (error) {
        const partial =
          applied > 0
            ? ` ${applied} alteração(ões) já foram aplicadas e auditadas antes da falha; recarregue para ver o estado atual.`
            : "";
        try {
          rpcFail("updateRolePermissions", error, "Não foi possível atualizar o cargo.");
        } catch (e) {
          throw new Error(`${e instanceof Error ? e.message : "Erro."}${partial}`);
        }
      }
      applied += 1;
    }
    return { ...role, permissions: data.permissions };
  });

export const setEmployeeRole = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { userId: string; roleSlug: string }) => {
    const row = asRecord(d);
    return {
      userId: reqString(row["userId"], "Funcionário", 80),
      roleSlug: reqString(row["roleSlug"], "Cargo", 60),
    };
  })
  .handler(async ({ context, data }) => {
    const db = looseDb(context.supabase);
    const access = await requireActor(db, context.userId, "employees.administer");
    assertNotSelf(context.userId, data.userId);
    const [target, role] = await Promise.all([
      findEmployee(db, data.userId),
      findRole(db, data.roleSlug),
    ]);
    assertCanGrantRole(access, role);
    await guardLastOwner(db, target, !isOwnerRoleSlug(role.slug));
    await setEmployeeAccess(db, data.userId, role.slug, target.status);
    return { ok: true };
  });

export const setEmployeeActive = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { userId: string; active: boolean }) => {
    const row = asRecord(d);
    if (typeof row["active"] !== "boolean") throw new Error("Status inválido.");
    return { userId: reqString(row["userId"], "Funcionário", 80), active: row["active"] };
  })
  .handler(async ({ context, data }) => {
    const db = looseDb(context.supabase);
    const access = await requireActor(db, context.userId, "employees.administer");
    assertNotSelf(context.userId, data.userId);
    const target = await findEmployee(db, data.userId);
    if (!data.active) await guardLastOwner(db, target, true);
    await setEmployeeAccess(db, data.userId, target.roleSlug, data.active ? "active" : "inactive");
    return { ok: true };
  });

export const revokeEmployee = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { userId: string }) => {
    const row = asRecord(d);
    return { userId: reqString(row["userId"], "Funcionário", 80) };
  })
  .handler(async ({ context, data }) => {
    const db = looseDb(context.supabase);
    // Revogar é a ação destrutiva: employees.delete nesta camada, mesmo
    // a RPC aceitando administer — a matriz reserva o delete.
    await requireActor(db, context.userId, "employees.delete");
    assertNotSelf(context.userId, data.userId);
    const target = await findEmployee(db, data.userId);
    await guardLastOwner(db, target, true);
    // Status 'revoked' (linha mantida): histórico/auditoria preservados
    // e a pessoa volta a ser cliente comum; a conta de login não é apagada.
    await setEmployeeAccess(db, data.userId, target.roleSlug, "revoked");
    return { ok: true };
  });

export const acceptEmployeeInvite = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { token: string }) => {
    const row = asRecord(d);
    return { token: reqString(row["token"], "Token do convite", 200) };
  })
  .handler(async ({ context, data }) => {
    const db = looseDb(context.supabase);
    // A RPC confere hash, validade, uso único e e-mail do usuário auth.
    const result = await callRpc(
      db,
      "acceptEmployeeInvite",
      "accept_employee_invite",
      { _token: data.token },
      "Não foi possível aceitar o convite.",
    );
    return {
      ok: true,
      roleSlug: typeof result["role"] === "string" ? result["role"] : null,
    };
  });
