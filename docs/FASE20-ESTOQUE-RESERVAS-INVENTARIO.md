# Fase 20 — Estoque, reservas e inventário

Contrato da Fase 20 do Nexxa e-commerce (white label, ex-Mercado Matos).
Item só é "pronto" com prova registrada (ambiente, data, evidência).
Sincronização com o NexaPDV: ver
[`SINCRONIZACAO-NEXAPDV.md`](./SINCRONIZACAO-NEXAPDV.md) §6 (estoque).

> **Estado: código em implementação, migration NÃO aplicada.** Este
> documento não prova estoque funcionando em nenhum ambiente. Sem a
> migration da fase aplicada e homologada, a aba Estoque mostra o erro
> real do servidor e o aviso de limitação — nenhum saldo é simulado.

## Modelo: físico, reservado, bloqueado, disponível

Para cada produto/variação controlado:

```text
disponível = físico (on_hand) − reservado (reserved) − bloqueado (blocked)
```

- **Físico**: o que existe na prateleira. Só muda por movimentação
  registrada (entrada, ajuste, perda, baixa, devolução, inventário,
  importação) — nunca por edição silenciosa de saldo.
- **Reservado**: quantidade prometida a pedidos ainda não baixados.
  Reserva não é baixa: o físico continua lá até a separação/entrega.
- **Bloqueado**: quantidade fisicamente presente mas fora da venda
  (avaria em conferência, separação para outro canal, retenção de
  qualidade). Bloquear/desbloquear não muda o físico, só o disponível.
- **Disponível**: é o que a vitrine pode vender. A venda valida o
  disponível no servidor na criação do pedido; o navegador nunca decide
  estoque.
- **Mínimo** (`min_stock`): alerta operacional quando
  `disponível ≤ mínimo`. Alerta não bloqueia venda sozinho.
- **Desconhecido/não controlado**: produto sem físico informado.
  Desconhecido **não é zero nem infinito** — não inventar saldo. A
  policy da loja decide a venda nesse estado (abaixo).

Produto vendido por peso: reserva pelo peso pedido e baixa pelo peso
real aprovado pelo cliente (tolerância zero, Fase 17 §5), em gramas
inteiras no servidor.

## Policy de estoque desconhecido

Configuração por loja (`unknown_stock_policy`), aplicada no servidor:

| Policy (`sell_policy`) | Efeito                                                                                                                                   |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `strict`               | Só vende com disponível conhecido ≥ pedido; desconhecido não vende.                                                                      |
| `allow_unknown`        | Vende sem saldo conhecido, mas não acima de um disponível conhecido insuficiente.                                                        |
| `allow_negative`       | Vende mesmo acima do disponível (saldo pode ficar negativo; acerto via inventário). Há ainda `allow_negative_stock` como trava separada. |

Trocar a policy muda o que a loja vende a partir daquele momento; o
painel pede confirmação ao entrar/sair de `strict`. A policy nunca cria
saldo: informar o físico é movimentação de entrada/ajuste com motivo.

## Reservas: criação, TTL, cancelamento e baixa

- Pedido criado reserva os itens controlados de forma atômica com a
  validação de disponível (dois clientes não levam a última unidade).
  Item desconhecido segue a policy acima, sem reserva inventada.
- **TTL da reserva** (`reservation_ttl_minutes`, 1 min a 7 dias;
  padrão de 15 min no core): reserva
  de pedido não confirmado expira no prazo e libera o disponível, com
  movimentação de expiração no histórico. Expirar reserva não cancela
  pedido confirmado nem mexe no físico.
- **Cancelamento/recusa** (incl. recusa do peso real): libera a reserva
  uma única vez (idempotente — cancelar de novo não libera em dobro) e
  reverte pontos pelas regras existentes. Pedido já baixado não
  "desbaixa" por cancelamento: volta por devolução autorizada.
- **Baixa (commit)**: na separação/aprovação conforme o fluxo do
  pedido, a reserva vira baixa do físico uma única vez. Baixa repetida
  (retry, webhook duplicado, clique duplo) é ack sem efeito.
- Toda transição gera movimentação no histórico com pedido, motivo/
  origem e responsável quando houver.
- Reserva/liberação pelo checkout exigem usuário autenticado: a server
  function executa a RPC no servidor via service role (import dinâmico,
  chave nunca no cliente), grava `checkout_key`/idempotência com
  prefixo do user id e só libera reserva do próprio dono conferida no
  servidor (admin continua podendo liberar qualquer uma). Cliente
  comum não chama a RPC direto — o banco só libera admin/service role.

## Movimentações manuais e histórico (ledger)

Aba **Estoque** do `/admin` (`src/components/admin/StockPanel.tsx`),
server functions em `src/lib/stock.functions.ts` (admin validado no
servidor + RLS, sem service role no painel):

- **Entrada**, **ajuste manual** (+/−, é a diferença, não o saldo
  final), **definir saldo contado** (valor absoluto), **perda/quebra,
  vencimento, saída manual** e **bloqueio/desbloqueio** de quantidade
  — todos com motivo obrigatório (mín. 3 caracteres) e chave de
  idempotência: retry da mesma intenção não movimenta em dobro.
  Saída/perda/bloqueio vão com quantidade positiva; o servidor aplica
  o sinal. Bloqueio também existe por lote (status `blocked`).
- O tipo manual (entrada/saída/perda/vencimento/ajuste) é gravado como
  tipo real da movimentação (`_movement_type` da RPC, com sinal
  coerente validado no banco), nunca prefixado no motivo.
- **Histórico de movimentações** é o ledger: quando, produto, tipo,
  quantidade com sinal, motivo, origem/pedido, responsável e físico
  após. Movimentação não se edita nem se apaga; correção é nova
  movimentação de ajuste referenciando o erro.
- **Disponibilidade** com busca (nome/SKU/EAN/código), filtros (abaixo
  do mínimo, desconhecido, com reserva, bloqueado), alertas de mínimo
  e exportação CSV do recorte exibido.
- **Importação CSV** (`product_id`/`sku`/`ean`, `quantity`, `mode`
  `set`=saldo contado/`delta`=variação, `reason`, `lot_code`,
  `expires_at`; até 500 linhas) com prévia que resolve SKU/EAN e
  mostra erros/duplicidades por linha. O servidor reparseia e
  revalida: erro de formato/produto/duplicidade aborta o arquivo
  inteiro; falha de aplicação numa linha volta em `failed` sem
  derrubar as demais, e reenviar com a mesma chave é seguro.
- Confirmação explícita antes de perda, bloqueio, ajuste negativo,
  importação, envio de inventário e devolução.

## Lotes e validade

- Lote por produto/variação: código, quantidade, validade, data de
  recebimento, fornecedor e status (`active`/`blocked`/`expired`/`depleted`). Painel ordena por vencimento e destaca vencidos e os
  que vencem em até 30 dias. Cadastrar lote **não entra saldo** — a
  entrada é a movimentação, senão contaria em dobro.
- Lote é controle de validade/rastreio; o físico que manda na venda é
  o saldo do produto. Divergência soma-dos-lotes × físico é item de
  conferência (inventário), não correção automática silenciosa.
- Produto vencido sai da venda por perda/bloqueio com motivo — nunca
  some sozinho do saldo sem movimentação.

## Inventário (contagem física)

1. Operador inicia a contagem; o sistema congela o esperado (físico)
   por item.
2. Contagem na prateleira; o painel mostra a divergência
   (contado − sistema) item a item **antes** do envio.
3. Envio (até 500 itens, idempotente por item) grava esperado/
   contado/divergência e, ao finalizar, acerta cada item divergente
   via ajuste `set` auditado, com confirmação prévia. Falha em item
   volta em `failed` e a contagem segue aberta para corrigir.
   Descartar nesta tela não muda saldo; o registro da contagem aberta
   permanece no servidor.
4. Item desconhecido contado passa a ser controlado pelo valor
   contado, registrado como tal.

## Devolução autorizada

- Só pedido **já entregue** pode ter devolução autorizada pelo painel;
  o servidor valida o status (a tela não é a trava).
- Condição define o destino: `resellable` volta à prateleira como
  movimentação de devolução; `damaged`/`expired` (ou `restock=false`)
  fica registrado sem voltar ao saldo vendável — movimentação
  `return` com `qty_delta=0` e metadata `restock=false`/`condition`/
  `returned_qty`, que marca o item como devolvido e conta no teto do
  entregue (repetir com a mesma chave é idempotente).
- Devolução exige o pedido (número ou UUID) e aceita item/quantidade
  parcial ou os itens do pedido, com motivo e idempotência; o
  servidor confere a entrega. Devolver mais do que o entregue é
  recusado no servidor. Devolução não reabre o pedido nem desfaz
  pontos fora das regras existentes.

## ERP/NexaPDV: fonte oficial e anti dupla contagem

Configuração `erp_source_of_truth` por loja (padrão: NexaPDV), mais
`allow_local_adjustments` para permitir/proibir ajuste manual local:

- Quem é fonte oficial do **físico** manda no saldo; o outro lado não
  sobrescreve saldo por last-writer. Estoque sincroniza por
  **eventos de movimentação idempotentes**, nunca por saldo solto
  (contrato completo em `SINCRONIZACAO-NEXAPDV.md` §6).
- **Reserva é do Nexxa** (pedido online); **baixa acontece uma vez
  só**: se o ERP é a fonte, o Nexxa emite o evento de baixa/reserva e
  não baixa o físico de novo localmente como se fosse outro estoque —
  e vice-versa. Replay do mesmo evento é ack sem efeito.
- Ajuste manual neste painel com ERP como fonte é **exceção auditada**
  que precisa refletir no ERP pelo evento correspondente; divergência
  detectada na reconciliação gera ajuste a partir da fonte oficial,
  nunca correção silenciosa dos dois lados.
- Sem ERP (`manual`): este painel é a fonte; a regra de uma baixa só
  continua valendo dentro do Nexxa (reserva → baixa idempotente).
- Custo nunca entra em payload de estoque, CSV ou log (Fase 17 §6).

## Migration e homologação (não aplicadas)

- A migration `0011` da Fase 20 cria `inventory_balances`,
  `stock_movements`, `stock_lots`, `stock_settings`,
  `inventory_counts`/`inventory_count_items` e as RPCs de
  reserva/liberação/ajuste/devolução, com as travas no banco (RLS
  admin, baixa/reserva idempotentes, sem saldo negativo por corrida).
  **Escrita ≠ aplicada** — até aplicar, toda server function de
  estoque falha com a mensagem honesta de migration ausente.
- Aplicar só em ambiente identificado, com backup lógico + restore
  provado e homologação; produção com autorização separada e
  evidência. Nunca no banco oficial do NexaPDV.
- Até aplicar: aba Estoque mostra erro honesto; vitrine segue com o
  comportamento atual de estoque (incl. desconhecido = não
  controlado). Não anunciar reserva/TTL/lote/inventário como ativos.

### Checklist de homologação

- [ ] Migration aplicada em ambiente identificado (backup/restore
      provados) e aba Estoque carrega saldos reais.
- [ ] Entrada/ajuste/perda/bloqueio com motivo aparecem no histórico e
      mudam físico/disponível como esperado; sem motivo é recusado.
- [ ] Dois pedidos disputando a última unidade: um reserva, o outro é
      recusado/ajustado — disponível nunca fica negativo por corrida.
- [ ] TTL: reserva não confirmada expira e libera; confirmada não
      expira. Cancelamento libera uma vez só (repetir não libera em
      dobro); baixa repetida não baixa em dobro.
- [ ] Policy desconhecido: `unavailable`/`confirm`/`allow` vendem/bloqueiam
      como configurado; nenhum saldo é inventado.
- [ ] Lote vencendo/vencido destaca; inventário com divergência
      plantada gera ajuste auditado; descartar contagem não muda nada.
- [ ] CSV: prévia mostra erros por linha, importação aplica só linhas
      válidas e cada uma vira movimentação; exportação confere.
- [ ] Devolução: pedido não entregue é recusado; entregue devolve com
      e sem retorno ao estoque; excesso é recusado.
- [ ] Com ERP como fonte (homologação separada): evento repetido/fora
      de ordem não duplica baixa; divergência reconcilia pela fonte
      oficial. Ligar no NexaPDV oficial só com autorização explícita.
