# Mercado Matos — manuais operacionais por perfil

> Só descreve funcionalidade implementada no código atual (commit
> `101a57c`). Recurso desativado (pagamento online, push, e-mail/
> WhatsApp Business, IA, ERP) aparece como desativado — não prometa ao
> cliente o que a tela diz que não está ativo. Permissão real é a matriz
> RBAC (`src/lib/rbac-core.ts`) imposta no servidor/banco; esconder
> botão não é autorização. Acesso: `/admin` (equipe) e `/entregador`.

## Regras para todos os perfis

- Nunca compartilhe sua senha; cada funcionário usa a própria conta.
  Convite de funcionário é por link de uso único para o e-mail dele.
- Preço, estoque e total são sempre os do sistema no momento da ação;
  não combine valor por fora sem registrar no pedido.
- Nota interna nunca aparece para o cliente; mensagem ao cliente vai
  pelo chamado/atendimento ou WhatsApp da loja.
- Se a tela mostrar erro de permissão, não tente contornar: peça ao
  proprietário/administrador. Erro honesto é o comportamento esperado
  quando o cargo não alcança a ação ou o recurso está desativado.
- Dado de cliente (telefone, endereço, histórico) só para atender o
  pedido/chamado. Sem exportar lista de clientes sem permissão e motivo.

## Proprietário (e desenvolvedor, mesmo acesso total)

Cargo `proprietario`: todas as permissões, inclusive conceder cargos.
É o único que concede `employees.administer` e exclui funcionários.

Operações:

- **Visão geral e Relatórios (BI)**: faturamento, descontos, ticket,
  vendas por produto/categoria/horário, comparação de período, estoque,
  logística, clientes, cupons/fidelidade. Margem/custo só aparece com
  `costs.view` (proprietário tem). Exportar CSV/XLS/PDF respeitando
  filtros, sem dado pessoal indiscriminado.
- **Funcionários e permissões**: convidar, ativar/desativar/revogar,
  trocar cargo, permissões personalizadas (nunca acima das suas),
  ver auditoria. Revogar remove também admin legado/plataforma/loja.
  Último proprietário ativo não pode ser removido.
- **Configurações**: identidade/contato da loja, entrega (taxa, mínimo,
  frete grátis, slots, zonas de CEP, fechamentos), métodos de pagamento
  presenciais habilitados, fidelidade, retenção de dados. Cada regra
  mora no seu módulo oficial; Configurações aponta para a fonte.
- **Financeiro**: confirmar pagamento presencial, aprovar recusa/
  reembolso, conciliação com registros reais. Pagamento online segue
  desativado até contratar provedor.
- **SaaS (superadmin)**: estrutura de planos/tenants/onboarding/suporte
  auditável. Operação multi-empresa **não ativada**: não cadastre outro
  mercado esperando isolamento — hoje outro mercado é cópia separada.
- **Decisões que só o proprietário toma**: preço de plano/assinatura
  (nenhum inventado), ativar pagamento online/ERP/IA/push, publicar,
  aprovar migration em produção, política de estoque desconhecido.

Checklist de publicação (pendente): trocar senhas transitórias das duas
contas totais, ativar MFA nas duas, domínio final, backup com restore
provado, validação jurídica de termos/privacidade.

## Administrador

Cargo `administrador`: quase tudo, **menos** conceder cargos/permissões
(`employees.administer`) e excluir funcionários. Não se eleva a
proprietário.

- Opera todos os módulos do painel: produtos/categorias, estoque,
  pedidos, entregas, promoções, mídia, clientes/atendimento,
  notificações, relatórios (com custo), financeiro e integrações
  (configuração; conexão real depende de provedor/homologação).
- Aprova pagamento/reembolso e substituição com diferença de preço.
- Vê logs/auditoria. Para conceder acesso a funcionário novo, pede ao
  proprietário.

## Gerente (referência rápida)

Operação completa da loja **sem custos/margem** e sem aprovar
pagamento/reembolso. Vê relatórios sem a parte de custo. Não exclui
nem administra funcionários.

## Estoquista

Cargo `estoquista`: vê produtos e estoque; a escrita de estoque segue a
permissão concedida no painel (matriz padrão é leitura — se precisar
lançar movimento, o proprietário amplia a permissão).

- **Estoque**: saldo físico/reservado/bloqueado/disponível, lotes e
  validade, produtos sem movimentação/ruptura/estoque mínimo.
- **Movimentos** (com permissão de edição): entrada, ajuste, perda,
  bloqueio — sempre com motivo; vira lançamento no livro de estoque.
  Nunca "corrigir" saldo sem movimento.
- **Inventário**: contagem e divergência registrada; importação CSV de
  estoque quando habilitada.
- **Reserva**: só equipe, com prazo curto (até 30 min). Cliente não
  trava estoque.
- Estoque desconhecido (sem saldo informado) não é zero: não invente
  quantidade. Informe o saldo real para sair do "estoque a confirmar".

## Separador

Cargo `separador`: vê produtos/estoque e opera pedidos (ver/editar).

- **Fila de pedidos** (`/admin` → Pedidos): pegar pedido confirmado,
  separar item a item marcando o conferido (picking).
- **Faltou item**: abrir substituição seguindo a preferência que o
  cliente escolheu no checkout. Se for "falar comigo", aguardar a
  decisão registrada do cliente; diferença de preço precisa de
  aprovação financeira — nunca trocar e mudar o total em silêncio.
- **Peso**: item por peso é pesado na separação; diferença para a
  estimativa exige aprovação do cliente antes de despachar.
- **Conferido** só fecha com separação completa, sem substituição
  aberta nem peso pendente. Conflito de versão (outra pessoa mexeu no
  pedido) = recarregar a tela, nunca forçar.
- Pedido entregue/saiu para entrega não cancela pela separação;
  cancelamento segue o fluxo do pedido (estoque/cupom voltam uma vez).

## Financeiro

Cargo `financeiro`: dashboard, preços, pedidos (leitura/exportação),
clientes (leitura/exportação), custos, pagamentos e reembolsos com
aprovação, relatórios.

- **Pagamentos**: confirmar recebimento presencial (entrega/retirada),
  conferir método habilitado em `payment_methods_config` — método
  desativado não vende no checkout nem é aceito no servidor.
- **Reembolsos/estornos**: aprovar/recusar com registro; valor só sai de
  registro real, nunca de estimativa. Pagamento online desativado:
  não há Pix/cartão para conciliar até contratar provedor.
- **Conciliação**: comparar registros de pagamento com pedidos;
  divergência vira lançamento de conciliação, não ajuste escondido.
- **BI financeiro**: custo atual é rotulado não-histórico (venda antiga
  não tem snapshot de custo), margem só do subconjunto com custo e com
  cobertura %. Não existe "lucro líquido" sem despesas cadastradas —
  não apresente margem bruta como lucro.
- **Fidelidade**: acompanhar resgates e regras; saldo de pontos é do
  sistema (trigger), ninguém edita saldo na mão.

## Atendimento

Cargo `atendimento`: dashboard, produtos (leitura), pedidos
(ver/criar/editar), entregas (leitura), clientes (ver/criar/editar),
pagamentos (leitura), reembolso (abrir pedido).

- **Chamados** (Clientes → atendimento): abrir/responder chamado ligado
  ao cliente/pedido, responsável e prioridade; nota interna é só da
  equipe, mensagem ao cliente é separada.
- **Pedido do cliente**: acompanhar status, responder solicitação de
  informação, registrar decisão de substituição quando o cliente
  responder, abrir solicitação de cancelamento/reembolso para aprovação.
  Não prometa prazo além da janela agendada registrada.
- **CRM**: segmentos e campanhas só com consentimento de marketing por
  canal; opt-out vale na hora. Canal externo (e-mail/WhatsApp/push)
  desativado sem provedor: campanha fica na fila/in-app, não diga que
  "foi enviada" se a tela não mostrar envio real.
- **Dados do cliente**: PII mascarada sem permissão de editar/exportar.
  Pedido de acesso/correção/exclusão de dados (LGPD) entra como
  solicitação de privacidade para tratamento assistido — não apague
  pedido/histórico comercial por conta própria.

## Entregador

Acesso em `/entregador` (conta vinculada como entregador ativo; não é
admin e não vê o painel).

- Vê **só as entregas atribuídas a ele**, com o mínimo necessário
  (endereço, itens, valor a receber quando houver).
- **Iniciar entrega** ao sair; **confirmar entrega** com o código de
  comprovação do cliente (guardado só como hash, com expiração e limite
  de tentativas). Sem código, só com motivo registrado de exceção.
- **Ocorrência** (cliente ausente, endereço errado etc.): registrar na
  tela; tentativa frustrada mantém o pedido "saiu para entrega" até a
  loja reatribuir — não marque entregue sem entregar.
- Sem provedor de mapas: sequência é manual e há link de navegação;
  não há rastreamento GPS nem ETA calculado pelo sistema.
- Recebeu em dinheiro/maquininha: entregar o valor à loja para o
  financeiro confirmar no sistema; o entregador não confirma pagamento.

## Cliente (resumo, para orientar no atendimento)

Conta com perfil/endereços, favoritos, listas compartilháveis por link
(sem expor dados do dono), Minha Despensa, receitas, assistente de
compras determinístico, Meus Pedidos com linha do tempo e ações
(decidir substituição, pedir cancelamento, avaliar após entrega,
recomprar pelo preço atual), fidelidade e recorrência por proposta
confirmada, notificações in-app, segurança (MFA, sessões) e direitos
LGPD (exportar dados, solicitar correção/exclusão). Convidado compra e
acompanha por token; estoque a confirmar exige confirmação explícita
no checkout.
