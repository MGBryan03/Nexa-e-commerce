/**
 * Processamento de imagem no navegador (Fase 18): decodifica o arquivo,
 * aplica rotação/corte quadrado e gera as variantes WebP `main` (1200) e
 * `thumb` (320) via canvas, preservando a proporção e sem ampliar.
 *
 * Sem simulação: se canvas ou codificação WebP não estiverem disponíveis
 * neste navegador, lança `MediaProcessError` com mensagem clara em pt-BR —
 * nunca devolve PNG disfarçado de WebP nem o arquivo original como variante.
 * GIF animado vira o primeiro quadro (limitação do canvas).
 */
import {
  FORMAT_EXTENSIONS,
  MEDIA_CONFIG,
  MEDIA_VARIANTS,
  detectImageFormat,
  fitDimensions,
  readBlobBytes,
  validateImageFile,
  type ImageDimensions,
  type MediaVariantKind,
} from "./media-core";

export class MediaProcessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaProcessError";
  }
}

export type ProcessImageOptions = {
  /** Rotação em graus (qualquer ângulo; típico: 0/90/180/270). Padrão 0. */
  rotateDeg?: number;
  /** Corta o maior quadrado central antes de gerar as variantes. */
  cropSquare?: boolean;
  /** Qualidade WebP da variante main (0..1). Padrão: config (0.85). */
  mainQuality?: number;
  /** Qualidade WebP da variante thumb (0..1). Padrão: config (0.8). */
  thumbQuality?: number;
};

/**
 * Variante pronta para upload: é um `File` WebP (aceito direto pelo Storage,
 * com `.size`/`.name`/`.type`) com as dimensões anexadas.
 */
export type ProcessedVariant = File & {
  kind: MediaVariantKind;
  /** O próprio arquivo (alias para quem espera `{ blob }`). */
  blob: File;
  width: number;
  height: number;
  /** Sempre "image/webp" — conferido no blob gerado. */
  type: "image/webp";
  filename: string;
};

export type ProcessedImage = {
  main: ProcessedVariant;
  thumb: ProcessedVariant;
  /** Dimensões após rotação/corte, antes da redução para as variantes. */
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
};

type DecodedSource = {
  source: CanvasImageSource;
  width: number;
  height: number;
  dispose: () => void;
};

function requireCanvas(): HTMLCanvasElement {
  if (typeof document === "undefined") {
    throw new MediaProcessError(
      "Processamento de imagem indisponível fora do navegador (sem canvas).",
    );
  }
  const canvas = document.createElement("canvas");
  if (!canvas.getContext("2d") || typeof canvas.toBlob !== "function") {
    throw new MediaProcessError(
      "Este navegador não oferece canvas 2D para processar a imagem. Tente um navegador atualizado.",
    );
  }
  return canvas;
}

/** O navegador consegue codificar WebP via canvas? (Safari antigo, não.) */
export function isWebPEncodingSupported(): boolean {
  try {
    const canvas = requireCanvas();
    canvas.width = 1;
    canvas.height = 1;
    return canvas.toDataURL("image/webp").startsWith("data:image/webp");
  } catch {
    return false;
  }
}

async function decode(file: Blob): Promise<DecodedSource> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        dispose: () => bitmap.close(),
      };
    } catch {
      throw new MediaProcessError(
        "Não foi possível decodificar a imagem neste navegador. O formato pode não ser suportado aqui (ex.: AVIF) ou o arquivo está corrompido.",
      );
    }
  }
  if (typeof Image === "undefined" || typeof URL.createObjectURL !== "function") {
    throw new MediaProcessError(
      "Este navegador não consegue decodificar imagens para processamento.",
    );
  }
  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () =>
        reject(
          new MediaProcessError(
            "Não foi possível decodificar a imagem neste navegador. O formato pode não ser suportado aqui (ex.: AVIF) ou o arquivo está corrompido.",
          ),
        );
      img.src = url;
    });
    return {
      source: image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      dispose: () => URL.revokeObjectURL(url),
    };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

function canvasToWebP(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(
            new MediaProcessError(
              "Falha ao gerar a imagem WebP neste navegador. Tente novamente ou use outro navegador.",
            ),
          );
        } else if (blob.type !== "image/webp") {
          // Alguns navegadores ignoram o tipo pedido e devolvem PNG.
          reject(
            new MediaProcessError(
              "Este navegador não codifica WebP (devolveu outro formato). Use um navegador atualizado para enviar imagens.",
            ),
          );
        } else {
          resolve(blob);
        }
      },
      "image/webp",
      quality,
    );
  });
}

const clampQuality = (quality: number | undefined, fallback: number): number =>
  quality === undefined || !Number.isFinite(quality) ? fallback : Math.min(1, Math.max(0, quality));

function variantFilename(file: Blob, kind: MediaVariantKind): string {
  const name = file instanceof File ? file.name : "imagem";
  const base = name.replace(/\.[^.\\/]*$/, "").trim() || "imagem";
  return `${base}-${kind}.webp`;
}

/**
 * Gera `main` + `thumb` em WebP a partir do arquivo original.
 * Valida conteúdo/tamanho/dimensões antes (mesmas regras de `media-core`) e
 * lança `MediaProcessError` com a mensagem pronta para exibir em qualquer
 * falha — inclusive canvas/WebP indisponível.
 */
export async function processImage(
  file: File | Blob,
  options: ProcessImageOptions = {},
): Promise<ProcessedImage> {
  requireCanvas();
  if (!isWebPEncodingSupported()) {
    throw new MediaProcessError(
      "Este navegador não codifica WebP, formato exigido para as imagens da loja. Use um navegador atualizado (Chrome, Edge, Firefox ou Safari recente).",
    );
  }

  const bytes = await readBlobBytes(file);
  // Blob sem nome: a extensão é derivada do conteúdo (não há nome a conferir).
  const detected = detectImageFormat(bytes);
  const validation = validateImageFile({
    bytes,
    size: file.size,
    name:
      file instanceof File
        ? file.name
        : `imagem.${detected ? FORMAT_EXTENSIONS[detected][0] : "bin"}`,
    mime: file.type || null,
  });
  if (!validation.ok) {
    throw new MediaProcessError(validation.errors[0] ?? "Arquivo de imagem inválido.");
  }

  const decoded = await decode(file);
  try {
    if (decoded.width <= 0 || decoded.height <= 0) {
      throw new MediaProcessError("Não foi possível ler as dimensões da imagem decodificada.");
    }
    if (decoded.width > MEDIA_CONFIG.maxDimension || decoded.height > MEDIA_CONFIG.maxDimension) {
      throw new MediaProcessError(
        `Imagem muito grande (${decoded.width}×${decoded.height}px). O maior lado permitido é ${MEDIA_CONFIG.maxDimension}px.`,
      );
    }

    // Recorte de origem: quadrado central opcional.
    const cropSize = Math.min(decoded.width, decoded.height);
    const sourceRect = options.cropSquare
      ? {
          x: Math.floor((decoded.width - cropSize) / 2),
          y: Math.floor((decoded.height - cropSize) / 2),
          width: cropSize,
          height: cropSize,
        }
      : { x: 0, y: 0, width: decoded.width, height: decoded.height };

    const rotateDeg = options.rotateDeg ?? 0;
    const radians = ((rotateDeg % 360) * Math.PI) / 180;
    const cos = Math.abs(Math.cos(radians));
    const sin = Math.abs(Math.sin(radians));
    const rotated: ImageDimensions = {
      width: Math.max(1, Math.round(sourceRect.width * cos + sourceRect.height * sin)),
      height: Math.max(1, Math.round(sourceRect.width * sin + sourceRect.height * cos)),
    };

    const renderVariant = async (kind: MediaVariantKind): Promise<ProcessedVariant> => {
      const config = MEDIA_VARIANTS.find((v) => v.kind === kind);
      const maxDimension = config?.maxDimension ?? 1200;
      const quality = clampQuality(
        kind === "main" ? options.mainQuality : options.thumbQuality,
        config?.quality ?? 0.85,
      );
      const target = fitDimensions(rotated.width, rotated.height, maxDimension);
      const canvas = requireCanvas();
      canvas.width = target.width;
      canvas.height = target.height;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        throw new MediaProcessError(
          "Este navegador não oferece canvas 2D para processar a imagem.",
        );
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.translate(target.width / 2, target.height / 2);
      ctx.rotate(radians);
      const scale = target.width / rotated.width;
      ctx.scale(scale, scale);
      ctx.drawImage(
        decoded.source,
        sourceRect.x,
        sourceRect.y,
        sourceRect.width,
        sourceRect.height,
        -sourceRect.width / 2,
        -sourceRect.height / 2,
        sourceRect.width,
        sourceRect.height,
      );
      const blob = await canvasToWebP(canvas, quality);
      const filename = variantFilename(file, kind);
      const variantFile = new File([blob], filename, { type: "image/webp" });
      return Object.assign(variantFile, {
        kind,
        blob: variantFile,
        width: target.width,
        height: target.height,
        filename,
      }) as ProcessedVariant;
    };

    const [main, thumb] = await Promise.all([renderVariant("main"), renderVariant("thumb")]);
    return {
      main,
      thumb,
      width: rotated.width,
      height: rotated.height,
      originalWidth: decoded.width,
      originalHeight: decoded.height,
    };
  } finally {
    decoded.dispose();
  }
}
