// png-squeeze: a lossless PNG re-encoder for 1280x720 screenshots.
//
// Pipeline per image: decode the stored RGBA input, choose the smallest
// loss-less form (palette / grey / grey+alpha / RGB / RGBA, plus a tRNS key
// when a single fully-transparent colour exists), choose each row's filter
// (fixed, minimum-sum, fewest-pairs and per-row brute force, screened with
// zlib level 6), then compress the filtered bytes with our own lazy-matching
// optimal-cost deflate (iterated dynamic Huffman), falling back to zlib
// level 9 whenever that is smaller. Deterministic: fixed work budgets only,
// no clock, no randomness, no network, no files outside /input /output /bot.
//
// Written from the PNG specification (RFC 2083 filters, RFC 1951 deflate)
// and the competition's own documented screen (palette / colour-type
// reduction, per-row filter choice). No third-party code is shipped.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

// ---------------------------------------------------------------- CRC32 --
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(buf) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < buf.length; i++) {
    a = (a + buf[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ------------------------------------------------------------ PNG chunks --
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  d[10] = 0; // compression
  d[11] = 0; // filter
  d[12] = 0; // interlace
  return d;
}

function pngOf(chunks) {
  let total = 8;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// ------------------------------------------------------------ PNG decode --
// The input contract is a stored colour-type-6 PNG (every row unfiltered),
// but the decoder handles any filter type and any 8-bit colour type 6 input.
function paethPredictor(left, above, upLeft) {
  const p = left + above - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - above);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return above;
  return upLeft;
}

function decodePng(bytes) {
  if (bytes.length < 8 || bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71) {
    throw new Error('not a PNG');
  }
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 0;
  let bitDepth = 0;
  const idat = [];
  while (at + 8 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = v.getUint32(0);
      height = v.getUint32(4);
      bitDepth = data[8];
      colourType = data[9];
      if (bitDepth !== 8 || colourType !== 6) throw new Error('unsupported input PNG (need 8-bit RGBA)');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  let total = 0;
  for (const d of idat) total += d.length;
  const z = new Uint8Array(total);
  let p = 0;
  for (const d of idat) {
    z.set(d, p);
    p += d.length;
  }
  const raw = inflateSync(z);
  const stride = width * 4;
  const rgba = new Uint8Array(width * height * 4);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[rp++];
    const row = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : rgba.subarray((y - 1) * stride, y * stride);
    for (let x = 0; x < stride; x++) {
      const v = raw[rp + x];
      const left = x >= 4 ? row[x - 4] : 0;
      const up = prev ? prev[x] : 0;
      const upLeft = prev && x >= 4 ? prev[x - 4] : 0;
      let pred = 0;
      if (f === 0) pred = 0;
      else if (f === 1) pred = left;
      else if (f === 2) pred = up;
      else if (f === 3) pred = (left + up) >> 1;
      else if (f === 4) pred = paethPredictor(left, up, upLeft);
      else throw new Error('bad filter type ' + f);
      row[x] = (v + pred) & 0xff;
    }
    rp += stride;
  }
  return { width, height, rgba };
}

// --------------------------------------------------------------- Filters --
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let x = 0; x < n; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev ? prev[x] : 0;
    const upLeft = prev && x >= bpp ? prev[x - bpp] : 0;
    let pred = 0;
    if (type === 1) pred = left;
    else if (type === 2) pred = up;
    else if (type === 3) pred = (left + up) >> 1;
    else pred = paethPredictor(left, up, upLeft);
    out[x] = (cur[x] - pred) & 0xff;
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// The zlib setting every choice is screened by.
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

/**
 * Filter `samples` (height rows of width*bpp) by `choice`: a filter type
 * 0..4 for every row, or 'minsum', 'pairs' or 'brute' per row. `raw` is a
 * reusable output buffer of height*(width*bpp+1) bytes.
 */
function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(trial[t], before.length === 0
          ? { level: BRUTE_LEVEL, memLevel: 9 }
          : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// -------------------------------------------------- Image analysis/forms --
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

/** Whether every pixel is opaque, whether every pixel is grey, and the colours when at most 256. */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey or RGB) the image may key by tRNS
 * instead of an alpha channel: every pixel opaque or that exact value at
 * alpha 0, and no opaque pixel of the same value. Null when there is none.
 */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/** A palette's entries in the order a trial writes them: transparent first, then by `order`. */
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

/** The palette form: {plte, trns, indices}. */
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

const FILTERS = Object.freeze({
  palette: Object.freeze([0]),
  paletteByLuminance: Object.freeze([0, 'minsum', 'brute']),
  channels: Object.freeze([0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute']),
});

/** The forms an image can be written in: each {colourType, bpp, samples, plte, trns, filters}. */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS.palette],
      ['luminance', FILTERS.paletteByLuminance],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

/** The bytes a form's PLTE and tRNS chunks take in its file. */
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/**
 * Screen every form and filter choice with zlib level 6 and keep the
 * smallest (form, choice, filtered data). The first on a tie.
 */
function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice,
        spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes };
      } else {
        spare = data;
      }
    }
  }
  return best;
}

/** The PNG of an image of `form` whose IDAT holds the zlib stream `idat`. */
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks.map(([t, d]) => chunk(t, d)));
}

// ------------------------------------------------------- Deflate (RFC 1951)
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenSymOf(len) {
  let lo = 0;
  let hi = LEN_BASE.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return lo; // 0-based: symbol 257 + lo
}

function distSymOf(dist) {
  let lo = 0;
  let hi = DIST_BASE.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// ------------------------------------------------------------ Huffman codes --
/**
 * Optimal code lengths (max `maxBits`) for `freq`. Uses a heap-built tree,
 * then zlib's overflow redistribution when a length exceeds maxBits.
 */
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  // Heap of tree nodes, smallest frequency first. Node arrays grow as the
  // tree is built: leaves 0..syms.length-1, internal nodes after.
  const nf = [];
  const ns = [];
  const nl = [];
  const nr = [];
  for (const s of syms) {
    nf.push(freq[s]);
    ns.push(s);
    nl.push(-1);
    nr.push(-1);
  }
  // Binary heap over node indices, ordered by (freq, node index).
  const heap = [];
  for (let i = 0; i < syms.length; i++) heap.push(i);
  const less = (a, b) => nf[a] < nf[b] || (nf[a] === nf[b] && a < b);
  const heapPush = (v) => {
    heap.push(v);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(heap[i], heap[p])) break;
      const t = heap[i];
      heap[i] = heap[p];
      heap[p] = t;
      i = p;
    }
  };
  const heapPop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === i) break;
        const t = heap[i];
        heap[i] = heap[m];
        heap[m] = t;
        i = m;
      }
    }
    return top;
  };
  // Heapify the initial leaves.
  for (let i = (heap.length >> 1) - 1; i >= 0; i--) {
    let j = i;
    for (;;) {
      const l = j * 2 + 1;
      const r = l + 1;
      let m = j;
      if (l < heap.length && less(heap[l], heap[m])) m = l;
      if (r < heap.length && less(heap[r], heap[m])) m = r;
      if (m === j) break;
      const t = heap[j];
      heap[j] = heap[m];
      heap[m] = t;
      j = m;
    }
  }
  while (heap.length > 1) {
    const a = heapPop();
    const b = heapPop();
    const id = nf.length;
    nf.push(nf[a] + nf[b]);
    ns.push(-1);
    nl.push(a);
    nr.push(b);
    heapPush(id);
  }
  const root = heap[0];
  const depth = new Uint8Array(nf.length);
  const stack = [root];
  while (stack.length > 0) {
    const v = stack.pop();
    if (ns[v] >= 0) {
      lengths[ns[v]] = depth[v];
    } else {
      depth[nl[v]] = depth[v] + 1;
      depth[nr[v]] = depth[v] + 1;
      stack.push(nl[v]);
      stack.push(nr[v]);
    }
  }
  // Length-limit: count lengths, move overflow leaves up the tree (zlib's
  // redistribution). It leaves the Kraft sum slightly above 1 when the
  // tree's over-deep leaves sit deeper than maxBits + 1, so repair the
  // lengths afterwards until the Kraft sum is exactly 1: a deflate decoder
  // rejects an over-subscribed or an incomplete length set.
  const blCount = new Uint32Array(maxBits + 1);
  let overflow = 0;
  for (const s of syms) {
    const l = lengths[s];
    if (l > maxBits) overflow++;
    else blCount[l]++;
  }
  if (overflow > 0) {
    // bl_count[maxBits] must hold the overflowed leaves too.
    blCount[maxBits] += overflow;
    do {
      let bits = maxBits - 1;
      while (blCount[bits] === 0) bits--;
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxBits]--;
      overflow -= 2;
    } while (overflow > 0);
    // Reassign lengths: most frequent symbols get the shortest codes.
    const ordered = [...syms].sort((a, b) => freq[b] - freq[a] || a - b);
    let k = 0;
    for (let bits = 1; bits <= maxBits; bits++) {
      for (let j = 0; j < blCount[bits]; j++) lengths[ordered[k++]] = bits;
    }
  }
  // Exact-Kraft repair, in units of 2^-maxBits (integer arithmetic).
  const SCALE = 1 << maxBits;
  let kraft = 0;
  for (const s of syms) kraft += 1 << (maxBits - lengths[s]);
  // Over-subscribed: lengthen the longest, least frequent codes first.
  while (kraft > SCALE) {
    let pick = -1;
    for (const s of syms) {
      if (lengths[s] >= maxBits) continue;
      if (pick < 0 || lengths[s] > lengths[pick] || (lengths[s] === lengths[pick] && freq[s] < freq[pick])) pick = s;
    }
    if (pick < 0) break; // cannot happen while kraft > SCALE and n <= 2^maxBits
    kraft -= 1 << (maxBits - lengths[pick] - 1);
    lengths[pick]++;
  }
  // Incomplete: shorten the most frequent symbol at the longest length.
  while (kraft < SCALE) {
    let dmax = 0;
    for (const s of syms) if (lengths[s] > dmax) dmax = lengths[s];
    let pick = -1;
    for (const s of syms) {
      if (lengths[s] !== dmax || lengths[s] <= 1) continue;
      if (pick < 0 || freq[s] > freq[pick]) pick = s;
    }
    if (pick < 0) break; // cannot happen while kraft < SCALE with >= 2 symbols
    kraft += 1 << (maxBits - lengths[pick]);
    lengths[pick]--;
  }
  return lengths;
}

/** Canonical Huffman codes from lengths, bit-reversed for LSB-first writing. */
function canonicalCodes(lengths) {
  const maxBits = Math.max(1, ...lengths);
  const blCount = new Uint32Array(maxBits + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Uint32Array(maxBits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l === 0) continue;
    let c = nextCode[l]++;
    // Reverse the code's bits: deflate writes Huffman codes MSB-first into
    // an LSB-first bit stream, so store them reversed.
    let r = 0;
    for (let k = 0; k < l; k++) {
      r = (r << 1) | (c & 1);
      c >>>= 1;
    }
    codes[i] = r;
  }
  return codes;
}

// ---------------------------------------------------------------- Bit writer
class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(Math.max(64, capacity));
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  ensure(extra) {
    if (this.pos + extra + 8 > this.buf.length) {
      const grown = new Uint8Array(Math.max(this.buf.length * 2, this.pos + extra + 1024));
      grown.set(this.buf.subarray(0, this.pos));
      this.buf = grown;
    }
  }
  writeBits(value, count) {
    this.bitBuf |= value << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  writeCode(code, len) {
    this.writeBits(code, len);
  }
  finish() {
    if (this.bitCnt > 0) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
    return this.buf.subarray(0, this.pos);
  }
}

// ------------------------------------------------------- Lazy LZ77 parsing --
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_MATCH = 258;
const MIN_MATCH = 3;
const CHAIN_LIMIT = 128;
const NICE_LENGTH = 258;

function hash3(data, pos) {
  return ((data[pos] << 10) ^ (data[pos + 1] << 5) ^ data[pos + 2]) & HASH_MASK;
}

/**
 * A lazy-matching parse of `data`. Token arrays, all Int32Array of the same
 * length: sym (0..255 literal, 257..285 length symbol, 256 end-of-block),
 * lenExtra (extra bits of the length, -1 for literals), distSym, distExtra.
 * Costs come from `litLens`/`distLens` (bit lengths); a match is taken over
 * a literal plus the next position's match when its cost per byte is lower.
 */
function lazyParse(data, litLens, distLens) {
  const n = data.length;
  const lenCost = new Float64Array(MAX_MATCH + 1);
  for (let l = MIN_MATCH; l <= MAX_MATCH; l++) {
    const s = lenSymOf(l);
    lenCost[l] = litLens[257 + s] + LEN_EXTRA[s];
  }
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const s = distSymOf(d);
    distCost[d] = distLens[s] + DIST_EXTRA[s];
  }
  const litCost = (b) => litLens[b];

  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const insert = (p) => {
    const h = hash3(data, p);
    prev[p] = head[h];
    head[h] = p;
  };
  // Longest match at pos; returns [length, distance]. `chainLimit` bounds
  // the walk; a match reaching the maximum length ends the search early.
  const longestMatch = (pos, chainLimit) => {
    const h = hash3(data, pos);
    let cand = head[h];
    let bestLen = 0;
    let bestDist = 0;
    const maxLen = Math.min(MAX_MATCH, n - pos);
    let steps = 0;
    while (cand >= 0 && steps < chainLimit) {
      steps++;
      const dist = pos - cand;
      if (dist > 32768) break;
      let len = 0;
      while (len < maxLen && data[cand + len] === data[pos + len]) len++;
      if (len >= MIN_MATCH && len > bestLen) {
        bestLen = len;
        bestDist = dist;
        if (len >= maxLen) break;
      }
      cand = prev[cand];
    }
    return [bestLen, bestDist];
  };

  const sym = new Int32Array(n + 1);
  const lenExtra = new Int32Array(n + 1);
  const distSym = new Int32Array(n + 1);
  const distExtra = new Int32Array(n + 1);
  let ntok = 0;
  const emitLiteral = (b) => {
    sym[ntok] = b;
    lenExtra[ntok] = -1;
    ntok++;
  };
  const emitMatch = (len, dist) => {
    const ls = lenSymOf(len);
    const ds = distSymOf(dist);
    sym[ntok] = 257 + ls;
    lenExtra[ntok] = len - LEN_BASE[ls];
    distSym[ntok] = ds;
    distExtra[ntok] = dist - DIST_BASE[ds];
    ntok++;
  };

  let pos = 0;
  let prevLen = 0;
  let prevDist = 0;
  let pending = false; // the byte at pos-1 is held, not yet emitted
  while (pos < n) {
    let curLen = 0;
    let curDist = 0;
    if (pos + MIN_MATCH <= n) {
      const chain = prevLen >= 32 ? CHAIN_LIMIT >> 2 : CHAIN_LIMIT;
      [curLen, curDist] = longestMatch(pos, chain);
      // Every position joins the hash chains, even one with no match: a
      // later position may still match against it as a source.
      insert(pos);
    }
    if (pending && prevLen >= MIN_MATCH) {
      // Option A: emit the held match at pos-1. Option B: a literal at
      // pos-1, then the match at pos. Compare cost per byte covered.
      const costA = lenCost[prevLen] + distCost[prevDist];
      const costB = litCost(data[pos - 1]) + (curLen >= MIN_MATCH
        ? lenCost[curLen] + distCost[curDist]
        : (pos < n ? litCost(data[pos]) : 0));
      const spanA = prevLen;
      const spanB = 1 + (curLen >= MIN_MATCH ? curLen : 1);
      if (costA * spanB <= costB * spanA) {
        const start = pos - 1;
        emitMatch(prevLen, prevDist);
        for (let p = start + 1; p < start + prevLen && p + MIN_MATCH <= n; p++) insert(p);
        pos = start + prevLen;
        prevLen = 0;
        pending = false;
        continue;
      }
    }
    if (pending) emitLiteral(data[pos - 1]);
    // Hold this position (and its match, if any) for the next decision.
    prevLen = curLen;
    prevDist = curDist;
    pending = true;
    pos++;
  }
  if (pending) emitLiteral(data[n - 1]);
  sym[ntok] = 256;
  lenExtra[ntok] = -1;
  ntok++;
  return { sym: sym.subarray(0, ntok), lenExtra: lenExtra.subarray(0, ntok), distSym: distSym.subarray(0, ntok), distExtra: distExtra.subarray(0, ntok) };
}

// -------------------------------------------------------- Emit a deflate --
// Fixed Huffman lengths (RFC 1951 section 3.2.6).
const FIXED_LIT_LENS = (() => {
  const l = new Uint8Array(288);
  for (let i = 0; i < 144; i++) l[i] = 8;
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  for (let i = 280; i < 288; i++) l[i] = 8;
  return l;
})();
const FIXED_DIST_LENS = new Uint8Array(32).fill(5);

function tokenFrequencies(tokens) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (let i = 0; i < tokens.sym.length; i++) {
    const s = tokens.sym[i];
    litFreq[s]++;
    if (s >= 257) distFreq[tokens.distSym[i]]++;
  }
  return { litFreq, distFreq };
}

/** Encode the lit/dist code lengths with the code-length code (16/17/18 RLE). */
function encodeCodeLengths(lens, clCodes, clLens, w) {
  const total = lens.length;
  let i = 0;
  while (i < total) {
    const len = lens[i];
    if (len === 0) {
      let run = 0;
      while (i + run < total && lens[i + run] === 0 && run < 138) run++;
      if (run >= 11) {
        w.writeCode(clCodes[18], clLens[18]);
        w.writeBits(run - 11, 7);
        i += run;
      } else if (run >= 3) {
        w.writeCode(clCodes[17], clLens[17]);
        w.writeBits(run - 3, 3);
        i += run;
      } else {
        for (let k = 0; k < run; k++) w.writeCode(clCodes[0], clLens[0]);
        i += run;
      }
    } else {
      w.writeCode(clCodes[len], clLens[len]);
      i++;
      let run = 0;
      while (i + run < total && lens[i + run] === len && run < 6) run++;
      while (run >= 3) {
        const take = Math.min(run, 6);
        w.writeCode(clCodes[16], clLens[16]);
        w.writeBits(take - 3, 2);
        i += take;
        run -= take;
      }
      while (run > 0) {
        w.writeCode(clCodes[len], clLens[len]);
        i++;
        run--;
      }
    }
  }
}

/** Count the code-length symbols the RLE above would emit, for the CL Huffman. */
function countCodeLengthSymbols(lens) {
  const freq = new Uint32Array(19);
  const total = lens.length;
  let i = 0;
  while (i < total) {
    const len = lens[i];
    if (len === 0) {
      let run = 0;
      while (i + run < total && lens[i + run] === 0 && run < 138) run++;
      if (run >= 11) {
        freq[18]++;
        i += run;
      } else if (run >= 3) {
        freq[17]++;
        i += run;
      } else {
        freq[0] += run;
        i += run;
      }
    } else {
      freq[len]++;
      i++;
      let run = 0;
      while (i + run < total && lens[i + run] === len && run < 6) run++;
      while (run >= 3) {
        const take = Math.min(run, 6);
        freq[16]++;
        i += take;
        run -= take;
      }
      freq[len] += run;
      i += run;
    }
  }
  return freq;
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** Write the token stream with the given Huffman tables into `w`. */
function writeTokens(tokens, litCodes, litLens, distCodes, distLens, w) {
  for (let i = 0; i < tokens.sym.length; i++) {
    const s = tokens.sym[i];
    w.writeCode(litCodes[s], litLens[s]);
    if (s >= 257) {
      w.writeBits(tokens.lenExtra[i], LEN_EXTRA[s - 257]);
      const ds = tokens.distSym[i];
      w.writeCode(distCodes[ds], distLens[ds]);
      w.writeBits(tokens.distExtra[i], DIST_EXTRA[ds]);
    }
  }
}

/** Raw deflate stream (no zlib wrapper) for `tokens` with dynamic Huffman. */
function emitDynamic(tokens, litLens, distLens) {
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(distLens);
  let hlit = 288;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  const allLens = new Uint8Array(hlit + hdist);
  allLens.set(litLens.subarray(0, hlit), 0);
  allLens.set(distLens.subarray(0, hdist), hlit);
  const clFreq = countCodeLengthSymbols(allLens);
  const clLens = huffmanLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLens);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  const w = new BitWriter(tokens.sym.length * 2 + 1024);
  w.writeBits(1, 1); // BFINAL
  w.writeBits(2, 2); // BTYPE dynamic
  w.writeBits(hlit - 257, 5);
  w.writeBits(hdist - 1, 5);
  w.writeBits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) w.writeBits(clLens[CL_ORDER[i]], 3);
  encodeCodeLengths(allLens, clCodes, clLens, w);
  writeTokens(tokens, litCodes, litLens, distCodes, distLens, w);
  return w.finish();
}

/** Raw deflate stream for `tokens` with fixed Huffman codes. */
function emitFixed(tokens) {
  const litCodes = canonicalCodes(FIXED_LIT_LENS);
  const distCodes = canonicalCodes(FIXED_DIST_LENS);
  const w = new BitWriter(tokens.sym.length * 2 + 1024);
  w.writeBits(1, 1); // BFINAL
  w.writeBits(1, 2); // BTYPE fixed
  writeTokens(tokens, litCodes, FIXED_LIT_LENS, distCodes, FIXED_DIST_LENS, w);
  return w.finish();
}

/** Wrap a raw deflate stream in a zlib stream (header 0x78 0x9C + Adler-32). */
function zlibWrap(raw, data) {
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(raw, 2);
  const view = new DataView(out.buffer);
  view.setUint32(2 + raw.length, adler32(data));
  return out;
}

/**
 * Compress `data` with the lazy parser, iterating the Huffman costs:
 * pass 1 parses under fixed costs, later passes under the previous pass's
 * dynamic costs. The smallest of the dynamic/fixed emissions and zlib
 * level 9 wins (a deterministic safety net).
 */
function compressBest(data) {
  const z9 = deflateSync(data, { level: 9, memLevel: 9 });
  let best = z9;
  let litLens = FIXED_LIT_LENS;
  let distLens = FIXED_DIST_LENS;
  for (let pass = 0; pass < 3; pass++) {
    const tokens = lazyParse(data, litLens, distLens);
    const { litFreq, distFreq } = tokenFrequencies(tokens);
    if (distFreq.every((f) => f === 0)) distFreq[0] = 1;
    const newLitLens = huffmanLengths(litFreq, 15);
    const newDistLens = huffmanLengths(distFreq, 15);
    // A code with a single symbol still needs a usable length for 256.
    if (newLitLens[256] === 0) newLitLens[256] = 1;
    const dyn = zlibWrap(emitDynamic(tokens, newLitLens, newDistLens), data);
    if (dyn.length < best.length) best = dyn;
    const fix = zlibWrap(emitFixed(tokens), data);
    if (fix.length < best.length) best = fix;
    litLens = newLitLens;
    distLens = newDistLens;
  }
  return best;
}

// ------------------------------------------------------------------- Main --
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const best = screen(image.rgba, image.width, image.height);
  const compressed = compressBest(best.data);
  const png = pngOfForm(image.width, image.height, best.form, compressed);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
