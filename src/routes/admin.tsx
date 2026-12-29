import { AdminShell } from "@/components/admin/AdminShell";
import { ConfigPanel } from "@/components/admin/ConfigPanel";
import { DashboardPanel } from "@/components/admin/DashboardPanel";
import { IntegrationsPanel } from "@/components/admin/IntegrationsPanel";
import { LogisticsPanel } from "@/components/admin/LogisticsPanel";
import { MediaCenter } from "@/components/admin/MediaCenter";
import { OrdersPanel } from "@/components/admin/OrdersPanel";
import { PaymentsPanel } from "@/components/admin/PaymentsPanel";
import { ProductsPanel } from "@/components/admin/ProductsPanel";
import { PromotionsPanel } from "@/components/admin/PromotionsPanel";
import { StockPanel } from "@/components/admin/StockPanel";
import { Header } from "@/components/Header";
import { Loading } from "@/components/Loading";
import { STORE_NAME } from "@/config/store";
import { checkIsAdmin } from "@/lib/admin.functions";
import {
  getAdminModule,
  isAdminModuleKey,
  resolveAdminModule,
  type AdminModuleKey,
} from "@/lib/admin-modules";
import { useAuth } from "@/lib/auth";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import type { ReactNode } from "react";

/**
 * /admin fino (Fase 28): autenticação + shell + switch de módulos.
 * A navegação (ordem, disponibilidade) vive no registry
 * src/lib/admin-modules.ts; cada módulo renderiza seu painel real.
 * Deep-link: ?modulo=<chave> validado contra o registry — chave inválida
 * ou módulo indisponível caem na Visão geral.
 */

interface AdminSearch {
  modulo?: AdminModuleKey;
}

function parseSearch(search: Record<string, unknown>): AdminSearch {
  const raw = search["modulo"];
  return isAdminModuleKey(raw) && getAdminModule(raw).available ? { modulo: raw } : {};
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
  const check = useServerFn(checkIsAdmin);
  const role = useQuery({
    queryKey: ["admin", "role", user?.id],
    queryFn: () => check(),
    enabled: !!user,
  });
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const active = resolveAdminModule(search.modulo);

  const onNavigate = (module: string) => {
    void navigate({ search: { modulo: resolveAdminModule(module) }, resetScroll: false });
  };

  let body: ReactNode;
  if (loading || (user && role.isLoading))
    body = <Loading label="Verificando acesso..." className="justify-center py-20" />;
  else if (!user)
    body = (
      <p className="py-20 text-center">
        Entre com uma conta de administrador.{" "}
        <Link to="/conta" className="font-semibold text-primary underline">
          Entrar
        </Link>
      </p>
    );
  else if (!role.data?.isAdmin)
    body = <p className="py-20 text-center">Esta área é restrita à equipe da loja {STORE_NAME}.</p>;
  else
    body = (
      <AdminShell active={active} onNavigate={onNavigate}>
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
    case "promocoes":
      return <PromotionsPanel />;
    case "entregas":
      return <LogisticsPanel />;
    case "financeiro":
      return <PaymentsPanel />;
    case "midia":
      return <MediaCenter />;
    case "integracoes":
      return <IntegrationsPanel />;
    case "configuracoes":
      return <ConfigPanel onNavigate={onNavigate} />;
    case "visao-geral":
    default:
      // Indisponíveis nunca chegam aqui: resolveAdminModule já fez fallback.
      return <DashboardPanel onNavigate={onNavigate} />;
  }
}
