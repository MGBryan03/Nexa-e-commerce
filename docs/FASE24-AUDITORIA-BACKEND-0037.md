# Fase 24 — correções residuais da auditoria (backend/DB, migration 0037)

Loja única Mercado Matos. Migration `0037_fase24_disponibilidade_csv_pausa_admin_bi.sql`
aditiva/idempotente, **não aplicada por este pacote** — aplicar só com autorização
separada, backup lógico com restore provado e homologação (coordenador). Nada de
cobrança/integração/SaaS é ativado. Prova descartável:
`node scripts/test-fase24-0037.mjs` (cadeia completa + reaplicação da 0037).

## Disponibilidade comercial (crítico)

- Fonte: `inventory_balances` (físico/reservado/bloqueado) + lote vencido ainda
  não bloqueado, pela regra da 0011 (inline set-based, ver Escala). `products.stock` continua
  cache do físico e **não** decide mais a vitrine.
- Views internas `product_commercial_availability` /
  `variant_commercial_availability` (sem grant direto). Produto com variações
  ativas agrega as variações; sem variações usa o saldo próprio; sem saldo
  (legado) deriva do cache como `stock_available` — sem inventar saldo.
- `catalog_availability(product_ids)` (anon): `available_qty`, `stock_state`
  (`available|out_of_stock|unknown`), `is_available`,
  `requires_confirmation`, `availability_updated_at`. Não expõe
  físico/reservado/bloqueado ao público.
- `admin_availability(product_ids)` (`products.view`/admin): quebra completa
  físico/reservado/bloqueado/vencido/disponível/mínimo.
- Desconhecido ≠ indisponível: `available_qty NULL`, estado `unknown`,
  `is_available=true`, `requires_confirmation=true` (confirmação no checkout,
  política do banco). Critério da auditoria: 10/3/7 → disponível 0,
  `out_of_stock` em catálogo, busca, variação, cartão, janela rápida e
  carrinho; compra continua recusada no banco.
- `search_products` redefinida (mesmo ranking/filtros da 0010): filtro
  "disponíveis" usa o estado comercial, `stock` devolvido é
  `floor(disponível)` (NULL se desconhecido) e ganha `available_qty`,
  `stock_state`, `updated_at`.
- App: `applyCommercialAvailability` enriquece catálogo leve, destaques,
  hidratação por IDs, página do produto, catálogo do assistente e fallback da
  busca; `Product`/`ProductVariant` ganham `availableQty`, `stockState`,
  `availabilityUpdatedAt`; `isAvailable`/`isVariantAvailable`/`stockStateOf`
  são a regra única (fracionado de peso não vira esgotado pelo floor).
- Cache: mudança de saldo/lote toca `products.updated_at` (trigger) e o cache
  do cliente compara também `availabilityUpdatedAt`. Pré-0037 a RPC não
  existe e o app mantém o legado registrando o erro — a correção vale após
  aplicar a migration, nunca fingindo disponibilidade não calculada.

## CSV transacional (modo integral) + histórico

- `import_products_csv(rows, ignored_columns, warnings, file_name, checksum)`
  (`products.edit`/admin): valida **todas** as linhas antes de escrever
  (identidade, duplicidades no arquivo, SKU/EAN/slug de outro produto,
  departamento, preço, unidade, situação, EAN, slug, loja, imagem https),
  grava o lote inteiro numa transação e, em qualquer falha, reverte tudo —
  só o registro do lote falho permanece. Sem insert+upsert separados.
- Estoque de produto existente é descartado com aviso (saldo único); produto
  novo usa `stock` como estoque inicial (abertura da 0036). Colunas fora do
  contrato entram em `ignoredColumns` na prévia, viram aviso visível e são
  persistidas.
- `product_import_batches`: lote, modo `integral`, status, total,
  criados/atualizados, colunas ignoradas, avisos, erros, arquivo, ator e
  horários. Leitura por `products.view`/admin; escrita só pela RPC.
- App: `importAdminProducts` chama a RPC e devolve
  `count/created/updated/batchId/mode/ignoredColumns/warnings`;
  `listProductImportBatches` pagina o histórico. Sem a 0037, a importação
  recusa honestamente em vez de voltar à gravação parcial.

## Pausa da loja completa

- `stores.operation_state`: `open` (verde), `restricted` (amarela, aceita
  pedidos com aviso), `temporarily_closed` (vermelha) e `maintenance`
  (preta) — só os dois últimos bloqueiam pedidos novos. Campos: motivo,
  mensagem pública (`orders_paused_message`), previsão de retorno,
  reabertura automática, responsável (id+nome) e `paused_at`.
  `orders_paused` (0036) vira derivado sincronizado por trigger; escrita
  antiga só do booleano também vira estado.
- `set_store_operation_state` (`settings.edit`/admin): valida motivo
  (não-aberto), mensagem (fechado/manutenção) e reabertura futura; repetição
  idêntica não muda nem duplica histórico. `store_operation_history` guarda
  transição, motivo, mensagem, previsão, reabertura, responsável e ator.
- Reabertura automática: o guard de pedidos e `store_operation_status`
  tratam vencimento como aberta mesmo sem cron;
  `reopen_expired_store_pauses` materializa e registra no histórico
  (agendar no servidor/cron é passo do coordenador).
- Pedidos existentes, retry idempotente, carrinho e compras anteriores nunca
  são tocados. App: `getStoreOperation`, `setStoreOperation`,
  `listStoreOperationHistory`, `reopenExpiredStorePauses`; a vitrine recebe
  `operationState`/mensagem/previsão/responsável em `StoreBranding`
  (estado efetivo, reabertura vencida já conta aberta). `saveStoreSettings`
  com pausa antiga passa pela RPC para gerar histórico (fallback 0036
  pré-migration).

## Paginação administrativa no servidor

- `admin_products_page`, `admin_variants_page`, `admin_orders_page`:
  busca em todo o conjunto, filtros (departamento/situação/estado comercial;
  produto/situação/estado; situação/período de entrega), total real,
  ordenação determinística com desempate por id e linhas com a quebra de
  disponibilidade (produtos/variações). Substitui os tetos 5.000/10.000/300
  das listagens antigas, que continuam para compatibilidade da UI atual.
- App: `listAdminProductsPage`, `listAdminVariantsPage`,
  `listAdminOrdersPage` (schemas em `admin-schemas.ts`, página até 100).
  `exportAll=true` devolve o conjunto filtrado inteiro até 20.000 linhas,
  com `truncated` honesto acima disso. Seleção em massa entre páginas é UI;
  o backend entrega IDs/linhas do filtrado inteiro para exportar/selecionar.

## Demanda de busca p/ BI (Fase 29)

- `search_demand_daily` (agregado diário sem PII): buscas executadas na
  página 1 sem outros filtros, com total e disponíveis conhecidos —
  pesquisa sem resultado e pesquisa só com indisponível deixam de ser
  invisíveis. `search_terms` (0010) continua só popularidade acumulada.
- `bi_search_demand(from, to, limit)` (`reports.view`/admin) +
  `getBiSearchDemand`: totais, termos mais buscados, termos sem resultado,
  termos só com indisponível, produtos esgotados que casam com termos do
  período (match por texto normalizado, rotulado) e legado separado sem
  período/resultado. Sem a 0037, erro honesto; nenhum número inventado.
- Limite conhecido: buscas com filtros/paginação não entram na demanda
  (zero ali seria culpa do filtro, não do catálogo) e o disponível só é
  conhecido quando o total cabe na página.

## UI Fase 24 restante + Fase 25 consumidor (esta unidade)

- Produto existente: estoque somente leitura no cadastro com quebra
  físico/reservado/bloqueado/disponível/mínimo por produto/variação e ações
  existentes de entrada/saída/perda/inventário/bloquear/desbloquear +
  movimentações; produto/variação novos mantêm estoque inicial.
- CSV: prévia e resultado mostram colunas ignoradas e avisos (inclusive
  estoque de existente descartado), criados/atualizados/lote e histórico
  paginado de lotes com sucesso/falha.
- Pausa: controle em Configurações com os 4 estados (verde/amarela/
  vermelha/preta), motivo, mensagem pública, previsão, reabertura
  automática, responsável e histórico paginado; banner global na vitrine e
  no checkout, preservando carrinho e compras anteriores (restrito aceita;
  fechado/manutenção bloqueiam só o envio de pedido novo na UI e no banco).
- Histórico: digitação usa `replace`; avanço explícito de página/filtro usa
  `push` (voltar percorre as páginas); origem do produto/quickview restaura
  posição e foco; seletor 12/24 em busca, categoria e ofertas.
- Admin: produtos, variações e pedidos paginados no servidor com busca,
  filtros, total real, intervalo, ir à página, seleção entre páginas e
  exportação CSV do conjunto filtrado (e dos selecionados), com aviso de
  truncamento do backend quando houver.
- Fase 25 catálogo: grade/lista, quantidade por página, ir à página,
  intervalo, favoritos, vistos recentemente (local, registrados ao abrir
  produto/quickview), comparação de preço unitário só com peso/volume/pack
  cadastrados, ordenação por maior economia (R$) e menor preço por kg/L
  (varredura do conjunto filtrado até 6.000, com aviso acima disso) e
  ocultar esgotados sem esconder estoque desconhecido.
- Fase 25 quickview para todo produto: galeria com zoom, nutrição expansível
  somente quando cadastrada, variação/quantidade/peso, economia, semelhantes
  reais do catálogo/relacionados, favoritar, compartilhar e botão de
  adicionar fixo no rodapé da janela.
- Fase 25 carrinho: desfazer exclusão (existente), salvar compra como lista,
  adicionar favoritos disponíveis com relatório de pulados, compartilhar
  lista (link com conta; texto sem conta), economia estimada de ofertas/
  cupom, sugestão para frete grátis somente com regra real carregada e
  produto disponível que cobre o restante, e comparação com a última compra
  somente da conta autorizada. Nenhum dado/nutrição/frete é inventado.

## Escala (Fase 30): disponibilidade/busca/paginação sem custo por linha

- Views de disponibilidade **set-based**, sem
  `stock_available_qty`/`stock_is_unknown`/
  `stock_expired_lot_pending_qty` por linha: regra da 0011 inline
  e idêntica (desconhecido continua NULL/`unknown`; lote vencido
  pendente agregado uma vez, índice parcial
  `stock_lots_expired_pending_idx`). Funções da 0011 seguem na
  escrita/compra.
- `product_search_index` interno (sem grant/RLS sem policy):
  normas por campo + `haystack_norm` + `search_tsv`
  materializados por trigger (`products_search_index_sync`) e
  backfill na migration; busca usa `LIKE ALL` no haystack e
  score sobre texto pronto, ranking/filtros da 0010 preservados.
- `search_products`/`admin_products_page`/`admin_variants_page`:
  filtrar/paginar estreito primeiro, disponibilidade do conjunto
  só quando filtro/ordenação exige (senão só a página), CTEs
  `MATERIALIZED`, `force_custom_plan` + `enable_nestloop='off'`
  (plano genérico/nested loop reexecutava a view por linha e
  travava em 5–50 mil no PGlite). Tempos e causa raiz:
  `docs/FASE30-HOMOLOGACAO.md`.

## Limites / pendências fora desta unidade

- Aplicar a 0037 no remoto, agendar `reopen_expired_store_pauses` e
  homologar com a loja real são passos do coordenador/proprietário. Sem a
  0037, as telas novas mostram o erro honesto do backend; a lista local de
  produtos permanece como compatibilidade/duplicação.
- Pagamento online, integração NexaPDV e SaaS seguem desativados.
