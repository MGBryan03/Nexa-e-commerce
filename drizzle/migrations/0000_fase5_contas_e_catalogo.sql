CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END; $$;

CREATE TYPE public.app_role AS ENUM ('admin', 'user');

CREATE TABLE public.user_roles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role public.app_role NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, role)
);
GRANT SELECT ON public.user_roles TO authenticated;
GRANT ALL ON public.user_roles TO service_role;
ALTER TABLE public.user_roles ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.has_role(_user_id uuid, _role public.app_role)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = _user_id AND role = _role)
$$;

CREATE POLICY "Usuário vê os próprios papéis" ON public.user_roles
  FOR SELECT TO authenticated USING (user_id = auth.uid());

CREATE TABLE public.profiles (
  id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  full_name text CHECK (full_name IS NULL OR char_length(full_name) <= 120),
  phone text CHECK (phone IS NULL OR phone ~ '^[0-9]{10,11}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE ON public.profiles TO authenticated;
GRANT ALL ON public.profiles TO service_role;
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Perfil: ler o próprio" ON public.profiles FOR SELECT TO authenticated USING (id = auth.uid());
CREATE POLICY "Perfil: criar o próprio" ON public.profiles FOR INSERT TO authenticated WITH CHECK (id = auth.uid());
CREATE POLICY "Perfil: editar o próprio" ON public.profiles FOR UPDATE TO authenticated USING (id = auth.uid()) WITH CHECK (id = auth.uid());
CREATE TRIGGER profiles_updated_at BEFORE UPDATE ON public.profiles FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO public.profiles (id, full_name)
  VALUES (NEW.id, left(nullif(trim(coalesce(NEW.raw_user_meta_data->>'full_name', NEW.raw_user_meta_data->>'name', '')), ''), 120))
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.user_roles (user_id, role) VALUES (NEW.id, 'user') ON CONFLICT DO NOTHING;
  RETURN NEW;
END; $$;
CREATE TRIGGER on_auth_user_created AFTER INSERT ON auth.users FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

CREATE TABLE public.addresses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  label text NOT NULL DEFAULT 'Casa' CHECK (char_length(label) BETWEEN 1 AND 40),
  cep text NOT NULL CHECK (cep ~ '^[0-9]{8}$'),
  street text NOT NULL CHECK (char_length(street) BETWEEN 3 AND 160),
  number text NOT NULL CHECK (char_length(number) BETWEEN 1 AND 20),
  complement text CHECK (complement IS NULL OR char_length(complement) <= 80),
  district text NOT NULL CHECK (char_length(district) BETWEEN 2 AND 80),
  city text NOT NULL CHECK (char_length(city) BETWEEN 2 AND 80),
  state text NOT NULL CHECK (state ~ '^[A-Z]{2}$'),
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX addresses_user_id_idx ON public.addresses (user_id);
CREATE UNIQUE INDEX addresses_one_default_per_user ON public.addresses (user_id) WHERE is_default;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.addresses TO authenticated;
GRANT ALL ON public.addresses TO service_role;
ALTER TABLE public.addresses ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Endereço: ler os próprios" ON public.addresses FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY "Endereço: criar os próprios" ON public.addresses FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
CREATE POLICY "Endereço: editar os próprios" ON public.addresses FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
CREATE POLICY "Endereço: apagar os próprios" ON public.addresses FOR DELETE TO authenticated USING (user_id = auth.uid());
CREATE TRIGGER addresses_updated_at BEFORE UPDATE ON public.addresses FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.categories (
  slug text PRIMARY KEY CHECK (slug ~ '^[a-z0-9-]+$'),
  name text NOT NULL,
  emoji text NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT ON public.categories TO anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.categories TO authenticated;
GRANT ALL ON public.categories TO service_role;
ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Departamentos: leitura pública" ON public.categories FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "Departamentos: admin cria" ON public.categories FOR INSERT TO authenticated WITH CHECK (public.has_role(auth.uid(), 'admin'));
CREATE POLICY "Departamentos: admin edita" ON public.categories FOR UPDATE TO authenticated USING (public.has_role(auth.uid(), 'admin')) WITH CHECK (public.has_role(auth.uid(), 'admin'));
CREATE POLICY "Departamentos: admin apaga" ON public.categories FOR DELETE TO authenticated USING (public.has_role(auth.uid(), 'admin'));

CREATE TABLE public.products (
  id text PRIMARY KEY,
  name text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 160),
  brand text NOT NULL,
  category_slug text NOT NULL REFERENCES public.categories(slug) ON UPDATE CASCADE,
  price numeric(10,2) NOT NULL CHECK (price > 0),
  old_price numeric(10,2) CHECK (old_price IS NULL OR old_price > price),
  unit text NOT NULL CHECK (unit IN ('kg', 'un', 'pct')),
  emoji text NOT NULL,
  gluten_free boolean, lactose_free boolean, vegan boolean, organic boolean, high_protein boolean,
  stock integer CHECK (stock IS NULL OR stock >= 0),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON COLUMN public.products.stock IS 'null = estoque não controlado; 0 = esgotado';
CREATE INDEX products_category_idx ON public.products (category_slug) WHERE active;
GRANT SELECT ON public.products TO anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.products TO authenticated;
GRANT ALL ON public.products TO service_role;
ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Produtos: leitura pública dos ativos" ON public.products FOR SELECT TO anon, authenticated USING (active);
CREATE POLICY "Produtos: admin vê todos" ON public.products FOR SELECT TO authenticated USING (public.has_role(auth.uid(), 'admin'));
CREATE POLICY "Produtos: admin cria" ON public.products FOR INSERT TO authenticated WITH CHECK (public.has_role(auth.uid(), 'admin'));
CREATE POLICY "Produtos: admin edita" ON public.products FOR UPDATE TO authenticated USING (public.has_role(auth.uid(), 'admin')) WITH CHECK (public.has_role(auth.uid(), 'admin'));
CREATE POLICY "Produtos: admin apaga" ON public.products FOR DELETE TO authenticated USING (public.has_role(auth.uid(), 'admin'));
CREATE TRIGGER products_updated_at BEFORE UPDATE ON public.products FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

INSERT INTO public.categories (slug, name, emoji, sort_order) VALUES
('hortifruti', 'Hortifruti', '🥬', 1),
('acougue', 'Açougue', '🥩', 2),
('padaria', 'Padaria', '🥖', 3),
('mercearia', 'Mercearia', '🍚', 4),
('bebidas', 'Bebidas', '🥤', 5),
('limpeza', 'Limpeza', '🧴', 6),
('frios', 'Frios e Laticínios', '🧀', 7),
('higiene', 'Higiene Pessoal', '🪥', 8),
('doces', 'Doces e Biscoitos', '🍫', 9),
('congelados', 'Congelados', '🧊', 10);

INSERT INTO public.products (id, name, brand, category_slug, price, old_price, unit, emoji, gluten_free, lactose_free, vegan, organic, high_protein) VALUES
('1', 'Banana Prata', 'Hortifruti', 'hortifruti', 5.49, 7.99, 'kg', '🍌', true, true, true, null, null),
('2', 'Tomate Italiano', 'Hortifruti', 'hortifruti', 7.90, null, 'kg', '🍅', true, true, true, null, null),
('3', 'Alface Crespa', 'Hortifruti', 'hortifruti', 3.49, null, 'un', '🥬', true, true, true, null, null),
('4', 'Maçã Fuji', 'Hortifruti', 'hortifruti', 8.99, 11.90, 'kg', '🍎', true, true, true, null, null),
('5', 'Picanha Bovina', 'Friboi', 'acougue', 79.90, 94.90, 'kg', '🥩', true, true, null, null, true),
('6', 'Filé de Frango', 'Seara', 'acougue', 21.90, null, 'kg', '🍗', true, true, null, null, true),
('7', 'Linguiça Toscana', 'Perdigão', 'acougue', 18.50, null, 'kg', '🌭', null, null, null, null, null),
('8', 'Pão Francês', 'Padaria Matos', 'padaria', 14.90, null, 'kg', '🥖', null, null, null, null, null),
('9', 'Bolo de Cenoura', 'Padaria Matos', 'padaria', 22.90, 27.90, 'un', '🍰', null, null, null, null, null),
('10', 'Arroz Branco Tipo 1 5kg', 'Camil', 'mercearia', 24.90, 29.90, 'pct', '🍚', true, true, true, null, null),
('11', 'Feijão Carioca 1kg', 'Kicaldo', 'mercearia', 7.49, null, 'pct', '🫘', true, true, true, null, null),
('12', 'Óleo de Soja 900ml', 'Liza', 'mercearia', 6.99, null, 'un', '🛢️', true, true, true, null, null),
('13', 'Café Torrado 500g', 'Melitta', 'mercearia', 17.90, 21.90, 'pct', '☕', true, true, true, null, null),
('14', 'Refrigerante Cola 2L', 'Coca-Cola', 'bebidas', 9.99, 12.49, 'un', '🥤', null, null, null, null, null),
('15', 'Suco de Laranja 1L', 'Del Valle', 'bebidas', 8.49, null, 'un', '🧃', null, null, null, null, null),
('16', 'Cerveja Lata 350ml', 'Skol', 'bebidas', 3.79, null, 'un', '🍺', null, null, null, null, null),
('17', 'Água Mineral 1,5L', 'Crystal', 'bebidas', 3.29, null, 'un', '💧', true, true, true, null, null),
('18', 'Detergente Neutro 500ml', 'Ypê', 'limpeza', 2.79, null, 'un', '🧴', null, null, null, null, null),
('19', 'Sabão em Pó 1,6kg', 'Omo', 'limpeza', 26.90, 32.90, 'pct', '🧺', null, null, null, null, null),
('20', 'Água Sanitária 2L', 'Qboa', 'limpeza', 8.90, null, 'un', '🧽', null, null, null, null, null),
('21', 'Leite Integral 1L', 'Italac', 'frios', 5.29, 6.49, 'un', '🥛', null, null, null, null, null),
('22', 'Queijo Mussarela', 'Tirolez', 'frios', 44.90, null, 'kg', '🧀', null, null, null, null, null),
('23', 'Iogurte Morango 900g', 'Danone', 'frios', 12.90, null, 'un', '🍶', null, null, null, null, null),
('24', 'Presunto Cozido', 'Sadia', 'frios', 32.90, null, 'kg', '🍖', null, null, null, null, null),
('25', 'Creme Dental 90g', 'Colgate', 'higiene', 5.49, null, 'un', '🪥', null, null, null, null, null),
('26', 'Sabonete 85g', 'Dove', 'higiene', 4.29, 5.49, 'un', '🧼', null, null, null, null, null),
('27', 'Papel Higiênico 12 rolos', 'Neve', 'higiene', 27.90, null, 'pct', '🧻', null, null, null, null, null),
('28', 'Shampoo 350ml', 'Seda', 'higiene', 13.90, null, 'un', '🧴', null, null, null, null, null),
('100', 'Bis Ao Leite 100,8g', 'Lacta', 'doces', 6.99, 7.49, 'un', '🍫', null, null, null, null, null),
('101', 'Bis Branco 100,8g', 'Lacta', 'doces', 6.99, 7.49, 'un', '🍫', null, null, null, null, null),
('102', 'Bis Oreo 100,8g', 'Oreo', 'doces', 6.99, 7.49, 'un', '🍫', null, null, null, null, null),
('103', 'Bis Black 100,8g', 'Lacta', 'doces', 6.99, 7.49, 'un', '🍫', null, null, null, null, null),
('104', 'Chocolate Lacta Bis Limão 100,8g', 'Lacta', 'doces', 6.99, 7.49, 'un', '🍫', null, null, null, null, null),
('105', 'Chocolate Lacta Ao Leite 80g', 'Lacta', 'doces', 7.99, 11.49, 'un', '🍫', null, null, null, null, null),
('106', 'Chocolate Amaro 40% Cacau Lacta 80g', 'Lacta', 'doces', 7.99, 11.49, 'un', '🍫', null, null, null, null, null),
('107', 'Chocolate Branco Laka 80g', 'Mercado Matos', 'doces', 7.99, 11.49, 'un', '🍫', null, null, null, null, null),
('108', 'Chocolate Ao Leite C/ Amendoim Shot 80g', 'Mercado Matos', 'doces', 7.99, 11.49, 'un', '🍫', null, null, null, null, null),
('109', 'Chocolate Branco Laka Oreo 80g', 'Oreo', 'doces', 7.99, 11.49, 'un', '🍫', null, null, null, null, null),
('110', 'Chocolate Lacta Ao Leite Oreo 80g', 'Lacta', 'doces', 7.99, 11.49, 'un', '🍫', null, null, null, null, null),
('111', 'Chocolate Diamante Negro Lacta 80g', 'Lacta', 'doces', 7.99, 11.49, 'un', '🍫', null, null, null, null, null),
('112', 'Chocolate Laka E Diamante Negro Lacta 80g', 'Lacta', 'doces', 7.99, 11.49, 'un', '🍫', null, null, null, null, null),
('113', 'Chocolate Lacta Shot Branco 80g', 'Lacta', 'doces', 7.99, 11.49, 'un', '🍫', null, null, null, null, null),
('114', 'Chocolate Lacta Caixa De Variedades Favoritos - 250g', 'Lacta', 'doces', 13.99, 17.99, 'un', '🍫', null, null, null, null, null),
('115', 'Biscoito Recheado Oreo Original Wandinha 90g', 'Oreo', 'doces', 3.69, 4.99, 'un', '🍪', null, null, null, null, null),
('116', 'Biscoito Recheado Oreo Chocolate 90g', 'Oreo', 'doces', 3.69, 4.99, 'un', '🍫', null, null, null, null, null),
('117', 'Biscoito Recheado Oreo Milkshake De Morango Wandinha 90g', 'Oreo', 'doces', 3.69, 4.99, 'un', '🍪', null, null, null, null, null),
('118', 'Biscoito Recheado Trakinas Chocolate - 126g', 'Trakinas', 'doces', 2.89, 3.59, 'un', '🍫', null, null, null, null, null),
('119', 'Biscoito Recheado Trakinas Meio A Meio Chocolate Ao Leite E Branco - 126g', 'Trakinas', 'doces', 2.89, 3.59, 'un', '🍫', null, null, null, null, null),
('120', 'Biscoito Recheado Trakinas Tortinha De Limão - 126g', 'Trakinas', 'doces', 2.89, 3.59, 'un', '🍪', null, null, null, null, null),
('121', 'Biscoito Recheado Trakinas Meio A Meio Chocolate E Morango - 126g', 'Trakinas', 'doces', 2.89, 3.59, 'un', '🍫', null, null, null, null, null),
('122', 'Biscoito Recheado Trakinas Tutti-Frutti Bubbaloo - 126g', 'Trakinas', 'doces', 2.89, 3.59, 'un', '🍪', null, null, null, null, null),
('123', 'Desinfetante Lysoform Aerossol Lembranças De Infância 360ml', 'Lysoform', 'limpeza', 29.59, 36.99, 'un', '🧴', null, null, null, null, null),
('124', 'Refrigerante Schweppes Citrus Original Lata 350ml', 'Schweppes', 'bebidas', 2.99, 4.09, 'un', '🥤', null, null, null, null, null),
('125', 'Refrigerante Schweppes Tônica Sem Açúcar Lata 350ml', 'Schweppes', 'bebidas', 2.99, 3.49, 'un', '🥤', null, null, null, null, null),
('126', 'Papel Higiênico Familiar Folha Dupla 30m Leve 16 Pague 15', 'Mercado Matos', 'higiene', 19.53, 27.90, 'un', '🧻', null, null, null, null, null),
('127', 'Maionese Hellmann''S Tradicional 500gr 2 Potes', 'Hellmann''s', 'mercearia', 26.01, 28.90, 'un', '🫙', null, null, null, null, null),
('128', 'Amaciante Ypê Ultra Intenso 2 Litros', 'Ypê', 'limpeza', 8.32, 11.89, 'un', '🧺', null, null, null, null, null),
('129', 'Papel Higiênico Supra Folha Dupla Neutro 30m 12 Unid.', 'Supra', 'higiene', 19.59, 27.99, 'un', '🧻', null, null, null, null, null),
('130', 'Desinfetante Pinho Sol Original 1,75l', 'Pinho Sol', 'limpeza', 20.29, 28.99, 'un', '🧴', null, null, null, null, null),
('131', 'Gel Adesivo Pato Lavanda Aplicador + Refil 38g', 'Pato', 'limpeza', 14.28, 17.85, 'un', '🚽', null, null, null, null, null),
('132', 'Escova Dental Colgate Slim Soft Black Macia Infusão De Carvão - 4 Unidades', 'Colgate', 'higiene', 32.04, 37.69, 'un', '🪥', null, null, null, null, null),
('133', 'Escova Dental Colgate Classic Clean Média C/ 3 Unid. Preço Especial', 'Colgate', 'higiene', 12.74, 14.99, 'un', '🪥', null, null, null, null, null),
('134', 'Ovos Asa Extra Branco Pvc C/ 20 Unid.', 'Asa', 'mercearia', 12.90, null, 'un', '🍗', null, null, null, null, null),
('135', 'Cerveja Nacional Spaten Munich Puro Malte Lata 350ml C/ 12 Unid.', 'Spaten', 'bebidas', 50.28, null, 'un', '🍺', null, null, null, null, null),
('136', 'Batata-Doce Rosada', 'Hortifruti', 'hortifruti', 4.95, null, 'kg', '🥔', true, true, true, null, null),
('137', 'Suco Natural One Laranja Integral 900ml', 'Natural One', 'bebidas', 12.90, null, 'un', '🧃', null, null, null, null, null),
('138', 'Refrigerante Guaraná Antarctica Pet 2l', 'Antarctica', 'bebidas', 8.45, null, 'un', '🥤', null, null, null, null, null),
('139', 'Ovos Brancos Mantiqueira Extra Pvc C/ 20 Unid.', 'Mantiqueira', 'mercearia', 12.90, null, 'un', '🥚', null, null, null, null, null),
('140', 'Batata', 'Hortifruti', 'hortifruti', 5.98, null, 'kg', '🥔', true, true, true, null, null),
('141', 'Café Em Pó 3 Corações Tradicional 500g', '3 Corações', 'mercearia', 24.90, null, 'un', '☕', null, null, null, null, null),
('142', 'Banana Nanica', 'Hortifruti', 'hortifruti', 3.98, null, 'kg', '🍌', true, true, true, null, null),
('143', 'Uva Branca Sem Semente Doce Uva 500g', 'Hortifruti', 'hortifruti', 10.90, null, 'un', '🍇', true, true, true, null, null),
('144', 'Queijo Prato Monte Castelo Bandeja', 'Monte Castelo', 'frios', 49.90, null, 'kg', '🧀', null, null, null, null, null),
('145', 'Laranja Pêra', 'Hortifruti', 'hortifruti', 3.98, null, 'kg', '🍊', true, true, true, null, null),
('146', 'Bisteca Suína Bandeja', 'Lacta', 'acougue', 14.49, null, 'kg', '🥩', null, null, null, null, null),
('147', 'Abacaxi Pérola Unidade', 'Hortifruti', 'hortifruti', 7.98, null, 'un', '🍍', true, true, true, null, null),
('148', 'Cenoura', 'Hortifruti', 'hortifruti', 4.98, null, 'kg', '🥕', true, true, true, null, null),
('149', 'Linguiça Toscana Seara A Granel', 'Seara', 'acougue', 17.90, null, 'kg', '🌭', null, null, null, null, null),
('150', 'Café Pelé Extra Forte Almofada 500g', 'Pelé', 'mercearia', 19.90, null, 'un', '☕', null, null, null, null, null),
('151', 'Cerveja Budweiser Lata 350ml C/ 12 Unid.', 'Budweiser', 'bebidas', 45.48, null, 'un', '🍺', null, null, null, null, null),
('152', 'Manga Tommy', 'Hortifruti', 'hortifruti', 5.98, null, 'kg', '🥭', true, true, true, null, null),
('153', 'Melancia', 'Hortifruti', 'hortifruti', 2.98, null, 'kg', '🍉', true, true, true, null, null),
('154', 'Cerveja Heineken Lata Com 12 Unidades', 'Heineken', 'bebidas', 71.88, null, 'un', '🍺', null, null, null, null, null),
('155', 'Empanados De Frango Sadia Nuggets Crocante 300g', 'Sadia', 'congelados', 11.65, null, 'un', '🍗', null, null, null, null, null),
('156', 'Creme Dental Colgate Luminous White Carvão Ativado C/ 3 Unid. 70g Preço Especial', 'Colgate', 'higiene', 31.79, null, 'un', '🪥', null, null, null, null, null),
('157', 'Enxaguante Colgate Play Zero Álcool Fresh Mint Leve 750ml Pague 500ml', 'Colgate', 'higiene', 28.90, null, 'un', '🫧', null, null, null, null, null),
('158', 'Refrigerante Coca Cola Sem Açúcar Pet 1,5l', 'Coca Cola', 'bebidas', 10.39, null, 'un', '🥤', null, null, null, null, null),
('159', 'Ketchup Heinz Squeeze 397g', 'Heinz', 'mercearia', 17.99, null, 'un', '🍅', null, null, null, null, null),
('160', 'Molho Tomate Heinz Tradicional Sachê 240g', 'Heinz', 'hortifruti', 3.29, null, 'un', '🍅', true, true, true, null, null),
('161', 'Creme Dental Colgate Total 12 Anti-Tártaro Preço Especial C/3 90g', 'Colgate', 'higiene', 36.90, null, 'un', '🪥', null, null, null, null, null),
('162', 'Creme Dental Colgate Total 12 Whitening 90g', 'Colgate', 'higiene', 14.89, null, 'un', '🪥', null, null, null, null, null),
('163', 'Sabonete Protex Antibacteriano 85g C/ 6 Unid.', 'Protex', 'higiene', 24.90, null, 'un', '🧼', null, null, null, null, null),
('164', 'Empanado De Frango Seara Iscas Embalagem Economica 900g', 'Seara', 'congelados', 34.99, null, 'un', '🍗', null, null, null, null, null),
('165', 'Suco Del Valle Kapo Uva - 200ml', 'Del Valle', 'bebidas', 2.89, null, 'un', '🧃', null, null, null, null, null),
('166', 'Marmita Seara Feijoada Com Couve E Arroz 300g', 'Seara', 'congelados', 21.99, null, 'un', '🍱', null, null, null, null, null),
('167', 'Marmita Carne Moída Com Legumes, Arroz E Feijão Seara 300g', 'Seara', 'congelados', 21.99, null, 'un', '🍱', null, null, null, null, null),
('168', 'Marmita Frango Desfiado, Arroz E Creme De Milho Seara 300g', 'Seara', 'congelados', 21.99, null, 'un', '🍱', null, null, null, null, null),
('169', 'Marmita Estrogonofe De Frango, Arroz E Batata Em Cubos Seara 300g', 'Seara', 'congelados', 21.99, null, 'un', '🍱', null, null, null, null, null),
('170', 'Marmita Calabresa Acebolada, Arroz E Feijão Seara 300g', 'Seara', 'congelados', 21.99, null, 'un', '🍱', null, null, null, null, null),
('171', 'Marmita Frango Desfiado, Arroz E Purê Seara 300g', 'Seara', 'congelados', 21.99, null, 'un', '🍱', null, null, null, null, null),
('172', 'Extrato Tomate Salsaretti Pote 300g', 'Salsaretti', 'hortifruti', 6.59, null, 'un', '🍅', true, true, true, null, null),
('173', 'Lava Roupas Líquido Uau Active Refil Sachê 800ml', 'Uau', 'limpeza', 12.90, null, 'un', '🧺', null, null, null, null, null),
('174', 'Cerveja Amstel Puro Malte Long Neck - 355ml', 'Amstel', 'bebidas', 4.69, null, 'un', '🍺', null, null, null, null, null),
('175', 'Vinho Português Cartola Tinto 750ml', 'Cartola', 'bebidas', 49.90, null, 'un', '🍷', null, null, null, null, null),
('176', 'Leite Longa Vida Garrafa Shefa Integral 1l', 'Shefa', 'mercearia', 5.99, null, 'un', '🥛', null, null, null, null, null),
('177', 'Vinho Nacional Pergola Tinto Suave 1l', 'Pergola', 'bebidas', 24.90, null, 'un', '🍷', null, null, null, null, null),
('178', 'Azeite Puro Português Gallo Dia A Dia Vidro 400ml', 'Gallo', 'mercearia', 29.99, null, 'un', '🫒', null, null, null, null, null),
('179', 'Cápsulas Três Corações Cappuccino Classic C/10 Unid. 110g', '3 Corações', 'mercearia', 23.90, null, 'un', '☕', null, null, null, null, null),
('180', 'Cerveja Michelob Ultra Long Neck 330ml C/ 6 Unid.', 'Michelob', 'bebidas', 38.34, null, 'un', '🍺', null, null, null, null, null),
('181', 'Leite Longa Vida Garrafa Shefa Desnatado - 1l', 'Shefa', 'mercearia', 5.99, null, 'un', '🥛', null, null, null, null, null),
('182', 'Refrigerante Guaraná Antarctica Zero Pet 1,5l', 'Antarctica', 'bebidas', 6.99, null, 'un', '🥤', null, null, null, null, null),
('183', 'Sabão Em Barra Minuano Glicerinado C/ 5 Unid. 900g', 'Minuano', 'limpeza', 13.99, null, 'un', '🧼', null, null, null, null, null),
('184', 'Cápsulas De Alumínio Pilão Espresso 7 C/10 Unid. 52g', 'Pilão', 'mercearia', 21.59, null, 'un', '☕', null, null, null, null, null),
('185', 'Aparelho Gillette Prestobarba 3 Sensitive Leve 4 Pague 3 Unid.', 'Gillette', 'higiene', 30.73, null, 'un', '🪒', null, null, null, null, null),
('186', 'Leite Em Pó Molico Desnatado Lata 280g', 'Molico', 'mercearia', 23.90, null, 'un', '🥛', null, null, null, null, null),
('187', 'Açúcar Cristal União Cristalçúcar Pacote 5kg', 'União', 'mercearia', 18.90, null, 'un', '🍬', null, null, null, null, null),
('188', 'Aparelho Gillette Prestobarba 3 Feminino C/ 2 Unid.', 'Gillette', 'higiene', 20.49, null, 'un', '🪒', null, null, null, null, null),
('189', 'Lava Roupas Líquido Uau Perfumes Rosas E Sedução Refil Sachê 800ml', 'Uau', 'limpeza', 12.90, null, 'un', '🧺', null, null, null, null, null),
('190', 'Carne Moída Bovina Friboi Congelada Pacote 500g', 'Friboi', 'congelados', 17.90, null, 'un', '🥩', null, null, null, null, null),
('191', 'Patinho Bovino Moído Bandeja', 'Açougue Matos', 'acougue', 62.90, null, 'kg', '🥩', null, null, null, null, null),
('192', 'Tulipa A Granel', 'Açougue Matos', 'acougue', 28.90, null, 'kg', '🍗', null, null, null, null, null),
('193', 'Músculo Bovino Moído Bandeja', 'Açougue Matos', 'acougue', 47.90, null, 'kg', '🥩', null, null, null, null, null),
('194', 'Peito De Frango Com Pele E Osso Bandeja', 'Pelé', 'acougue', 14.89, null, 'kg', '🍗', null, null, null, null, null),
('195', 'Filé De Peito De Frango Inteiro Congelado Pacote', 'Mercado Matos', 'congelados', 22.90, null, 'kg', '🍗', null, null, null, null, null),
('196', 'Coxa Com Sobrecoxa De Frango Resfriado Bandeja', 'Açougue Matos', 'acougue', 15.99, null, 'kg', '🍗', null, null, null, null, null),
('197', 'Acém Bovino Sem Osso Moída Bandeja', 'Açougue Matos', 'acougue', 49.90, null, 'kg', '🥩', null, null, null, null, null),
('198', 'Coxinha Da Asa Resfriada A Granel', 'Asa', 'mercearia', 16.79, null, 'kg', '🍗', null, null, null, null, null),
('199', 'Filé De Peito De Frango Inteiro Resfriado', 'Açougue Matos', 'acougue', 21.79, null, 'kg', '🍗', null, null, null, null, null),
('200', 'Filé De Tilápia Sadia Pescados Iqf Congelado Sem Pele 400g', 'Sadia', 'congelados', 29.90, null, 'un', '🐟', null, null, null, null, null),
('201', 'Músculo Bovino Bandeja', 'Açougue Matos', 'acougue', 42.90, null, 'kg', '🥩', null, null, null, null, null),
('202', 'Filezinho De Frango Sassami Seara Iqf 1kg', 'Seara', 'congelados', 25.90, null, 'un', '🍗', null, null, null, null, null),
('203', 'Salsicha Hot Dog Sadia Congelado Granel', 'Sadia', 'congelados', 12.90, null, 'kg', '🌭', null, null, null, null, null),
('204', 'Queijo Muçarela Monte Castelo Peça/Pedaço', 'Monte Castelo', 'frios', 52.90, null, 'kg', '🧀', null, null, null, null, null),
('205', 'Requeijão Tirolez Tradicional Copo Leve Mais Por Menos 400g', 'Tirolez', 'frios', 16.99, null, 'un', '🧀', null, null, null, null, null),
('206', 'Iogurte Desnatado Danone Morango Zero 1,2kg', 'Danone', 'frios', 20.99, null, 'un', '🥛', null, null, null, null, null),
('207', 'Leite Fermentado Desnatado Yakult C/6 Unid. De 80g - 480g', 'Yakult', 'frios', 12.99, null, 'un', '🥛', null, null, null, null, null),
('208', 'Linguiça Toscana Pamplona Bandeja', 'Pamplona', 'acougue', 18.99, null, 'kg', '🌭', null, null, null, null, null),
('209', 'Línguiça Calabresa Pamplona Bandeja', 'Pamplona', 'acougue', 21.90, null, 'kg', '🌭', null, null, null, null, null),
('210', 'Presunto Cozido Sadia Sem Capa Bandeja', 'Sadia', 'frios', 32.79, null, 'un', '🍖', null, null, null, null, null),
('211', 'Presunto Cozido Perdigão Sem Capa Bandeja', 'Perdigão', 'frios', 30.89, null, 'kg', '🍖', null, null, null, null, null),
('212', 'Salsicha Hot Dog Seara A Bandeja', 'Seara', 'frios', 9.90, null, 'kg', '🌭', null, null, null, null, null),
('213', 'Salame Perdigão Italiano Fatiado 100g', 'Perdigão', 'frios', 14.99, null, 'un', '🍖', null, null, null, null, null),
('214', 'Salsicha Hot Dog Perdigão A Bandeja', 'Perdigão', 'frios', 12.69, null, 'kg', '🌭', null, null, null, null, null),
('215', 'Bacon Sadia Bandeja', 'Sadia', 'frios', 35.90, null, 'kg', '🥓', null, null, null, null, null),
('216', 'Linguiça Costela Bovina Maturatta 300g', 'Maturatta', 'acougue', 14.49, null, 'un', '🌭', null, null, null, null, null),
('217', 'Manga Palmer', 'Hortifruti', 'hortifruti', 5.99, null, 'kg', '🥭', true, true, true, null, null),
('218', 'Maçã Gala', 'Hortifruti', 'hortifruti', 11.90, null, 'kg', '🍎', true, true, true, null, null),
('219', 'Alho', 'Hortifruti', 'hortifruti', 29.90, null, 'kg', '🧄', true, true, true, null, null),
('220', 'Cebola', 'Hortifruti', 'hortifruti', 8.79, null, 'kg', '🧅', true, true, true, null, null),
('221', 'Limão Taiti', 'Hortifruti', 'hortifruti', 11.99, null, 'kg', '🍋', true, true, true, null, null),
('222', 'Tomate Carmen', 'Hortifruti', 'hortifruti', 12.79, null, 'kg', '🍅', true, true, true, null, null),
('223', 'Waffle Forno De Minas Tradicional 280g', 'Forno De Minas', 'doces', 21.99, null, 'un', '🧇', null, null, null, null, null),
('224', 'Leite Condensado Moça Lata - 395g', 'Moça', 'doces', 9.99, null, 'un', '🥫', null, null, null, null, null),
('225', 'Creme De Leite Nestlé 200g', 'Nestlé', 'mercearia', 5.19, null, 'un', '🥛', null, null, null, null, null),
('226', 'Chocolate Chocotrio Nestlé Cookies & Cream 90g', 'Nestlé', 'doces', 10.99, null, 'un', '🍫', null, null, null, null, null),
('227', 'Chocolate Lacta Ao Leite Tamanho Familia 145g', 'Lacta', 'doces', 17.25, null, 'un', '🍫', null, null, null, null, null),
('228', 'Caixa Sonho De Valsa E Ouro Branco Sortidos 220g', 'Sonho De Valsa', 'doces', 16.89, null, 'un', '🛒', null, null, null, null, null),
('229', 'Leite Condensado Piracanjuba Semidesnatado 395g', 'Piracanjuba', 'doces', 6.99, null, 'un', '🥫', null, null, null, null, null),
('230', 'Leite Condensado Moça Lata Edição Limitada Preço Especial 395g', 'Moça', 'doces', 8.49, null, 'un', '🥫', null, null, null, null, null),
('231', 'Creme De Leite Italac Tp 200g', 'Italac', 'mercearia', 3.59, null, 'un', '🥛', null, null, null, null, null),
('232', 'Nutella Creme De Avelã 1 Uni 350g', 'Nutella', 'doces', 35.99, null, 'un', '🍫', null, null, null, null, null),
('233', 'Leite Condensado Semidesnatado Moça - 395g', 'Moça', 'doces', 7.99, null, 'un', '🥫', null, null, null, null, null),
('234', 'Creme De Leite Piracanjuba - 200g', 'Piracanjuba', 'mercearia', 3.29, null, 'un', '🥛', null, null, null, null, null),
('235', 'Creme De Leite Nestlé Lata - 300g', 'Nestlé', 'mercearia', 8.49, null, 'un', '🥛', null, null, null, null, null),
('236', 'Kinder Ovo Dc Playmobil 2 Unis 40g', 'Kinder', 'doces', 21.90, null, 'un', '🥚', null, null, null, null, null),
('237', 'Algodão Topz Bolas Brancas 50g', 'Topz', 'higiene', 8.99, null, 'un', '☁️', null, null, null, null, null),
('238', 'Sabonete Líquido Topz Íntimo Tradicional Leve 02 Pague 01 200ml', 'Topz', 'higiene', 29.90, null, 'un', '🧼', null, null, null, null, null),
('239', 'Sabonete Palmolive Naturals Hidratação Refrescante Tamanho Família 150g', 'Palmolive', 'higiene', 5.39, null, 'un', '🧼', null, null, null, null, null),
('240', 'Papel Higiênico Folha Dupla Neutro Personal Vip 30m Leve 16 Pague 15', 'Personal Vip', 'higiene', 30.90, null, 'un', '🧻', null, null, null, null, null),
('241', 'Sabonete Albany Amêndoas Doce E Algodão 80g', 'Albany', 'higiene', 2.19, null, 'un', '🧼', null, null, null, null, null),
('242', 'Papel Higiênico Neve Neutro Folha Dupla Leve 12 Pague 11 - 30m X 10cm', 'Neve', 'higiene', 29.90, null, 'un', '🧻', null, null, null, null, null),
('243', 'Creme Dental Colgate Total Prevenção Ativa Original Mint Com 3 Uni. 90g', 'Colgate', 'higiene', 36.90, null, 'un', '🪥', null, null, null, null, null),
('244', 'Enxaguante Colgate Plax Odor Control Zero Álcool 500ml', 'Colgate', 'higiene', 23.90, null, 'un', '🫧', null, null, null, null, null),
('245', 'Papel Higiênico Mimmo Folha Dupla Neutro 30m Leve 12 Pague 11', 'Mimmo', 'higiene', 24.99, null, 'un', '🧻', null, null, null, null, null),
('246', 'Sabonete Protex Antibacteriano Erva Doce - 85g', 'Protex', 'higiene', 4.69, null, 'un', '🧼', null, null, null, null, null),
('247', 'Água Mineral Minalba Sem Gás Galão 10l', 'Minalba', 'bebidas', 19.89, null, 'un', '💧', null, null, null, null, null),
('248', 'Cerveja Crystal Beer Lata 350ml C/ 12 Unid.', 'Crystal', 'bebidas', 31.08, null, 'un', '🍺', null, null, null, null, null),
('249', 'Refrigerante Sukita Laranja Pet 2l', 'Sukita', 'bebidas', 5.99, null, 'un', '🥤', null, null, null, null, null),
('250', 'Cerveja Skol Lata 350ml C/ 12 Unid.', 'Skol', 'bebidas', 45.48, null, 'un', '🍺', null, null, null, null, null),
('251', 'Energético Monster Energy Ultra Zero Açúcar Lata 473ml', 'Monster', 'bebidas', 9.39, null, 'un', '⚡', null, null, null, null, null),
('252', 'Suco Prats Laranja Integral 900ml', 'Prats', 'bebidas', 18.99, null, 'un', '🧃', null, null, null, null, null),
('253', 'Refrigerante Guaraná Antarctica Zero Pet 2l', 'Antarctica', 'bebidas', 8.45, null, 'un', '🥤', null, null, null, null, null),
('254', 'Suco Natural One Laranja Integral 1,3l', 'Natural One', 'bebidas', 18.99, null, 'un', '🧃', null, null, null, null, null),
('255', 'Cerveja Nacional Império Puro Malte Lata 350ml C/15 Unid.', 'Mercado Matos', 'bebidas', 43.26, null, 'un', '🍺', null, null, null, null, null),
('256', 'Refrigerante Pepsi Zero Pet - 2l', 'Pepsi', 'bebidas', 8.39, null, 'un', '🥤', null, null, null, null, null),
('257', 'Água Mineral Nestlé Pureza Vital Sem Gás Pet 1,5l', 'Nestlé', 'bebidas', 3.09, null, 'un', '💧', null, null, null, null, null),
('258', 'Caixa de Hambúrguer Sadia 672g', 'Sadia', 'congelados', 23.99, 27.99, 'un', '🍔', null, null, null, null, null),
('259', 'Lasanha Sadia Frango 600g', 'Sadia', 'congelados', 15.99, 25.99, 'un', '🍝', null, null, null, null, null),
('260', 'Lasanha Sadia Bolonhesa 600g', 'Sadia', 'congelados', 15.99, 25.99, 'un', '🍝', null, null, null, null, null),
('261', 'Lasanha Sadia Calabresa 600g', 'Sadia', 'congelados', 15.99, 25.99, 'un', '🍝', null, null, null, null, null),
('262', 'Batata Congelada Bem Brasil Mais Batata 2Kg', 'Bem Brasil', 'congelados', 21.99, 36.69, 'un', '🍟', null, null, null, null, null),
('263', 'Linguiça Calabresa Aurora 0,5 Kg', 'Aurora', 'acougue', 11.49, 16.99, 'un', '🌭', null, null, null, null, null),
('264', 'Coxinha da Asa 0,5 Kg', 'Açougue Matos', 'acougue', 6.49, 9.99, 'un', '🍗', null, null, null, null, null),
('265', 'Coxão Mole Bifes 0,5 Kg', 'Açougue Matos', 'acougue', 23.49, 26.49, 'un', '🥩', null, null, null, null, null),
('266', 'Coxão Mole Cubos 0,5 Kg', 'Açougue Matos', 'acougue', 23.49, 26.49, 'un', '🥩', null, null, null, null, null),
('267', 'Pernil Picado 0,5 Kg', 'Açougue Matos', 'acougue', 7.99, 9.99, 'un', '🥩', null, null, null, null, null),
('268', 'Queijo Mussarela 100g', 'Mercado Matos', 'frios', 4.99, null, 'un', '🧀', null, null, null, null, null),
('269', 'Presunto Ceratti 100g', 'Ceratti', 'frios', 3.19, null, 'un', '🍖', null, null, null, null, null),
('270', 'Presunto Sadia 100g', 'Sadia', 'frios', 3.99, null, 'un', '🍖', null, null, null, null, null),
('271', 'Presunto Seara 100g', 'Seara', 'frios', 3.40, null, 'un', '🍖', null, null, null, null, null),
('272', 'Pão de Forma Tradicional Visconti 400g', 'Visconti', 'padaria', 6.99, null, 'un', '🍞', null, null, null, null, null),
('273', 'Ovos Brancos Bandeja Com 30un', 'Mercado Matos', 'mercearia', 19.99, null, 'un', '🥚', null, null, null, null, null),
('274', 'Coentro – Maço', 'Hortifruti', 'hortifruti', 4.99, null, 'un', '🌿', true, true, true, null, null),
('275', 'Brócolis Ninja Unidade', 'Hortifruti', 'hortifruti', 7.49, null, 'un', '🥦', true, true, true, null, null),
('276', 'Uva Thompson Bandeja 500g', 'Hortifruti', 'hortifruti', 12.99, null, 'un', '🍇', true, true, true, null, null),
('277', 'Kit Shampoo 325ml+ Condicionador 200ml Skala Melancia', 'Skala', 'higiene', 15.99, null, 'un', '🧴', null, null, null, null, null),
('278', 'Kit Shampoo + Condicionador Skala Uva 325ML', 'Skala', 'higiene', 15.99, null, 'un', '🧴', null, null, null, null, null),
('279', 'Escova Dental Barbie C/ Estojo', 'Barbie', 'higiene', 15.29, null, 'un', '🪥', null, null, null, null, null),
('280', 'Condicionador Darling Cachos 315ML', 'Darling', 'higiene', 10.99, null, 'un', '🧴', null, null, null, null, null),
('281', 'Desodorante Dove Men Care Extra Fresh 150ML', 'Dove', 'higiene', 23.79, null, 'un', '🧴', null, null, null, null, null);