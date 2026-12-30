import { useEffect } from "react";
import { Link, useRouter, type ErrorComponentProps } from "@tanstack/react-router";
import { AlertTriangle, RotateCw } from "lucide-react";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { SectionBoundary } from "@/components/SectionBoundary";
import { reportLovableError } from "@/lib/lovable-error-reporting";

/**
 * Tela de erro de uma página da loja: mantém cabeçalho, rodapé e carrinho, e oferece
 * nova tentativa. Use em `errorComponent` de cada rota para que uma falha não derrube o site.
 */
export function routeError(area: string, label: string) {
  return function RouteErrorComponent({ error, reset }: ErrorComponentProps) {
    const router = useRouter();
    useEffect(() => {
      console.error(`[falha na página] ${area}:`, error instanceof Error ? error.message : "erro");
      reportLovableError(error, { boundary: `route_${area}` });
    }, [error]);
    return (
      <div className="min-h-screen bg-background">
        <SectionBoundary area={`${area}_header`} label="o menu" compact>
          <Header />
        </SectionBoundary>
        <main id="conteudo" tabIndex={-1} className="mx-auto max-w-xl px-4 py-16">
          <div role="alert" className="rounded-xl border border-border bg-card p-6 text-center">
            <AlertTriangle className="mx-auto size-7 text-primary" aria-hidden />
            <h1 className="mt-2 text-lg font-bold text-foreground">
              Não foi possível abrir {label}.
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Seu carrinho e sua conta estão seguros. Tente de novo em instantes.
            </p>
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              <button
                type="button"
                onClick={() => {
                  router.invalidate();
                  reset();
                }}
                className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary-dark"
              >
                <RotateCw className="size-4" /> Tentar novamente
              </button>
              <Link
                to="/"
                className="inline-flex items-center rounded-lg border border-border px-4 py-2 text-sm font-semibold hover:border-primary"
              >
                Voltar ao início
              </Link>
            </div>
          </div>
        </main>
        <Footer />
      </div>
    );
  };
}
