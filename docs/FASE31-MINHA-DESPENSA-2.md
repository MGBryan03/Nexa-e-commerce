# Fase 31 — Minha Despensa 2.0

Contrato: central doméstica do cliente em `/minha-despensa`, preservando
`pantry.ts`, `pantry-core.ts`, `pantry_items` e a sincronização
visitante → conta. Regras puras em `src/lib/pantry-core.ts`; persistência
em `src/lib/pantry.ts` (`usePantry`, `usePantryOrders`).

## Item e categorias

Item é produto do catálogo XOR item manual (snapshot do nome sobrevive à
saída do produto do catálogo). Categorias domésticas: alimentação,
bebidas, higiene, limpeza, geladeira, freezer e outros. Cada item guarda
quantidade informada fracionada (0–999), unidade, mínimo desejado, datas
informadas de aquisição/abertura/validade, frequência de consumo
informada (dias para consumir 1 unidade), observações, origem
(catálogo/pedido/receita/recorrência/manual/favorito/lista), `informedAt`
e arquivamento. Nenhuma data é inventada: validade só existe se o cliente
informar.

## Informado × estimado

A quantidade informada é o dado real. Estimativa de "acabando" só nasce
de ≥2 eventos de consumo registrados em dias distintos ou da frequência
que o próprio cliente informou; compra/importação nunca prova consumo nem
existência em casa. Sem base, a tela mostra "dados insuficientes".
Consumo, ajuste (quantidade real final) e reposição geram eventos em
`pantry_events` (histórico sem UPDATE); com conta, passam pela RPC
atômica `pantry_apply_change`.

## Alertas e recomendações

Alertas derivados na tela: acabando (projeção), no mínimo ou abaixo,
validade informada vencendo/vencida e recompra (acabou). Preferências em
`pantry_preferences` ligam/desligam alertas e janelas; recomendações e
receitas compatíveis podem ser desligadas neste aparelho. Nenhum envio
externo acontece — não há canal configurado e nada é simulado.

## Integrações

Pedido só entra na despensa se estiver entregue: RPC
`import_delivered_order_to_pantry` exige pedido do próprio usuário com
status entregue, soma uma única vez (trava `pantry_order_imports`;
repetir devolve `already_imported`) e registra eventos. Listas de
compras importam a despensa (manual vira item manual) e a despensa gera
lista de reposição; favoritos e recorrências podem ser salvos na
despensa; receitas compatíveis casam ingredientes com itens atuais
(quantidade só comparada na mesma unidade; vencido/arquivado não conta).
Selecionados vão ao carrinho só se disponíveis, com relatório do que
ficou fora.

## Privacidade e sincronização

RLS owner-only em itens, eventos, preferências e importações; anon sem
grant. Visitante guarda no aparelho (estado v2, legado tolerado) e, ao
entrar, merge idempotente por client_key/produto/manual com quantidade =
maior valor (nunca soma); eventos do aparelho entram sem duplicar e o
local só limpa após gravar. Exportação JSON e exclusão completa da
despensa estão na tela.

## Estado

Migration `0022` provada em Postgres descartável (cadeia 0000→0022;
importação repetida não soma, consumo fracionado, RLS outro usuário vê 0)
— a prova achou e corrigiu a ordem PK × `product_id` anulável. Aplicada
em `gslydyfzyzukxkpjzhxx`; smoke real: 210 produtos, tabelas/RPCs/policies
presentes. NexaPDV oficial intocado; SIP/pagamento online seguem fora.
