/** Ícone PNG gerado no servidor na identidade vermelha do Mercado Matos. */
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bytes: Uint8Array) {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC[(c ^ b) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
const hex = (c: string): [number, number, number] => {
  const m = c.match(/^#([0-9a-f]{6})$/i);
  const n = m?.[1] ? parseInt(m[1], 16) : 0x6d28d9;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
export async function pwaIconPng(size: number, color: string, letter = "N"): Promise<Uint8Array> {
  const s = [96, 144, 180, 192, 384, 512].includes(size) ? size : 192;
  const [r, g, b] = hex(color);
  const raw = new Uint8Array(s * (1 + s * 4));
  // Letra em grade 5x7 (N ou inicial), centrada com margem maskable de 20%.
  const glyphs: Record<string, string[]> = {
    N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  };
  const glyph = glyphs[letter.toUpperCase()] ?? glyphs["N"]!;
  const cell = Math.floor((s * 0.6) / 7),
    gw = cell * 5,
    gh = cell * 7,
    ox = Math.floor((s - gw) / 2),
    oy = Math.floor((s - gh) / 2);
  for (let y = 0; y < s; y++) {
    const row = y * (1 + s * 4);
    raw[row] = 0;
    for (let x = 0; x < s; x++) {
      const i = row + 1 + x * 4;
      const gx = Math.floor((x - ox) / cell),
        gy = Math.floor((y - oy) / cell);
      const on = gx >= 0 && gx < 5 && gy >= 0 && gy < 7 && glyph[gy]?.[gx] === "1";
      raw[i] = on ? 255 : r;
      raw[i + 1] = on ? 255 : g;
      raw[i + 2] = on ? 255 : b;
      raw[i + 3] = 255;
    }
  }
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(raw);
      c.close();
    },
  }).pipeThrough(new CompressionStream("deflate"));
  const idat = new Uint8Array(await new Response(stream).arrayBuffer());
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, s);
  v.setUint32(4, s);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
