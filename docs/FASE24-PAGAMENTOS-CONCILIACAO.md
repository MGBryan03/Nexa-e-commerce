# Fase 24 — Pagamentos e conciliação

Contrato de aceite. Código desta parte entregue (`src/lib/payment.functions.ts`,
`src/components/admin/PaymentsPanel.tsx` e este documento); migration `0015`
**não aplicada** em ambiente real e integração da aba no `/admin` e do checkout
é etapa separada.

## Estado real (não negociável)

- **Pagamentos online DESATIVADOS.** Nenhum provedor está selecionado,
  contratado, conectado ou homologado — nem Mercado Pago, nem Asaas, nem outro.
  Não há credencial cadastrada e nenhum código desta fase chama API de provedor.
- Pix online e cartão online **não** são oferecidos
  ao cliente, não geram cobrança, QR, link ou boleto, e nada é marcado como
  pago online.
- Marcar um método online no painel grava apenas a **preferência**
  (`enabled_methods`); a resposta do servidor o devolve em
  `blocked_online_methods` e `online_payments_enabled: false`. Salvar
  configuração não conecta, não testa credencial e não ativa método online.
- O que funciona de verdade, com a `0015` aplicada: pagamento **presencial**
  (Pix/cartão/dinheiro na entrega ou retirada) com confirmação manual do admin,
  registro de solicitação de reembolso e leitura/exportação da conciliação.
  Sem a `0015`, toda função de `payment.functions.ts` falha com
  `PAYMENT_MIGRATION_MESSAGE` e o painel mostra o erro real — sem números,
  transações ou totais inventados. O checkout segue como na Fase 23
  (pagamento na entrega/retirada, nada simulado como confirmado).

## Contrato de banco (migration 0015)

`drizzle/migrations/0015_fase24_pagamentos_conciliacao.sql` (outra frente;
aplicar depois da 0014). Nomes usados por `payment.functions.ts`:

Tabelas:

- `payment_provider_configs`: provedor por loja; nasce `provider` NULL,
  `enabled=false`, `environment='sandbox'`, `credentials_configured=false`.
  `secret_ref`/`webhook_secret_ref` guardam só o NOME da variável/cofre.
  CHECKs: sem provedor, não grava `secret_ref`; ligar exige provedor +
  `secret_ref` + credencial configurada (e `homologated_at` em produção).
- `payment_methods_config`: métodos por loja (fonte da verdade, sem jsonb).
  Presencial `cash`/`card_on_delivery`/`pix` nasce habilitado; online
  `pix_online`/`card_online` nasce desabilitado. Leitura pública (checkout
  lista métodos, sem segredo) — por isso o checkout **nunca** pode oferecer
  método online só porque está marcado aqui: precisa também do provedor
  ativo (`online_payments_enabled` da configuração).
- `payment_transactions`: cobrança do pedido com status financeiro próprio
  (separado de `orders.status`), centavos inteiros, `fee_cents`/`net_cents`/
  `refunded_cents`, `provider`/`provider_charge_id`, `idempotency_key`,
  expiração Pix, troco, `sandbox`. Nenhuma coluna de cartão.
- `payment_events`: inbox idempotente de webhook (unique
  provider+provider_event_id), só hash do payload + payload sanitizado.
- `payment_refunds`: estornos com `reason` enumerado
  (`customer_request`, `order_cancelled`, `duplicate_charge`, `amount_error`,
  `product_issue`, `other`), `note`, status
  `requested`/`processing`/`succeeded`/`failed`/`cancelled`.
- `reconciliation_entries`: divergências provedor × local (`entry_type`:
  `matched`, `amount_mismatch`, `fee_mismatch`, `status_mismatch`,
  `missing_local`, `missing_provider`, `duplicate_charge`, `refund_mismatch`,
  `paid_for_cancelled_order`, `unknown_charge`; status
  `matched`/`divergent`/`resolved`/`ignored`), esperado × informado e
  diferença em centavos.
- `payment_audit_log`: auditoria imutável (admin/sistema/webhook).

RPCs `service_role` apenas (escrita nunca direto via PostgREST; admin lê via
RLS `has_role`, cliente lê só a própria transação/estorno):

- `manual_confirm_presencial(_order_id, _actor_id, _method, _idempotency_key, _received_amount_cents, _change_for_cents, _note)` —
  confirma recebimento presencial pelo total do **pedido** (valor recebido/
  troco só validam dinheiro), revalida o admin, idempotente, audita. Método
  online não é confirmável manualmente.
- `request_refund(_transaction_id, _actor_id, _amount_cents, _reason, _idempotency_key, _note)` —
  registra o estorno com teto sob lock. Online fica `requested` até o webhook
  confirmar (solicitar não é estornar); presencial registra a devolução já
  feita (`succeeded`).
- `record_payment_event(...)` — webhook normalizado pelo servidor
  (idempotente, assinatura/valor/transição validados); fora desta parte.

Status da transação: `pending`, `processing`, `authorized`, `paid`,
`failed`, `expired`, `cancelled`, `partially_refunded`, `refunded`,
`disputed`.

## Server functions (`src/lib/payment.functions.ts`)

Todas admin: `requireSupabaseAuth` + `has_role(admin)` no servidor, RLS
reforça, sem service role. Entradas Zod `.strict()` (campo desconhecido é
erro). Erros de banco são logados como código+mensagem e devolvidos em
português genérico; migration ausente vira `PAYMENT_MIGRATION_MESSAGE`.

- `listTransactions` (alias `listPaymentTransactions`): filtros `status`,
  `method`, `only_pending`, `from`/`to`, `store_id`, paginação. Resumo do
  período (pendentes, bruto, taxas, líquido, falhas, reembolsos) respeita
  loja/período, não status/método, com teto de leitura de 10.000 e flag
  `summary_truncated` — acima do teto, avisa em vez de mentir.
- `getPaymentConfig` / `updatePaymentConfig`: métodos habilitados
  (`payment_methods_config`) e nomes de referência de segredo. Provedor não
  é selecionável nesta fase: a entrada não aceita `provider`/`enabled` e
  nada liga o provedor. `secret_ref`/`webhook_secret_ref` só aceitam nome de
  variável de ambiente (`^[A-Z][A-Z0-9_]{2,127}$`, ex.:
  `PAYMENT_PROVIDER_API_KEY`) — valor de chave colado é recusado; e sem
  provedor selecionado o servidor recusa cadastrar a referência (CHECK da
  0015), explicando que é etapa futura. Resposta separa `enabled_methods`
  (preferência), `effective_enabled_methods` (o que pode ser oferecido) e
  `blocked_online_methods`. Escrita via service role após validar o admin;
  alteração gera auditoria `payment.config.updated` (`audit_recorded`).
- `manualConfirmPresencial`: aceita transação pendente (painel) ou
  pedido+método presencial; recusa método online e transação não pendente
  antes da RPC `manual_confirm_presencial`, com chave de idempotência
  determinística por pedido+método. Online nunca é confirmado à mão — só por
  webhook do provedor, quando existir um.
- `requestRefund`: só transação `paid`/`partially_refunded`, valor ≤ saldo
  não estornado, motivo enumerado + observação. Registra via RPC
  `request_refund`: online responde `registered: true, executed: false` com
  a mensagem explícita de que **nenhum valor foi estornado** por este
  sistema enquanto não houver provedor conectado; presencial registra a
  devolução manual já feita. Solicitado ≠ estornado.
- `listRefunds`, `listPaymentEvents` (trilha `payment_audit_log`, leitura admin).
- `getReconciliationReport` (alias `getReconciliation`): linhas + resumo
  (conciliados, divergentes, resolvidos, esperado × informado, diferença)
  do período, mesmo teto/flag de truncamento.
- `exportReconciliationCsv`: CSV `;` com valores em centavos inteiros
  (`*_cents`, sem arredondamento de exibição), teto de 10.000 linhas com flag
  `truncated`, exportação auditada (`payment.reconciliation.exported`).

## Painel admin (`PaymentsPanel`)

Banner permanente "PAGAMENTOS ONLINE DESATIVADOS — sem provedor conectado";
resumo do período (pendentes, bruto, taxas, líquido, falhas, reembolsos
solicitados/concluídos); tabela de transações com filtros
status/método/período/só pendentes; confirmar recebimento só em presencial
pendente (com confirmação e aviso de auditoria); solicitar reembolso em
transação paga com o aviso de que não executa estorno; lista de reembolsos;
conciliação com resumo e exportação CSV; métodos presencial (ativo) × online
(bloqueado, selo "desativado") e nomes de referência de segredo; auditoria
recente e explicação de permissões. Erro do servidor (ex.: sem a `0015`)
aparece como erro real em cada seção, com "tentar de novo" — a tela não
inventa estado.

Permissões: aba e funções são só de admin (`has_role(admin)` no servidor +
RLS). Cliente não confirma pagamento, não solicita reembolso por esta tela e
não enxerga taxa, líquido ou conciliação (margem/taxa é dado privado da loja,
como custo).

## Homologação e ativação futura (Mercado Pago / Asaas — sem selecionar)

Nada abaixo foi feito; é o roteiro para quando a loja decidir. A escolha do
provedor é decisão comercial do dono (taxas, prazo de repasse, Pix/cartão/
boleto, suporte, conta PJ/PF) e **não** está tomada nesta fase — o código não
favorece nenhum dos dois.

1. **Decisão e conta**: escolher provedor, abrir/validar conta da loja,
   confirmar taxas por método, prazo de liquidação, regras de estorno/
   chargeback e limites. Registrar a decisão neste documento.
2. **Segredos só no servidor**: credenciais (access token/chave de API,
   segredo de webhook) vivem no cofre/variáveis de ambiente do servidor;
   banco e painel guardam só o nome (`secret_ref`, `webhook_secret_ref`).
   Nunca no navegador, no git, em log, em `metadata`/`payload` ou em chat.
   Rotação e revogação fazem parte do procedimento.
3. **Sandbox primeiro**: ambiente de testes do provedor com credenciais de
   sandbox separadas (`environment = sandbox`), loja de homologação, nenhum
   dado real de cliente. Só depois de aprovado, credenciais de produção.
4. **Implementação do adaptador** (fase própria, fora desta): criar cobrança
   no servidor com valor recalculado do pedido (nunca do navegador),
   idempotency key por pedido/tentativa, expiração de Pix, máquina de
   estados espelhando os status acima, taxa/líquido gravados da resposta/
   extrato do provedor (não estimados).
5. **Webhook**: endpoint servidor-a-servidor com verificação de assinatura
   usando o segredo referenciado, idempotência por `provider_event_id`,
   resposta rápida + processamento registrado em `payment_events`, replay
   seguro, e reconciliação por polling como rede de segurança (webhook
   perdido não pode deixar pedido pago como pendente para sempre, nem o
   contrário). Status só muda por webhook verificado ou consulta ao provedor
   — retorno do navegador do cliente nunca confirma pagamento.
6. **Reembolso/chargeback**: executar estorno pela API do provedor a partir da
   solicitação registrada, com aprovação do admin, teto do valor pago,
   idempotência e trilha completa; chargeback vira status e alerta, não
   some da conciliação.
7. **Conciliação**: importar/consultar extrato do provedor por período e gerar
   `reconciliation_entries` (esperado × informado, taxa, líquido, diferença),
   divergência visível no painel até ser resolvida com registro.
8. **Checkout**: só então exibir método online ao cliente, com estados honestos
   (aguardando pagamento, expirado, falhou) e alternativa presencial sempre
   disponível. Preço/taxa ao cliente conforme a política da loja e a lei —
   sem taxa escondida.
9. **Segurança/LGPD**: nenhum dado de cartão passa ou fica neste sistema
   (tokenização/checkout do provedor), logs sem PII/segredo, acesso admin
   auditado, retenção definida.

### Checklist de ativação (tudo precisa estar marcado)

- [ ] Provedor escolhido e decisão registrada neste documento.
- [ ] Migration `0015` aplicada em ambiente identificado, com backup/restore
      provado e homologação (RLS, RPCs, idempotência, concorrência).
- [ ] Conta do provedor validada; taxas e prazos conferidos por método.
- [ ] Segredos de sandbox no servidor; `secret_ref`/`webhook_secret_ref`
      apontando para os nomes certos; nenhum segredo em banco/git/navegador.
- [ ] Adaptador implementado e testado em sandbox: Pix aprovado/expirado,
      cartão aprovado/recusado, reembolso total/parcial,
      webhook duplicado/fora de ordem/assinatura inválida, polling de
      reconciliação.
- [ ] Conciliação de sandbox batendo centavo a centavo (bruto, taxa, líquido).
- [ ] Painel mostrando provedor/ambiente reais; banner de desativado removido
      só com o provedor ativo de verdade.
- [ ] Checkout exibindo online só com método efetivamente ativo; presencial
      continua como alternativa.
- [ ] Autorização explícita separada para produção e troca para credenciais
      de produção (`environment = production`) fora do horário de pico, com
      plano de desligar (voltar `provider`/`status` para `disabled` esconde o
      online e mantém o presencial).
- [ ] Primeira transação real acompanhada de ponta a ponta (cobrança, webhook,
      pedido, extrato, conciliação) antes de anunciar ao público.

## Pendente de ambiente

Aplicar `0008`–`0015` em ordem em ambiente identificado, backup/restore
provado, homologação (RLS das tabelas de pagamento, RPCs presencial/reembolso,
idempotência, painel com e sem a `0015`) e autorização separada para produção.
SQL não executado nesta VM (sem Postgres local). Integração da aba no `/admin`
e criação da transação presencial no checkout são da etapa de integração —
sem transação registrada, o painel lista vazio honestamente.
