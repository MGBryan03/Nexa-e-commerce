/**
 * Núcleo puro de RBAC (Fase 29) — recursos, ações, cargos e matriz de
 * permissões. Sem React, sem banco, sem sessão: só regras testáveis.
 *
 * Permissão é sempre `resource.action` (ex.: `orders.view`,
 * `employees.administer`). A matriz abaixo é a fonte da verdade dos
 * cargos padrão e segue menor privilégio:
 *
 * - `proprietario`: tudo, inclusive conceder qualquer permissão.
 * - `administrador`: quase tudo, mas NÃO `employees.administer` (não
 *   concede cargos/permissões, logo não se eleva a proprietário) nem
 *   `employees.delete`. O admin legado (`has_role(admin)`) é um fallback
 *   separado, fora deste arquivo — este cargo não o substitui sozinho.
 * - `gerente`: operação completa da loja, sem custos (`costs.*`), sem
 *   `delete`/`administer` em nada e sem aprovar pagamento/reembolso
 *   (aprovação financeira é do financeiro/proprietário).
 * - Demais cargos: só o recorte da função (ver ROLE_PERMISSIONS).
 *
 * Isto é regra de domínio, não autorização sozinha: o servidor/RLS é
 * quem impõe a permissão de verdade; a UI só esconde o que não pode.
 */

export const RBAC_RESOURCES = [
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
  "reports",
] as const;

export type RbacResource = (typeof RBAC_RESOURCES)[number];

export const RBAC_ACTIONS = [
  "view",
  "create",
  "edit",
  "archive",
  "delete",
  "export",
  "approve",
  "administer",
] as const;

export type RbacAction = (typeof RBAC_ACTIONS)[number];

/** Permissão no formato `resource.action`. */
export type Permission = `${RbacResource}.${RbacAction}`;

export const RBAC_ROLES = [
  "proprietario",
  "gerente",
  "administrador",
  "estoquista",
  "separador",
  "financeiro",
  "atendimento",
  "entregador",
  "marketing",
] as const;

export type RbacRoleSlug = (typeof RBAC_ROLES)[number];

export const RBAC_ROLE_LABELS: Record<RbacRoleSlug, string> = {
  proprietario: "Proprietário",
  gerente: "Gerente",
  administrador: "Administrador",
  estoquista: "Estoquista",
  separador: "Separador",
  financeiro: "Financeiro",
  atendimento: "Atendimento",
  entregador: "Entregador",
  marketing: "Marketing",
};

/** Todas as permissões possíveis (recurso × ação), em ordem estável. */
export const ALL_PERMISSIONS: readonly Permission[] = Object.freeze(
  RBAC_RESOURCES.flatMap((resource) =>
    RBAC_ACTIONS.map((action) => `${resource}.${action}` as Permission),
  ),
);

const PERMISSION_SET: ReadonlySet<string> = new Set(ALL_PERMISSIONS);
const ROLE_SET: ReadonlySet<string> = new Set(RBAC_ROLES);

export function isPermission(value: unknown): value is Permission {
  return typeof value === "string" && PERMISSION_SET.has(value);
}

export function isRbacRoleSlug(value: unknown): value is RbacRoleSlug {
  return typeof value === "string" && ROLE_SET.has(value);
}

/** Expande `{ orders: ["view", "edit"] }` para `["orders.view", "orders.edit"]`. */
function expand(
  grants: Partial<Record<RbacResource, readonly RbacAction[]>>,
): readonly Permission[] {
  const granted = new Set<Permission>();
  for (const resource of RBAC_RESOURCES) {
    for (const action of grants[resource] ?? []) {
      granted.add(`${resource}.${action}` as Permission);
    }
  }
  // Ordem canônica de ALL_PERMISSIONS, sem duplicatas.
  return Object.freeze(ALL_PERMISSIONS.filter((permission) => granted.has(permission)));
}

const VIEW: readonly RbacAction[] = ["view"];
const VIEW_EXPORT: readonly RbacAction[] = ["view", "export"];
/** Operação do dia a dia: sem delete (destrutivo) e sem administer. */
const OPERATE: readonly RbacAction[] = ["view", "create", "edit", "archive", "export"];
const OPERATE_APPROVE: readonly RbacAction[] = [...OPERATE, "approve"];

/**
 * Matriz cargo → permissões. Menor privilégio: o que não está listado,
 * o cargo não tem (em especial `costs.*`, `delete`, `administer` e
 * aprovações financeiras fora de financeiro/administrador/proprietário).
 */
export const ROLE_PERMISSIONS: Record<RbacRoleSlug, readonly Permission[]> = Object.freeze({
  proprietario: ALL_PERMISSIONS,

  administrador: Object.freeze(
    ALL_PERMISSIONS.filter(
      (permission) => permission !== "employees.administer" && permission !== "employees.delete",
    ),
  ),

  gerente: expand({
    dashboard: VIEW_EXPORT,
    products: OPERATE,
    categories: OPERATE,
    stock: OPERATE_APPROVE,
    // Sem costs.*: custo/margem é do proprietário, administrador e financeiro.
    prices: ["view", "edit", "export"],
    orders: OPERATE_APPROVE,
    deliveries: OPERATE_APPROVE,
    customers: OPERATE,
    campaigns: OPERATE_APPROVE,
    payments: VIEW_EXPORT,
    refunds: ["view", "create", "export"],
    media: OPERATE,
    integrations: VIEW,
    employees: VIEW,
    audit: VIEW_EXPORT,
    settings: VIEW,
  }),

  financeiro: expand({
    dashboard: VIEW_EXPORT,
    products: VIEW,
    prices: VIEW_EXPORT,
    orders: VIEW_EXPORT,
    customers: VIEW_EXPORT,
    costs: ["view", "export", "approve"],
    payments: ["view", "export", "approve"],
    refunds: ["view", "export", "approve"],
    reports: VIEW_EXPORT,
  }),

  estoquista: expand({
    products: VIEW,
    stock: VIEW,
  }),

  separador: expand({
    products: VIEW,
    stock: VIEW,
    orders: ["view", "edit"],
  }),

  atendimento: expand({
    dashboard: VIEW,
    products: VIEW,
    orders: ["view", "create", "edit"],
    deliveries: VIEW,
    customers: ["view", "create", "edit"],
    payments: VIEW,
    refunds: ["view", "create"],
  }),

  entregador: expand({
    deliveries: ["view", "edit"],
  }),

  marketing: expand({
    dashboard: VIEW,
    products: VIEW,
    categories: VIEW,
    campaigns: OPERATE,
    media: OPERATE,
  }),
});

const NO_PERMISSIONS: readonly Permission[] = Object.freeze([]);

/**
 * Permissões do cargo padrão. Slug desconhecido/ausente → nenhuma
 * permissão (fail-closed; nunca cai num cargo com acesso).
 */
export function permissionsForRole(slug: unknown): readonly Permission[] {
  return isRbacRoleSlug(slug) ? ROLE_PERMISSIONS[slug] : NO_PERMISSIONS;
}

/**
 * O conjunto concede a permissão? Permissão inválida ou conjunto
 * ausente/vazio → `false` (fail-closed).
 */
export function hasPermission(
  permissions: Iterable<string> | null | undefined,
  permission: string,
): boolean {
  if (!permissions || !isPermission(permission)) return false;
  for (const granted of permissions) {
    if (granted === permission) return true;
  }
  return false;
}

/**
 * Anti-elevação ao conceder um cargo/conjunto de permissões: ninguém
 * concede mais do que tem — o alvo precisa ser subconjunto das
 * permissões do ator. A única exceção é o `proprietario`, que concede
 * qualquer permissão válida.
 *
 * Permissão alvo inválida → `false`, mesmo para o proprietário (não se
 * concede o que não existe). Esta função é só a trava anti-elevação:
 * quem chama continua precisando exigir `employees.administer` do ator
 * no servidor antes de gravar qualquer concessão.
 */
export function canManageRole(
  actorPermissions: Iterable<string> | null | undefined,
  actorRoleSlug: unknown,
  targetPermissions: Iterable<string> | null | undefined,
): boolean {
  const target = targetPermissions ? [...targetPermissions] : [];
  if (!target.every(isPermission)) return false;
  if (actorRoleSlug === "proprietario") return true;
  const own = new Set(actorPermissions ?? []);
  return target.every((permission) => own.has(permission));
}
