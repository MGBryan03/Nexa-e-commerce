-- Ranking público de mais vendidos: só totais agregados por produto (sem dados de clientes).
-- Retorna vazio enquanto houver menos de 3 pedidos válidos nos últimos 30 dias, para não exibir um ranking sem base.
CREATE OR REPLACE FUNCTION public.best_sellers(_limit integer DEFAULT 12)
RETURNS TABLE (product_id text, quantity bigint)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH recent AS (
    SELECT o.id FROM public.orders o
    WHERE o.status::text <> 'cancelled' AND o.created_at >= now() - interval '30 days'
  )
  SELECT oi.product_id::text, sum(oi.quantity)::bigint AS quantity
  FROM public.order_items oi
  JOIN recent r ON r.id = oi.order_id
  JOIN public.products p ON p.id::text = oi.product_id::text AND p.active
  WHERE (SELECT count(*) FROM recent) >= 3
  GROUP BY oi.product_id
  ORDER BY quantity DESC, oi.product_id
  LIMIT least(greatest(coalesce(_limit, 12), 1), 24)
$$;

REVOKE ALL ON FUNCTION public.best_sellers(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.best_sellers(integer) TO anon, authenticated, service_role;