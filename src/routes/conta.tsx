import { createFileRoute, Link } from "@tanstack/react-router";
import { STORE_NAME } from "@/config/store";
import { Loading } from "@/components/Loading";
import { Archive, Clock, Truck } from "lucide-react";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { AuthForms } from "@/components/account/AuthForms";
import { AccountPanel } from "@/components/account/AccountPanel";
import { useAuth } from "@/lib/auth";
import { routeError } from "@/components/RouteError";
import { SectionBoundary } from "@/components/SectionBoundary";
import { PushSettings } from "@/components/PushSettings";

export const Route = createFileRoute("/conta")({
  head: () => ({
    meta: [
      { name: "robots", content: "noindex, nofollow" },
      { title: `Minha conta | ${STORE_NAME}` },
      {
        name: "description",
        content: `Entre ou crie sua conta na loja ${STORE_NAME} e salve seus dados e endereços de entrega.`,
      },
      { property: "og:title", content: `Minha conta | ${STORE_NAME}` },
      { property: "og:description", content: `Entre na sua conta da loja ${STORE_NAME}.` },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: ContaPage,
  errorComponent: routeError("conta", "sua conta"),
});

function ContaPage() {
  const { user, loading } = useAuth();
  return (
    <div className="min-h-screen bg-background">
      <Header />
      <main className={`mx-auto px-4 py-12 ${user ? "max-w-3xl" : "max-w-md"}`}>
        {loading ? (
          <Loading label="Carregando sua conta..." className="justify-center py-20" />
        ) : user ? (
          <SectionBoundary area="conta_painel" label="os dados da sua conta">
            <AccountPanel user={user} />
          </SectionBoundary>
        ) : (
          <SectionBoundary area="conta_login" label="o formulário de entrada">
            <AuthForms />
          </SectionBoundary>
        )}

        {user && <PushSettings />}
        <nav aria-label="Área do cliente" className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-3">
          <Link
            to="/minha-despensa"
            className="rounded-xl border border-border bg-card p-4 text-sm font-semibold hover:border-primary"
          >
            <Archive className="mb-2 size-5 text-primary" /> Minha Despensa
            <span className="mt-1 block text-xs font-normal text-muted-foreground">
              Repita compras anteriores
            </span>
          </Link>
          <Link
            to="/meus-pedidos"
            search={{ filtro: "andamento" }}
            className="rounded-xl border border-border bg-card p-4 text-sm font-semibold hover:border-primary"
          >
            <Clock className="mb-2 size-5 text-primary" /> Meus pedidos
            <span className="mt-1 block text-xs font-normal text-muted-foreground">
              {user
                ? "Andamento, histórico, recompra e avaliação"
                : "Entre ou acompanhe com o código do pedido"}
            </span>
          </Link>
          {[{ icon: Truck, label: "Preferências de entrega" }].map((i) => (
            <div
              key={i.label}
              className="rounded-xl border border-dashed border-border bg-card p-4 text-sm font-semibold opacity-70"
            >
              <i.icon className="mb-2 size-5 text-muted-foreground" /> {i.label}
              <span className="mt-1 block text-xs font-normal text-muted-foreground">Em breve</span>
            </div>
          ))}
        </nav>
      </main>
      <Footer />
    </div>
  );
}
