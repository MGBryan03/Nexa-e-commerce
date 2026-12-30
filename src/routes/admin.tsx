import { AdminShell } from "@/components/admin/AdminShell";
import { DashboardPanel } from "@/components/admin/DashboardPanel";
// Fase 37: painéis sob demanda (code-split por módulo; recharts/BI fora do
// chunk inicial do admin). Dashboard e aceite de convite seguem diretos.
const lazyPanel = (load: () => Promise<Record<string, unknown>>, name: string) =>
  lazy(async () => ({
    default: (await load())[name] as React.ComponentType<Record<string, unknown>>,
  }));
const BiPanel = lazyPanel(() => import("@/components/admin/BiPanel"), "BiPanel");
const AssistantInsightsPanel = lazyPanel(
  () => import("@/components/admin/AssistantInsightsPanel"),
  "AssistantInsightsPanel",
);
const ConfigPanel = lazyPanel(() => import("@/components/admin/ConfigPanel"), "ConfigPanel");
const CrmPanel = lazyPanel(() => import("@/components/admin/CrmPanel"), "CrmPanel");
const IntegrationsPanel = lazyPanel(
  () => import("@/components/admin/IntegrationsPanel"),
  "IntegrationsPanel",
);
const LogisticsPanel = lazyPanel(
  () => import("@/components/admin/LogisticsPanel"),
  "LogisticsPanel",
);
const LoyaltyPanel = lazyPanel(() => import("@/components/admin/LoyaltyPanel"), "LoyaltyPanel");
const MediaCenter = lazyPanel(() => import("@/components/admin/MediaCenter"), "MediaCenter");
const OrdersPanel = lazyPanel(() => import("@/components/admin/OrdersPanel"), "OrdersPanel");
const PaymentsPanel = lazyPanel(() => import("@/components/admin/PaymentsPanel"), "PaymentsPanel");
const ProductsPanel = lazyPanel(() => import("@/components/admin/ProductsPanel"), "ProductsPanel");
const PromotionsPanel = lazyPanel(
  () => import("@/components/admin/PromotionsPanel"),
  "PromotionsPanel",
);
const StockPanel = lazyPanel(() => import("@/components/admin/StockPanel"), "StockPanel");
const RbacPanel = lazyPanel(() => import("@/components/admin/RbacPanel"), "RbacPanel");
const SaasPanel = lazyPanel(() => import("@/components/admin/SaasPanel"), "SaasPanel");
const AuditPanel = lazyPanel(() => import("@/components/admin/RbacPanel"), "AuditPanel");
import { AcceptInviteForm } from "@/components/admin/RbacPanel";
import { Header } from "@/components/Header";
import { Loading } from "@/components/Loading";
import { STORE_NAME } from "@/config/store";
import { seoHead } from "@/lib/seo";
import {
  canAccessAdminModule,
  isAdminModuleKey,
  resolveAdminModule,
  type AdminModuleKey,
} from "@/lib/admin-modules";
import { getMyAccess } from "@/lib/rbac.functions";
import { useAuth } from "@/lib/auth";
import { MfaChallenge } from "@/components/account/MfaChallenge";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { Suspense, lazy, type ReactNode } from "react";
import type React from "react";

/**
 * /admin fino (Fase 28 + RBAC Fase 29): autenticação + shell + switch
 * de módulos. A navegação (ordem, disponibilidade, permissão exigida)
 * vive no registry src/lib/admin-modules.ts; cada módulo renderiza seu
 * painel real. O acesso efetivo vem de getMyAccess (servidor): a shell
 * só mostra módulo que a permissão abre e deep-link ?modulo= sem
 * permissão/indisponível/inválido cai no primeiro módulo permitido
 * (resolveAdminModule com permissões). Quem não é funcionário vê a
 * área restrita e o aceite de convite por token.
 */

interface AdminSearch {
  modulo?: AdminModuleKey;
  /** Foco do drilldown do painel do proprietário (Fase 26). */
  foco?: string;
}

function parseSearch(search: Record<string, unknown>): AdminSearch {
  // Só a chave é validada aqui; disponibilidade/permissão dependem do
  // acesso efetivo e são resolvidas no componente (fallback seguro).
  const raw = search["modulo"];
  const foco = search["foco"];
  return {
    ...(isAdminModuleKey(raw) ? { modulo: raw } : {}),
    ...(typeof foco === "string" && /^[a-z0-9-]{1,40}$/.test(foco) ? { foco } : {}),
  };
}

export const Route = createFileRoute("/admin")({
  validateSearch: parseSearch,
  head: () =>
    seoHead({
      title: `Painel administrativo | ${STORE_NAME}`,
      description: `Área restrita para a operação da loja ${STORE_NAME}: vendas, produtos e pedidos.`,
      noindex: true,
    }),
  component: AdminPage,
});

function AdminPage() {
  const { user, loading, mfaRequired, refreshMfa, signOut } = useAuth();
  const check = useServerFn(getMyAccess);
  const access = useQuery({
    queryKey: ["admin", "access", user?.id],
    queryFn: () => check(),
    enabled: !!user && !mfaRequired,
  });
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const permissions = access.data?.permissions ?? [];
  const active = resolveAdminModule(search.modulo, permissions);

  const onNavigate = (module: string, focus?: string) => {
    void navigate({
      search: {
        modulo: resolveAdminModule(module, permissions),
        ...(focus ? { foco: focus } : {}),
      },
      resetScroll: false,
    });
  };

  let body: ReactNode;
  if (user && mfaRequired)
    body = (
      <div className="py-10">
        <MfaChallenge onVerified={refreshMfa} onSignOut={signOut} />
      </div>
    );
  else if (loading || (user && access.isLoading))
    body = <Loading label="Verificando acesso..." className="justify-center py-20" />;
  else if (!user)
    body = (
      <p className="py-20 text-center">
        Entre com uma conta da equipe da loja.{" "}
        <Link to="/conta" className="font-semibold text-primary underline">
          Entrar
        </Link>
      </p>
    );
  else if (access.isError)
    body = (
      <div
        role="alert"
        className="mx-auto max-w-xl rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-center text-sm"
      >
        <p className="font-semibold">Não foi possível verificar seu acesso agora.</p>
        <p className="mt-1 text-muted-foreground">
          Isso não significa que sua conta não seja da equipe; tente novamente.
        </p>
        <button
          type="button"
          onClick={() => void access.refetch()}
          className="mt-3 min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-foreground"
        >
          Tentar de novo
        </button>
      </div>
    );
  else if (!access.data?.isStaff)
    body = (
      <div className="space-y-6 py-10">
        <p className="text-center">Esta área é restrita à equipe da loja {STORE_NAME}.</p>
        <AcceptInviteForm onAccepted={() => void access.refetch()} />
      </div>
    );
  else if (!canAccessAdminModule(active, permissions))
    body = (
      <p className="py-20 text-center">
        Seu cargo não tem permissão para nenhum módulo do painel. Fale com quem administra a equipe
        da loja {STORE_NAME}.
      </p>
    );
  else
    body = (
      <AdminShell active={active} onNavigate={onNavigate} permissions={permissions}>
        <Suspense fallback={<Loading label="Carregando módulo…" />}>
          <AdminModulePanel module={active} focus={search.foco} onNavigate={onNavigate} />
        </Suspense>
      </AdminShell>
    );

  return (
    <div className="min-h-screen bg-background">
      <Header />
      <main id="conteudo" tabIndex={-1} className="mx-auto max-w-7xl px-4 py-8">
        <h1 className="mb-6 text-2xl font-bold">Painel administrativo</h1>
        {body}
      </main>
    </div>
  );
}

function AdminModulePanel({
  module,
  focus,
  onNavigate,
}: {
  module: AdminModuleKey;
  focus?: string | undefined;
  onNavigate: (module: string, focus?: string) => void;
}) {
  switch (module) {
    case "pedidos":
      return <OrdersPanel key={focus ?? "pedidos"} initialFocus={focus} />;
    case "produtos":
      return (
        <ProductsPanel
          key={`produtos-${focus ?? ""}`}
          initialSection="products"
          initialFocus={focus}
        />
      );
    case "departamentos-categorias":
      return <ProductsPanel key="departamentos-categorias" initialSection="categories" />;
    case "estoque":
      return <StockPanel key={focus ?? "estoque"} initialFocus={focus} />;
    case "clientes":
      return (
        <CrmPanel key={`clientes-${focus ?? ""}`} initialSection="customers" initialFocus={focus} />
      );
    case "notificacoes":
      return <CrmPanel key="notificacoes" initialSection="notifications" />;
    case "promocoes":
      return <PromotionsPanel />;
    case "entregas":
      return <LogisticsPanel key={focus ?? "entregas"} initialFocus={focus} />;
    case "financeiro":
      return <PaymentsPanel key={focus ?? "financeiro"} initialFocus={focus} />;
    case "fidelidade-recorrencias":
      return <LoyaltyPanel />;
    case "midia":
      return <MediaCenter key={focus ?? "midia"} initialFocus={focus} />;
    case "integracoes":
      return <IntegrationsPanel key={focus ?? "integracoes"} initialFocus={focus} />;
    case "funcionarios-permissoes":
      return <RbacPanel />;
    case "logs-auditoria":
      return <AuditPanel />;
    case "relatorios":
      return (
        <div className="space-y-6">
          <BiPanel />
          <AssistantInsightsPanel />
        </div>
      );
    case "saas-superadmin":
      return <SaasPanel />;
    case "configuracoes":
      return <ConfigPanel onNavigate={onNavigate} />;
    case "visao-geral":
    default:
      // Indisponíveis nunca chegam aqui: resolveAdminModule já fez fallback.
      return <DashboardPanel onNavigate={onNavigate} />;
  }
}
