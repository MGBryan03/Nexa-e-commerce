# Fase 36 — BI, indicadores e relatórios comerciais

Central no módulo **Relatórios** do admin (`BiPanel` + insights da Fase 34),
agregação no servidor pela RPC `bi_report` (migration `0027`), dinheiro em
centavos inteiros, timezone da loja (fallback America/Sao_Paulo), sem PII
em nenhuma saída/exportação.

## Fórmulas (fonte: payload `definitions` da RPC)

- **Realizados**: todos os pedidos criados no período semiaberto `[from, to)`.
- **Confirmados**: status confirmed/preparing/ready_for_delivery/
  out_for_delivery/delivered. **Cancelados** fora de toda receita.
- **Bruto** = Σ subtotal dos confirmados; **descontos** = Σ discount;
  **frete** = Σ delivery_fee; **vendas líquidas** = Σ total gravado
  (bruto − descontos + frete, com `reconciliation_diff_cents` exposto).
- **Recebidos** = Σ (amount − refunded) de `payment_transactions`
  paid/partially_refunded não-sandbox por `paid_at` (caixa) + versão coorte
  rotulada. Presencial sem registro nunca é presumido recebido.
- **Ticket médio** = líquidas / confirmados (null sem confirmados).
- **Comparação**: período anterior equivalente; base zero/ausente = "sem
  base" (null), nunca percentual inventado.
- **Custo/margem**: não há snapshot de custo em `order_items`; usa custo
  atual de `product_costs`, rotulado `cost_is_historical=false`, com
  cobertura % — margem só do subconjunto com custo. **Sem lucro líquido**
  (despesas não cadastradas). Taxas/estornos/reembolsos de
  `payment_transactions`/`payment_refunds` quando existirem.
- **Estoque**: giro/cobertura sobre saldo atual (estimativa rotulada), sem
  movimento, ruptura, abaixo do mínimo, perdas/vencimentos do ledger,
  lotes vencendo/vencidos. **Logística**: atrasadas abertas, entregues com
  atraso vs fim da faixa, ocupação slots capacidade×weekdays.
- **Clientes/marketing**: ativos, recompra, frequência, cupons, fidelidade,
  recorrência, carrinho abandonado/recuperado — correlação nunca é
  apresentada como atribuição de campanha.

## Filtros, exportação, permissão

Período, departamento (slug de categories), categoria (subcategory),
produto (ID texto), status, canal (delivery/pickup — única fonte real),
região (zona/prefixo CEP). Export CSV, XLS (SpreadsheetML 2003 rotulado,
não XLSX — sem dependência nova) e PDF gerado sem lib, respeitando filtros,
sem PII, escape anti-fórmula. Acesso: admin legado ou `reports.view`
(proprietário/administrador/financeiro; gerente fora porque BI expõe
margem). Sem `store_id`, agrega todas as lojas (RBAC não é escopado por
loja — limite registrado).

## Verificação

Cadeia 0000→0027 em Postgres descartável (PGlite + stubs Supabase só no
harness): RPC vazia zerada, sem permissão = `bi_forbidden`. Aplicada em
`gslydyfzyzukxkpjzhxx`, smoke real 210 produtos/RPC presente. Concorrência
simultânea e XLSX nativo não provados — XLS é SpreadsheetML.
