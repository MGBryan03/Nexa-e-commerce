import { createFileRoute } from "@tanstack/react-router";
import { STORE_DESCRIPTION, STORE_NAME, STORE_TAGLINE } from "@/config/store";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { Breadcrumbs } from "@/components/Breadcrumbs";
import { breadcrumbJsonLd, jsonLdScript, seoHead } from "@/lib/seo";

export const Route = createFileRoute("/sobre")({
  head: () => ({
    ...seoHead({
      title: `Sobre nós | ${STORE_NAME}`,
      description: STORE_DESCRIPTION,
      path: "/sobre",
    }),
    scripts: [
      jsonLdScript(breadcrumbJsonLd([{ name: "Início", path: "/" }, { name: "Sobre nós" }])),
    ],
  }),
  component: SobrePage,
});

function SobrePage() {
  return (
    <div className="min-h-screen bg-background">
      <Header />
      <Breadcrumbs crumbs={[{ name: "Início", path: "/" }, { name: "Sobre nós" }]} />
      <main id="conteudo" tabIndex={-1} className="mx-auto max-w-3xl space-y-10 px-4 py-12">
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
            <li>
              Finalize pelo site, escolhendo entre as opções de entrega ou retirada e de pagamento
              exibidas no fechamento.
            </li>
          </ol>
        </section>

        <section id="pagamento" className="scroll-mt-40">
          <h2 className="text-xl font-bold text-primary">Formas de pagamento</h2>
          <p className="mt-3 text-sm text-muted-foreground">
            As formas de pagamento disponíveis são as exibidas e confirmadas no fechamento do pedido
            no site; elas podem variar conforme a configuração vigente da loja.
          </p>
        </section>

        <section id="privacidade" className="scroll-mt-40">
          <h2 className="text-xl font-bold text-primary">Política de privacidade</h2>
          <div className="mt-3 space-y-2 text-sm text-muted-foreground">
            <p>
              Coletamos os dados necessários para conta, pedido, entrega, pagamento na entrega,
              atendimento e segurança (nome, contato, endereços, itens e histórico de compras).
              Comunicações de marketing só são enviadas com seu consentimento por canal, que pode
              ser revogado a qualquer momento na sua conta; mensagens do pedido são transacionais.
            </p>
            <p>
              Usamos armazenamento local essencial para carrinho, listas, despensa e preferências
              neste aparelho. Registros comerciais/fiscais são conservados pelo prazo exigido; dados
              operacionais temporários são expurgados conforme a retenção configurada.
            </p>
            <p>
              Na área Minha conta você pode corrigir dados, exportar uma cópia e solicitar acesso,
              correção, exclusão ou revogação de consentimento. Texto em revisão para validação
              jurídica e aprovação do estabelecimento — versão 2026-12-29.
            </p>
          </div>
        </section>

        <section id="termos" className="scroll-mt-40">
          <h2 className="text-xl font-bold text-primary">Termos de uso</h2>
          <div className="mt-3 space-y-2 text-sm text-muted-foreground">
            <p>
              Preços e disponibilidade são confirmados no fechamento do pedido; se algo mudar,
              pedimos sua nova confirmação antes de concluir. Produtos por peso têm valor final
              conforme o peso separado, com aprovação quando houver diferença.
            </p>
            <p>
              Pagamento online não está ativo: o pagamento é na entrega ou retirada, pelos meios
              informados no checkout. Texto em revisão para validação jurídica e aprovação do
              estabelecimento — versão 2026-12-29.
            </p>
          </div>
        </section>
      </main>
      <Footer />
    </div>
  );
}
