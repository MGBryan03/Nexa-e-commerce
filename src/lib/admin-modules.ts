/**
 * Registry dos módulos do painel administrativo (Fase 28).
 *
 * Fonte única da navegação do /admin: ordem, rótulos e disponibilidade.
 * Módulo disponível aponta para um painel real (`panel`); módulo
 * indisponível NÃO tem painel — aparece desabilitado na shell com selo
 * "Indisponível" e o motivo, sem UI falsa nem clique. Quando um módulo
 * ganhar painel de verdade, basta trocar `available`/`panel` aqui e
 * ligar o componente no switch de src/routes/admin.tsx.
 *
 * Este arquivo é puro (sem React) para ser testável e para o deep-link
 * `?modulo=` validar a chave contra o registry.
 */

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
  | "configuracoes";

/** Painéis reais existentes. Produtos e Departamentos compartilham o mesmo. */
export type AdminPanelId =
  | "dashboard"
  | "orders"
  | "products"
  | "stock"
  | "promotions"
  | "logistics"
  | "payments"
  | "media"
  | "integrations"
  | "config";

export interface AdminModuleDef {
  key: AdminModuleKey;
  label: string;
  available: boolean;
  /** Painel real do módulo; `null` quando indisponível (sem componente). */
  panel: AdminPanelId | null;
  /** Motivo curto exibido junto ao selo "Indisponível". Só nos indisponíveis. */
  unavailableReason?: string;
  /** Seção inicial quando o painel tem seções (Produtos x Categorias). */
  initialSection?: "products" | "categories";
}

export const ADMIN_MODULES: readonly AdminModuleDef[] = [
  { key: "visao-geral", label: "Visão geral", available: true, panel: "dashboard" },
  { key: "pedidos", label: "Pedidos", available: true, panel: "orders" },
  {
    key: "produtos",
    label: "Produtos",
    available: true,
    panel: "products",
    initialSection: "products",
  },
  {
    key: "departamentos-categorias",
    label: "Departamentos e categorias",
    available: true,
    panel: "products",
    initialSection: "categories",
  },
  { key: "estoque", label: "Estoque", available: true, panel: "stock" },
  {
    key: "clientes",
    label: "Clientes",
    available: false,
    panel: null,
    unavailableReason: "Ainda sem painel de clientes.",
  },
  { key: "promocoes", label: "Promoções", available: true, panel: "promotions" },
  { key: "entregas", label: "Entregas", available: true, panel: "logistics" },
  { key: "financeiro", label: "Financeiro", available: true, panel: "payments" },
  {
    key: "fidelidade-recorrencias",
    label: "Fidelidade e recorrências",
    available: false,
    panel: null,
    unavailableReason: "Regras ativas na loja, ainda sem painel de gestão.",
  },
  { key: "midia", label: "Mídia", available: true, panel: "media" },
  {
    key: "notificacoes",
    label: "Notificações",
    available: false,
    panel: null,
    unavailableReason: "Avisos hoje são só dentro da conta do cliente.",
  },
  {
    key: "relatorios",
    label: "Relatórios",
    available: false,
    panel: null,
    unavailableReason: "Ainda sem relatórios dedicados.",
  },
  { key: "integracoes", label: "Integrações", available: true, panel: "integrations" },
  {
    key: "funcionarios-permissoes",
    label: "Funcionários e permissões",
    available: false,
    panel: null,
    unavailableReason: "Acesso hoje é só de administrador.",
  },
  {
    key: "logs-auditoria",
    label: "Logs e auditoria",
    available: false,
    panel: null,
    unavailableReason: "Ainda sem tela de auditoria.",
  },
  { key: "configuracoes", label: "Configurações", available: true, panel: "config" },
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
 * Resolve uma chave qualquer (deep-link `?modulo=`, onNavigate de painel)
 * para um módulo navegável: chave inválida OU módulo indisponível caem no
 * padrão (Visão geral), nunca numa tela vazia/falsa.
 */
export function resolveAdminModule(value: unknown): AdminModuleKey {
  if (!isAdminModuleKey(value)) return DEFAULT_ADMIN_MODULE;
  return getAdminModule(value).available ? value : DEFAULT_ADMIN_MODULE;
}
