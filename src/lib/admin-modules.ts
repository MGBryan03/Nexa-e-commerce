/**
 * Registry dos módulos do painel administrativo (Fase 28 + RBAC Fase 29).
 *
 * Fonte única da navegação do /admin: ordem, rótulos, disponibilidade e
 * a permissão exigida para abrir cada módulo (`requiredPermission`,
 * de `src/lib/rbac-core.ts`). Módulo disponível aponta para um painel
 * real (`panel`); módulo indisponível NÃO tem painel — aparece
 * desabilitado na shell com selo "Indisponível" e o motivo, sem UI
 * falsa nem clique. Quando um módulo ganhar painel de verdade, basta
 * trocar `available`/`panel` aqui e ligar o componente no switch de
 * src/routes/admin.tsx.
 *
 * Este arquivo é puro (sem React) para ser testável e para o deep-link
 * `?modulo=` validar a chave contra o registry. Esconder módulo sem
 * permissão é só navegação: quem impõe acesso é o servidor/RLS.
 */

import { hasPermission, type Permission } from "./rbac-core";

export type AdminModuleKey =
  | "visao-geral"
  | "pedidos"
  | "produtos"
  | "departamentos-categorias"
  | "estoque"
  | "clientes"
  | "promocoes"
  | "entregas"
  | "financeiro"
  | "fidelidade-recorrencias"
  | "midia"
  | "notificacoes"
  | "relatorios"
  | "integracoes"
  | "funcionarios-permissoes"
  | "logs-auditoria"
  | "configuracoes"
  | "saas-superadmin";

/** Painéis reais existentes. Produtos e Departamentos compartilham o mesmo. */
export type AdminPanelId =
  | "dashboard"
  | "orders"
  | "products"
  | "stock"
  | "promotions"
  | "logistics"
  | "payments"
  | "loyalty"
  | "crm"
  | "media"
  | "integrations"
  | "rbac"
  | "audit"
  | "assistant"
  | "bi"
  | "config"
  | "saas";

export interface AdminModuleDef {
  key: AdminModuleKey;
  label: string;
  available: boolean;
  /** Painel real do módulo; `null` quando indisponível (sem componente). */
  panel: AdminPanelId | null;
  /** Permissão RBAC exigida para abrir o módulo (Fase 29). */
  requiredPermission: Permission;
  /** Motivo curto exibido junto ao selo "Indisponível". Só nos indisponíveis. */
  unavailableReason?: string;
  /**
   * Seção inicial quando o painel tem seções: Produtos x Categorias e,
   * no CRM (Fase 33), Clientes x Notificações.
   */
  initialSection?: "products" | "categories" | "customers" | "notifications";
}

export const ADMIN_MODULES: readonly AdminModuleDef[] = [
  {
    key: "visao-geral",
    label: "Visão geral",
    available: true,
    panel: "dashboard",
    requiredPermission: "dashboard.view",
  },
  {
    key: "pedidos",
    label: "Pedidos",
    available: true,
    panel: "orders",
    requiredPermission: "orders.view",
  },
  {
    key: "produtos",
    label: "Produtos",
    available: true,
    panel: "products",
    requiredPermission: "products.view",
    initialSection: "products",
  },
  {
    key: "departamentos-categorias",
    label: "Departamentos e categorias",
    available: true,
    panel: "products",
    requiredPermission: "categories.view",
    initialSection: "categories",
  },
  {
    key: "estoque",
    label: "Estoque",
    available: true,
    panel: "stock",
    requiredPermission: "stock.view",
  },
  {
    key: "clientes",
    label: "Clientes",
    available: true,
    panel: "crm",
    requiredPermission: "customers.view",
    initialSection: "customers",
  },
  {
    key: "promocoes",
    label: "Promoções",
    available: true,
    panel: "promotions",
    requiredPermission: "campaigns.view",
  },
  {
    key: "entregas",
    label: "Entregas",
    available: true,
    panel: "logistics",
    // deliveries.view/edit é do entregador nas próprias entregas; o painel
    // administrativo (fila/config/entregadores) exige approve (gerente+).
    requiredPermission: "deliveries.approve",
  },
  {
    key: "financeiro",
    label: "Financeiro",
    available: true,
    panel: "payments",
    requiredPermission: "payments.view",
  },
  {
    key: "fidelidade-recorrencias",
    label: "Fidelidade e recorrências",
    available: true,
    panel: "loyalty",
    requiredPermission: "customers.view",
  },
  {
    key: "midia",
    label: "Mídia",
    available: true,
    panel: "media",
    requiredPermission: "media.view",
  },
  {
    key: "notificacoes",
    label: "Notificações",
    available: true,
    panel: "crm",
    requiredPermission: "campaigns.view",
    initialSection: "notifications",
  },
  {
    key: "relatorios",
    label: "Relatórios",
    available: true,
    panel: "bi",
    requiredPermission: "reports.view",
  },
  {
    key: "integracoes",
    label: "Integrações",
    available: true,
    panel: "integrations",
    requiredPermission: "integrations.view",
  },
  {
    key: "funcionarios-permissoes",
    label: "Funcionários e permissões",
    available: true,
    panel: "rbac",
    requiredPermission: "employees.view",
  },
  {
    key: "logs-auditoria",
    label: "Logs e auditoria",
    available: true,
    panel: "audit",
    requiredPermission: "audit.view",
  },
  {
    // Fase 39: superadmin da plataforma. A navegação exige
    // settings.administer (proprietário/administrador), mas quem
    // impõe é o servidor: saas.functions exige is_platform_admin.
    key: "saas-superadmin",
    label: "SaaS (superadmin)",
    available: true,
    panel: "saas",
    requiredPermission: "settings.administer",
  },
  {
    key: "configuracoes",
    label: "Configurações",
    available: true,
    panel: "config",
    requiredPermission: "settings.view",
  },
];

export const DEFAULT_ADMIN_MODULE: AdminModuleKey = "visao-geral";

const BY_KEY = new Map<AdminModuleKey, AdminModuleDef>(ADMIN_MODULES.map((m) => [m.key, m]));

export function isAdminModuleKey(value: unknown): value is AdminModuleKey {
  return typeof value === "string" && BY_KEY.has(value as AdminModuleKey);
}

export function getAdminModule(key: AdminModuleKey): AdminModuleDef {
  // A chave é do union e o registry cobre o union inteiro (testado).
  return BY_KEY.get(key) as AdminModuleDef;
}

/**
 * O conjunto de permissões abre este módulo? Exige módulo disponível E
 * a `requiredPermission` dele. Sem permissões informadas → `false`
 * (fail-closed); o fallback legado sem RBAC vive só em
 * `resolveAdminModule` sem o segundo argumento.
 */
export function canAccessAdminModule(
  module: AdminModuleKey | AdminModuleDef,
  permissions: Iterable<string> | null | undefined,
): boolean {
  const def = typeof module === "string" ? getAdminModule(module) : module;
  return def.available && hasPermission(permissions, def.requiredPermission);
}

/** Módulos disponíveis que o conjunto de permissões abre, na ordem da navegação. */
export function accessibleAdminModules(
  permissions: Iterable<string> | null | undefined,
): AdminModuleDef[] {
  return ADMIN_MODULES.filter((module) => canAccessAdminModule(module, permissions));
}

/**
 * Resolve uma chave qualquer (deep-link `?modulo=`, onNavigate de painel)
 * para um módulo navegável, nunca uma tela vazia/falsa:
 *
 * - Com `permissions`: chave válida, disponível e permitida resolve para
 *   ela mesma; chave inválida, indisponível ou SEM permissão cai no
 *   primeiro módulo permitido (ordem da navegação) — ex.: entregador
 *   pedindo `financeiro` cai em `entregas`. Sem nenhum módulo permitido,
 *   cai no padrão (`visao-geral`); abrir ou não continua sendo decisão
 *   de `canAccessAdminModule`/servidor, que negam sem a permissão.
 * - Sem `permissions` (legado, pré-RBAC): comportamento da Fase 28 —
 *   inválida/indisponível cai no padrão, sem filtrar por permissão.
 */
export function resolveAdminModule(
  value: unknown,
  permissions?: Iterable<string> | null,
): AdminModuleKey {
  if (permissions === undefined) {
    if (!isAdminModuleKey(value)) return DEFAULT_ADMIN_MODULE;
    return getAdminModule(value).available ? value : DEFAULT_ADMIN_MODULE;
  }
  if (isAdminModuleKey(value) && canAccessAdminModule(value, permissions)) return value;
  return accessibleAdminModules(permissions)[0]?.key ?? DEFAULT_ADMIN_MODULE;
}
