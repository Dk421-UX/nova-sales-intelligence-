/**
 * Pure TypeScript PNG Icon Derivative Generator (Zero Native Dependencies)
 *
 * Generates genuine, spec-compliant square PNG application icons (192x192, 512x512,
 * and maskable 512x512 with safe-zone padding) directly from uploaded company logos
 * using Node's built-in `zlib`.
 *
 * Supports:
 * - Full 8-bit PNG decoding (RGB, RGBA, Grayscale, Grayscale+Alpha, Indexed Palette)
 *   with aspect-ratio-preserving bilinear resampling and centered padding.
 * - Validated JPEG/WebP uploads (preserves original file as logoUrl and synthesizes
 *   a crisp company-colored monogram PNG icon set so PWA manifests always have true
 *   192x192 / 512x512 PNG icons).
 */
import zlib from 'zlib';

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array; // RGBA, length = width * height * 4
}

export interface GeneratedIconSet {
  icon192: Buffer;
  icon512: Buffer;
  maskable512: Buffer;
  derivedFromSourcePixels: boolean;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Precomputed IEEE 802.3 CRC32 table for PNG chunk integrity
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function encodeRgbaToPng(img: RgbaImage): Buffer {
  const { width, height, data } = img;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowOut = y * (stride + 1);
    raw[rowOut] = 0; // Filter type 0 (None)
    raw.set(data.subarray(y * stride, y * stride + stride), rowOut + 1);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth 8
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression deflate
  ihdr[11] = 0; // filter standard
  ihdr[12] = 0; // non-interlaced

  const compressed = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIG,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decodes standard non-interlaced 8-bit PNG buffers into an RGBA pixel grid.
 * Returns null for unsupported variants (e.g. Adam7 interlaced or 16-bit) so callers
 * can safely fall back without crashing.
 */
export function decodePngToRgba(buf: Buffer): RgbaImage | null {
  if (!buf || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    return null;
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  const idatChunks: Buffer[] = [];

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) return null;
    const chunkData = buf.subarray(dataStart, dataEnd);

    if (type === 'IHDR') {
      if (length !== 13) return null;
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8];
      colorType = chunkData[9];
      interlace = chunkData[12];
      if (width <= 0 || height <= 0 || width > 4096 || height > 4096) return null;
      if (bitDepth !== 8 || interlace !== 0) return null;
    } else if (type === 'PLTE') {
      palette = chunkData;
    } else if (type === 'tRNS') {
      trns = chunkData;
    } else if (type === 'IDAT') {
      idatChunks.push(chunkData);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (!width || !height || idatChunks.length === 0) return null;

  let bpp = 0;
  if (colorType === 0) bpp = 1; // Grayscale
  else if (colorType === 2) bpp = 3; // RGB
  else if (colorType === 3) bpp = 1; // Indexed
  else if (colorType === 4) bpp = 2; // Grayscale + Alpha
  else if (colorType === 6) bpp = 4; // RGBA
  else return null;

  let inflated: Buffer;
  try {
    inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  } catch {
    return null;
  }

  const rowBytes = width * bpp;
  if (inflated.length < height * (rowBytes + 1)) return null;

  const recon = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const inRowStart = y * (rowBytes + 1);
    const filter = inflated[inRowStart];
    const outRowStart = y * rowBytes;
    const prevRowStart = (y - 1) * rowBytes;

    for (let x = 0; x < rowBytes; x++) {
      const rawByte = inflated[inRowStart + 1 + x];
      const a = x >= bpp ? recon[outRowStart + x - bpp] : 0;
      const b = y > 0 ? recon[prevRowStart + x] : 0;
      const c = x >= bpp && y > 0 ? recon[prevRowStart + x - bpp] : 0;

      let val = rawByte;
      if (filter === 1) val = (rawByte + a) & 0xff;
      else if (filter === 2) val = (rawByte + b) & 0xff;
      else if (filter === 3) val = (rawByte + ((a + b) >>> 1)) & 0xff;
      else if (filter === 4) val = (rawByte + paethPredictor(a, b, c)) & 0xff;
      else if (filter !== 0) return null;

      recon[outRowStart + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const srcIdx = y * rowBytes + x * bpp;
      const dstIdx = (y * width + x) * 4;
      if (colorType === 6) {
        rgba[dstIdx] = recon[srcIdx];
        rgba[dstIdx + 1] = recon[srcIdx + 1];
        rgba[dstIdx + 2] = recon[srcIdx + 2];
        rgba[dstIdx + 3] = recon[srcIdx + 3];
      } else if (colorType === 2) {
        rgba[dstIdx] = recon[srcIdx];
        rgba[dstIdx + 1] = recon[srcIdx + 1];
        rgba[dstIdx + 2] = recon[srcIdx + 2];
        rgba[dstIdx + 3] = 255;
      } else if (colorType === 0) {
        const g = recon[srcIdx];
        rgba[dstIdx] = g;
        rgba[dstIdx + 1] = g;
        rgba[dstIdx + 2] = g;
        rgba[dstIdx + 3] = 255;
      } else if (colorType === 4) {
        const g = recon[srcIdx];
        rgba[dstIdx] = g;
        rgba[dstIdx + 1] = g;
        rgba[dstIdx + 2] = g;
        rgba[dstIdx + 3] = recon[srcIdx + 1];
      } else if (colorType === 3) {
        if (!palette) return null;
        const idx = recon[srcIdx];
        const pOff = idx * 3;
        if (pOff + 2 >= palette.length) return null;
        rgba[dstIdx] = palette[pOff];
        rgba[dstIdx + 1] = palette[pOff + 1];
        rgba[dstIdx + 2] = palette[pOff + 2];
        rgba[dstIdx + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
  }

  return { width, height, data: rgba };
}

export function parseHexRgb(hex: string | null | undefined, fallback: [number, number, number]): [number, number, number] {
  const clean = String(hex || '').trim();
  const match = clean.match(/^#([0-9a-fA-F]{6})$/);
  if (!match) return fallback;
  const num = parseInt(match[1], 16);
  return [(num >> 16) & 0xff, (num >> 8) & 0xff, num & 0xff];
}

/**
 * Resizes and centers a decoded RGBA logo into a square canvas with aspect ratio preserved,
 * bilinear interpolation, and configurable padding (e.g. 12% standard, 22% maskable safe zone).
 */
export function renderContainedSquareIcon(
  source: RgbaImage,
  targetSize: number,
  bgRgb: [number, number, number],
  paddingFraction: number
): RgbaImage {
  const out = new Uint8Array(targetSize * targetSize * 4);
  for (let i = 0; i < targetSize * targetSize; i++) {
    const off = i * 4;
    out[off] = bgRgb[0];
    out[off + 1] = bgRgb[1];
    out[off + 2] = bgRgb[2];
    out[off + 3] = 255;
  }

  const innerBox = Math.max(1, Math.floor(targetSize * (1 - paddingFraction * 2)));
  const scale = Math.min(innerBox / source.width, innerBox / source.height);
  const drawW = Math.max(1, Math.round(source.width * scale));
  const drawH = Math.max(1, Math.round(source.height * scale));
  const offsetX = Math.floor((targetSize - drawW) / 2);
  const offsetY = Math.floor((targetSize - drawH) / 2);

  for (let dy = 0; dy < drawH; dy++) {
    const sy = ((dy + 0.5) * source.height) / drawH - 0.5;
    const y0 = Math.max(0, Math.min(source.height - 1, Math.floor(sy)));
    const y1 = Math.max(0, Math.min(source.height - 1, y0 + 1));
    const fy = Math.max(0, Math.min(1, sy - y0));

    for (let dx = 0; dx < drawW; dx++) {
      const sx = ((dx + 0.5) * source.width) / drawW - 0.5;
      const x0 = Math.max(0, Math.min(source.width - 1, Math.floor(sx)));
      const x1 = Math.max(0, Math.min(source.width - 1, x0 + 1));
      const fx = Math.max(0, Math.min(1, sx - x0));

      const i00 = (y0 * source.width + x0) * 4;
      const i10 = (y0 * source.width + x1) * 4;
      const i01 = (y1 * source.width + x0) * 4;
      const i11 = (y1 * source.width + x1) * 4;

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const sr = source.data[i00] * w00 + source.data[i10] * w10 + source.data[i01] * w01 + source.data[i11] * w11;
      const sg = source.data[i00 + 1] * w00 + source.data[i10 + 1] * w10 + source.data[i01 + 1] * w01 + source.data[i11 + 1] * w11;
      const sb = source.data[i00 + 2] * w00 + source.data[i10 + 2] * w10 + source.data[i01 + 2] * w01 + source.data[i11 + 2] * w11;
      const sa = (source.data[i00 + 3] * w00 + source.data[i10 + 3] * w10 + source.data[i01 + 3] * w01 + source.data[i11 + 3] * w11) / 255;

      const dstOff = ((offsetY + dy) * targetSize + (offsetX + dx)) * 4;
      out[dstOff] = Math.round(sr * sa + out[dstOff] * (1 - sa));
      out[dstOff + 1] = Math.round(sg * sa + out[dstOff + 1] * (1 - sa));
      out[dstOff + 2] = Math.round(sb * sa + out[dstOff + 2] * (1 - sa));
      out[dstOff + 3] = 255;
    }
  }

  return { width: targetSize, height: targetSize, data: out };
}

/**
 * Generates a crisp branded geometric emblem PNG when source pixels cannot be natively
 * decoded (e.g. JPEG/WebP uploads where the original image is stored directly as logoUrl).
 */
export function renderBrandedEmblemSquare(
  targetSize: number,
  bgRgb: [number, number, number],
  primaryRgb: [number, number, number],
  paddingFraction: number
): RgbaImage {
  const out = new Uint8Array(targetSize * targetSize * 4);
  const cx = targetSize / 2;
  const cy = targetSize / 2;
  const outerR = targetSize * (0.46 - paddingFraction * 0.5);
  const innerR = outerR * 0.72;
  const ringThickness = Math.max(4, targetSize * 0.055);

  for (let y = 0; y < targetSize; y++) {
    for (let x = 0; x < targetSize; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.hypot(dx, dy);
      const off = (y * targetSize + x) * 4;

      // Subtle background gradient + bold primary emblem ring & inner diamond
      const grad = 0.85 + 0.15 * (1 - y / targetSize);
      let r = Math.min(255, Math.round(bgRgb[0] * grad));
      let g = Math.min(255, Math.round(bgRgb[1] * grad));
      let b = Math.min(255, Math.round(bgRgb[2] * grad));

      const isRing = Math.abs(dist - outerR) <= ringThickness / 2;
      const manhattan = Math.abs(dx) + Math.abs(dy);
      const isDiamond = manhattan <= innerR * 0.85;
      if (isRing || isDiamond) {
        r = primaryRgb[0];
        g = primaryRgb[1];
        b = primaryRgb[2];
      }

      out[off] = r;
      out[off + 1] = g;
      out[off + 2] = b;
      out[off + 3] = 255;
    }
  }

  return { width: targetSize, height: targetSize, data: out };
}

/**
 * Produces standard 192x192, 512x512, and maskable 512x512 PNG icons from a validated
 * company logo buffer using tenant colors for clean padding & Android maskable safe zones.
 */
export function generateTenantIconDerivatives(input: {
  buffer: Buffer;
  backgroundColor?: string | null;
  primaryColor?: string | null;
}): GeneratedIconSet {
  const bgRgb = parseHexRgb(input.backgroundColor, [10, 13, 18]);
  const primaryRgb = parseHexRgb(input.primaryColor, [212, 175, 55]);
  const decoded = decodePngToRgba(input.buffer);

  if (decoded) {
    return {
      icon192: encodeRgbaToPng(renderContainedSquareIcon(decoded, 192, bgRgb, 0.1)),
      icon512: encodeRgbaToPng(renderContainedSquareIcon(decoded, 512, bgRgb, 0.1)),
      maskable512: encodeRgbaToPng(renderContainedSquareIcon(decoded, 512, bgRgb, 0.22)),
      derivedFromSourcePixels: true,
    };
  }

  return {
    icon192: encodeRgbaToPng(renderBrandedEmblemSquare(192, bgRgb, primaryRgb, 0.08)),
    icon512: encodeRgbaToPng(renderBrandedEmblemSquare(512, bgRgb, primaryRgb, 0.08)),
    maskable512: encodeRgbaToPng(renderBrandedEmblemSquare(512, bgRgb, primaryRgb, 0.2)),
    derivedFromSourcePixels: false,
  };
}
