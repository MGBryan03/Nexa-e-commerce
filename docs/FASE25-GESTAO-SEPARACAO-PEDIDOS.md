# Fase 25 — Gestão e separação de pedidos (Nexxa e-commerce)

Central operacional da aba **Pedidos** do `/admin` (`OrdersPanel`), substituindo a
lista básica. Contrato para UI, servidor e migration `0016`.

## Estados

Operacional (`orders.operational_status`, separado do financeiro da Fase 24):
`received → awaiting_payment → confirmed → picking → awaiting_substitution →
checked → packed → ready → out_for_delivery → delivered`, com `cancelled` a
partir de qualquer estado antes da saída. `ready → delivered` só retirada;
`ready → out_for_delivery` só entrega. Pedidos antigos são mapeados do legado
(`pending_confirmation→received`, `preparing→picking`,
`ready_for_delivery→ready`) e o `orders.status` legado continua sincronizado
pela RPC/trigger — nada é reescrito silenciosamente.

Transições são decididas no banco (`order_ops_transition_ok` +
`admin_transition_order` com lock e `ops_version`): conflito de versão retorna
`ops_version_conflict` e a tela pede recarregar. Portões: `checked` exige
separação completa sem substituição aberta e sem peso pendente de aprovação;
`ready` só de `packed`; confirmar pedido de pagamento online exige transação
capturada ou motivo explícito auditado; cancelamento delega aos triggers
existentes de estoque (Fase 20) e cupom (Fase 22), idempotentes — sem dupla
reposição, e pedido entregue/em entrega não cancela.

## Separação

`order_item_picking` por item: solicitado/separado (peso em kg, tela em
gramas), indisponível, departamento, SKU/EAN, estoque conhecido (NULL =
desconhecido, nunca inventado), observações e versão própria. Tela agrupa por
departamento, confirma item a item, lê código de barras (manual ou
`BarcodeDetector`/câmera quando o aparelho suporta) e imprime lista/comprovante.

## Substituições e peso

Item curto/indisponível gera `order_substitutions` com snapshot e sugestões
reais da mesma categoria. Preferência do cliente manda: `remove_item` remove,
`replace_similar` o admin aplica só equivalente do mesmo departamento,
`contact_me` exige decisão registrada do cliente (checkbox "Cliente autorizou"
na tela) antes de aplicar/remover. Diferença de preço é recalculada na decisão;
`orders.total` nunca muda silenciosamente — diferença exige aprovação
financeira explícita e o acerto é fluxo da Fase 24. Peso real separado segue
`register_order_item_actual_weight` (Fase 17): diferença fora da tolerância
(zero = qualquer diferença) exige aprovação do cliente.

## Painel

Tabela/Kanban, filtros por estado/data/cliente/pagamento (método e status
financeiro)/entrega-retirada/responsável/prioridade, polling de 15s como
garantia e canal realtime como aceleração quando a publicação estiver
habilitada, alerta visual de pedido novo e som opcional só com toggle do
funcionário. Responsável (só profile admin), prioridade, notas internas
(`order_internal_notes`, só equipe) e histórico auditável imutável
(`order_events`, sem PII/notas no metadata).

## Ambiente

Migration `0016` **não aplicada** em ambiente real (SQL parseado, não
executado). Antes dela o painel mapeia o estado legado, mostra
`ops_migration_applied: false` e só permite transições legadas seguras —
estado novo sem RPC é erro honesto, nada simulado. Aplicar `0008`–`0016` em
ambiente identificado, com backup/restore provado e homologação; produção só
com autorização separada. Homologar: separação parcial, indisponível,
substituição nas 3 preferências, cancelamento sem dupla reposição, conflito
de versão com dois funcionários, permissões e pedido antigo.
