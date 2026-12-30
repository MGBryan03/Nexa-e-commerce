import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { STORE_NAME } from "@/config/store";
import { seoHead } from "@/lib/seo";
import { Footer } from "@/components/Footer";
import { Header } from "@/components/Header";
import { Loading } from "@/components/Loading";
import { CourierPanel } from "@/components/courier/CourierPanel";
import { routeError } from "@/components/RouteError";
import { SectionBoundary } from "@/components/SectionBoundary";
import { useAuth } from "@/lib/auth";
import { checkIsCourier } from "@/lib/logistics.functions";

/**
 * Fase 27 — área restrita do entregador (/entregador).
 * Gate: login + registro couriers ativo vinculado (checkIsCourier no
 * servidor). Entregador não acessa /admin; as server functions e RPCs
 * revalidam posse/ativo a cada ação — esconder UI não é a segurança.
 */
export const Route = createFileRoute("/entregador")({
  head: () =>
    seoHead({
      title: `Área do entregador | ${STORE_NAME}`,
      description: `Entregas atribuídas na loja ${STORE_NAME}.`,
      noindex: true,
    }),
  component: EntregadorPage,
  errorComponent: routeError("entregador", "suas entregas"),
});

function EntregadorPage() {
  const { user, loading } = useAuth();
  const check = useServerFn(checkIsCourier);
  const role = useQuery({
    queryKey: ["courier", "role", user?.id],
    queryFn: () => check(),
    enabled: !!user,
  });

  let body;
  if (loading || (user && role.isLoading))
    body = <Loading label="Verificando acesso..." className="justify-center py-20" />;
  else if (!user)
    body = (
      <p className="py-20 text-center">
        Entre com a conta vinculada ao seu cadastro de entregador.{" "}
        <Link to="/conta" className="font-semibold text-primary underline">
          Entrar
        </Link>
      </p>
    );
  else if (role.isError)
    body = (
      <div
        role="alert"
        className="mx-auto max-w-xl rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-center text-sm"
      >
        <p className="font-semibold">Não foi possível verificar seu cadastro agora.</p>
        <p className="mt-1 text-muted-foreground">
          Isso não significa que você não seja entregador; tente novamente.
        </p>
        <button
          type="button"
          onClick={() => void role.refetch()}
          className="mt-3 min-h-11 rounded-md bg-primary px-4 font-semibold text-primary-foreground"
        >
          Tentar de novo
        </button>
      </div>
    );
  else if (!role.data?.isCourier)
    body = (
      <p className="py-20 text-center">
        Esta área é restrita a entregadores ativos da loja {STORE_NAME}.
        {role.data && !role.data.migration_applied
          ? " A logística de entregadores ainda não foi ativada neste ambiente."
          : " Peça ao administrador para vincular sua conta ao cadastro de entregador."}
      </p>
    );
  else
    body = (
      <SectionBoundary area="entregador" label="suas entregas">
        <CourierPanel />
      </SectionBoundary>
    );

  return (
    <div className="min-h-screen bg-background">
      <Header />
      <main id="conteudo" tabIndex={-1} className="mx-auto max-w-3xl px-4 py-8">
        <h1 className="mb-6 text-2xl font-bold">
          Minhas entregas{role.data?.name ? ` — ${role.data.name}` : ""}
        </h1>
        {body}
      </main>
      <Footer />
    </div>
  );
}
