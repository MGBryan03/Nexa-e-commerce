import {
  ADMIN_MODULES,
  canAccessAdminModule,
  getAdminModule,
  type AdminModuleDef,
  type AdminModuleKey,
} from "@/lib/admin-modules";
import { hasPermission } from "@/lib/rbac-core";
import {
  BadgePercent,
  BarChart3,
  Bell,
  Boxes,
  Building2,
  ChevronLeft,
  ChevronRight,
  ClipboardList,
  FolderTree,
  Image as ImageIcon,
  LayoutDashboard,
  Menu,
  Package,
  Plug,
  Repeat,
  ScrollText,
  Settings,
  Truck,
  UserCog,
  Users,
  Wallet,
  X,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

/**
 * Shell do painel administrativo (Fase 28 + RBAC Fase 29): sidebar
 * recolhível no desktop (estado persistido em localStorage) e drawer
 * acessível no mobile. A navegação vem do registry
 * (src/lib/admin-modules.ts); módulo indisponível aparece desabilitado,
 * com selo "Indisponível" e motivo, sem clique e sem UI falsa.
 *
 * Com `permissions` (acesso efetivo de getMyAccess), a shell só mostra
 * módulo disponível que a permissão abre; indisponível só aparece para
 * quem teria a permissão dele (admin legado/proprietário seguem vendo
 * o mapa inteiro, como na Fase 28). Esconder é só navegação — quem
 * impõe acesso é o servidor/RLS. Sem `permissions`, comportamento
 * legado: mostra tudo.
 */

const COLLAPSED_KEY = "nexxa-admin-shell-collapsed";

const MODULE_ICONS: Record<AdminModuleKey, LucideIcon> = {
  "visao-geral": LayoutDashboard,
  pedidos: ClipboardList,
  produtos: Package,
  "departamentos-categorias": FolderTree,
  estoque: Boxes,
  clientes: Users,
  promocoes: BadgePercent,
  entregas: Truck,
  financeiro: Wallet,
  "fidelidade-recorrencias": Repeat,
  midia: ImageIcon,
  notificacoes: Bell,
  relatorios: BarChart3,
  integracoes: Plug,
  "funcionarios-permissoes": UserCog,
  "logs-auditoria": ScrollText,
  "saas-superadmin": Building2,
  configuracoes: Settings,
};

function ModuleItem({
  module,
  active,
  collapsed,
  onNavigate,
}: {
  module: AdminModuleDef;
  active: boolean;
  collapsed: boolean;
  onNavigate: (module: AdminModuleKey) => void;
}) {
  const Icon = MODULE_ICONS[module.key];
  const base =
    "flex w-full items-start gap-3 rounded-lg px-3 py-2 text-left text-sm " +
    (collapsed ? "justify-center px-2 " : "");
  if (!module.available) {
    return (
      <button
        type="button"
        disabled
        aria-disabled="true"
        title={`${module.label} — Indisponível. ${module.unavailableReason ?? ""}`}
        className={`${base} cursor-not-allowed text-muted-foreground opacity-70`}
      >
        <Icon className="mt-0.5 size-5 shrink-0" aria-hidden />
        {!collapsed && (
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{module.label}</span>
              <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-semibold text-muted-foreground">
                Indisponível
              </span>
            </span>
            {module.unavailableReason && (
              <span className="mt-0.5 block text-xs">{module.unavailableReason}</span>
            )}
          </span>
        )}
        {collapsed && <span className="sr-only">{module.label} (indisponível)</span>}
      </button>
    );
  }
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      title={collapsed ? module.label : undefined}
      onClick={() => onNavigate(module.key)}
      className={`${base} ${
        active ? "bg-primary font-semibold text-primary-foreground" : "hover:bg-muted"
      }`}
    >
      <Icon className="mt-0.5 size-5 shrink-0" aria-hidden />
      {!collapsed && <span className="min-w-0 flex-1">{module.label}</span>}
      {collapsed && <span className="sr-only">{module.label}</span>}
    </button>
  );
}

function visibleModules(permissions?: readonly string[]): readonly AdminModuleDef[] {
  if (!permissions) return ADMIN_MODULES;
  return ADMIN_MODULES.filter((m) =>
    m.available
      ? canAccessAdminModule(m, permissions)
      : hasPermission(permissions, m.requiredPermission),
  );
}

function ModuleNav({
  active,
  collapsed,
  onNavigate,
  label,
  permissions,
}: {
  active: AdminModuleKey;
  collapsed: boolean;
  onNavigate: (module: AdminModuleKey) => void;
  label: string;
  permissions?: readonly string[] | undefined;
}) {
  return (
    <nav aria-label={label}>
      <ul className="space-y-1">
        {visibleModules(permissions).map((m) => (
          <li key={m.key}>
            <ModuleItem
              module={m}
              active={m.key === active}
              collapsed={collapsed}
              onNavigate={onNavigate}
            />
          </li>
        ))}
      </ul>
    </nav>
  );
}

export function AdminShell({
  active,
  onNavigate,
  permissions,
  children,
}: {
  active: AdminModuleKey;
  onNavigate: (module: AdminModuleKey) => void;
  /** Acesso efetivo (getMyAccess); ausente = legado, mostra tudo. */
  permissions?: readonly string[] | undefined;
  children: ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);

  // Lê a preferência depois da hidratação (SSR renderiza expandida).
  useEffect(() => {
    try {
      setCollapsed(localStorage.getItem(COLLAPSED_KEY) === "1");
    } catch {
      // localStorage indisponível (privacidade): segue expandida.
    }
  }, []);

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      try {
        localStorage.setItem(COLLAPSED_KEY, prev ? "0" : "1");
      } catch {
        // Sem persistência, o recolhimento vale só para esta sessão.
      }
      return !prev;
    });
  };

  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrawerOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [drawerOpen]);

  const navigateFromDrawer = (module: AdminModuleKey) => {
    setDrawerOpen(false);
    onNavigate(module);
  };

  return (
    <div className="flex items-start gap-6">
      {/* Sidebar desktop */}
      <aside
        className={`sticky top-4 hidden max-h-[calc(100vh-2rem)] shrink-0 overflow-y-auto rounded-xl border border-border bg-card p-2 lg:block ${
          collapsed ? "w-16" : "w-64"
        }`}
      >
        <div className={`mb-2 flex ${collapsed ? "justify-center" : "justify-end"}`}>
          <button
            type="button"
            aria-expanded={!collapsed}
            aria-label={collapsed ? "Expandir menu de módulos" : "Recolher menu de módulos"}
            title={collapsed ? "Expandir menu" : "Recolher menu"}
            onClick={toggleCollapsed}
            className="rounded-md border border-border p-1.5 hover:bg-muted"
          >
            {collapsed ? (
              <ChevronRight className="size-4" aria-hidden />
            ) : (
              <ChevronLeft className="size-4" aria-hidden />
            )}
          </button>
        </div>
        <ModuleNav
          active={active}
          collapsed={collapsed}
          onNavigate={onNavigate}
          label="Módulos do painel administrativo"
          permissions={permissions}
        />
      </aside>

      <div className="min-w-0 flex-1">
        {/* Barra mobile: módulo atual + abre o drawer */}
        <div className="mb-4 flex items-center gap-3 lg:hidden">
          <button
            type="button"
            aria-expanded={drawerOpen}
            aria-controls="admin-module-drawer"
            onClick={() => setDrawerOpen(true)}
            className="inline-flex items-center gap-2 rounded-md border border-border px-3 py-2 text-sm font-semibold hover:bg-muted"
          >
            <Menu className="size-4" aria-hidden />
            Módulos
          </button>
          <span className="text-sm text-muted-foreground">{getAdminModule(active).label}</span>
        </div>

        <h2 className="mb-4 hidden text-lg font-semibold lg:block">
          {getAdminModule(active).label}
        </h2>
        {children}
      </div>

      {/* Drawer mobile */}
      {drawerOpen && (
        <div className="fixed inset-0 z-50 lg:hidden">
          <button
            type="button"
            aria-label="Fechar menu de módulos"
            onClick={() => setDrawerOpen(false)}
            className="absolute inset-0 bg-black/50"
          />
          <div
            id="admin-module-drawer"
            role="dialog"
            aria-modal="true"
            aria-label="Módulos do painel administrativo"
            className="absolute inset-y-0 left-0 w-72 max-w-[85vw] overflow-y-auto bg-background p-3 shadow-xl"
          >
            <div className="mb-3 flex items-center justify-between">
              <span className="font-semibold">Módulos</span>
              <button
                type="button"
                autoFocus
                aria-label="Fechar menu de módulos"
                onClick={() => setDrawerOpen(false)}
                className="rounded-md border border-border p-1.5 hover:bg-muted"
              >
                <X className="size-4" aria-hidden />
              </button>
            </div>
            <ModuleNav
              active={active}
              collapsed={false}
              onNavigate={navigateFromDrawer}
              label="Módulos do painel administrativo"
              permissions={permissions}
            />
          </div>
        </div>
      )}
    </div>
  );
}
