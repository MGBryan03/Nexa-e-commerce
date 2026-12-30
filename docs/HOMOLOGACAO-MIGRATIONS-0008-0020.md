# Homologação migrations 0008–0020 e migração de projeto (29/12/2026)

## Prova descartável (antes do ambiente real)

Postgres real via PGlite (WASM, PostgreSQL 19) com stubs Supabase só no
harness (auth.uid/role, auth.users, storage.buckets/objects, roles
anon/authenticated/service_role, extensões pg_trgm/pgcrypto/unaccent).
Cadeia 0000→0019 aplicada uma a uma: todas OK. Contagens finais:
71 tabelas públicas, 133 policies, 207 funções.
Smoke sintético rotulado: 213/213 produtos com store_id; bucket
product-images público; busca "arros"→Arroz, "coca"→Coca-Cola;
pedido do último item passa e o segundo é recusado (out_of_stock);
cupom válido desconta, inválido levanta invalid_coupon (rollback);
métodos online desativados; RBAC 9 cargos, permissão do admin true e
do cliente false; RLS do cliente vê só os pedidos dele.
Limite: PGlite é conexão única — concorrência real simultânea não foi
provada aqui; a serialização é por locks no banco (place_order).

### Defeito achado e corrigido na origem

`place_order` (0011) quebrava em runtime: `SELECT DISTINCT ... ORDER BY
coalesce(...)` — expressão do ORDER BY fora da lista do DISTINCT.
Corrigido para `ORDER BY 1, 2` (4 ocorrências na 0011). Sem a prova
descartável, o checkout quebraria na primeira compra real.

## Projeto novo (autorizado por Miguel)

Supabase antigo era do Lovable, sem acesso. Projeto novo criado por
Miguel: `gslydyfzyzukxkpjzhxx` (Nexa E-commerce). Cadeia completa
0000→0020 aplicada uma a uma via Management API, todas OK, sobre banco
vazio (0 tabelas públicas antes).

- Catálogo: base semeia 210 produtos/10 categorias; conferido contra a
  API pública do projeto antigo (210 produtos, mesmos IDs) e
  sincronizados nome/slug/imagens divergentes (9 com imagem). Preços
  já batiam. Nada inventado.
- Pedidos/usuários antigos: inacessíveis sem export do Lovable — não
  migrados. Histórico comercial antigo não existe no projeto novo.
- Migration 0020 (nova): platform_admins (superadmin Nexxa, administra
  empresas) + store_members (membro só da própria loja), funções
  is_platform_admin/is_store_member e RLS de leitura própria/plataforma.
- Contas criadas via Auth Admin (e-mail confirmado, login provado):
  administrador da plataforma (Miguel) e proprietário da loja
  Mercado Matos. Senhas transitórias definidas por Miguel, fora do
  repo/docs; trocar na publicação.
- Loja padrão renomeada para Mercado Matos (slug mercado-matos).
- .env e supabase/config.toml apontam para o projeto novo
  (publishable key pública; nenhum secret no repo).

## Fora / pendente

- SIP e pagamento online continuam desativados/não conectados.
- NexaPDV oficial não foi tocado.
- Concorrência simultânea real, upload de mídia e checkout ponta a
  ponta na UI: provar no uso/homologação com a loja.
