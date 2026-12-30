import { createFileRoute } from "@tanstack/react-router";
import { Clock } from "lucide-react";
import { STORE_NAME } from "@/config/store";
import { seoHead } from "@/lib/seo";
import { Footer } from "@/components/Footer";
import { Header } from "@/components/Header";
import { MyOrders, type MyOrderFilter, type MyOrdersPeriod } from "@/components/account/MyOrders";
import { routeError } from "@/components/RouteError";
import { SectionBoundary } from "@/components/SectionBoundary";
import { MfaChallenge } from "@/components/account/MfaChallenge";
import { useAuth } from "@/lib/auth";

/**
 * Fase 26 — Meus Pedidos.
 * URL: /meus-pedidos?filtro=andamento|historico|todos&periodo=7d|30d|90d|6m|12m
 *      &pedido=<id>&token=<visitante>
 * - `filtro`/`periodo`/`pedido` são recarregáveis (voltar/avançar ok);
 * - `token` é o código de acompanhamento do visitante (checkout Fase 23,
 *   validade/revogação na 0017): pessoal, página noindex e a tela avisa
 *   para não compartilhar o link.
 */
type MyOrdersSearch = {
  filtro?: "andamento" | "historico" | "todos";
  periodo?: "7d" | "30d" | "90d" | "6m" | "12m";
  pedido?: string;
  token?: string;
};

const FILTER_TO_CORE: Record<NonNullable<MyOrdersSearch["filtro"]>, MyOrderFilter> = {
  andamento: "in_progress",
  historico: "history",
  todos: "all",
};
const FILTER_TO_URL: Record<MyOrderFilter, NonNullable<MyOrdersSearch["filtro"]>> = {
  in_progress: "andamento",
  history: "historico",
  all: "todos",
};
const PERIOD_TO_CORE: Record<NonNullable<MyOrdersSearch["periodo"]>, MyOrdersPeriod> = {
  "7d": "last_7_days",
  "30d": "last_30_days",
  "90d": "last_90_days",
  "6m": "last_6_months",
  "12m": "last_12_months",
};
const PERIOD_TO_URL: Partial<Record<MyOrdersPeriod, NonNullable<MyOrdersSearch["periodo"]>>> = {
  last_7_days: "7d",
  last_30_days: "30d",
  last_90_days: "90d",
  last_6_months: "6m",
  last_12_months: "12m",
};

function parseSearch(search: Record<string, unknown>): MyOrdersSearch {
  const rawFiltro = typeof search["filtro"] === "string" ? search["filtro"] : undefined;
  const filtro =
    rawFiltro === "historico" || rawFiltro === "history"
      ? "historico"
      : rawFiltro === "todos" || rawFiltro === "all"
        ? "todos"
        : rawFiltro === "andamento" || rawFiltro === "in_progress" || rawFiltro === "active"
          ? "andamento"
          : undefined;
  const rawPeriodo = typeof search["periodo"] === "string" ? search["periodo"] : undefined;
  const periodo =
    rawPeriodo === "7d" ||
    rawPeriodo === "30d" ||
    rawPeriodo === "90d" ||
    rawPeriodo === "6m" ||
    rawPeriodo === "12m"
      ? rawPeriodo
      : undefined;
  const pedido =
    typeof search["pedido"] === "string" && search["pedido"].trim()
      ? search["pedido"].trim().slice(0, 80)
      : undefined;
  const token =
    typeof search["token"] === "string" && search["token"].trim()
      ? search["token"].trim().slice(0, 200)
      : undefined;
  return {
    ...(filtro ? { filtro } : {}),
    ...(periodo ? { periodo } : {}),
    ...(pedido ? { pedido } : {}),
    ...(token ? { token } : {}),
  };
}

export const Route = createFileRoute("/meus-pedidos")({
  validateSearch: parseSearch,
  head: () =>
    seoHead({
      title: `Meus pedidos | ${STORE_NAME}`,
      description: `Acompanhe o andamento, repita compras e avalie seus pedidos na loja ${STORE_NAME}.`,
      noindex: true,
    }),
  component: MeusPedidosPage,
  errorComponent: routeError("meus_pedidos", "seus pedidos"),
});

function MeusPedidosPage() {
  const { user, mfaRequired, refreshMfa, signOut } = useAuth();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const filter = FILTER_TO_CORE[search.filtro ?? "andamento"];
  const period: MyOrdersPeriod = search.periodo ? PERIOD_TO_CORE[search.periodo] : "all";

  const go = (next: MyOrdersSearch, replace = false) =>
    void navigate({ search: next, replace, resetScroll: false });
  const base = (): MyOrdersSearch => ({
    filtro: search.filtro ?? "andamento",
    ...(search.periodo ? { periodo: search.periodo } : {}),
    ...(search.token ? { token: search.token } : {}),
  });

  return (
    <div className="min-h-screen bg-background">
      <div className="print:hidden">
        <Header />
      </div>
      <main id="conteudo" tabIndex={-1} className="mx-auto max-w-6xl px-4 py-8 print:py-0">
        <h1 className="flex items-center gap-2 text-2xl font-bold print:hidden">
          <Clock className="size-6 text-primary" aria-hidden /> Meus pedidos
        </h1>
        <p className="mt-1 text-sm text-muted-foreground print:hidden">
          Andamento em tempo real, histórico, recompra pelos preços atuais e avaliação — direto do
          servidor da loja.
        </p>
        <div className="mt-6">
          {user && mfaRequired && !search.token ? (
            <MfaChallenge onVerified={refreshMfa} onSignOut={signOut} />
          ) : (
            <SectionBoundary area="meus_pedidos" label="seus pedidos">
              <MyOrders
                filter={filter}
                period={period}
                selectedOrderId={search.pedido}
                guestToken={search.token}
                onFilterChange={(f) => go({ ...base(), filtro: FILTER_TO_URL[f] }, true)}
                onPeriodChange={(p) => {
                  const periodo = PERIOD_TO_URL[p];
                  const next = base();
                  if (periodo) next.periodo = periodo;
                  else delete next.periodo;
                  go(next, true);
                }}
                onSelectOrder={(pedido) => go({ ...base(), ...(pedido ? { pedido } : {}) })}
                onGuestTokenChange={(token) =>
                  go(token ? { token } : { filtro: "andamento" }, true)
                }
              />
            </SectionBoundary>
          )}
        </div>
      </main>
      <div className="print:hidden">
        <Footer />
      </div>
    </div>
  );
}
