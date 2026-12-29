# Fase 18 — Central de mídia e gerenciamento profissional de imagens

Contrato da Fase 18 do Nexxa e-commerce (white label, ex-Mercado Matos).
Item só é "pronto" com prova registrada (ambiente, data, evidência).

## O que foi entregue no código

- **Aba Mídia no admin** (`src/components/admin/MediaCenter.tsx`): upload
  individual e em massa com arrastar-e-soltar, fila por arquivo com estado
  real (validando → processando → enviando → registrado/erro), sem
  percentual estimado; busca por nome/produto/SKU/EAN; grade com filtro
  todas/em uso/sem vínculo; detalhe com alt text editável, vínculos,
  principal/secundária, ordem (subir/descer), desvincular com confirmação;
  substituir mantendo vínculos; girar 90° e recorte quadrado antes de subir;
  lista de produtos sem fotografia; associação em massa com prévia.
- **Processamento no cliente** (`src/lib/media-process.ts`): valida os bytes,
  decodifica, gera WebP principal (≤1200px) e miniatura (≤320px)
  preservando proporção e sem ampliar. Sem canvas/WebP, erro claro — nada
  é simulado. GIF animado vira o primeiro quadro.
- **Validação real** (`src/lib/media-core.ts`): magic bytes
  (JPEG/PNG/WebP/GIF/AVIF), dimensões lidas do cabeçalho, limite de 8 MB e
  6000px, extensão e MIME têm de concordar com o conteúdo (arquivo
  renomeado é rejeitado), SVG e executáveis rejeitados.
- **Associação em massa por SKU/EAN** (também slug/id/nome): prévia do
  servidor, só par inequívoco nos dois sentidos é aplicado no confirmar
  (o servidor recalcula, pares não vêm do cliente); ambíguos ficam para
  revisão manual item a item.
- **ProductImage oficial sem imagem aleatória**: LoremFlickr removido por
  completo. Só foto cadastrada da loja; ausente ou quebrada mostra a imagem
  neutra de indisponível. Nunca foto de outra marca/produto.
- **Servidor** (`src/lib/media.functions.ts`, Zod strict, admin via
  `has_role`): listar/registrar/alt/vincular/desvincular/reordenar/excluir,
  produtos sem foto, associação em massa preview/confirm. Vincular a
  produto sincroniza a galeria `products.images` (máx. 5, principal na
  frente); categoria/banner/receita são vínculo genérico em `media_links`.

## Migration 0009 (escrita, NÃO aplicada)

`drizzle/migrations/0009_fase18_media_center.sql`:

- `media_assets` (metadados, variantes, alt) e `media_links`
  (produto/categoria/banner/receita, papel, ordem, um principal por
  entidade). Metadados só admin (RLS); links com leitura pública.
- Bucket `product-images`: público para leitura, 8 MB, só MIME raster
  (sem SVG). Policies de storage recriadas: leitura pública; upload/update
  só admin com extensão permitida; delete só admin. As 8 policies antigas
  permissivas (0002/0005/0006) são removidas — com OR entre policies, a
  restrição nova seria contornável.
- Exclusão de mídia em uso bloqueada em três camadas: UI, servidor
  (detalha onde está em uso) e trigger no banco (`media_in_use`), cobrindo
  links, galeria do produto (URL pública ou assinada), variação e logo.

**Aplicação**: só em ambiente explicitamente identificado, após backup com
restore provado e homologação; produção exige autorização separada — mesma
regra da `0008`. Até aplicar, a aba Mídia mostra a limitação com o erro
real e não simula upload; a vitrine segue nas fotos já cadastradas.

## Limitações conhecidas

- Grade carrega até 200 mídias (sem paginação na UI).
- Banner/receita: vínculo por slug livre; não há tabela dessas entidades.
- Alt text e path são admin-only; a vitrine continua lendo
  `products.images` até uma view/RPC pública ser decidida.
- Fluxo upload → registro → vínculo → vitrine ainda não provado contra
  bucket/banco reais (depende da aplicação da 0009 em homologação).
