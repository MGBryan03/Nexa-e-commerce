# Fase 35 — PWA instalável (Nexxa white-label)

## Entregue

- **Manifest dinâmico** `/manifest.webmanifest` gerado no servidor da marca
  da loja (`VITE_STORE_*`): nome, nome curto, descrição, `standalone`,
  portrait, cores, atalhos (listas/favoritos/pedidos) e ícones
  96/144/192/384/512 + maskable 512. Ícones PNG gerados no servidor
  (`/icons/icon-<tam>.png`, `src/lib/pwa-icon.ts`) na cor da loja — sem
  binário no repo; apple-touch-icon 180 e metas mobile no `__root`.
- **Instalação**: banner discreto (snooze 14 dias, some em standalone),
  prompt nativo quando o navegador oferece (`beforeinstallprompt`) e
  instruções manuais por plataforma (iOS Safari/Android Chrome/desktop)
  quando não oferece. Nunca bloqueia a compra.
- **Service worker** `public/sw.js` (só produção), versão `nexxa-pwa-v1`:
  precache de offline/manifest/ícones; `/assets/*` cache-first (hash do
  build), demais estáticos/fontes/imagens públicas stale-while-revalidate,
  navegação pública network-first com fallback cache→`offline.html`.
  **Nunca cacheia**: método ≠ GET, header Authorization, `/admin`,
  `/conta`, `/carrinho`, `/meus-pedidos`, `/entregador`, `/lista/*`,
  `/_serverFn`, `/api`, URL com token, nem qualquer origem externa que não
  seja imagem pública (Supabase/financeiro/endereço/pedido fora). Ativação
  apaga caches de versões antigas.
- **Offline**: listas/despensa/carrinho locais seguem no aparelho; banner
  rotula desatualização com último momento online; **não finaliza pedido,
  não confirma pagamento e não garante estoque offline** (checkout exige
  rede e revalidação do servidor, como sempre).
- **Atualização**: nova versão só troca com confirmação do cliente
  (SKIP_WAITING + reload), sem interromper checkout nem apagar dados
  locais; preço velho não persiste porque navegação é network-first.
- **Logout** limpa cache de páginas e chaves privadas locais; listas/
  despensa do visitante (do aparelho) permanecem.
- **Push**: inscrição voluntária em Minha conta (tópicos pedidos/entregas/
  ofertas autorizadas), dispositivos listados/removíveis, tabela
  `push_subscriptions` (migration `0026`, RLS dono, anon sem grant),
  handlers push/notificationclick no SW. **Sem `VITE_VAPID_PUBLIC_KEY` +
  chave privada em secrets do servidor, o envio está DESATIVADO** e a tela
  diz isso — nenhuma notificação simulada, permissão só pedida no clique
  de ativar. Ofertas só para quem marcou o tópico (consentimento CRM da
  Fase 33 continua valendo para campanha).
- Mobile: `viewport-fit=cover`, safe-area no banner/nav, standalone.

## Validação

- Testes puros de manifest/cache/instruções/stale/push/ícone
  (`pwa-core.test.ts`) e contrato SW×core+migration
  (`fase35-contract.test.ts`).
- Migration `0026` provada em Postgres descartável (PGlite, reaplicação
  idempotente, RLS dono=1/outro=0) e aplicada em `gslydyfzyzukxkpjzhxx`
  com smoke (210 produtos, 0 inscrições, RLS ligada).
- **Não validado em aparelho real** Android/iOS nesta fase: instalação,
  offline e push em dispositivo físico ficam para homologação com o
  aparelho do lojista/cliente; nada aqui afirma compatibilidade não
  testada. iOS exige instalar na Tela de Início para push (16.4+).
- Para ativar push: gerar par VAPID, pública em `VITE_VAPID_PUBLIC_KEY`
  (build), privada só em secrets do servidor, implementar envio
  server-side respeitando tópicos/consentimento e homologar.
