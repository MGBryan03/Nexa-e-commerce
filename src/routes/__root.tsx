import { MobileNav } from "@/components/MobileNav";
import {
  STORE_COLORS,
  STORE_CONTACT,
  STORE_DESCRIPTION,
  STORE_LOGO_URL,
  STORE_NAME,
  WHATSAPP_NUMBER,
} from "@/config/store";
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
import { useEffect, type ReactNode } from "react";

import appCss from "../styles.css?url";
import { reportLovableError } from "../lib/lovable-error-reporting";
import { CartProvider } from "@/lib/cart";
import { CartDrawer } from "@/components/CartDrawer";
import { Toaster } from "@/components/ui/sonner";
import { AuthProvider } from "@/lib/auth";
import { getCatalog } from "@/lib/catalog.functions";
import { THEME_INIT_SCRIPT, useTheme } from "@/lib/theme";
import { CatalogNotice } from "@/components/CatalogNotice";
import { PwaManager } from "@/components/PwaManager";
import { SectionBoundary } from "@/components/SectionBoundary";

function NotFoundComponent() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="text-7xl font-bold text-foreground">404</h1>
        <h2 className="mt-4 text-xl font-semibold text-foreground">Página não encontrada</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          A página que você procura não existe ou mudou de endereço.
        </p>
        <div className="mt-6">
          <Link
            to="/"
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            Voltar ao início
          </Link>
        </div>
      </div>
    </div>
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
  // Catálogo (produtos, preços, estoque) vem do servidor; recarrega a cada 5 min de navegação.
  loader: () => getCatalog(),
  staleTime: 5 * 60_000,
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1, viewport-fit=cover" },
      { name: "mobile-web-app-capable", content: "yes" },
      { name: "apple-mobile-web-app-capable", content: "yes" },
      { name: "apple-mobile-web-app-status-bar-style", content: "default" },
      { name: "apple-mobile-web-app-title", content: STORE_NAME },
      { title: STORE_NAME },
      { name: "description", content: STORE_DESCRIPTION },
      { name: "author", content: STORE_NAME },
      { name: "theme-color", content: STORE_COLORS.primary },
      { property: "og:title", content: STORE_NAME },
      { property: "og:description", content: STORE_DESCRIPTION },
      ...(STORE_LOGO_URL ? [{ property: "og:image", content: STORE_LOGO_URL }] : []),
      { property: "og:type", content: "website" },
      { property: "og:site_name", content: STORE_NAME },
      { property: "og:locale", content: "pt_BR" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
    links: [
      {
        rel: "stylesheet",
        href: appCss,
      },
      { rel: "icon", type: "image/png", href: "/favicon.png" },
      { rel: "manifest", href: "/manifest.webmanifest" },
      { rel: "apple-touch-icon", href: "/icons/icon-180.png" },
    ],
    scripts: [
      {
        type: "application/ld+json",
        children: JSON.stringify({
          "@context": "https://schema.org",
          "@type": "GroceryStore",
          name: STORE_NAME,
          description: STORE_DESCRIPTION,
          ...(STORE_LOGO_URL ? { logo: STORE_LOGO_URL } : {}),
          ...(STORE_CONTACT.phone ? { telephone: STORE_CONTACT.phone } : {}),
          ...(STORE_CONTACT.email ? { email: STORE_CONTACT.email } : {}),
          ...(STORE_CONTACT.address ? { address: STORE_CONTACT.address } : {}),
          contactPoint: {
            "@type": "ContactPoint",
            telephone: `+${WHATSAPP_NUMBER}`,
            contactType: "customer service",
            availableLanguage: "Portuguese",
          },
        }),
      },
    ],
  }),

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
  const { theme } = useTheme();

  // Cores oficiais do Mercado Matos (vermelho): sobrescrevem os tokens padrão da folha.
  useEffect(() => {
    const root = document.documentElement.style;
    root.setProperty("--primary", STORE_COLORS.primary);
    root.setProperty("--primary-dark", STORE_COLORS.primaryDark);
    root.setProperty("--ink", STORE_COLORS.ink);
    root.setProperty("--ring", STORE_COLORS.primary);
    root.setProperty("--sidebar-primary", STORE_COLORS.primary);
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <CartProvider>
          <SectionBoundary area="aviso_catalogo" label="o aviso do catálogo" compact>
            <CatalogNotice />
          </SectionBoundary>
          {/* Required: nested routes render here. Removing <Outlet /> breaks all child routes. */}
          <Outlet />
          <MobileNav />
          <PwaManager />
          <SectionBoundary area="carrinho_gaveta" label="o carrinho lateral" compact>
            <CartDrawer />
          </SectionBoundary>
          <Toaster position="top-center" theme={theme ?? "light"} />
        </CartProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
}
