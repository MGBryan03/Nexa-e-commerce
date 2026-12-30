import {
  ALL_PERMISSIONS,
  RBAC_ROLE_LABELS,
  ROLE_PERMISSIONS,
  canManageRole,
  hasPermission,
  isPermission,
  isRbacRoleSlug,
} from "@/lib/rbac-core";
import { assertAal2 } from "@/lib/mfa-server";

/**
 * Fase 29 — RBAC no servidor (parte C: servidor/UI).
 *
 * Este módulo é SÓ de servidor: quem importa em componente cliente deve
 * usar `import type` (tipos são apagados no bundle). A lógica pura de
 * permissões/cargos do sistema vive em `src/lib/rbac-core.ts`; o schema
 * e as travas de banco vivem na migration 0019 (outro agente):
 *
 *   rbac_roles / rbac_permissions / rbac_role_permissions (matriz)
 *   employee_access   (user_id, email, display_name, role_id, status)
 *   employee_invites  (email, role_id, token_hash, expires_at, …)
 *   rbac_audit_log    (actor_id, action, entity_type, entity_id, details)
 *
 * Escrita NUNCA é direta: authenticated não tem grant de INSERT/UPDATE/
 * DELETE nessas tabelas; toda mutação passa pelas RPCs SECURITY DEFINER
 * da migration (admin_invite_employee, admin_set_employee_access,
 * admin_set_role_permission, accept_employee_invite), que auditam e
 * aplicam os guards anti-elevação/último proprietário no banco. Aqui
 * ficam as leituras sob RLS, o cálculo do acesso efetivo e a barreira
 * gradual `assertPermission` para as server functions de domínio.
 *
 * Acesso efetivo:
 * - Sem a migration aplicada: admin legado (`has_role(admin)`) tem
 *   TODAS as permissões, `migrationApplied=false`; os demais, nenhuma.
 * - Com a migration: funcionário ativo vale pelo cargo (matriz do
 *   banco). Admin legado ativo continua com acesso total enquanto o
 *   dono não é promovido a proprietário — é o mesmo poder de exceção
 *   que os guards/policies da 0019 dão ao legado (`OR has_role(admin)`),
 *   e sem isso quem operava a loja perderia telas que a RLS de domínio
 *   ainda libera só para admin. Funcionário inativo/revogado NÃO entra,
 *   mesmo com papel legado (revogação precisa valer nesta camada).
 */

export const RBAC_TABLES = {
  roles: "rbac_roles",
  permissions: "rbac_permissions",
  rolePermissions: "rbac_role_permissions",
  employees: "employee_access",
  invites: "employee_invites",
  audit: "rbac_audit_log",
} as const;

export const RBAC_MIGRATION_MESSAGE =
  "Funcionários e permissões requerem a migration da Fase 29 (0019, RBAC), ainda não aplicada neste ambiente. O acesso atual continua sendo o de administrador legado; nenhum cargo, convite ou permissão foi criado ou simulado.";

/** Cargos que só proprietário/admin legado concedem (guard da 0019). */
export const PRIVILEGED_ROLE_SLUGS: ReadonlySet<string> = new Set([
  "proprietario",
  "administrador",
]);

export function isOwnerRoleSlug(slug: string | null | undefined): boolean {
  return slug === "proprietario";
}

// ---------------------------------------------------------------------------
// Tipos compartilhados (UI importa só os tipos)
// ---------------------------------------------------------------------------

export interface RbacAccess {
  /** Funcionário ativo (ou admin legado) com acesso ao painel. */
  isStaff: boolean;
  /** Tem o papel legado `admin` em user_roles. */
  isLegacyAdmin: boolean;
  /** Migration 0019 aplicada neste ambiente. */
  migrationApplied: boolean;
  /** Cargo do funcionário; `null` sem linha em employee_access. */
  roleSlug: string | null;
  permissions: string[];
}

export interface RbacRole {
  slug: string;
  name: string;
  permissions: string[];
  isSystem: boolean;
}

export type EmployeeStatus = "active" | "inactive" | "revoked";

export interface RbacEmployee {
  userId: string;
  email: string | null;
  name: string | null;
  roleSlug: string;
  status: EmployeeStatus;
  active: boolean;
  createdAt: string | null;
}

export interface RbacInvite {
  id: string;
  email: string;
  roleSlug: string;
  expiresAt: string | null;
  acceptedAt: string | null;
  revokedAt: string | null;
  createdAt: string | null;
  status: "pending" | "accepted" | "expired" | "revoked";
}

export interface RbacAuditEntry {
  id: string;
  actorUserId: string | null;
  action: string;
  entityType: string | null;
  entityId: string | null;
  targetUserId: string | null;
  /** Detalhes já achatados para texto (serializável p/ server function). */
  details: Record<string, string> | null;
  createdAt: string | null;
}

// ---------------------------------------------------------------------------
// Acesso "loose" ao banco (tabelas ainda fora dos types gerados)
// ---------------------------------------------------------------------------

export interface DbError {
  code?: string;
  message?: string;
}
export interface LooseResult<T = unknown> {
  data: T | null;
  error: DbError | null;
}
export interface LooseQuery<T = unknown> extends PromiseLike<LooseResult<T>> {
  select(columns?: string): LooseQuery<T>;
  eq(column: string, value: unknown): LooseQuery<T>;
  is(column: string, value: unknown): LooseQuery<T>;
  in(column: string, values: unknown[]): LooseQuery<T>;
  order(column: string, options?: { ascending?: boolean }): LooseQuery<T>;
  limit(count: number): LooseQuery<T>;
  maybeSingle(): PromiseLike<LooseResult<T>>;
  single(): PromiseLike<LooseResult<T>>;
}
export interface LooseDb {
  from<T = unknown>(table: string): LooseQuery<T>;
  rpc(fn: string, args?: Record<string, unknown>): PromiseLike<LooseResult>;
}
export const looseDb = (db: unknown): LooseDb => db as LooseDb;

type Row = Record<string, unknown>;

export function isMissingRbacMigrationError(error: DbError | null | undefined): boolean {
  if (!error) return false;
  if (["42P01", "42703", "42883", "PGRST202", "PGRST204", "PGRST205"].includes(error.code ?? ""))
    return true;
  const message = (error.message ?? "").toLowerCase();
  return (
    message.includes("does not exist") ||
    message.includes("could not find") ||
    message.includes("schema cache")
  );
}

export function dbFail(where: string, error: DbError, userMessage: string): never {
  console.error(`[rbac] ${where}`, error.code ?? "", error.message ?? "");
  throw new Error(userMessage);
}

// ---------------------------------------------------------------------------
// Normalização tolerante (core e linhas do banco)
// ---------------------------------------------------------------------------

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** Aceita string[], {key|id|value}[] ou Record<chave, …>. */
export function normalizePermissionList(value: unknown): string[] {
  const out: string[] = [];
  const push = (v: unknown) => {
    const s =
      str(v) ??
      (v && typeof v === "object"
        ? (str((v as Row)["key"]) ?? str((v as Row)["id"]) ?? str((v as Row)["value"]))
        : null);
    if (s && !out.includes(s)) out.push(s);
  };
  if (Array.isArray(value)) value.forEach(push);
  else if (value && typeof value === "object") Object.keys(value as Row).forEach(push);
  else if (typeof value === "string") value.split(/[,\s]+/).forEach(push);
  return out;
}

/** Todas as chaves de permissão conhecidas pelo core. */
export function allPermissionKeys(): string[] {
  return normalizePermissionList(ALL_PERMISSIONS as unknown);
}

/** Permissões de um cargo do sistema segundo o core (pré-migration). */
export function coreRolePermissions(slug: string): string[] | null {
  const raw = ROLE_PERMISSIONS as unknown;
  if (raw && typeof raw === "object" && slug in (raw as Row))
    return normalizePermissionList((raw as Row)[slug]);
  return null;
}

/** Cargos do sistema definidos no core, normalizados (pré-migration). */
export function coreRoles(): RbacRole[] {
  return Object.entries(ROLE_PERMISSIONS).map(([slug, permissions]) => ({
    slug,
    name: isRbacRoleSlug(slug) ? RBAC_ROLE_LABELS[slug] : prettifySlug(slug),
    permissions: normalizePermissionList(permissions),
    isSystem: true,
  }));
}

export function prettifySlug(slug: string): string {
  const s = slug.replace(/[-_]+/g, " ").trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : slug;
}

/** Slug de cargo personalizado no formato do CHECK da 0019: ^[a-z][a-z0-9_]{1,39}$ */
export function slugifyRoleName(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40)
    .replace(/_+$/g, "");
}

/**
 * Tem a permissão? Usa o `hasPermission` do core e, em paralelo, a
 * checagem direta (inclui curinga "*"), para não depender de uma
 * única assinatura.
 */
export function accessHasPermission(permissions: readonly string[], permission: string): boolean {
  if (permissions.includes("*") || permissions.includes(permission)) return true;
  try {
    return hasPermission(permissions, permission) === true;
  } catch {
    return false;
  }
}

/**
 * Anti auto-elevação: só concede subconjunto das próprias permissões
 * (regra do core, `canManageRole`; proprietário concede qualquer
 * permissão válida, permissão inexistente nunca é concedida). O banco
 * repete a trava nos guards da 0019 — aqui é erro claro antes da RPC.
 */
export function assertPermissionSubset(
  actor: Pick<RbacAccess, "permissions" | "roleSlug">,
  granted: readonly string[],
  message = "Você só pode conceder permissões que você mesmo possui.",
): void {
  const invalid = granted.filter((p) => !isPermission(p));
  if (invalid.length) throw new Error(`Permissão inexistente: ${invalid.join(", ")}.`);
  if (!canManageRole(actor.permissions, actor.roleSlug, granted)) {
    const extra = granted.filter((p) => !accessHasPermission(actor.permissions, p));
    throw new Error(`${message} Sem acesso a: ${extra.join(", ")}.`);
  }
}

export function normalizeEmployeeRow(row: Row, roleSlug: string): RbacEmployee | null {
  const userId = str(row["user_id"]);
  if (!userId) return null;
  const status: EmployeeStatus =
    row["status"] === "inactive" || row["status"] === "revoked" ? row["status"] : "active";
  return {
    userId,
    email: str(row["email"]),
    name: str(row["display_name"]),
    roleSlug,
    status,
    active: status === "active",
    createdAt: str(row["created_at"]),
  };
}

export function normalizeInviteRow(
  row: Row,
  roleSlug: string,
  now = new Date(),
): RbacInvite | null {
  const id = str(row["id"]);
  const email = str(row["email"]);
  if (!id || !email) return null;
  const expiresAt = str(row["expires_at"]);
  const acceptedAt = str(row["accepted_at"]);
  const revokedAt = str(row["revoked_at"]);
  const status: RbacInvite["status"] = acceptedAt
    ? "accepted"
    : revokedAt
      ? "revoked"
      : expiresAt && new Date(expiresAt) <= now
        ? "expired"
        : "pending";
  return {
    id,
    email,
    roleSlug,
    expiresAt,
    acceptedAt,
    revokedAt,
    createdAt: str(row["created_at"]),
    status,
  };
}

export function normalizeAuditRow(row: Row): RbacAuditEntry | null {
  const id = str(row["id"]);
  const action = str(row["action"]);
  if (!id || !action) return null;
  const details = row["details"];
  const detailsObj =
    details && typeof details === "object" && !Array.isArray(details)
      ? (details as Record<string, unknown>)
      : null;
  const flat: Record<string, string> | null = detailsObj
    ? Object.fromEntries(
        Object.entries(detailsObj).map(([k, v]) => [
          k,
          v === null || v === undefined
            ? ""
            : typeof v === "object"
              ? JSON.stringify(v)
              : String(v),
        ]),
      )
    : null;
  return {
    id,
    actorUserId: str(row["actor_id"]),
    action,
    entityType: str(row["entity_type"]),
    entityId: str(row["entity_id"]),
    targetUserId: detailsObj ? str(detailsObj["subject_user_id"]) : null,
    details: flat,
    createdAt: str(row["created_at"]),
  };
}

// ---------------------------------------------------------------------------
// Acesso do usuário atual
// ---------------------------------------------------------------------------

async function isLegacyAdmin(db: LooseDb, userId: string): Promise<boolean> {
  const { data, error } = await db.rpc("has_role", { _user_id: userId, _role: "admin" });
  if (error) {
    console.error("[rbac] has_role", error.code ?? "", error.message ?? "");
    return false;
  }
  return !!data;
}

/** Matriz do banco: role_id → permissões `resource.action`. */
export async function loadRolePermissionMap(db: LooseDb): Promise<Map<string, string[]> | null> {
  const [catalog, matrix] = await Promise.all([
    db.from<Row[]>(RBAC_TABLES.permissions).select("id, resource, action").limit(1000),
    db.from<Row[]>(RBAC_TABLES.rolePermissions).select("role_id, permission_id").limit(10000),
  ]);
  if (catalog.error || matrix.error) {
    const error = catalog.error ?? matrix.error;
    if (error && isMissingRbacMigrationError(error)) return null;
    if (error) dbFail("rolePermissionMap", error, "Não foi possível carregar as permissões.");
  }
  const permissionById = new Map<string, string>();
  for (const row of catalog.data ?? []) {
    const id = str(row["id"]);
    const resource = str(row["resource"]);
    const action = str(row["action"]);
    if (id && resource && action) permissionById.set(id, `${resource}.${action}`);
  }
  const map = new Map<string, string[]>();
  for (const row of matrix.data ?? []) {
    const roleId = str(row["role_id"]);
    const permission = permissionById.get(str(row["permission_id"]) ?? "");
    if (!roleId || !permission) continue;
    const list = map.get(roleId) ?? [];
    if (!list.includes(permission)) list.push(permission);
    map.set(roleId, list);
  }
  // Ordem canônica do core, para matriz/UI estáveis.
  const order = new Map(allPermissionKeys().map((p, i) => [p, i]));
  for (const list of map.values())
    list.sort((a, b) => (order.get(a) ?? 999) - (order.get(b) ?? 999));
  return map;
}

export async function getAccessFromDb(db: unknown, userId: string): Promise<RbacAccess> {
  const loose = looseDb(db);
  const legacy = await isLegacyAdmin(loose, userId);
  const all = allPermissionKeys();

  const emp = await loose
    .from<Row>(RBAC_TABLES.employees)
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();
  if (emp.error) {
    if (isMissingRbacMigrationError(emp.error)) {
      // Sem a migration: admin legado segue com tudo; os demais, sem acesso.
      return {
        isStaff: legacy,
        isLegacyAdmin: legacy,
        migrationApplied: false,
        roleSlug: null,
        permissions: legacy ? all : [],
      };
    }
    dbFail("getAccess", emp.error, "Não foi possível verificar seu acesso.");
  }

  if (!emp.data) {
    // Migration aplicada, sem linha de funcionário: admin legado sem
    // e-mail no backfill mantém acesso total; cliente comum não entra.
    return {
      isStaff: legacy,
      isLegacyAdmin: legacy,
      migrationApplied: true,
      roleSlug: null,
      permissions: legacy ? all : [],
    };
  }

  const roleId = str(emp.data["role_id"]) ?? "";
  const role = await loose
    .from<Row>(RBAC_TABLES.roles)
    .select("id, slug, name, is_system")
    .eq("id", roleId)
    .maybeSingle();
  if (role.error && !isMissingRbacMigrationError(role.error))
    dbFail("getAccessRole", role.error, "Não foi possível verificar seu acesso.");
  const roleSlug = role.data ? str(role.data["slug"]) : null;
  const employee = normalizeEmployeeRow(emp.data, roleSlug ?? "");

  if (!employee?.active) {
    // Inativo/revogado não entra, mesmo se ainda tiver o papel legado.
    return {
      isStaff: false,
      isLegacyAdmin: legacy,
      migrationApplied: true,
      roleSlug,
      permissions: [],
    };
  }

  if (legacy || isOwnerRoleSlug(roleSlug)) {
    // Proprietário tem tudo por definição; admin legado ativo mantém o
    // poder de exceção da 0019 até o dono ser promovido.
    return {
      isStaff: true,
      isLegacyAdmin: legacy,
      migrationApplied: true,
      roleSlug,
      permissions: all,
    };
  }

  const map = await loadRolePermissionMap(loose);
  const permissions = map?.get(roleId) ?? coreRolePermissions(roleSlug ?? "") ?? [];
  return {
    isStaff: true,
    isLegacyAdmin: legacy,
    migrationApplied: true,
    roleSlug,
    permissions,
  };
}

/**
 * Barreira gradual de permissão para server functions de domínio:
 * valida no servidor (nunca só na UI), com fallback do admin legado
 * enquanto a migration da Fase 29 não está aplicada. Devolve o acesso
 * para o chamador reaproveitar (ex.: anti auto-elevação).
 */
export async function assertPermission(
  db: unknown,
  userId: string,
  permission: string,
): Promise<RbacAccess> {
  const access = await getAccessFromDb(db, userId);
  if (!access.isStaff || !accessHasPermission(access.permissions, permission))
    throw new Error("Você não tem permissão para esta ação no painel.");
  // AAL2 (flag MFA_ENFORCEMENT, padrão report: não trava contas atuais).
  await assertAal2(userId, `assertPermission:${permission}`);
  return access;
}
