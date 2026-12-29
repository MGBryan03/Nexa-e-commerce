# Fase 26 — Meus Pedidos e acompanhamento

Rota `/meus-pedidos` (conta: andamento/histórico/todos, período, busca por número; visitante: `?token=`).
Banco é fonte oficial; histórico local antigo (`mercado-matos-orders`) não é mais lido nem gravado
(`src/lib/orders.ts` é shim deprecado). Minha Despensa segue distinta (estoque doméstico ≠ histórico comercial).

- Timeline só com estados/horários registrados; previsão só janela agendada real ou estimativa do servidor;
  sem localização de entregador inventada. Polling 15s logado / 45s visitante com pedido em andamento.
- Cliente aprova/recusa substituição (diferença real; mais cara exige ciência; desconhecida bloqueia),
  confirma/corrige informação pedida (correção não altera pedido sozinha), solicita cancelamento
  (automático até confirmado sem captura; separação/pago = revisão da loja; conferido+ = contato),
  avalia 1x pós-entrega e recompra com preço/disponibilidade atuais (indisponível fora, com motivo).
- Privacidade: RPCs dono=`auth.uid()`; visitante por token com hash, validade 90 dias, revogável/rotacionável,
  sem acesso por número sequencial; timeline sanitizada sem notas internas/responsável/ator; pedido alheio e
  token inválido/expirado/revogado retornam o mesmo `not_found`. Ações idempotentes por `idempotency_key`.
- Notificações no centro existente (`channel='in_app'`); nenhum WhatsApp/e-mail/push sem integração configurada.
- Migration `0017` versionada, NÃO aplicada: fallback lê pedidos sob RLS existente/`guest_order_lookup` 0014,
  `migrationApplied=false`, ações novas retornam indisponibilidade real. Aplicar 0008–0017 só em ambiente
  identificado com backup/restore provado e homologação; produção com autorização separada.
