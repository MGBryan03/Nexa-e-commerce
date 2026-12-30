# Fase 17 — Nexxa e-commerce white-label

> **Estado: em implementação.** Este documento é o contrato de arquitetura e
> aceite da Fase 17. Ele **não** prova que a migration `0008` foi aplicada,
> que o white-label está em produção ou que algo foi validado no Windows.
> Só marcar esses itens no `roadmap.md` com prova registrada (ambiente,
> data, responsável e evidência).

Documentos relacionados: [`SINCRONIZACAO-NEXAPDV.md`](./SINCRONIZACAO-NEXAPDV.md)
(contrato de sincronização com o NexaPDV) e `roadmap.md` (Fase 17).

## 1. O que muda

O projeto nasceu como loja única do **Mercado Matos** (identidade, logo,
paleta vermelho/branco/preto fosco e textos institucionais no histórico do
`README.md`). Na Fase 17 ele vira **Nexxa**: uma plataforma de e-commerce
white-label em que cada cliente é um **tenant** com uma ou mais **lojas
(stores)**, cada loja com marca, catálogo, preços, estoque, pedidos,
entrega e configurações próprios.

Regras que não mudam:

- **Mercado Matos é o tenant inaugural e é preservado**: mesmos dados,
  mesmos IDs de produto/pedido/usuário, mesma marca (logo, cores, WhatsApp),
  mesmas URLs/slugs, histórico de pedidos e pontos intactos. Nada de
  "recriar" a loja do zero nem renomear o negócio do cliente.
- Catálogo continua vindo **só do banco** (server function + `useCatalog()`);
  white-label não autoriza lista estática de produtos nem marca hardcoded
  na UI genérica.
- Totais, estoque, slots e status continuam recalculados/validados **no
  servidor e no banco** (`place_order`, RLS, máquina de estados). O
  navegador nunca é fonte de verdade — e também nunca escolhe o tenant.
- Custo continua **fora** do catálogo público (tabela privada
  `product_costs`, criada na `0007`).

## 2. Arquitetura tenant/store

### 2.1 Conceitos

| Conceito                | Significado                                                                                                                                                                                                                                    |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tenant`                | Cliente da Nexxa (empresa contratante). Dono dos dados comerciais.                                                                                                                                                                             |
| `store`                 | Loja/vitrine do tenant. Unidade de catálogo, preço, estoque, pedido, entrega e marca. Um tenant pode ter várias lojas; o Mercado Matos começa com uma.                                                                                         |
| `store_member`          | Vínculo usuário ↔ loja com papel (ex.: `owner`, `admin`, `operator`, `finance`). Substitui, para dados de loja, o papel global `admin` atual.                                                                                                  |
| `platform_admin`        | Equipe Nexxa. Acesso de suporte/operação auditado; **não** é o `admin` da loja e não deve ser confundido com ele.                                                                                                                              |
| branding/config da loja | Nome, logo, cores (tokens), WhatsApp, formas de pagamento, textos institucionais, domínio/subdomínio, regras de entrega. Vive no banco por loja; `src/config/store.ts` vira apenas fallback histórico/dev da loja única, não fonte multi-loja. |

Nomes de tabelas/colunas acima são o **contrato-alvo**. Antes de homologar,
conferir contra o SQL real da `0008` entregue pela unidade de backend e
atualizar este documento se houver divergência de nome — divergência não
documentada é defeito, não detalhe.

**Estado entregue da `0008`**
(`drizzle/migrations/0008_fase17_nexxa_white_label.sql`, escrita, **não**
provada aplicada em nenhum ambiente): cria só `stores` (tenant e loja são
a mesma linha nesta fase; branding em `name`/`logo_url`/`primary_color`/
`contact_whatsapp`/`contact_email`/`address`/`active`), loja padrão slug
`nexxa-ecommerce` ("Nexxa e-commerce") recebendo backfill de
`products`/`categories`/`orders`, `store_id` **nullable** nessas tabelas e
em `product_variants` (leitura pública trata `NULL` como legado visível e
loja inativa como oculta), campos de peso/sync em `products`
(`sale_mode`, `price_per_kg`, `min_increment_grams`, `default_grams`,
`weight_tolerance_percent`, `external_id`, `external_source`,
`sync_version`, `synced_at`), snapshot de peso em `order_items`
(`estimated_grams`, `actual_grams`, `weight_approval_status`,
`approved_at`) e `place_order` gravando loja e item de peso como
`pending`. **Ainda não** há `tenants`/`store_member` separados, escopo por
loja em entrega/pontos/carrinho/despensa/recorrências, nem unicidade de
`slug`/`sku`/`ean` por loja (seguem globais da `0007`; só
`(store_id, external_source, external_id)` é único por loja). Ou seja: a
`0008` é o primeiro passo incremental, **não** o isolamento multi-tenant
completo deste contrato — os itens que faltam ficam no checklist (§8) e
não podem ser anunciados como prontos.

### 2.2 Resolução da loja (tenant resolution)

1. A loja é resolvida **no servidor**, nesta ordem: domínio próprio →
   subdomínio → slug da loja (quando a rota o carregar).
2. `store_id` enviado pelo cliente (body, query, header, localStorage)
   **nunca** é aceito como prova de loja. Se vier, é ignorado ou
   confrontado com a loja resolvida; divergência = erro, não troca de loja.
3. Domínio desconhecido em produção = **404**, nunca "cai na primeira
   loja". Fallback para a loja padrão (Mercado Matos) só em
   desenvolvimento/homologação, explicitamente configurado.
4. Toda chave de cache, query key e URL de foto/asset que dependa de loja
   inclui o `store_id` (ou slug). Cache sem loja = vazamento entre tenants.
5. Carrinho, despensa, favoritos, pontos e pedidos são **por loja**. Trocar
   de loja não mistura carrinhos nem saldos. Pontos de uma loja não valem
   em outra.

### 2.3 Escopo dos dados

- Tabelas comerciais ganham `store_id` (produtos, categorias, pedidos e
  itens, entrega — settings/slots/zones/closures —, custos, recorrências,
  notificações da loja, carrinhos sincronizados, despensa, pontos).
- Unicidades que hoje são globais passam a ser **por loja**:
  `slug`, `sku` e (quando único) `ean` são únicos dentro da loja, não no
  banco inteiro. Duas lojas podem ter o mesmo SKU/EAN sem colidir.
- Chaves estrangeiras entre tabelas de loja devem impedir mistura
  (FK composta com `store_id` ou trigger/validação equivalente): item de
  pedido da loja A não pode apontar para produto da loja B.
- Conta do cliente (`profiles`/auth) pode ser global, mas perfil de
  compra, endereços usados, pedidos, pontos e preferências são lidos e
  escritos **no contexto da loja resolvida**. Decisão final
  (conta global × conta por loja) fica registrada aqui quando o backend
  fechar a `0008`; até lá, nenhum código novo assume uma das duas.
- Papéis: `has_role(admin)` global não basta para dado de loja. Toda
  server function administrativa valida **papel na loja resolvida**
  (`store_member`) e a RLS reforça o mesmo recorte. Admin da loja A não lê
  nem escreve nada da loja B — nem por ID direto, nem por CSV, nem por sync.

### 2.4 Marca (white-label)

- Nome, logo, cores, WhatsApp, pagamentos e textos institucionais vêm da
  configuração da loja. UI genérica não contém "Mercado Matos", número de
  WhatsApp ou cor da marca escritos no código.
- A identidade do Mercado Matos (logo com fundo vermelho, paleta, textos)
  passa a ser **o branding do tenant Mercado Matos**, preservado como
  está. White-label não é redesenhar a marca do cliente.
- Tema claro/escuro continua pelo mecanismo atual (`dark` class +
  `useTheme()`); as cores da loja entram como tokens, sem um segundo
  sistema de tema.

## 3. Migration 0008 — aplicação segura

A `0008` é a migration da Fase 17 (tenant/store + campos de venda por peso
e o que mais a unidade de backend fechar nela). **Este documento não a
aplica.** Aplicar é passo separado, com autorização explícita para o
ambiente em questão.

### 3.1 Antes de aplicar (qualquer ambiente)

1. **Identificar o ambiente por escrito**: nome (dev / homologação /
   produção do e-commerce), project ref/host do Supabase, branch/commit do
   código que acompanha a migration e última migration já aplicada
   (journal em `drizzle/migrations/meta/_journal.json`, hoje até a `0007`).
   Se qualquer um desses não bater com o esperado, parar.
2. **Nunca** aplicar no banco oficial do NexaPDV nem apontar este projeto
   para ele: são sistemas separados. A integração é só pelo contrato de
   [`SINCRONIZACAO-NEXAPDV.md`](./SINCRONIZACAO-NEXAPDV.md)
   (server-to-server), sem acesso direto ao banco um do outro.
3. **Backup lógico** do ambiente-alvo, guardado fora do próprio banco,
   com data/hora e responsável registrados.
4. **Prova de restore**: restaurar esse backup num ambiente descartável e
   conferir contagens (produtos, categorias, pedidos, itens, usuários,
   pontos). Backup sem restore provado não é backup.
5. **Inventário pré-migration**: contagem por tabela, amostra de IDs
   (produtos/pedidos), e o estado do tenant Mercado Matos esperado após o
   backfill. Guardar para comparar no pós.
6. Revisar o SQL da `0008` inteiro: é aditivo? Faz backfill determinístico
   do tenant/loja Mercado Matos? Só impõe `NOT NULL`/unicidade por loja
   **depois** do backfill validado? Atualiza RLS, grants e funções
   (`place_order`, triggers de pontos/status) para o recorte por loja?
   Regenera os tipos (`src/integrations/supabase/types.ts`)?

### 3.2 Ordem de aplicação

`dev` → `homologação` (com cópia representativa dos dados do Mercado
Matos) → `produção do e-commerce`, esta última **só com autorização
separada e explícita**, em janela combinada, com o rollback (§4) ensaiado
em homologação. Falha em qualquer portão (testes, contagens, RLS
cross-tenant) para a promoção — não se "corrige direto em produção".

### 3.3 Backfill e preservação do Mercado Matos

- A migration cria o tenant e a loja do Mercado Matos com identificador
  determinístico documentado no próprio SQL (reexecutar não duplica
  tenant/loja) e aponta **todos** os dados existentes para essa loja.
- Nenhum ID existente muda; nenhum pedido, ponto, carrinho, despensa,
  endereço ou foto é apagado ou recriado. Slug/URL de produto continua
  resolvendo.
- Branding inicial da loja = identidade atual (nome, logo, cores,
  WhatsApp e pagamentos hoje em `src/config/store.ts`), migrado para a
  configuração da loja sem alterar valores. Atenção: a `0008` entregue
  cria a loja padrão como "Nexxa e-commerce" e **não** preenche
  logo/cor/WhatsApp do Mercado Matos — conferir e completar esse
  branding (sem trocar a identidade do cliente) é item obrigatório da
  homologação, antes de qualquer anúncio de preservação.
- Pós-migration, conferir e registrar: contagens antes/depois por tabela
  (iguais, salvo linhas novas de tenant/loja/membros), zero linhas
  comerciais sem `store_id`, zero órfãos de FK, amostra de pedidos
  antigos abrindo na conta do cliente e no admin, catálogo público igual
  ao de antes (mesmos produtos/preços/disponibilidade).

## 4. Rollback

1. **Primeiro o aplicativo**: voltar o deploy do código para a versão
   anterior (que ignora as colunas/tabelas novas) costuma bastar se a
   `0008` for aditiva. Manter a migration e corrigir para a frente
   (forward-fix) é o caminho preferido.
2. **Desligar o multi-loja** por configuração (resolução fixa na loja
   Mercado Matos) é o freio de emergência sem tocar em dados.
3. **SQL reverso** só se ainda não houve escrita nova multi-tenant (nova
   loja, pedido de outra loja, sync ativo). Depois disso, reverter schema
   destrói dado de cliente: não fazer sem decisão registrada do
   responsável.
4. **Restore do backup** é último recurso e **perde tudo o que foi
   escrito depois do backup** (pedidos inclusive). Só com decisão
   explícita, comunicação ao cliente e plano de reconciliação dos pedidos
   do intervalo.
5. Critérios para abortar/rollback: contagem divergente, vazamento
   cross-tenant em teste, catálogo do Mercado Matos diferente do
   inventário, `place_order` falhando, custo aparecendo em payload
   público. Qualquer um deles = parar e voltar, não "observar em produção".

## 5. Venda por peso com aprovação (tolerância zero)

Decisão registrada no roadmap: **tolerância zero**, escolhida pela dona.
Qualquer diferença entre peso pedido e peso efetivamente separado exige
aprovação do cliente — para mais **e** para menos.

- Produto de peso: preço é **por kg**; cliente pede em gramas/kg com
  passo, mínimo e máximo definidos no cadastro. O valor exibido no
  carrinho/checkout é **estimativa**, rotulada como estimativa.
- Ao separar, a loja registra o **peso real** (quem pesou, quando) e o
  servidor recalcula o item e o total em centavos, com regra de
  arredondamento única e documentada no código (nunca float solto na UI).
- Se peso real ≠ peso pedido (tolerância zero), o pedido entra em
  **aguardando aprovação do peso**: cliente vê pedido × separado,
  total estimado × total final, e aprova ou recusa (item ou pedido,
  conforme o fluxo fechado na UI). Sem aprovação: não despacha, não cobra
  a diferença, não baixa o estoque pelo peso real.
- Recusa/timeout: cancela o item (ou o pedido) pela máquina de estados,
  libera a reserva de estoque e registra o motivo. Nada de ajuste
  silencioso de total.
- Estoque: reserva pelo peso pedido na criação; baixa definitiva pelo
  peso real só após aprovação. Estorno devolve o que foi baixado.
- Pagamento: Pix/cartão/dinheiro na entrega usam o **total final
  aprovado**. Se algo já foi pago pela estimativa, a diferença vira
  cobrança complementar ou crédito/estorno registrado — nunca some.
- Auditoria: peso pedido, peso real, aprovador, horários e totais ficam
  no histórico do pedido, visíveis para cliente (os seus) e admin da loja.

## 6. Permissões e custo privado

- `product_costs` (custo) é dado **privado da loja**: leitura/escrita só
  para papel autorizado daquela loja (owner/admin/financeiro, conforme
  fechado no backend), via RLS + validação no servidor. Esconder na UI
  não é permissão.
- Custo **nunca** aparece em: catálogo público, página de produto,
  carrinho, pedido do cliente, e-mail/WhatsApp, CSV de catálogo, payload
  de sync padrão, log ou mensagem de erro. Margem, se exibida, é
  calculada no servidor só para quem pode ver custo.
- Admin de outra loja e `platform_admin` sem concessão não leem custo.
  Teste de vazamento (§8) varre os payloads públicos atrás de custo.
- Schemas de entrada continuam estritos (Zod, campos extras descartados);
  campo de custo só entra em schema administrativo com permissão de custo.

## 7. CSV de catálogo

Estado atual (já no código): `src/lib/product-csv.ts` — prévia antes de
importar, aceita `,` ou `;`, BOM, aspas RFC 4180, decimais com vírgula,
máximo de 500 linhas, chave por `id` ou `sku`, erro por linha, duplicados
recusados, exportação com neutralização de fórmula (`=`, `+`, `@`, `-`).

Contrato Fase 17:

- Importação/exportação são **da loja resolvida e do papel do usuário**:
  arquivo de uma loja nunca cria/edita produto de outra; `sku`/`ean`/`slug`
  únicos por loja (§2.3).
- Prévia obrigatória com criar/atualizar/erro por linha; importação
  **tudo-ou-nada** (transação): se uma linha falha na gravação, nada é
  gravado e o relatório diz qual linha e por quê.
- Produto ausente no arquivo **não** é apagado nem arquivado. Arquivar é
  explícito (`status=archived` na linha).
- CSV de catálogo **não contém custo** (§6). Se um dia houver CSV de
  custo, é arquivo separado, com permissão de custo e o mesmo rigor.
- Campos de peso (modo de venda, passo/mínimo/máximo) e de sync
  (`external_id`) só entram no CSV quando existirem no schema do produto,
  validados na prévia como os demais; até lá, coluna desconhecida é erro
  claro na prévia, não descarte silencioso.
- Exportação mantém neutralização de fórmula e BOM; reimportar o arquivo
  exportado sem edição é operação sem efeito (idempotente na prática).

## 8. Critérios de aceite e checklist de testes

A Fase 17 só é dada como pronta quando **todos** os itens aplicáveis
estiverem provados e registrados. Item sem prova fica desmarcado.

### Arquitetura e isolamento

- [ ] Duas lojas de teste com catálogos/preços/estoques distintos; cada
      domínio/subdomínio mostra só a sua loja, marca e WhatsApp.
- [ ] Domínio desconhecido em modo produção retorna 404 (sem fallback).
- [ ] `store_id` forjado em body/query/header não troca de loja nem lê
      dado de outra loja.
- [ ] Admin da loja A: sem leitura/escrita na loja B por UI, server
      function, ID direto, CSV ou sync (testes de RLS cross-tenant com
      contas reais de teste).
- [ ] Cliente: pedidos, pontos, carrinho e despensa separados por loja.
- [ ] Cache/query keys incluem a loja (trocar de loja não mostra dado
      da anterior).

### Migration 0008 e preservação

- [ ] Ambiente identificado por escrito (nome, project ref/host, commit,
      última migration) antes de aplicar em cada ambiente.
- [ ] Backup lógico + restore provado em ambiente descartável.
- [ ] Ensaio completo em homologação com dados representativos do
      Mercado Matos; contagens antes/depois conferidas e registradas.
- [ ] Mercado Matos: mesmos IDs, slugs, produtos/preços, pedidos antigos,
      pontos, marca e WhatsApp após a migration.
- [ ] Zero linhas comerciais sem `store_id`; zero órfãos; unicidades por
      loja ativas (mesmo SKU em duas lojas coexiste).
- [ ] Rollback ensaiado em homologação (voltar app / desligar multi-loja).
- [ ] Produção: **não** marcada sem autorização separada + evidência da
      aplicação e da conferência pós-migration.
- [ ] Windows: **não** marcado sem teste real registrado (o que foi
      testado, onde e por quem). Sem prova, fica pendente.

### Peso, custo e CSV

- [ ] Peso igual ao pedido: fluxo normal, sem etapa de aprovação.
- [ ] Peso maior e peso menor: ambos pedem aprovação (tolerância zero);
      sem aprovar, não despacha nem cobra diferença.
- [ ] Recusa/timeout cancela item/pedido, libera reserva e registra motivo.
- [ ] Total final recalculado no servidor em centavos; estimativa sempre
      rotulada; diferença de pagamento tratada sem sumir.
- [ ] Custo ausente de catálogo público, produto, carrinho, pedido, CSV,
      sync padrão, logs e erros (varredura de payloads).
- [ ] Custo só para papel autorizado da própria loja (RLS + servidor).
- [ ] CSV: prévia, erros por linha, duplicados, limite de 500, `;`/BOM/
      aspas/decimais, fórmula neutralizada, tudo-ou-nada, ausente não
      apaga, escopo por loja.

### Sincronização

- [ ] Contrato de [`SINCRONIZACAO-NEXAPDV.md`](./SINCRONIZACAO-NEXAPDV.md)
      cumprido nos testes de homologação (idempotência, conflitos,
      webhooks/polling, autenticação) — sem acoplar no NexaPDV oficial.

### Qualidade

- [ ] Testes unitários focados verdes (incl. `src/lib/fase17-contract.test.ts`
      para os helpers puros existentes de CSV/schema).
- [ ] Suíte completa, tipos e lint verdes no commit que acompanha a `0008`.
- [ ] Documentação atualizada com os nomes reais da `0008` e decisões
      fechadas (conta global × por loja, papéis, domínios).

## 9. Decisões em aberto (não presumir)

- Domínio/subdomínio definitivo de cada loja e quem opera o DNS.
- Conta do cliente global × por loja (§2.3) e papéis exatos por loja.
- Prazo de timeout da aprovação de peso e se a recusa é por item ou
  pelo pedido inteiro.
- Se custo um dia sincroniza com o NexaPDV (padrão: não — ver contrato
  de sincronização).
