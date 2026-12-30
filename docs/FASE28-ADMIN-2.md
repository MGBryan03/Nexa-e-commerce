# Fase 28 — Painel Administrativo 2.0

`/admin` reorganizado sem recriar módulos: shell com menu lateral recolhível
(desktop) e drawer (mobile), deep-link `?modulo=` validado contra o registry
`src/lib/admin-modules.ts`. `admin.tsx` ficou fino (auth + shell + switch);
Produtos/Categorias extraídos mecanicamente para `ProductsPanel.tsx`.

## Módulos

Disponíveis (painel real existente): Visão geral, Pedidos, Produtos,
Departamentos e categorias, Estoque e inventário, Promoções, Entregas,
Financeiro, Central de mídia, Integrações, Configurações.
Indisponíveis, visíveis desabilitados com motivo e sem UI falsa: Clientes,
Fidelidade e recorrências, Notificações, Relatórios, Funcionários e
permissões, Logs e auditoria. Chave inválida/indisponível cai em Visão geral.

## Dashboard (dados reais)

Período Hoje/7/30 dias vs janela anterior equivalente. Venda
confirmada/faturamento = confirmed|preparing|ready_for_delivery|
out_for_delivery|delivered; pending_confirmation ainda não é venda;
cancelled nunca. Comparação sem base anterior = "sem base", nunca %
inventado. Recebido = líquido de payment_transactions paid/
partially_refunded fora de sandbox (migration 0015); sem a tabela,
`financial.available=false` e valores null — presencial entregue sem
registro não é presumido pago. Pendente = faturamento − recebido.
Entregas do dia por delivery_date; atrasadas reais; estoque crítico
0<stock<=(min_stock ?? limite), esgotado stock=0, desconhecido fora.
Alertas derivados dos dados, drilldown para o módulo de origem, export CSV.

## Configurações sem duplicar

Marca/loja somente leitura (VITE_STORE_* / tabela stores) e atalhos para a
fonte oficial de cada regra: entrega em Entregas, pagamento em Financeiro,
banners em Promoções/Mídia. Nenhuma configuração duplicada.

## Primitivas

`admin-ui.tsx` (card/vazio/erro/loading/paginação/confirmação destrutiva com
foco no Cancelar/bulk/filter) e `admin-export.ts` (CSV pt-BR com BOM, escape
e neutralização de fórmula) para padronização incremental dos painéis.

## Segurança

Sem migration nova. Server functions seguem requireSupabaseAuth +
has_role(admin) + RLS, sem service role; input do dashboard com schema
estrito. Financeiro/cliente protegidos no servidor, não só na UI.
