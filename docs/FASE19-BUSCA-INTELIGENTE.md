# Fase 19 — Busca inteligente, filtros e descoberta

Contrato da Fase 19 do Nexxa e-commerce (white label, ex-Mercado Matos).
Item só é "pronto" com prova registrada (ambiente, data, evidência).

## Entregue no código

- **Motor puro** (`src/lib/catalog-search.ts`, testado): normalização de
  acentos/caixa, palavras parciais, tolerância a erro de digitação
  (Damerau-Levenshtein com limiar por tamanho; `arros` encontra arroz),
  sinônimos comerciais configuráveis (`SEARCH_SYNONYMS`, ex.: `coca` →
  Coca-Cola, `refri` → refrigerante), busca por nome, marca, SKU, EAN
  (produto e variações; código exato vai ao topo), categoria,
  subcategoria e características. `leite sem lactose` prioriza
  zero-lactose sem esconder o comum. Inativos/arquivados nunca aparecem.
  `didYouMean` sugere correção a partir do vocabulário real do catálogo.
- **Filtros combináveis**: departamento, subcategoria, marca, faixa de
  preço, disponibilidade, unidade de venda, promoção e características
  (sem glúten, zero lactose, vegano, orgânico, proteico). Ordenação:
  relevância, mais vendidos, menor/maior preço, nome, maior desconto.
  Chips de filtros ativos removíveis, contagem e limpar todos.
- **URL compartilhável**: termo, filtros e ordenação sincronizados com a
  URL (`filtersToSearch`/`parseCatalogSearch`, validação na leitura);
  voltar/avançar do navegador restaura o estado. Busca funciona de
  qualquer rota (Header navega para os resultados).
- **Autocomplete** (`SearchBox`): sugestões em tempo real com debounce
  de 250 ms, descarte de resposta obsoleta, estado de carregamento,
  navegação por teclado e acessibilidade (combobox/listbox). Histórico
  local de pesquisas (excluir item/limpar) e pesquisas populares.
- **Servidor paginado** (`src/lib/search.functions.ts`): `searchCatalogPage`
  consulta página + total sem carregar o catálogo inteiro na busca;
  `recordSearchTerm`/`getPopularSearches` registram só o termo
  normalizado (sem PII; e-mail e sequências longas de dígitos recusados).

## Popularidade real, sem inventar

- "Mais vendidos" usa vendas reais: na RPC da migration `0010`, soma de
  `order_items` dos últimos 30 dias (pedidos não cancelados); no
  catálogo atual, `best_sellers(24)` (migration `0004`, retorna vazio
  com menos de 3 pedidos válidos/30d — sem base, nenhum número aparece).
- Sem dados de venda, a ordenação por popularidade cai para relevância.
  Pesquisas populares vêm dos termos realmente registrados; sem registro
  no servidor, usa a contagem real do histórico local do aparelho.

## Migration 0010 (escrita, NÃO aplicada)

`drizzle/migrations/0010_fase19_busca_inteligente.sql`: `pg_trgm`,
índices trigram/FTS (português) parciais em produtos ativos, tabelas
`search_synonyms`/`search_terms` sem leitura direta (RLS sem policy) e
RPCs `search_products`/`record_search_term`/`popular_search_terms`
(security definer, só ativos, filtros, paginação com total).

Aplicar só em ambiente identificado, com backup + restore provado e
homologação; produção com autorização separada. Smoke após aplicar:
sinônimo (`coca`), typo, acento, filtros combinados, paginação,
record/popular.

## Limitação honesta até aplicar a 0010

Sem a migration, a RPC não existe: o servidor responde com consulta
paginada PostgREST (filtros e `ilike`, sem typo/sinônimo) e a tela de
resultados usa o motor local sobre o catálogo já carregado pela vitrine
(com typo/sinônimos). A busca paginada completa no servidor — milhares
de produtos sem carregar o catálogo — vale após a `0010` aplicada e
provada. A vitrine raiz ainda carrega o catálogo (limite 5000) para
carrinho/receitas; reduzir isso é trabalho futuro registrado.
