import { createFileRoute } from "@tanstack/react-router";
import { STORE_DESCRIPTION, STORE_NAME, STORE_TAGLINE } from "@/config/store";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";

export const Route = createFileRoute("/sobre")({
  head: () => ({
    meta: [
      { title: `Sobre nós | ${STORE_NAME}` },
      {
        name: "description",
        content: STORE_DESCRIPTION,
      },
      { property: "og:title", content: `Sobre nós | ${STORE_NAME}` },
      { property: "og:description", content: `A história e os serviços: ${STORE_NAME}.` },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
      { property: "og:url", content: "/sobre" },
    ],
    links: [{ rel: "canonical", href: "/sobre" }],
  }),
  component: SobrePage,
});

function SobrePage() {
  return (
    <div className="min-h-screen bg-background">
      <Header />
      <main className="mx-auto max-w-3xl space-y-10 px-4 py-12">
        <section>
          <h1 className="text-3xl font-extrabold text-foreground">Sobre {STORE_NAME}</h1>
          <p className="mt-4 text-muted-foreground">
            {STORE_TAGLINE} A {STORE_NAME} nasceu para tornar as compras do dia a dia mais simples,
            unindo atendimento próximo com a praticidade de uma plataforma digital moderna: você
            escolhe, confirma e recebe em casa.
          </p>
        </section>

        <section id="como-comprar" className="scroll-mt-40">
          <h2 className="text-xl font-bold text-primary">Como comprar</h2>
          <ol className="mt-3 list-decimal space-y-2 pl-5 text-sm text-muted-foreground">
            <li>Escolha os produtos e adicione ao carrinho.</li>
            <li>Confira o resumo do pedido e o valor da entrega.</li>
            <li>Finalize pelo WhatsApp e combine pagamento e horário de entrega.</li>
          </ol>
        </section>

        <section id="pagamento" className="scroll-mt-40">
          <h2 className="text-xl font-bold text-primary">Formas de pagamento</h2>
          <p className="mt-3 text-sm text-muted-foreground">
            Pix, dinheiro, cartão de débito e crédito na entrega.
          </p>
        </section>

        <section id="privacidade" className="scroll-mt-40">
          <h2 className="text-xl font-bold text-primary">Política de privacidade</h2>
          <p className="mt-3 text-sm text-muted-foreground">
            Os dados informados são usados apenas para processar e entregar o seu pedido na{" "}
            {STORE_NAME}. Não compartilhamos suas informações com terceiros para fins de
            publicidade.
          </p>
        </section>

        <section id="termos" className="scroll-mt-40">
          <h2 className="text-xl font-bold text-primary">Termos de uso</h2>
          <p className="mt-3 text-sm text-muted-foreground">
            Preços e disponibilidade podem variar conforme o estoque das lojas. A confirmação final
            do pedido é feita pelo atendimento da {STORE_NAME}.
          </p>
        </section>
      </main>
      <Footer />
    </div>
  );
}
