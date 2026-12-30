# Fase 30 (auditoria) — homologação da versão candidata + fechamento Fase 24 (CI/warnings)

> Numeração: esta é a **Fase 30 da auditoria técnica** (homologação).
> Não confundir com `FASE30-FAVORITOS-LISTAS.md`, que é a fase 30 do
> produto. Loja única Mercado Matos; nada foi aplicado no remoto,
> publicado, cobrado ou conectado nesta unidade. Migrations `0037` e
> `0038` foram aplicadas em 30/12/2026 após a bateria descartável; a bateria abaixo as exercitou em
> banco descartável local.

Data da execução: 30/12/2026. Ambiente: VM Linux local, Node 24,
Bun 1.4.4, PostgreSQL descartável via PGlite (WASM, conexão única)
com shim mínimo do Supabase, cadeia completa de migrations
`0000`–`0038` (39 arquivos). Bateria reproduzível:
`node scripts/test-fase30-homologacao.mjs` (sai com código ≠ 0 na
primeira falha; tempos em JSON no fim da saída).

## Resultado por cenário da auditoria

| Cenário (meta)              | Resultado local                                                                                                                                                        | Limite / o que falta                                                                                                                                                                                        |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Catálogo 5 mil produtos     | Busca paginada (pág. 1/2/profunda sem repetição, total exato), contagem exata e paginação administrativa (pág. 1/2 + filtro/ordenação de estoque) aprovadas            | PGlite/WASM local; não é tempo de produção/hospedagem                                                                                                                                                       |
| Catálogo 10 mil produtos    | Idem 5 mil                                                                                                                                                             | Idem                                                                                                                                                                                                        |
| Catálogo 50 mil produtos    | Idem 5 mil, incluindo página 2/profunda da busca ampla e admin em escala (antes bloqueados — ver otimização abaixo)                                                    | Idem; busca ampla é o pior caso (ver tempos)                                                                                                                                                                |
| Compras simultâneas         | Sequencial sem divergência: 20 tentativas/estoque 10 → 10 vendas, 10 recusas, saldo 0; locks (`FOR UPDATE`/advisory) presentes em `place_order`/`record_payment_event` | **Multi-conexão real não provado localmente** (PGlite é conexão única; sem Postgres/Docker na VM). Prova preparada: `scripts/test-fase30-concorrencia.mjs` + job `postgres-concurrency` do CI (20 conexões) |
| Disputa pela última unidade | Uma venda válida: 1ª compra ok, 2ª recusada, saldo 0, 1 item vendido                                                                                                   | Disputa simultânea real: idem acima (10 simultâneas no script do CI)                                                                                                                                        |
| Cancelamento repetido       | Cancelar 3× → uma única reposição (saldo volta a 2 e fica)                                                                                                             | —                                                                                                                                                                                                           |
| Importação com falha        | Lote CSV com linha inválida recusado inteiro; nenhuma linha permanece; histórico `failed` registrado                                                                   | —                                                                                                                                                                                                           |
| Queda de conexão            | Retry idempotente 3× com a mesma chave → mesmo pedido, 1 registro, estoque baixado uma vez (5→3)                                                                       | Queda real de rede no navegador não exercitada; a idempotência é do banco/servidor                                                                                                                          |
| Falha de pagamento          | Evento `failed` → transação `failed`, `paid_at` nulo; `paid` com assinatura inválida recusado; nenhuma captura no pedido                                               | Pagamento online segue **desativado** sem provedor; provedor real não homologado                                                                                                                            |
| Backup real restaurável     | Cópia **sintética descartável** restaurável: dump 9.008.638 bytes (215 produtos, 14 pedidos), nova instância com contagens e saldo conferindo                          | **Backup de produção continua sem evidência** — nenhum dado real foi copiado/exposto; runbook em `scripts/backup/README.md`, prova com dump real é passo do proprietário                                    |
| Android                     | Não homologado                                                                                                                                                         | Sem aparelho/emulador neste ambiente; nada foi inventado                                                                                                                                                    |
| iPhone                      | Não homologado                                                                                                                                                         | Sem aparelho/simulador neste ambiente                                                                                                                                                                       |
| Desktop                     | Build de produção + suíte jsdom aprovados (ver fechamento abaixo)                                                                                                      | Sem navegador real nesta VM; homologação visual em desktop real pendente                                                                                                                                    |
| Permissões de funcionários  | Matriz no banco conferida (contagens e negativos abaixo) + funcional: estoquista não importa CSV, gerente não pausa a loja                                             | Homologação com funcionários reais (convite/login/MFA) pendente                                                                                                                                             |
| CI/CD                       | Workflow completo local validado (YAML, comandos, relatórios) + cópia em `docs/ci/`                                                                                    | **Execução no GitHub Actions pendente**: conector não escreve `.github/workflows/`; Miguel copia/pusha e confere a aba Actions (ver `docs/ci/README.md`). CD/publicação não existe nesta unidade            |

## Tempos reais (PGlite local, amostra única nas consultas de escala)

| Medição                                                        | 5 mil  | 10 mil         | 50 mil           |
| -------------------------------------------------------------- | ------ | -------------- | ---------------- |
| Insert sintético (lote até a escala)                           | 9,6 s  | 9,0 s (+5 mil) | 74,5 s (+40 mil) |
| Busca ampla página 1 (24 itens)                                | 0,26 s | 0,40 s         | 2,17 s           |
| Busca ampla página 2                                           | 0,21 s | 0,39 s         | 1,97 s           |
| Busca ampla página profunda                                    | 0,23 s | 0,44 s         | 2,36 s           |
| Contagem por categoria (agregada)                              | 7 ms   | 9 ms           | 68 ms            |
| `admin_products_page` pág. 1 (busca textual, 24 itens)         | 64 ms  | 110 ms         | 604 ms           |
| `admin_products_page` pág. 2                                   | 62 ms  | 113 ms         | 556 ms           |
| `admin_products_page` filtro de estado + ordenação por estoque | 74 ms  | 133 ms         | 657 ms           |

Outros tempos: cadeia de 39 migrations 3,2 s; dump sintético 1,5 s;
restore sintético 1,1 s. Bateria completa: **93 verificações OK**,
exit 0, ~2 min (insert sintético domina).

### Achado de escala: causa raiz e otimização na 0037 (resolvido localmente)

Antes: `admin_products_page` com busca textual em 5 mil produtos não
concluiu em >8 min no PGlite e a página 2 da busca ampla em 50 mil
não concluiu em >7 min (página 1 ~17 s). Causa raiz medida, não só
"função por linha": a view `product_commercial_availability` chamava
`stock_expired_lot_pending_qty`/`stock_is_unknown`/
`stock_available_qty` por linha, `search_products` normalizava
~15×/produto e calculava similaridade/ts_rank sobre texto recém-
normalizado — e, decisivo, sob **plano genérico** (parâmetros de
busca/status/estado/offset) o planner escolhia nested loop
reexecutando a view/CTE por produto (quadrático: admin com filtro
de estoque mediu 6,5 s em 5 mil e 25,8 s em 10 mil mesmo após a
primeira reescrita set-based, até a trava de plano abaixo; a view
sozinha levava só 166 ms em 5 mil).

Correção dentro da própria `0037` antes da aplicação; nenhuma
migration nova foi necessária):

- **Disponibilidade set-based**: views sem nenhuma função por
  linha — regra da 0011 inline e idêntica (desconhecido = físico
  NULL ou `stock_tracking='unknown'` no produto simples;
  disponível = `greatest(físico − reservado − bloqueado − lote
vencido pendente, 0)`, NULL se desconhecido; variação agrega
  ativas, mix disponível+desconhecida soma o conhecido), lote
  vencido agregado uma vez por produto+variação com índice
  parcial novo. As funções da 0011 seguem mandando na
  escrita/compra.
- **Busca materializada**: `product_search_index` (interno, sem
  grant; trigger em insert/update dos campos buscáveis +
  backfill) guarda normas por campo, `haystack_norm` (token casa
  via `LIKE ALL`, equivalente exato a "token em algum campo") e
  `search_tsv`; índices GIN trigram/FTS sobre o materializado.
  Score/ranking da 0010 preservados sobre texto pronto.
- **Paginação estreita-primeiro**: filtrar/paginar sobre colunas
  estreitas, linha larga só da página; disponibilidade do
  conjunto filtrado só quando filtro de estado/ordenação por
  estoque (admin) ou filtro "disponíveis" (busca) exige, senão só
  a da página; CTEs `MATERIALIZED` (uma passagem),
  `plan_cache_mode='force_custom_plan'` e `enable_nestloop='off'`
  nas consultas de conjunto (busca/admin produtos/variações) —
  hash/merge sobre materializados, sem reexecução por linha.
  Ordenação determinística com desempate por id preservada
  (provada inclusive com empate total de nome/preço/score).

Resultado na mesma bateria/ambiente: tabela de tempos acima
(crescimento ~linear; busca ampla em 50 mil ~2 s é o custo do
ranking exato — similaridade/ts_rank sobre 50 mil casados — no
WASM local, não previsão de produção). Cenários 10/3/7,
desconhecido, variação, lote vencido e renomeação na busca:
`scripts/test-fase24-0037.mjs` (91 verificações). Custo aceito:
insert em massa paga trigger+índices do índice de busca (insert
sintético de 40 mil: 59,7 s → 74,5 s neste ambiente).

## Matriz de permissões (banco, `has_permission`)

Catálogo: 137 permissões. Contagens por cargo: proprietario 137,
administrador 135 (sem `employees.administer`/`employees.delete`),
gerente 59, financeiro 19, marketing 13, atendimento 12, separador 4,
estoquista 2, entregador 2. Negativos conferidos: gerente sem
`costs.view`/`payments.approve`; estoquista sem `payments.view`;
separador sem `customers.view`; entregador sem `orders.view`
(projeção mínima); marketing sem custo; atendimento sem aprovação
financeira; funcionário inativo sem permissão alguma.

## Fechamento Fase 24 — CI e warnings

### Falha do card por peso (preço/kg duplicado)

O teste `branding-card` falhava porque o card de produto por peso
mostrava o preço principal `R$ 40,00 /kg` **e** a linha nova da
Fase 25 `Comparação: R$ 40,00/kg` — o mesmo valor duas vezes.
Correção no produto (não no teste): a linha de comparação só aparece
fora do modo peso, onde ela acrescenta informação (preço por kg/L/un
de embalagem). `unitPriceOf` continua valendo para ordenação.

### Warnings ESLint: 68 → 67, reais corrigidos

Auditoria apontou 68; a árvore atual tinha 69 (0 erros). Revisão:

- **Reais (2), corrigidos** — `react-hooks/exhaustive-deps` em
  `CheckoutScheduler.tsx`: `refreshAvailability` sem a dependência
  `loadAvailability` (agora `useCallback` com as duas dependências) e
  `paymentMethods` recriado a cada render alimentando um `useEffect`
  (agora `useMemo`). Comportamento preservado; suíte focada verde.
- **Restantes (67), documentados sem churn** — todos
  `react-refresh/only-export-components`: arquivo de componente que
  também exporta hook/helper/constante. Efeito é só no Fast Refresh
  de desenvolvimento (recarrega a página em vez de preservar estado);
  zero efeito em produção. Corrigir todos exigiria mover dezenas de
  exports e reescrever imports/testes (churn alto, risco de regressão
  sem ganho para o cliente). Inventário: `promo-ui.tsx` 22,
  `account/Loyalty.tsx` 8, `account/Subscriptions.tsx` 8,
  `RecurrenceDialog.tsx` 5, rotas (`assistente` 3, `categoria.$slug`
  2), `ProductQuickView.tsx` 2, primitivas shadcn `ui/*` 6 arquivos ×
  1, e 1 cada em `CartNotices`, `CatalogResults`,
  `CheckoutScheduler`, `ProductImage`, `SearchBox`,
  `SectionBoundary`, `admin/AssistantInsightsPanel`,
  `admin/OrdersPanel`, `lists-ui`, `lib/auth`, `lib/cart`.
  Trava contra crescimento: CI roda ESLint com
  `--max-warnings=67` (ratchet — warning novo quebra; o teto só
  desce). Ao mexer num desses arquivos por outro motivo, mover o
  export e baixar o teto é bem-vindo.

### CI

`.github/workflows/ci.yml` (cópia idêntica em `docs/ci/ci.yml`, ver
`docs/ci/README.md`): install pelo lockfile congelado
(`bun install --frozen-lockfile`), `tsc --noEmit`, ESLint com teto de
warnings, Vitest com relatório JUnit, build, audit não-bloqueante,
job de PostgreSQL descartável (PGlite: 0036/0037/0038, bateria
Fase 30 e teste de restore) e job de concorrência multi-conexão em
Postgres 16 descartável. Relatórios sobem como artefatos da execução.
YAML validado localmente e cada comando executado localmente nesta
unidade (resultados abaixo); a primeira execução no GitHub Actions
ainda precisa ser conferida após o push com o workflow no remoto.

## Verificações executadas nesta unidade

- `node scripts/test-fase30-homologacao.mjs` — **93 verificações OK**,
  exit 0 (cenários e tempos acima, sem bloqueios de escala).
- `node scripts/test-fase24-0037.mjs` — **91 verificações OK**
  (cadeia completa + reaplicação idempotente da 0037; 10/3/7,
  desconhecido, variação mista, lote vencido, índice de busca
  acompanhando renomeação, empate determinístico).
- `node scripts/test-fase30-concorrencia.mjs` sem ambiente — recusa
  com exit 2 sem tocar em banco (guarda); sintaxe conferida
  (`node --check` nos dois scripts novos). Execução multi-conexão só
  no CI/Postgres descartável.
- `bash scripts/backup/restore.test.sh` — 9/9.
- Vitest focado (branding-card, fase24-25 UI/core,
  correcoes-pre-lancamento incl. contrato do CI, rbac-core) — 50/50;
  na otimização de escala, focado adicional
  (fase24-backend-0037 + catalog-search + fase24-25-ui-core) — 78/78.
  Suíte completa não rerodada nesta unidade (foco pedido); o CI roda
  a suíte inteira.
- `bun x tsc --noEmit` — exit 0.
- `bun run lint -- --max-warnings=67` — exit 0 (0 erros, 67 warnings
  documentados acima).
- `bun run build` — exit 0.
- YAML do CI validado (parser) e cópias
  `.github/workflows/ci.yml` × `docs/ci/ci.yml` idênticas (`cmp`).
  Comandos do workflow executados localmente um a um (install pelo
  lockfile já presente na árvore; junit do Vitest conferido em
  arquivo focado).

## Pendências que esta homologação NÃO fecha

- Aplicar `0037`/`0038` no remoto (autorização separada + backup com
  restore provado + homologação), publicar/hosting/domínio, senhas
  definitivas + MFA/AAL2, backup de produção com restore provado e
  alerta, estoque/preços reais dos 210 produtos, regras de entrega
  confirmadas, validação jurídica — checklist do proprietário em
  `docs/AUDITORIA-FINAL-HOMOLOGACAO.md` continua valendo.
- Aparelhos reais Android/iPhone/desktop, funcionários reais no
  painel, provedor de pagamento/ERP/push/IA e SaaS multi-empresa:
  desativados/não homologados, sem simulação.
- Concorrência multi-conexão e CI verde no GitHub: preparados,
  aguardando a primeira execução remota.
