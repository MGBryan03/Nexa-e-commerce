import { useState } from "react";
import type { Product } from "@/data/products";
import fallbackImg from "@/assets/produto-fallback.jpg";

/** URL real cadastrada é válida só se for http(s) e não for placeholder. */
function isValidUrl(url?: string | null) {
  if (!url) return false;
  if (!/^https?:\/\//i.test(url)) return false;
  return !/placeholder|no-image|sem-imagem/i.test(url);
}

/**
 * srcset só quando a URL segue o padrão real da central de mídia
 * (Fase 18: `media/<uuid>.webp` main ≤1200w + `media/<uuid>-thumb.webp`
 * 320w). Outra URL qualquer: sem srcset inventado.
 */
export function productSrcSet(url?: string | null): string | undefined {
  if (!url) return undefined;
  const m = url.match(/^(.*\/media\/[0-9a-f-]{36})\.webp(\?.*)?$/i);
  if (!m) return undefined;
  return `${m[1]}-thumb.webp 320w, ${url} 1200w`;
}

/**
 * Foto do produto em moldura quadrada fixa (sem pulos de layout).
 * Fase 18: somente a foto cadastrada (`imageUrl`, vinda do centro de mídia)
 * é exibida. Sem foto cadastrada — ou se ela quebrar — mostra o fallback
 * neutro da loja com alt "Imagem indisponível". Nenhuma foto automática ou
 * externa (LoremFlickr removido) é buscada.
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
  return (
    <ImageFrame
      key={`${product.id}:${product.imageUrl ?? ""}`}
      product={product}
      compact={compact}
      priority={priority}
    />
  );
}

function ImageFrame({
  product,
  compact,
  priority,
}: {
  product: Product;
  compact: boolean;
  priority: boolean;
}) {
  const [broken, setBroken] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const hasPhoto = isValidUrl(product.imageUrl) && !broken;
  const src = hasPhoto ? product.imageUrl! : fallbackImg;

  return (
    <div className="product-frame">
      {!loaded && <div className="product-frame-shimmer" aria-hidden />}
      <img
        key={src}
        src={src}
        alt={hasPhoto ? product.name : "Imagem indisponível"}
        width={320}
        height={320}
        loading={priority ? "eager" : "lazy"}
        fetchPriority={priority ? "high" : "auto"}
        decoding="async"
        {...(hasPhoto && productSrcSet(src) ? { srcSet: productSrcSet(src) } : {})}
        sizes="(min-width: 1024px) 220px, 45vw"
        onLoad={() => setLoaded(true)}
        onError={() => {
          if (hasPhoto) {
            setLoaded(false);
            setBroken(true);
          }
        }}
        className={`product-frame-img ${compact ? "p-0.5" : ""} ${loaded ? "opacity-100" : "opacity-0"}`}
      />
    </div>
  );
}
