# Mercado Matos — e-commerce

Site/catálogo de compras online de **um único mercado: Mercado Matos**,
com identidade visual vermelha e logo oficial Matos em tudo (vitrine,
admin, PWA, SEO e mensagens). **Não é white-label multi-empresa.**

- Acessos totais e iguais: Miguel (desenvolvedor) e Mercado Matos
  (proprietário/super admin) — migration `0028`, provado no projeto
  Supabase do mercado (137/137 permissões RBAC para os dois).
- `stores`/`platform_admins`/`store_members` são estrutura interna já
  aplicada; não há UI de várias empresas e nenhum dado foi apagado.
- Vender outro e-commerce = **copiar este código** e adaptar nome, logo,
  cores, contatos e banco no deploy do outro mercado (variáveis
  `VITE_STORE_*` em `src/config/store.ts` existem para isso).
- Detalhe: [`docs/AJUSTE-MERCADO-MATOS-LOJA-UNICA.md`](docs/AJUSTE-MERCADO-MATOS-LOJA-UNICA.md).
  Contratos históricos das fases (incl. o antigo desenho white-label da
  Fase 17, superado por este ajuste) seguem em `docs/`.

- Auditoria de regressão global (29–30/12/2026): checkout com
  confirmação explícita de estoque a confirmar (210 produtos sem estoque
  informado, política `confirm` intacta), migration `0033` de grants/
  colunas sensíveis/BI aplicada no projeto do mercado, pagamento
  presencial controlado por `payment_methods_config` no checkout e no
  servidor, RBAC granular nas server functions principais e margem do
  BI só com `costs.view`. Detalhe, provas e pendências:
  [`docs/AUDITORIA-REGRESSAO-GLOBAL.md`](docs/AUDITORIA-REGRESSAO-GLOBAL.md).

---

# Histórico — Mercado Matos: Sua Mercearia Online

# IDENTIDADE OFICIAL DO PROJETO — MERCADO MATOS ## NOME DA EMPRESA O nome oficial da plataforma deve ser: # MERCADO MATOS Utilizar o nome "Mercado Matos" em todos os locais institucionais e necessários do sistema. Exemplos: - Header - Logo - Footer - Página inicial - Página "Sobre nós" - Checkout - Confirmação de pedido - E-mails futuros - Mensagens de pedido - WhatsApp - Área administrativa - Títulos e textos institucionais NÃO utilizar nomes genéricos como: - Minha Mercearia - Mercado Online - Supermercado - Nome fictício O nome oficial do negócio é sempre: # MERCADO MATOS --- # LOGO OFICIAL Utilizar como logo oficial do projeto a imagem da logo fornecida pelo proprietário do Mercado Matos. A logo enviada possui a identidade visual original do Mercado Matos e deve ser utilizada como referência principal da marca. ## REGRA OBRIGATÓRIA PARA A LOGO A única alteração permitida na logo é: # ALTERAR O FUNDO DA LOGO PARA VERMELHO Preservar: - O nome MERCADO - O nome MATOS - A estrutura visual da logo - O carrinho presente na logo - As proporções dos elementos - A composição original - A identidade da marca NÃO redesenhar completamente a logo. NÃO alterar o nome. NÃO substituir os elementos principais. NÃO criar um logotipo diferente. Apenas adaptar o fundo para a identidade visual do projeto. --- # APLICAÇÃO VISUAL DA LOGO Criar uma versão visual adequada para ser utilizada sobre o fundo vermelho. O resultado deve manter boa legibilidade. A marca deve ficar profissional e moderna. Utilizar a logo principalmente em: - Header - Menu mobile - Página inicial - Login - Checkout - Footer - Área administrativa quando necessário A logo deve possuir versões responsivas adequadas para: - Desktop - Tablet - Mobile No mobile, garantir que a logo não ocupe espaço excessivo no header. --- # PALETA OFICIAL DO MERCADO MATOS A identidade visual deve ser construída principalmente com: ## VERMELHO — COR PRINCIPAL Utilizar como cor principal da marca. Aplicar em: - Fundo relacionado à logo - Botões principais - Call To Actions - Promoções - Ofertas - Preços especiais - Badges - Destaques importantes - Estados ativos - Elementos de navegação selecionados ## BRANCO — COR DE CONTRASTE Utilizar para: - Fundos principais - Cards - Áreas de conteúdo - Contraste com vermelho - Textos sobre fundos vermelhos quando necessário ## PRETO FOSCO — COR SECUNDÁRIA Utilizar para: - Header quando fizer sentido - Footer - Textos - Navegação - Elementos institucionais - Ícones - Áreas administrativas A identidade visual final deve transmitir: - Mercado moderno - Confiança - Economia - Organização - Rapidez - Qualidade - Proximidade com o cliente --- # REGRA DE IDENTIDADE VISUAL O site deve possuir identidade própria do: # MERCADO MATOS Pode se inspirar na organização, experiência de compra e estrutura de supermercados digitais modernos. Porém: NÃO copiar a identidade visual do site de referência. NÃO copiar: - Logo - Marca - Nome - Textos - Imagens - Banners - Identidade visual - Elementos proprietários Criar uma experiência original para o Mercado Matos. --- # HEADER DO MERCADO MATOS O header deve possuir a identidade visual oficial. Estrutura sugerida: [ LOGO MERCADO MATOS ] [ DEPARTAMENTOS ] [ BUSCAR PRODUTOS ] [ INFORMAR CEP ] [ LISTA DE COMPRAS ] [ FAVORITOS ] [ MINHA CONTA ] [ CARRINHO ] No desktop, criar uma experiência organizada e profissional. No mobile: - Logo compacta - Menu responsivo - Busca acessível - Carrinho visível - Navegação simplificada --- # TEXTOS INSTITUCIONAIS Utilizar o nome Mercado Matos nos textos. Exemplos: "Compre online no Mercado Matos." "Suas compras de forma rápida e prática." "Ofertas especiais do Mercado Matos." "Encontre tudo o que você precisa no Mercado Matos." "Obrigado por comprar no Mercado Matos." "Seu pedido no Mercado Matos foi realizado com sucesso." --- # WHATSAPP No fluxo de pedido via WhatsApp, gerar mensagens utilizando o nome oficial. Exemplo: Olá! Gostaria de realizar este pedido no Mercado Matos: Produtos: - Produto X - Produto Y - Produto Z Subtotal: Entrega: Total: Obrigado. O número de WhatsApp deve continuar configurável posteriormente pelo administrador. --- # FOOTER OFICIAL O footer deve apresentar claramente: # MERCADO MATOS Também incluir: - Atendimento - WhatsApp - Telefone - Horário de funcionamento - Nossas lojas - Como comprar - Formas de pagamento - Minha conta - Política de privacidade - Termos de uso Rodapé final: © Mercado Matos — Todos os direitos reservados. --- # EXPERIÊNCIA FINAL O resultado deve ser um e-commerce completo e profissional chamado: # MERCADO MATOS A experiência deve parecer a plataforma digital oficial de uma mercearia moderna. O usuário deve reconhecer imediatamente a marca Mercado Matos através: - Da logo oficial - Do nome da empresa - Da paleta vermelho, branco e preto fosco - Da comunicação visual - Da experiência profissional de compra Todas as funcionalidades do projeto principal devem continuar existindo e funcionando normalmente.

This project was built with [Lovable](https://lovable.dev).

## Build with Lovable

Continue developing this project in the [Lovable editor](https://lovable.dev/projects/86a10cd0-db90-4b44-bc7e-3db207bbdf5d).

- **Ship faster**: describe what you want to build and Lovable handles the code.
- **Stay in sync**: every change made in Lovable is committed straight to this repository.
- **Full ownership**: this code is yours. Push to `main` on GitHub and your changes sync back into Lovable, ready for your next prompt.

## Development

Prefer working locally? You need Node.js and npm — [install with nvm](https://github.com/nvm-sh/nvm#installing-and-updating).

```sh
git clone <this-repository-url>
cd <repository-name>
npm i
npm run dev
```
