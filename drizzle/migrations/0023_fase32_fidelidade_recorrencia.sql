-- ===========================================================================
-- Fase 32 — Fidelidade completa + recorrência multi-item (banco/core).
--
-- ATENÇÃO: esta migration não foi aplicada em nenhum ambiente. Aplicar só
-- em ambiente identificado, após backup lógico com restore provado e
-- homologação (regra do projeto); produção exige autorização explícita.
--
-- Contrato:
--   * Regras comerciais saem do código e viram dado: loyalty_settings
--     (singleton, seed = regras confirmadas atuais: 1 pt/R$ 1, 20 pt =
--     R$ 1 no resgate, mínimo 500, teto 20% do pedido, validade 12 meses)
--     com redemption_enabled = true AGORA no servidor (resgate real via
--     place_order_loyalty). src/config/loyalty.ts é só espelho/fallback.
--   * loyalty_tiers nasce INATIVO (Bronze/Prata/Ouro/Diamante, multiplier
--     = 1, benefit NULL): nenhum benefício fictício; a loja ativa e
--     configura min_lifetime_points/multiplier quando tiver regra real.
--   * Ledger por lotes (FIFO): loyalty_point_allocations liga cada débito
--     confirmado aos créditos que ele consumiu (mais antigos/que expiram
--     antes primeiro). Saldo = créditos confirmados não expirados menos
--     alocações; expired = lote expirado não alocado; pending separado.
--     Reversão de crédito já gasto NÃO some: vira dívida (debt) que abate
--     créditos futuros; available nunca é negativo (greatest(0, ...)) e
--     debt/lifetime_points são colunas NOVAS ao final de
--     my_loyalty_balance (colunas legadas mantêm ordem e significado).
--   * Earn é trigger DEFERRED em orders: pending na criação já com
--     subtotal - discount FINAL (promo/cupom/fidelidade aplicados na
--     mesma transação), confirmed quando o pedido confirma, com
--     multiplier de campanha ativa + tier ativo e bônus de campanha em
--     movimentação própria (kind='bonus'). Cancelamento: pending cancela;
--     confirmed gera reversal (débito, mesmo se já gasto -> dívida);
--     resgate do pedido gera reversal (crédito) restaurando a validade
--     original de cada lote alocado.
--   * place_order_loyalty delega para place_order_checkout (0014) na
--     mesma transação e só então valida/debita pontos: qualquer erro
--     loyalty_* derruba tudo (rollback total, nenhum pedido nasce).
--     Retry com a mesma idempotency_key não debita de novo.
--   * Recorrência multi-item: subscriptions ganha name/frequency_type/
--     interval_days (sincronizado com frequency_days legado; custom
--     1..90, presets 7/15/30), fulfillment/endereço/CEP/faixa/notas e
--     product_id vira NULLABLE (legado preservado e backfillado para
--     subscription_items). Cai a unicidade "um produto por cliente".
--   * process_due_subscriptions (service_role) só gera PROPOSTA
--     (subscription_occurrences, unique por assinatura+data) com snapshot
--     de itens/preços/problemas/totais em centavos e notificação in_app
--     se a preferência permitir. Nunca cria pedido nem cobra.
--     scheduler_enabled/scheduler_status em loyalty_settings controlam e
--     documentam o agendamento: o bloco pg_cron no fim tenta agendar
--     diário 09:00 UTC de forma exception-safe; sem pg_cron a migration
--     NÃO quebra e scheduler_status registra que o disparo é
--     manual/externo (admin ou cron do servidor chamando a RPC).
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- loyalty_settings: singleton com as regras confirmadas atuais.
-- Cliente lê a linha ativa; admin (has_role) faz CRUD via RLS.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.loyalty_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  active boolean NOT NULL DEFAULT true,
  points_per_real numeric(10,4) NOT NULL DEFAULT 1
    CHECK (points_per_real > 0 AND points_per_real <= 100),
  points_per_real_redeemed integer NOT NULL DEFAULT 20
    CHECK (points_per_real_redeemed BETWEEN 1 AND 100000),
  min_redeem_points integer NOT NULL DEFAULT 500
    CHECK (min_redeem_points BETWEEN 0 AND 1000000),
  max_redeem_share_of_order numeric(5,4) NOT NULL DEFAULT 0.20
    CHECK (max_redeem_share_of_order > 0 AND max_redeem_share_of_order <= 1),
  expiration_months integer NOT NULL DEFAULT 12
    CHECK (expiration_months BETWEEN 1 AND 120),
  -- Resgate real LIGADO no servidor a partir desta fase (place_order_loyalty).
  redemption_enabled boolean NOT NULL DEFAULT true,
  -- Scheduler da recorrência (process_due_subscriptions): enabled é a
  -- chave operacional; status documenta como o disparo está agendado.
  scheduler_enabled boolean NOT NULL DEFAULT true,
  scheduler_status text NOT NULL DEFAULT 'pending_pg_cron'
    CHECK (scheduler_status IN (
      'pending_pg_cron', 'scheduled_pg_cron',
      'pg_cron_unavailable_manual_or_external', 'disabled')),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.loyalty_settings (
  id, active, points_per_real, points_per_real_redeemed, min_redeem_points,
  max_redeem_share_of_order, expiration_months, redemption_enabled)
VALUES (true, true, 1, 20, 500, 0.20, 12, true)
ON CONFLICT (id) DO NOTHING;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.loyalty_settings TO authenticated;
GRANT ALL ON public.loyalty_settings TO service_role;
ALTER TABLE public.loyalty_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Fidelidade config: cliente lê ativa" ON public.loyalty_settings;
CREATE POLICY "Fidelidade config: cliente lê ativa" ON public.loyalty_settings
  FOR SELECT TO authenticated
  USING (active OR public.has_role(auth.uid(), 'admin'));
DROP POLICY IF EXISTS "Fidelidade config: admin gerencia" ON public.loyalty_settings;
CREATE POLICY "Fidelidade config: admin gerencia" ON public.loyalty_settings
  FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'))
  WITH CHECK (public.has_role(auth.uid(), 'admin'));
DROP TRIGGER IF EXISTS loyalty_settings_updated_at ON public.loyalty_settings;
CREATE TRIGGER loyalty_settings_updated_at BEFORE UPDATE ON public.loyalty_settings
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ---------------------------------------------------------------------------
-- loyalty_tiers: níveis por pontos acumulados na vida (lifetime).
-- Seed INATIVO, multiplier = 1 e benefit NULL — sem benefício fictício.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.loyalty_tiers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
  min_lifetime_points integer NOT NULL DEFAULT 0
    CHECK (min_lifetime_points BETWEEN 0 AND 100000000),
  multiplier numeric(6,3) NOT NULL DEFAULT 1
    CHECK (multiplier > 0 AND multiplier <= 10),
  benefit text CHECK (benefit IS NULL OR char_length(benefit) <= 300),
  active boolean NOT NULL DEFAULT false,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.loyalty_tiers
  (name, min_lifetime_points, multiplier, benefit, active, sort_order)
VALUES
  ('Bronze', 0, 1, NULL, false, 1),
  ('Prata', 2000, 1, NULL, false, 2),
  ('Ouro', 5000, 1, NULL, false, 3),
  ('Diamante', 10000, 1, NULL, false, 4)
ON CONFLICT (name) DO NOTHING;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.loyalty_tiers TO authenticated;
GRANT ALL ON public.loyalty_tiers TO service_role;
ALTER TABLE public.loyalty_tiers ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Níveis: cliente lê ativos" ON public.loyalty_tiers;
CREATE POLICY "Níveis: cliente lê ativos" ON public.loyalty_tiers
  FOR SELECT TO authenticated
  USING (active OR public.has_role(auth.uid(), 'admin'));
DROP POLICY IF EXISTS "Níveis: admin gerencia" ON public.loyalty_tiers;
CREATE POLICY "Níveis: admin gerencia" ON public.loyalty_tiers
  FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'))
  WITH CHECK (public.has_role(auth.uid(), 'admin'));
DROP TRIGGER IF EXISTS loyalty_tiers_updated_at ON public.loyalty_tiers;
CREATE TRIGGER loyalty_tiers_updated_at BEFORE UPDATE ON public.loyalty_tiers
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ---------------------------------------------------------------------------
-- loyalty_rewards: recompensas resgatáveis por pontos no checkout.
-- discount_type percent (value = % sobre subtotal-desconto promo),
-- fixed (value = R$) ou free_shipping (value NULL, zera o frete).
-- stock = teto total de resgates vivos; limit_per_user = teto por cliente.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.loyalty_rewards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  description text CHECK (description IS NULL OR char_length(description) <= 500),
  points_cost integer NOT NULL CHECK (points_cost BETWEEN 1 AND 1000000),
  discount_type text NOT NULL
    CHECK (discount_type IN ('percent', 'fixed', 'free_shipping')),
  value numeric(10,2),
  starts_at timestamptz,
  ends_at timestamptz,
  stock integer CHECK (stock IS NULL OR stock >= 0),
  limit_per_user integer CHECK (limit_per_user IS NULL OR limit_per_user >= 1),
  active boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (starts_at IS NULL OR ends_at IS NULL OR ends_at > starts_at),
  CHECK (
    (discount_type = 'percent' AND value > 0 AND value <= 100)
    OR (discount_type = 'fixed' AND value > 0)
    OR (discount_type = 'free_shipping' AND (value IS NULL OR value = 0)))
);
CREATE INDEX IF NOT EXISTS loyalty_rewards_active_idx
  ON public.loyalty_rewards (active, sort_order);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.loyalty_rewards TO authenticated;
GRANT ALL ON public.loyalty_rewards TO service_role;
ALTER TABLE public.loyalty_rewards ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Recompensas: cliente lê ativas vigentes" ON public.loyalty_rewards;
CREATE POLICY "Recompensas: cliente lê ativas vigentes" ON public.loyalty_rewards
  FOR SELECT TO authenticated
  USING (
    (active
     AND (starts_at IS NULL OR starts_at <= now())
     AND (ends_at IS NULL OR ends_at >= now()))
    OR public.has_role(auth.uid(), 'admin'));
DROP POLICY IF EXISTS "Recompensas: admin gerencia" ON public.loyalty_rewards;
CREATE POLICY "Recompensas: admin gerencia" ON public.loyalty_rewards
  FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'))
  WITH CHECK (public.has_role(auth.uid(), 'admin'));
DROP TRIGGER IF EXISTS loyalty_rewards_updated_at ON public.loyalty_rewards;
CREATE TRIGGER loyalty_rewards_updated_at BEFORE UPDATE ON public.loyalty_rewards
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ---------------------------------------------------------------------------
-- loyalty_campaigns: multiplier e/ou bônus fixo por pedido confirmado,
-- com subtotal mínimo (sobre subtotal-desconto final) e janela de validade.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.loyalty_campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  description text CHECK (description IS NULL OR char_length(description) <= 500),
  multiplier numeric(6,3) NOT NULL DEFAULT 1
    CHECK (multiplier > 0 AND multiplier <= 10),
  bonus_points integer NOT NULL DEFAULT 0
    CHECK (bonus_points BETWEEN 0 AND 1000000),
  min_subtotal numeric(10,2) NOT NULL DEFAULT 0 CHECK (min_subtotal >= 0),
  starts_at timestamptz,
  ends_at timestamptz,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (starts_at IS NULL OR ends_at IS NULL OR ends_at > starts_at),
  CHECK (multiplier <> 1 OR bonus_points > 0)
);
CREATE INDEX IF NOT EXISTS loyalty_campaigns_active_idx
  ON public.loyalty_campaigns (active, starts_at, ends_at);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.loyalty_campaigns TO authenticated;
GRANT ALL ON public.loyalty_campaigns TO service_role;
ALTER TABLE public.loyalty_campaigns ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Campanhas: cliente lê ativas vigentes" ON public.loyalty_campaigns;
CREATE POLICY "Campanhas: cliente lê ativas vigentes" ON public.loyalty_campaigns
  FOR SELECT TO authenticated
  USING (
    (active
     AND (starts_at IS NULL OR starts_at <= now())
     AND (ends_at IS NULL OR ends_at >= now()))
    OR public.has_role(auth.uid(), 'admin'));
DROP POLICY IF EXISTS "Campanhas: admin gerencia" ON public.loyalty_campaigns;
CREATE POLICY "Campanhas: admin gerencia" ON public.loyalty_campaigns
  FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'))
  WITH CHECK (public.has_role(auth.uid(), 'admin'));
DROP TRIGGER IF EXISTS loyalty_campaigns_updated_at ON public.loyalty_campaigns;
CREATE TRIGGER loyalty_campaigns_updated_at BEFORE UPDATE ON public.loyalty_campaigns
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Ledger: novos kinds e colunas de lote/idempotência/reversão.
-- Legado preservado: expires_at e earn_key backfillados; nada é apagado.
-- ---------------------------------------------------------------------------
ALTER TABLE public.loyalty_transactions
  ADD COLUMN IF NOT EXISTS expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS campaign_id uuid
    REFERENCES public.loyalty_campaigns(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS reward_id uuid
    REFERENCES public.loyalty_rewards(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS earn_key text
    CHECK (earn_key IS NULL OR char_length(earn_key) BETWEEN 1 AND 200),
  ADD COLUMN IF NOT EXISTS idempotency_key text
    CHECK (idempotency_key IS NULL OR char_length(idempotency_key) BETWEEN 1 AND 200),
  ADD COLUMN IF NOT EXISTS reversal_of uuid
    REFERENCES public.loyalty_transactions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.loyalty_transactions
  DROP CONSTRAINT IF EXISTS loyalty_transactions_kind_check;
DO $$ BEGIN
  ALTER TABLE public.loyalty_transactions
    ADD CONSTRAINT loyalty_transactions_kind_check
    CHECK (kind IN ('earn', 'redeem', 'expire', 'adjust',
                    'bonus', 'reward', 'reversal'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Backfill legado: validade de 12 meses a partir da confirmação e chave de
-- earn por pedido (a unicidade legada já garantia um earn por pedido).
UPDATE public.loyalty_transactions
SET expires_at = coalesce(confirmed_at, created_at) + interval '12 months'
WHERE expires_at IS NULL AND status = 'confirmed' AND points > 0;
UPDATE public.loyalty_transactions
SET earn_key = 'earn:order:' || order_ref
WHERE earn_key IS NULL AND kind = 'earn' AND order_ref IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS loyalty_transactions_earn_key_key
  ON public.loyalty_transactions (earn_key) WHERE earn_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS loyalty_transactions_idempotency_key_key
  ON public.loyalty_transactions (idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS loyalty_transactions_user_status_idx
  ON public.loyalty_transactions (user_id, status, kind);
CREATE INDEX IF NOT EXISTS loyalty_transactions_order_ref_idx
  ON public.loyalty_transactions (order_ref) WHERE order_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS loyalty_transactions_reversal_of_idx
  ON public.loyalty_transactions (reversal_of) WHERE reversal_of IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Alocações FIFO débito -> crédito (lotes). Só o servidor escreve;
-- cliente lê as próprias (via dono do débito), admin lê todas.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.loyalty_point_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  debit_id uuid NOT NULL
    REFERENCES public.loyalty_transactions(id) ON DELETE RESTRICT,
  credit_id uuid NOT NULL
    REFERENCES public.loyalty_transactions(id) ON DELETE RESTRICT,
  points integer NOT NULL CHECK (points > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (debit_id, credit_id),
  CHECK (debit_id <> credit_id)
);
CREATE INDEX IF NOT EXISTS loyalty_allocations_credit_idx
  ON public.loyalty_point_allocations (credit_id);
CREATE INDEX IF NOT EXISTS loyalty_allocations_debit_idx
  ON public.loyalty_point_allocations (debit_id);
GRANT SELECT ON public.loyalty_point_allocations TO authenticated;
GRANT ALL ON public.loyalty_point_allocations TO service_role;
ALTER TABLE public.loyalty_point_allocations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Alocações: ler as próprias" ON public.loyalty_point_allocations;
CREATE POLICY "Alocações: ler as próprias" ON public.loyalty_point_allocations
  FOR SELECT TO authenticated
  USING (
    public.has_role(auth.uid(), 'admin')
    OR EXISTS (SELECT 1 FROM public.loyalty_transactions t
               WHERE t.id = debit_id AND t.user_id = auth.uid()));

-- Backfill FIFO dos débitos legados confirmados (redeem/expire/adjust<0):
-- consome os créditos mais antigos primeiro, igual à regra antiga de
-- expiração, para o saldo por lotes nascer igual ao saldo legado.
DO $$
DECLARE d record; c record; remaining integer; take_pts integer;
BEGIN
  FOR d IN
    SELECT t.id, t.user_id, -t.points AS amount
    FROM public.loyalty_transactions t
    WHERE t.status = 'confirmed' AND t.points < 0
      AND NOT EXISTS (SELECT 1 FROM public.loyalty_point_allocations a
                      WHERE a.debit_id = t.id)
    ORDER BY coalesce(t.confirmed_at, t.created_at), t.id
  LOOP
    remaining := d.amount;
    FOR c IN
      SELECT t.id,
             t.points - coalesce((
               SELECT sum(a.points) FROM public.loyalty_point_allocations a
               WHERE a.credit_id = t.id), 0) AS lot_remaining
      FROM public.loyalty_transactions t
      WHERE t.user_id = d.user_id AND t.status = 'confirmed' AND t.points > 0
      ORDER BY coalesce(t.expires_at, 'infinity'::timestamptz),
               coalesce(t.confirmed_at, t.created_at), t.id
    LOOP
      EXIT WHEN remaining <= 0;
      IF c.lot_remaining <= 0 THEN CONTINUE; END IF;
      take_pts := least(remaining, c.lot_remaining);
      INSERT INTO public.loyalty_point_allocations (debit_id, credit_id, points)
      VALUES (d.id, c.id, take_pts)
      ON CONFLICT (debit_id, credit_id) DO NOTHING;
      remaining := remaining - take_pts;
    END LOOP;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Snapshot do resgate aplicado a um pedido (pontos diretos e/ou reward).
-- reversed_at marca a devolução no cancelamento (libera stock/limite).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.order_loyalty_redemptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  transaction_id uuid NOT NULL UNIQUE
    REFERENCES public.loyalty_transactions(id) ON DELETE RESTRICT,
  reward_id uuid REFERENCES public.loyalty_rewards(id) ON DELETE SET NULL,
  points integer NOT NULL CHECK (points > 0),
  discount_type text NOT NULL
    CHECK (discount_type IN ('points', 'percent', 'fixed', 'free_shipping')),
  discount_cents integer NOT NULL CHECK (discount_cents >= 0),
  base_cents integer NOT NULL CHECK (base_cents >= 0),
  value_snapshot numeric(10,2),
  reversed_at timestamptz,
  reversal_transaction_id uuid
    REFERENCES public.loyalty_transactions(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id, transaction_id)
);
CREATE INDEX IF NOT EXISTS order_loyalty_redemptions_order_idx
  ON public.order_loyalty_redemptions (order_id);
CREATE INDEX IF NOT EXISTS order_loyalty_redemptions_reward_idx
  ON public.order_loyalty_redemptions (reward_id, user_id)
  WHERE reversed_at IS NULL;
GRANT SELECT ON public.order_loyalty_redemptions TO authenticated;
GRANT ALL ON public.order_loyalty_redemptions TO service_role;
ALTER TABLE public.order_loyalty_redemptions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Resgates: ler os próprios" ON public.order_loyalty_redemptions;
CREATE POLICY "Resgates: ler os próprios" ON public.order_loyalty_redemptions
  FOR SELECT TO authenticated
  USING (user_id = auth.uid() OR public.has_role(auth.uid(), 'admin'));

-- ---------------------------------------------------------------------------
-- Saldo por lotes. Colunas legadas (available/pending/earned_total/expired)
-- mantêm ordem/significado; debt e lifetime_points entram AO FINAL.
-- available = greatest(0, lotes vivos não alocados - débitos não alocados)
-- debt      = greatest(0, débitos não alocados - lotes vivos não alocados)
-- lifetime  = earn+bonus confirmados menos reversões desses créditos.
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.my_loyalty_balance();
DROP FUNCTION IF EXISTS public.loyalty_balance(uuid);
CREATE FUNCTION public.loyalty_balance(_user_id uuid)
RETURNS TABLE(available integer, pending integer, earned_total integer,
              expired integer, debt integer, lifetime_points integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH lots AS (
    SELECT t.id, t.points, t.expires_at,
           t.points - coalesce((
             SELECT sum(a.points) FROM public.loyalty_point_allocations a
             WHERE a.credit_id = t.id), 0) AS lot_remaining
    FROM public.loyalty_transactions t
    WHERE t.user_id = _user_id AND t.status = 'confirmed' AND t.points > 0
  ),
  agg AS (
    SELECT
      coalesce(sum(lot_remaining) FILTER (
        WHERE expires_at IS NULL OR expires_at > now()), 0) AS live_remaining,
      coalesce(sum(lot_remaining) FILTER (
        WHERE expires_at IS NOT NULL AND expires_at <= now()), 0)
        AS expired_remaining
    FROM lots
  ),
  deb AS (
    SELECT coalesce(sum(-t.points - coalesce((
             SELECT sum(a.points) FROM public.loyalty_point_allocations a
             WHERE a.debit_id = t.id), 0)), 0) AS unallocated
    FROM public.loyalty_transactions t
    WHERE t.user_id = _user_id AND t.status = 'confirmed' AND t.points < 0
  ),
  misc AS (
    SELECT
      coalesce(sum(t.points) FILTER (
        WHERE t.kind IN ('earn', 'bonus') AND t.status = 'pending'), 0)
        AS pend,
      coalesce(sum(t.points) FILTER (
        WHERE t.kind = 'earn' AND t.status = 'confirmed'), 0) AS earned,
      coalesce(sum(t.points) FILTER (
        WHERE t.kind IN ('earn', 'bonus') AND t.status = 'confirmed'), 0)
      + coalesce(sum(t.points) FILTER (
          WHERE t.kind = 'reversal' AND t.status = 'confirmed'
            AND t.points < 0
            AND EXISTS (SELECT 1 FROM public.loyalty_transactions o
                        WHERE o.id = t.reversal_of
                          AND o.kind IN ('earn', 'bonus'))), 0) AS lifetime
    FROM public.loyalty_transactions t
    WHERE t.user_id = _user_id
  )
  SELECT greatest(0, agg.live_remaining - deb.unallocated)::integer,
         misc.pend::integer,
         misc.earned::integer,
         greatest(0, agg.expired_remaining)::integer,
         greatest(0, deb.unallocated - agg.live_remaining)::integer,
         greatest(0, misc.lifetime)::integer
  FROM agg, deb, misc
$$;
REVOKE ALL ON FUNCTION public.loyalty_balance(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.loyalty_balance(uuid) TO service_role;

CREATE FUNCTION public.my_loyalty_balance()
RETURNS TABLE(available integer, pending integer, earned_total integer,
              expired integer, debt integer, lifetime_points integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT * FROM public.loyalty_balance(auth.uid())
$$;
REVOKE ALL ON FUNCTION public.my_loyalty_balance() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.my_loyalty_balance() TO authenticated;

-- ---------------------------------------------------------------------------
-- Alocação FIFO automática. Roda AFTER INSERT/UPDATE de status:
--   * débito confirmado consome lotes vivos (reversal prefere o lote
--     original e depois FIFO; expire consome lotes expirados);
--   * crédito confirmado abate débitos não alocados antigos (dívida),
--     para o lote não expirar "devendo" e cobrar duas vezes.
-- O que não alocar num reversal é dívida (balance.debt), nunca some.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.loyalty_allocate_debit(_debit_id uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  d public.loyalty_transactions;
  c record;
  remaining integer;
  take_pts integer;
  allocated integer := 0;
BEGIN
  SELECT * INTO d FROM public.loyalty_transactions WHERE id = _debit_id;
  IF NOT FOUND OR d.status <> 'confirmed' OR d.points >= 0 THEN
    RETURN 0;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('loyalty:' || d.user_id::text));
  remaining := -d.points - coalesce((
    SELECT sum(a.points) FROM public.loyalty_point_allocations a
    WHERE a.debit_id = d.id), 0);
  IF remaining <= 0 THEN RETURN 0; END IF;
  FOR c IN
    SELECT t.id,
           t.points - coalesce((
             SELECT sum(a.points) FROM public.loyalty_point_allocations a
             WHERE a.credit_id = t.id), 0) AS lot_remaining
    FROM public.loyalty_transactions t
    WHERE t.user_id = d.user_id AND t.status = 'confirmed' AND t.points > 0
      AND (CASE WHEN d.kind = 'expire'
                THEN t.expires_at IS NOT NULL AND t.expires_at <= now()
                ELSE t.expires_at IS NULL OR t.expires_at > now() END)
    ORDER BY (t.id = d.reversal_of) DESC,
             coalesce(t.expires_at, 'infinity'::timestamptz),
             coalesce(t.confirmed_at, t.created_at), t.id
  LOOP
    EXIT WHEN remaining <= 0;
    IF c.lot_remaining <= 0 THEN CONTINUE; END IF;
    take_pts := least(remaining, c.lot_remaining);
    INSERT INTO public.loyalty_point_allocations (debit_id, credit_id, points)
    VALUES (d.id, c.id, take_pts)
    ON CONFLICT (debit_id, credit_id)
      DO UPDATE SET points = public.loyalty_point_allocations.points
                             + EXCLUDED.points;
    remaining := remaining - take_pts;
    allocated := allocated + take_pts;
  END LOOP;
  RETURN allocated;
END $$;
REVOKE ALL ON FUNCTION public.loyalty_allocate_debit(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.loyalty_allocate_debit(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.loyalty_allocate_after_tx()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE d record;
BEGIN
  IF NEW.status <> 'confirmed' THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'confirmed' THEN RETURN NEW; END IF;
  IF NEW.points < 0 THEN
    PERFORM public.loyalty_allocate_debit(NEW.id);
  ELSE
    -- Crédito novo abate dívida antiga (reversal/adjust não alocados).
    FOR d IN
      SELECT t.id FROM public.loyalty_transactions t
      WHERE t.user_id = NEW.user_id AND t.status = 'confirmed'
        AND t.points < 0 AND t.kind IN ('reversal', 'adjust')
        AND -t.points > coalesce((
          SELECT sum(a.points) FROM public.loyalty_point_allocations a
          WHERE a.debit_id = t.id), 0)
      ORDER BY coalesce(t.confirmed_at, t.created_at), t.id
    LOOP
      PERFORM public.loyalty_allocate_debit(d.id);
    END LOOP;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.loyalty_allocate_after_tx()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS loyalty_allocate_after ON public.loyalty_transactions;
CREATE TRIGGER loyalty_allocate_after
  AFTER INSERT OR UPDATE OF status ON public.loyalty_transactions
  FOR EACH ROW EXECUTE FUNCTION public.loyalty_allocate_after_tx();

-- ---------------------------------------------------------------------------
-- Guard do ledger: histórico imutável, sinais por kind, transições de
-- status, lock por usuário, anti-saldo-negativo em resgate/reward/adjust
-- (reversal pode gerar dívida), mínimo só no redeem direto e
-- redemption_enabled do servidor para redeem/reward.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_loyalty_tx()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  bal integer;
  cfg public.loyalty_settings;
  orig public.loyalty_transactions;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.user_id <> OLD.user_id OR NEW.kind <> OLD.kind
       OR NEW.points <> OLD.points
       OR NEW.description <> OLD.description
       OR NEW.order_ref IS DISTINCT FROM OLD.order_ref
       OR NEW.campaign_id IS DISTINCT FROM OLD.campaign_id
       OR NEW.reward_id IS DISTINCT FROM OLD.reward_id
       OR NEW.earn_key IS DISTINCT FROM OLD.earn_key
       OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
       OR NEW.reversal_of IS DISTINCT FROM OLD.reversal_of
       OR NEW.metadata IS DISTINCT FROM OLD.metadata
       OR NEW.created_at <> OLD.created_at THEN
      RAISE EXCEPTION 'loyalty_immutable: movimentação de pontos não pode ser reescrita';
    END IF;
    IF OLD.status = 'confirmed' AND NEW.status <> 'confirmed' THEN
      RAISE EXCEPTION 'loyalty_immutable: movimentação confirmada só se corrige com reversal/adjust';
    END IF;
    IF OLD.status = 'cancelled' AND NEW.status <> 'cancelled' THEN
      RAISE EXCEPTION 'loyalty_immutable: movimentação cancelada não pode ser reativada';
    END IF;
    IF OLD.status = 'pending' AND NEW.status = 'confirmed' THEN
      NEW.confirmed_at := coalesce(NEW.confirmed_at, now());
      IF NEW.expires_at IS NULL AND NEW.points > 0 THEN
        SELECT * INTO cfg FROM public.loyalty_settings WHERE id;
        NEW.expires_at := NEW.confirmed_at
          + make_interval(months => coalesce(cfg.expiration_months, 12));
      END IF;
    END IF;
    -- expires_at só nasce na confirmação; depois é imutável.
    IF OLD.expires_at IS NOT NULL
       AND NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
      RAISE EXCEPTION 'loyalty_immutable: validade do lote não pode mudar';
    END IF;
    RETURN NEW;
  END IF;

  -- INSERT: sinais por kind.
  IF NEW.kind IN ('earn', 'bonus') AND NEW.points <= 0 THEN
    RAISE EXCEPTION 'loyalty_invalid: crédito deve ser positivo';
  END IF;
  IF NEW.kind IN ('redeem', 'reward', 'expire') AND NEW.points >= 0 THEN
    RAISE EXCEPTION 'loyalty_invalid: débito deve ser negativo';
  END IF;
  IF NEW.status = 'pending' AND NEW.kind NOT IN ('earn', 'bonus') THEN
    RAISE EXCEPTION 'loyalty_invalid: só earn/bonus pode nascer pendente';
  END IF;
  IF NEW.kind = 'reversal' AND NEW.reversal_of IS NOT NULL THEN
    SELECT * INTO orig FROM public.loyalty_transactions
    WHERE id = NEW.reversal_of;
    IF NOT FOUND OR orig.user_id <> NEW.user_id
       OR sign(orig.points) = sign(NEW.points) THEN
      RAISE EXCEPTION 'loyalty_invalid: reversal deve inverter a movimentação original do mesmo cliente';
    END IF;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('loyalty:' || NEW.user_id::text));
  SELECT * INTO cfg FROM public.loyalty_settings WHERE id;

  IF NEW.status = 'confirmed' THEN
    NEW.confirmed_at := coalesce(NEW.confirmed_at, now());
    IF NEW.points > 0 AND NEW.expires_at IS NULL THEN
      NEW.expires_at := NEW.confirmed_at
        + make_interval(months => coalesce(cfg.expiration_months, 12));
    END IF;
  END IF;

  IF NEW.points < 0 AND NEW.status = 'confirmed'
     AND NEW.kind IN ('redeem', 'reward', 'adjust') THEN
    IF NEW.kind IN ('redeem', 'reward')
       AND NOT coalesce(cfg.redemption_enabled, false) THEN
      RAISE EXCEPTION 'loyalty_redemption_disabled';
    END IF;
    SELECT available INTO bal FROM public.loyalty_balance(NEW.user_id);
    -- Mínimo de resgate vale só para o redeem direto; reward tem custo
    -- próprio e não exige saldo mínimo além do custo.
    IF NEW.kind = 'redeem' AND bal < coalesce(cfg.min_redeem_points, 500) THEN
      RAISE EXCEPTION 'loyalty_min_redeem: saldo mínimo para resgate é % pontos',
        coalesce(cfg.min_redeem_points, 500);
    END IF;
    IF bal + NEW.points < 0 THEN
      RAISE EXCEPTION 'loyalty_insufficient_balance';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_loyalty_tx()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS loyalty_guard ON public.loyalty_transactions;
CREATE TRIGGER loyalty_guard BEFORE INSERT OR UPDATE
  ON public.loyalty_transactions
  FOR EACH ROW EXECUTE FUNCTION public.guard_loyalty_tx();

-- ---------------------------------------------------------------------------
-- Earn/cancelamento do pedido (trigger DEFERRED: enxerga subtotal/discount
-- finais da transação, já com promo/cupom/fidelidade aplicados).
-- Base = subtotal - discount final (frete não conta). Campanha ativa
-- vigente com min_subtotal <= base: escolhe a que gera mais pontos
-- (multiplier sobre a base + bônus); tier ativo pelo lifetime anterior
-- multiplica junto. Bônus é movimentação própria (kind='bonus').
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sync_order_loyalty()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  cur public.orders;
  cfg public.loyalty_settings;
  base_amount numeric;
  lifetime integer;
  tier_mult numeric := 1;
  camp public.loyalty_campaigns;
  earn_pts integer;
  bonus_pts integer := 0;
  tx record;
  red record;
  alloc record;
  restored integer;
BEGIN
  -- Trigger deferred: relê a linha FINAL da transação (subtotal/discount/
  -- status já com promo/cupom/fidelidade), não a versão que enfileirou o
  -- evento. Eventos repetidos na mesma transação são no-op pelas chaves.
  SELECT * INTO cur FROM public.orders WHERE id = NEW.id;
  IF NOT FOUND OR cur.user_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO cfg FROM public.loyalty_settings WHERE id;
  IF NOT FOUND OR NOT cfg.active THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('loyalty:' || cur.user_id::text));
  base_amount := greatest(0, cur.subtotal - cur.discount);

  IF cur.status <> 'cancelled' THEN
    -- Campanha que maximiza os pontos deste pedido (empate: termina antes).
    SELECT c.* INTO camp
    FROM public.loyalty_campaigns c
    WHERE c.active AND c.min_subtotal <= base_amount
      AND (c.starts_at IS NULL OR c.starts_at <= now())
      AND (c.ends_at IS NULL OR c.ends_at >= now())
    ORDER BY floor(base_amount * cfg.points_per_real * c.multiplier)
             + c.bonus_points DESC,
             c.ends_at NULLS LAST, c.created_at, c.id
    LIMIT 1;
    -- Tier pelo lifetime ANTES deste pedido (exclui earn/bonus dele).
    SELECT coalesce(sum(t.points) FILTER (
             WHERE t.kind IN ('earn', 'bonus') AND t.status = 'confirmed'), 0)
           + coalesce(sum(t.points) FILTER (
             WHERE t.kind = 'reversal' AND t.status = 'confirmed'
               AND t.points < 0
               AND EXISTS (SELECT 1 FROM public.loyalty_transactions o
                           WHERE o.id = t.reversal_of
                             AND o.kind IN ('earn', 'bonus'))), 0)
      INTO lifetime
    FROM public.loyalty_transactions t
    WHERE t.user_id = cur.user_id
      AND coalesce(t.order_ref, '') <> cur.id::text;
    SELECT coalesce(t.multiplier, 1) INTO tier_mult
    FROM public.loyalty_tiers t
    WHERE t.active AND t.min_lifetime_points <= greatest(0, lifetime)
    ORDER BY t.min_lifetime_points DESC, t.sort_order, t.id
    LIMIT 1;
    tier_mult := coalesce(tier_mult, 1);

    earn_pts := floor(base_amount * cfg.points_per_real
                      * coalesce(camp.multiplier, 1) * tier_mult)::integer;
    bonus_pts := coalesce(camp.bonus_points, 0);

    IF earn_pts > 0 THEN
      INSERT INTO public.loyalty_transactions (
        user_id, kind, points, status, description, order_ref,
        campaign_id, earn_key, confirmed_at, metadata)
      VALUES (
        cur.user_id, 'earn', earn_pts,
        CASE WHEN cur.status = 'confirmed' THEN 'confirmed'
             ELSE 'pending' END,
        'Pedido ' || cur.order_number, cur.id::text,
        camp.id, 'earn:order:' || cur.id::text,
        CASE WHEN cur.status = 'confirmed' THEN now() END,
        jsonb_build_object(
          'base_cents', round(base_amount * 100)::integer,
          'points_per_real', cfg.points_per_real,
          'campaign_multiplier', coalesce(camp.multiplier, 1),
          'tier_multiplier', tier_mult))
      ON CONFLICT (earn_key) WHERE earn_key IS NOT NULL DO NOTHING;
    END IF;
    IF bonus_pts > 0 THEN
      INSERT INTO public.loyalty_transactions (
        user_id, kind, points, status, description, order_ref,
        campaign_id, earn_key, confirmed_at, metadata)
      VALUES (
        cur.user_id, 'bonus', bonus_pts,
        CASE WHEN cur.status = 'confirmed' THEN 'confirmed'
             ELSE 'pending' END,
        'Bônus de campanha — pedido ' || cur.order_number, cur.id::text,
        camp.id, 'bonus:order:' || cur.id::text,
        CASE WHEN cur.status = 'confirmed' THEN now() END,
        jsonb_build_object('campaign_id', camp.id,
                           'base_cents', round(base_amount * 100)::integer))
      ON CONFLICT (earn_key) WHERE earn_key IS NOT NULL DO NOTHING;
    END IF;

    IF cur.status = 'confirmed' THEN
      -- Confirma o pending nascido na criação (pontos do snapshot de
      -- criação; validade conta da confirmação, via guard).
      UPDATE public.loyalty_transactions
      SET status = 'confirmed', confirmed_at = coalesce(confirmed_at, now())
      WHERE user_id = cur.user_id AND order_ref = cur.id::text
        AND kind IN ('earn', 'bonus') AND status = 'pending';
    END IF;
    RETURN NEW;
  END IF;

  IF cur.status = 'cancelled' THEN
    -- Pending simplesmente cancela; confirmed gera reversal (débito),
    -- mesmo se os pontos já foram gastos (o excesso vira dívida).
    UPDATE public.loyalty_transactions SET status = 'cancelled'
    WHERE user_id = cur.user_id AND order_ref = cur.id::text
      AND kind IN ('earn', 'bonus') AND status = 'pending';
    FOR tx IN
      SELECT t.*,
             t.points - coalesce((
               SELECT sum(-r.points) FROM public.loyalty_transactions r
               WHERE r.reversal_of = t.id AND r.kind = 'reversal'
                 AND r.status = 'confirmed' AND r.points < 0), 0)
               AS remaining_points
      FROM public.loyalty_transactions t
      WHERE t.user_id = cur.user_id AND t.order_ref = cur.id::text
        AND t.kind IN ('earn', 'bonus') AND t.status = 'confirmed'
      ORDER BY t.created_at, t.id
    LOOP
      -- Só o restante: devolução parcial anterior não reverte em dobro.
      IF tx.remaining_points <= 0 THEN CONTINUE; END IF;
      INSERT INTO public.loyalty_transactions (
        user_id, kind, points, status, description, order_ref,
        campaign_id, idempotency_key, reversal_of, confirmed_at, metadata)
      VALUES (
        cur.user_id, 'reversal', -tx.remaining_points, 'confirmed',
        'Cancelamento do pedido ' || cur.order_number, cur.id::text,
        tx.campaign_id,
        'reversal:order-cancel:' || cur.id::text || ':' || tx.id::text,
        tx.id, now(),
        jsonb_build_object('reason', 'order_cancelled'))
      ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL
      DO NOTHING;
    END LOOP;

    -- Resgate do pedido volta como reversal (crédito) por lote alocado,
    -- restaurando a validade original de cada lote.
    FOR red IN
      SELECT r.* FROM public.order_loyalty_redemptions r
      WHERE r.order_id = cur.id AND r.reversed_at IS NULL
      ORDER BY r.created_at, r.id
    LOOP
      restored := 0;
      FOR alloc IN
        SELECT a.id AS allocation_id, a.points, c.expires_at
        FROM public.loyalty_point_allocations a
        JOIN public.loyalty_transactions c ON c.id = a.credit_id
        WHERE a.debit_id = red.transaction_id
        ORDER BY c.expires_at NULLS LAST, a.id
      LOOP
        INSERT INTO public.loyalty_transactions (
          user_id, kind, points, status, description, order_ref,
          reward_id, idempotency_key, reversal_of, expires_at,
          confirmed_at, metadata)
        VALUES (
          cur.user_id, 'reversal', alloc.points, 'confirmed',
          'Devolução de resgate — pedido ' || cur.order_number,
          cur.id::text, red.reward_id,
          'reversal:redemption:' || red.id::text || ':'
            || alloc.allocation_id::text,
          red.transaction_id, alloc.expires_at, now(),
          jsonb_build_object('reason', 'order_cancelled',
                             'redemption_id', red.id))
        ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL
        DO NOTHING;
        restored := restored + alloc.points;
      END LOOP;
      IF restored < red.points THEN
        -- Parte não alocada (não deveria existir): volta com validade nova.
        INSERT INTO public.loyalty_transactions (
          user_id, kind, points, status, description, order_ref,
          reward_id, idempotency_key, reversal_of, confirmed_at, metadata)
        VALUES (
          cur.user_id, 'reversal', red.points - restored, 'confirmed',
          'Devolução de resgate — pedido ' || cur.order_number,
          cur.id::text, red.reward_id,
          'reversal:redemption:' || red.id::text || ':unallocated',
          red.transaction_id, now(),
          jsonb_build_object('reason', 'order_cancelled',
                             'redemption_id', red.id))
        ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL
        DO NOTHING;
      END IF;
      UPDATE public.order_loyalty_redemptions
      SET reversed_at = now(),
          reversal_transaction_id = (
            SELECT t.id FROM public.loyalty_transactions t
            WHERE t.idempotency_key LIKE
                    'reversal:redemption:' || red.id::text || ':%'
            ORDER BY t.created_at, t.id LIMIT 1)
      WHERE id = red.id;
    END LOOP;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.sync_order_loyalty()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS orders_loyalty ON public.orders;
CREATE CONSTRAINT TRIGGER orders_loyalty
  AFTER INSERT OR UPDATE OF status, subtotal, discount ON public.orders
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.sync_order_loyalty();

-- ---------------------------------------------------------------------------
-- Devolução parcial: reverte earn/bonus confirmados do pedido até a
-- FRAÇÃO ACUMULADA informada (0 < fraction <= 1). Retry com a mesma
-- fração é no-op (chave derivada); fração maior reverte só o delta;
-- nunca excede os pontos originais. service_role ou admin.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.loyalty_reverse_order_points(
  _order_id uuid, _fraction numeric, _reason text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  ord public.orders;
  tx record;
  already integer;
  target integer;
  delta integer;
  total_delta integer := 0;
  cumulative integer := 0;
  new_ids jsonb := '[]'::jsonb;
  new_id uuid;
BEGIN
  IF auth.uid() IS NOT NULL
     AND NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF _fraction IS NULL OR _fraction <= 0 OR _fraction > 1 THEN
    RAISE EXCEPTION 'loyalty_invalid_fraction';
  END IF;
  SELECT * INTO ord FROM public.orders WHERE id = _order_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'loyalty_order_not_found'; END IF;
  IF ord.user_id IS NULL THEN
    RETURN jsonb_build_object('ok', true, 'order_id', _order_id,
      'fraction', _fraction, 'reversed_points', 0,
      'cumulative_points', 0, 'transaction_ids', '[]'::jsonb);
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('loyalty:' || ord.user_id::text));
  PERFORM pg_advisory_xact_lock(
    hashtext('loyalty-reverse-order:' || _order_id::text));

  FOR tx IN
    SELECT t.* FROM public.loyalty_transactions t
    WHERE t.user_id = ord.user_id AND t.order_ref = _order_id::text
      AND t.kind IN ('earn', 'bonus') AND t.status = 'confirmed'
    ORDER BY t.created_at, t.id
  LOOP
    SELECT coalesce(sum(-r.points), 0)::integer INTO already
    FROM public.loyalty_transactions r
    WHERE r.reversal_of = tx.id AND r.kind = 'reversal'
      AND r.status = 'confirmed' AND r.points < 0;
    target := least(tx.points, floor(tx.points * _fraction)::integer);
    IF _fraction = 1 THEN target := tx.points; END IF;
    cumulative := cumulative + greatest(already, target);
    delta := target - already;
    IF delta <= 0 THEN CONTINUE; END IF;
    INSERT INTO public.loyalty_transactions (
      user_id, kind, points, status, description, order_ref,
      campaign_id, idempotency_key, reversal_of, confirmed_at, metadata)
    VALUES (
      ord.user_id, 'reversal', -delta, 'confirmed',
      'Devolução parcial — pedido ' || ord.order_number, _order_id::text,
      tx.campaign_id,
      'reversal:order-partial:' || _order_id::text || ':' || tx.id::text
        || ':' || trim_scale(_fraction)::text,
      tx.id, now(),
      jsonb_build_object('reason', coalesce(nullif(trim(_reason), ''),
                                            'partial_return'),
                         'fraction', _fraction))
    ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL
    DO NOTHING
    RETURNING id INTO new_id;
    IF new_id IS NOT NULL THEN
      total_delta := total_delta + delta;
      new_ids := new_ids || to_jsonb(new_id);
    END IF;
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'order_id', _order_id,
    'fraction', _fraction, 'reversed_points', total_delta,
    'cumulative_points', cumulative, 'transaction_ids', new_ids);
END $$;
REVOKE ALL ON FUNCTION public.loyalty_reverse_order_points(uuid, numeric, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.loyalty_reverse_order_points(uuid, numeric, text)
  TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- place_order_loyalty: assinatura de place_order_checkout (0014) +
-- _loyalty_points (resgate direto) + _reward_id (recompensa).
-- service_role apenas. Delega o checkout na MESMA transação; valida
-- usuário/saldo/teto sobre (subtotal - desconto promo de mercadoria) e a
-- recompensa (custo/validade/estoque/limite por cliente), debita FIFO
-- (trigger de alocação), grava snapshot e ajusta discount/total
-- (free_shipping zera delivery_fee sem inflar discount).
-- Teto (max_redeem_share_of_order) vale para o resgate direto de pontos;
-- reward é benefício configurado pelo admin e só não passa da base.
-- Erro loyalty_* = exceção = rollback total (nenhum pedido nasce).
-- Retry com a mesma idempotency_key devolve o snapshot sem debitar de novo;
-- retry pedindo resgate diferente do gravado é loyalty_idempotency_conflict.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.place_order_loyalty(
  _idempotency_key uuid, _user_id uuid, _customer_name text,
  _customer_phone text, _cep text, _delivery_address text,
  _delivery_date date, _delivery_slot text, _payment_method text,
  _notes text, _items jsonb, _coupon_code text DEFAULT NULL,
  _fulfillment_type text DEFAULT 'delivery',
  _delivery_instructions text DEFAULT NULL,
  _substitution_preference text DEFAULT 'contact_me',
  _guest_token_hash text DEFAULT NULL,
  _checkout_fingerprint text DEFAULT NULL,
  _abandoned_session_key_hash text DEFAULT NULL,
  _loyalty_points integer DEFAULT 0,
  _reward_id uuid DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  cfg public.loyalty_settings;
  result jsonb;
  ord public.orders;
  rew public.loyalty_rewards;
  direct_points integer := coalesce(_loyalty_points, 0);
  total_points integer;
  subtotal_cents integer;
  promo_shipping_cents integer := 0;
  base_cents integer;
  cap_cents integer;
  direct_cents integer := 0;
  reward_cents integer := 0;
  merch_cents integer;
  shipping_cents integer := 0;
  bal integer;
  tx_id uuid;
  snap_points integer;
  snap_cents integer;
  snap_reward uuid;
BEGIN
  IF direct_points < 0 THEN
    RAISE EXCEPTION 'loyalty_invalid_points';
  END IF;
  IF direct_points > 0 OR _reward_id IS NOT NULL THEN
    IF _user_id IS NULL THEN
      RAISE EXCEPTION 'loyalty_user_required';
    END IF;
    SELECT * INTO cfg FROM public.loyalty_settings WHERE id;
    IF NOT FOUND OR NOT cfg.active OR NOT cfg.redemption_enabled THEN
      RAISE EXCEPTION 'loyalty_redemption_disabled';
    END IF;
    -- Serializa resgates do mesmo cliente (saldo/limites) antes do checkout.
    PERFORM pg_advisory_xact_lock(hashtext('loyalty:' || _user_id::text));
  END IF;

  result := public.place_order_checkout(
    _idempotency_key, _user_id, _customer_name, _customer_phone, _cep,
    _delivery_address, _delivery_date, _delivery_slot, _payment_method,
    _notes, _items, _coupon_code, _fulfillment_type,
    _delivery_instructions, _substitution_preference, _guest_token_hash,
    _checkout_fingerprint, _abandoned_session_key_hash);

  IF coalesce((result->>'ok')::boolean, false) IS NOT TRUE THEN
    RETURN result || jsonb_build_object(
      'loyalty_points', 0, 'loyalty_discount_cents', 0, 'reward_id', NULL);
  END IF;

  SELECT * INTO ord FROM public.orders
  WHERE id = (result->>'id')::uuid FOR UPDATE;

  IF coalesce((result->>'duplicate')::boolean, false) THEN
    SELECT coalesce(sum(r.points), 0)::integer,
           coalesce(sum(r.discount_cents), 0)::integer,
           max(r.reward_id::text)::uuid
      INTO snap_points, snap_cents, snap_reward
    FROM public.order_loyalty_redemptions r
    WHERE r.order_id = ord.id AND r.reversed_at IS NULL;
    IF (direct_points > 0 OR _reward_id IS NOT NULL)
       AND (snap_points = 0
            OR snap_reward IS DISTINCT FROM _reward_id
            OR (direct_points > 0 AND NOT EXISTS (
                  SELECT 1 FROM public.order_loyalty_redemptions r
                  WHERE r.order_id = ord.id AND r.reversed_at IS NULL
                    AND r.discount_type = 'points'
                    AND r.points = direct_points))) THEN
      RAISE EXCEPTION 'loyalty_idempotency_conflict';
    END IF;
    RETURN result || jsonb_build_object(
      'subtotal', ord.subtotal, 'delivery_fee', ord.delivery_fee,
      'discount', ord.discount, 'total', ord.total,
      'loyalty_points', snap_points,
      'loyalty_discount_cents', snap_cents,
      'reward_id', snap_reward);
  END IF;

  IF direct_points = 0 AND _reward_id IS NULL THEN
    RETURN result || jsonb_build_object(
      'loyalty_points', 0, 'loyalty_discount_cents', 0, 'reward_id', NULL);
  END IF;
  IF ord.user_id IS DISTINCT FROM _user_id THEN
    RAISE EXCEPTION 'loyalty_user_mismatch';
  END IF;

  -- Base do teto/desconto: subtotal menos desconto promo de MERCADORIA
  -- (desconto de frete grátis da promo não reduz a base de pontos).
  subtotal_cents := round(ord.subtotal * 100)::integer;
  IF to_regclass('public.order_promotions') IS NOT NULL THEN
    SELECT coalesce(sum(op.discount_cents), 0)::integer
      INTO promo_shipping_cents
    FROM public.order_promotions op
    JOIN public.promotions p ON p.id = op.promotion_id
    WHERE op.order_id = ord.id AND p.type = 'free_shipping';
  END IF;
  base_cents := greatest(0, subtotal_cents
    - (round(ord.discount * 100)::integer - promo_shipping_cents));
  cap_cents := floor(base_cents * cfg.max_redeem_share_of_order)::integer;

  IF direct_points > 0 THEN
    IF direct_points < cfg.min_redeem_points THEN
      RAISE EXCEPTION 'loyalty_min_redeem';
    END IF;
    direct_cents := floor(direct_points * 100.0
                          / cfg.points_per_real_redeemed)::integer;
    IF direct_cents <= 0 OR direct_cents > cap_cents THEN
      RAISE EXCEPTION 'loyalty_cap_exceeded';
    END IF;
  END IF;

  IF _reward_id IS NOT NULL THEN
    SELECT * INTO rew FROM public.loyalty_rewards
    WHERE id = _reward_id FOR UPDATE;
    IF NOT FOUND OR NOT rew.active
       OR (rew.starts_at IS NOT NULL AND rew.starts_at > now())
       OR (rew.ends_at IS NOT NULL AND rew.ends_at < now()) THEN
      RAISE EXCEPTION 'loyalty_reward_unavailable';
    END IF;
    IF rew.stock IS NOT NULL AND (
      SELECT count(*) FROM public.order_loyalty_redemptions r
      WHERE r.reward_id = rew.id AND r.reversed_at IS NULL) >= rew.stock THEN
      RAISE EXCEPTION 'loyalty_reward_out_of_stock';
    END IF;
    IF rew.limit_per_user IS NOT NULL AND (
      SELECT count(*) FROM public.order_loyalty_redemptions r
      WHERE r.reward_id = rew.id AND r.user_id = _user_id
        AND r.reversed_at IS NULL) >= rew.limit_per_user THEN
      RAISE EXCEPTION 'loyalty_reward_limit';
    END IF;
    reward_cents := CASE rew.discount_type
      WHEN 'percent' THEN floor(base_cents * rew.value / 100.0)::integer
      WHEN 'fixed' THEN least(round(rew.value * 100)::integer, base_cents)
      ELSE 0 END;
    IF rew.discount_type = 'free_shipping' THEN
      shipping_cents := round(ord.delivery_fee * 100)::integer;
      IF shipping_cents <= 0 THEN
        RAISE EXCEPTION 'loyalty_reward_not_applicable';
      END IF;
    ELSIF reward_cents <= 0 THEN
      RAISE EXCEPTION 'loyalty_reward_not_applicable';
    END IF;
  END IF;

  merch_cents := direct_cents + reward_cents;
  IF merch_cents > base_cents THEN
    RAISE EXCEPTION 'loyalty_cap_exceeded';
  END IF;
  total_points := direct_points + coalesce(rew.points_cost, 0);
  SELECT available INTO bal FROM public.loyalty_balance(_user_id);
  IF bal < total_points THEN
    RAISE EXCEPTION 'loyalty_insufficient_balance';
  END IF;

  IF direct_points > 0 THEN
    INSERT INTO public.loyalty_transactions (
      user_id, kind, points, status, description, order_ref,
      idempotency_key, confirmed_at, metadata)
    VALUES (
      _user_id, 'redeem', -direct_points, 'confirmed',
      'Resgate de pontos — pedido ' || ord.order_number, ord.id::text,
      'redeem:order:' || ord.id::text, now(),
      jsonb_build_object('base_cents', base_cents, 'cap_cents', cap_cents,
                         'discount_cents', direct_cents))
    RETURNING id INTO tx_id;
    INSERT INTO public.order_loyalty_redemptions (
      order_id, user_id, transaction_id, reward_id, points,
      discount_type, discount_cents, base_cents, value_snapshot)
    VALUES (ord.id, _user_id, tx_id, NULL, direct_points, 'points',
            direct_cents, base_cents, NULL);
  END IF;

  IF _reward_id IS NOT NULL THEN
    INSERT INTO public.loyalty_transactions (
      user_id, kind, points, status, description, order_ref, reward_id,
      idempotency_key, confirmed_at, metadata)
    VALUES (
      _user_id, 'reward', -rew.points_cost, 'confirmed',
      'Recompensa ' || rew.name || ' — pedido ' || ord.order_number,
      ord.id::text, rew.id,
      'reward:order:' || ord.id::text || ':' || rew.id::text, now(),
      jsonb_build_object('base_cents', base_cents,
                         'discount_type', rew.discount_type,
                         'discount_cents',
                           reward_cents + shipping_cents))
    RETURNING id INTO tx_id;
    INSERT INTO public.order_loyalty_redemptions (
      order_id, user_id, transaction_id, reward_id, points,
      discount_type, discount_cents, base_cents, value_snapshot)
    VALUES (ord.id, _user_id, tx_id, rew.id, rew.points_cost,
            rew.discount_type, reward_cents + shipping_cents,
            base_cents, rew.value);
  END IF;

  UPDATE public.orders SET
    discount = round(discount + merch_cents / 100.0, 2),
    delivery_fee = CASE WHEN shipping_cents > 0 THEN 0
                        ELSE delivery_fee END,
    total = greatest(0, round(total - (merch_cents + shipping_cents)
                              / 100.0, 2))
  WHERE id = ord.id
  RETURNING * INTO ord;

  RETURN result || jsonb_build_object(
    'subtotal', ord.subtotal, 'delivery_fee', ord.delivery_fee,
    'discount', ord.discount, 'total', ord.total,
    'loyalty_points', total_points,
    'loyalty_discount_cents', merch_cents + shipping_cents,
    'reward_id', _reward_id);
END $$;
REVOKE ALL ON FUNCTION public.place_order_loyalty(
  uuid, uuid, text, text, text, text, date, text, text, text, jsonb, text,
  text, text, text, text, text, text, integer, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.place_order_loyalty(
  uuid, uuid, text, text, text, text, date, text, text, text, jsonb, text,
  text, text, text, text, text, text, integer, uuid)
  TO service_role;

-- ---------------------------------------------------------------------------
-- Recorrência multi-item: subscriptions vira o "plano" (nome, frequência,
-- fulfillment/endereço) e os produtos moram em subscription_items.
-- product_id/quantity/frequency_days legados são preservados (mirror do
-- primeiro item/frequência) para telas antigas continuarem lendo.
-- ---------------------------------------------------------------------------
ALTER TABLE public.subscriptions
  ADD COLUMN IF NOT EXISTS name text
    CHECK (name IS NULL OR char_length(btrim(name)) BETWEEN 1 AND 120),
  ADD COLUMN IF NOT EXISTS frequency_type text
    CHECK (frequency_type IS NULL OR frequency_type IN
      ('weekly', 'biweekly', 'monthly', 'custom')),
  ADD COLUMN IF NOT EXISTS interval_days integer
    CHECK (interval_days IS NULL OR interval_days BETWEEN 1 AND 90),
  ADD COLUMN IF NOT EXISTS fulfillment_type text NOT NULL DEFAULT 'delivery'
    CHECK (fulfillment_type IN ('delivery', 'pickup')),
  ADD COLUMN IF NOT EXISTS cep text
    CHECK (cep IS NULL OR cep ~ '^[0-9]{8}$'),
  ADD COLUMN IF NOT EXISTS delivery_address text
    CHECK (delivery_address IS NULL
           OR char_length(btrim(delivery_address)) BETWEEN 3 AND 300),
  ADD COLUMN IF NOT EXISTS delivery_slot text
    REFERENCES public.delivery_slots(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS notes text
    CHECK (notes IS NULL OR char_length(notes) <= 500);

-- Backfill legado: tipo/intervalo a partir de frequency_days e nome do
-- produto. Endereço legado não existe: linhas antigas ficam delivery sem
-- endereço (a proposta aponta delivery_address_missing até o cliente
-- completar); INSERT novo de delivery exige endereço completo (trigger).
ALTER TABLE public.subscriptions DISABLE TRIGGER subscriptions_validate;
ALTER TABLE public.subscriptions DISABLE TRIGGER subscriptions_log;
UPDATE public.subscriptions s SET
  frequency_type = coalesce(s.frequency_type, CASE s.frequency_days
    WHEN 7 THEN 'weekly' WHEN 15 THEN 'biweekly' WHEN 30 THEN 'monthly'
    ELSE 'custom' END),
  interval_days = coalesce(s.interval_days, s.frequency_days),
  name = coalesce(s.name, (SELECT p.name FROM public.products p
                           WHERE p.id = s.product_id))
WHERE s.frequency_type IS NULL OR s.interval_days IS NULL OR s.name IS NULL;
ALTER TABLE public.subscriptions ENABLE TRIGGER subscriptions_validate;
ALTER TABLE public.subscriptions ENABLE TRIGGER subscriptions_log;

ALTER TABLE public.subscriptions
  ALTER COLUMN product_id DROP NOT NULL,
  ALTER COLUMN quantity SET DEFAULT 1;
-- frequency_days legado passa a aceitar custom (1..90), sincronizado.
ALTER TABLE public.subscriptions
  DROP CONSTRAINT IF EXISTS subscriptions_frequency_days_check;
DO $$ BEGIN
  ALTER TABLE public.subscriptions
    ADD CONSTRAINT subscriptions_frequency_days_check
    CHECK (frequency_days BETWEEN 1 AND 90);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.subscriptions
    ADD CONSTRAINT subscriptions_frequency_shape_check
    CHECK (
      (frequency_type = 'weekly' AND interval_days = 7)
      OR (frequency_type = 'biweekly' AND interval_days = 15)
      OR (frequency_type = 'monthly' AND interval_days = 30)
      OR (frequency_type = 'custom'
          AND interval_days BETWEEN 1 AND 90));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.subscriptions
    ADD CONSTRAINT subscriptions_pickup_shape_check
    CHECK (fulfillment_type = 'delivery'
           OR (cep IS NULL AND delivery_address IS NULL
               AND delivery_slot IS NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Cai a unicidade "uma recorrência por produto/cliente": multi-item e
-- vários planos do mesmo produto passam a ser permitidos.
DROP INDEX IF EXISTS public.subscriptions_one_open_per_product;
CREATE INDEX IF NOT EXISTS subscriptions_due_idx
  ON public.subscriptions (next_date) WHERE status = 'active';

-- Cliente edita os campos do plano; user_id/product_id legado e datas de
-- sistema continuam fora do alcance da API.
REVOKE UPDATE ON public.subscriptions FROM authenticated;
GRANT UPDATE (name, quantity, frequency_days, frequency_type, interval_days,
              next_date, status, fulfillment_type, cep, delivery_address,
              delivery_slot, notes, updated_at)
  ON public.subscriptions TO authenticated;
-- Admin lê todas as recorrências (painel); escrita continua do dono/sistema.
DROP POLICY IF EXISTS "Recorrência: admin lê todas" ON public.subscriptions;
CREATE POLICY "Recorrência: admin lê todas" ON public.subscriptions
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

CREATE TABLE IF NOT EXISTS public.subscription_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL
    REFERENCES public.subscriptions(id) ON DELETE CASCADE,
  product_id text NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  variant_id text REFERENCES public.product_variants(id) ON DELETE SET NULL,
  quantity integer NOT NULL DEFAULT 1 CHECK (quantity BETWEEN 1 AND 99),
  estimated_grams integer
    CHECK (estimated_grams IS NULL
           OR estimated_grams BETWEEN 1 AND 100000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS subscription_items_unique_item
  ON public.subscription_items
     (subscription_id, product_id, coalesce(variant_id, ''));
CREATE INDEX IF NOT EXISTS subscription_items_subscription_idx
  ON public.subscription_items (subscription_id);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.subscription_items
  TO authenticated;
GRANT ALL ON public.subscription_items TO service_role;
ALTER TABLE public.subscription_items ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Itens recorrência: dono gerencia" ON public.subscription_items;
CREATE POLICY "Itens recorrência: dono gerencia" ON public.subscription_items
  FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.subscriptions s
                 WHERE s.id = subscription_id AND s.user_id = auth.uid()))
  WITH CHECK (EXISTS (SELECT 1 FROM public.subscriptions s
                      WHERE s.id = subscription_id
                        AND s.user_id = auth.uid()));
DROP POLICY IF EXISTS "Itens recorrência: admin lê" ON public.subscription_items;
CREATE POLICY "Itens recorrência: admin lê" ON public.subscription_items
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));
DROP TRIGGER IF EXISTS subscription_items_updated_at ON public.subscription_items;
CREATE TRIGGER subscription_items_updated_at
  BEFORE UPDATE ON public.subscription_items
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- Backfill: item legado de cada recorrência existente.
INSERT INTO public.subscription_items (subscription_id, product_id, quantity)
SELECT s.id, s.product_id, s.quantity
FROM public.subscriptions s
WHERE s.product_id IS NOT NULL
ON CONFLICT (subscription_id, product_id, coalesce(variant_id, ''))
DO NOTHING;

-- Item válido: assinatura não cancelada e variação pertencente ao produto.
CREATE OR REPLACE FUNCTION public.validate_subscription_item()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE sub_status text;
BEGIN
  SELECT status INTO sub_status FROM public.subscriptions
  WHERE id = NEW.subscription_id;
  IF sub_status = 'cancelled' THEN
    RAISE EXCEPTION 'Recorrência cancelada não pode ser alterada';
  END IF;
  IF NEW.variant_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.product_variants v
    WHERE v.id = NEW.variant_id AND v.product_id = NEW.product_id) THEN
    RAISE EXCEPTION 'Variação não pertence ao produto';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.validate_subscription_item()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS subscription_items_validate ON public.subscription_items;
CREATE TRIGGER subscription_items_validate
  BEFORE INSERT OR UPDATE ON public.subscription_items
  FOR EACH ROW EXECUTE FUNCTION public.validate_subscription_item();

-- ---------------------------------------------------------------------------
-- validate_subscription (substitui a legada):
--   * sincroniza frequency_type/interval_days/frequency_days (presets
--     7/15/30; custom 1..90; cliente legado que só manda frequency_days
--     continua funcionando);
--   * cancelada é definitiva; dono não muda; produto legado não muda;
--   * datas: ativa nasce/retoma/muda next_date entre amanhã e 60 dias
--     (sistema/scheduler usa app.subscription_system=1 e pula a janela);
--   * delivery novo (ou endereço mexido) exige CEP+endereço+faixa;
--     pickup não carrega endereço; legado sem endereço não é barrado
--     em edição que não toca no endereço.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.validate_subscription()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  p record;
  system_write boolean :=
    coalesce(current_setting('app.subscription_system', true), '') = '1';
BEGIN
  -- Sincronização de frequência (antes dos CHECKs de forma).
  IF NEW.frequency_type IS NULL THEN
    NEW.frequency_type := CASE NEW.frequency_days
      WHEN 7 THEN 'weekly' WHEN 15 THEN 'biweekly' WHEN 30 THEN 'monthly'
      ELSE 'custom' END;
    NEW.interval_days := coalesce(NEW.interval_days, NEW.frequency_days);
  ELSIF NEW.frequency_type = 'custom' THEN
    IF TG_OP = 'UPDATE' AND NEW.interval_days IS NOT DISTINCT FROM OLD.interval_days
       AND NEW.frequency_days IS DISTINCT FROM OLD.frequency_days THEN
      NEW.interval_days := NEW.frequency_days;
    END IF;
    NEW.interval_days := coalesce(NEW.interval_days, NEW.frequency_days);
    NEW.frequency_days := NEW.interval_days;
  ELSE
    NEW.interval_days := CASE NEW.frequency_type
      WHEN 'weekly' THEN 7 WHEN 'biweekly' THEN 15 ELSE 30 END;
    NEW.frequency_days := NEW.interval_days;
  END IF;
  IF NEW.interval_days IS NULL OR NEW.interval_days NOT BETWEEN 1 AND 90 THEN
    RAISE EXCEPTION 'Intervalo da recorrência deve ser de 1 a 90 dias';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.status = 'cancelled' AND NOT system_write THEN
      RAISE EXCEPTION 'Recorrência cancelada não pode ser alterada';
    END IF;
    IF NEW.user_id <> OLD.user_id THEN
      RAISE EXCEPTION 'Cliente da recorrência não pode mudar';
    END IF;
    IF OLD.product_id IS NOT NULL
       AND NEW.product_id IS DISTINCT FROM OLD.product_id THEN
      RAISE EXCEPTION 'Produto legado da recorrência não pode mudar';
    END IF;
    IF NEW.created_at <> OLD.created_at THEN
      RAISE EXCEPTION 'Data de criação não pode mudar';
    END IF;
  END IF;
  IF NEW.status = 'cancelled' THEN
    NEW.cancelled_at := coalesce(NEW.cancelled_at, now());
  ELSE
    NEW.cancelled_at := NULL;
  END IF;

  IF NEW.fulfillment_type = 'pickup' THEN
    NEW.cep := NULL;
    NEW.delivery_address := NULL;
    NEW.delivery_slot := NULL;
  ELSIF NOT system_write AND (
      TG_OP = 'INSERT'
      OR NEW.fulfillment_type IS DISTINCT FROM OLD.fulfillment_type
      OR NEW.cep IS DISTINCT FROM OLD.cep
      OR NEW.delivery_address IS DISTINCT FROM OLD.delivery_address
      OR NEW.delivery_slot IS DISTINCT FROM OLD.delivery_slot) THEN
    IF NEW.cep IS NULL OR NEW.cep !~ '^[0-9]{8}$'
       OR nullif(btrim(coalesce(NEW.delivery_address, '')), '') IS NULL
       OR NEW.delivery_slot IS NULL THEN
      RAISE EXCEPTION 'Recorrência de entrega exige CEP, endereço e faixa de horário';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.delivery_slots s
                   WHERE s.id = NEW.delivery_slot AND s.active) THEN
      RAISE EXCEPTION 'Faixa de horário indisponível';
    END IF;
  END IF;

  IF NOT system_write AND NEW.status = 'active'
     AND (TG_OP = 'INSERT' OR OLD.status <> 'active') THEN
    IF NEW.product_id IS NOT NULL THEN
      SELECT active, stock INTO p FROM public.products
      WHERE id = NEW.product_id;
      IF NOT FOUND OR NOT p.active
         OR (p.stock IS NOT NULL AND p.stock <= 0) THEN
        RAISE EXCEPTION 'Produto indisponível no momento'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;
  IF NOT system_write AND NEW.status = 'active'
     AND (TG_OP = 'INSERT' OR NEW.next_date IS DISTINCT FROM OLD.next_date
          OR OLD.status <> 'active') THEN
    IF NEW.next_date < (now() AT TIME ZONE 'America/Sao_Paulo')::date + 1 THEN
      RAISE EXCEPTION 'A próxima compra deve ser a partir de amanhã';
    END IF;
    IF NEW.next_date > (now() AT TIME ZONE 'America/Sao_Paulo')::date + 60 THEN
      RAISE EXCEPTION 'A próxima compra deve ser em até 60 dias';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.validate_subscription()
  FROM PUBLIC, anon, authenticated;

-- Histórico ganha os campos novos sem perder as chaves legadas.
CREATE OR REPLACE FUNCTION public.log_subscription_event()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE ev text; d jsonb := '{}'::jsonb;
BEGIN
  IF TG_OP = 'INSERT' THEN
    ev := 'created';
    d := jsonb_build_object(
      'quantity', NEW.quantity, 'frequency_days', NEW.frequency_days,
      'frequency_type', NEW.frequency_type,
      'interval_days', NEW.interval_days, 'next_date', NEW.next_date,
      'name', NEW.name, 'fulfillment_type', NEW.fulfillment_type);
  ELSIF NEW.status <> OLD.status THEN
    ev := CASE WHEN NEW.status = 'cancelled' THEN 'cancelled'
               WHEN NEW.status = 'paused' THEN 'paused' ELSE 'resumed' END;
    IF NEW.next_date IS DISTINCT FROM OLD.next_date THEN
      d := jsonb_build_object('next_date', NEW.next_date);
    END IF;
  ELSE
    IF NEW.quantity <> OLD.quantity THEN
      d := d || jsonb_build_object('quantity', NEW.quantity);
    END IF;
    IF NEW.frequency_days <> OLD.frequency_days THEN
      d := d || jsonb_build_object('frequency_days', NEW.frequency_days);
    END IF;
    IF NEW.frequency_type IS DISTINCT FROM OLD.frequency_type THEN
      d := d || jsonb_build_object('frequency_type', NEW.frequency_type);
    END IF;
    IF NEW.interval_days IS DISTINCT FROM OLD.interval_days THEN
      d := d || jsonb_build_object('interval_days', NEW.interval_days);
    END IF;
    IF NEW.next_date IS DISTINCT FROM OLD.next_date THEN
      d := d || jsonb_build_object('next_date', NEW.next_date);
    END IF;
    IF NEW.name IS DISTINCT FROM OLD.name THEN
      d := d || jsonb_build_object('name', NEW.name);
    END IF;
    IF NEW.fulfillment_type IS DISTINCT FROM OLD.fulfillment_type THEN
      d := d || jsonb_build_object('fulfillment_type', NEW.fulfillment_type);
    END IF;
    IF d = '{}'::jsonb THEN RETURN NEW; END IF;
    ev := 'edited';
  END IF;
  INSERT INTO public.subscription_events
    (subscription_id, user_id, event, details)
  VALUES (NEW.id, NEW.user_id, ev, d);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.log_subscription_event()
  FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Propostas de recorrência. Snapshot completo (itens/preços/problemas/
-- totais em centavos) para o cliente confirmar e montar o carrinho com
-- preço atual conferido na geração; nenhum pedido/cobrança nasce daqui.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.subscription_occurrences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL
    REFERENCES public.subscriptions(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  occurrence_date date NOT NULL,
  status text NOT NULL DEFAULT 'awaiting_confirmation'
    CHECK (status IN ('proposed', 'awaiting_confirmation', 'confirmed',
                      'skipped', 'expired', 'cancelled')),
  items_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb,
  problems jsonb NOT NULL DEFAULT '[]'::jsonb,
  subtotal_cents integer NOT NULL DEFAULT 0 CHECK (subtotal_cents >= 0),
  savings_cents integer NOT NULL DEFAULT 0 CHECK (savings_cents >= 0),
  delivery_fee_cents integer NOT NULL DEFAULT 0
    CHECK (delivery_fee_cents >= 0),
  total_cents integer NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
  order_id uuid REFERENCES public.orders(id) ON DELETE SET NULL,
  notified_at timestamptz,
  confirmed_at timestamptz,
  skipped_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (subscription_id, occurrence_date)
);
CREATE INDEX IF NOT EXISTS subscription_occurrences_user_idx
  ON public.subscription_occurrences (user_id, status, occurrence_date);
GRANT SELECT ON public.subscription_occurrences TO authenticated;
GRANT ALL ON public.subscription_occurrences TO service_role;
ALTER TABLE public.subscription_occurrences ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Propostas: ler as próprias" ON public.subscription_occurrences;
CREATE POLICY "Propostas: ler as próprias" ON public.subscription_occurrences
  FOR SELECT TO authenticated
  USING (user_id = auth.uid() OR public.has_role(auth.uid(), 'admin'));
DROP TRIGGER IF EXISTS subscription_occurrences_updated_at
  ON public.subscription_occurrences;
CREATE TRIGGER subscription_occurrences_updated_at
  BEFORE UPDATE ON public.subscription_occurrences
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ---------------------------------------------------------------------------
-- process_due_subscriptions: gera propostas vencidas (service_role).
-- Lock global + FOR UPDATE SKIP LOCKED + unique(subscription_id,
-- occurrence_date) = repetição/concorrência não duplica proposta.
-- Valida produto ativo, preço atual (old_price vira savings), estoque
-- disponível (stock_available da Fase 20; NULL = desconhecido, vira
-- problema, nunca inventa saldo) e, em delivery, zona/faixa/capacidade/
-- fechamento/antecedência. Avança next_date por intervalos até passar de
-- hoje (ciclos perdidos no downtime não viram enxurrada de propostas).
-- Notificação in_app só se recurring_reminder permitir. Sem pedido/cobrança.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.process_due_subscriptions(
  _now timestamptz DEFAULT now(), _limit integer DEFAULT 100)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  cfg public.loyalty_settings;
  today_local date := (_now AT TIME ZONE 'America/Sao_Paulo')::date;
  sub public.subscriptions;
  item record;
  prod public.products;
  var public.product_variants;
  zone public.delivery_zones;
  slot public.delivery_slots;
  dcfg public.delivery_settings;
  items jsonb;
  problems jsonb;
  item_problems jsonb;
  unit_cents integer;
  old_cents integer;
  line_cents integer;
  grams integer;
  avail numeric;
  subtotal_cents integer;
  savings_cents integer;
  fee_cents integer;
  occ_id uuid;
  next_d date;
  processed integer := 0;
  created integer := 0;
  notified integer := 0;
  expired_count integer := 0;
  pref boolean;
  prod_found boolean;
BEGIN
  SELECT * INTO cfg FROM public.loyalty_settings WHERE id;
  IF FOUND AND NOT cfg.scheduler_enabled THEN
    RETURN jsonb_build_object('ok', true, 'disabled', true,
      'processed', 0, 'created', 0, 'notified', 0, 'expired', 0);
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('process-due-subscriptions'));
  SELECT * INTO dcfg FROM public.delivery_settings WHERE id;

  -- Propostas cuja data passou sem confirmação expiram (não somem).
  UPDATE public.subscription_occurrences
  SET status = 'expired'
  WHERE status IN ('proposed', 'awaiting_confirmation')
    AND occurrence_date < today_local;
  GET DIAGNOSTICS expired_count = ROW_COUNT;

  FOR sub IN
    SELECT s.* FROM public.subscriptions s
    WHERE s.status = 'active' AND s.next_date <= today_local
    ORDER BY s.next_date, s.created_at, s.id
    LIMIT least(greatest(coalesce(_limit, 100), 1), 1000)
    FOR UPDATE SKIP LOCKED
  LOOP
    processed := processed + 1;
    items := '[]'::jsonb;
    problems := '[]'::jsonb;
    subtotal_cents := 0;
    savings_cents := 0;
    fee_cents := 0;

    IF sub.next_date < today_local THEN
      problems := problems || jsonb_build_object(
        'code', 'occurrence_overdue', 'occurrence_date', sub.next_date);
    END IF;

    FOR item IN
      SELECT i.product_id, i.variant_id, i.quantity, i.estimated_grams
      FROM public.subscription_items i
      WHERE i.subscription_id = sub.id
      UNION ALL
      SELECT sub.product_id, NULL, sub.quantity, NULL
      WHERE sub.product_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM public.subscription_items i
                        WHERE i.subscription_id = sub.id)
    LOOP
      item_problems := '[]'::jsonb;
      SELECT * INTO prod FROM public.products WHERE id = item.product_id;
      prod_found := FOUND;
      var := NULL;
      IF item.variant_id IS NOT NULL THEN
        SELECT * INTO var FROM public.product_variants
        WHERE id = item.variant_id AND product_id = item.product_id;
      END IF;
      grams := coalesce(item.estimated_grams, prod.default_grams);
      IF NOT prod_found THEN
        item_problems := item_problems || '"product_not_found"'::jsonb;
        unit_cents := 0; old_cents := NULL; avail := NULL;
      ELSE
        IF NOT prod.active THEN
          item_problems := item_problems || '"product_inactive"'::jsonb;
        END IF;
        IF item.variant_id IS NOT NULL
           AND (var.id IS NULL OR var.status <> 'active') THEN
          item_problems := item_problems || '"variant_unavailable"'::jsonb;
        END IF;
        IF prod.sale_mode = 'weight' THEN
          IF grams IS NULL OR prod.price_per_kg IS NULL THEN
            item_problems := item_problems || '"weight_missing"'::jsonb;
            unit_cents := 0; old_cents := NULL;
          ELSE
            unit_cents := round(prod.price_per_kg * grams / 10.0)::integer;
            old_cents := NULL;
          END IF;
        ELSE
          unit_cents := round(coalesce(var.price, prod.price) * 100)::integer;
          old_cents := CASE
            WHEN coalesce(var.old_price, prod.old_price) IS NOT NULL
             AND coalesce(var.old_price, prod.old_price)
                 > coalesce(var.price, prod.price)
            THEN round(coalesce(var.old_price, prod.old_price)
                       * 100)::integer END;
        END IF;
        -- stock_available levanta exceção p/ produto/variação inexistente:
        -- aqui isso já virou problema do item, então só chama se existe.
        avail := CASE WHEN item.variant_id IS NULL OR var.id IS NOT NULL
                      THEN public.stock_available(item.product_id,
                                                  item.variant_id) END;
        IF avail IS NULL THEN
          item_problems := item_problems || '"stock_unknown"'::jsonb;
        ELSIF avail < item.quantity THEN
          item_problems := item_problems || '"out_of_stock"'::jsonb;
        END IF;
      END IF;
      line_cents := unit_cents * item.quantity;
      subtotal_cents := subtotal_cents + line_cents;
      IF old_cents IS NOT NULL AND old_cents > unit_cents THEN
        savings_cents := savings_cents
          + (old_cents - unit_cents) * item.quantity;
      END IF;
      items := items || jsonb_build_object(
        'product_id', item.product_id,
        'variant_id', item.variant_id,
        'name', prod.name,
        'unit', prod.unit,
        'sale_mode', prod.sale_mode,
        'quantity', item.quantity,
        'estimated_grams', grams,
        'unit_price_cents', unit_cents,
        'old_price_cents', old_cents,
        'line_total_cents', line_cents,
        'available_qty', avail,
        'problems', item_problems);
      IF jsonb_array_length(item_problems) > 0 THEN
        problems := problems || jsonb_build_object(
          'code', 'item_problem', 'product_id', item.product_id,
          'variant_id', item.variant_id, 'problems', item_problems);
      END IF;
    END LOOP;

    IF jsonb_array_length(items) = 0 THEN
      problems := problems || jsonb_build_object('code', 'no_items');
    END IF;

    IF sub.fulfillment_type = 'delivery' THEN
      IF sub.cep IS NULL OR sub.delivery_address IS NULL
         OR sub.delivery_slot IS NULL THEN
        problems := problems
          || jsonb_build_object('code', 'delivery_address_missing');
      ELSE
        SELECT * INTO zone FROM public.delivery_zones z
        WHERE z.active AND sub.cep BETWEEN z.cep_start AND z.cep_end
        ORDER BY z.cep_start DESC LIMIT 1;
        IF NOT FOUND THEN
          problems := problems
            || jsonb_build_object('code', 'delivery_zone_unavailable');
        ELSE
          fee_cents := round(coalesce(zone.fee_override,
                                      dcfg.delivery_fee, 0) * 100)::integer;
          IF dcfg.free_threshold IS NOT NULL
             AND subtotal_cents >= round(dcfg.free_threshold * 100) THEN
            fee_cents := 0;
          END IF;
        END IF;
        SELECT * INTO slot FROM public.delivery_slots s
        WHERE s.id = sub.delivery_slot AND s.active;
        IF NOT FOUND THEN
          problems := problems
            || jsonb_build_object('code', 'delivery_slot_unavailable');
        ELSE
          IF NOT (extract(dow FROM sub.next_date)::integer
                  = ANY (slot.weekdays)) THEN
            problems := problems
              || jsonb_build_object('code', 'delivery_slot_weekday');
          END IF;
          IF EXISTS (SELECT 1 FROM public.delivery_closures c
                     WHERE c.day = sub.next_date) THEN
            problems := problems
              || jsonb_build_object('code', 'delivery_closure');
          END IF;
          IF (SELECT count(*) FROM public.orders o
              WHERE o.delivery_date = sub.next_date
                AND o.delivery_slot = slot.id
                AND o.status <> 'cancelled'
                AND o.fulfillment_type = 'delivery') >= slot.capacity THEN
            problems := problems
              || jsonb_build_object('code', 'delivery_slot_full');
          END IF;
          IF sub.next_date = today_local
             AND sub.next_date + make_interval(hours => slot.start_hour)
                 < (_now AT TIME ZONE 'America/Sao_Paulo')
                   + make_interval(mins => coalesce(dcfg.min_lead_minutes, 0))
          THEN
            problems := problems
              || jsonb_build_object('code', 'delivery_slot_lead_time');
          END IF;
        END IF;
      END IF;
    END IF;

    occ_id := NULL;
    INSERT INTO public.subscription_occurrences (
      subscription_id, user_id, occurrence_date, status, items_snapshot,
      problems, subtotal_cents, savings_cents, delivery_fee_cents,
      total_cents)
    VALUES (
      sub.id, sub.user_id, sub.next_date, 'awaiting_confirmation', items,
      problems, subtotal_cents, savings_cents, fee_cents,
      subtotal_cents + fee_cents)
    ON CONFLICT (subscription_id, occurrence_date) DO NOTHING
    RETURNING id INTO occ_id;

    IF occ_id IS NOT NULL THEN
      created := created + 1;
      SELECT coalesce(np.recurring_reminder, true) INTO pref
      FROM public.notification_preferences np
      WHERE np.user_id = sub.user_id;
      pref := coalesce(pref, true);
      IF pref THEN
        INSERT INTO public.notifications (
          user_id, event, title, body, channel, delivery_status)
        VALUES (
          sub.user_id, 'recurring_reminder',
          'Sua compra recorrente está pronta para confirmar',
          'Confira os itens e preços atuais da proposta de '
            || to_char(sub.next_date, 'DD/MM/YYYY')
            || '. Nada será pedido ou cobrado sem a sua confirmação.',
          'in_app', 'sent');
        UPDATE public.subscription_occurrences
        SET notified_at = now() WHERE id = occ_id;
        notified := notified + 1;
      END IF;
    END IF;

    next_d := sub.next_date;
    WHILE next_d <= today_local LOOP
      next_d := next_d + coalesce(sub.interval_days, sub.frequency_days);
    END LOOP;
    PERFORM set_config('app.subscription_system', '1', true);
    UPDATE public.subscriptions SET next_date = next_d WHERE id = sub.id;
    PERFORM set_config('app.subscription_system', '', true);
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'processed', processed,
    'created', created, 'notified', notified, 'expired', expired_count);
END $$;
REVOKE ALL ON FUNCTION public.process_due_subscriptions(timestamptz, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_due_subscriptions(timestamptz, integer)
  TO service_role;

-- ---------------------------------------------------------------------------
-- Confirmar/pular proposta (dono apenas). Confirmar devolve o snapshot
-- para montar o carrinho (itens sem problema); não cria pedido/cobrança.
-- Reconfirmar/repular é idempotente; proposta vencida expira.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.confirm_subscription_occurrence(
  _occurrence_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  occ public.subscription_occurrences;
  sub public.subscriptions;
  cart_items jsonb;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'forbidden'; END IF;
  SELECT * INTO occ FROM public.subscription_occurrences
  WHERE id = _occurrence_id FOR UPDATE;
  IF NOT FOUND OR occ.user_id <> auth.uid() THEN
    RAISE EXCEPTION 'occurrence_not_found';
  END IF;
  SELECT * INTO sub FROM public.subscriptions WHERE id = occ.subscription_id;
  IF occ.status IN ('proposed', 'awaiting_confirmation')
     AND occ.occurrence_date
         < (now() AT TIME ZONE 'America/Sao_Paulo')::date THEN
    UPDATE public.subscription_occurrences SET status = 'expired'
    WHERE id = occ.id RETURNING * INTO occ;
  END IF;
  IF occ.status = 'expired' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'occurrence_expired',
      'occurrence_id', occ.id, 'status', occ.status);
  END IF;
  IF occ.status IN ('skipped', 'cancelled') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'occurrence_closed',
      'occurrence_id', occ.id, 'status', occ.status);
  END IF;
  IF occ.status IN ('proposed', 'awaiting_confirmation') THEN
    UPDATE public.subscription_occurrences
    SET status = 'confirmed', confirmed_at = now()
    WHERE id = occ.id RETURNING * INTO occ;
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'product_id', elem->>'product_id',
           'variant_id', elem->'variant_id',
           'quantity', (elem->>'quantity')::integer,
           'estimated_grams', elem->'estimated_grams',
           'unit_price_cents', (elem->>'unit_price_cents')::integer)
         ORDER BY elem->>'product_id'), '[]'::jsonb)
    INTO cart_items
  FROM jsonb_array_elements(occ.items_snapshot) elem
  WHERE jsonb_array_length(coalesce(elem->'problems', '[]'::jsonb)) = 0;
  RETURN jsonb_build_object(
    'ok', true, 'occurrence_id', occ.id,
    'subscription_id', occ.subscription_id,
    'occurrence_date', occ.occurrence_date, 'status', occ.status,
    'items', cart_items, 'items_snapshot', occ.items_snapshot,
    'problems', occ.problems,
    'subtotal_cents', occ.subtotal_cents,
    'savings_cents', occ.savings_cents,
    'delivery_fee_cents', occ.delivery_fee_cents,
    'total_cents', occ.total_cents,
    'fulfillment_type', sub.fulfillment_type, 'cep', sub.cep,
    'delivery_address', sub.delivery_address,
    'delivery_slot', sub.delivery_slot, 'order_id', occ.order_id);
END $$;
REVOKE ALL ON FUNCTION public.confirm_subscription_occurrence(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.confirm_subscription_occurrence(uuid)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.skip_subscription_occurrence(
  _occurrence_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE occ public.subscription_occurrences;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'forbidden'; END IF;
  SELECT * INTO occ FROM public.subscription_occurrences
  WHERE id = _occurrence_id FOR UPDATE;
  IF NOT FOUND OR occ.user_id <> auth.uid() THEN
    RAISE EXCEPTION 'occurrence_not_found';
  END IF;
  IF occ.status = 'confirmed' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'occurrence_confirmed',
      'occurrence_id', occ.id, 'status', occ.status);
  END IF;
  IF occ.status IN ('proposed', 'awaiting_confirmation') THEN
    UPDATE public.subscription_occurrences
    SET status = 'skipped', skipped_at = now()
    WHERE id = occ.id RETURNING * INTO occ;
  END IF;
  RETURN jsonb_build_object('ok', true, 'occurrence_id', occ.id,
    'subscription_id', occ.subscription_id,
    'occurrence_date', occ.occurrence_date, 'status', occ.status);
END $$;
REVOKE ALL ON FUNCTION public.skip_subscription_occurrence(uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.skip_subscription_occurrence(uuid)
  TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Relatórios admin (has_role(admin) ou service_role). Só agregados reais.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.loyalty_admin_report()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE result jsonb;
BEGIN
  IF auth.uid() IS NOT NULL
     AND NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  SELECT jsonb_build_object(
    'settings', (SELECT to_jsonb(s) FROM public.loyalty_settings s WHERE s.id),
    'tiers', coalesce((SELECT jsonb_agg(to_jsonb(t) ORDER BY t.sort_order)
                       FROM public.loyalty_tiers t), '[]'::jsonb),
    'rewards', coalesce((SELECT jsonb_agg(
        to_jsonb(r) || jsonb_build_object('redemptions', (
          SELECT count(*) FROM public.order_loyalty_redemptions x
          WHERE x.reward_id = r.id AND x.reversed_at IS NULL))
        ORDER BY r.sort_order) FROM public.loyalty_rewards r), '[]'::jsonb),
    'campaigns', coalesce((SELECT jsonb_agg(to_jsonb(c)
                              ORDER BY c.created_at DESC)
                           FROM public.loyalty_campaigns c), '[]'::jsonb),
    'points', jsonb_build_object(
      'earned_confirmed', coalesce((SELECT sum(points)
        FROM public.loyalty_transactions
        WHERE kind IN ('earn', 'bonus') AND status = 'confirmed'), 0),
      'pending', coalesce((SELECT sum(points)
        FROM public.loyalty_transactions
        WHERE kind IN ('earn', 'bonus') AND status = 'pending'), 0),
      'redeemed', coalesce((SELECT sum(-points)
        FROM public.loyalty_transactions
        WHERE kind IN ('redeem', 'reward') AND status = 'confirmed'), 0),
      'reversed', coalesce((SELECT sum(-points)
        FROM public.loyalty_transactions
        WHERE kind = 'reversal' AND status = 'confirmed' AND points < 0), 0),
      'available_total', coalesce((SELECT sum(b.available)
        FROM (SELECT DISTINCT user_id FROM public.loyalty_transactions) u
        CROSS JOIN LATERAL public.loyalty_balance(u.user_id) b), 0),
      'expired_total', coalesce((SELECT sum(b.expired)
        FROM (SELECT DISTINCT user_id FROM public.loyalty_transactions) u
        CROSS JOIN LATERAL public.loyalty_balance(u.user_id) b), 0),
      'debt_total', coalesce((SELECT sum(b.debt)
        FROM (SELECT DISTINCT user_id FROM public.loyalty_transactions) u
        CROSS JOIN LATERAL public.loyalty_balance(u.user_id) b), 0),
      'users_with_points', (SELECT count(DISTINCT user_id)
        FROM public.loyalty_transactions)),
    'redemptions', jsonb_build_object(
      'total', (SELECT count(*) FROM public.order_loyalty_redemptions),
      'active', (SELECT count(*) FROM public.order_loyalty_redemptions
                 WHERE reversed_at IS NULL),
      'discount_cents_active', coalesce((
        SELECT sum(discount_cents) FROM public.order_loyalty_redemptions
        WHERE reversed_at IS NULL), 0))
  ) INTO result;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.loyalty_admin_report() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.loyalty_admin_report()
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.recurrence_admin_report()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public AS $$
DECLARE result jsonb;
BEGIN
  IF auth.uid() IS NOT NULL
     AND NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  SELECT jsonb_build_object(
    'scheduler', (SELECT jsonb_build_object(
        'enabled', s.scheduler_enabled, 'status', s.scheduler_status)
      FROM public.loyalty_settings s WHERE s.id),
    'subscriptions', jsonb_build_object(
      'total', (SELECT count(*) FROM public.subscriptions),
      'by_status', coalesce((SELECT jsonb_object_agg(status, n) FROM (
          SELECT status, count(*) AS n FROM public.subscriptions
          GROUP BY status) x), '{}'::jsonb),
      'by_frequency_type', coalesce((SELECT jsonb_object_agg(
          coalesce(frequency_type, 'custom'), n) FROM (
          SELECT frequency_type, count(*) AS n FROM public.subscriptions
          GROUP BY frequency_type) x), '{}'::jsonb),
      'by_fulfillment', coalesce((SELECT jsonb_object_agg(
          fulfillment_type, n) FROM (
          SELECT fulfillment_type, count(*) AS n FROM public.subscriptions
          GROUP BY fulfillment_type) x), '{}'::jsonb),
      'due_now', (SELECT count(*) FROM public.subscriptions
        WHERE status = 'active'
          AND next_date <= (now() AT TIME ZONE 'America/Sao_Paulo')::date),
      'due_next_7_days', (SELECT count(*) FROM public.subscriptions
        WHERE status = 'active'
          AND next_date BETWEEN
            (now() AT TIME ZONE 'America/Sao_Paulo')::date
            AND (now() AT TIME ZONE 'America/Sao_Paulo')::date + 7),
      'items_total', (SELECT count(*) FROM public.subscription_items)),
    'occurrences', jsonb_build_object(
      'total', (SELECT count(*) FROM public.subscription_occurrences),
      'by_status', coalesce((SELECT jsonb_object_agg(status, n) FROM (
          SELECT status, count(*) AS n
          FROM public.subscription_occurrences GROUP BY status) x),
        '{}'::jsonb),
      'with_problems', (SELECT count(*)
        FROM public.subscription_occurrences
        WHERE jsonb_array_length(problems) > 0),
      'awaiting_confirmation', (SELECT count(*)
        FROM public.subscription_occurrences
        WHERE status = 'awaiting_confirmation'))
  ) INTO result;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION public.recurrence_admin_report() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.recurrence_admin_report()
  TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Agendamento diário 09:00 UTC via pg_cron, exception-safe: sem a extensão
-- a migration NÃO quebra e scheduler_status documenta o disparo manual/
-- externo. O job roda como dono do cron (postgres na Supabase), que pode
-- executar a RPC service_role; scheduler_enabled=false pausa sem desagendar.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    BEGIN
      PERFORM cron.unschedule('fase32-process-due-subscriptions');
    EXCEPTION WHEN OTHERS THEN NULL;
    END;
    PERFORM cron.schedule(
      'fase32-process-due-subscriptions', '0 9 * * *',
      'SELECT public.process_due_subscriptions()');
    UPDATE public.loyalty_settings
    SET scheduler_status = 'scheduled_pg_cron' WHERE id;
  ELSE
    UPDATE public.loyalty_settings
    SET scheduler_status = 'pg_cron_unavailable_manual_or_external'
    WHERE id;
  END IF;
EXCEPTION WHEN OTHERS THEN
  UPDATE public.loyalty_settings
  SET scheduler_status = 'pg_cron_unavailable_manual_or_external'
  WHERE id;
END $$;
