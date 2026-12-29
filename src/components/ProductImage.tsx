import { useState } from "react";
import type { Product } from "@/data/products";
import fallbackImg from "@/assets/produto-fallback.jpg";

const CATEGORY_TAGS: Record<string, string> = {
  hortifruti: "vegetables,fruit",
  acougue: "meat",
  padaria: "bread,bakery",
  laticinios: "cheese,milk",
  bebidas: "drink,beverage",
  mercearia: "grocery,food",
  limpeza: "cleaning,detergent",
  higiene: "soap,toiletries",
  doces: "chocolate,candy",
  congelados: "frozen,food",
};

function hash(s: string) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h) % 10000;
}

/** URL real cadastrada é válida só se for http(s) e não for placeholder. */
function isValidUrl(url?: string | null) {
  if (!url) return false;
  if (!/^https?:\/\//i.test(url)) return false;
  return !/placeholder|no-image|sem-imagem/i.test(url);
}

/** Foto automática por palavra-chave (API pública, sem chave). */
export function autoImageUrl(product: Pick<Product, "id" | "name" | "category">) {
  const word = product.name.split(/\s+/)[0]?.toLowerCase() ?? "";
  const tags = [word, CATEGORY_TAGS[product.category] ?? "grocery"].filter(Boolean).join(",");
  return `https://loremflickr.com/320/320/${encodeURIComponent(tags)}?lock=${hash(product.id)}`;
}

/**
 * Foto do produto em moldura quadrada fixa (sem pulos de layout).
 * Ordem: foto cadastrada → foto automática → imagem padrão da loja.
 */
export function ProductImage({
  product,
  compact = false,
  priority = false,
}: {
  product: Product;
  compact?: boolean;
  priority?: boolean;
}) {
  return <ImageFrame key={`${product.id}:${product.imageUrl ?? ""}`} product={product} compact={compact} priority={priority} />;
}

function ImageFrame({ product, compact, priority }: { product: Product; compact: boolean; priority: boolean }) {
  const [stage, setStage] = useState(isValidUrl(product.imageUrl) ? 0 : 1);
  const [loaded, setLoaded] = useState(false);
  const src = stage === 0 ? product.imageUrl! : stage === 1 ? autoImageUrl(product) : fallbackImg;

  return (
    <div className="product-frame">
      {!loaded && <div className="product-frame-shimmer" aria-hidden />}
      <img
        key={stage}
        src={src}
        alt={product.name}
        width={320}
        height={320}
        loading={priority ? "eager" : "lazy"}
        fetchPriority={priority ? "high" : "auto"}
        decoding="async"
        sizes="(min-width: 1024px) 220px, 45vw"
        onLoad={() => setLoaded(true)}
        onError={() => {
          setLoaded(false);
          setStage((s) => Math.min(2, s + 1));
        }}
        className={`product-frame-img ${compact ? "p-0.5" : ""} ${loaded ? "opacity-100" : "opacity-0"}`}
      />
    </div>
  );
}
