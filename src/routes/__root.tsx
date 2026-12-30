import { MobileNav } from "@/components/MobileNav";
import { STORE_COLORS, STORE_DESCRIPTION, STORE_NAME } from "@/config/store";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ErrorComponentProps } from "@tanstack/react-router";
import {
  Outlet,
  Link,
  createRootRouteWithContext,
  useRouter,
  HeadContent,
  Scripts,
} from "@tanstack/react-router";
import { Suspense, lazy, useEffect, type ReactNode } from "react";

// Fase 37: gaveta do carrinho, PWA e toasts fora do chunk inicial (lazy).
const CartDrawer = lazy(() =>
  import("@/components/CartDrawer").then((m) => ({ default: m.CartDrawer })),
);
const PwaManager = lazy(() =>
  import("@/components/PwaManager").then((m) => ({ default: m.PwaManager })),
);
const Toaster = lazy(() => import("@/components/ui/sonner").then((m) => ({ default: m.Toaster })));

import appCss from "../styles.css?url";
import { reportLovableError } from "../lib/lovable-error-reporting";
import { CartProvider } from "@/lib/cart";
import { AuthProvider } from "@/lib/auth";
import { getCatalogLight } from "@/lib/catalog.functions";
import { jsonLdScript, seoHead, storeJsonLd } from "@/lib/seo";
import { THEME_INIT_SCRIPT, useTheme } from "@/lib/theme";
import { CatalogNotice } from "@/components/CatalogNotice";
import { usePublishedStorefront } from "@/lib/storefront-config";
import { SectionBoundary } from "@/components/SectionBoundary";

function NotFoundComponent() {
  return (
    <main
      id="conteudo"
      tabIndex={-1}
      className="flex min-h-screen items-center justify-center bg-background px-4"
    >
      <div className="max-w-md text-center">
        <h1 className="text-7xl font-bold text-foreground">404</h1>
        <h2 className="mt-4 text-xl font-semibold text-foreground">Página não encontrada</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          A página que você procura não existe ou mudou de endereço. Veja as ofertas, os
          departamentos ou as receitas da loja.
        </p>
        <nav aria-label="Atalhos" className="mt-6 flex flex-wrap justify-center gap-2">
          <Link
            to="/"
            className="inline-flex min-h-11 items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            Voltar ao início
          </Link>
          <Link
            to="/ofertas"
            className="inline-flex min-h-11 items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent"
          >
            Ofertas
          </Link>
          <Link
            to="/receitas"
            className="inline-flex min-h-11 items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent"
          >
            Receitas
          </Link>
        </nav>
      </div>
    </main>
  );
}

function ErrorComponent({ error, reset }: ErrorComponentProps) {
  console.error("[falha geral]", error instanceof Error ? error.message : "erro");
  const router = useRouter();
  useEffect(() => {
    reportLovableError(error, { boundary: "tanstack_root_error_component" });
  }, [error]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="text-xl font-semibold tracking-tight text-foreground">
          Esta página não carregou
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Algo deu errado do nosso lado. Tente novamente ou volte ao início.
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <button
            onClick={() => {
              router.invalidate();
              reset();
            }}
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            Tentar novamente
          </button>
          <a
            href="/"
            className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent"
          >
            Voltar ao início
          </a>
        </div>
      </div>
    </div>
  );
}

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  // Fase 37: root leve — categorias, destaques, entrega e marca do servidor;
  // categoria/busca paginam e o resto hidrata por IDs. Recarrega a cada 5 min.
  loader: () => getCatalogLight(),
  staleTime: 5 * 60_000,
  head: () => {
    const seo = seoHead({
      title: STORE_NAME,
      description: STORE_DESCRIPTION,
      path: "/",
    });
    return {
      meta: [
        { charSet: "utf-8" },
        { name: "viewport", content: "width=device-width, initial-scale=1, viewport-fit=cover" },
        { name: "mobile-web-app-capable", content: "yes" },
        { name: "apple-mobile-web-app-capable", content: "yes" },
        { name: "apple-mobile-web-app-status-bar-style", content: "default" },
        { name: "apple-mobile-web-app-title", content: STORE_NAME },
        { name: "author", content: STORE_NAME },
        { name: "theme-color", content: STORE_COLORS.primary },
        ...seo.meta,
      ],
      links: [
        { rel: "stylesheet", href: appCss },
        { rel: "icon", type: "image/png", href: "/favicon.png" },
        { rel: "manifest", href: "/manifest.webmanifest" },
        { rel: "apple-touch-icon", href: "/icons/icon-180.png" },
      ],
      scripts: [jsonLdScript(storeJsonLd())],
    };
  },

  shellComponent: RootShell,
  component: RootComponent,
  notFoundComponent: NotFoundComponent,
  errorComponent: ErrorComponent,
});

function RootShell({ children }: { children: ReactNode }) {
  return (
    <html lang="pt-BR" suppressHydrationWarning>
      <head>
        {/* Aplica o tema antes da pintura para não piscar o tema errado. */}
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}

function RootComponent() {
  const { queryClient } = Route.useRouteContext();
  return (
    <QueryClientProvider client={queryClient}>
      <RootInner />
    </QueryClientProvider>
  );
}

function RootInner() {
  const { theme } = useTheme();
  const { config: storefront } = usePublishedStorefront();

  // Cores oficiais do Mercado Matos (vermelho): sobrescrevem os tokens da
  // folha. No escuro usa o vermelho claro acessível (Fase 37, AA) — o
  // #e00202 sobre fundo escuro reprova contraste de texto normal.
  useEffect(() => {
    const dark = theme ? theme === "dark" : document.documentElement.classList.contains("dark");
    const root = document.documentElement.style;
    const isDefaultRed = storefront.colors.primary === STORE_COLORS.primary;
    root.setProperty("--primary", dark && isDefaultRed ? "#ff5252" : storefront.colors.primary);
    root.setProperty(
      "--primary-dark",
      dark && isDefaultRed ? "#ff7a7a" : storefront.colors.primaryDark,
    );
    root.setProperty("--primary-foreground", dark && isDefaultRed ? "#171717" : "#ffffff");
    root.setProperty("--ink", storefront.colors.ink);
    root.setProperty("--ring", dark && isDefaultRed ? "#ff7a7a" : storefront.colors.primary);
    root.setProperty(
      "--sidebar-primary",
      dark && isDefaultRed ? "#ff5252" : storefront.colors.primary,
    );
    root.setProperty("--sidebar-primary-foreground", dark ? "#171717" : "#ffffff");
  }, [theme, storefront.colors]);

  return (
    <AuthProvider>
      <CartProvider>
        <a
          href="#conteudo"
          className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-[100] focus:rounded-md focus:bg-primary focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-primary-foreground"
        >
          Pular para o conteúdo
        </a>
        <SectionBoundary area="aviso_catalogo" label="o aviso do catálogo" compact>
          <CatalogNotice />
        </SectionBoundary>
        {/* Required: nested routes render here. Removing <Outlet /> breaks all child routes. */}
        <Outlet />
        <MobileNav />
        <Suspense fallback={null}>
          <PwaManager />
        </Suspense>
        <SectionBoundary area="carrinho_gaveta" label="o carrinho lateral" compact>
          <Suspense fallback={null}>
            <CartDrawer />
          </Suspense>
        </SectionBoundary>
        <Suspense fallback={null}>
          <Toaster position="top-center" theme={theme ?? "light"} />
        </Suspense>
      </CartProvider>
    </AuthProvider>
  );
}
