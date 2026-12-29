ALTER TABLE public.products ADD COLUMN IF NOT EXISTS image_url text CHECK (image_url IS NULL OR (image_url ~ '^https://' AND char_length(image_url) <= 1000));
COMMENT ON COLUMN public.products.image_url IS 'Foto do produto (https). null = mostra a ilustração padrão da loja';

CREATE TABLE public.cart_items (
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  product_id text NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  qty integer NOT NULL CHECK (qty BETWEEN 1 AND 999),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, product_id)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.cart_items TO authenticated;
GRANT ALL ON public.cart_items TO service_role;
ALTER TABLE public.cart_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Carrinho: ler o próprio" ON public.cart_items FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY "Carrinho: criar o próprio" ON public.cart_items FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
CREATE POLICY "Carrinho: editar o próprio" ON public.cart_items FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
CREATE POLICY "Carrinho: apagar o próprio" ON public.cart_items FOR DELETE TO authenticated USING (user_id = auth.uid());
CREATE TRIGGER cart_items_updated_at BEFORE UPDATE ON public.cart_items FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.delivery_slots (
  id text PRIMARY KEY,
  label text NOT NULL,
  start_hour int NOT NULL CHECK (start_hour BETWEEN 0 AND 23),
  end_hour int NOT NULL CHECK (end_hour BETWEEN 1 AND 24),
  capacity int NOT NULL DEFAULT 8 CHECK (capacity >= 0),
  active boolean NOT NULL DEFAULT true,
  weekdays int[] NOT NULL DEFAULT '{1,2,3,4,5,6}'
);
GRANT SELECT ON public.delivery_slots TO anon, authenticated;
GRANT UPDATE ON public.delivery_slots TO authenticated;
GRANT ALL ON public.delivery_slots TO service_role;
ALTER TABLE public.delivery_slots ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Faixas: leitura pública" ON public.delivery_slots FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "Faixas: admin edita" ON public.delivery_slots FOR UPDATE TO authenticated USING (public.has_role(auth.uid(), 'admin')) WITH CHECK (public.has_role(auth.uid(), 'admin'));
INSERT INTO public.delivery_slots (id, label, start_hour, end_hour, capacity) VALUES
 ('08-10','08h às 10h',8,10,8),('10-12','10h às 12h',10,12,8),
 ('14-16','14h às 16h',14,16,8),('19-21','19h às 21h',19,21,8);

CREATE SEQUENCE public.order_number_seq START 1001;

CREATE TABLE public.orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_number text NOT NULL UNIQUE DEFAULT ('MM-' || nextval('public.order_number_seq')::text),
  idempotency_key uuid NOT NULL UNIQUE,
  user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  customer_name text NOT NULL,
  customer_phone text NOT NULL,
  delivery_address text NOT NULL,
  delivery_date date NOT NULL,
  delivery_slot text NOT NULL REFERENCES public.delivery_slots(id),
  subtotal numeric(10,2) NOT NULL,
  delivery_fee numeric(10,2) NOT NULL DEFAULT 0,
  discount numeric(10,2) NOT NULL DEFAULT 0,
  total numeric(10,2) NOT NULL,
  payment_method text CHECK (payment_method IN ('pix','card_on_delivery','cash')),
  status text NOT NULL DEFAULT 'pending_confirmation' CHECK (status IN ('pending_confirmation','confirmed','preparing','ready_for_delivery','out_for_delivery','delivered','cancelled')),
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_user_idx ON public.orders(user_id, created_at DESC);
CREATE INDEX orders_slot_idx ON public.orders(delivery_date, delivery_slot) WHERE status <> 'cancelled';
GRANT SELECT ON public.orders TO authenticated;
GRANT ALL ON public.orders TO service_role;
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Pedidos: ler os próprios" ON public.orders FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE TRIGGER orders_updated_at BEFORE UPDATE ON public.orders FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  product_id text NOT NULL REFERENCES public.products(id),
  product_name text NOT NULL,
  product_brand text NOT NULL,
  product_unit text NOT NULL,
  quantity int NOT NULL CHECK (quantity BETWEEN 1 AND 999),
  unit_price numeric(10,2) NOT NULL,
  subtotal numeric(10,2) NOT NULL
);
CREATE INDEX order_items_order_idx ON public.order_items(order_id);
GRANT SELECT ON public.order_items TO authenticated;
GRANT ALL ON public.order_items TO service_role;
ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Itens: ler dos próprios pedidos" ON public.order_items FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.orders o WHERE o.id = order_id AND o.user_id = auth.uid()));

CREATE OR REPLACE FUNCTION public.order_status_transition_ok(_from text, _to text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT _from = _to OR (_from, _to) IN (
    ('pending_confirmation','confirmed'),('pending_confirmation','cancelled'),
    ('confirmed','preparing'),('confirmed','cancelled'),
    ('preparing','ready_for_delivery'),('preparing','cancelled'),
    ('ready_for_delivery','out_for_delivery'),('ready_for_delivery','cancelled'),
    ('out_for_delivery','delivered'))
$$;
CREATE OR REPLACE FUNCTION public.validate_order_status()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NOT public.order_status_transition_ok(OLD.status, NEW.status) THEN
    RAISE EXCEPTION 'Transição de status inválida: % -> %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER orders_status_guard BEFORE UPDATE OF status ON public.orders FOR EACH ROW EXECUTE FUNCTION public.validate_order_status();

CREATE TABLE public.delivery_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  min_order numeric(10,2) NOT NULL DEFAULT 0 CHECK (min_order >= 0),
  delivery_fee numeric(10,2) NOT NULL DEFAULT 9.90 CHECK (delivery_fee >= 0),
  free_threshold numeric(10,2) CHECK (free_threshold IS NULL OR free_threshold >= 0),
  min_lead_minutes int NOT NULL DEFAULT 60 CHECK (min_lead_minutes >= 0),
  max_days_ahead int NOT NULL DEFAULT 14 CHECK (max_days_ahead BETWEEN 1 AND 90),
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT ON public.delivery_settings TO anon, authenticated;
GRANT UPDATE ON public.delivery_settings TO authenticated;
GRANT ALL ON public.delivery_settings TO service_role;
ALTER TABLE public.delivery_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Entrega config: leitura pública" ON public.delivery_settings FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "Entrega config: admin edita" ON public.delivery_settings FOR UPDATE TO authenticated USING (public.has_role(auth.uid(), 'admin')) WITH CHECK (public.has_role(auth.uid(), 'admin'));
CREATE TRIGGER delivery_settings_updated_at BEFORE UPDATE ON public.delivery_settings FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
INSERT INTO public.delivery_settings (id, min_order, delivery_fee, free_threshold) VALUES (true, 0, 9.90, 150);

CREATE TABLE public.delivery_zones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  cep_start char(8) NOT NULL CHECK (cep_start ~ '^[0-9]{8}$'),
  cep_end char(8) NOT NULL CHECK (cep_end ~ '^[0-9]{8}$'),
  fee_override numeric(10,2) CHECK (fee_override IS NULL OR fee_override >= 0),
  active boolean NOT NULL DEFAULT true,
  CHECK (cep_start <= cep_end)
);
GRANT SELECT ON public.delivery_zones TO anon, authenticated;
GRANT INSERT, UPDATE, DELETE ON public.delivery_zones TO authenticated;
GRANT ALL ON public.delivery_zones TO service_role;
ALTER TABLE public.delivery_zones ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Regiões: leitura pública" ON public.delivery_zones FOR SELECT TO anon, authenticated USING (active OR public.has_role(auth.uid(), 'admin'));
CREATE POLICY "Regiões: admin gerencia" ON public.delivery_zones FOR ALL TO authenticated USING (public.has_role(auth.uid(), 'admin')) WITH CHECK (public.has_role(auth.uid(), 'admin'));
INSERT INTO public.delivery_zones (name, cep_start, cep_end) VALUES ('Grande São Paulo', '01000000', '09999999');

CREATE TABLE public.delivery_closures (
  day date PRIMARY KEY,
  reason text NOT NULL
);
GRANT SELECT ON public.delivery_closures TO anon, authenticated;
GRANT INSERT, UPDATE, DELETE ON public.delivery_closures TO authenticated;
GRANT ALL ON public.delivery_closures TO service_role;
ALTER TABLE public.delivery_closures ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Fechamentos: leitura pública" ON public.delivery_closures FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "Fechamentos: admin gerencia" ON public.delivery_closures FOR ALL TO authenticated USING (public.has_role(auth.uid(), 'admin')) WITH CHECK (public.has_role(auth.uid(), 'admin'));
INSERT INTO public.delivery_closures (day, reason) VALUES
 ('2026-11-02','Finados'),('2026-11-15','Proclamação da República'),('2026-11-20','Consciência Negra'),
 ('2026-12-25','Natal'),('2027-01-01','Confraternização Universal');

CREATE OR REPLACE FUNCTION public.slot_availability(_from date, _to date)
RETURNS TABLE (day date, slot_id text, remaining int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT d::date, s.id, GREATEST(s.capacity - count(o.id), 0)::int
  FROM generate_series(_from, LEAST(_to, _from + 60), interval '1 day') d
  CROSS JOIN public.delivery_slots s
  LEFT JOIN public.orders o ON o.delivery_date = d::date AND o.delivery_slot = s.id AND o.status <> 'cancelled'
  WHERE s.active
  GROUP BY d, s.id, s.capacity
$$;
GRANT EXECUTE ON FUNCTION public.slot_availability(date, date) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.place_order(
  _idempotency_key uuid, _user_id uuid, _customer_name text, _customer_phone text,
  _cep text, _delivery_address text, _delivery_date date, _delivery_slot text,
  _payment_method text, _notes text, _items jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  existing public.orders;
  cfg public.delivery_settings;
  z public.delivery_zones;
  s public.delivery_slots;
  local_now timestamp := (now() AT TIME ZONE 'America/Sao_Paulo');
  cep_digits text := regexp_replace(coalesce(_cep, ''), '\D', '', 'g');
  phone_digits text := regexp_replace(coalesce(_customer_phone, ''), '\D', '', 'g');
  used int;
  it record;
  p public.products;
  sub numeric(10,2) := 0;
  fee numeric(10,2);
  new_order public.orders;
  problems jsonb := '[]'::jsonb;
BEGIN
  SELECT * INTO existing FROM public.orders WHERE idempotency_key = _idempotency_key;
  IF FOUND THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true, 'id', existing.id, 'order_number', existing.order_number,
      'subtotal', existing.subtotal, 'delivery_fee', existing.delivery_fee, 'discount', existing.discount, 'total', existing.total);
  END IF;
  IF jsonb_typeof(_items) <> 'array' OR jsonb_array_length(_items) = 0 OR jsonb_array_length(_items) > 200 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'empty_cart');
  END IF;

  SELECT * INTO cfg FROM public.delivery_settings WHERE id;
  IF length(cep_digits) <> 8 THEN RETURN jsonb_build_object('ok', false, 'error', 'invalid_cep'); END IF;
  SELECT * INTO z FROM public.delivery_zones WHERE active AND cep_digits BETWEEN cep_start AND cep_end
    ORDER BY fee_override NULLS LAST LIMIT 1;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'out_of_area'); END IF;

  SELECT * INTO s FROM public.delivery_slots WHERE id = _delivery_slot AND active;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'invalid_slot'); END IF;
  IF NOT (extract(dow FROM _delivery_date)::int = ANY (s.weekdays))
     OR EXISTS (SELECT 1 FROM public.delivery_closures WHERE day = _delivery_date) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'closed_day');
  END IF;
  IF _delivery_date + make_interval(hours => s.start_hour) < local_now + make_interval(mins => cfg.min_lead_minutes)
     OR _delivery_date > local_now::date + cfg.max_days_ahead THEN
    RETURN jsonb_build_object('ok', false, 'error', 'slot_unavailable');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('slot:' || _delivery_date::text || ':' || _delivery_slot));
  IF EXISTS (SELECT 1 FROM public.orders WHERE delivery_date = _delivery_date AND delivery_slot = _delivery_slot
      AND status <> 'cancelled' AND regexp_replace(customer_phone, '\D', '', 'g') = phone_digits) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'duplicate_booking');
  END IF;
  SELECT count(*) INTO used FROM public.orders WHERE delivery_date = _delivery_date AND delivery_slot = _delivery_slot AND status <> 'cancelled';
  IF used >= s.capacity THEN RETURN jsonb_build_object('ok', false, 'error', 'slot_full'); END IF;

  FOR it IN SELECT x->>'product_id' AS pid, sum((x->>'quantity')::int)::int AS qty FROM jsonb_array_elements(_items) x GROUP BY 1 LOOP
    SELECT * INTO p FROM public.products WHERE id = it.pid AND active FOR UPDATE;
    IF NOT FOUND THEN
      problems := problems || jsonb_build_object('product_id', it.pid, 'reason', 'unavailable');
    ELSIF it.qty IS NULL OR it.qty < 1 OR it.qty > 999 THEN
      problems := problems || jsonb_build_object('product_id', it.pid, 'reason', 'invalid_quantity');
    ELSIF p.stock IS NOT NULL AND p.stock < it.qty THEN
      problems := problems || jsonb_build_object('product_id', it.pid, 'reason', 'out_of_stock', 'available', p.stock);
    ELSE
      sub := sub + round(p.price * it.qty, 2);
    END IF;
  END LOOP;
  IF jsonb_array_length(problems) > 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'items', 'problems', problems);
  END IF;
  IF sub < cfg.min_order THEN
    RETURN jsonb_build_object('ok', false, 'error', 'below_minimum', 'min_order', cfg.min_order);
  END IF;

  fee := CASE WHEN cfg.free_threshold IS NOT NULL AND sub >= cfg.free_threshold THEN 0
              ELSE coalesce(z.fee_override, cfg.delivery_fee) END;

  INSERT INTO public.orders (idempotency_key, user_id, customer_name, customer_phone, delivery_address,
    delivery_date, delivery_slot, subtotal, delivery_fee, discount, total, payment_method, notes)
  VALUES (_idempotency_key, _user_id, _customer_name, _customer_phone, _delivery_address,
    _delivery_date, _delivery_slot, sub, fee, 0, sub + fee, _payment_method, NULLIF(_notes, ''))
  RETURNING * INTO new_order;

  INSERT INTO public.order_items (order_id, product_id, product_name, product_brand, product_unit, quantity, unit_price, subtotal)
  SELECT new_order.id, pr.id, pr.name, pr.brand, pr.unit, q.qty, pr.price, round(pr.price * q.qty, 2)
  FROM (SELECT x->>'product_id' AS pid, sum((x->>'quantity')::int)::int AS qty FROM jsonb_array_elements(_items) x GROUP BY 1) q
  JOIN public.products pr ON pr.id = q.pid;

  UPDATE public.products pr SET stock = pr.stock - q.qty
  FROM (SELECT x->>'product_id' AS pid, sum((x->>'quantity')::int)::int AS qty FROM jsonb_array_elements(_items) x GROUP BY 1) q
  WHERE pr.id = q.pid AND pr.stock IS NOT NULL;

  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'id', new_order.id, 'order_number', new_order.order_number,
    'subtotal', new_order.subtotal, 'delivery_fee', new_order.delivery_fee, 'discount', new_order.discount, 'total', new_order.total);
END $$;
REVOKE ALL ON FUNCTION public.place_order(uuid, uuid, text, text, text, text, date, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.place_order(uuid, uuid, text, text, text, text, date, text, text, text, jsonb) TO service_role;

ALTER TABLE public.products ADD COLUMN IF NOT EXISTS featured boolean NOT NULL DEFAULT false;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS internal_notes text;
GRANT UPDATE (status, internal_notes, updated_at) ON public.orders TO authenticated;
CREATE POLICY "Pedidos: admin lê todos" ON public.orders FOR SELECT TO authenticated USING (public.has_role(auth.uid(), 'admin'));
CREATE POLICY "Pedidos: admin atualiza" ON public.orders FOR UPDATE TO authenticated USING (public.has_role(auth.uid(), 'admin')) WITH CHECK (public.has_role(auth.uid(), 'admin'));
CREATE POLICY "Itens: admin lê todos" ON public.order_items FOR SELECT TO authenticated USING (public.has_role(auth.uid(), 'admin'));
CREATE POLICY "Fotos produtos: leitura pública" ON storage.objects FOR SELECT USING (bucket_id = 'product-images');
CREATE POLICY "Fotos produtos: admin envia" ON storage.objects FOR INSERT TO authenticated WITH CHECK (bucket_id = 'product-images' AND public.has_role(auth.uid(), 'admin'));
CREATE POLICY "Fotos produtos: admin edita" ON storage.objects FOR UPDATE TO authenticated USING (bucket_id = 'product-images' AND public.has_role(auth.uid(), 'admin'));
CREATE POLICY "Fotos produtos: admin apaga" ON storage.objects FOR DELETE TO authenticated USING (bucket_id = 'product-images' AND public.has_role(auth.uid(), 'admin'));

COMMENT ON COLUMN public.orders.internal_notes IS 'DEPRECATED: customers can read their own orders; use public.order_internal_notes';
CREATE TABLE public.order_internal_notes (
  order_id uuid PRIMARY KEY REFERENCES public.orders(id) ON DELETE CASCADE,
  notes text NOT NULL,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.order_internal_notes TO authenticated;
GRANT ALL ON public.order_internal_notes TO service_role;
ALTER TABLE public.order_internal_notes ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Notas internas: só admin" ON public.order_internal_notes FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin')) WITH CHECK (public.has_role(auth.uid(), 'admin'));

CREATE TABLE public.pantry_items (
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  product_id text NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  qty integer NOT NULL DEFAULT 1 CHECK (qty BETWEEN 1 AND 99),
  source text NOT NULL DEFAULT 'catalog' CHECK (source IN ('catalog','order','recipe','subscription')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, product_id)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.pantry_items TO authenticated;
GRANT ALL ON public.pantry_items TO service_role;
ALTER TABLE public.pantry_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Despensa: ler a própria" ON public.pantry_items FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY "Despensa: criar a própria" ON public.pantry_items FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
CREATE POLICY "Despensa: editar a própria" ON public.pantry_items FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
CREATE POLICY "Despensa: apagar a própria" ON public.pantry_items FOR DELETE TO authenticated USING (user_id = auth.uid());

CREATE OR REPLACE FUNCTION public.validate_subscription()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE p record;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status = 'cancelled' THEN
      RAISE EXCEPTION 'Recorrência cancelada não pode ser alterada';
    END IF;
    IF NEW.user_id <> OLD.user_id OR NEW.product_id <> OLD.product_id THEN
      RAISE EXCEPTION 'Cliente e produto da recorrência não podem mudar';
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
  IF NEW.status = 'active' AND (TG_OP = 'INSERT' OR OLD.status <> 'active') THEN
    SELECT active, stock INTO p FROM public.products WHERE id = NEW.product_id;
    IF NOT FOUND OR NOT p.active OR (p.stock IS NOT NULL AND p.stock <= 0) THEN
      RAISE EXCEPTION 'Produto indisponível no momento' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.status = 'active' AND (TG_OP = 'INSERT' OR NEW.next_date IS DISTINCT FROM OLD.next_date OR OLD.status <> 'active') THEN
    IF NEW.next_date < (now() AT TIME ZONE 'America/Sao_Paulo')::date + 1 THEN
      RAISE EXCEPTION 'A próxima compra deve ser a partir de amanhã';
    END IF;
    IF NEW.next_date > (now() AT TIME ZONE 'America/Sao_Paulo')::date + 60 THEN
      RAISE EXCEPTION 'A próxima compra deve ser em até 60 dias';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TABLE public.subscription_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL REFERENCES public.subscriptions(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  event text NOT NULL CHECK (event IN ('created','edited','paused','resumed','cancelled')),
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX subscription_events_sub_idx ON public.subscription_events (subscription_id, created_at DESC);
GRANT SELECT ON public.subscription_events TO authenticated;
GRANT ALL ON public.subscription_events TO service_role;
ALTER TABLE public.subscription_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Histórico recorrência: ler o próprio" ON public.subscription_events FOR SELECT TO authenticated USING (user_id = auth.uid());

CREATE OR REPLACE FUNCTION public.log_subscription_event()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE ev text; d jsonb := '{}'::jsonb;
BEGIN
  IF TG_OP = 'INSERT' THEN
    ev := 'created';
    d := jsonb_build_object('quantity', NEW.quantity, 'frequency_days', NEW.frequency_days, 'next_date', NEW.next_date);
  ELSIF NEW.status <> OLD.status THEN
    ev := CASE WHEN NEW.status = 'cancelled' THEN 'cancelled' WHEN NEW.status = 'paused' THEN 'paused' ELSE 'resumed' END;
    IF NEW.next_date IS DISTINCT FROM OLD.next_date THEN d := jsonb_build_object('next_date', NEW.next_date); END IF;
  ELSE
    IF NEW.quantity <> OLD.quantity THEN d := d || jsonb_build_object('quantity', NEW.quantity); END IF;
    IF NEW.frequency_days <> OLD.frequency_days THEN d := d || jsonb_build_object('frequency_days', NEW.frequency_days); END IF;
    IF NEW.next_date IS DISTINCT FROM OLD.next_date THEN d := d || jsonb_build_object('next_date', NEW.next_date); END IF;
    IF d = '{}'::jsonb THEN RETURN NEW; END IF;
    ev := 'edited';
  END IF;
  INSERT INTO public.subscription_events (subscription_id, user_id, event, details) VALUES (NEW.id, NEW.user_id, ev, d);
  RETURN NEW;
END $$;
CREATE TRIGGER subscriptions_log AFTER INSERT OR UPDATE ON public.subscriptions FOR EACH ROW EXECUTE FUNCTION public.log_subscription_event();

CREATE OR REPLACE FUNCTION public.sync_order_loyalty()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE pts integer;
BEGIN
  IF NEW.user_id IS NULL THEN RETURN NEW; END IF;
  pts := floor(NEW.subtotal * 1)::integer;
  IF TG_OP = 'INSERT' THEN
    IF pts > 0 AND NEW.status <> 'cancelled' THEN
      INSERT INTO public.loyalty_transactions (user_id, kind, points, status, description, order_ref)
      VALUES (NEW.user_id, 'earn', pts, 'pending', 'Pedido ' || NEW.order_number, NEW.id::text)
      ON CONFLICT (user_id, order_ref) WHERE kind = 'earn' AND order_ref IS NOT NULL DO NOTHING;
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;
  IF NEW.status = 'confirmed' THEN
    IF pts > 0 THEN
      INSERT INTO public.loyalty_transactions (user_id, kind, points, status, description, order_ref, confirmed_at)
      VALUES (NEW.user_id, 'earn', pts, 'confirmed', 'Pedido ' || NEW.order_number, NEW.id::text, now())
      ON CONFLICT (user_id, order_ref) WHERE kind = 'earn' AND order_ref IS NOT NULL
      DO UPDATE SET status = 'confirmed', confirmed_at = coalesce(loyalty_transactions.confirmed_at, now())
      WHERE loyalty_transactions.status = 'pending';
    END IF;
  ELSIF NEW.status = 'cancelled' THEN
    UPDATE public.loyalty_transactions SET status = 'cancelled'
    WHERE user_id = NEW.user_id AND order_ref = NEW.id::text AND kind = 'earn' AND status <> 'cancelled';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER orders_loyalty AFTER INSERT OR UPDATE OF status ON public.orders FOR EACH ROW EXECUTE FUNCTION public.sync_order_loyalty();

CREATE OR REPLACE FUNCTION public.loyalty_balance(_user_id uuid)
RETURNS TABLE(available integer, pending integer, earned_total integer, expired integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  WITH t AS (
    SELECT
      coalesce(sum(points) FILTER (WHERE kind='earn' AND status='confirmed'),0) AS earned,
      coalesce(sum(points) FILTER (WHERE kind='earn' AND status='confirmed' AND coalesce(confirmed_at, created_at) < now() - interval '12 months'),0) AS old_earned,
      coalesce(-sum(points) FILTER (WHERE kind<>'earn' AND status='confirmed' AND points < 0),0) AS debits,
      coalesce(sum(points) FILTER (WHERE kind<>'earn' AND status='confirmed' AND points > 0),0) AS credits,
      coalesce(sum(points) FILTER (WHERE kind='earn' AND status='pending'),0) AS pend
    FROM public.loyalty_transactions WHERE user_id = _user_id
  )
  SELECT greatest(0, earned + credits - debits - greatest(0, old_earned - debits))::int,
         pend::int, earned::int, greatest(0, old_earned - debits)::int
  FROM t
$$;
REVOKE ALL ON FUNCTION public.loyalty_balance(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.loyalty_balance(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.my_loyalty_balance()
RETURNS TABLE(available integer, pending integer, earned_total integer, expired integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT * FROM public.loyalty_balance(auth.uid())
$$;
REVOKE ALL ON FUNCTION public.my_loyalty_balance() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.my_loyalty_balance() TO authenticated;

CREATE OR REPLACE FUNCTION public.guard_loyalty_tx()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE bal integer;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.user_id <> OLD.user_id OR NEW.kind <> OLD.kind OR NEW.points <> OLD.points
       OR NEW.order_ref IS DISTINCT FROM OLD.order_ref OR NEW.created_at <> OLD.created_at THEN
      RAISE EXCEPTION 'Movimentação de pontos não pode ser reescrita';
    END IF;
    IF OLD.status = 'cancelled' AND NEW.status <> 'cancelled' THEN
      RAISE EXCEPTION 'Movimentação cancelada não pode ser reativada';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.kind = 'earn' AND NEW.points <= 0 THEN RAISE EXCEPTION 'Crédito deve ser positivo'; END IF;
  IF NEW.kind IN ('redeem','expire') AND NEW.points >= 0 THEN RAISE EXCEPTION 'Débito deve ser negativo'; END IF;
  IF NEW.points < 0 AND NEW.status = 'confirmed' THEN
    PERFORM pg_advisory_xact_lock(hashtext('loyalty:' || NEW.user_id::text));
    SELECT available INTO bal FROM public.loyalty_balance(NEW.user_id);
    IF NEW.kind = 'redeem' AND bal < 500 THEN RAISE EXCEPTION 'Saldo mínimo para resgate é 500 pontos'; END IF;
    IF bal + NEW.points < 0 THEN RAISE EXCEPTION 'Saldo de pontos insuficiente'; END IF;
    NEW.confirmed_at := coalesce(NEW.confirmed_at, now());
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER loyalty_guard BEFORE INSERT OR UPDATE ON public.loyalty_transactions FOR EACH ROW EXECUTE FUNCTION public.guard_loyalty_tx();

CREATE OR REPLACE FUNCTION public.block_loyalty_delete()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = OLD.user_id) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Histórico de pontos não pode ser apagado';
END $$;
CREATE TRIGGER loyalty_no_delete BEFORE DELETE ON public.loyalty_transactions FOR EACH ROW EXECUTE FUNCTION public.block_loyalty_delete();