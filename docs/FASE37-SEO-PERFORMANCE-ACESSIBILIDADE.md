# Fase 37 — SEO, performance, escalabilidade e acessibilidade

Mercado Matos, loja única (vermelho/logo Matos; não white-label). Contrato:
SEO rastreável com dados reais, catálogo paginado sob demanda sem carregar
tudo no root e WCAG 2.2 AA — sem inventar domínio, rating, preço, estoque
ou métrica.

## Auditoria antes (main 8758d1d)

- Root `getCatalog` carregava até **5.000 produtos + 10.000 variações** em
  toda página (9 queries); com os 210 produtos atuais o JSON completo dos
  produtos mede **268.728 bytes** no banco real.
- Categoria só via query na home (`/?cat=<slug>`), sem rota própria;
  ofertas sem página; `robots.txt` estático sem sitemap; **sem
  `sitemap.xml`**; canonical relativo parcial; produto sem canonical nem
  Product/Offer JSON-LD; breadcrumb só em receita (sem o visível);
  404 genérico sem atalhos.
- Bundle cliente: 79 arquivos JS, 2.277.905 B (gzip 659.508 B); chunk da
  home 432.609 B, Header 342.620 B, admin monolítico 825.381 B (todos os
  painéis + recharts de uma vez).
- Acessibilidade: sem skip link, sem `prefers-reduced-motion`, tabelas
  admin sem `scope` consistente, vermelho da marca `#e00202` sobre fundo
  escuro = **3,57:1** (reprova AA para texto normal; sobre branco e com
  texto branco = 5,03:1, aprovado).
- Sem ferramenta real de Lighthouse/axe/Chromium neste ambiente: LCP/INP/
  CLS **não medidos** (não inventados). `vite preview` já estava quebrado
  antes da fase (preset nitro/cloudflare sem `dist/server/server.js`);
  smoke SSR feito via `vite dev`.

## O que mudou

### SEO (`src/lib/seo.ts`, puro e testado)

- `seoHead` único: título/descrição dinâmicos, OG/Twitter, canonical.
  Canonical absoluto só com `VITE_SITE_URL` configurada (validada em
  `src/config/store.ts`); sem ela, relativo — nenhum domínio inventado.
- Novas rotas SSR paginadas no servidor (24/página, `?pagina=&ordem=`,
  links prev/next, ordenação por formulário GET): **`/categoria/$slug`**
  e **`/ofertas`**, com breadcrumb visível + `BreadcrumbList`/`ItemList`.
- Produto: loader por slug (`getProductBySlug`, só ele + relacionados),
  canonical, OG product e **Product/Offer** com preço/moeda BRL e
  disponibilidade reais (estoque desconhecido omite `availability`;
  esgotado = `OutOfStock`; **sem rating inventado**).
- Receitas: `Recipe` + breadcrumb visível/estruturado; home/sobre/
  assistente com canonical; GroceryStore/Organization só com contato real.
- **`/sitemap.xml` dinâmico** no servidor: home, ofertas (se houver),
  receitas, sobre, assistente, categorias, produtos ativos com slug e
  `lastmod` = `updated_at` real; privados excluídos, dedupe, escape XML.
  **`/robots.txt` dinâmico** com `Sitemap:` e disallows privados
  (admin/conta/carrinho/despensa/favoritos/listas/lista/pedidos/
  entregador/reset). Origem = `VITE_SITE_URL` ou origem real da
  requisição. O `public/robots.txt` estático fica sincronizado como
  fallback (mesmos disallows, sem linha Sitemap por não conhecer o
  domínio) para deploys que servem o arquivo antes do handler.
  Cache público 1h + `stale-while-revalidate` + **ETag**
  (304 verificado).
- Redirects legados 301: `/?cat=<slug>` (só esse filtro) →
  `/categoria/<slug>`; `/produtos/…`, `/categorias/…`, `/receita/…`,
  `/oferta`, barra final nas rotas públicas.
- `noindex, nofollow` em admin/checkout/conta/despensa/favoritos/listas/
  lista compartilhada/meus pedidos/entregador/reset (via `seoHead`).
- 404 útil com atalhos (início/ofertas/receitas) e produto/categoria
  inexistentes com saída clara. Conteúdo no HTML do SSR (verificado:
  título, canonical, breadcrumb e grade na resposta do servidor).

### Catálogo sob demanda (escalabilidade)

- Root leve `getCatalogLight`: categorias + **destaques** (ofertas reais
  - mais vendidos reais, teto 48) + entrega + marca + contagens por
    categoria. Variantes só dos produtos pedidos (antes: até 10.000).
    JSON dos destaques no banco real: **59.354 bytes** (−78% vs catálogo
    completo atual; o teto não cresce com o catálogo).
- Cache único de produtos (`src/lib/catalog.ts`): busca/categoria/produto
  registram o que paginaram; `useCatalog`/`byId` leem destaques + cache
  (fonte única de preço/estoque). `getProductsByIds` (teto 200, ordem
  pedida) hidrata **carrinho, favoritos, listas, despensa, receitas,
  assistente, lista compartilhada, recompra, recorrências, complementos
  e promoções** por IDs, com dedupe de pedidos simultâneos.
- Carrinho: linha só é removida quando o servidor confirma ausência
  (`isKnownMissing`); falha de rede não apaga nada e o sync com a conta
  espera a hidratação (não apaga linhas da conta por desconhecimento).
- Busca/categoria/ofertas paginam no servidor (Fase 19); página
  "fallback" PostgREST também é página real (só erro de rede usa cache).
  Facetas (marca/subcategoria/unidade) via RPC `catalog_facets` com
  fallback de colunas leves; seletores (despensa/listas/recorrência/
  admin) buscam paginado a partir de 2 letras (`useProductSearch`).
- `getCatalog` completo fica só para o assistente **no servidor**
  (contrato Fase 34); nunca mais no root/navegador.

### Performance

- Code-split: painéis do admin lazy por módulo (chunk inicial do admin
  825.381 B → **25.370 B**; BI/recharts só ao abrir Relatórios), gaveta
  do carrinho/PWA/toasts lazy no root (Header 342.620 B → **20.950 B**;
  home 432.609 B → **360.375 B**). Total de chunks sobe um pouco pelas
  rotas novas (148 arquivos, 2.325.496 B, gzip 702.419 B) — o que cai é
  o que cada página baixa primeiro.
- Imagens: `ProductImage` mantém moldura fixa/lazy/dimensões; `srcset`
  só quando a URL segue o padrão real da central de mídia
  (`media/<uuid>.webp` 1200w + `<uuid>-thumb.webp` 320w); hero com
  `fetchPriority="high"` e dimensões.
- Cache/ETag onde seguro: sitemap/robots (acima); manifest/ícones já
  tinham cache (Fase 35). HTML de loja não ganha cache público (preço/
  estoque/sessão).
- Query de categoria no banco real após a 0029: bitmap index scan
  `products_category_page_idx`, execução **0,131 ms** (23 linhas).

### Acessibilidade WCAG 2.2 AA

- Skip link "Pular para o conteúdo" + `main#conteudo` focável em todas
  as rotas; landmarks (`header/nav` rotulados/`main`/`footer`), breadcrumb
  com `aria-current`, hierarquia de títulos do rodapé corrigida.
- Contraste: claro mantém `#e00202`/branco (5,03:1); escuro usa vermelho
  claro `#ff5252` com texto `#171717` (**5,62:1** nos dois sentidos) e
  hover `#ff7a7a` (7,1:1), aplicado por tema no root e nos tokens.
- Foco visível 3px (+ `forced-colors`), teclado (combobox da busca,
  paginação/ordenação por links/formulário, modais Radix com foco preso
  e Escape), alvos ≥44px nos atalhos novos, `prefers-reduced-motion`,
  sem rolagem horizontal do corpo (zoom 200%/telas pequenas).
- Forms: labels/`aria-label` nos campos de busca do cliente, erros com
  `aria-describedby` onde já existiam (checkout/form) mantidos; tabelas
  com `th scope="col"` (114 cabeçalhos + padrão no `TableHead`); alt
  real nas fotos e "Imagem indisponível" no fallback.

## Migration 0029

Índices de leitura (slug/updated_at/categoria/ofertas/marca/subcategoria,
parciais em ativos) + RPCs agregadas `catalog_category_counts()` e
`catalog_facets()` (só catálogo público, sem custo). Provada em Postgres
descartável (PGlite, cadeia completa 0000→0029 + rerun idempotente,
contagens somam 210) e **aplicada em gslydyfzyzukxkpjzhxx**: antes
210 produtos/210 ativos/10 categorias/54 ofertas/210 com slug; depois
210 ativos, contagens por categoria somando 210, facetas 88 marcas/
0 subcategorias/3 unidades, 6 índices novos. Sem a 0029 o app degrada
honestamente (contagens ausentes, facetas por fallback).

## Verificação

- Testes novos: `seo.test.ts` (URL/sitemap/robots/structured/redirects),
  `fase37-contract.test.ts`, `fase37-ui.test.tsx` (breadcrumb/srcset).
- Smoke SSR local (`vite dev`): `/` 200 com título/canonical/ofertas no
  HTML, `/categoria/mercearia` 200 com breadcrumb, `/ofertas` e
  `/receitas` 200, produto real 200 com Product JSON-LD BRL,
  `/robots.txt` e `/sitemap.xml` (47.986 B) 200, `/?cat=mercearia` e
  `/produtos/…` 301, inexistente 404, ETag → 304.
- Não verificado aqui: LCP/INP/CLS/Lighthouse (sem ferramenta real),
  leitor de tela real, aparelho físico — homologar no deploy com
  `VITE_SITE_URL` do domínio final antes de divulgar o sitemap.
