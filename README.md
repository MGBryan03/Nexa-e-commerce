# Mercado Matos — e-commerce

Site/catálogo de compras online de **um único mercado: Mercado Matos**,
com identidade visual vermelha (`#e00202`) e logo/nome Matos em tudo
(vitrine, admin, PWA, SEO e mensagens). **Não é white-label nem SaaS
multi-empresa operante** — decisão de 29/12/2026 em
[`docs/AJUSTE-MERCADO-MATOS-LOJA-UNICA.md`](docs/AJUSTE-MERCADO-MATOS-LOJA-UNICA.md).
Vender outro e-commerce = copiar este código e adaptar nome, logo,
cores, contatos e banco no deploy do outro mercado.

- Acessos totais e iguais: Miguel (desenvolvedor) e Mercado Matos
  (proprietário/super admin), migration `0028`.
- Catálogo real: 210 produtos ativos migrados e conferidos; estoque
  desconhecido com política `confirm` (checkout exige confirmação
  explícita de "estoque a confirmar").
- Migrations `0000`–`0034` aplicadas no projeto Supabase do mercado
  (nunca no Supabase oficial do NexaPDV, produto separado); `main` em
  `e7c7132` na auditoria final. A migration `0035` aplicada (rollout MFA/senha em
  `report`, checklist de lançamento, SaaS Etapa 1a) está **escrita e não
  aplicada** — aplicação só com autorização separada + backup.
- Estrutura SaaS da Fase 39 existe (planos/superadmin/onboarding), mas
  a operação multi-empresa **não está ativada** — ver
  [`docs/AUDITORIA-FASE39-POS-IMPLEMENTACAO.md`](docs/AUDITORIA-FASE39-POS-IMPLEMENTACAO.md).

## Estado: implementado × ativado

Implementado: vitrine/busca/catálogo paginado, produto por slug,
receitas, carrinho e checkout em etapas (convidado e conta), pedidos e
separação, logística/entregador, estoque/reservas/inventário,
promoções/cupons, pagamento **presencial** controlado pelo painel,
favoritos/listas, Minha Despensa, fidelidade/recorrência por proposta,
CRM/atendimento, assistente de compras **determinístico**, PWA
instalável, BI/relatórios, SEO/acessibilidade, RBAC, hardening/LGPD.

Não ativado (estrutura pronta, sem provedor/homologação): pagamento
online, integração ERP/PDV, provedor de IA, envio push (sem VAPID),
e-mail/WhatsApp Business, disparo automático de recorrência
(`pg_cron` ausente; endpoint autenticado `POST /api/cron/recorrencia`
pronto, agendador externo **não configurado**), SaaS multi-empresa
(criação de tenant barrada salvo `SAAS_TENANT_CREATION_ENABLED=true`). Publicação/hosting e domínio
final ainda não definidos. Pendências obrigatórias antes de publicar
(senhas/MFA, backup com restore provado, jurídico, aparelho real) em
[`docs/MANUTENCAO-E-OPERACAO.md`](docs/MANUTENCAO-E-OPERACAO.md).

## Documentação

Comece por [`docs/README.md`](docs/README.md):

- [`docs/ARQUITETURA.md`](docs/ARQUITETURA.md) — técnica completa
  (arquitetura, rotas, banco, RPCs, RLS, regras, env, diagramas).
- [`docs/MANUAIS-OPERACIONAIS.md`](docs/MANUAIS-OPERACIONAIS.md) —
  manual por perfil (proprietário, admin, estoquista, separador,
  financeiro, atendimento, entregador).
- [`docs/MANUTENCAO-E-OPERACAO.md`](docs/MANUTENCAO-E-OPERACAO.md) —
  atualização, migration, backup, incidente, reversão, checklist.
- [`roadmap.md`](roadmap.md) — estado atual + histórico por fase.
- [`AGENTS.md`](AGENTS.md) — regras obrigatórias para alterar o código.
- Contratos detalhados por fase em `docs/FASE*.md` e auditorias em
  `docs/AUDITORIA-*.md`.

## Rodar localmente

Requer Node.js e bun (ou npm). Copie `.env.example` para `.env` e
preencha com o projeto Supabase de desenvolvimento — nunca coloque
`service_role`/segredo em variável `VITE_*` nem versione `.env`.

```sh
bun install
bun run dev
```

Verificação (cite sempre o resultado real executado):

```sh
npx tsc --noEmit
bun run lint
bun run test
bun run build
```

## Stack

TanStack Start (SSR) + TanStack Router/Query, React 19, TypeScript,
Vite, Tailwind CSS 4 + Radix/shadcn, Recharts, Zod, Supabase
(Postgres/Auth/Storage/RLS). Drizzle não roda em runtime;
`drizzle/migrations/` guarda o SQL aplicado. Detalhe e versões em
`package.json` e [`docs/ARQUITETURA.md`](docs/ARQUITETURA.md).

Projeto conectado ao [Lovable](https://lovable.dev): commits na `main`
sincronizam com o editor; não reescreva histórico já publicado.
