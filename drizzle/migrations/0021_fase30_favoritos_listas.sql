-- Fase 30: favoritos e listas de compras.
--
-- Contrato:
-- - favorite_products: um favorito por (usuário, produto). Os campos
--   notify_back_in_stock / notify_price_drop guardam SOMENTE o consentimento
--   do cliente para alertas futuros; esta fase não envia notificação alguma.
--   price_at_favorite é o preço visto ao favoritar (base p/ "baixou de preço").
-- - shopping_lists / shopping_list_items: listas do cliente, com itens de
--   produto do catálogo OU itens manuais (texto livre), nunca os dois.
--   client_key (gerada no aparelho) é a chave de idempotência do merge
--   visitante -> conta: única por usuário na lista e por lista no item, para
--   repetir o merge sem duplicar nada.
-- - Compartilhamento: só o hash sha256 (hex) do token fica no banco; o token
--   em claro existe uma única vez, no aparelho de quem compartilhou.
--   Revogar = share_enabled=false + share_token_hash=NULL (o link morre).
--   A leitura pública é só pela RPC get_shared_list(token), que devolve nome
--   e itens (product_id/manual/quantidade/nota/concluído), sem PII, sem ids
--   internos e sem o dono. Lista arquivada não é exposta pelo link.
-- - RLS owner-only em tudo; anon não tem grant nas tabelas.
--
-- Como nas fases anteriores, aplicar só em ambiente identificado, com backup
-- e homologação; esta migration não foi aplicada por este commit.

CREATE TABLE IF NOT EXISTS public.favorite_products (
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  product_id text NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  notify_back_in_stock boolean NOT NULL DEFAULT false,
  notify_price_drop boolean NOT NULL DEFAULT false,
  price_at_favorite numeric(10,2) CHECK (price_at_favorite IS NULL OR price_at_favorite >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, product_id)
);
COMMENT ON COLUMN public.favorite_products.notify_back_in_stock IS
  'Consentimento p/ alerta de volta ao estoque. Só consentimento: nenhum envio nesta fase.';
COMMENT ON COLUMN public.favorite_products.notify_price_drop IS
  'Consentimento p/ alerta de queda de preço. Só consentimento: nenhum envio nesta fase.';
COMMENT ON COLUMN public.favorite_products.price_at_favorite IS
  'Preço vigente quando o cliente favoritou; base de comparação p/ queda de preço.';

CREATE TABLE IF NOT EXISTS public.shopping_lists (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  archived_at timestamptz,
  share_token_hash text CHECK (
    share_token_hash IS NULL OR share_token_hash ~ '^[0-9a-f]{64}$'
  ),
  share_enabled boolean NOT NULL DEFAULT false,
  client_key text NOT NULL CHECK (char_length(client_key) BETWEEN 1 AND 128),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, client_key),
  -- Link ligado exige hash; revogar limpa os dois juntos.
  CHECK (NOT share_enabled OR share_token_hash IS NOT NULL)
);
COMMENT ON COLUMN public.shopping_lists.share_token_hash IS
  'sha256 hex do token de compartilhamento. O token em claro nunca é gravado.';
COMMENT ON COLUMN public.shopping_lists.client_key IS
  'Chave gerada no aparelho; idempotência do merge visitante -> conta.';
-- Um token aponta para uma lista só; também é o índice de busca da RPC.
CREATE UNIQUE INDEX IF NOT EXISTS shopping_lists_share_token_hash_key
  ON public.shopping_lists (share_token_hash)
  WHERE share_token_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS shopping_lists_user_idx
  ON public.shopping_lists (user_id, archived_at, created_at);

CREATE TABLE IF NOT EXISTS public.shopping_list_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  list_id uuid NOT NULL REFERENCES public.shopping_lists(id) ON DELETE CASCADE,
  product_id text REFERENCES public.products(id) ON DELETE CASCADE,
  manual_name text CHECK (
    manual_name IS NULL OR char_length(btrim(manual_name)) BETWEEN 1 AND 120
  ),
  quantity integer NOT NULL DEFAULT 1 CHECK (quantity BETWEEN 1 AND 999),
  note text CHECK (note IS NULL OR char_length(note) <= 280),
  completed boolean NOT NULL DEFAULT false,
  client_key text NOT NULL CHECK (char_length(client_key) BETWEEN 1 AND 128),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (list_id, client_key),
  -- Item é produto do catálogo XOR item manual, nunca os dois nem nenhum.
  CHECK ((product_id IS NOT NULL) <> (manual_name IS NOT NULL))
);
COMMENT ON COLUMN public.shopping_list_items.client_key IS
  'Chave gerada no aparelho; idempotência do merge visitante -> conta.';
CREATE INDEX IF NOT EXISTS shopping_list_items_list_idx
  ON public.shopping_list_items (list_id, created_at);

DROP TRIGGER IF EXISTS shopping_lists_updated_at ON public.shopping_lists;
CREATE TRIGGER shopping_lists_updated_at
  BEFORE UPDATE ON public.shopping_lists
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
DROP TRIGGER IF EXISTS shopping_list_items_updated_at ON public.shopping_list_items;
CREATE TRIGGER shopping_list_items_updated_at
  BEFORE UPDATE ON public.shopping_list_items
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

GRANT SELECT, INSERT, UPDATE, DELETE
  ON public.favorite_products, public.shopping_lists, public.shopping_list_items
  TO authenticated;
GRANT ALL
  ON public.favorite_products, public.shopping_lists, public.shopping_list_items
  TO service_role;
-- anon: nenhum grant nas tabelas; leitura compartilhada só via RPC abaixo.

ALTER TABLE public.favorite_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shopping_lists ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shopping_list_items ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Favoritos: ler os próprios" ON public.favorite_products;
CREATE POLICY "Favoritos: ler os próprios" ON public.favorite_products
  FOR SELECT TO authenticated USING (user_id = auth.uid());
DROP POLICY IF EXISTS "Favoritos: criar os próprios" ON public.favorite_products;
CREATE POLICY "Favoritos: criar os próprios" ON public.favorite_products
  FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
DROP POLICY IF EXISTS "Favoritos: editar os próprios" ON public.favorite_products;
CREATE POLICY "Favoritos: editar os próprios" ON public.favorite_products
  FOR UPDATE TO authenticated
  USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
DROP POLICY IF EXISTS "Favoritos: apagar os próprios" ON public.favorite_products;
CREATE POLICY "Favoritos: apagar os próprios" ON public.favorite_products
  FOR DELETE TO authenticated USING (user_id = auth.uid());

DROP POLICY IF EXISTS "Listas: ler as próprias" ON public.shopping_lists;
CREATE POLICY "Listas: ler as próprias" ON public.shopping_lists
  FOR SELECT TO authenticated USING (user_id = auth.uid());
DROP POLICY IF EXISTS "Listas: criar as próprias" ON public.shopping_lists;
CREATE POLICY "Listas: criar as próprias" ON public.shopping_lists
  FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
DROP POLICY IF EXISTS "Listas: editar as próprias" ON public.shopping_lists;
CREATE POLICY "Listas: editar as próprias" ON public.shopping_lists
  FOR UPDATE TO authenticated
  USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
DROP POLICY IF EXISTS "Listas: apagar as próprias" ON public.shopping_lists;
CREATE POLICY "Listas: apagar as próprias" ON public.shopping_lists
  FOR DELETE TO authenticated USING (user_id = auth.uid());

-- Item só existe dentro de lista do próprio usuário (leitura e escrita).
DROP POLICY IF EXISTS "Itens de lista: ler os próprios" ON public.shopping_list_items;
CREATE POLICY "Itens de lista: ler os próprios" ON public.shopping_list_items
  FOR SELECT TO authenticated USING (EXISTS (
    SELECT 1 FROM public.shopping_lists l
    WHERE l.id = list_id AND l.user_id = auth.uid()
  ));
DROP POLICY IF EXISTS "Itens de lista: criar os próprios" ON public.shopping_list_items;
CREATE POLICY "Itens de lista: criar os próprios" ON public.shopping_list_items
  FOR INSERT TO authenticated WITH CHECK (EXISTS (
    SELECT 1 FROM public.shopping_lists l
    WHERE l.id = list_id AND l.user_id = auth.uid()
  ));
DROP POLICY IF EXISTS "Itens de lista: editar os próprios" ON public.shopping_list_items;
CREATE POLICY "Itens de lista: editar os próprios" ON public.shopping_list_items
  FOR UPDATE TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.shopping_lists l
    WHERE l.id = list_id AND l.user_id = auth.uid()
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.shopping_lists l
    WHERE l.id = list_id AND l.user_id = auth.uid()
  ));
DROP POLICY IF EXISTS "Itens de lista: apagar os próprios" ON public.shopping_list_items;
CREATE POLICY "Itens de lista: apagar os próprios" ON public.shopping_list_items
  FOR DELETE TO authenticated USING (EXISTS (
    SELECT 1 FROM public.shopping_lists l
    WHERE l.id = list_id AND l.user_id = auth.uid()
  ));

-- Leitura pública de lista compartilhada pelo token em claro.
-- Devolve null para token inválido, link revogado/desligado ou lista
-- arquivada — sem distinguir o motivo. Sem PII: nada de dono, ids internos,
-- client_key ou hash; só nome da lista e os itens visíveis.
CREATE OR REPLACE FUNCTION public.get_shared_list(_token text)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT CASE
    WHEN _token IS NULL OR char_length(_token) NOT BETWEEN 20 AND 200 THEN NULL
    ELSE (
      SELECT jsonb_build_object(
        'name', l.name,
        'items', COALESCE((
          SELECT jsonb_agg(
            jsonb_build_object(
              'product_id', i.product_id,
              'manual_name', i.manual_name,
              'quantity', i.quantity,
              'note', i.note,
              'completed', i.completed
            ) ORDER BY i.created_at, i.id
          )
          FROM public.shopping_list_items i
          WHERE i.list_id = l.id
        ), '[]'::jsonb)
      )
      FROM public.shopping_lists l
      WHERE l.share_enabled
        AND l.archived_at IS NULL
        AND l.share_token_hash = encode(sha256(convert_to(_token, 'UTF8')), 'hex')
    )
  END
$$;
COMMENT ON FUNCTION public.get_shared_list(text) IS
  'Fase 30: lista compartilhada pelo token (hash sha256 no banco). Sem PII; null se inválido/revogado/arquivado.';
REVOKE EXECUTE ON FUNCTION public.get_shared_list(text) FROM public;
GRANT EXECUTE ON FUNCTION public.get_shared_list(text)
  TO anon, authenticated, service_role;
