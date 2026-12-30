# Auditoria final — homologação e preparação para produção (30/12/2026)

Auditoria independente sobre `cdd36df`, com correções aplicadas na
migration `0034` (aplicada no projeto Supabase do Mercado Matos após
prova descartável) e no código. Nenhuma cobrança real foi gerada, nenhum
dado comercial de produção foi alterado (smoke: 210 produtos ativos e
0 pedidos antes/depois), NexaPDV oficial não foi tocado.

## Veredito: REPROVADO PARA PRODUÇÃO (hoje)

O núcleo transacional está sólido e os três fluxos operacionais mortos
encontrados foram corrigidos, mas publicar hoje exporia a loja a riscos
que código sozinho não resolve: **contas totais com senha transitória e
MFA não exigido, backup/restore sem evidência, sem domínio/hosting/
HTTPS definidos, estoque dos 210 produtos desconhecido e regras de
entrega ainda não confirmadas pelo estabelecimento**. Fechado o
checklist do proprietário abaixo, o caminho é piloto presencial
(APROVADO COM RESTRIÇÕES), sem pagamento online/ERP/push até cada
provedor ser contratado e homologado.

## Método e evidências executadas

- Fluxos: 33 arquivos vitest (623 testes) + leitura de server
  functions/UI/RPCs. Não há E2E de painel — foi assim que três fluxos
  mortos passaram nos testes verdes; a correção ganhou teste de UI do
  painel (`orders-panel.test.tsx`).
- Concorrência/falhas: replay descartável PGlite das migrations
  `0000`–`0034` (35/35, reaplicação idempotente) e 33 + 25 cenários
  executados (último item, 10 compradores/estoque 3, último horário,
  idempotência, cancelamento, webhook duplicado/fora de ordem, fila
  ERP). **Limitação honesta:** PGlite é conexão única — concorrência
  multi-conexão real (espera em lock, deadlock, throughput) não foi
  executada; a proteção é provada por locks/constraints nas definições
  (ordem canônica de `FOR UPDATE`, advisory locks, uniques). Antes de
  clientes simultâneos de verdade, repetir em Postgres multi-conexão.
- Segurança: greps de segredo em código/histórico/bundle (nenhum
  `sb_secret`/JWT/chave privada; só publishable), 107 testes de
  segurança/RBAC/checkout, inventário RLS/grants (108 tabelas com RLS,
  0 `SECURITY DEFINER` sem `search_path` — reconferido no banco real
  pós-`0034`).
- Suíte completa, `tsc`, ESLint e build: ver seção Testes.

## Problemas corrigidos nesta auditoria (migration `0034` + código)

### Críticos (fluxo morto)

1. **Substituição travava em `approved`** e `remove_item` era
   impossível; aplicada não ajustava dinheiro nem estoque. Agora o
   painel tem Aplicar/Remover por preferência, e a RPC ajusta
   subtotal/total pelo diff aprovado e movimenta estoque (devolve
   original, baixa substituto, unknown não inventa físico) na mesma
   transação, com chaves idempotentes.
2. **Item por peso nunca passava da conferência** (RPC de peso real
   sem chamador na UI). Painel registra gramas reais sem aprovar pelo
   cliente (diff ≠ 0 aguarda aprovação do cliente, tolerância zero);
   RPC ganhou gate de status/pagamento e ajuste de estoque por delta.
3. **Pagamento presencial sem confirmação na UI** (financeiro/BI
   "recebido" nunca registrava; reembolso inalcançável). Detalhe do
   pedido ganhou Confirmar recebimento (método do pedido, recebido/
   troco); total R$ 0,00 aceito como pago; método precisa estar
   habilitado na config; cancelado/reembolsado bloqueados.

### Altos/médios

- Solicitação de cancelamento do cliente agora aparece no detalhe com
  aprovar/recusar; pedido pago avisa que exige reembolso.
- Entrega não finaliza mais pelo painel sem atribuição/prova
  (transições `out_for_delivery`/`delivered` só via Logística;
  retirada no balcão mantida).
- Webhook rejeitado transitório (`unknown_charge`, assinatura,
  valor) não envenena mais o `event_id`: replay válido reprocessa.
- Fila ERP: `ack`/`fail` com fencing de worker/lease (stale =
  duplicate sem efeito); chave `order.status_changed` usa
  `ops_version` (sem colisão no mesmo segundo).
- Retry de pedido guest após falha de rede rotaciona e emite o token
  de acompanhamento (antes o cliente nunca o recebia).
- Retry de transição admin já aplicada retorna duplicate, não
  conflito de versão.
- Retirada não depende mais de zona de entrega ativa nem consome
  capacidade de entrega.
- `stock_tracking` normaliza em UPDATE inconsistente (fim do beco
  "servidor exige confirmação, UI não mostra checkbox").
- Reembolso confirmado reverte fidelidade proporcionalmente.
- `price_changed`: checkout mostra `expected → current` linha a linha
  e atualiza totais antes de reconfirmar.
- Vitrine de promoções respeita janela completa/audiência/limites
  (badge não promete desconto inelegível); cupom conta por query
  agregada exata (fim do `limit(10000)`).
- Login aceita senha antiga curta (`minLength` só no cadastro);
  mensagem de cadastro conforme sessão.
- Carrinho pós-pedido preserva indisponíveis prometidos; recompra e
  demais fluxos contam só o que entrou (sem toast falso); busca com
  erro mostra falha+retry (não "0 resultados"); endereço principal
  confere linhas afetadas e restaura em falha.
- `.env` removido do índice git (só tinha publishable; arquivo tracked
  era armadilha para segredo futuro).
- `/healthz` testa o banco (timeout/cache, 200/503 sem detalhe);
  `redactForLog` aplicado aos logs de erro das server functions;
  rate-limit na busca pública.

## Avaliação por módulo

| Módulo                                         | Situação           | Evidência / pendência                                                                                                              |
| ---------------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| Cadastro/login/recuperação                     | OK c/ restrição    | MFA existe, não é exigido (AAL2 pendente); config do painel Supabase Auth não conferida/versionada                                 |
| Busca/catálogo/produto                         | OK                 | SSR paginado, erro ≠ vazio; ~201/210 produtos sem foto real                                                                        |
| Carrinho/promoções/cupom                       | OK                 | Cálculo servidor, locks, limites atômicos; `/ofertas` só enxerga `old_price`                                                       |
| Estoque                                        | OK c/ restrição    | Último item provado descartável; saldo real desconhecido nos 210 (política `confirm`)                                              |
| Checkout/entrega/retirada                      | OK c/ restrição    | Idempotência+fingerprint; regras de entrega do seed a confirmar pelo dono                                                          |
| Pagamento presencial                           | OK (corrigido)     | Confirmação/reembolso na UI; online desativado sem provedor                                                                        |
| Pedido/separação/substituição/peso/conferência | OK (corrigido)     | Fluxos destravados; aprovação de peso é do cliente                                                                                 |
| Entrega/finalização                            | OK c/ restrição    | Prova/atribuição via Logística; aparelho real não homologado                                                                       |
| Cancelamento/reembolso/fidelidade/recompra     | OK (corrigido)     | Estoque/cupom/pontos revertem 1×; recompra a preço atual                                                                           |
| Admin/RBAC/BI                                  | OK c/ restrição    | Permissão servidor+RLS; RBAC de banco ainda gradual (legado = total)                                                               |
| Segurança/RLS/Storage                          | Forte              | Grants mínimos pós-`0033`; sessão em localStorage + CSP `unsafe-inline` é evolução pendente; token guest ainda vai na query string |
| Infra/deploy                                   | **Bloqueado**      | Sem hosting/domínio/HTTPS/CI definidos; Nitro beta; sem monitor com alerta                                                         |
| Backup/recuperação                             | **Bloqueado**      | Sem evidência de backup automático nem restore provado                                                                             |
| ERP/PDV, push, IA, e-mail/WhatsApp             | Desativado honesto | Contratos/fila prontos; sem despachante ERP nem endpoint webhook no app — não configurar conexão sem worker+alerta                 |
| SaaS multi-empresa                             | Não ativado        | Isolamento Etapas 1–3 pendente; 2ª empresa neste banco misturaria dados                                                            |
| LGPD/jurídico                                  | Parcial            | Mecanismo técnico pronto; política/termos são rascunho p/ validação jurídica                                                       |

## Riscos residuais

- Senha vazada de conta total = loja inteira até trocar senhas +
  enrolar MFA + exigir AAL2.
- Sem backup provado, perda/corrupção do banco não tem recuperação
  demonstrada.
- Concorrência multi-conexão, aparelho real (PWA/push/impressão) e
  dependências (`bun audit` 403, `npm audit` sem lock) não validados.
- `duplicate_booking` (mesmo telefone+faixa bloqueia 2º pedido) e
  mínimo de recompensa da fidelidade aguardam decisão do proprietário.

## Checklist de liberação — proprietário (antes do piloto)

1. [ ] Trocar as senhas transitórias das duas contas totais e ativar
       MFA nas duas (depois o técnico exige AAL2 no servidor).
2. [ ] Definir domínio + hosting/HTTPS e `VITE_SITE_URL`.
3. [ ] Backup automático contratado + restore provado com evidência;
       monitor de uptime sobre `/healthz` com alerta testado.
4. [ ] Informar estoque real (ou aceitar operar com "estoque a
       confirmar" item a item) e conferir preços dos 210 produtos.
5. [ ] Confirmar regiões/taxas/horários/capacidade/pedido mínimo de
       entrega e feriados (hoje vale o seed demonstrativo se o banco
       não foi ajustado).
6. [ ] Fotos reais/autorizadas dos produtos; endereço, telefone,
       e-mail, horário e CNPJ/razão social para o site.
7. [ ] Cadastrar funcionários/cargos reais; revisar quem tem acesso
       total.
8. [ ] Validação jurídica: política de privacidade, termos,
       encarregado/canal do titular, retenção fiscal.
9. [ ] Homologar em aparelho real: instalação PWA, checkout completo
       de teste, separação, entrega com código, cancelamento e
       reembolso presencial.
10. [ ] Decidir (sem pressa, um a um): provedor de pagamento online,
        ERP/PDV, e-mail/WhatsApp Business, push VAPID, IA.

## Testes

Após as correções: suíte completa **1291/1291** (92 arquivos),
`tsc --noEmit` limpo, ESLint dos arquivos alterados 0 erros
(18 warnings pré-existentes de fast-refresh/hooks), build de
produção OK. Migration `0034` provada em PGlite
descartável (35/35 + idempotência + 25 cenários) e aplicada no projeto
do Mercado Matos com smoke (210 produtos, 0 pedidos, 0 definers sem
`search_path`, assinatura nova do `ack` presente).
