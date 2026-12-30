# Guia de implementação e testes (23 etapas) — execução 30/12/2026

Base: `a755ec5` + migration `0036` aplicada no projeto do Mercado Matos
(`gslydyfzyzukxkpjzhxx`) após prova PGlite descartável
(`scripts/test-estoque-0036.mjs`, 33 verificações). Loja única Matos,
vermelho/logo, Miguel dev total e Matos proprietário total. Nada
publicado, nenhuma cobrança/integração ativada, nenhum dado inventado.

## Feito nesta rodada

- **01 CI**: workflow local completo (install frozen, tsc, lint, testes,
  build, audit não-bloqueante). Ressalva: o conector GitHub não escreve
  `.github/workflows/` nem binário `public/favicon.png` — Miguel copia
  manualmente se quiser CI ativo no remoto.
- **02/03 Estoque único**: `inventory_balances` é a fonte,
  `products.stock`/`product_variants.stock` são cache escrito só por
  `sync_stock_cache` (guard 0036 recusa UPDATE direto divergente).
  Edição genérica/CSV de cadastro/bulk não sobrescrevem saldo (aba
  antiga editando nome mantém 8 após venda de 2 de 10; cancelar 2×
  volta a 10 uma vez). Estoque inicial de produto/variação novos gera
  saldo + movimento de abertura. CSV de cadastro ≠ CSV de contagem;
  EAN/SKU com zero à esquerda preservados.
- **04 Restore**: `scripts/backup/restore.sh` sem supressão de falha,
  manifesto/hash obrigatórios, exit code real.
- **05 Home curta**: máx. 3 seções de produtos sem repetir SKU,
  ofertas só quando existem, departamentos como atalhos; sem loop de
  seção por categoria.
- **06 Busca paginada**: página única Anterior/posição/Próxima,
  página e tamanho (12/24) na URL/queryKey, foco e `aria-current`.
- **07 Filtros mobile**: painel inferior com seleção temporária,
  Limpar/Mostrar resultados, fechar reverte.
- **08 Cartão/quick view**: preço "de" só em oferta válida, "Estoque a
  confirmar", janela rápida de variação/peso com foco/Esc.
- **09 Carrinho**: salvar para depois na UI, troca de conta sem
  mesclar, item aguardando visível.
- **10/13–19 Operação**: simulador de CEP com a cotação oficial,
  fila com contagem/atraso/próxima ação, dashboard com pendências e
  definições de recebido, fila de qualidade do editor, simulador de
  promoções, prévia de recompra, fechamento presencial por método.
- **21 Performance**: contagem por categoria agregada em SQL com
  escopo da loja (`catalog_category_counts(uuid)`), sem teto de 10k.
- **22 Pausa da loja**: `stores.orders_paused` + mensagem bloqueiam
  pedidos novos no banco; existentes e retry idempotente intactos.

## Parcial / bloqueado (depende de decisão ou fornecedor)

- 11/12/15/16/18/20/23 já tinham base implementada nas fases
  anteriores; seguem parciais onde dependem de operação real:
  editor com rascunho/prévia versionado completo, comunicação externa,
  integração NexaPDV real (contrato/fila prontos, **não conectado**),
  segunda loja (cópia em deploy/banco próprios; SaaS multi-empresa
  não ativado).
- 19 pagamento online, 17–18 canais externos, push e IA seguem
  desativados sem provedor — nada simulado.
- 22 publicação: domínio/hosting/HTTPS, senhas definitivas + MFA,
  backup com restore provado, estoque/preços reais, entrega
  confirmada, jurídico e aparelho real continuam no checklist do
  proprietário (`docs/AUDITORIA-FINAL-HOMOLOGACAO.md`). Veredito de
  produção inalterado: **reprovado hoje** por operação, não por
  defeito técnico conhecido.

## Verificação

- PGlite 0036: 33/33 (10→8→10→10, reserva/bloqueio, pausa, >10k).
- Suíte completa, `tsc`, lint (0 erros) e build executados na rodada;
  contagens no relatório de entrega.
- Smoke real pós-0036: 210 produtos, 0 pedidos, loja não pausada.
