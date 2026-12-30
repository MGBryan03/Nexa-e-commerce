# Estado atual — Mercado Matos (30/12/2026, auditoria final `0034`)

> Este bloco é a fonte do estado atual. As seções por fase abaixo são
> histórico: títulos antigos como "migration não aplicada" valiam na
> época e estão superados — migrations `0000`–`0038` estão aplicadas no
> projeto Supabase do mercado (fases 24–30 da auditoria aplicadas em 30/12/2026; smoke 210 produtos/0 pedidos/loja aberta). A `0035` e a `0036` (guia 23 etapas: estoque único, home curta, busca paginada, pausa da loja; `docs/GUIA-23-ETAPAS-0036.md`) estão aplicadas
> (correções pré-lançamento, ver `docs/CORRECOES-PRE-LANCAMENTO-0035.md`) (rollout MFA/senha em `report`, checklist de
> lançamento, SaaS Etapa 1a); endpoint cron de recorrência pronto sem
> agendador externo; criação de tenant barrada por padrão. Documentação completa em
> [`docs/README.md`](docs/README.md) (técnica, manuais, manutenção).

## Concluído (implementado e aplicado)

- [x] Loja única Mercado Matos (vermelho/logo Matos), Miguel dev total e
      Matos proprietário/super admin com mesmos acessos (`0028`); catálogo
      real de 210 produtos migrado/conferido
- [x] Vitrine, busca inteligente, categoria/ofertas/produto SSR
      paginados, receitas, SEO/sitemap/robots/structured data, PWA
      instalável com offline só do público
- [x] Carrinho, checkout em etapas (convidado/conta), estoque a
      confirmar com confirmação explícita, pedidos/separação/substituição,
      Meus Pedidos, logística/entregador com código de comprovação
- [x] Admin 2.0 completo: produtos/categorias, estoque/reservas/
      inventário, promoções/cupons, mídia, clientes/CRM/atendimento,
      financeiro presencial/conciliação, fidelidade/recorrência, BI,
      RBAC/funcionários/auditoria, configurações
- [x] Favoritos/listas compartilháveis, Minha Despensa 2.0, assistente
      de compras determinístico, hardening/LGPD (MFA, direitos, retenção)
- [x] Auditorias Fase 39, regressão global e final de homologação com
      correções aplicadas (`0032`–`0034`): substituição/peso/pagamento
      presencial destravados; veredito REPROVADO PARA PRODUÇÃO hoje
      pelo checklist do proprietário em
      `docs/AUDITORIA-FINAL-HOMOLOGACAO.md`

- [x] UI Fase 24 restante + Fase 25 consumidor no código local: estoque
      somente leitura com movimentações, CSV com avisos/histórico, pausa da
      loja com banner, histórico de paginação, admin paginado no servidor,
      catálogo grade/lista/favoritos/recentes/economia/preço unitário,
      quickview completa e ferramentas do carrinho — **0037 aplicada,
      sem publicar ou ativar provedor** (ver
      `docs/FASE24-AUDITORIA-BACKEND-0037.md`)
- [x] Fases 26–29 no código local: painel do proprietário com
      indicadores clicáveis/metas/abertura-fechamento, editor visual
      versionado (rascunho/agendamento/restauração, padrão Matos),
      cadastro rápido (câmera/USB, sequencial, preços/histórico) e BI
      comercial (rentabilidade/demanda 0037/ABC/reposição/operação) —
      **migration `0038` aplicada após prova em PGlite,
      sem publicar ou ativar cobrança/integração** (ver
      `docs/FASES26-29-PAINEL-EDITOR-CADASTRO-BI.md`)
- [x] Fase 30 da auditoria (homologação) + fechamento Fase 24 no
      código local: bateria descartável 5k/10k/50k, última unidade,
      cancelamento repetido, CSV com falha, idempotência, pagamento
      falho, backup sintético restaurável e matriz RBAC; card por peso
      sem preço/kg duplicado; warnings ESLint reais corrigidos
      (69→67, restantes documentados com ratchet no CI); workflow de
      CI completo local + cópia em `docs/ci/`; bloqueio de escala
      resolvido na própria 0037 (disponibilidade set-based, busca
      materializada, paginação estreita-primeiro: admin 50 mil
      ~0,6 s e busca ampla pág. 2 em 50 mil ~2,0 s no PGlite,
      antes >8 min/>7 min sem concluir) — **0037/0038 aplicadas,
      sem publicar ou ativar provedor; execução no GitHub
      Actions, concorrência multi-conexão, backup de produção e
      aparelhos reais pendentes** (ver `docs/FASE30-HOMOLOGACAO.md`)

## Parcial (código pronto, ativação pendente)

- [ ] Pagamento online: estrutura/adaptadores prontos, **desativado**,
      sem provedor escolhido — presencial é o meio ativo
- [ ] Integração ERP/PDV: contratos/fila/adaptadores, **não conectado**
- [ ] Assistente: determinístico identificado, sem provedor de IA
- [ ] Push: inscrição voluntária pronta, envio desativado sem VAPID;
      aparelho real Android/iOS não homologado
- [ ] CRM: in-app real; e-mail/WhatsApp Business desativados sem
      provedor oficial; recorrência com scheduler manual (`pg_cron` ausente)
- [ ] SaaS Fase 39: estrutura/superadmin prontos, operação
      multi-empresa **não ativada** (isolamento Etapas 1–3 pendente)

## Pendente / bloqueado antes de publicar

- [ ] Publicação/hosting e domínio final (`VITE_SITE_URL`)
- [ ] Trocar senhas transitórias das contas totais + MFA nas duas;
      depois exigir AAL2 no servidor
- [ ] Backup automático com restore provado e evidência; monitor de
      uptime sobre `/healthz` com alerta provado
- [ ] Validação jurídica LGPD/termos/encarregado; retenção fiscal
- [ ] Homologação em aparelho real; auditoria de dependências com rede
- [ ] Decisões comerciais: provedor de pagamento/ERP/IA/push, preço de
      plano SaaS (nenhum inventado), fotos reais de produto do proprietário

## Futuro (só com decisão/aprovação separada)

- [ ] Ativar provedores acima um a um, com homologação própria
- [ ] SaaS multi-empresa por etapas expand→contract, ou seguir cópia
      por mercado em deploy/banco próprios
- [ ] Documentação técnica/operacional/comercial completa
      (`docs/ARQUITETURA.md`, `docs/MANUAIS-OPERACIONAIS.md`,
      `docs/MANUTENCAO-E-OPERACAO.md`, índice `docs/README.md`) — entregue
      nesta atualização, manter junto de cada mudança

---

# Ajuste de produto — Mercado Matos loja única (29/12/2026)

- [x] Não é white-label multi-empresa: site/catálogo de um único mercado, identidade vermelha + logo/nome Matos em UI/PWA/SEO/admin/mensagens
- [x] Miguel = desenvolvedor acesso total; Mercado Matos = proprietário/super admin, mesmos acessos (migration `0028` aplicada no projeto do mercado, 137/137 permissões RBAC os dois, 210 produtos intactos)
- [x] Outro e-commerce futuro = cópia do código adaptada em deploy/banco próprios; `stores`/platform ficam internos, sem UI multi-empresa

# Roadmap — Fase 5 (integração real)

- [x] Etapa 1: Contas (cadastro, login, logout, recuperação de senha, Google, perfil, endereços)
- [x] Etapa 1: Produtos, categorias, preços e estoque no servidor (catálogo lido do banco)
- [ ] Etapa 2: Pedidos e itens persistidos, totais recalculados no servidor, slots com capacidade
- [ ] Etapa 3: Minha Despensa ligada à conta e assinaturas recorrentes
- [ ] Etapa 4: Cashback/pontos com histórico auditável
- [ ] Etapa 5: Notificações externas (depende de credenciais)

# Fase 6 — Recorrência e fidelização

- [x] Recorrências: escolha no card/gaveta, gerenciar (pausar, retomar, cancelar), sem disparo automático
- [x] Pontos/cashback: saldo, histórico, regras e simulação; regras em configuração única; saldo só alterado pelo servidor
- [x] Notificações: preferências por evento e histórico (sem envio externo simulado)
- [x] Testes de frequências, regras de benefício e estados de assinatura
- [ ] Execução real das recorrências e crédito de pontos (depende de pedidos confirmados no servidor — Etapa 2 da Fase 5)
- [ ] Envio externo de notificações (depende de serviço de e-mail/WhatsApp conectado)

# Fase 7 — Modo escuro e polimento

- [x] Modo escuro com cores da marca, botão no cabeçalho, preferência salva e do sistema, sem piscar
- [x] Microinterações (adicionar, filtros, carregamento, erros de formulário) e respeito a "menos movimento"
- [x] Revisão de celular/tablet/desktop e acessibilidade (foco visível, rótulos)
- [x] Auditoria: tipos, testes, compilação e verificação de código

# Fase Zero — lacunas da auditoria (01/11/2026)

- [ ] Pedidos no servidor (tabela de pedidos/itens, total recalculado no servidor); hoje o pedido só vai pelo WhatsApp e fica salvo no navegador
- [ ] Minha Despensa ligada à conta (hoje lê só o último pedido salvo no navegador)
- [ ] Faixas de entrega com capacidade real (hoje demonstrativas)
- [ ] Área administrativa (produtos, estoque, pedidos, número do WhatsApp) e primeiro administrador
- [ ] Controle de estoque: nenhum produto tem estoque informado
- [ ] Botões Lista de compras, Favoritos e campo CEP do cabeçalho sem função
- [ ] Execução das recorrências, crédito de pontos e envio de notificações (dependem dos pedidos no servidor)
- [ ] Rótulos acessíveis nos campos de busca, CEP e busca de receitas
- [ ] Formatação de código (aviso de lint em `catalog.functions.ts`); restringir execução da função de cadastro

- [x] Migrate store to Lovable Cloud (schema, 210 products, accounts)
- [x] Phase 1: catalog single source, typed domain, product photos with fallback
- [ ] Add real product photo links (waiting on photos from owner)
- [x] Phase 2: resilient cart, account sync, cart warnings
- [ ] Verify cart sync with a real signed-in shopper (no accounts exist yet)
- [x] Phase 3: orders saved on the server, server-side totals/stock/slot capacity, no duplicates, WhatsApp summary
- [ ] Minha Despensa / order history from the account (still reads the last order saved in the browser)
- [x] Phase 4: delivery settings in database (CEP regions, minimum, fee, free threshold, slots, weekdays, capacity, holidays), server-validated with last-slot lock
- [ ] Real served regions, minimum order, slot capacity and closure dates (placeholders set; waiting on owner)
- [ ] Admin screen to edit delivery settings (editable today in the backend tables)

# Fase 6 (spec) — Painel administrativo

- [x] /admin: visão geral, produtos/departamentos, pedidos (status, filtros, detalhes, notas internas); validação no servidor + RLS
- [ ] Primeiro administrador (aguarda o usuário criar a conta)
- [ ] Envio de fotos direto do computador (espaços públicos de arquivos bloqueados no workspace; hoje aceita link https)

# Fase 7 (spec) — Minha Despensa e recompra

- [x] Despensa salva na conta (visitante no aparelho, unida ao entrar); recompra, preços, indisponíveis, quantidades; alertas; salvar a partir de catálogo, receitas, recorrências e pedidos
- [ ] Alerta de validade (aguarda a loja cadastrar validade dos produtos)

# Fase 9 — Receitas e recomendações

- [x] Tempo, dificuldade, rendimento, quantidades por porção, modo de preparo (passos marcáveis)
- [x] Ingredientes com preço atual, estoque, esgotado/indisponível/não vendido; seleção individual e adicionar ao carrinho com quantidade correta
- [x] Recomendações enxutas: até 4 produtos indicados e disponíveis, receitas só com ingrediente em comum; custo estimado na lista de receitas
- [ ] Fotos reais das receitas (hoje ilustração)

# Fase 10 — Segurança e robustez

- [x] Revisão das regras de acesso (perfis, endereços, pedidos, produtos, recorrências, pontos, avisos); permissões por coluna; funções internas fora da API
- [x] Validação estrita no servidor do painel (campos extras descartados, preços, estoque, status, IDs); erros sem dados internos
- [x] Falhas isoladas em catálogo, carrinho, checkout, receitas, despensa e conta; telas de erro em português
- [x] Fotos dos produtos públicas por natureza (aviso marcado como intencional)

# Fase 15 — auditoria e consolidação

- [x] Chave anti-duplicidade do pedido mantida após recarregar a página
- [x] Botões Lista de compras e Favoritos ocultos até existirem
- [ ] Demais itens da Fase 15 (testes de concorrência/permissões, estoque desconhecido, entrega demonstrativa, README)
- [ ] Atualizar foto na loja logo após salvar no admin e até 5 fotos por produto
- [x] Auditoria pós-Fase 15: resumo do WhatsApp usa itens gravados no servidor; lint sem erros
- [ ] Testes de pedidos simultâneos, isolamento entre clientes e permissões admin (precisam de contas de teste)

# Fase 17 — Nexxa white-label + catálogo profissional (em implementação)

> Contrato e aceite em `docs/FASE17-NEXXA-WHITE-LABEL.md` e
> `docs/SINCRONIZACAO-NEXAPDV.md`. Item só é marcado com prova registrada
> (ambiente, data, evidência); "em implementação" não é "pronto".

- [ ] (em implementação) White-label tenant/store: `stores` + `store_id` (migration `0008` escrita, aplicação não provada), resolução de loja no servidor, branding por loja; Mercado Matos preservado como tenant inaugural (dados, IDs, marca, histórico)
- [ ] (em implementação) Cadastro ampliado, fotos (até 5), catálogo atualizado ao salvar, página de produto
- [ ] (em implementação) Pesquisa/filtros/paginação, duplicação e arquivamento, CSV com prévia/validação e escopo por loja
- [ ] (em implementação) Custo privado e validações de acesso (fora de catálogo/CSV/sync/logs; só papel autorizado da loja)
- [ ] (em implementação) Venda fracionada + peso efetivamente separado + aprovação: tolerância zero escolhida pela dona
- [ ] (em implementação) Variações, testes e documentação
- [ ] (em implementação) Sincronização NexaPDV por contrato server-to-server (catálogo/estoque/preço/pedidos, idempotência, conflitos, webhooks/polling), sem acoplar no oficial
- [ ] Aplicar a `0008` em ambiente identificado, com backup + restore provado e homologação (produção só com autorização separada e evidência)
- [ ] Windows: validar e registrar prova (não marcar sem teste real)
- [ ] Produção white-label/sync: ligar só após homologação registrada (não marcar sem prova)

# Fase 18 — Central de mídia (código entregue, migration não aplicada)

> Contrato em `docs/FASE18-CENTRAL-DE-MIDIA.md`.

- [x] Aba Mídia: upload massa drag-drop com estado real por arquivo, busca nome/produto/SKU/EAN, vínculos produto/categoria/banner/receita, principal/secundárias/ordem, alt, girar/recortar/substituir, produtos sem foto
- [x] Validação por magic bytes/dimensões, WebP principal+miniatura, limites 8MB/6000px, SVG/executável rejeitados
- [x] Associação em massa SKU/EAN com prévia no servidor e ambíguos para revisão manual
- [x] ProductImage sem LoremFlickr: só foto cadastrada ou fallback neutro de indisponível
- [x] Migration `0009` escrita: media_assets/media_links, bucket/policies restritos, exclusão em uso bloqueada (UI+servidor+trigger)
- [ ] Aplicar a `0009` em ambiente identificado com backup/restore/homologação e provar upload→registro→vínculo→vitrine (produção só com autorização separada)

# Fase 19 — Busca inteligente (código entregue, migration não aplicada)

> Contrato em `docs/FASE19-BUSCA-INTELIGENTE.md`.

- [x] Motor: acentos/caixa, parcial, typo (arros→arroz), sinônimos configuráveis (coca→Coca-Cola), nome/marca/SKU/EAN/categoria/subcategoria/características, leite sem lactose prioriza zero-lactose, inativos fora, did-you-mean do vocabulário real
- [x] Filtros combináveis (departamento/subcategoria/marca/preço/disponibilidade/unidade/promoção/características), ordenação relevância/mais vendidos/preço/nome/desconto, chips ativos, contagem, limpar todos
- [x] Busca global de qualquer rota, URL sincronizada/compartilhável, autocomplete debounce+cancelamento+teclado/a11y, histórico local excluível, populares de termos reais (sem PII)
- [x] Servidor paginado (searchCatalogPage) + migration `0010` escrita: pg_trgm/FTS, search_synonyms/search_terms, RPCs search/record/popular; popularidade = vendas reais 30d, sem base cai p/ relevância
- [ ] Aplicar a `0010` em ambiente identificado com backup/restore/homologação e smoke das RPCs (produção só com autorização separada); até lá resultados usam motor local e servidor cai p/ PostgREST paginado

# Fase 20 — Estoque, reservas e inventário (código em implementação, migration não aplicada)

> Contrato em `docs/FASE20-ESTOQUE-RESERVAS-INVENTARIO.md`; estoque no sync em `docs/SINCRONIZACAO-NEXAPDV.md` §6.

- [ ] (em implementação) Aba Estoque no /admin: físico/reservado/bloqueado/disponível/mínimo/desconhecido, busca e filtros, alertas de mínimo, entrada/ajuste/perda/bloqueio com motivo, histórico de movimentações
- [ ] (em implementação) Reservas com TTL, liberação em cancelamento/expiração e baixa idempotente (uma vez só); policy de desconhecido unavailable/confirm/allow sem inventar saldo
- [ ] (em implementação) Lotes com validade (vencendo/vencidos), inventário com divergência auditada, importação CSV com prévia/erros, exportação CSV, devolução autorizada de pedido entregue
- [ ] (em implementação) Configuração de fonte oficial do físico (ERP/NexaPDV × Nexxa × manual) com anti dupla contagem por eventos idempotentes, sem acoplar no oficial
- [ ] Aplicar a migration `0011` da Fase 20 em ambiente identificado com backup/restore/homologação e provar reserva→baixa/cancelamento/TTL, inventário e devolução (produção só com autorização separada)

# Fase 21 — Integração ERP/PDV (código entregue, migration não aplicada, NÃO conectado)

> Contrato em `docs/FASE21-INTEGRACAO-ERP-PDV.md`; sync NexaPDV em `docs/SINCRONIZACAO-NEXAPDV.md`.

- [x] Aba Integrações no /admin com banner explícito "NÃO CONECTADO — SIP não integrado": status/última sync/vinculados/divergências/pedidos pendentes/fila+DLQ/logs/diagnóstico do servidor, sem número simulado
- [x] Configuração preparatória (provider/adaptador REST/webhook/CSV-XML/agente local, fonte oficial por domínio, `secret_ref` só com o nome — nunca o valor); salvar não conecta nem testa credencial
- [x] Reprocesso manual de falha/DLQ e solicitação de reconciliação via server functions, com resposta/erro real; fila idempotente com retry/DLQ/fora de ordem e anti dupla baixa por `external_ref` (Fase 20) no contrato
- [x] Checklist de informações do fabricante do SIP (docs API/arquivo, auth, homologação, IDs, preços/estoque/pedidos/cancelamento/devolução/ack, limites, suporte) e NexaPDV como adaptador futuro sem acoplar no oficial
- [ ] Aplicar a migration da Fase 21 em ambiente identificado com backup/restore/homologação (produção só com autorização separada); até lá a aba mostra erro honesto de migration ausente
- [ ] Ativar qualquer provider só nesta ordem: documentação do fabricante + credenciais no cofre do servidor + homologação registrada + autorização explícita — SIP segue NÃO integrado até lá

# Fase 22 — Promoções, ofertas e cupons (código entregue, migration não aplicada)

> Contrato em `docs/FASE22-PROMOCOES-CUPONS.md`.

- [x] Motor central em centavos (`promo-core`): %/fixo/preço promo/leve X pague Y/progressivo/combo/departamento/marca/relâmpago/primeira compra/cupom exclusivo/frete grátis/mínimo, prioridade/acumulação/grupo exclusivo, janela dias/horários no timezone da loja, nunca negativo
- [x] Cupom validado no servidor e na RPC `place_order_promo` sob lock (limites total/por cliente, expirado/inválido = rollback), snapshot em `order_promotions`, cancelamento libera uso uma vez
- [x] Admin Promoções: CRUD/duplicar/ativar/agendar/encerrar/preview/desempenho/banners-vitrines, alerta abaixo do custo só admin
- [x] Cliente: preço original real/condições/validade, campo cupom com economia estimada confirmada no fechamento, sem contador falso/escassez inventada; fallback promo legada `oldPrice`
- [ ] Aplicar migration `0013` em ambiente identificado com backup/restore/homologação e provar paridade SQL×motor, limites simultâneos e cancelamento (produção só autorização separada)

# Fase 23 — Checkout profissional (código entregue, migration não aplicada)

> Contrato em `docs/FASE23-CHECKOUT-PROFISSIONAL.md`.

- [x] Carrinho: desfazer remoção, indisponíveis/substituições, economia real, salvar/continuar, sync autenticado variação/peso com fallback legado honesto
- [x] Checkout 6 etapas, visitante mínimo + token, entrega/retirada, CEP ViaCEP, endereços salvos, instruções/substituição, revisão/reconfirmação
- [x] Servidor recalcula, price_changed sem criar pedido, idempotência+fingerprint, rate limit, WhatsApp do pedido persistido, abandono só com consentimento
- [ ] Aplicar `0014` em ambiente identificado com backup/restore/homologação (produção só com autorização separada)

# Fase 24 — Pagamentos, Pix, cartões e conciliação (código entregue, migration não aplicada, online DESATIVADO)

> Contrato em `docs/FASE24-PAGAMENTOS-CONCILIACAO.md`.

- [x] Camada modular de provedor (Pix QR/copia-cola, cartão hosted/tokenizado, débito se provedor, entrega/dinheiro-troco/retirada), nenhum provedor comercial selecionado/ativado, fake só em testes
- [x] Status financeiro separado do operacional; confirmação só webhook autenticado idempotente com conferência de valor ou manual presencial autorizado; Pix expirado/tardio exige revisão
- [x] Admin Pagamentos: transações/pendentes/taxas/bruto-líquido/reembolsos/conciliação/export CSV/auditoria, métodos habilitáveis com online bloqueado sem provedor
- [x] Sem PAN/CVV/credenciais, secrets servidor, sandbox/produção separados
- [ ] Aplicar `0015` em ambiente identificado com backup/restore/homologação; ativar provedor só com autorização do proprietário + credenciais + sandbox provado (produção separada)

# Fase 25 — Gestão e separação de pedidos (código entregue, migration não aplicada)

> Contrato em `docs/FASE25-GESTAO-SEPARACAO-PEDIDOS.md`.

- [x] Aba Pedidos operacional: tabela/Kanban, filtros estado/data/cliente/pagamento/entrega-retirada/responsável/prioridade, polling 15s + realtime como aceleração, alerta visual/sonoro opcional
- [x] Máquina operacional 11 estados separada do financeiro, legado mapeado/sincronizado, transições no banco com lock + versão (conflito = recarregar), portões de conferência/pagamento, cancelamento sem dupla reposição
- [x] Separação por departamento (solicitado/separado/estoque/EAN/obs, barcode, impressão), substituições reais nas 3 preferências com autorização do cliente e aprovação financeira da diferença, peso real com aprovação
- [x] Responsáveis/prioridade/notas internas só equipe/histórico auditável imutável
- [ ] Aplicar `0016` em ambiente identificado com backup/restore/homologação (produção só autorização separada); até lá painel mapeia legado e estado novo sem RPC é erro honesto

# Fase 26 — Meus Pedidos (código entregue, migration não aplicada)

> Contrato em `docs/FASE26-MEUS-PEDIDOS.md`.

- [x] Rota /meus-pedidos andamento/histórico/filtros, detalhe timeline real polling, comprovante, recompra preços atuais
- [x] Substituição aprovar/recusar, info confirmar/corrigir, cancelamento solicitação, avaliação pós-entrega, contato loja
- [x] Privacidade dono RLS/RPC, visitante token hash 90d revogável, sem notas internas; duplicidade local removida, despensa distinta
- [x] Notificações centro in-app; sem WhatsApp/e-mail/push não configurado
- [ ] Aplicar `0017` em ambiente identificado com backup/restore/homologação (produção só autorização separada)

# Fase 27 — Logística, regiões e entregadores (código entregue, migration não aplicada)

> Contrato em `docs/FASE27-LOGISTICA.md`.

- [x] Admin Logística: settings/slots/zones/closures (região ativa sem sobreposição, sem cobertura demonstrativa), fila por região, indicadores/ocupação reais
- [x] Entregadores com login vinculado sem admin, atribuição/reatribuição/sequência manual, área /entregador só com as próprias entregas
- [x] Iniciar/maps link/ocorrência/tentativa frustrada, código de recebimento com hash/validade/tentativas, confirmação manual com motivo, eventos imutáveis
- [ ] Aplicar `0018` em ambiente identificado com backup/restore/homologação (produção só autorização separada)

# Fase 28 — Painel Administrativo 2.0 (código entregue, sem migration nova)

> Contrato em `docs/FASE28-ADMIN-2.md`.

- [x] Shell menu lateral recolhível/drawer mobile, registry 17 módulos, deep-link ?modulo=, indisponíveis desabilitados com motivo sem UI falsa, admin.tsx fino, Produtos extraído
- [x] Dashboard real período/comparação/drilldown/alertas, confirmada vs recebido vs pendente honesto sem 0015, entregas do dia/atrasadas, estoque crítico/esgotado, export CSV
- [x] Configurações sem duplicar (marca leitura + atalhos fonte oficial), primitivas admin-ui/admin-export

# Fase 29 — RBAC e funcionários (código entregue, migration não aplicada)

> Contrato em `docs/FASE29-RBAC.md`.

- [x] Matriz 17 recursos × 8 ações, 9 cargos menor privilégio + personalizados, anti-elevação subconjunto, último proprietário protegido
- [x] Painel Funcionários/Logs, convite token hash, ativar/desativar/revogar, auditoria imutável, UI/servidor/RLS/storage
- [ ] Aplicar `0019` na fila de homologação 0008–0019 (produção só autorização separada); até lá admin legado mantém acesso e mutação RBAC é erro honesto

# Fase 30 — Favoritos e listas de compras (código entregue, migration 0021 aplicada no projeto novo)

> Contrato em `docs/FASE30-FAVORITOS-LISTAS.md`.

- [x] Favoritos com preço/disponibilidade atuais, variação desde o favorito e consentimento de alerta (volta ao estoque/queda de preço) sem nenhum envio — tela avisa que nenhum aviso será enviado por enquanto
- [x] Listas reutilizáveis (produto XOR manual, quantidade/nota/concluído, renomear/duplicar/arquivar/excluir), importação da despensa/último pedido/receita, estimado com preço atual declarando manual sem preço e fora-de-catálogo fora da soma
- [x] Compartilhamento só com conta: token devolvido uma vez, banco guarda só sha256, RPC `get_shared_list` sem PII (nome+itens), revogar/rotacionar mata o link, arquivada não é exposta
- [x] Visitante no aparelho com merge idempotente ao entrar (client_key, quantidade = maior valor nunca soma, consentimento OR, aparelho só limpa após gravar); indisponível sempre visível/rotulado e relatório nomeado do que ficou fora do carrinho
- [x] `0021` provada descartável e aplicada gslydyfzyzukxkpjzhxx; RLS/share/revogação provados, merge repetido nos testes

# Fase 31 — Minha Despensa 2.0 (código entregue, migration 0022 aplicada no projeto novo)

> Contrato em `docs/FASE31-MINHA-DESPENSA-2.md`.

- [x] Categorias domésticas, item produto/manual, qtd fracionada informada, unidade/mínimo/datas informadas/frequência/obs, arquivar
- [x] Consumo/ajuste/reposição com eventos; estimado só de consumo/frequência informada, compra não prova existência, dados insuficientes explícito
- [x] Alertas configuráveis acabando/mínimo/validade informada/recompra sem envio simulado; recomendações/receitas desligáveis
- [x] Pedido entregue importa uma vez (RPC idempotente), listas/favoritos/recorrências/receitas integrados, reposição e selecionados ao carrinho com relatório
- [x] RLS dono, visitante merge idempotente, exportar/excluir; `0022` descartável + aplicada gslydyfzyzukxkpjzhxx com smoke

# Fase 32 — Fidelidade e recorrências (entregue, migration 0023 aplicada)

> Contrato em `docs/FASE32-FIDELIDADE-RECORRENCIA.md`.

- [x] Admin Fidelidade e recorrências: regras acúmulo/resgate/validade (settings singleton), níveis Bronze–Diamante sem benefício fictício, recompensas, campanhas, recorrências/propostas e resgates (leitura), relatórios reais das RPCs
- [x] Scheduler manual pelo painel (admin + RBAC, service role só nessa RPC) com resultado real; status pg_cron honesto, nunca presumido
- [x] Cliente/checkout: saldo/nível/recompensas, recorrência multi-item custom, propostas confirmar/pular, resgate pontos+recompensa no checkout via place_order_loyalty
- [x] `0023` provada em Postgres descartável (cadeia completa, earn/resgate/reversão-dívida/proposta idempotente) e aplicada em gslydyfzyzukxkpjzhxx com smoke (210 produtos, resgate ligado, tiers inativos); pg_cron ausente no projeto = scheduler manual/externo, sem cobrança automática

# Fase 33 — CRM, segmentação e atendimento (entregue, migration 0024 aplicada)

> Contrato em `docs/FASE33-CRM-ATENDIMENTO.md`.

- [x] Admin Clientes/Notificações: histórico/ticket/frequência/última/pontos/chamados, PII mascarada sem edit/export, RBAC/RLS
- [x] Segmentos transparentes novos/recorrentes/inativos/carrinho abandonado/fidelidade/categoria/aniversário voluntário, sem inferir sensível
- [x] Campanhas oferta/cupom/reposição/aniversário/lembrete/fidelidade com agendamento/prévia/confirmação/cancelamento/relatório real
- [x] Marketing opt-in por canal separado do transacional, opt-out imediato, frequency cap/dedupe/outbox; externos desativados sem adapter/credencial, nunca sent simulado
- [x] Atendimento chamados/pedido/responsável/prioridade/mensagens/nota interna invisível ao cliente
- [x] `0024` provada descartável (cadeia completa, idempotente, smoke 18/18) e aplicada gslydyfzyzukxkpjzhxx com smoke real

# Fase 34 — Assistente de compras e inteligência comercial (entregue, migration 0025 aplicada)

> Contrato em `docs/FASE34-ASSISTENTE-COMPRAS.md`.

- [x] Rota /assistente conversacional estruturada (semanal R$200, churrasco, lasanha, econômicos, limpeza, alternativas), orçamento/pessoas/preferências/restrições voluntárias
- [x] Recomendações determinísticas identificadas, provedor IA desativado honestamente; servidor valida catálogo real, centavos, missing/warnings, alergia só dado cadastrado
- [x] Favoritos/histórico/despensa opt-in por IDs; carrinho/lista só com confirmação, nunca finaliza/paga/altera admin
- [x] Admin Relatórios: insights somente leitura (estoque baixo/esgotados/promo/populares reais), sugestões sem certeza nem alteração automática
- [x] Segurança: schemas strict sem preço do cliente, sanitização/anti-injection/PII mínima, rate limit memória+RPC quota, secret só nome no servidor, tetos de custo

# Fase 35 — PWA instalável (entregue, migration 0026 aplicada)

> Contrato em `docs/FASE35-PWA.md`.

- [x] Manifest/ícones white-label gerados no servidor, instalação prompt + manual por plataforma, banner discreto com snooze
- [x] SW versionado: estático cache-first, imagem pública SWR, navegação pública network-first; privado/autenticado/financeiro/pedido/admin nunca cacheia
- [x] Offline rotulado com último online; listas/rascunhos locais; checkout/pagamento/estoque nunca offline; update só com confirmação; logout limpa cache privado
- [x] Push voluntário por tópico/dispositivo (0026 RLS dono) desativado sem VAPID, tela honesta; aparelho real Android/iOS não validado nesta fase

# Fase 36 — BI e relatórios comerciais (entregue, migration 0027 aplicada)

> Contrato em `docs/FASE36-BI-RELATORIOS.md`.

- [x] RPC bi_report agregação servidor centavos/timezone loja, fórmulas no payload, comparação sem base=null, sem PII
- [x] Vendas bruto/desconto/líquido/confirmados/cancelados/recebidos/ticket/unidades, produto/categoria/depto/hora/dia semana
- [x] Financeiro custo atual rotulado sem snapshot + cobertura/margem subconjunto, taxas/frete/estornos, sem lucro líquido
- [x] Estoque giro/ruptura/mínimo/perdas/vencimentos, logística atrasos/ocupação, clientes/cupons/fidelidade/recorrência/carrinho
- [x] Dashboard Recharts filtros/drilldown/vazio, export CSV/XLS SpreadsheetML/PDF sem lib, reports.view proprietário/admin/financeiro
- [x] 0027 descartável cadeia completa + aplicada gslydyfzyzukxkpjzhxx smoke real

# Fase 37 — SEO, performance, escalabilidade e acessibilidade (entregue, migration 0029 aplicada)

> Contrato em `docs/FASE37-SEO-PERFORMANCE-ACESSIBILIDADE.md`.

- [x] SEO: seoHead único (título/descrição/OG/Twitter/canonical absoluto só com VITE_SITE_URL), /categoria/$slug e /ofertas SSR paginadas, produto por slug com Product/Offer real (sem rating), Recipe/BreadcrumbList/ItemList/GroceryStore, sitemap.xml dinâmico com lastmod real + robots.txt com disallows privados, ETag/304, redirects legados 301 (?cat=, plurais, barra final), noindex privados, 404 útil
- [x] Catálogo sob demanda: root leve (categorias+destaques teto 48+entrega+marca+contagens), cache único + getProductsByIds hidratando carrinho/favoritos/listas/despensa/receitas/assistente/recompra/recorrência/complementos/promoções, carrinho só remove ausência confirmada, facetas via RPC, seletores com busca paginada
- [x] Performance: painéis admin lazy (825k→25k chunk inicial), gaveta/PWA/toasts lazy (Header 343k→21k, home 433k→360k), srcset só do padrão real da mídia, hero fetchPriority; LCP/INP/CLS não medidos (sem ferramenta real neste ambiente)
- [x] WCAG 2.2 AA: skip link, landmarks/breadcrumb aria-current, contraste dark #ff5252/#171717 5,62:1 (claro #e00202/branco 5,03:1), foco 3px+forced-colors, reduced motion, th scope, labels de busca, alvos 44px
- [x] 0029 descartável cadeia completa + idempotente e aplicada gslydyfzyzukxkpjzhxx (210 ativos, contagens somam 210, 6 índices, facetas 88/0/3)

# Fase 38 — Hardening, LGPD e infraestrutura (entregue, migration 0030 aplicada)

> Contrato/relatório em `docs/FASE38-HARDENING-LGPD.md`.

- [x] Auditoria auth/RLS/app/secrets/LGPD com riscos por gravidade; correções: revogação remove admin legado, reserva só equipe TTL30, JSON-LD escapado, rate limit IP confiável fail-closed, cupom limitado, getCatalog interno, RPCs anon revogadas, headers CSP/HSTS, senha 10+, aceite termos versionado
- [x] MFA TOTP + revogar outras sessões na conta; enforcement AAL2 pendente até contas totais enrolarem/trocarem senhas transitórias
- [x] LGPD: privacy_requests assistida, consent_events append-only, export_my_data curado, retenção configurável + purge dry-run, política/termos rascunho validação jurídica
- [x] /healthz, redactForLog, .env.example/gitignore; backup/monitor não declarados sem evidência
- [x] 0030 descartável cadeia completa + aplicada gslydyfzyzukxkpjzhxx smoke real

# Fase 39 — SaaS multi-tenant: estrutura SaaS aditiva 0031 aplicada + auditoria (operação multi-empresa NÃO ativada)

> Contrato/auditoria em `docs/FASE39-SAAS-MULTITENANT.md`. Não reverte a loja única nem autoriza produção multi-empresa.

- [x] Auditoria por grep das migrations 0000–0030 + src: 100 tabelas, 20 com `store_id` (19 nullable, só `store_members` NOT NULL), 79 sem + `stores`; singletons globais (entrega/fidelidade/assistente/retenção), RBAC/funcionários/CRM/busca sem loja, nenhuma FK composta
- [x] RLS/RPC/storage/jobs/integrações auditados: autorização é `has_role(admin)`/RBAC global, `is_store_member` não protege tabela comercial, NULL = visível/vale p/ todas, bucket único sem prefixo por loja, pg_cron ausente, pagamento/ERP seguem desativados
- [x] Limites honestos registrados: queries vitrine/admin sem filtro de loja, cache/SW/localStorage sem tenant, branding `stores` desconectado (slug `nexxa-ecommerce` × `mercado-matos` da 0028; fonte real é `src/config/store.ts`), receitas estáticas no código
- [x] Plano incremental expand→contract (Etapas 0–6) com backup/restore provado, validação cross-tenant e rollback por flag/deploy; custos a avaliar sem número inventado (cópia × banco compartilhado × projeto por tenant)
- [ ] Decidir modelo (Etapa 0) e aprovar cada etapa separadamente; produção multi-tenant só com aprovação explícita — até lá outro mercado = cópia em deploy/banco próprios
- [x] Auditoria pós-implementação independente (UI/DB/servidor + cross-tenant descartável 90 checks): defeitos SaaS corrigidos, migration corretiva 0032 aplicada + smoke real; relatório `docs/AUDITORIA-FASE39-POS-IMPLEMENTACAO.md` — fase NÃO concluída como SaaS operante, 23 vazamentos de domínio global restantes p/ Etapas 1–3

# Auditoria de regressão global (29–30/12/2026, migration 0033 aplicada)

> Relatório completo em `docs/AUDITORIA-REGRESSAO-GLOBAL.md` (executado ×
> inspeção estática × pendente por área).

- [x] Checkout: estoque desconhecido (210/210 ativos `stock IS NULL`, política `confirm`) com aviso “estoque a confirmar” + confirmação explícita do cliente enviando `unknown_stock_confirmed`; policy/dados intactos; provado no descartável (recusa sem confirmação, pedido com confirmação)
- [x] Grants: migration `0033` revoga excessos de `anon`/`authenticated` (TRUNCATE 37/87 tabelas → 0), reconcede só o DML das policies, protege colunas sensíveis de `orders`/CRM/promoções; descartável cadeia 34/34 + 36/36 checks com dois tenants/RLS, aplicada no projeto do mercado com smoke de leitura
- [x] Pagamento presencial controlado por `payment_methods_config` no checkout e no `placeOrder` (desativado é recusado no servidor); online segue desativado sem provedor
- [x] Promoção automática estimada sem cupom com desconto separado (automático/cupom/mercadoria/frete/total); fidelidade com base subtotal − desconto de mercadoria; WhatsApp só com itens gravados (variação/peso); cache do catálogo por recência/TTL
- [x] Frontend: erro+retry em produtos/gates/conta/notificações sem salvar padrão, CEP do header persistido e usado, paginação clampada, `preview` via Wrangler sobre `.output` (não executado aqui: download do wrangler falhou)
- [x] RBAC granular nas server functions principais sem quebrar admin legado/proprietário; BI margem só com `costs.view` (servidor + banco)
- [x] Suíte 90 arquivos/1266 testes, tsc limpo, build ok, lint 0 erros (65 warnings), `format:check` novo passando
- [ ] Pendências: isolamento SaaS não ativado (outro mercado = cópia própria), `pg_cron` não presumido (scheduler manual/externo), decisão do proprietário sobre `duplicate_booking`, fidelidade legada (mínimo da UI não confirmado na RPC), RBAC ainda gradual onde RLS/RPC exige admin legado, defaults futuros de `supabase_admin`
