# Fase 33 — CRM, segmentação e atendimento

Migration `0024_fase33_crm_atendimento.sql`, provada em Postgres
descartável (cadeia completa + reaplicação idempotente + smoke de
consentimento/segmentos/enqueue/outbox/atendimento) e aplicada no
projeto `gslydyfzyzukxkpjzhxx` com smoke real. NexaPDV oficial
intocado.

## Entregue

- Admin Clientes/Notificações (`CrmPanel`): clientes com histórico,
  ticket médio, frequência, última compra, pontos, chamados e
  consentimentos; telefone mascarado sem `customers.edit/export`,
  e-mail/cidade não expostos pela RPC.
- Segmentos transparentes por critério: novos, recorrentes, inativos,
  carrinho abandonado, fidelidade, categoria e aniversariantes
  (somente `profiles.birth_date` voluntária, editável/apagável na
  conta). Nenhuma característica sensível é inferida.
- Campanhas de oferta/cupom/reposição/aniversário/lembrete/fidelidade
  com segmento, canal, agendamento, prévia, confirmação de enqueue
  (`campaigns.approve`), cancelamento e relatório por status real.
- Marketing é opt-in por canal (`in_app/email/whatsapp/push`, default
  desligado), separado do transacional, com opt-out imediato,
  timestamps por trigger, teto de frequência e dedupe
  `campaign:user:channel`. Opt-out posterior ao enqueue barra no
  processamento.
- Outbox `crm_deliveries`: in-app grava notification real; e-mail,
  WhatsApp Business oficial e push nascem desativados, sem adapter e
  sem credenciais — entrega externa fica `disabled` ou falha
  `provider_not_configured`, nunca `sent` simulado. Adapter futuro
  reivindica a fila como service_role e reporta via
  `crm_delivery_result` (retry/backoff/dedupe).
- Atendimento: chamados vinculados a pedido, categoria/prioridade/
  responsável/status, mensagens e nota interna invisível ao cliente;
  resposta da equipe gera notification transacional real.
- RBAC/RLS em UI, servidor e banco; auditoria sem PII em
  `rbac_audit_log`.

## Pendente honesto

- Nenhum canal externo conectado: ativar exige provedor oficial,
  credenciais em secrets do servidor, adapter e homologação.
- Agendamento de campanha não tem scheduler presumido: enqueue de
  campanha futura é recusado até a hora; quem agenda chama na hora
  (manual/cron externo futuro).
