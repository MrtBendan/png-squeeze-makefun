import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';
import { zlibAsync } from './zopfli/index.js';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(bytes, start = 0, end = bytes.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function decodeInput(png) {
  if (!png.subarray(0, 8).equals(SIG)) throw new Error('bad PNG signature');
  let width = 0, height = 0, depth = 0, colour = -1;
  const idats = [];
  let at = 8;
  while (at < png.length) {
    if (at + 12 > png.length) throw new Error('truncated PNG chunk');
    const len = png.readUInt32BE(at);
    if (at + 12 + len > png.length) throw new Error('truncated PNG data');
    const type = png.toString('ascii', at + 4, at + 8);
    const data = png.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8];
      colour = data[9];
    } else if (type === 'IDAT') idats.push(data);
    else if (type === 'IEND') break;
    at += len + 12;
  }
  if (width !== 1280 || height !== 720 || depth !== 8 || colour !== 6) throw new Error(`unsupported input header ${width}x${height}, depth ${depth}, colour ${colour}`);
  const stride = width * 4;
  const raw = inflateSync(Buffer.concat(idats), { maxOutputLength: height * (stride + 1) + 1 });
  if (raw.length !== height * (stride + 1)) throw new Error('unexpected uncompressed input length');
  const rgba = Buffer.allocUnsafe(width * height * 4);
  for (let y = 0; y < height; y++) {
    const src = y * (stride + 1);
    if (raw[src] !== 0) throw new Error(`input row ${y} is not unfiltered`);
    raw.copy(rgba, y * stride, src + 1, src + 1 + stride);
  }
  return { width, height, rgba };
}

function analyse(rgba) {
  let opaque = true, grey = true, palettePossible = true;
  const counts = new Map();
  for (let p = 0; p < rgba.length; p += 4) {
    const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2], a = rgba[p + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (palettePossible) {
      const key = (r | (g << 8) | (b << 16) | (a << 24)) | 0;
      const old = counts.get(key);
      if (old === undefined) {
        if (counts.size === 256) {
          palettePossible = false;
          counts.clear();
        } else counts.set(key, 1);
      } else counts.set(key, old + 1);
    }
  }
  return { opaque, grey, colours: palettePossible ? [...counts].map(([key, count]) => ({ key, count })) : null };
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * (c.key & 255) + 587 * ((c.key >>> 8) & 255) + 114 * ((c.key >>> 16) & 255);
  const entries = colours.slice().sort((x, y) => {
    const ax = x.key >>> 24, ay = y.key >>> 24;
    const tx = ax === 255 ? 1 : 0, ty = ay === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && ax !== ay) return ax - ay;
    if (order === 'luminance') return lum(x) - lum(y) || (x.key >>> 0) - (y.key >>> 0);
    return y.count - x.count || (x.key >>> 0) - (y.key >>> 0);
  });
  const index = new Map(entries.map((c, i) => [c.key, i]));
  const plte = Buffer.alloc(entries.length * 3);
  let alphaLength = 0;
  const alpha = Buffer.alloc(entries.length);
  for (let i = 0; i < entries.length; i++) {
    const key = entries[i].key;
    plte[i * 3] = key & 255;
    plte[i * 3 + 1] = (key >>> 8) & 255;
    plte[i * 3 + 2] = (key >>> 16) & 255;
    alpha[i] = key >>> 24;
    if (alpha[i] !== 255) alphaLength = i + 1;
  }
  const indices = Buffer.allocUnsafe(rgba.length >>> 2);
  for (let p = 0, q = 0; p < rgba.length; p += 4, q++) {
    const key = (rgba[p] | (rgba[p + 1] << 8) | (rgba[p + 2] << 16) | (rgba[p + 3] << 24)) | 0;
    indices[q] = index.get(key);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns: alphaLength ? alpha.subarray(0, alphaLength) : null };
}

function transparentKey(rgba, grey) {
  let found = false, key = 0;
  for (let p = 0; p < rgba.length; p += 4) {
    const a = rgba[p + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const rgb = grey ? rgba[p] : (rgba[p] | (rgba[p + 1] << 8) | (rgba[p + 2] << 16));
    if (!found) { found = true; key = rgb; }
    else if (rgb !== key) return null;
  }
  if (!found) return null;
  for (let p = 0; p < rgba.length; p += 4) {
    if (rgba[p + 3] !== 255) continue;
    const rgb = grey ? rgba[p] : (rgba[p] | (rgba[p + 1] << 8) | (rgba[p + 2] << 16));
    if (rgb === key) return null;
  }
  return key;
}

function samplesFor(rgba, colourType) {
  if (colourType === 6) return rgba;
  const channels = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = Buffer.allocUnsafe((rgba.length >>> 2) * channels);
  for (let p = 0, q = 0; p < rgba.length; p += 4, q += channels) {
    if (colourType === 0) out[q] = rgba[p];
    else if (colourType === 4) { out[q] = rgba[p]; out[q + 1] = rgba[p + 3]; }
    else { out[q] = rgba[p]; out[q + 1] = rgba[p + 1]; out[q + 2] = rgba[p + 2]; }
  }
  return out;
}

function formsOf(rgba, width, height) {
  const info = analyse(rgba);
  const forms = [];
  if (info.colours !== null) {
    forms.push(paletteForm(rgba, info.colours, 'count'));
    forms.push(paletteForm(rgba, info.colours, 'luminance'));
    if (!info.grey) return forms;
  }
  const key = info.opaque ? null : transparentKey(rgba, info.grey);
  let colourType, trns = null;
  if (info.grey) {
    colourType = info.opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Buffer.from([0, key & 255]);
  } else {
    colourType = info.opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Buffer.from([0, key & 255, 0, (key >>> 8) & 255, 0, (key >>> 16) & 255]);
  }
  const bpp = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 4 ? 2 : 4;
  forms.push({ colourType, bpp, samples: samplesFor(rgba, colourType), plte: null, trns });
  return forms;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function filterRow(type, samples, rowStart, previousStart, stride, bpp, out) {
  out[0] = type;
  for (let i = 0; i < stride; i++) {
    const value = samples[rowStart + i];
    const left = i >= bpp ? samples[rowStart + i - bpp] : 0;
    const up = previousStart >= 0 ? samples[previousStart + i] : 0;
    let predictor = 0;
    if (type === 1) predictor = left;
    else if (type === 2) predictor = up;
    else if (type === 3) predictor = (left + up) >>> 1;
    else if (type === 4) predictor = paeth(left, up, previousStart >= 0 && i >= bpp ? samples[previousStart + i - bpp] : 0);
    out[i + 1] = (value - predictor) & 255;
  }
}

function signedSum(row) {
  let sum = 0;
  for (let i = 1; i < row.length; i++) {
    const v = row[i];
    sum += v < 128 ? v : 256 - v;
  }
  return sum;
}

function distinctPairs(row, seen, stamp) {
  let count = 0;
  for (let i = 2; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; count++; }
  }
  return count;
}

function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = Buffer.allocUnsafe(height * (stride + 1));
  if (typeof choice === 'number') {
    for (let y = 0; y < height; y++) {
      const at = y * (stride + 1);
      filterRow(choice, samples, y * stride, (y - 1) * stride, stride, bpp, raw.subarray(at, at + stride + 1));
    }
    return raw;
  }
  const trials = Array.from({ length: 5 }, () => Buffer.allocUnsafe(stride + 1));
  const seen = choice === 'pairs' ? new Uint32Array(65536) : null;
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride, previousStart = y ? rowStart - stride : -1;
    let bestType = 0, bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, samples, rowStart, previousStart, stride, bpp, trials[t]);
      const cost = choice === 'minsum' ? signedSum(trials[t]) : distinctPairs(trials[t], seen, ++stamp);
      if (cost < bestCost) { bestCost = cost; bestType = t; }
    }
    trials[bestType].copy(raw, y * (stride + 1));
  }
  return raw;
}

function chunk(type, data) {
  const out = Buffer.allocUnsafe(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

function pngOf(width, height, form, compressed) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = form.colourType;
  const chunks = [SIG, chunk('IHDR', ihdr)];
  if (form.plte) chunks.push(chunk('PLTE', form.plte));
  if (form.trns) chunks.push(chunk('tRNS', form.trns));
  chunks.push(chunk('IDAT', compressed), chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

const FILTER_CHOICES = [0, 1, 2, 3, 4, 'minsum'];
const MULTICHANNEL_FILTER_CHOICES = [...FILTER_CHOICES, 'pairs'];
const COMPRESSORS = [
  { level: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, strategy: constants.Z_FILTERED },
  { level: 9, strategy: constants.Z_RLE },
];

async function encode(rgba, width, height) {
  let bestForm = null, bestCompressed = null, bestRaw = null, bestSize = Infinity;
  for (const form of formsOf(rgba, width, height)) {
    const overhead = (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
    for (const choice of (form.colourType === 3 ? FILTER_CHOICES : MULTICHANNEL_FILTER_CHOICES)) {
      const raw = filtered(form.samples, width, height, form.bpp, choice);
      for (const options of COMPRESSORS) {
        const compressed = deflateSync(raw, options);
        const size = compressed.length + overhead;
        if (size < bestSize) { bestSize = size; bestForm = form; bestCompressed = compressed; bestRaw = raw; }
      }
    }
  }
  const tryZopfli = bestForm.bpp === 1 || (bestForm.bpp === 3 && bestSize < 60000);
  if (tryZopfli) {
    const zopfli = Buffer.from(await zlibAsync(bestRaw, { numiterations: 1, blocksplitting: false, blocksplittingmax: 15 }));
    if (zopfli.length < bestCompressed.length) bestCompressed = zopfli;
  }
  return pngOf(width, height, bestForm, bestCompressed);
}

async function main() {
  for (const id of readdirSync(INPUT).sort()) {
    const image = decodeInput(readFileSync(join(INPUT, id, 'image.png')));
    const answer = await encode(image.rgba, image.width, image.height);
    const dir = join(OUTPUT, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'image.png'), answer);
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
