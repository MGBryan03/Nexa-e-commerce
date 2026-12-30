# Fases 26–29 — Painel do proprietário, editor visual, cadastro rápido e BI comercial

Auditoria comercial (PDF, fases 26–29) sobre a base das fases 24–25 e da
migration `0037`. Loja única Mercado Matos (vermelho/logo oficiais) — nada
aqui ativa cobrança, integração ou SaaS, e nada foi publicado/aplicado em
ambiente real por este pacote.

## Migration 0038 (nova, aditiva, NÃO aplicada)

`drizzle/migrations/0038_fases26_29_painel_editor_precos.sql`, provada em
PGlite descartável (`node scripts/test-fases26-29-0038.mjs`, cadeia completa

- reaplicação idempotente). Aplicar só pelo coordenador, depois da 0037,
  com autorização separada e backup/restore provado. Conteúdo:

* `admin_dashboard_preferences` + RPCs `get/save_dashboard_preferences`
  (ordem/ocultos/metas dia/mês por usuário, `dashboard.view`).
* `storefront_editor_versions` + RPCs `storefront_editor_list/save/restore`
  (`settings.view`/`settings.edit`) e `storefront_published_config`
  (pública: só publicada ou agendada vencida; rascunho nunca vaza).
  Restaurar publica cópia como versão nova — histórico nunca é apagado.
* `product_price_history` + triggers em `products`/`product_variants` e
  RPC `product_price_history_list` (`products.view`). Histórico começa na
  aplicação da migration; nenhum reajuste anterior é inventado.

Sem a 0038: indicadores/metas/editor funcionam com cópia local rotulada
neste navegador, publicar/agendar/restaurar e histórico de preços mostram
erro honesto, e a vitrine segue no padrão Mercado Matos.

## Fase 26 — Painel do proprietário

- Indicadores clicáveis com drilldown por módulo+foco (`?modulo=&foco=`):
  pedidos atrasados, estoque crítico (reposição), sem foto (mídia), preço
  inválido (fila de qualidade), pagamentos pendentes (conciliação),
  clientes inativos 60+ dias e carrinhos abandonados (CRM/segmentos),
  entregas pendentes (logística), divergências (inventário) e falhas de
  integração (sincronização). Painéis de destino abrem já filtrados onde
  o filtro existe (pedidos atrasados, estoque baixo, conciliação,
  segmentos, qualidade).
- Contagens reais em `getOwnerIndicatorCounts`; fonte ausente (sem
  registros de pagamento, integração não conectada) é "Indisponível",
  nunca zero. Carrinho abandonado mostra quantos têm consentimento —
  recuperação só autorizada.
- Escolher/arrastar/reordenar indicadores (drag + subir/descer acessível),
  ocultar, metas dia/mês sobre faturamento confirmado, comparação com
  período anterior e mês anterior, abertura/fechamento e alertas por
  prioridade — núcleo puro em `src/lib/fase26-29-core.ts`.

## Fase 27 — Editor visual da loja

Em Configurações: seções arrastáveis com visibilidade/título,
departamentos (ordem/ocultar), produtos em destaque, banners, cores,
logo, menus, aviso, rodapé e campanhas sazonais (Natal, Ano-Novo, Páscoa,
Festa Junina, Black Friday, Dia das Mães, fim de semana), prévia
celular/computador, rascunho/agendamento/publicação, histórico e
restauração. Configuração normalizada e segura (links internos/https,
cores hex, tetos) em `normalizeStorefrontConfig`; sem versão publicada a
vitrine usa o padrão Matos. A home consome ordem/visibilidade/títulos,
departamentos, destaques escolhidos e banners; cabeçalho consome
aviso/logo/menu; rodapé consome texto/links/logo; cores publicadas valem
no tema claro (escuro mantém o vermelho acessível quando o padrão está
vigente).

## Fase 28 — Cadastro rápido

Em Produtos, acima da fila de qualidade: essencial na primeira tela
(nome, código de barras, preço, departamento, unidade, estoque inicial,
foto + marca exigida pelo cadastro atual), avançado no formulário
completo existente. Código de barras por câmera (`BarcodeDetector`
quando o navegador oferece; sem ele, aviso honesto), leitor USB
(digita + Enter) e validação de dígito verificador GTIN. Foto direta da
câmera (`capture`), rascunho automático local, duplicação para o
rascunho (sem EAN/estoque), cadastro sequencial, tabela de edição rápida
de preços, histórico de preços (0038), duplicidade por EAN/SKU/nome e
lista de cadastros incompletos com atalho para o avançado.

## Fase 29 — Inteligência comercial

Em Relatórios, abaixo do BI existente: mais rentáveis, menor margem,
parados, curva ABC (80/95), demanda de busca da 0037 (mais pesquisados,
sem resultado, pesquisados e indisponíveis; legado `search_terms`
separado), horários de maior movimento, regiões/bairros pela zona de
entrega registrada, clientes que mais compram, recompra, abandono de
checkout (carrinhos reais + consentimento), tempos médios de
separação/entrega pelos carimbos registrados, cancelamentos por motivo
(sem motivo = explícito), sugestão de reposição pela venda média real ×
7 dias de cobertura (estoque desconhecido fora) e físico × digital só
com integração real — sem integração, indisponível e nenhum número
físico é estimado. Nenhuma correlação é apresentada como causa.
