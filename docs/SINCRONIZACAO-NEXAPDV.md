# Sincronização Nexxa ⇄ NexaPDV — contrato

> **Estado: contrato em implementação (Fase 17).** Este documento define o
> contrato entre o e-commerce white-label **Nexxa** e o **NexaPDV**. Ele
> não prova que a sincronização está ligada, homologada ou em produção, e
> **não autoriza** ligar no NexaPDV oficial: isso exige homologação em
> ambiente separado e autorização explícita, como na migration `0008`
> (ver [`FASE17-NEXXA-WHITE-LABEL.md`](./FASE17-NEXXA-WHITE-LABEL.md)).

## 1. Princípios

1. **Desacoplado de verdade**: nenhum dos dois acessa o banco do outro,
   compartilha credencial de banco ou depende de tabela interna do outro.
   A conversa é só por API server-to-server versionada (`/v1/...`) e
   eventos (webhook + polling de reconciliação).
2. **Por loja**: cada integração é de uma loja Nexxa com a empresa/loja
   correspondente no NexaPDV. Credencial, escopo, fila e conflitos são
   por loja; uma loja nunca sincroniza dado de outra.
3. **Desligável**: feature flag por loja. Desligar a sincronização não
   para a loja online nem o PDV; os dois seguem operando e reconciliam
   quando religar.
4. **Nada some em silêncio**: conflito, rejeição e evento morto vão para
   fila visível ao operador, com motivo. Sync não apaga produto/pedido
   por ausência: exclusão é evento explícito (tombstone/arquivamento).
5. **Servidor é a fonte de verdade**: preço, estoque e total são
   recalculados/validados no servidor de cada lado. Browser não participa
   da sincronização e nunca vê credencial, custo ou payload interno.

## 2. Identidade: external_id, SKU e EAN

Cada produto sincronizado tem um vínculo persistido (tabela de vínculos
do sync, ex.: `sync_links`), um por loja e entidade:

| Campo                      | Regra                                                                                                                                   |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `store_id`                 | Loja Nexxa dona do vínculo.                                                                                                             |
| `entity`                   | `product`, `order`, (futuro: `category`, `customer`).                                                                                   |
| `local_id`                 | ID no Nexxa (produto/pedido). Nunca muda.                                                                                               |
| `external_id`              | ID estável do mesmo registro no NexaPDV. É a chave primária do vínculo depois de criado; não é reutilizado para outro produto.          |
| `sku`                      | Chave de negócio por loja. Usado para casar registros na primeira sincronização e como referência humana. Único por loja em cada lado.  |
| `ean`                      | GTIN (8/12/13/14 dígitos). **Auxílio** de casamento, não chave única absoluta: variação, peso e pack podem compartilhar ou não ter EAN. |
| `sync_version`             | Versão monotônica da entidade/campo sincronizado (§4).                                                                                  |
| `updated_at`               | Última alteração conhecida, UTC, relógio do servidor de origem.                                                                         |
| `source`                   | Quem originou a última versão (`nexapdv` / `nexxa` / `manual`).                                                                         |
| `payload_hash`             | Hash do conteúdo sincronizado, para reconciliação barata.                                                                               |
| `last_synced_at`, `status` | Último sucesso e estado (`ok`, `pending`, `conflict`, `error`).                                                                         |

Estado entregue na `0008`: o vínculo mora por enquanto no próprio produto
e na variação — `external_id`, `external_source` (ex.: `nexapdv`),
`sync_version`, `synced_at`, com unicidade
`(store_id, external_source, external_id)` — além de `sku`/`ean` já
existentes e do snapshot `sku`/`ean` em `order_items`. Caixa de
entrada/saída, fila de conflitos e histórico por campo (§4–§5) ainda são
contrato a implementar; sem eles, não ligar sincronização real.

Casamento inicial (nesta ordem, parando no primeiro sucesso inequívoco):

1. `external_id` já vinculado;
2. `sku` igual dentro da loja;
3. `ean` igual **e** único dos dois lados;
4. sem casamento inequívoco → fila de conferência manual. **Nunca**
   casar por nome parecido automaticamente.

Produto criado num lado sem vínculo é criado no outro com `external_id`
preenchido na resposta/ack; se a criação falhar no meio, a retentativa
com a mesma chave de idempotência (§5) completa o mesmo registro, não
cria um segundo.

## 3. Fonte oficial por campo (quem manda em quê)

Last-writer-wins **não** é a regra geral. Cada campo tem uma fonte
oficial; o outro lado recebe e não sobrescreve. Só campo editável nos
dois lados usa last-writer por campo (§4).

| Campo                                                                                  | Fonte oficial        | Observação                                                                                                                                |
| -------------------------------------------------------------------------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `sku`, `ean`                                                                           | NexaPDV              | Correção no Nexxa vira sugestão/fila, não sobrescreve.                                                                                    |
| Preço de venda base                                                                    | NexaPDV              | Promoção online (`old_price`/vigência) é do Nexxa, sobrepõe na vitrine e **não** escreve no PDV.                                          |
| Estoque físico (`on_hand`)                                                             | NexaPDV              | Ver §6: estoque não é LWW, é evento/ledger.                                                                                               |
| Reserva de pedido online                                                               | Nexxa                | `available = on_hand − reserved`; reserva expira/cancela por evento.                                                                      |
| Custo                                                                                  | NexaPDV (privado)    | **Padrão: não sincroniza.** Se um dia sincronizar, é campo privado com escopo próprio, nunca em payload público/log/CSV (ver Fase 17 §6). |
| Nome curto / unidade / modo de venda (un × peso)                                       | NexaPDV              | Mudança de modo de venda exige conferência (afeta carrinho aberto).                                                                       |
| Nome de vitrine, descrição rica, fotos, slug, SEO, categorias da vitrine, relacionados | Nexxa                | PDV não sobrescreve conteúdo de vitrine.                                                                                                  |
| Ativo/inativo                                                                          | Ambos podem inativar | Inativar num lado inativa a venda online; reativar só pela fonte que inativou ou por operador, registrado. Arquivar ≠ apagar.             |
| Pedido online (criação, itens, totais, peso aprovado)                                  | Nexxa                | PDV recebe como pedido externo; status operacional volta do PDV (§7).                                                                     |
| Status operacional do pedido                                                           | NexaPDV após aceite  | Máquina de estados (§7), sem pular etapa nem voltar sem regra.                                                                            |

Campo novo só entra na sincronização com linha nesta tabela (fonte
oficial, direção e conflito) **antes** de ir para código.

## 4. Versão, updated_at e conflitos

- Toda alteração sincronizável gera `sync_version` **monotônica por
  entidade** (e, para campo compartilhado, versão por campo) e
  `updated_at` UTC do servidor de origem. `updated_at` sozinho não
  decide conflito (relógios diferem); quem decide é
  `sync_version` + fonte oficial.
- Escrita condicional: quem envia informa a versão que conhecia
  (`expected_sync_version`). Se o destino já está numa versão maior,
  responde **409** com a versão atual; o remetente relê, reaplica a sua
  intenção sobre o estado novo e só então reenvia. Nada de sobrescrever
  no escuro.
- **Last-writer por campo** (só campos editáveis nos dois lados): vence a
  maior `sync_version` do campo; empate → fonte oficial do campo;
  persistindo empate → fila manual. O perdedor fica registrado no
  histórico do vínculo (valor, origem, horário), não some.
- Campo com fonte oficial única que chega do lado errado é **rejeitado**
  (não aplicado) e registrado; a resposta diz qual é a fonte oficial.
- Conflito que exige gente (casamento ambíguo, SKU duplicado, modo de
  venda divergente, pedido em estado incompatível) vai para fila de
  conflitos por loja, com os dois valores lado a lado e ação de resolver
  auditada (quem, quando, qual valor ficou).

## 5. Idempotência e entrega de eventos

- Todo evento/operação carrega `event_id` (UUID) e header
  `Idempotency-Key` (UUID por operação lógica; retentativa reusa a
  mesma). O receptor guarda `(source, event_id)` numa caixa de entrada
  (inbox) com unicidade: replay devolve **o mesmo resultado** sem
  reaplicar efeito (sem duplicar produto, pedido, baixa de estoque ou
  pontos).
- Quem emite grava o evento numa caixa de saída (outbox) **na mesma
  transação** da alteração local; um despachante envia depois. Falha de
  rede não perde evento nem trava a venda.
- Entrega é **pelo menos uma vez** e **fora de ordem** pode acontecer:
  o receptor tolera duplicado (inbox) e antigo (`sync_version` menor que
  a aplicada = ack sem efeito).
- Retentativa com backoff exponencial + jitter, limite de tentativas e
  **dead-letter** visível ao operador com replay manual. Erro de validação
  (4xx de contrato) não retenta sozinho: vai para a fila com o motivo.
- Ack só depois de persistir. Resposta de sucesso sem persistência é
  proibida: quem emitiu marcaria como entregue e o dado sumiria.

## 6. Catálogo, preço e estoque

### Catálogo (upsert)

```json
{
  "event_id": "uuid",
  "type": "product.upserted",
  "store_external_id": "empresa-no-nexapdv",
  "occurred_at": "2026-12-29T15:00:00Z",
  "product": {
    "external_id": "prod-123",
    "sku": "7890001",
    "ean": "7891234567890",
    "name": "Arroz Tipo 1 5kg",
    "unit": "pct",
    "sale_mode": "unit",
    "price_cents": 2490,
    "active": true,
    "sync_version": 42,
    "updated_at": "2026-12-29T14:59:58Z",
    "source": "nexapdv"
  }
}
```

- Valores monetários em **centavos** (inteiro), peso em **gramas**
  (inteiro) e preço por kg em centavos/kg. Float para dinheiro/peso é
  proibido no contrato.
- Upsert parcial é permitido só com os campos da fonte oficial do
  remetente (§3); campo ausente = "não mexi", nunca "apague".
  Apagar/limpar campo é valor explícito (`null`) quando o campo aceita.
- Inativação/arquivamento é evento próprio (`product.deactivated`), com
  tombstone retido para reconciliação; produto some da vitrine, histórico
  de pedido continua íntegro.

### Preço

- Preço base vem do NexaPDV (`price_cents`, `sync_version`). Pedido já
  criado guarda snapshot do preço; mudança de preço não altera pedido
  existente nem carrinho já fechado — carrinho aberto recalcula do
  catálogo, como hoje.
- Promoção online é local do Nexxa e não gera evento para o PDV.

### Estoque

- Estoque **não** sincroniza por last-writer de saldo. Sincroniza por
  eventos de movimentação com idempotência: entrada/ajuste no PDV
  (`stock.adjusted`, com `on_hand` resultante e versão), reserva do
  online (`stock.reserved`), baixa na separação/aprovação
  (`stock.committed`), liberação/estorno (`stock.released`).
- O Nexxa exibe e vende por `available = on_hand − reserved`. Saldo
  desconhecido (`stock` nulo, como hoje em parte do catálogo) continua
  significando "não controlado": não inventar zero nem infinito; a
  decisão de vender sem estoque controlado é da loja, explícita.
- Produto de peso: reserva pelo peso pedido, baixa pelo **peso real
  aprovado** (tolerância zero — Fase 17 §5). Evento de baixa carrega
  `requested_grams` e `actual_grams`.
- Divergência de saldo detectada na reconciliação (§8) gera ajuste
  auditado a partir da fonte oficial (PDV), nunca edição silenciosa.

### Estoque (Fase 20 — reservas, inventário e anti dupla contagem)

Detalhe operacional no Nexxa em
[`FASE20-ESTOQUE-RESERVAS-INVENTARIO.md`](./FASE20-ESTOQUE-RESERVAS-INVENTARIO.md).
Modelo: `disponível = físico − reservado − bloqueado`, com mínimo para
alerta e desconhecido = não controlado (policy por loja:
`unavailable`/`confirm`/`allow`; nunca inventar saldo nem
sincronizar saldo inventado para o PDV).

- **Fonte oficial do físico** é configurável por loja
  (`erp_source_of_truth`, padrão NexaPDV). A **reserva é sempre do
  Nexxa** (pedido online) e o **bloqueio** operacional também é local,
  salvo evento explícito em contrário; nenhum dos dois altera o físico
  do PDV.
- **Baixa uma vez só (anti dupla contagem)**: reserva
  (`stock.reserved`, com TTL) → baixa na separação/aprovação
  (`stock.committed`) → ou liberação (`stock.released`) em
  cancelamento, recusa de peso ou expiração do TTL. Cada transição é
  evento idempotente (`event_id`/`Idempotency-Key`, §5): replay, retry
  ou webhook duplicado é ack sem efeito — o físico nunca baixa duas
  vezes pelo mesmo pedido, nem no Nexxa nem no PDV.
- **Cancelamento** libera a reserva uma única vez; pedido já baixado
  não "desbaixa" — volta por **devolução autorizada** de pedido
  entregue (`stock.returned`, com ou sem retorno ao físico conforme
  a condição: revendável volta, avariado/vencido não), também idempotente e limitada ao que foi entregue.
- **Ajuste manual/inventário/importação** no lado que não é fonte
  oficial é exceção auditada e só vale no outro lado pelo evento
  correspondente (`stock.adjusted` com motivo e `on_hand` resultante
  da fonte). Inventário divergente não sobrescreve o PDV em silêncio:
  reconciliação (§8) decide pela fonte oficial e registra.
- **Lotes/validade** são controle local do Nexxa nesta fase; não
  sincronizam como saldo e não autorizam baixa no PDV. Se um dia
  sincronizarem, entram antes na tabela do §3.
- Nada disto liga sincronização real: sem migration da Fase 20
  aplicada/homologada no Nexxa e sem homologação separada com o
  NexaPDV, estoque segue local em cada lado, como hoje.

## 7. Pedidos

- Pedido criado no Nexxa gera `order.created` para o NexaPDV com
  `external_order_id` = ID do pedido no Nexxa, itens por
  `external_id`/`sku`/`ean`, quantidades (unidades ou gramas pedidos),
  snapshot de preços em centavos, entrega, forma de pagamento escolhida
  e **o mínimo de dados do cliente** necessário para separar/entregar
  (LGPD: nada de documento, custo ou dado interno no payload).
- Criação é idempotente por `external_order_id` + `Idempotency-Key`:
  retentativa devolve o mesmo pedido no PDV, nunca um segundo.
- Peso: se houver item de peso com diferença, o pedido só segue para
  separação/despacho após aprovação do cliente (Fase 17 §5); o evento de
  aprovação (`order.weight_approved`, com peso real e total final) vai
  ao PDV antes da baixa definitiva.
- Status mapeado por máquina de estados, sem tradução livre:

  | Nexxa                  | NexaPDV (operacional)           |
  | ---------------------- | ------------------------------- |
  | `pending_confirmation` | recebido / aguardando aceite    |
  | `confirmed`            | aceito                          |
  | `preparing`            | em separação                    |
  | `ready_for_delivery`   | pronto                          |
  | `out_for_delivery`     | saiu para entrega               |
  | `delivered`            | entregue                        |
  | `cancelled`            | cancelado (com motivo e origem) |

  Transição inválida é rejeitada (409) e registrada; cancelamento libera
  reserva/estoque e reverte pontos pelas regras já existentes, uma vez
  só (idempotente).

- O PDV **não** transforma pedido online em venda fiscal automaticamente
  por este contrato. Fiscal, se um dia entrar, é contrato próprio, com
  homologação própria — nada aqui promete nota.
- Pedido criado direto no PDV (balcão) não vira pedido no Nexxa; ele só
  afeta catálogo/estoque pelos eventos acima.

## 8. Webhooks e polling (reconciliação)

- **Webhook** é o caminho rápido: POST JSON assinado (§9), resposta 2xx
  rápida após persistir na inbox; processamento pesado é assíncrono.
- **Polling** é a rede de segurança: cada lado pode buscar alterações
  desde um cursor (`sync_version`/`updated_at` + `external_id` como
  desempate, paginado) — ex.: `GET /v1/sync/products?since_version=…`.
  Cursor só avança depois de aplicar a página inteira.
- **Reconciliação periódica** (ex.: diária): compara contagens e
  `payload_hash` por loja/entidade; divergência gera evento corretivo da
  fonte oficial ou item na fila — nunca correção silenciosa dos dois
  lados ao mesmo tempo.
- Webhook perdido, duplicado ou fora de ordem não pode quebrar o estado:
  inbox + versão + polling cobrem os três casos, e os testes (§10)
  provam cada um.

## 9. Autenticação server-to-server e segurança

- Credencial **por loja e por integração**, só em servidor: client
  credentials (OAuth2) ou chave de API + assinatura HMAC, conforme o que
  o backend fechar — registrado aqui quando fechar. Segredo vive em
  cofre/variável de ambiente do servidor, nunca em código, git, browser,
  log ou mensagem.
- Webhook assinado: `HMAC-SHA256(segredo, timestamp + "." + corpo)`,
  com janela de replay curta (ex.: 5 min) e comparação em tempo
  constante. Assinatura inválida = 401 sem processar.
- Escopos mínimos por credencial (ex.: `catalog:read`, `catalog:write`,
  `stock:write`, `orders:read`, `orders:write`). Credencial de uma loja
  não lê nem escreve outra loja; `store_external_id` do payload é
  confrontado com o da credencial.
- Rotação de segredo sem downtime (dois segredos ativos na transição),
  revogação imediata por loja, rate limit e auditoria de chamadas
  (quem, loja, tipo, resultado — **sem** corpo com dado pessoal/custo).
- Ambientes separados: credencial e endpoint de homologação nunca
  apontam para produção, e vice-versa. Ligar no **NexaPDV oficial** é
  passo final, com autorização explícita, depois da homologação — este
  contrato, sozinho, não liga nada.

## 10. Critérios de aceite e checklist de testes

- [ ] Casamento inicial por `external_id` → `sku` → `ean` único; ambíguo
      vai para fila manual, nunca casa por nome.
- [ ] Mesmo SKU/EAN em duas lojas sincroniza sem colidir entre lojas.
- [ ] Campo de fonte oficial enviado pelo lado errado é rejeitado e
      registrado; campo compartilhado resolve por `sync_version` do
      campo, empate pela fonte oficial, resto fila manual.
- [ ] Escrita com `expected_sync_version` velha recebe 409 e não
      sobrescreve; reaplicar sobre o estado novo funciona.
- [ ] Replay de evento (mesmo `event_id`/`Idempotency-Key`) não duplica
      produto, pedido, baixa de estoque nem pontos.
- [ ] Evento fora de ordem e versão antiga: ack sem efeito, estado não
      regride.
- [ ] Webhook com assinatura inválida/expirada é recusado; webhook
      perdido é recuperado por polling; reconciliação detecta e corrige
      divergência plantada em homologação.
- [ ] Estoque: reserva, baixa por peso real aprovado, liberação em
      cancelamento/recusa de peso e estorno — cada um uma vez só.
- [ ] Pedido: criação idempotente no PDV, máquina de estados sem pular
      etapa, cancelamento com motivo, total final de peso aprovado.
- [ ] Credencial de uma loja não acessa outra; escopo insuficiente é
      recusado; segredo não aparece em log/erro/payload.
- [ ] Custo ausente de todo payload padrão, log e fila de conflito.
- [ ] Desligar a flag de sync de uma loja não para loja nem PDV;
      religar reconcilia sem duplicar.
- [ ] Homologação completa em ambiente separado registrada (ambiente,
      data, evidências) **antes** de qualquer ligação com o NexaPDV
      oficial; produção só com autorização explícita.
