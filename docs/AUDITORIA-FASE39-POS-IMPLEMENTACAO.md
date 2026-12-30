# Auditoria pós-implementação — Fase 39 SaaS (29–30/12/2026)

Auditoria independente sobre `d242109`, sem confiar no relatório da fase.
Três frentes (UI, banco/RLS, servidor/regressão) + prova cross-tenant em
Postgres descartável (PGlite, cadeia 0000→0032, dois tenants sintéticos).

## Veredito

**Fase 39 NÃO está concluída como SaaS multi-empresa operante** — e não
devia estar: o contrato era estrutura aditiva com ativação só após etapas
1–3 e aprovação separada. O painel superadmin é real (toda ação persiste
via server function com platform admin), mas resolução de tenant,
isolamento de vitrine/admin/cache/storage e enforcement completo de
plano/flag **não funcionam ponta a ponta**. Ligar um segundo tenant hoje
mistura catálogo, pedidos, custo e clientes.

A auditoria achou e corrigiu defeitos reais na camada SaaS (migration
corretiva `0032` aplicada em `gslydyfzyzukxkpjzhxx` após prova descartável;
smoke real: 210 produtos, Matos active, policies platform presentes).

## Correções aplicadas

Banco (`0032`, idempotente): membro não lê mais provider refs/hash de
verificação (RPCs `my_tenant_*` sem segredo); oráculos de identidade
fechados (anon sem `has_role`/`tenant_feature_enabled`, logado só a si);
feature exige assinatura vigente (override não ressuscita cancelada, trial
expirado/plano inativo não habilita); limite fail-closed com triggers
(products/categories/members/domains/orders_month) e feature triggers
(promoções/integrações/domínio custom, global só platform); JSON de
plano validado; provider refs únicos; domínio active/verified exige
`verified_at` e resolução exige assinatura vigente; support grant sem
auto-grant e legível por dono/grantee; onboarding sincronizado;
status/active coerentes e ativação exige assinatura; auditoria sem
metadata duplicada + trigger em `stores`; snapshot futuro recusado;
guards cross-row filho×pai e de reassignment de `store_id`; policies
platform em `stores` (ler/criar/editar, sem delete); `search_path` sem
`pg_temp`. Prova: 90 checks, vazamentos 40 → 25 (2 falso-positivos;
23 restantes são o domínio global, abaixo).

Servidor/UI: branding reconectado ao slug `mercado-matos` e editável no
painel; onboarding do Matos 13% → 100%; go-live exige onboarding completo;
flag sem plano não finge efeito; limite inválido não vira ilimitado;
assinatura não troca plano escondido nem ressuscita cancelada (snapshot
de preço, retry em corrida); override não herda expiração vencida; patch
parcial de limites não reseta os demais; domínio estrito; datas ISO com
fuso; overview sem `select("*")`, paginado com `truncated`, concorrência
limitada; export só auditado, parcial recusado; uso com erro visível e
mês em America/Sao_Paulo; checkout traduz `tenant_limit_exceeded`;
anti-duplo-envio e validações no painel. Testes novos: UI do SaasPanel,
schemas, auditoria de authz/paridade seed×core, contrato 0032.

## Testes executados (resultados reais)

- `tsc --noEmit` exit 0; eslint nos arquivos tocados limpo; `vite build` OK.
- Suíte completa: 88 arquivos, **1242/1242** (antes das correções finais
  de coordenação; reexecutada na entrega).
- Descartável: inventário 108 tabelas RLS, probe 90 checks (acima),
  probe2 e smoke de limites/guards/idempotência.

## Falhas restantes / dependências (obrigatórias antes de 2º tenant)

1. Isolamento de domínio completo (Etapas 1–3): `store_id` NOT NULL,
   RBAC/funcionários/entrega/CRM/busca/fidelidade por loja, queries/
   cache/SW/SEO por tenant, FKs compostas e unicidades por loja
   (slug produto/categoria), storage com prefixo por loja.
2. Revogar `platform_admin` do proprietário Matos antes de segundo
   tenant (hoje acesso total igual por decisão single-store 0028).
3. Criação de tenant e checklist/limite não-atômicos (RPC transacional).
4. Support grant sem acesso efetivo ao domínio (fail-closed) e sem
   consentimento do dono; domínio nunca verifica DNS/TLS pela API.
5. Billing do SaaS: preço NULL, sem provedor/duração de trial —
   decisão comercial. Webhook de pagamento sem escopo por loja.
6. Backup/restore provado, jobs por tenant, aparelho real.

Até lá: loja única, outro mercado = cópia em deploy/banco próprios.
