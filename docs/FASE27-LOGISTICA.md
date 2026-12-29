# Fase 27 — Central de logística, regiões de entrega e entregadores

Aba **Logística** no `/admin` + área restrita **`/entregador`**.
Contrato de banco: migration `0018_fase27_logistica.sql` (depois da 0017),
**NÃO aplicada** em nenhum ambiente. Aplicar só em ambiente
explicitamente identificado, com backup lógico + restore provado e
homologação; produção com autorização separada; nunca o banco oficial
do NexaPDV.

## Configuração (admin)

- `delivery_settings`: pedido mínimo, taxa, limite de frete grátis,
  antecedência mínima, dias de agendamento e, com a 0018, entrega/
  retirada ativas + endereço/instruções de retirada.
- `delivery_slots`: código, rótulo, janela, dias da semana, capacidade
  por faixa e ativo/inativo. Criar/apagar faixa exige os grants da
  0018 (antes só UPDATE); faixa com pedidos deve ser desativada, não
  apagada (FK de `orders.delivery_slot`).
- `delivery_zones`: regiões por intervalo de CEP com taxa própria
  opcional. **Só região ativa cadastrada é cobertura real** — o
  fallback do cliente (`DEFAULT_DELIVERY`) não traz mais região
  demonstrativa. Regiões ativas **não podem se sobrepor** (validação no
  servidor + trigger na 0018), porque o `place_order` resolve uma zona
  pelo CEP. A zona ampla semeada na 0002 é dado existente: o admin
  revisa/desativa no painel; nada é apagado automaticamente.
- `delivery_closures`: feriados/bloqueios por data com motivo.
- Capacidade continua sendo revalidada no `place_order` sob lock
  (regras de `src/lib/delivery.ts` no cliente são só orientação).

## Entregadores e atribuição

- Cadastro em `couriers`: nome, telefone, veículo, ativo/disponível,
  observações internas e vínculo opcional com a conta de login
  (`user_id`, criada em `/conta`). Sem vínculo = cadastro nominal, sem
  acesso. Desativar revoga o acesso na hora. Entregador **nunca** recebe
  papel admin nem lê `orders` direto.
- Fila agrupada por região (CEP), ordenada por data/faixa/prioridade,
  distribuição **manual** com sequência de rota editável
  (`route_sequence`, reordenação em lote). Atribuir exige pedido de
  entrega embalado/pronto (ou já fora, em nova tentativa) e entregador
  ativo/disponível. Uma atribuição ativa por pedido; reatribuir encerra
  a anterior como `reassigned` e preserva o histórico. Pedido cancelado
  encerra a atribuição ativa por trigger.
- Indicadores só de fatos registrados: pendentes, em entrega,
  concluídas, atrasadas (janela agendada vencida sem entrega),
  tentativas frustradas, prontas sem entregador, ocupação por faixa
  (pedidos não cancelados/capacidade) e desempenho por entregador.

## Área do entregador (`/entregador`)

- Só as entregas atribuídas a ele, projeção mínima via RPC
  `courier_my_deliveries`: pedido, cliente, endereço/CEP, orientações,
  janela, itens resumidos, método e total. Sem notas internas, custo
  ou outros pedidos. Polling de 15s (sem policy de realtime em orders).
- Ações: iniciar entrega (`ready -> out_for_delivery`), abrir navegação
  (link de mapas pelo endereço), ligar para o cliente, registrar
  ocorrência, tentativa frustrada com motivo e confirmar entrega com o
  **código de recebimento**.
- Tentativa frustrada: a máquina da 0016 não tem
  `out_for_delivery -> ready`; o pedido permanece "saiu para entrega"
  com a atribuição `failed` até o admin reatribuir (a nova atribuição
  pode iniciar com o pedido já fora) ou confirmar manualmente.
  Limitação registrada, sem transição inventada.

## Comprovação de entrega

- Admin gera o código (6 dígitos) no painel: o servidor grava só o
  SHA-256 com o `order_id` no material, validade de 7 dias e contador
  de tentativas (bloqueia após 5 erros; gerar de novo reseta). O código
  em claro é mostrado **uma vez** ao admin e, se o cliente tem conta,
  enviado ao centro de notificações dele; visitante recebe pelo canal
  de contato da loja.
- Entregador confirma informando o código (+ quem recebeu, opcional);
  confirmação é idempotente por chave. Código errado conta tentativa e
  retorna erro claro, sem confirmar nada.
- Confirmação manual do admin existe para exceção (cliente sem código),
  sempre com motivo obrigatório e `proof_method='manual_override'`
  registrado em `delivery_events` (auditoria imutável, sem PII/código).

## Rotas e mapas

Sem provedor configurado: organização manual (sequência) + link de
navegação compatível. **Não** há distância, estimativa de tempo,
otimização de rota nem rastreamento GPS — nada disso é inventado.
Arquitetura futura: provedor de mapas atrás de adaptador próprio;
rastreamento, se um dia existir, exige consentimento do entregador,
funcionamento só durante a entrega e retenção definida antes da coleta.

## Fallback sem a 0018 (honesto)

Configuração de regiões/faixas/bloqueios e a fila legada mapeada
funcionam (tabelas da 0002 + RLS admin). Campos de retirada, criar/
apagar faixa, entregadores, atribuição, despacho e código de
recebimento falham com a mensagem da migration — nada simulado,
nenhuma atribuição em armazenamento local.

## Homologação (quando aplicar 0008–0018)

Provar em ambiente identificado: lotação de faixa, CEP inválido/fora
de região/sobreposto, edição de região, reatribuição, cancelamento com
atribuição ativa, isolamento entre entregadores (um não vê nem age na
entrega do outro), código errado/expirado/bloqueado, confirmação manual
com motivo e tentativa frustrada + nova tentativa.
