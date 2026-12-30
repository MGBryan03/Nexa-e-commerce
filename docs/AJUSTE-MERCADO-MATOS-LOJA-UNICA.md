# Ajuste — Mercado Matos, loja única (29/12/2026)

Decisão do Miguel: **não é white-label**. É o site/catálogo de compras de
um único mercado. O desenho multi-empresa da Fase 17 fica superado como
modelo de produto (catálogo/peso/CSV/sync daquela fase continuam valendo).

## Identidade

- Nome **Mercado Matos** e logo oficial vermelha (`src/assets/logo-mercado-matos.png`)
  em header, footer, login, checkout, admin, manifest/PWA, SEO e mensagens
  (tudo lê de `src/config/store.ts`, padrão Mercado Matos).
- Vermelho oficial `#e00202` (amostrado da logo), escuro `#b30002`, preto fosco.
- Nexxa/white-label não aparece como marca do cliente; valores internos
  herdados (ex.: authority `nexxa`, chaves `nexxa-*`, nome do repo) ficam
  porque trocá-los quebraria dados/compatibilidade sem ganho visível.

## Acessos (migration 0028, aplicada e provada)

- `miguel2002.oliveira@outlook.com` — **desenvolvedor**, acesso total.
- `mercadomatos.adm@gmail.com` — **proprietário/super admin**, mesmos acessos.
- Ambos: `user_roles` admin, RBAC com **137/137 permissões**, `platform_admins`
  ativo e `store_members` proprietário da loja `mercado-matos`.
- Prova: cadeia 0000→0028 em Postgres descartável (0028 reaplicada, idempotente)
  e aplicação no projeto `gslydyfzyzukxkpjzhxx` com smoke — 210 produtos
  antes/depois, loja `mercado-matos`/`#e00202`, permissões iguais.
  Login das duas contas já provado na criação; senhas transitórias devem ser
  trocadas na publicação (não ficam em repo/docs).

## Estrutura interna

`stores`/`store_id`/`platform_admins`/`store_members` permanecem (sem apagar
dados nem migrations), mas sem UI de várias empresas. A 0028 também renomeia
a loja herdada (`nexxa-ecommerce` → `mercado-matos`) numa cópia nova.

## Vender outro e-commerce

Copiar o código e adaptar no deploy/banco do outro mercado: `VITE_STORE_*`
(nome, slug, logo, cores, contatos), logo em `src/assets/`, projeto Supabase
próprio e migrations desde o início. Nada de tenant compartilhado.
