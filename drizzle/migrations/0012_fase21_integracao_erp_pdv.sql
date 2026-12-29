-- Fase 21 — Integração ERP/PDV (unidade B: base de sincronização).
--
-- Incremental e NÃO destrutiva: nenhuma tabela/coluna é apagada. Cria a
-- infraestrutura do contrato docs/SINCRONIZACAO-NEXAPDV.md (§2 vínculos,
-- §3 fonte oficial por campo, §5 inbox/outbox idempotente, §8
-- reconciliação, §9 credencial por loja sem segredo no banco):
--   integration_connections       conexão por loja/provedor + authority
--   integration_entity_links      local_id <-> external_id (+sku/ean)
--   integration_outbox / _inbox   eventos idempotentes, retry e DLQ
--   integration_logs              auditoria sem segredo e sem PII
--   integration_reconciliation_*  runs e divergências calculáveis
--
-- ATENÇÃO AO DEPLOY: migration NÃO aplicada em nenhum ambiente por esta
-- frente. Aplicar somente em ambiente explicitamente identificado, após
-- backup lógico com restore provado e homologação (regra do projeto,
-- mesma da 0008–0011); produção exige autorização explícita separada e
-- nunca o banco oficial do NexaPDV. ORDEM: aplicar DEPOIS da 0011
-- (Fase 20) — o estoque inbound usa record_external_stock_movement /
-- external_ref da 0011 (wrapper apply_integration_stock_movement). O
-- corpo plpgsql do wrapper só resolve a função da 0011 em tempo de
-- execução, mas o trigger de devolução sobre stock_movements só é
-- criado se a tabela já existir (bloco guardado no fim); sem a 0011,
-- estoque inbound e order.returned simplesmente não funcionam — não
-- inventar saldo nem contornar o ledger.
--
-- Decisões desta fase:
--   * Nenhuma conexão nasce ligada: status padrão 'disconnected' e o
--     CHECK barra 'connected' sem homologated_at + docs_received +
--     credentials_configured. Configurar não é homologar; homologar
--     não é ligar em produção (autorização separada, contrato §9/§10).
--   * Segredo NUNCA mora aqui: secret_ref guarda só o NOME da variável/
--     cofre (padrão MAIÚSCULO_COM_UNDERSCORE), config é jsonb SEM chave
--     de segredo (CHECK recursivo) e payload/log idem. O valor vive em
--     variável de ambiente/cofre do servidor, fora do banco e do git.
--   * authority é jsonb por domínio (catalog/price/promo/stock/orders)
--     com valor 'nexxa' (local manda), 'erp' (sistema externo manda) ou
--     'shared' (ambos editam, conflito por versão — contrato §4).
--     Domínio ausente = 'nexxa'. Preço base do ERP + promoção local é
--     {"price":"erp","promo":"nexxa"} (contrato §3).
--   * Evento só é enfileirado para conexão existente e NÃO
--     'disconnected' da mesma loja (store_id NULL na conexão = vale
--     para todas as lojas). Desligado não acumula fila: religar passa
--     por reconciliação (§8), não por replay de meses de evento.
--   * Payload de pedido NÃO carrega dado pessoal (sem nome, telefone,
--     endereço, observação ou user_id): só ids, referências de item
--     (produto/variação/sku/ean), quantidades e totais em CENTAVOS.
--     Custo (product_costs) nunca entra em payload, log ou fila.
--   * Escrita é RPC SECURITY DEFINER ou service_role; admin lê tudo e
--     configura conexão/vínculo pela RLS, mas não escreve fila/log/run
--     direto via PostgREST (requeue e reconciliação são RPC auditada).

-- ---------------------------------------------------------------------------
-- Validadores jsonb (CHECK): authority conhecida e ausência de segredo.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.integration_authority_is_valid(_authority jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE SET search_path = public AS $$
DECLARE k text; v text;
BEGIN
  IF _authority IS NULL OR jsonb_typeof(_authority) <> 'object' THEN
    RETURN false;
  END IF;
  FOR k, v IN SELECT key, value #>> '{}' FROM jsonb_each(_authority) LOOP
    IF k NOT IN ('catalog', 'price', 'promo', 'stock', 'orders') THEN
      RETURN false;
    END IF;
    IF v NOT IN ('nexxa', 'erp', 'shared') THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END $$;
REVOKE EXECUTE ON FUNCTION public.integration_authority_is_valid(jsonb)
  FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.integration_authority_is_valid(jsonb)
  TO authenticated, service_role;

-- Chave de segredo em qualquer nível do jsonb (config/payload/log).
-- Lista por nome normalizado (minúsculas, sem separador): cobre as
-- grafias usuais sem barrar campo legítimo como 'secret_ref' (que é só
-- o nome da referência) ou 'credentials_configured' (flag booleana).
CREATE OR REPLACE FUNCTION public.integration_jsonb_has_secret_keys(_value jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE SET search_path = public AS $$
DECLARE k text; v jsonb; normalized text;
BEGIN
  IF _value IS NULL THEN RETURN false; END IF;
  IF jsonb_typeof(_value) = 'object' THEN
    FOR k, v IN SELECT key, value FROM jsonb_each(_value) LOOP
      normalized := regexp_replace(lower(k), '[^a-z0-9]', '', 'g');
      IF normalized IN ('password', 'passwd', 'secret', 'clientsecret',
          'token', 'accesstoken', 'refreshtoken', 'apikey', 'apisecret',
          'authorization', 'privatekey', 'credential', 'credentials',
          'hmacsecret', 'webhooksecret', 'sessioncookie', 'cookie') THEN
        RETURN true;
      END IF;
      IF public.integration_jsonb_has_secret_keys(v) THEN RETURN true; END IF;
    END LOOP;
  ELSIF jsonb_typeof(_value) = 'array' THEN
    FOR v IN SELECT value FROM jsonb_array_elements(_value) LOOP
      IF public.integration_jsonb_has_secret_keys(v) THEN RETURN true; END IF;
    END LOOP;
  END IF;
  RETURN false;
END $$;
REVOKE EXECUTE ON FUNCTION public.integration_jsonb_has_secret_keys(jsonb)
  FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.integration_jsonb_has_secret_keys(jsonb)
  TO authenticated, service_role;

-- Fonte oficial de um domínio (ausente = 'nexxa', o padrão local).
CREATE OR REPLACE FUNCTION public.integration_authority_for(
  _authority jsonb, _domain text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT coalesce(_authority ->> _domain, 'nexxa')
$$;
REVOKE EXECUTE ON FUNCTION public.integration_authority_for(jsonb, text)
  FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.integration_authority_for(jsonb, text)
  TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Conexões: uma linha por integração configurada (loja × provedor).
-- Várias conexões por loja são permitidas (ex.: ERP + PDV separados);
-- cada uma tem fila, vínculo e authority próprios.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.integration_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid REFERENCES public.stores(id) ON DELETE SET NULL,
  name text NOT NULL CHECK (char_length(trim(name)) BETWEEN 2 AND 120),
  provider text NOT NULL
    CHECK (provider IN ('sip', 'nexapdv', 'generic_erp', 'generic_pdv')),
  adapter text NOT NULL
    CHECK (adapter IN ('rest', 'webhook', 'file', 'local_agent')),
  status text NOT NULL DEFAULT 'disconnected'
    CHECK (status IN ('disconnected', 'configured', 'homologation',
                      'connected', 'error')),
  authority jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (public.integration_authority_is_valid(authority)),
  -- Só o NOME da variável/cofre (ex.: NEXAPDV_API_SECRET). Valor de
  -- segredo aqui é defeito: o padrão barra espaço, '=' e minúscula.
  secret_ref text
    CHECK (secret_ref IS NULL OR secret_ref ~ '^[A-Z][A-Z0-9_]{2,127}$'),
  config jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(config) = 'object'
           AND NOT public.integration_jsonb_has_secret_keys(config)),
  docs_received boolean NOT NULL DEFAULT false,
  credentials_configured boolean NOT NULL DEFAULT false,
  homologated_at timestamptz,
  last_sync_at timestamptz,
  last_error text CHECK (last_error IS NULL OR char_length(last_error) <= 1000),
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- 'connected' exige homologação registrada + documentação recebida +
  -- credencial configurada. Sem as três, no máximo 'homologation'.
  CONSTRAINT integration_connections_connected_requires_homologation CHECK (
    status <> 'connected'
    OR (homologated_at IS NOT NULL AND docs_received AND credentials_configured))
);
CREATE INDEX IF NOT EXISTS integration_connections_store_idx
  ON public.integration_connections (store_id, status);
CREATE INDEX IF NOT EXISTS integration_connections_active_idx
  ON public.integration_connections (status) WHERE status <> 'disconnected';

REVOKE ALL ON public.integration_connections FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.integration_connections
  TO authenticated;
GRANT ALL ON public.integration_connections TO service_role;
ALTER TABLE public.integration_connections ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Integrações: admin lê" ON public.integration_connections;
CREATE POLICY "Integrações: admin lê" ON public.integration_connections
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Integrações: admin configura" ON public.integration_connections;
CREATE POLICY "Integrações: admin configura" ON public.integration_connections
  FOR INSERT TO authenticated
  WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Integrações: admin edita" ON public.integration_connections;
CREATE POLICY "Integrações: admin edita" ON public.integration_connections
  FOR UPDATE TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')))
  WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Integrações: admin apaga" ON public.integration_connections;
CREATE POLICY "Integrações: admin apaga" ON public.integration_connections
  FOR DELETE TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
DROP TRIGGER IF EXISTS integration_connections_updated_at
  ON public.integration_connections;
CREATE TRIGGER integration_connections_updated_at BEFORE UPDATE
  ON public.integration_connections
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Vínculos de entidade (contrato §2): external_id é a chave depois de
-- criado; sku/ean são auxílio de casamento inicial, nunca nome parecido.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.integration_entity_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL
    REFERENCES public.integration_connections(id) ON DELETE CASCADE,
  entity_type text NOT NULL
    CHECK (entity_type IN ('product', 'variant', 'category', 'order',
                           'customer', 'stock')),
  local_id text NOT NULL CHECK (char_length(local_id) BETWEEN 1 AND 200),
  external_id text CHECK (external_id IS NULL
                          OR char_length(external_id) BETWEEN 1 AND 200),
  sku text CHECK (sku IS NULL OR char_length(sku) BETWEEN 1 AND 80),
  ean text CHECK (ean IS NULL OR ean ~ '^[0-9]{8,14}$'),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('ok', 'pending', 'conflict', 'error')),
  last_synced_version bigint NOT NULL DEFAULT 0
    CHECK (last_synced_version >= 0),
  last_synced_hash text
    CHECK (last_synced_hash IS NULL OR char_length(last_synced_hash) <= 128),
  last_synced_at timestamptz,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(metadata) = 'object'
           AND NOT public.integration_jsonb_has_secret_keys(metadata)),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT integration_entity_links_local_key
    UNIQUE (connection_id, entity_type, local_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS integration_entity_links_external_key
  ON public.integration_entity_links (connection_id, entity_type, external_id)
  WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS integration_entity_links_sku_idx
  ON public.integration_entity_links (connection_id, sku) WHERE sku IS NOT NULL;
CREATE INDEX IF NOT EXISTS integration_entity_links_ean_idx
  ON public.integration_entity_links (connection_id, ean) WHERE ean IS NOT NULL;

REVOKE ALL ON public.integration_entity_links FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.integration_entity_links
  TO authenticated;
GRANT ALL ON public.integration_entity_links TO service_role;
ALTER TABLE public.integration_entity_links ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Vínculos integração: admin lê"
  ON public.integration_entity_links;
CREATE POLICY "Vínculos integração: admin lê"
  ON public.integration_entity_links
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Vínculos integração: admin configura"
  ON public.integration_entity_links;
CREATE POLICY "Vínculos integração: admin configura"
  ON public.integration_entity_links
  FOR INSERT TO authenticated
  WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Vínculos integração: admin edita"
  ON public.integration_entity_links;
CREATE POLICY "Vínculos integração: admin edita"
  ON public.integration_entity_links
  FOR UPDATE TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')))
  WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Vínculos integração: admin apaga"
  ON public.integration_entity_links;
CREATE POLICY "Vínculos integração: admin apaga"
  ON public.integration_entity_links
  FOR DELETE TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
DROP TRIGGER IF EXISTS integration_entity_links_updated_at
  ON public.integration_entity_links;
CREATE TRIGGER integration_entity_links_updated_at BEFORE UPDATE
  ON public.integration_entity_links
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Outbox (nós -> externo) e inbox (externo -> nós). Entrega pelo menos
-- uma vez: event_id + idempotency_key únicos por conexão tornam replay
-- ack sem efeito. sequence ordena por conexão/entidade (outbox:
-- identidade global monotônica; inbox: sequência do remetente).
-- Status: pending/processing/sent/acked/retry/dead_letter no fluxo
-- normal; duplicate/stale registram replay e evento fora de ordem.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.integration_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL
    REFERENCES public.integration_connections(id) ON DELETE CASCADE,
  event_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  idempotency_key text NOT NULL
    CHECK (char_length(idempotency_key) BETWEEN 8 AND 200),
  event_type text NOT NULL CHECK (char_length(event_type) BETWEEN 3 AND 80),
  entity_type text NOT NULL
    CHECK (entity_type IN ('product', 'variant', 'category', 'order',
                           'customer', 'stock')),
  entity_id text NOT NULL CHECK (char_length(entity_id) BETWEEN 1 AND 200),
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'sent', 'acked', 'retry',
                      'dead_letter', 'duplicate', 'stale')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 8 CHECK (max_attempts BETWEEN 1 AND 50),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  locked_by text CHECK (locked_by IS NULL OR char_length(locked_by) <= 120),
  last_error text CHECK (last_error IS NULL OR char_length(last_error) <= 1000),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(payload) = 'object'
           AND NOT public.integration_jsonb_has_secret_keys(payload)),
  payload_hash text CHECK (payload_hash IS NULL
                           OR char_length(payload_hash) <= 128),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  acked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT integration_outbox_idempotency_key
    UNIQUE (connection_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS integration_outbox_claim_idx
  ON public.integration_outbox (connection_id, status, next_attempt_at, sequence);
CREATE INDEX IF NOT EXISTS integration_outbox_entity_idx
  ON public.integration_outbox (connection_id, entity_type, entity_id, sequence);

CREATE TABLE IF NOT EXISTS public.integration_inbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL
    REFERENCES public.integration_connections(id) ON DELETE CASCADE,
  event_id uuid NOT NULL,
  idempotency_key text NOT NULL
    CHECK (char_length(idempotency_key) BETWEEN 8 AND 200),
  event_type text NOT NULL CHECK (char_length(event_type) BETWEEN 3 AND 80),
  entity_type text NOT NULL
    CHECK (entity_type IN ('product', 'variant', 'category', 'order',
                           'customer', 'stock')),
  entity_id text NOT NULL CHECK (char_length(entity_id) BETWEEN 1 AND 200),
  sequence bigint CHECK (sequence IS NULL OR sequence >= 0),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'sent', 'acked', 'retry',
                      'dead_letter', 'duplicate', 'stale')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 8 CHECK (max_attempts BETWEEN 1 AND 50),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  locked_by text CHECK (locked_by IS NULL OR char_length(locked_by) <= 120),
  last_error text CHECK (last_error IS NULL OR char_length(last_error) <= 1000),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(payload) = 'object'
           AND NOT public.integration_jsonb_has_secret_keys(payload)),
  payload_hash text CHECK (payload_hash IS NULL
                           OR char_length(payload_hash) <= 128),
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT integration_inbox_event_key UNIQUE (connection_id, event_id),
  CONSTRAINT integration_inbox_idempotency_key
    UNIQUE (connection_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS integration_inbox_claim_idx
  ON public.integration_inbox (connection_id, status, next_attempt_at, received_at);
CREATE INDEX IF NOT EXISTS integration_inbox_entity_idx
  ON public.integration_inbox (connection_id, entity_type, entity_id, sequence);

-- Fila é escrita só por RPC/service: admin lê, nunca insere/edita direto.
REVOKE ALL ON public.integration_outbox, public.integration_inbox
  FROM PUBLIC, anon;
GRANT SELECT ON public.integration_outbox, public.integration_inbox
  TO authenticated;
GRANT ALL ON public.integration_outbox, public.integration_inbox
  TO service_role;
ALTER TABLE public.integration_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integration_inbox ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Outbox integração: admin lê" ON public.integration_outbox;
CREATE POLICY "Outbox integração: admin lê" ON public.integration_outbox
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Inbox integração: admin lê" ON public.integration_inbox;
CREATE POLICY "Inbox integração: admin lê" ON public.integration_inbox
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
DROP TRIGGER IF EXISTS integration_outbox_updated_at ON public.integration_outbox;
CREATE TRIGGER integration_outbox_updated_at BEFORE UPDATE
  ON public.integration_outbox
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
DROP TRIGGER IF EXISTS integration_inbox_updated_at ON public.integration_inbox;
CREATE TRIGGER integration_inbox_updated_at BEFORE UPDATE
  ON public.integration_inbox
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Logs de integração: auditoria operacional. Sem segredo (CHECK) e sem
-- PII por construção das RPCs (só ids/tipos/motivos curtos). Sobrevive à
-- exclusão da conexão (SET NULL) para a trilha não sumir junto.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.integration_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id uuid
    REFERENCES public.integration_connections(id) ON DELETE SET NULL,
  level text NOT NULL DEFAULT 'info'
    CHECK (level IN ('debug', 'info', 'warn', 'error')),
  event_type text CHECK (event_type IS NULL
                         OR char_length(event_type) BETWEEN 3 AND 80),
  entity_type text CHECK (entity_type IS NULL OR entity_type IN
    ('product', 'variant', 'category', 'order', 'customer', 'stock')),
  entity_id text CHECK (entity_id IS NULL
                        OR char_length(entity_id) BETWEEN 1 AND 200),
  message text NOT NULL CHECK (char_length(trim(message)) BETWEEN 3 AND 1000),
  details jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(details) = 'object'
           AND NOT public.integration_jsonb_has_secret_keys(details)),
  actor_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS integration_logs_connection_idx
  ON public.integration_logs (connection_id, created_at DESC);
CREATE INDEX IF NOT EXISTS integration_logs_level_idx
  ON public.integration_logs (level, created_at DESC);

REVOKE ALL ON public.integration_logs FROM PUBLIC, anon;
GRANT SELECT ON public.integration_logs TO authenticated;
GRANT ALL ON public.integration_logs TO service_role;
ALTER TABLE public.integration_logs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Logs integração: admin lê" ON public.integration_logs;
CREATE POLICY "Logs integração: admin lê" ON public.integration_logs
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));

-- ---------------------------------------------------------------------------
-- Reconciliação (contrato §8): run registrado + divergências. Sem
-- snapshot do lado externo, só o calculável localmente entra (vínculo
-- ausente/duplicado/órfão, sku/ean divergente); divergência de saldo ou
-- preço contra o ERP exige o snapshot dele e nunca é inventada aqui.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.integration_reconciliation_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL
    REFERENCES public.integration_connections(id) ON DELETE CASCADE,
  scope text NOT NULL DEFAULT 'links'
    CHECK (scope IN ('links', 'catalog', 'stock', 'orders', 'full')),
  status text NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'completed', 'failed', 'cancelled')),
  summary jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(summary) = 'object'
           AND NOT public.integration_jsonb_has_secret_keys(summary)),
  last_error text CHECK (last_error IS NULL OR char_length(last_error) <= 1000),
  started_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT integration_reconciliation_runs_finished_after_started
    CHECK (finished_at IS NULL OR finished_at >= started_at)
);
CREATE INDEX IF NOT EXISTS integration_reconciliation_runs_connection_idx
  ON public.integration_reconciliation_runs (connection_id, started_at DESC);

CREATE TABLE IF NOT EXISTS public.integration_reconciliation_divergences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL
    REFERENCES public.integration_reconciliation_runs(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL
    REFERENCES public.integration_connections(id) ON DELETE CASCADE,
  entity_type text NOT NULL
    CHECK (entity_type IN ('product', 'variant', 'category', 'order',
                           'customer', 'stock')),
  local_id text CHECK (local_id IS NULL
                       OR char_length(local_id) BETWEEN 1 AND 200),
  external_id text CHECK (external_id IS NULL
                          OR char_length(external_id) BETWEEN 1 AND 200),
  divergence_type text NOT NULL
    CHECK (divergence_type IN ('missing_link', 'duplicate_link',
      'missing_external', 'missing_local', 'field_mismatch',
      'stale_version', 'hash_mismatch', 'sku_mismatch', 'ean_mismatch')),
  severity text NOT NULL DEFAULT 'warn'
    CHECK (severity IN ('info', 'warn', 'error')),
  status text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'resolved', 'ignored')),
  details jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(details) = 'object'
           AND NOT public.integration_jsonb_has_secret_keys(details)),
  resolved_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS integration_divergences_run_key
  ON public.integration_reconciliation_divergences
  (run_id, divergence_type, entity_type,
   (coalesce(local_id, '')), (coalesce(external_id, '')));
CREATE INDEX IF NOT EXISTS integration_divergences_open_idx
  ON public.integration_reconciliation_divergences (connection_id, status)
  WHERE status = 'open';

REVOKE ALL ON public.integration_reconciliation_runs,
  public.integration_reconciliation_divergences FROM PUBLIC, anon;
GRANT SELECT ON public.integration_reconciliation_runs TO authenticated;
-- Divergência o admin resolve/ignora (UPDATE); criar é só a RPC do run.
GRANT SELECT, UPDATE ON public.integration_reconciliation_divergences
  TO authenticated;
GRANT ALL ON public.integration_reconciliation_runs,
  public.integration_reconciliation_divergences TO service_role;
ALTER TABLE public.integration_reconciliation_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integration_reconciliation_divergences ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Reconciliação: admin lê runs"
  ON public.integration_reconciliation_runs;
CREATE POLICY "Reconciliação: admin lê runs"
  ON public.integration_reconciliation_runs
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Reconciliação: admin lê divergências"
  ON public.integration_reconciliation_divergences;
CREATE POLICY "Reconciliação: admin lê divergências"
  ON public.integration_reconciliation_divergences
  FOR SELECT TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')));
DROP POLICY IF EXISTS "Reconciliação: admin resolve divergências"
  ON public.integration_reconciliation_divergences;
CREATE POLICY "Reconciliação: admin resolve divergências"
  ON public.integration_reconciliation_divergences
  FOR UPDATE TO authenticated
  USING ((select public.has_role((select auth.uid()), 'admin')))
  WITH CHECK ((select public.has_role((select auth.uid()), 'admin')));
DROP TRIGGER IF EXISTS integration_reconciliation_runs_updated_at
  ON public.integration_reconciliation_runs;
CREATE TRIGGER integration_reconciliation_runs_updated_at BEFORE UPDATE
  ON public.integration_reconciliation_runs
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
DROP TRIGGER IF EXISTS integration_divergences_updated_at
  ON public.integration_reconciliation_divergences;
CREATE TRIGGER integration_divergences_updated_at BEFORE UPDATE
  ON public.integration_reconciliation_divergences
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Operador de integração: despachante/receptor são server-to-server
-- (service_role, nunca browser); admin só nas ações de painel (requeue,
-- reconciliação). Mesmo desenho do assert_stock_operator da 0011.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.assert_integration_service()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF coalesce(auth.role(), '') <> 'service_role' THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.assert_integration_service()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_integration_service() TO service_role;

CREATE OR REPLACE FUNCTION public.assert_integration_operator()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF coalesce(auth.role(), '') = 'service_role' THEN RETURN; END IF;
  IF auth.uid() IS NULL OR NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.assert_integration_operator()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_integration_operator() TO service_role;

CREATE OR REPLACE FUNCTION public.integration_payload_hash(_payload jsonb)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT encode(sha256(convert_to(coalesce(_payload, '{}'::jsonb)::text, 'UTF8')), 'hex')
$$;
REVOKE EXECUTE ON FUNCTION public.integration_payload_hash(jsonb)
  FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.integration_payload_hash(jsonb) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.log_integration_event(
  _connection_id uuid, _level text, _event_type text, _entity_type text,
  _entity_id text, _message text, _details jsonb DEFAULT '{}'::jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE lid uuid;
BEGIN
  INSERT INTO public.integration_logs
    (connection_id, level, event_type, entity_type, entity_id, message,
     details, actor_id)
  VALUES (_connection_id, coalesce(_level, 'info'), _event_type, _entity_type,
    _entity_id, left(coalesce(nullif(trim(_message), ''), 'integration event'), 1000),
    coalesce(_details, '{}'::jsonb), auth.uid())
  RETURNING id INTO lid;
  RETURN lid;
END $$;
REVOKE ALL ON FUNCTION public.log_integration_event(
  uuid, text, text, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.log_integration_event(
  uuid, text, text, text, text, text, jsonb) TO service_role;

-- Backoff exponencial com teto: 30s, 60s, 120s, ... até 1h. O jitter é
-- do despachante (não determinístico aqui de propósito, p/ teste).
CREATE OR REPLACE FUNCTION public.integration_backoff_seconds(_attempts integer)
RETURNS integer LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT least(3600, (30 * power(2, greatest(coalesce(_attempts, 1) - 1, 0)))::integer)
$$;
REVOKE EXECUTE ON FUNCTION public.integration_backoff_seconds(integer)
  FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.integration_backoff_seconds(integer)
  TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Enfileirar evento de saída (idempotente). Replay com a mesma
-- idempotency_key (ou event_id) devolve a linha existente com
-- duplicate=true e payload_mismatch se o conteúdo divergir — nunca
-- cria segundo evento nem sobrescreve o primeiro (contrato §5).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enqueue_integration_event(
  _connection_id uuid, _event_type text, _entity_type text,
  _entity_id text, _payload jsonb, _idempotency_key text,
  _event_id uuid DEFAULT NULL, _max_attempts integer DEFAULT 8)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE conn public.integration_connections; row_out public.integration_outbox;
  payload jsonb := coalesce(_payload, '{}'::jsonb); hash text;
BEGIN
  PERFORM public.assert_integration_service();
  SELECT * INTO conn FROM public.integration_connections WHERE id = _connection_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'connection_not_found'; END IF;
  IF coalesce(trim(_event_type), '') = '' OR coalesce(trim(_entity_id), '') = ''
     OR coalesce(trim(_idempotency_key), '') = '' THEN
    RAISE EXCEPTION 'invalid_event';
  END IF;
  IF jsonb_typeof(payload) <> 'object'
     OR public.integration_jsonb_has_secret_keys(payload) THEN
    RAISE EXCEPTION 'invalid_payload';
  END IF;
  IF pg_column_size(payload) > 65536 THEN RAISE EXCEPTION 'payload_too_large'; END IF;
  hash := public.integration_payload_hash(payload);
  INSERT INTO public.integration_outbox
    (connection_id, event_id, idempotency_key, event_type, entity_type,
     entity_id, payload, payload_hash, max_attempts)
  VALUES (_connection_id, coalesce(_event_id, gen_random_uuid()),
    trim(_idempotency_key), trim(_event_type), _entity_type, trim(_entity_id),
    payload, hash, least(greatest(coalesce(_max_attempts, 8), 1), 50))
  ON CONFLICT DO NOTHING
  RETURNING * INTO row_out;
  IF row_out.id IS NOT NULL THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', false,
      'outbox_id', row_out.id, 'event_id', row_out.event_id,
      'status', row_out.status, 'sequence', row_out.sequence);
  END IF;
  SELECT * INTO row_out FROM public.integration_outbox
  WHERE (connection_id = _connection_id
         AND idempotency_key = trim(_idempotency_key))
     OR (_event_id IS NOT NULL AND event_id = _event_id)
  ORDER BY created_at LIMIT 1;
  RETURN jsonb_build_object('ok', true, 'duplicate', true,
    'outbox_id', row_out.id, 'event_id', row_out.event_id,
    'status', row_out.status, 'sequence', row_out.sequence,
    'payload_mismatch', row_out.payload_hash IS DISTINCT FROM hash);
END $$;
REVOKE ALL ON FUNCTION public.enqueue_integration_event(
  uuid, text, text, text, jsonb, text, uuid, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_integration_event(
  uuid, text, text, text, jsonb, text, uuid, integer) TO service_role;

-- ---------------------------------------------------------------------------
-- Claim do despachante: FOR UPDATE SKIP LOCKED (dois despachantes nunca
-- pegam o mesmo evento), respeita next_attempt_at, recupera processing
-- travado (lock vencido) e NÃO entrega evento de uma entidade antes do
-- anterior dela ainda pendente (ordem por entidade preservada).
-- attempts incrementa no claim; ack/fail decidem o destino.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.claim_integration_outbox(
  _connection_id uuid DEFAULT NULL, _limit integer DEFAULT 20,
  _worker_id text DEFAULT 'dispatcher',
  _lock_timeout_seconds integer DEFAULT 300)
RETURNS SETOF public.integration_outbox
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM public.assert_integration_service();
  RETURN QUERY
  UPDATE public.integration_outbox o
  SET status = 'processing', attempts = o.attempts + 1,
      locked_at = now(), locked_by = left(coalesce(_worker_id, 'dispatcher'), 120)
  WHERE o.id IN (
    SELECT c.id FROM public.integration_outbox c
    WHERE (_connection_id IS NULL OR c.connection_id = _connection_id)
      AND ((c.status IN ('pending', 'retry') AND c.next_attempt_at <= now())
           OR (c.status = 'processing'
               AND c.locked_at < now() - make_interval(
                     secs => greatest(coalesce(_lock_timeout_seconds, 300), 30))))
      AND NOT EXISTS (
        SELECT 1 FROM public.integration_outbox earlier
        WHERE earlier.connection_id = c.connection_id
          AND earlier.entity_type = c.entity_type
          AND earlier.entity_id = c.entity_id
          AND earlier.sequence < c.sequence
          AND earlier.status IN ('pending', 'retry', 'processing'))
    ORDER BY c.sequence
    FOR UPDATE SKIP LOCKED
    LIMIT least(greatest(coalesce(_limit, 20), 1), 200))
  RETURNING o.*;
END $$;
REVOKE ALL ON FUNCTION public.claim_integration_outbox(uuid, integer, text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_integration_outbox(uuid, integer, text, integer)
  TO service_role;

-- Ack: só depois de o destino persistir (contrato §5). Repetir ack é
-- duplicate sem efeito. external_id devolvido pelo destino grava/
-- atualiza o vínculo da entidade na mesma transação.
CREATE OR REPLACE FUNCTION public.ack_integration_outbox(
  _outbox_id uuid, _external_id text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE row_out public.integration_outbox;
BEGIN
  PERFORM public.assert_integration_service();
  SELECT * INTO row_out FROM public.integration_outbox
  WHERE id = _outbox_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'outbox_not_found'; END IF;
  IF row_out.status = 'acked' THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'outbox_id', row_out.id, 'status', row_out.status);
  END IF;
  IF row_out.status = 'dead_letter' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'dead_letter',
      'outbox_id', row_out.id, 'status', row_out.status);
  END IF;
  UPDATE public.integration_outbox
  SET status = 'acked', sent_at = coalesce(sent_at, now()), acked_at = now(),
      locked_at = NULL, locked_by = NULL, last_error = NULL
  WHERE id = _outbox_id RETURNING * INTO row_out;
  UPDATE public.integration_connections
  SET last_sync_at = now(), last_error = NULL
  WHERE id = row_out.connection_id;
  IF coalesce(trim(_external_id), '') <> '' THEN
    INSERT INTO public.integration_entity_links
      (connection_id, entity_type, local_id, external_id, status,
       last_synced_hash, last_synced_at)
    VALUES (row_out.connection_id, row_out.entity_type, row_out.entity_id,
      trim(_external_id), 'ok', row_out.payload_hash, now())
    ON CONFLICT (connection_id, entity_type, local_id) DO UPDATE
      SET external_id = EXCLUDED.external_id, status = 'ok',
          last_synced_hash = EXCLUDED.last_synced_hash,
          last_synced_at = now();
  END IF;
  RETURN jsonb_build_object('ok', true, 'duplicate', false,
    'outbox_id', row_out.id, 'status', row_out.status);
END $$;
REVOKE ALL ON FUNCTION public.ack_integration_outbox(uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ack_integration_outbox(uuid, text)
  TO service_role;

-- Fail: retry com backoff exponencial até max_attempts, depois
-- dead_letter visível ao operador. Erro não-retentável (4xx de
-- contrato) vai direto para a DLQ, sem queimar tentativa à toa.
CREATE OR REPLACE FUNCTION public.fail_integration_outbox(
  _outbox_id uuid, _error text, _retryable boolean DEFAULT true)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE row_out public.integration_outbox; dead boolean; next_at timestamptz;
BEGIN
  PERFORM public.assert_integration_service();
  SELECT * INTO row_out FROM public.integration_outbox
  WHERE id = _outbox_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'outbox_not_found'; END IF;
  IF row_out.status IN ('acked', 'dead_letter') THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'outbox_id', row_out.id, 'status', row_out.status);
  END IF;
  dead := NOT coalesce(_retryable, true)
          OR row_out.attempts >= row_out.max_attempts;
  next_at := now() + make_interval(
    secs => public.integration_backoff_seconds(row_out.attempts));
  UPDATE public.integration_outbox
  SET status = CASE WHEN dead THEN 'dead_letter' ELSE 'retry' END,
      next_attempt_at = CASE WHEN dead THEN next_attempt_at ELSE next_at END,
      locked_at = NULL, locked_by = NULL,
      last_error = left(coalesce(nullif(trim(_error), ''), 'dispatch_failed'), 1000)
  WHERE id = _outbox_id RETURNING * INTO row_out;
  UPDATE public.integration_connections
  SET last_error = row_out.last_error WHERE id = row_out.connection_id;
  PERFORM public.log_integration_event(row_out.connection_id,
    CASE WHEN dead THEN 'error' ELSE 'warn' END, row_out.event_type,
    row_out.entity_type, row_out.entity_id,
    CASE WHEN dead THEN 'Evento de integração foi para dead-letter.'
         ELSE 'Falha ao despachar evento de integração; nova tentativa agendada.' END,
    jsonb_build_object('outbox_id', row_out.id, 'attempts', row_out.attempts,
      'max_attempts', row_out.max_attempts, 'error', row_out.last_error));
  RETURN jsonb_build_object('ok', true, 'duplicate', false,
    'outbox_id', row_out.id, 'status', row_out.status,
    'attempts', row_out.attempts, 'next_attempt_at', row_out.next_attempt_at);
END $$;
REVOKE ALL ON FUNCTION public.fail_integration_outbox(uuid, text, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fail_integration_outbox(uuid, text, boolean)
  TO service_role;

-- Requeue manual (admin ou service): devolve DLQ/retry/travado para a
-- fila com attempts zerado, auditado em integration_logs. Evento já
-- acked não volta (replay de efeito confirmado é proibido).
CREATE OR REPLACE FUNCTION public.requeue_integration_outbox(
  _outbox_id uuid, _reason text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE row_out public.integration_outbox;
BEGIN
  PERFORM public.assert_integration_operator();
  SELECT * INTO row_out FROM public.integration_outbox
  WHERE id = _outbox_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'outbox_not_found'; END IF;
  IF row_out.status = 'acked' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'already_acked',
      'outbox_id', row_out.id, 'status', row_out.status);
  END IF;
  IF row_out.status = 'pending' THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'outbox_id', row_out.id, 'status', row_out.status);
  END IF;
  UPDATE public.integration_outbox
  SET status = 'pending', attempts = 0, next_attempt_at = now(),
      locked_at = NULL, locked_by = NULL, last_error = NULL
  WHERE id = _outbox_id RETURNING * INTO row_out;
  PERFORM public.log_integration_event(row_out.connection_id, 'warn',
    row_out.event_type, row_out.entity_type, row_out.entity_id,
    'Evento de saída reenfileirado manualmente.',
    jsonb_build_object('outbox_id', row_out.id,
      'reason', left(coalesce(_reason, ''), 500)));
  RETURN jsonb_build_object('ok', true, 'duplicate', false,
    'outbox_id', row_out.id, 'status', row_out.status);
END $$;
REVOKE ALL ON FUNCTION public.requeue_integration_outbox(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.requeue_integration_outbox(uuid, text)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.requeue_integration_inbox(
  _inbox_id uuid, _reason text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE row_in public.integration_inbox;
BEGIN
  PERFORM public.assert_integration_operator();
  SELECT * INTO row_in FROM public.integration_inbox
  WHERE id = _inbox_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'inbox_not_found'; END IF;
  IF row_in.status IN ('acked', 'duplicate', 'stale') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'already_processed',
      'inbox_id', row_in.id, 'status', row_in.status);
  END IF;
  IF row_in.status = 'pending' THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true,
      'inbox_id', row_in.id, 'status', row_in.status);
  END IF;
  UPDATE public.integration_inbox
  SET status = 'pending', attempts = 0, next_attempt_at = now(),
      locked_at = NULL, locked_by = NULL, last_error = NULL,
      processed_at = NULL
  WHERE id = _inbox_id RETURNING * INTO row_in;
  PERFORM public.log_integration_event(row_in.connection_id, 'warn',
    row_in.event_type, row_in.entity_type, row_in.entity_id,
    'Evento de entrada reenfileirado manualmente.',
    jsonb_build_object('inbox_id', row_in.id,
      'reason', left(coalesce(_reason, ''), 500)));
  RETURN jsonb_build_object('ok', true, 'duplicate', false,
    'inbox_id', row_in.id, 'status', row_in.status);
END $$;
REVOKE ALL ON FUNCTION public.requeue_integration_inbox(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.requeue_integration_inbox(uuid, text)
  TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Registrar evento recebido (idempotente, tolera fora de ordem):
--   * mesmo event_id/idempotency_key -> duplicate, sem reaplicar;
--   * sequence <= maior sequence já acked da entidade (ou <=
--     last_synced_version do vínculo) -> stale, ack sem efeito;
--   * senão entra 'pending' para o processador aplicar e dar ack.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_integration_inbox(
  _connection_id uuid, _event_id uuid, _idempotency_key text,
  _event_type text, _entity_type text, _entity_id text,
  _sequence bigint DEFAULT NULL, _payload jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE conn public.integration_connections; row_in public.integration_inbox;
  payload jsonb := coalesce(_payload, '{}'::jsonb); hash text;
  applied_sequence bigint; link_version bigint; stale boolean := false;
BEGIN
  PERFORM public.assert_integration_service();
  SELECT * INTO conn FROM public.integration_connections WHERE id = _connection_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'connection_not_found'; END IF;
  IF _event_id IS NULL OR coalesce(trim(_idempotency_key), '') = ''
     OR coalesce(trim(_event_type), '') = ''
     OR coalesce(trim(_entity_id), '') = '' THEN
    RAISE EXCEPTION 'invalid_event';
  END IF;
  IF jsonb_typeof(payload) <> 'object'
     OR public.integration_jsonb_has_secret_keys(payload) THEN
    RAISE EXCEPTION 'invalid_payload';
  END IF;
  IF pg_column_size(payload) > 65536 THEN RAISE EXCEPTION 'payload_too_large'; END IF;
  hash := public.integration_payload_hash(payload);
  SELECT * INTO row_in FROM public.integration_inbox
  WHERE connection_id = _connection_id
    AND (event_id = _event_id OR idempotency_key = trim(_idempotency_key))
  ORDER BY received_at LIMIT 1;
  IF FOUND THEN
    PERFORM public.log_integration_event(_connection_id, 'warn', _event_type,
      _entity_type, trim(_entity_id),
      'Evento de entrada duplicado ignorado (replay).',
      jsonb_build_object('inbox_id', row_in.id, 'event_id', _event_id,
        'payload_mismatch', row_in.payload_hash IS DISTINCT FROM hash));
    RETURN jsonb_build_object('ok', true, 'duplicate', true, 'stale', false,
      'inbox_id', row_in.id, 'status', row_in.status,
      'payload_mismatch', row_in.payload_hash IS DISTINCT FROM hash);
  END IF;
  IF _sequence IS NOT NULL THEN
    SELECT max(sequence) INTO applied_sequence FROM public.integration_inbox
    WHERE connection_id = _connection_id AND entity_type = _entity_type
      AND entity_id = trim(_entity_id) AND status = 'acked';
    SELECT max(last_synced_version) INTO link_version
    FROM public.integration_entity_links
    WHERE connection_id = _connection_id AND entity_type = _entity_type
      AND external_id = trim(_entity_id);
    stale := _sequence <= coalesce(applied_sequence, -1)
             OR _sequence <= coalesce(nullif(link_version, 0), -1);
  END IF;
  INSERT INTO public.integration_inbox
    (connection_id, event_id, idempotency_key, event_type, entity_type,
     entity_id, sequence, status, payload, payload_hash, processed_at)
  VALUES (_connection_id, _event_id, trim(_idempotency_key), trim(_event_type),
    _entity_type, trim(_entity_id), _sequence,
    CASE WHEN stale THEN 'stale' ELSE 'pending' END, payload, hash,
    CASE WHEN stale THEN now() ELSE NULL END)
  ON CONFLICT DO NOTHING
  RETURNING * INTO row_in;
  IF row_in.id IS NULL THEN
    -- Corrida entre dois receptores: quem perdeu lê a linha vencedora.
    SELECT * INTO row_in FROM public.integration_inbox
    WHERE connection_id = _connection_id
      AND (event_id = _event_id OR idempotency_key = trim(_idempotency_key))
    ORDER BY received_at LIMIT 1;
    RETURN jsonb_build_object('ok', true, 'duplicate', true, 'stale', false,
      'inbox_id', row_in.id, 'status', row_in.status);
  END IF;
  IF stale THEN
    PERFORM public.log_integration_event(_connection_id, 'warn', _event_type,
      _entity_type, trim(_entity_id),
      'Evento de entrada fora de ordem ignorado (versão antiga).',
      jsonb_build_object('inbox_id', row_in.id, 'sequence', _sequence,
        'applied_sequence', applied_sequence, 'link_version', link_version));
  END IF;
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'stale', stale,
    'inbox_id', row_in.id, 'status', row_in.status);
END $$;
REVOKE ALL ON FUNCTION public.record_integration_inbox(
  uuid, uuid, text, text, text, text, bigint, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_integration_inbox(
  uuid, uuid, text, text, text, text, bigint, jsonb) TO service_role;

-- ---------------------------------------------------------------------------
-- Estoque inbound (externo -> nós): NÃO escreve saldo direto. Resolve o
-- vínculo external_id -> produto/variação local e delega ao ledger da
-- Fase 20 (record_external_stock_movement, migration 0011), idempotente
-- pelo external_ref 'integration:<conexão>:<event_id>' — replay de
-- webhook, retry ou requeue nunca baixa o físico duas vezes, e a trava
-- erp_source_of_truth='nexapdv' da 0011 continua valendo (authority
-- stock='erp' aqui deve andar junto daquela configuração; este wrapper
-- não a contorna). Venda online já baixada aqui NÃO deve voltar como
-- movimento externo (anti dupla contagem, contrato §6).
-- Pré-requisito: 0011 aplicada antes da 0012. Sem ela, a chamada falha
-- em tempo de execução e o evento fica em retry/DLQ — nunca saldo
-- inventado.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_integration_stock_movement(
  _connection_id uuid, _event_id uuid, _idempotency_key text,
  _external_product_id text, _movement_type text, _qty_delta numeric,
  _sequence bigint DEFAULT NULL, _reason text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE recorded jsonb; inbox_id uuid; link public.integration_entity_links;
  local_product_id text; local_variant_id text; result jsonb;
  external_ref text;
BEGIN
  PERFORM public.assert_integration_service();
  recorded := public.record_integration_inbox(_connection_id, _event_id,
    _idempotency_key, 'stock.movement', 'stock', _external_product_id,
    _sequence, jsonb_build_object('movement_type', _movement_type,
      'qty_delta', _qty_delta, 'external_product_id', _external_product_id));
  inbox_id := (recorded ->> 'inbox_id')::uuid;
  IF coalesce((recorded ->> 'duplicate')::boolean, false)
     OR coalesce((recorded ->> 'stale')::boolean, false) THEN
    RETURN recorded || jsonb_build_object('applied', false);
  END IF;
  SELECT * INTO link FROM public.integration_entity_links
  WHERE connection_id = _connection_id
    AND entity_type IN ('product', 'variant')
    AND external_id = _external_product_id
  ORDER BY CASE entity_type WHEN 'variant' THEN 0 ELSE 1 END
  LIMIT 1;
  IF NOT FOUND THEN
    UPDATE public.integration_inbox
    SET status = 'dead_letter', processed_at = now(),
        last_error = 'link_not_found'
    WHERE id = inbox_id;
    PERFORM public.log_integration_event(_connection_id, 'error',
      'stock.movement', 'stock', _external_product_id,
      'Movimento de estoque externo sem vínculo local; não aplicado.',
      jsonb_build_object('inbox_id', inbox_id));
    RETURN jsonb_build_object('ok', false, 'applied', false,
      'error', 'link_not_found', 'inbox_id', inbox_id,
      'status', 'dead_letter');
  END IF;
  IF link.entity_type = 'variant' THEN
    local_variant_id := link.local_id;
    SELECT product_id INTO local_product_id FROM public.product_variants
    WHERE id = local_variant_id;
    IF local_product_id IS NULL THEN
      UPDATE public.integration_inbox
      SET status = 'dead_letter', processed_at = now(),
          last_error = 'link_not_found'
      WHERE id = inbox_id;
      RETURN jsonb_build_object('ok', false, 'applied', false,
        'error', 'link_not_found', 'inbox_id', inbox_id,
        'status', 'dead_letter');
    END IF;
  ELSE
    local_product_id := link.local_id;
    local_variant_id := NULL;
  END IF;
  external_ref := 'integration:' || _connection_id::text || ':' || _event_id::text;
  BEGIN
    result := public.record_external_stock_movement(
      local_product_id, local_variant_id, _movement_type, _qty_delta,
      external_ref, _reason,
      jsonb_build_object('integration_connection_id', _connection_id,
        'integration_event_id', _event_id,
        'external_product_id', _external_product_id));
  EXCEPTION WHEN OTHERS THEN
    UPDATE public.integration_inbox
    SET attempts = attempts + 1,
        status = CASE WHEN attempts + 1 >= max_attempts
                      THEN 'dead_letter' ELSE 'retry' END,
        next_attempt_at = now() + make_interval(
          secs => public.integration_backoff_seconds(attempts + 1)),
        last_error = left(SQLERRM, 1000)
    WHERE id = inbox_id;
    RETURN jsonb_build_object('ok', false, 'applied', false,
      'error', left(SQLERRM, 200), 'inbox_id', inbox_id);
  END;
  IF NOT coalesce((result ->> 'ok')::boolean, false) THEN
    UPDATE public.integration_inbox
    SET status = 'dead_letter', processed_at = now(),
        last_error = left(coalesce(result ->> 'error', 'stock_rejected'), 1000)
    WHERE id = inbox_id;
    PERFORM public.log_integration_event(_connection_id, 'error',
      'stock.movement', 'stock', _external_product_id,
      'Ledger de estoque recusou o movimento externo; não aplicado.',
      jsonb_build_object('inbox_id', inbox_id,
        'error', result ->> 'error'));
    RETURN jsonb_build_object('ok', false, 'applied', false,
      'error', result ->> 'error', 'inbox_id', inbox_id,
      'status', 'dead_letter');
  END IF;
  UPDATE public.integration_inbox
  SET status = 'acked', processed_at = now(), last_error = NULL
  WHERE id = inbox_id;
  UPDATE public.integration_entity_links
  SET status = 'ok', last_synced_at = now(),
      last_synced_version = greatest(last_synced_version,
                                     coalesce(_sequence, 0))
  WHERE id = link.id;
  UPDATE public.integration_connections
  SET last_sync_at = now(), last_error = NULL WHERE id = _connection_id;
  RETURN jsonb_build_object('ok', true, 'applied', true,
    'duplicate', coalesce((result ->> 'duplicate')::boolean, false),
    'inbox_id', inbox_id, 'status', 'acked',
    'movement_id', result ->> 'movement_id',
    'external_ref', external_ref);
END $$;
REVOKE ALL ON FUNCTION public.apply_integration_stock_movement(
  uuid, uuid, text, text, text, numeric, bigint, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_integration_stock_movement(
  uuid, uuid, text, text, text, numeric, bigint, text) TO service_role;

-- ---------------------------------------------------------------------------
-- Reconciliação calculável localmente (admin ou service): registra o
-- run e as divergências de vínculo — produto ativo sem vínculo, vínculo
-- órfão, sku/ean duplicado entre vínculos, sku/ean divergente do
-- cadastro. Nada é corrigido em silêncio: divergência fica 'open' para
-- o operador resolver/ignorar. Escopos catalog/stock/orders/full rodam
-- a mesma base de vínculos e declaram no summary que o snapshot
-- externo não foi recebido (comparar saldo/preço exige o outro lado).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.start_integration_reconciliation(
  _connection_id uuid, _scope text DEFAULT 'links')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE conn public.integration_connections; run_id uuid;
  scope text := coalesce(nullif(trim(_scope), ''), 'links');
  checked_products integer := 0; checked_links integer := 0;
  counts jsonb;
BEGIN
  PERFORM public.assert_integration_operator();
  IF scope NOT IN ('links', 'catalog', 'stock', 'orders', 'full') THEN
    RAISE EXCEPTION 'invalid_scope';
  END IF;
  SELECT * INTO conn FROM public.integration_connections
  WHERE id = _connection_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'connection_not_found'; END IF;
  INSERT INTO public.integration_reconciliation_runs
    (connection_id, scope, status, started_by)
  VALUES (_connection_id, scope, 'running', auth.uid())
  RETURNING id INTO run_id;

  SELECT count(*) INTO checked_products FROM public.products p
  WHERE p.active AND (conn.store_id IS NULL OR p.store_id = conn.store_id);
  SELECT count(*) INTO checked_links FROM public.integration_entity_links
  WHERE connection_id = _connection_id;

  -- Produto ativo da loja sem vínculo nesta conexão (teto de 1000
  -- linhas por run; o summary conta o total real).
  INSERT INTO public.integration_reconciliation_divergences
    (run_id, connection_id, entity_type, local_id, divergence_type,
     severity, details)
  SELECT run_id, _connection_id, 'product', p.id, 'missing_link', 'warn',
    jsonb_build_object('sku', p.sku, 'ean', p.ean, 'store_id', p.store_id)
  FROM public.products p
  WHERE p.active AND (conn.store_id IS NULL OR p.store_id = conn.store_id)
    AND NOT EXISTS (SELECT 1 FROM public.integration_entity_links l
      WHERE l.connection_id = _connection_id AND l.entity_type = 'product'
        AND l.local_id = p.id)
  ORDER BY p.id LIMIT 1000
  ON CONFLICT DO NOTHING;

  -- Vínculo apontando para produto que não existe mais localmente.
  INSERT INTO public.integration_reconciliation_divergences
    (run_id, connection_id, entity_type, local_id, external_id,
     divergence_type, severity, details)
  SELECT run_id, _connection_id, 'product', l.local_id, l.external_id,
    'missing_local', 'error',
    jsonb_build_object('sku', l.sku, 'ean', l.ean)
  FROM public.integration_entity_links l
  WHERE l.connection_id = _connection_id AND l.entity_type = 'product'
    AND NOT EXISTS (SELECT 1 FROM public.products p WHERE p.id = l.local_id)
  ON CONFLICT DO NOTHING;

  -- Vínculo de produto sem external_id: casamento inicial incompleto.
  INSERT INTO public.integration_reconciliation_divergences
    (run_id, connection_id, entity_type, local_id, divergence_type,
     severity, details)
  SELECT run_id, _connection_id, 'product', l.local_id, 'missing_external',
    'warn', jsonb_build_object('sku', l.sku, 'ean', l.ean)
  FROM public.integration_entity_links l
  WHERE l.connection_id = _connection_id AND l.entity_type = 'product'
    AND l.external_id IS NULL
  ON CONFLICT DO NOTHING;

  -- SKU/EAN repetido entre vínculos da mesma conexão: casamento
  -- ambíguo, nunca resolver por nome (contrato §2).
  INSERT INTO public.integration_reconciliation_divergences
    (run_id, connection_id, entity_type, local_id, divergence_type,
     severity, details)
  SELECT run_id, _connection_id, 'product', min(l.local_id),
    'duplicate_link', 'error',
    jsonb_build_object('field', 'sku', 'sku', l.sku, 'links', count(*),
      'local_ids', jsonb_agg(l.local_id ORDER BY l.local_id))
  FROM public.integration_entity_links l
  WHERE l.connection_id = _connection_id AND l.entity_type = 'product'
    AND l.sku IS NOT NULL
  GROUP BY l.sku HAVING count(*) > 1
  ON CONFLICT DO NOTHING;
  INSERT INTO public.integration_reconciliation_divergences
    (run_id, connection_id, entity_type, local_id, divergence_type,
     severity, details)
  SELECT run_id, _connection_id, 'product', min(l.local_id),
    'duplicate_link', 'warn',
    jsonb_build_object('field', 'ean', 'ean', l.ean, 'links', count(*),
      'local_ids', jsonb_agg(l.local_id ORDER BY l.local_id))
  FROM public.integration_entity_links l
  WHERE l.connection_id = _connection_id AND l.entity_type = 'product'
    AND l.ean IS NOT NULL
  GROUP BY l.ean HAVING count(*) > 1
  ON CONFLICT DO NOTHING;

  -- SKU/EAN do vínculo divergente do cadastro local.
  INSERT INTO public.integration_reconciliation_divergences
    (run_id, connection_id, entity_type, local_id, external_id,
     divergence_type, severity, details)
  SELECT run_id, _connection_id, 'product', l.local_id, l.external_id,
    'sku_mismatch', 'warn',
    jsonb_build_object('link_sku', l.sku, 'product_sku', p.sku)
  FROM public.integration_entity_links l
  JOIN public.products p ON p.id = l.local_id
  WHERE l.connection_id = _connection_id AND l.entity_type = 'product'
    AND l.sku IS NOT NULL AND p.sku IS NOT NULL AND l.sku <> p.sku
  ON CONFLICT DO NOTHING;
  INSERT INTO public.integration_reconciliation_divergences
    (run_id, connection_id, entity_type, local_id, external_id,
     divergence_type, severity, details)
  SELECT run_id, _connection_id, 'product', l.local_id, l.external_id,
    'ean_mismatch', 'warn',
    jsonb_build_object('link_ean', l.ean, 'product_ean', p.ean)
  FROM public.integration_entity_links l
  JOIN public.products p ON p.id = l.local_id
  WHERE l.connection_id = _connection_id AND l.entity_type = 'product'
    AND l.ean IS NOT NULL AND p.ean IS NOT NULL AND l.ean <> p.ean
  ON CONFLICT DO NOTHING;

  SELECT coalesce(jsonb_object_agg(divergence_type, total), '{}'::jsonb)
  INTO counts
  FROM (SELECT divergence_type, count(*) AS total
        FROM public.integration_reconciliation_divergences
        WHERE run_id = run_id GROUP BY divergence_type) grouped;

  UPDATE public.integration_reconciliation_runs
  SET status = 'completed', finished_at = now(),
      summary = jsonb_build_object(
        'scope', scope,
        'checked_products', checked_products,
        'checked_links', checked_links,
        'divergences', counts,
        'external_snapshot_received', false,
        'note', 'Divergências calculáveis localmente (vínculos). '
                || 'Preço/estoque contra o ERP exigem snapshot externo.')
  WHERE id = run_id;
  PERFORM public.log_integration_event(_connection_id, 'info',
    'reconciliation.completed', NULL, NULL,
    'Reconciliação de integração concluída.',
    jsonb_build_object('run_id', run_id, 'scope', scope,
      'divergences', counts));
  RETURN jsonb_build_object('ok', true, 'run_id', run_id,
    'status', 'completed', 'scope', scope,
    'checked_products', checked_products, 'checked_links', checked_links,
    'divergences', counts, 'external_snapshot_received', false);
END $$;
REVOKE ALL ON FUNCTION public.start_integration_reconciliation(uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.start_integration_reconciliation(uuid, text)
  TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Enfileiramento por trigger (mesma transação da alteração local,
-- contrato §5). Helpers internos: conexões elegíveis da loja e payload
-- de pedido sem PII / de produto sem custo.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.integration_enqueue_for_store(
  _store_id uuid, _event_type text, _entity_type text, _entity_id text,
  _payload jsonb, _idempotency_key text, _authority_domain text DEFAULT NULL)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE conn record; enqueued integer := 0;
BEGIN
  FOR conn IN
    SELECT id, authority FROM public.integration_connections
    WHERE status <> 'disconnected'
      AND (store_id IS NULL OR store_id = _store_id)
    ORDER BY created_at
  LOOP
    -- Domínio com fonte oficial externa não gera evento de saída:
    -- quem manda é o ERP; ecoar a alteração local criaria loop.
    IF _authority_domain IS NOT NULL
       AND public.integration_authority_for(conn.authority, _authority_domain)
           = 'erp' THEN
      CONTINUE;
    END IF;
    INSERT INTO public.integration_outbox
      (connection_id, idempotency_key, event_type, entity_type, entity_id,
       payload, payload_hash)
    VALUES (conn.id, _idempotency_key, _event_type, _entity_type,
      _entity_id, coalesce(_payload, '{}'::jsonb),
      public.integration_payload_hash(_payload))
    ON CONFLICT DO NOTHING;
    IF FOUND THEN enqueued := enqueued + 1; END IF;
  END LOOP;
  RETURN enqueued;
END $$;
REVOKE ALL ON FUNCTION public.integration_enqueue_for_store(
  uuid, text, text, text, jsonb, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.integration_enqueue_for_store(
  uuid, text, text, text, jsonb, text, text) TO service_role;

-- Payload de pedido: ids, itens snapshot (referências), totais em
-- centavos. Nada de dado pessoal nem custo — o ERP recebe o mínimo
-- para separar/conferir; entrega continua sendo dado do Nexxa.
CREATE OR REPLACE FUNCTION public.integration_order_payload(
  _order_id uuid, _event_type text, _previous_status text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE o public.orders; items jsonb;
BEGIN
  SELECT * INTO o FROM public.orders WHERE id = _order_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'order_item_id', i.id,
      'product_id', i.product_id,
      'variant_id', i.variant_id,
      'sku', i.sku,
      'ean', i.ean,
      'product_name', i.product_name,
      'quantity', i.quantity,
      'sale_mode', i.sale_mode,
      'estimated_grams', i.estimated_grams,
      'actual_grams', i.actual_grams,
      'unit_price_cents', round(i.unit_price * 100)::bigint,
      'subtotal_cents', round(i.subtotal * 100)::bigint)
    ORDER BY i.id), '[]'::jsonb)
  INTO items FROM public.order_items i WHERE i.order_id = _order_id;
  RETURN jsonb_build_object(
    'event_type', _event_type,
    'order_id', o.id,
    'order_number', o.order_number,
    'store_id', o.store_id,
    'status', o.status,
    'previous_status', _previous_status,
    'payment_method', o.payment_method,
    'delivery_date', o.delivery_date,
    'delivery_slot', o.delivery_slot,
    'subtotal_cents', round(o.subtotal * 100)::bigint,
    'delivery_fee_cents', round(o.delivery_fee * 100)::bigint,
    'discount_cents', round(o.discount * 100)::bigint,
    'total_cents', round(o.total * 100)::bigint,
    'items', items,
    'occurred_at', now());
END $$;
REVOKE ALL ON FUNCTION public.integration_order_payload(uuid, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.integration_order_payload(uuid, text, text)
  TO service_role;

-- order.created: constraint trigger DEFERRED — dispara no commit,
-- quando order_items já existem na transação do place_order. Sem isso
-- o evento sairia com itens vazios.
CREATE OR REPLACE FUNCTION public.integration_enqueue_order_created()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM public.integration_enqueue_for_store(
    NEW.store_id, 'order.created', 'order', NEW.id::text,
    public.integration_order_payload(NEW.id, 'order.created'),
    'order:' || NEW.id::text || ':created', NULL);
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.integration_enqueue_order_created()
  FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS orders_integration_created ON public.orders;
CREATE CONSTRAINT TRIGGER orders_integration_created
  AFTER INSERT ON public.orders
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.integration_enqueue_order_created();

-- order.status_changed / order.cancelled a cada transição real.
CREATE OR REPLACE FUNCTION public.integration_enqueue_order_status()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE event_type text;
BEGIN
  IF OLD.status = NEW.status THEN RETURN NEW; END IF;
  event_type := CASE WHEN NEW.status = 'cancelled'
                     THEN 'order.cancelled' ELSE 'order.status_changed' END;
  PERFORM public.integration_enqueue_for_store(
    NEW.store_id, event_type, 'order', NEW.id::text,
    public.integration_order_payload(NEW.id, event_type, OLD.status),
    'order:' || NEW.id::text || ':status:' || OLD.status || '->' || NEW.status
      || ':' || extract(epoch FROM NEW.updated_at)::bigint::text, NULL);
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.integration_enqueue_order_status()
  FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS orders_integration_status ON public.orders;
CREATE TRIGGER orders_integration_status
  AFTER UPDATE OF status ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.integration_enqueue_order_status();

-- Produtos: price/stock/catalog só com conexão existente e authority
-- local/compartilhada do domínio. Estoque é o cache legado (a fonte é
-- o ledger da 0011); evento carrega o saldo conhecido ou NULL =
-- desconhecido, nunca zero inventado. Sem custo, sem dado pessoal.
CREATE OR REPLACE FUNCTION public.integration_enqueue_product_change()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE changed text[] := '{}'; payload jsonb; base_key text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.integration_connections
                 WHERE status <> 'disconnected'
                   AND (store_id IS NULL OR store_id = NEW.store_id)) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.price IS DISTINCT FROM NEW.price
       OR OLD.old_price IS DISTINCT FROM NEW.old_price
       OR OLD.price_per_kg IS DISTINCT FROM NEW.price_per_kg THEN
      changed := array_append(changed, 'price');
    END IF;
    IF OLD.stock IS DISTINCT FROM NEW.stock THEN
      changed := array_append(changed, 'stock');
    END IF;
    IF OLD.name IS DISTINCT FROM NEW.name
       OR OLD.brand IS DISTINCT FROM NEW.brand
       OR OLD.category_slug IS DISTINCT FROM NEW.category_slug
       OR OLD.unit IS DISTINCT FROM NEW.unit
       OR OLD.active IS DISTINCT FROM NEW.active
       OR OLD.status IS DISTINCT FROM NEW.status
       OR OLD.sku IS DISTINCT FROM NEW.sku
       OR OLD.ean IS DISTINCT FROM NEW.ean
       OR OLD.sale_mode IS DISTINCT FROM NEW.sale_mode THEN
      changed := array_append(changed, 'catalog');
    END IF;
    IF cardinality(changed) = 0 THEN RETURN NEW; END IF;
  ELSE
    changed := ARRAY['catalog', 'price', 'stock'];
  END IF;
  payload := jsonb_build_object(
    'product_id', NEW.id,
    'store_id', NEW.store_id,
    'sku', NEW.sku,
    'ean', NEW.ean,
    'external_id', NEW.external_id,
    'name', NEW.name,
    'brand', NEW.brand,
    'category_slug', NEW.category_slug,
    'unit', NEW.unit,
    'sale_mode', NEW.sale_mode,
    'active', NEW.active,
    'status', NEW.status,
    'price_cents', round(NEW.price * 100)::bigint,
    'old_price_cents', CASE WHEN NEW.old_price IS NULL THEN NULL
                            ELSE round(NEW.old_price * 100)::bigint END,
    'price_per_kg_cents', CASE WHEN NEW.price_per_kg IS NULL THEN NULL
                               ELSE round(NEW.price_per_kg * 100)::bigint END,
    'stock', NEW.stock,
    'sync_version', NEW.sync_version,
    'changed_fields', to_jsonb(changed),
    'occurred_at', now());
  base_key := 'product:' || NEW.id || ':' || txid_current()::text;
  IF 'price' = ANY (changed) THEN
    PERFORM public.integration_enqueue_for_store(
      NEW.store_id, 'product.price_changed', 'product', NEW.id,
      payload || jsonb_build_object('event_type', 'product.price_changed'),
      base_key || ':price', 'price');
  END IF;
  IF 'stock' = ANY (changed) THEN
    PERFORM public.integration_enqueue_for_store(
      NEW.store_id, 'product.stock_changed', 'product', NEW.id,
      payload || jsonb_build_object('event_type', 'product.stock_changed'),
      base_key || ':stock', 'stock');
  END IF;
  IF 'catalog' = ANY (changed) THEN
    PERFORM public.integration_enqueue_for_store(
      NEW.store_id, 'product.catalog_changed', 'product', NEW.id,
      payload || jsonb_build_object('event_type', 'product.catalog_changed',
        'action', CASE WHEN TG_OP = 'INSERT' THEN 'created' ELSE 'updated' END),
      base_key || ':catalog', 'catalog');
  END IF;
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.integration_enqueue_product_change()
  FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS products_integration_change ON public.products;
CREATE TRIGGER products_integration_change
  AFTER INSERT OR UPDATE ON public.products
  FOR EACH ROW EXECUTE FUNCTION public.integration_enqueue_product_change();

-- order.returned: devolução autorizada é movement 'return' do ledger
-- (0011). Só cria o trigger se stock_movements já existir — aplicar a
-- 0012 antes da 0011 não quebra, mas também não gera o evento até a
-- 0011 entrar e esta migration ser reaplicada/ajustada.
DO $$
BEGIN
  IF to_regclass('public.stock_movements') IS NOT NULL THEN
    EXECUTE $fn$
      CREATE OR REPLACE FUNCTION public.integration_enqueue_order_return()
      RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = public AS $body$
      DECLARE o public.orders;
      BEGIN
        IF NEW.movement_type <> 'return' OR NEW.order_id IS NULL THEN
          RETURN NEW;
        END IF;
        SELECT * INTO o FROM public.orders WHERE id = NEW.order_id;
        IF NOT FOUND THEN RETURN NEW; END IF;
        PERFORM public.integration_enqueue_for_store(
          o.store_id, 'order.returned', 'order', o.id::text,
          public.integration_order_payload(o.id, 'order.returned')
            || jsonb_build_object(
                 'return_movement_id', NEW.id,
                 'return_order_item_id', NEW.order_item_id,
                 'return_qty', NEW.qty_delta,
                 'return_metadata', NEW.metadata),
          'order:' || o.id::text || ':return:' || NEW.id::text, NULL);
        RETURN NEW;
      END $body$
    $fn$;
    EXECUTE 'REVOKE EXECUTE ON FUNCTION '
      || 'public.integration_enqueue_order_return() '
      || 'FROM public, anon, authenticated';
    EXECUTE 'DROP TRIGGER IF EXISTS stock_movements_integration_return '
      || 'ON public.stock_movements';
    EXECUTE 'CREATE TRIGGER stock_movements_integration_return '
      || 'AFTER INSERT ON public.stock_movements '
      || 'FOR EACH ROW EXECUTE FUNCTION '
      || 'public.integration_enqueue_order_return()';
  END IF;
END $$;

COMMENT ON TABLE public.integration_connections IS
  'Fase 21: conexão ERP/PDV por loja (provider/adapter/status/authority por domínio). Nasce disconnected; connected exige homologated_at+docs_received+credentials_configured. secret_ref é só o NOME da variável/cofre, config sem segredo.';
COMMENT ON TABLE public.integration_entity_links IS
  'Fase 21: vínculo local_id<->external_id por conexão/entidade, com sku/ean de casamento e última versão/hash sincronizados (contrato §2).';
COMMENT ON TABLE public.integration_outbox IS
  'Fase 21: eventos de saída idempotentes (event_id/idempotency_key), claim SKIP LOCKED, retry com backoff e dead-letter. Payload sem PII e sem custo.';
COMMENT ON TABLE public.integration_inbox IS
  'Fase 21: eventos recebidos idempotentes; duplicado e fora de ordem (stale) são ack sem efeito.';
COMMENT ON TABLE public.integration_logs IS
  'Fase 21: auditoria operacional da integração, sem segredo e sem PII.';
COMMENT ON TABLE public.integration_reconciliation_runs IS
  'Fase 21: runs de reconciliação; sem snapshot externo, só divergências de vínculo calculáveis localmente.';
COMMENT ON TABLE public.integration_reconciliation_divergences IS
  'Fase 21: divergências abertas para o operador resolver/ignorar; nada é corrigido em silêncio.';
