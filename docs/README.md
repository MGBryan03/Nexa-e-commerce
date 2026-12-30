# Documentação — Mercado Matos

Índice único. Comece por aqui; contrato de fase é detalhe, não é o
manual do dia a dia.

## Para operar e manter

| Documento                                              | Para quem                                                                       | Conteúdo                                                                                                                |
| ------------------------------------------------------ | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| [`ARQUITETURA.md`](ARQUITETURA.md)                     | Desenvolvedor novo                                                              | Arquitetura, tecnologias, rotas, módulos, banco, RPCs, RLS, regras comerciais, env, testes, deploy, diagramas Mermaid   |
| [`MANUAIS-OPERACIONAIS.md`](MANUAIS-OPERACIONAIS.md)   | Proprietário, admin, estoquista, separador, financeiro, atendimento, entregador | Operações permitidas por perfil, só do que está implementado                                                            |
| [`MANUTENCAO-E-OPERACAO.md`](MANUTENCAO-E-OPERACAO.md) | Quem mantém                                                                     | Atualização, migration, backup/restore, credenciais, incidente, reversão, problemas frequentes, checklist de publicação |
| [`../README.md`](../README.md)                         | Todos                                                                           | Visão geral, como rodar, estado atual                                                                                   |
| [`../roadmap.md`](../roadmap.md)                       | Todos                                                                           | Estado atual no topo + histórico por fase                                                                               |
| [`../AGENTS.md`](../AGENTS.md)                         | Quem altera código                                                              | Regras obrigatórias do projeto                                                                                          |

## Decisão de produto e auditorias (leitura obrigatória antes de mexer)

- [`AJUSTE-MERCADO-MATOS-LOJA-UNICA.md`](AJUSTE-MERCADO-MATOS-LOJA-UNICA.md)
  — loja única, não white-label; acessos totais; outro mercado = cópia.
- [`AUDITORIA-FINAL-HOMOLOGACAO.md`](AUDITORIA-FINAL-HOMOLOGACAO.md)
- [`AUDITORIA-REGRESSAO-GLOBAL.md`](AUDITORIA-REGRESSAO-GLOBAL.md)
  — regressão 29–30/12/2026, migration `0033`, executado × estático.
- [`AUDITORIA-FASE39-POS-IMPLEMENTACAO.md`](AUDITORIA-FASE39-POS-IMPLEMENTACAO.md)
  — SaaS não operante multi-empresa; vazamentos restantes.
- [`HOMOLOGACAO-MIGRATIONS-0008-0020.md`](HOMOLOGACAO-MIGRATIONS-0008-0020.md)
  — homologação/migração do catálogo (210 produtos).

## Contratos por fase (histórico e regra detalhada)

- [`FASES26-29-PAINEL-EDITOR-CADASTRO-BI.md`](FASES26-29-PAINEL-EDITOR-CADASTRO-BI.md)
  — auditoria comercial fases 26–29; migrations `0037`/`0038` aplicadas em 30/12/2026.
- [`FASE30-HOMOLOGACAO.md`](FASE30-HOMOLOGACAO.md) — homologação da
  auditoria (Fase 30) + fechamento Fase 24 (CI/warnings); cópia do
  workflow em [`ci/`](ci/README.md). Não confundir com
  `FASE30-FAVORITOS-LISTAS.md` (fase 30 do produto).

Fase 17 é desenho histórico superado no modelo de produto pelo ajuste
loja única; as regras de catálogo/peso/CSV e o contrato de sincronização
seguem valendo. Títulos antigos de "migration não aplicada" no
`roadmap.md` são registro da época — o estado aplicado está no topo do
roadmap e em `ARQUITETURA.md`.

- [`FASE17-NEXXA-WHITE-LABEL.md`](FASE17-NEXXA-WHITE-LABEL.md) ·
  [`SINCRONIZACAO-NEXAPDV.md`](SINCRONIZACAO-NEXAPDV.md)
- [`FASE18-CENTRAL-DE-MIDIA.md`](FASE18-CENTRAL-DE-MIDIA.md) ·
  [`FASE19-BUSCA-INTELIGENTE.md`](FASE19-BUSCA-INTELIGENTE.md) ·
  [`FASE20-ESTOQUE-RESERVAS-INVENTARIO.md`](FASE20-ESTOQUE-RESERVAS-INVENTARIO.md)
- [`FASE21-INTEGRACAO-ERP-PDV.md`](FASE21-INTEGRACAO-ERP-PDV.md) ·
  [`FASE22-PROMOCOES-CUPONS.md`](FASE22-PROMOCOES-CUPONS.md) ·
  [`FASE23-CHECKOUT-PROFISSIONAL.md`](FASE23-CHECKOUT-PROFISSIONAL.md)
- [`FASE24-PAGAMENTOS-CONCILIACAO.md`](FASE24-PAGAMENTOS-CONCILIACAO.md) ·
  [`FASE25-GESTAO-SEPARACAO-PEDIDOS.md`](FASE25-GESTAO-SEPARACAO-PEDIDOS.md) ·
  [`FASE26-MEUS-PEDIDOS.md`](FASE26-MEUS-PEDIDOS.md)
- [`FASE27-LOGISTICA.md`](FASE27-LOGISTICA.md) ·
  [`FASE28-ADMIN-2.md`](FASE28-ADMIN-2.md) ·
  [`FASE29-RBAC.md`](FASE29-RBAC.md)
- [`FASE30-FAVORITOS-LISTAS.md`](FASE30-FAVORITOS-LISTAS.md) ·
  [`FASE31-MINHA-DESPENSA-2.md`](FASE31-MINHA-DESPENSA-2.md) ·
  [`FASE32-FIDELIDADE-RECORRENCIA.md`](FASE32-FIDELIDADE-RECORRENCIA.md)
- [`FASE33-CRM-ATENDIMENTO.md`](FASE33-CRM-ATENDIMENTO.md) ·
  [`FASE34-ASSISTENTE-COMPRAS.md`](FASE34-ASSISTENTE-COMPRAS.md) ·
  [`FASE35-PWA.md`](FASE35-PWA.md)
- [`FASE36-BI-RELATORIOS.md`](FASE36-BI-RELATORIOS.md) ·
  [`FASE37-SEO-PERFORMANCE-ACESSIBILIDADE.md`](FASE37-SEO-PERFORMANCE-ACESSIBILIDADE.md) ·
  [`FASE38-HARDENING-LGPD.md`](FASE38-HARDENING-LGPD.md)
- [`FASE39-SAAS-MULTITENANT.md`](FASE39-SAAS-MULTITENANT.md)

## Regra de manutenção desta documentação

Mudou regra comercial, rota, migration, permissão ou estado de
ativação? Atualize `ARQUITETURA.md`/`MANUAIS-OPERACIONAIS.md`/
`roadmap.md` no mesmo commit. Nunca inclua credencial, token, dado de
cliente ou segredo em documento.
