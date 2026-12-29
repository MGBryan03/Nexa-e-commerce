# Fase 21 — Integração ERP/PDV (SIP e adaptadores)

> **Estado real: NÃO CONECTADO. O SIP não está integrado.**
> Esta fase entrega o _contrato_, a _preparação_ (configuração, fila,
> vínculos, logs, painel) e o _checklist_ para conectar um ERP/PDV no
> futuro. Nenhum adaptador está ativo, nenhuma credencial foi testada,
> nenhum dado de catálogo/preço/estoque/pedido está sincronizando.
> Qualquer tela, anúncio ou conversa que sugira o contrário é defeito.
>
> Documentos relacionados:
> [`SINCRONIZACAO-NEXAPDV.md`](./SINCRONIZACAO-NEXAPDV.md) (contrato
> server-to-server com o NexaPDV),
> [`FASE20-ESTOQUE-RESERVAS-INVENTARIO.md`](./FASE20-ESTOQUE-RESERVAS-INVENTARIO.md)
> (estoque, reservas e anti dupla baixa),
> [`FASE17-NEXXA-WHITE-LABEL.md`](./FASE17-NEXXA-WHITE-LABEL.md)
> (tenant/loja, custo privado, venda por peso).

## 1. Princípios (valem para qualquer provider)

1. **Desacoplado, server-to-server.** A integração roda entre
   servidores (ou agente local, §3.4). O browser do cliente e o painel
   admin nunca falam direto com o ERP/PDV e nunca veem credencial.
2. **Sem acesso direto a banco, em nenhum sentido.** O Nexxa não lê nem
   escreve o banco interno do ERP/PDV; o ERP/PDV não lê nem escreve o
   banco do Nexxa. Banco interno de loja **nunca** é exposto à
   internet (sem porta aberta, sem túnel improvisado, sem
   "só liberar o IP").
3. **Uma fonte oficial por domínio** (§5). O lado que não manda não
   sobrescreve; divergência vira item de reconciliação, nunca correção
   silenciosa dos dois lados.
4. **Tudo idempotente.** Replay, retry, webhook duplicado e reprocesso
   manual têm o mesmo efeito de uma entrega só (§6).
5. **Estoque por eventos, nunca por saldo solto** (Fase 20): reserva,
   baixa, liberação, devolução e ajuste são eventos com referência
   externa única; saldo é consequência, não payload de sincronização.
6. **Custo nunca sincroniza** por padrão (Fase 17 §6): fora de payload,
   fila, log, CSV e erro. Dado pessoal só o mínimo para separar e
   entregar (LGPD).
7. **Falha visível, sucesso só com prova.** Fila, DLQ, divergência e
   última sincronização aparecem no painel; "conectado" só depois de
   homologação registrada (§10). Migration escrita ≠ aplicada;
   configuração salva ≠ conexão.
8. **Desligar não quebra a loja.** Com a integração desligada (estado
   atual), vitrine, pedidos e estoque local operam como hoje. Religar
   reconcilia sem duplicar.

## 2. Arquitetura de adaptadores

O núcleo de integração do Nexxa é **agnóstico de provider**: ele conhece
domínios (catálogo, preço, estoque, pedidos, clientes), eventos,
vínculos, fila e reconciliação. Cada ERP/PDV entra por um **adaptador**
que traduz o mundo externo para esse contrato — e só ele conhece
formato, autenticação e manias do fabricante.

```
                 ┌──────────────────────────────────────────────┐
                 │ Nexxa (e-commerce)                            │
                 │  núcleo: vínculos · fila inbox/outbox · DLQ   │
                 │          reconciliação · logs · painel admin  │
                 └───────────────▲───────────────┬──────────────┘
                                 │ eventos        │ eventos
                                 │ normalizados   │ normalizados
                 ┌───────────────┴───────────────▼──────────────┐
                 │ Adaptador (um por provider/loja)              │
                 │  SIP-REST │ SIP-webhook │ CSV/XML │ agente    │
                 │  NexaPDV (futuro) │ outro ERP                 │
                 └───────────────▲───────────────┬──────────────┘
                                 │               │
                          ERP/PDV da loja (SIP hoje é só intenção:
                          sem documentação, sem credencial, sem teste)
```

Responsabilidades do adaptador:

- traduzir IDs, unidades (unidade × gramas), moeda (centavos inteiros),
  fusos e máquinas de estado para o contrato interno — tradução livre
  de status é proibida, mapeamento é tabela explícita;
- autenticar no provider com a credencial do cofre do servidor (§7) e
  validar assinatura/origem do que recebe;
- entregar eventos ao núcleo **uma vez por efeito** (idempotência, §6),
  mesmo que o transporte entregue várias;
- nunca decidir regra comercial: preço, policy de estoque desconhecido,
  tolerância de peso e fonte oficial são do núcleo/loja, não do
  adaptador.

Um adaptador novo não muda o núcleo nem o painel: muda só a tradução e
a configuração (`provider` + `adapter` + `secret_ref` + autoridade por
domínio, §8).

## 3. Transportes possíveis (escolha depende do fabricante)

### 3.1 API REST (polling + escrita)

- Nexxa consulta alterações desde um cursor (`updated_at`/`sync_version`
  - ID como desempate, paginado); cursor só avança após aplicar a
    página inteira.
- Escrita (ex.: enviar pedido) com `Idempotency-Key` por operação;
  retentativa devolve o mesmo registro, nunca um segundo.
- Respeitar rate limit do fabricante com backoff (§6); erro 429/5xx é
  retry, erro 4xx de validação é DLQ com motivo — não insistir em loop.

### 3.2 Webhooks (caminho rápido) + polling (rede de segurança)

- POST JSON assinado (HMAC, §7), resposta 2xx rápida após persistir na
  inbox; processamento é assíncrono.
- Webhook perdido é recuperado por polling/reconciliação; duplicado e
  fora de ordem são absorvidos pela idempotência e pela versão (§6).
- Webhook sozinho, sem polling/reconciliação, **não** é aceito como
  integração completa.

### 3.3 Arquivo CSV/XML (importação/exportação)

- Para fabricante sem API: arquivo com layout versionado, encoding e
  separador documentados, prévia com erros por linha antes de aplicar
  (mesmo padrão do CSV de produtos/estoque das Fases 17/20).
- Importação é evento idempotente por arquivo+linha (hash do arquivo +
  chave da linha): reimportar o mesmo arquivo não duplica efeito.
- Arquivo não é tempo real: a tela e a operação precisam saber a
  defasagem (ex.: preço/estoque de ontem). Exportação de pedidos segue
  o mesmo cuidado de dado mínimo e custo fora.

### 3.4 Agente local outbound (rede da loja)

Quando o ERP/PDV só existe na rede interna da loja e não tem API
pública, a única arquitetura aceita é um **agente local mínimo**:

- programa pequeno instalado na loja que **só faz conexões de saída**
  (outbound HTTPS) para o Nexxa — nenhuma porta de entrada aberta na
  loja, nenhum banco exposto;
- autenticação própria por loja (credencial revogável, escopo mínimo),
  TLS sempre, assinatura das mensagens como no webhook;
- o agente lê/escreve no ERP/PDV **localmente**, pela interface que o
  fabricante suportar (API local, arquivo, SDK) — nunca por acesso
  direto ao banco interno sem suporte/documentação do fabricante;
- fila local com retry: internet caiu, o agente guarda e entrega
  depois, sem duplicar (idempotência de ponta a ponta);
- atualização do agente é assinada e reversível; agente parado aparece
  no painel como "sem contato desde …", nunca como "sincronizado".

Agente local é o transporte mais caro de operar (instalação, suporte,
atualização na loja). Só entra se REST/webhook/arquivo forem
impossíveis **e** o fabricante documentar a interface local.

## 4. Contratos por domínio

Formato interno dos eventos (o adaptador traduz de/para o provider):

| Domínio  | Eventos (exemplos)                                                                        | Direção típica                | Observações                                                              |
| -------- | ----------------------------------------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------ |
| Catálogo | `product.upserted`, `product.deactivated`, `category.upserted`                            | ERP/PDV → Nexxa               | Nome, marca, categoria, unidade, EAN/SKU, foto autorizada. Sem custo.    |
| Preço    | `price.changed`                                                                           | fonte oficial → outro lado    | Centavos inteiros, vigência, preço promocional e "de" separados.         |
| Estoque  | `stock.adjusted`, `stock.reserved`, `stock.committed`, `stock.released`, `stock.returned` | ambos, por evento             | Fase 20: nunca saldo solto; peso real aprovado na baixa.                 |
| Pedidos  | `order.created`, `order.status_changed`, `order.cancelled`, `order.weight_approved`       | Nexxa → ERP/PDV; status volta | Snapshot de itens/preços, mínimo de cliente, máquina de estados mapeada. |
| Clientes | `customer.upserted` (se houver)                                                           | a definir                     | Só com necessidade e base legal; padrão é não sincronizar cliente.       |

Regras comuns:

- todo evento carrega `event_id` único, `store_id`/loja, entidade,
  `external_id`/`external_ref`, versão ou `updated_at` da origem e
  payload mínimo — sem segredo, sem custo, sem documento do cliente;
- payload desconhecido/campo novo é ignorado com registro, não quebra
  o processamento dos demais;
- transição de estado inválida (ex.: pedido entregue → preparando) é
  rejeitada e registrada, nunca aplicada "na confiança".

### Matching (casamento de registros)

Ordem de casamento de produto/variação, sempre dentro da mesma loja:

1. `external_id` já vinculado (chave primária do vínculo depois de
   criado; nunca reutilizado para outro produto);
2. SKU único na loja;
3. EAN/GTIN único na loja;
4. **ambíguo ou sem casamento → fila de divergência para decisão
   humana.** Nunca casar por nome parecido, nunca criar duplicado em
   silêncio, nunca fundir dois produtos automaticamente.

Produto criado num lado sem vínculo só nasce no outro com
`external_id` gravado e origem registrada. Desvincular é ação auditada
e não apaga histórico de pedidos/estoque.

## 5. Fonte oficial (authority) por domínio

Configurável por loja no painel (aba Integrações). Valores possíveis:
`erp` (externo manda), `nexxa` (local manda) ou `shared`
(compartilhado: resolve por versão, empate/divergência vai para a
fila) — os mesmos dos schemas e da migration `0012`. Domínio ausente
vale `nexxa` (padrão local). Sugestão inicial ao configurar (não é
conexão: sem ativação, nada sincroniza):

| Domínio                         | Sugestão                               | Quem nunca sobrescreve                                                                                   |
| ------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `catalog` (produtos/categorias) | `erp`                                  | Nexxa não reescreve cadastro vindo do ERP/PDV                                                            |
| `price`                         | `erp`                                  | —                                                                                                        |
| `promo`                         | `nexxa`                                | Promoção do e-commerce é domínio separado do preço                                                       |
| `stock` (físico)                | `erp` (Fase 20: `erp_source_of_truth`) | Reserva/bloqueio são do Nexxa e não alteram o físico do PDV                                              |
| `orders`                        | `nexxa` (nasceu online)                | ERP/PDV devolve status/ack mapeados, não reescreve total/itens                                           |
| clientes                        | sem domínio de sync                    | Padrão é não sincronizar cliente; devolução/cancelamento seguem os fluxos de pedido e conferência humana |

- Campo de fonte oficial enviado pelo lado errado é rejeitado e
  registrado. Campo editável nos dois lados (raro) resolve por versão
  do campo, empate pela fonte oficial, resto fila manual — last-writer
  puro não decide nada comercial.
- Mudar a autoridade é decisão da loja registrada em auditoria; não
  muda retroativamente o que já foi aplicado.

### Anti dupla baixa (Fase 20, `external_ref`)

A baixa de estoque acontece **uma vez só**, mesmo com dois sistemas:

- reserva é do Nexxa (pedido online, com TTL); baixa na
  separação/aprovação; liberação em cancelamento/recusa de peso/
  expiração; devolução só de pedido entregue e autorizada;
- cada movimento externo entra no ledger com **`external_ref` único**
  (índice único da Fase 20): replay do mesmo `external_ref` é ack sem
  efeito, mesmo se o payload divergir — divergência vira divergência,
  não segundo movimento;
- se o ERP/PDV é a fonte do físico, o Nexxa emite o evento e **não**
  baixa o físico local de novo como se fosse outro estoque — e
  vice-versa;
- ajuste manual/inventário no lado que não é fonte é exceção auditada
  e só vale no outro lado pelo evento correspondente;
- estoque desconhecido continua desconhecido: nunca sincronizar saldo
  inventado (zero ou infinito) para o outro lado.

## 6. Fila, idempotência, retry, DLQ e fora de ordem

- **Inbox/outbox persistentes**: evento recebido é gravado antes de
  processar; evento a enviar é gravado antes de tentar. Crash no meio
  não perde nem duplica.
- **Idempotência**: `event_id`/`Idempotency-Key` por operação e
  `external_ref` por movimento; processar de novo devolve o resultado
  anterior sem novo efeito (produto, pedido, baixa, pontos).
- **Retry com backoff** exponencial + jitter, teto de tentativas e
  respeito a rate limit; erro permanente (validação, vínculo ambíguo,
  transição inválida) não entra em retry infinito.
- **DLQ** (dead-letter queue): esgotadas as tentativas ou erro
  permanente, o evento vai para a DLQ com motivo legível, aparece no
  painel e só sai por **reprocesso manual** depois de corrigir a
  causa. Reprocessar é idempotente.
- **Fora de ordem**: versão/`updated_at` da origem decide; evento velho
  é ack sem efeito e o estado não regride. Evento que depende de outro
  ainda não aplicado aguarda ou vai para divergência — nunca aplica
  "pela metade".
- **Reconciliação periódica** (e manual pelo painel): compara
  contagens e `payload_hash` por loja/entidade/domínio; divergência
  gera evento corretivo da fonte oficial ou item para decisão humana.
  Cursor de polling só avança com a página aplicada.
- Pedidos pendentes de envio, fila pendente, falhas e DLQ são números
  do servidor exibidos no painel; sem conexão, o esperado é zero ou
  apenas registros locais — nunca número estimado.

## 7. Segurança

- **Segredo só no servidor**: credencial por loja e por integração em
  cofre/variável de ambiente do servidor. No banco e no painel fica só
  o **nome da referência** (`secret_ref` em maiúsculas, ex.: `SIP_API_KEY`) — valor
  nunca em código, git, browser, log, mensagem, payload ou tela.
- Escopos mínimos por credencial (ex.: `catalog:read`, `stock:write`,
  `orders:write`); credencial de uma loja não lê nem escreve outra;
  loja do payload é confrontada com a da credencial.
- Webhook/agente: HMAC-SHA256 sobre `timestamp + "." + corpo`, janela
  de replay curta (ex.: 5 min), comparação em tempo constante;
  assinatura inválida = 401 sem processar.
- Rotação sem downtime (dois segredos ativos na transição), revogação
  imediata por loja, rate limit e auditoria de chamadas (quem, loja,
  tipo, resultado — sem corpo com dado pessoal/custo).
- Ambientes separados: credencial/endpoint de homologação nunca
  apontam para produção, e vice-versa.
- **Banco interno do ERP/PDV nunca exposto à internet** (§1.2, §3.4).
  Endpoint configurado no painel é https público do fabricante ou do
  nosso servidor — nunca IP/porta do banco da loja.
- Painel admin: server functions com admin validado no servidor + RLS,
  no mesmo padrão das demais abas; a UI esconder botão não é controle
  de acesso.

## 8. Painel (aba Integrações)

Entregue nesta fase (`src/components/admin/IntegrationsPanel.tsx`,
server functions em `src/lib/integration.functions.ts`):

- **banner permanente "NÃO CONECTADO — SIP não integrado"** enquanto
  não houver ativação homologada (§10);
- status, provider/adaptador configurados, última sincronização,
  produtos vinculados/sem vínculo, divergências, pedidos pendentes de
  envio, fila pendente/falhas/DLQ — tudo do servidor, `—` quando o
  servidor não informa;
- configuração preparatória: provider, adaptador, endpoint https
  opcional, `secret_ref` (só o nome) e fonte oficial por domínio.
  Salvar **não** conecta, não testa credencial e não sincroniza;
- diagnóstico derivado da resposta do servidor (a tela não faz ping
  nem teste de credencial), logs recentes sem segredo/custo/PII;
- reprocesso manual de evento em falha/DLQ e solicitação de
  reconciliação — ambos chamam o servidor e mostram a resposta/erro
  real; sem conexão, o servidor recusa ou apenas registra;
- sem a migration da fase aplicada, a aba mostra o **erro real** e o
  aviso de migration ausente. Nada é simulado: sem número, fila ou log
  inventado.

## 9. Checklist: informações a pedir ao fabricante do SIP

Sem estes itens, não há estimativa séria nem início de adaptador.
Pedir por escrito (documentação), não por promessa comercial:

- [ ] **Documentação da API ou do arquivo**: referência completa,
      versão, changelog, ambiente de homologação/sandbox e como obter
      acesso a ele.
- [ ] **Transporte suportado**: REST, webhook, arquivo CSV/XML ou
      interface local para agente? Limites de cada um.
- [ ] **Autenticação**: tipo (chave, OAuth2, certificado), como emitir/
      rotacionar/revogar, escopos, expiração, IP allowlist se houver.
- [ ] **Homologação**: processo, prazo, custo, critérios de aceite,
      quem aprova, e se produção exige certificação do integrador.
- [ ] **IDs estáveis**: ID de produto/variação/categoria/loja é estável
      e nunca reutilizado? SKU e EAN são únicos por loja? Como tratam
      produto excluído/arquivado?
- [ ] **Catálogo**: campos disponíveis (nome, marca, unidade, peso,
      foto), paginação, filtro por alteração desde quando, exclusões
      são sinalizadas?
- [ ] **Preços**: preço de venda, promocional, por tabela/loja,
      vigência, moeda e arredondamento; preço muda com que frequência
      e como somos avisados?
- [ ] **Estoque**: saldo por loja/depósito, reserva existe no SIP?
      Movimento a movimento é exposto ou só saldo? Como evitar dupla
      baixa com venda online (quem baixa, quando)?
- [ ] **Pedidos**: como o pedido online entra no SIP (API/arquivo),
      quais campos são obrigatórios, como volta o status
      (aceito/separação/entregue), e o **ack** de recebimento é
      síncrono ou assíncrono?
- [ ] **Cancelamento e devolução**: fluxos, prazos, quem autoriza,
      como o estoque volta e como isso é sinalizado para o e-commerce.
- [ ] **Idempotência do lado deles**: aceitam `Idempotency-Key`/ID
      externo do pedido? Reenvio duplica pedido/baixa?
- [ ] **Limites**: rate limit, tamanho de página/lote, janela de
      manutenção, SLA e comportamento em indisponibilidade.
- [ ] **Webhooks** (se houver): eventos, assinatura, retry deles,
      reenvio manual, ordem garantida ou não.
- [ ] **Suporte**: canal técnico (não só comercial), horário, tempo de
      resposta, contato de escalação e custo de suporte à integração.
- [ ] **Custos**: licença/módulo de integração, por loja ou por
      volume, e o que acontece se a loja trocar de plano.

Respostas viram anexo deste documento (com data e origem) antes de
qualquer código de adaptador SIP.

## 10. NexaPDV como adaptador futuro (sem oficial)

O NexaPDV entra pelo **mesmo núcleo e pelos mesmos contratos** deste
documento e de `SINCRONIZACAO-NEXAPDV.md` — é "só mais um provider"
(`provider = nexapdv`), não um atalho:

- homologação em ambiente separado, com credenciais próprias;
- **nunca acoplar no NexaPDV oficial** (produção do cliente atual) sem
  homologação registrada + autorização explícita e separada;
- fiscal não entra por este contrato: pedido online não vira venda
  fiscal automaticamente; fiscal, se um dia entrar, é contrato e
  homologação próprios;
- a fonte oficial do físico e a anti dupla baixa seguem a Fase 20
  (`erp_source_of_truth` + `external_ref`), valendo igual para SIP e
  NexaPDV.

## 11. Ativação: só nesta ordem

1. **Documentação** do fabricante recebida e checklist (§9) respondido
   por escrito;
2. **Credenciais** de homologação emitidas e guardadas no cofre do
   servidor (só o `secret_ref` aparece no painel/banco);
3. **Migration aplicada** em ambiente identificado, com backup lógico
   - restore provado;
4. **Homologação** do adaptador contra o ambiente de testes do
   fabricante, com os critérios de aceite abaixo registrados
   (ambiente, data, evidência);
5. **Autorização explícita** da loja/responsável para ligar em
   produção, com plano de desligamento (flag por loja) testado;
6. Só então o banner "NÃO CONECTADO" sai — e sai por estado real do
   servidor, não por edição de texto.

Critérios de aceite mínimos da homologação:

- [ ] Casamento inicial por `external_id` → SKU → EAN único; ambíguo
      vai para divergência, nunca casa por nome.
- [ ] Replay/duplicado/fora de ordem não duplica produto, pedido,
      baixa de estoque nem pontos; estado não regride.
- [ ] Webhook com assinatura inválida/expirada é recusado; webhook
      perdido é recuperado por polling; reconciliação detecta e
      corrige divergência plantada.
- [ ] Estoque: reserva → baixa uma vez só (`external_ref`), liberação
      em cancelamento/TTL, devolução autorizada; desconhecido nunca
      vira saldo inventado.
- [ ] Pedido: criação idempotente no ERP/PDV, ack tratado, máquina de
      estados sem pular etapa, cancelamento com motivo e origem,
      peso real aprovado antes da baixa definitiva.
- [ ] Credencial de uma loja não acessa outra; escopo insuficiente é
      recusado; segredo e custo ausentes de payload, fila, log e erro.
- [ ] DLQ: falha permanente cai na DLQ com motivo, reprocesso manual
      após correção entrega uma vez só.
- [ ] Desligar a integração de uma loja não para loja nem PDV;
      religar reconcilia sem duplicar.

## 12. Migration e estado desta entrega

- A migration `0012` da Fase 21 (conexão/configuração por loja,
  vínculos, fila inbox/outbox com DLQ, logs/divergências e RPCs
  relacionadas) é **escrita nesta fase e não aplicada**; este
  documento não substitui a leitura do SQL. A conexão nasce
  `disconnected` e o banco só aceita `connected` com documentação
  recebida + credenciais configuradas + homologação registrada.
- Aplicar só em ambiente identificado, com backup lógico + restore
  provado e homologação; produção com autorização separada e
  evidência. Nunca no banco oficial do NexaPDV.
- Até aplicar: aba Integrações mostra banner de não conectado + erro
  honesto de migration ausente. Depois de aplicar, nasce **não
  conectada** do mesmo jeito: migration não é integração.
- Não anunciar SIP integrado, sincronização ativa ou qualquer prazo de
  ativação enquanto §9–§11 não estiverem cumpridos e registrados.
