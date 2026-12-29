import { AdminShell } from "@/components/admin/AdminShell";
import { BiPanel } from "@/components/admin/BiPanel";
import { AssistantInsightsPanel } from "@/components/admin/AssistantInsightsPanel";
import { ConfigPanel } from "@/components/admin/ConfigPanel";
import { CrmPanel } from "@/components/admin/CrmPanel";
import { DashboardPanel } from "@/components/admin/DashboardPanel";
import { IntegrationsPanel } from "@/components/admin/IntegrationsPanel";
import { LogisticsPanel } from "@/components/admin/LogisticsPanel";
import { LoyaltyPanel } from "@/components/admin/LoyaltyPanel";
import { MediaCenter } from "@/components/admin/MediaCenter";
import { OrdersPanel } from "@/components/admin/OrdersPanel";
import { PaymentsPanel } from "@/components/admin/PaymentsPanel";
import { ProductsPanel } from "@/components/admin/ProductsPanel";
import { PromotionsPanel } from "@/components/admin/PromotionsPanel";
import { AcceptInviteForm, AuditPanel, RbacPanel } from "@/components/admin/RbacPanel";
import { StockPanel } from "@/components/admin/StockPanel";
import { Header } from "@/components/Header";
import { Loading } from "@/components/Loading";
import { STORE_NAME } from "@/config/store";
import {
  canAccessAdminModule,
  isAdminModuleKey,
  resolveAdminModule,
  type AdminModuleKey,
} from "@/lib/admin-modules";
import { getMyAccess } from "@/lib/rbac.functions";
import { useAuth } from "@/lib/auth";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import type { ReactNode } from "react";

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
}

function parseSearch(search: Record<string, unknown>): AdminSearch {
  // Só a chave é validada aqui; disponibilidade/permissão dependem do
  // acesso efetivo e são resolvidas no componente (fallback seguro).
  const raw = search["modulo"];
  return isAdminModuleKey(raw) ? { modulo: raw } : {};
}

export const Route = createFileRoute("/admin")({
  validateSearch: parseSearch,
  head: () => ({
    meta: [
      { name: "robots", content: "noindex, nofollow" },
      { title: `Painel administrativo | ${STORE_NAME}` },
      {
        name: "description",
        content: `Área restrita para a operação da loja ${STORE_NAME}: vendas, produtos e pedidos.`,
      },
      { property: "og:title", content: `Painel administrativo | ${STORE_NAME}` },
      { property: "og:description", content: `Área restrita da operação da loja ${STORE_NAME}.` },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
      { name: "robots", content: "noindex" },
    ],
  }),
  component: AdminPage,
});

function AdminPage() {
  const { user, loading } = useAuth();
  const check = useServerFn(getMyAccess);
  const access = useQuery({
    queryKey: ["admin", "access", user?.id],
    queryFn: () => check(),
    enabled: !!user,
  });
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const permissions = access.data?.permissions ?? [];
  const active = resolveAdminModule(search.modulo, permissions);

  const onNavigate = (module: string) => {
    void navigate({
      search: { modulo: resolveAdminModule(module, permissions) },
      resetScroll: false,
    });
  };

  let body: ReactNode;
  if (loading || (user && access.isLoading))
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
        <AdminModulePanel module={active} onNavigate={onNavigate} />
      </AdminShell>
    );

  return (
    <div className="min-h-screen bg-background">
      <Header />
      <main className="mx-auto max-w-7xl px-4 py-8">
        <h1 className="mb-6 text-2xl font-bold">Painel administrativo</h1>
        {body}
      </main>
    </div>
  );
}

function AdminModulePanel({
  module,
  onNavigate,
}: {
  module: AdminModuleKey;
  onNavigate: (module: string) => void;
}) {
  switch (module) {
    case "pedidos":
      return <OrdersPanel />;
    case "produtos":
      return <ProductsPanel key="produtos" initialSection="products" />;
    case "departamentos-categorias":
      return <ProductsPanel key="departamentos-categorias" initialSection="categories" />;
    case "estoque":
      return <StockPanel />;
    case "clientes":
      return <CrmPanel key="clientes" initialSection="customers" />;
    case "notificacoes":
      return <CrmPanel key="notificacoes" initialSection="notifications" />;
    case "promocoes":
      return <PromotionsPanel />;
    case "entregas":
      return <LogisticsPanel />;
    case "financeiro":
      return <PaymentsPanel />;
    case "fidelidade-recorrencias":
      return <LoyaltyPanel />;
    case "midia":
      return <MediaCenter />;
    case "integracoes":
      return <IntegrationsPanel />;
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
    case "configuracoes":
      return <ConfigPanel onNavigate={onNavigate} />;
    case "visao-geral":
    default:
      // Indisponíveis nunca chegam aqui: resolveAdminModule já fez fallback.
      return <DashboardPanel onNavigate={onNavigate} />;
  }
}
