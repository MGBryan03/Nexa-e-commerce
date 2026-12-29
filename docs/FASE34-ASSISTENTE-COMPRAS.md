# Fase 34 — Assistente de compras

Assistente **determinístico** sobre o catálogo real da loja: nenhum
provedor de IA está habilitado, contratado ou implementado nesta fase.
Toda resposta declara `mode: "deterministic"` e `providerEnabled: false`.
Migration `0025_fase34_assistente_compras.sql` **não aplicada** por esta
frente — aplicação é do coordenador, depois da 0024, em ambiente
explicitamente identificado, com backup/restore provado e homologação;
produção exige autorização explícita separada e nunca o banco oficial
do NexaPDV.

## Entregue (unidades 1–2)

- Core puro `src/lib/assistant-core.ts` + schemas strict
  `src/lib/assistant-schemas.ts` (unidade 1): objetivos `weekly`,
  `barbecue`, `lasagna`, `economical`, `cleaning`, `alternatives`,
  `custom`; plano só com produto ativo e estoque conhecido > 0 ou
  desconhecido, promoção só com `oldPrice > price`, restrição alimentar
  só com atributo cadastrado `=== true`, alergia só com alergênicos
  cadastrados sem o termo (sem cadastro, exclui e avisa).
- Server functions `src/lib/assistant.functions.ts` (unidade 2):
  - `getAssistantStatus()` — público; `providerEnabled: false` sempre
    (não há adapter), `providerConfigured` só indica presença de
    configuração, limites e teto mensal. Nunca devolve nome do
    provedor, `secret_ref` nem segredo.
  - `requestAssistantPlan({ data: { request?, personalization?, text? } })`
    — valida schema strict (campo desconhecido é erro; nenhum preço,
    total ou estoque é aceito do cliente), sanitiza o texto e minimiza
    PII, aplica rate limit no servidor, carrega o catálogo real via
    `getCatalog()` e monta o plano com `buildAssistantPlan` no backend.
    Texto livre passa pelo parser determinístico; campo estruturado
    prevalece e listas de preferência/restrição somam.
  - `getAssistantAdminInsights({ data: { lowStockThreshold?, limit? } })`
    — `requireSupabaseAuth` + `assertPermission(..., "dashboard.view")`;
    catálogo real + agregados `best_sellers` do servidor (só totais por
    produto, sem dado de cliente; vazio sem base mínima, sem número
    inventado) alimentam `buildAdminInsights`. Agregado enviado pelo
    cliente não é aceito. A fonte dos agregados vai declarada na
    resposta (`best_sellers` / `catalog_popularity` / `none`).

## Arquitetura do provedor (desligado)

- Interface `AssistantProvider` com único implementador
  `DisabledAssistantProvider`, que sempre recusa
  (`AssistantProviderDisabledError`). O fluxo tenta o provedor por
  arquitetura e qualquer falha cai para o plano determinístico
  identificado — nunca para plano inventado nem erro disfarçado de IA.
- Configuração só por **nomes** no ambiente do servidor:
  `ASSISTANT_AI_PROVIDER` (nome do provedor),
  `ASSISTANT_AI_SECRET_REF` (nome da variável/cofre onde o segredo
  viverá — nunca o segredo), `ASSISTANT_AI_COST_CAP_CENTS_MONTH` e
  `ASSISTANT_AI_COST_CAP_CENTS_PER_REQUEST` (tetos em centavos; zerado =
  sem gasto autorizado). Sem os quatro, `providerConfigured` é `false`.
  Mesmo com os quatro, nada liga sem adapter implementado e homologado.
- O segredo, quando existir, vive só no servidor: nunca no frontend, na
  resposta, no banco (`assistant_settings.secret_ref` guarda só o nome)
  ou em log.

## Ativação futura (checklist, fora desta fase)

1. Escolher provedor/modelo e preço contratado; estimar custo com
   `estimateProviderCostCents` (core) e definir tetos mensal/por
   requisição realistas.
2. Guardar a credencial no cofre do servidor e apontar
   `ASSISTANT_AI_SECRET_REF` para o nome dela; preencher
   `assistant_settings` (provider, secret_ref, tetos) por
   `settings.edit` — o banco barra ligar sem provider + secret_ref +
   tetos > 0 (CHECK + trigger).
3. Implementar o adapter de `AssistantProvider` no servidor: timeout,
   retry limitado, contagem de tokens/custo por requisição com corte ao
   atingir teto, e fallback determinístico em qualquer falha.
4. Revalidar a saída produto a produto contra o catálogo (só
   `productId`/`quantity` existentes); preço, total, estoque e promoção
   sempre recalculados no servidor. Saída fora do catálogo é descartada.
5. Homologar com casos de prompt injection, restrição alimentar e
   orçamento antes de `provider_enabled = true`; monitorar
   `assistant_usage_events` e custo real contra o teto.

## Custos

Hoje: **R$ 0** — sem provedor, sem chamada externa, sem token. Os tetos
(`cost_cap_cents_month`, `cost_cap_cents_per_request`, env espelho)
nascem zerados e funcionam como trava: provedor não liga com teto zero.
Nenhum preço de provedor é presumido no código.

## Segurança

- **Prompt injection**: texto da pessoa é sanitizado (frases de injeção
  removidas, aviso no plano) e o catálogo é **dado, nunca instrução** —
  nome/descrição de produto não redirecionam o assistente. O prompt de
  sistema do provedor futuro (`ASSISTANT_PROVIDER_SYSTEM_PROMPT`) fixa
  isso e limita a resposta a IDs/quantidades do catálogo.
- **PII**: e-mail, CPF/CNPJ/RG, cartão, telefone e CEP são minimizados
  do texto livre antes de qualquer uso. Nada de texto, IP ou PII é
  gravado: `assistant_usage_events` guarda só `key_hash` (sha256 do IP,
  calculado no servidor), `goal`, `mode` e `created_at`.
- **Rate limit**: padrão 30 pedidos/hora por chave
  (`ASSISTANT_RATE_LIMIT_PER_HOUR` no servidor;
  `assistant_settings.rate_limit_per_hour` como teto no banco). Janela
  deslizante em memória (`AssistantRateLimiter`) + quota persistente
  `assistant_consume_quota` (SECURITY DEFINER, `search_path` fixo,
  advisory lock por chave, retenção de 7 dias da chave) quando a 0025
  estiver aplicada; sem a migration, vale só a memória do processo e a
  fonte é declarada no retorno (`quotaSource`). A RPC tem EXECUTE para
  anon/authenticated porque o servidor chama com a chave publicável;
  chamada direta só consome quota da chave escolhida (hash validado,
  limite limitado, nenhum dado exposto).
- **Banco**: `assistant_settings` sob RLS (`settings.view` lê,
  `settings.edit` edita, via `has_permission` da 0019 ou admin legado;
  sem INSERT/DELETE para authenticated, singleton protegido por
  trigger, mudança auditada em `rbac_audit_log` sem segredo/secret_ref).
  `assistant_usage_events` sem acesso direto de anon/authenticated
  (RLS ligada, nenhuma policy, nenhum grant).
- **Preço/total**: nunca do cliente nem de provedor futuro — sempre do
  catálogo atual no servidor, em centavos.

## Limites conhecidos

- Sem a migration 0025 aplicada: status e plano funcionam
  (determinístico, catálogo real), rate limit só em memória por
  processo (não compartilhado entre instâncias) e nenhum uso é
  registrado no banco.
- `best_sellers` devolve no máximo os 24 produtos mais vendidos de 30
  dias e nada com menos de 3 pedidos válidos; insights de popularidade
  refletem esse recorte, declarado na resposta.
- Personalização (favoritos/histórico/despensa) entra só como IDs
  informados pelo cliente logado na requisição; o servidor não lê
  favoritos/despensa por conta própria nesta fase.
- Quantidades são sugestões ajustáveis; ingrediente/alergênico só do
  cadastro — confira o rótulo.


## Homologação 29/12/2026

Migration `0025` aplicada em `gslydyfzyzukxkpjzhxx`; smoke real: 210 produtos, `provider_enabled=false`, rate limit 30/h, quota 2 permitiu 2 e bloqueou a 3ª (eventos de smoke removidos).
