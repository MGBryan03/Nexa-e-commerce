CREATE TABLE public.delivery_slots (
  id text PRIMARY KEY,
  label text NOT NULL,
  start_hour int NOT NULL CHECK (start_hour BETWEEN 0 AND 23),
  end_hour int NOT NULL CHECK (end_hour BETWEEN 1 AND 24),
  capacity int NOT NULL DEFAULT 8 CHECK (capacity >= 0),
  active boolean NOT NULL DEFAULT true
);
GRANT SELECT ON public.delivery_slots TO anon, authenticated;
GRANT ALL ON public.delivery_slots TO service_role;
ALTER TABLE public.delivery_slots ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Faixas: leitura pública" ON public.delivery_slots FOR SELECT TO anon, authenticated USING (true);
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

-- Máquina de estados: só transições permitidas.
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

-- Criação atômica do pedido: preços, estoque, frete, faixa/capacidade e idempotência.
CREATE OR REPLACE FUNCTION public.place_order(
  _idempotency_key uuid, _user_id uuid, _customer_name text, _customer_phone text,
  _delivery_address text, _delivery_date date, _delivery_slot text,
  _payment_method text, _notes text, _items jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  existing public.orders;
  s public.delivery_slots;
  local_now timestamp := (now() AT TIME ZONE 'America/Sao_Paulo');
  slot_start timestamp;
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

  SELECT * INTO s FROM public.delivery_slots WHERE id = _delivery_slot AND active;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'invalid_slot'); END IF;
  slot_start := _delivery_date + make_interval(hours => s.start_hour);
  IF slot_start < local_now + interval '1 hour' OR _delivery_date > local_now::date + 14 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'slot_unavailable');
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext(_delivery_date::text || _delivery_slot));
  SELECT count(*) INTO used FROM public.orders WHERE delivery_date = _delivery_date AND delivery_slot = _delivery_slot AND status <> 'cancelled';
  IF used >= s.capacity THEN RETURN jsonb_build_object('ok', false, 'error', 'slot_full'); END IF;

  FOR it IN SELECT x->>'product_id' AS pid, (x->>'quantity')::int AS qty FROM jsonb_array_elements(_items) x LOOP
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

  fee := CASE WHEN sub >= 150 THEN 0 ELSE 9.90 END;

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
REVOKE ALL ON FUNCTION public.place_order(uuid, uuid, text, text, text, date, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.place_order(uuid, uuid, text, text, text, date, text, text, text, jsonb) TO service_role;