# Correções pré-lançamento — migration 0035 (30/12/2026)

Ordem: arrumar tudo que precisa de atenção, sem inventar dado comercial,
sem publicar, sem ativar cobrança/integração e sem travar contas.

## Feito e provado

- **PWA/UX**: páginas pessoais (favoritos/listas/despensa) fora do cache,
  cache `nexxa-pwa-v2`, waiting worker, ARIA e alvos de 44px; promessas
  não confirmadas removidas da home/sobre; foco 3px; tabs acessíveis.
- **Auth/MFA**: desafio pós-login quando há fator verificado, alterar
  senha logado, enrollment robusto, banner de troca de senha. AAL2 no
  servidor e no banco em modo `report` (não trava ninguém); `enforce`
  só depois das duas contas totais trocarem senha e enrolarem MFA.
- **Migration 0035 aplicada** no projeto do Mercado Matos após cadeia
  descartável `0000–0035` + rerun idempotente + checks sintéticos
  (carimbo de loja, fence contra outra loja). Smoke real: 210 produtos,
  0 pedidos, métodos presenciais 3 habilitados/online 0, payment configs
  sem `store_id` NULL, 19 triggers de carimbo, 2 flags de troca de
  senha, checklist de lançamento com 11 itens (2 bloqueados).
- **SaaS Etapa 1a**: backfill/carimbo/fence de loja única e escopo
  eq-ou-NULL em catálogo/promo/checkout/pagamento. Multi-empresa segue
  **não ativada**; criação de tenant barrada por padrão.
- **Operação preparada**: endpoint de cron de recorrência autenticado
  (agendador externo não configurado; `pg_cron` ausente), CI com
  tsc/lint/test/build e audit rotulado, scripts de backup/restore
  seguros versionados (nenhum backup real executado/declarado).

## Bloqueado — depende de Miguel/Matos/fornecedor

Checklist vivo em `launch_readiness_items` (banco) e no roadmap:
trocar senhas transitórias + MFA nas duas contas totais (depois ligar
`enforce`); domínio/hosting/HTTPS/`VITE_SITE_URL`; backup automático
com restore provado e monitor com alerta testado; estoque/preços reais
ou aceite do "estoque a confirmar"; confirmar entrega (regiões/taxas/
horários/capacidade); fotos reais (201/210 sem imagem), contatos/CNPJ;
funcionários/cargos reais; validação jurídica LGPD; homologação em
aparelho real; decidir provedores (pagamento online, ERP, e-mail/
WhatsApp, push, IA) um a um. `bun audit` segue 403 no registry —
vulnerabilidade nem confirmada nem descartada; CI tenta no runner.

## Veredito

Continua **reprovado para produção hoje** pelos itens bloqueados acima,
não por defeito técnico conhecido sem correção. Fechado o checklist, o
caminho é piloto presencial com restrições.
