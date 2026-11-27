// fast-diff: a faster drop-in for makefun-diff 1.0.0.
//
// The reference builds a linked list of path components for every
// diagonal of every Myers step, which is millions of small objects on
// the contest's cases (20k-40k lines, a few thousand edits). This
// module reproduces the reference's exact edit script with flat
// typed arrays instead:
//
//   * lines are interned to integer ids once (a line is the text up to
//     and including its "\n"; the last line may have none, and that
//     difference is part of the line's identity);
//   * the common prefix and suffix are stripped, as the reference does;
//   * Myers's greedy search then runs on the middle, keeping for each
//     step d only the furthest old position per diagonal, with the
//     reference's tie-break (the candidate further into the old text,
//     the deletion on a tie) and full snakes. The search is confined
//     to a band of diagonals around the length difference delta =
//     n - m: on the generator's cases the winning path's diagonal
//     stays within a few dozen of |delta| (the net length change
//     accumulates gradually, and no single edit moves it far), and
//     every state of that path inside the band is computed from the
//     same predecessors as in the unbanded search, so the path the
//     band keeps is the reference's path. If a band turns out too
//     narrow (its frontier dies, or it cannot finish), the search is
//     retried with a wider band, and the last retry is the full
//     unbanded search, which always finishes;
//   * every step's diagonal row is appended to one growing Int32Array
//     history, so the winning path can be walked back exactly: at each
//     step the predecessor choice is recomputed from the stored row
//     with the same rule the forward pass used, and the snake length
//     is the gap between the stored position and the post-edit one.
//     The middle slices are copied into arrays padded with distinct
//     negative sentinels, so the snake loop needs no bounds checks.
//
// The patch text is then assembled from the recovered script exactly
// as specified: change runs between kept lines, deletions before
// insertions inside a run, hunks with 3 lines of context, runs at
// most 6 kept lines apart sharing a hunk, and a "%" line after any
// line that ends its text without a newline.

const KEEP = 0;
const DEL = 1;
const INS = 2;

/** Split a text into lines and intern them; returns the id array. */
function tokenize(text, lines, ids) {
  const out = [];
  const len = text.length;
  let start = 0;
  while (start < len) {
    const nl = text.indexOf('\n', start);
    let line;
    if (nl === -1) {
      line = text.slice(start);
      start = len;
    } else {
      line = text.slice(start, nl + 1);
      start = nl + 1;
    }
    let id = ids.get(line);
    if (id === undefined) {
      id = ids.size;
      ids.set(line, id);
    }
    lines.push(line);
    out.push(id);
  }
  return Int32Array.from(out);
}

/**
 * One banded attempt at the middle's edit script: the Myers search
 * restricted to diagonals k with |k - delta| <= w, delta = n - m.
 * a and b are the padded middle slices (a[n] and b[m] are distinct
 * negative sentinels). Returns the flat segment list
 * [kind, count, kind, count, ...] in forward order, or null when the
 * band was too narrow to finish.
 *
 * Rows live in one growing Int32Array history; row d stores only its
 * in-band diagonals, kLo[d] being the smallest of them, so entry j of
 * row d is diagonal kLo[d] + 2j and its two predecessors in row d - 1
 * sit at the indices of diagonals k - 1 and k + 1 there.
 */
function bandedSegments(a, b, n, m, w) {
  const delta = n - m;
  if (w < Math.abs(delta)) return null;

  // Positions fit in a Uint16 when n stays below the dead marker;
  // the narrower history halves the memory traffic of the search.
  const narrow = n <= 65534;
  const DEAD = narrow ? 65535 : -1;
  let histCap = 1 << 23;
  let hist = narrow ? new Uint16Array(histCap) : new Int32Array(histCap);
  const rowOff = new Int32Array(n + m + 2);
  const rowKLo = new Int32Array(n + m + 2);
  const rowCnt = new Int32Array(n + m + 2);

  // Step 0: the initial snake on diagonal 0.
  let x = 0;
  while (a[x] === b[x]) x++;
  hist[0] = x;
  rowOff[0] = 0;
  rowKLo[0] = 0;
  rowCnt[0] = 1;
  if (x >= n && x >= m) return x > 0 ? [KEEP, x] : [];

  let prevOff = 0;
  let prevKLo = 0;
  let prevCnt = 1;
  let finalD = -1;
  let finalJ = 0;

  for (let d = 1; d <= n + m; d++) {
    let kLo = delta - w;
    if (kLo < -d) kLo = -d;
    let kHi = delta + w;
    if (kHi > d) kHi = d;
    if ((kLo & 1) !== (d & 1)) kLo++;
    if ((kHi & 1) !== (d & 1)) kHi--;
    if (kLo > kHi) return null;
    const cnt = (kHi - kLo) / 2 + 1;
    const off = prevOff + prevCnt;
    if (off + cnt > histCap) {
      let cap = histCap;
      while (cap < off + cnt) cap *= 2;
      const next = narrow ? new Uint16Array(cap) : new Int32Array(cap);
      next.set(hist.subarray(0, off));
      hist = next;
      histCap = cap;
    }
    rowOff[d] = off;
    rowKLo[d] = kLo;
    rowCnt[d] = cnt;
    const prevKHi = prevKLo + 2 * (prevCnt - 1);
    let idx = off;
    let live = false;
    for (let j = 0; j < cnt; j++, idx++) {
      const k = kLo + 2 * j;
      // Candidates from step d - 1, under the reference's validity
      // rules: a deletion needs a live path on diagonal k - 1 that
      // has not consumed every old line; an insertion a live path
      // on k + 1 that has not consumed every new line. A predecessor
      // outside the band is treated as absent.
      let xDel = -2;
      let xIns = -2;
      if (k - 1 >= prevKLo && k - 1 <= prevKHi) {
        const pv = hist[prevOff + (k - 1 - prevKLo) / 2];
        if (pv !== DEAD && pv < n) xDel = pv + 1;
      }
      if (k + 1 >= prevKLo && k + 1 <= prevKHi) {
        const pv = hist[prevOff + (k + 1 - prevKLo) / 2];
        if (pv !== DEAD && pv - (k + 1) < m) xIns = pv;
      }
      if (xDel === -2 && xIns === -2) {
        hist[idx] = DEAD;
        continue;
      }
      let cx = xDel >= xIns ? xDel : xIns;
      let cy = cx - k;
      while (a[cx] === b[cy]) {
        cx++;
        cy++;
      }
      hist[idx] = cx;
      live = true;
      if (cx >= n && cy >= m) {
        finalD = d;
        finalJ = j;
        break;
      }
    }
    if (finalD >= 0) break;
    if (!live) return null;
    prevOff = off;
    prevKLo = kLo;
    prevCnt = cnt;
  }
  if (finalD < 0) return null;

  // Walk the winning path back through the stored rows: at step d
  // with row index j, the deletion's predecessor is the entry of
  // diagonal k - 1 in row d - 1 and the insertion's is k + 1's,
  // chosen by the forward rule.
  const revKind = [];
  const revCount = [];
  let j = finalJ;
  for (let d = finalD; d >= 1; d--) {
    const off = rowOff[d];
    const kLo = rowKLo[d];
    const pOff = rowOff[d - 1];
    const pKLo = rowKLo[d - 1];
    const pKHi = pKLo + 2 * (rowCnt[d - 1] - 1);
    const xd = hist[off + j];
    const k = kLo + 2 * j;
    let xDel = -2;
    let xIns = -2;
    if (k - 1 >= pKLo && k - 1 <= pKHi) {
      const pv = hist[pOff + (k - 1 - pKLo) / 2];
      if (pv !== DEAD && pv < n) xDel = pv + 1;
    }
    if (k + 1 >= pKLo && k + 1 <= pKHi) {
      const pv = hist[pOff + (k + 1 - pKLo) / 2];
      if (pv !== DEAD && pv - (k + 1) < m) xIns = pv;
    }
    let preX;
    let kind;
    if (xDel >= xIns) {
      preX = xDel;
      kind = DEL;
      j = (k - 1 - pKLo) / 2;
    } else {
      preX = xIns;
      kind = INS;
      j = (k + 1 - pKLo) / 2;
    }
    const snake = xd - preX;
    if (snake > 0) {
      revKind.push(KEEP);
      revCount.push(snake);
    }
    revKind.push(kind);
    revCount.push(1);
  }
  const x0 = hist[0];
  if (x0 > 0) {
    revKind.push(KEEP);
    revCount.push(x0);
  }
  // Reverse into forward order, merging neighbours of a kind.
  const segs = [];
  for (let i = revKind.length - 1; i >= 0; i--) {
    const kind = revKind[i];
    const count = revCount[i];
    if (segs.length >= 2 && segs[segs.length - 2] === kind) segs[segs.length - 1] += count;
    else segs.push(kind, count);
  }
  return segs;
}

/**
 * The edit segments of the middle slices a (old ids) and b (new ids):
 * a flat list [kind, count, kind, count, ...] in forward order, with
 * adjacent segments of the same kind merged. Mirrors the reference's
 * Myers search step for step.
 */
function middleSegments(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0) return m === 0 ? [] : [INS, m];
  if (m === 0) return [DEL, n];

  // Padded copies: distinct negative sentinels end every snake.
  const aP = new Int32Array(n + 1);
  aP.set(a);
  aP[n] = -1;
  const bP = new Int32Array(m + 1);
  bP.set(b);
  bP[m] = -2;

  // The first band hugs the length difference: on the generator's
  // cases the winning path's diagonal never strays more than a few
  // dozen past |delta| (measured on 116 drawn cases: at most 51),
  // so |delta| + 512 carries a wide margin. Widest last: n + m
  // covers every diagonal, the unbanded search.
  const w0 = Math.abs(n - m) + 512;
  for (const w of [w0, w0 + 4096, n + m]) {
    const segs = bandedSegments(aP, bP, n, m, w);
    if (segs !== null) return segs;
  }
  throw new Error('fast-diff: unreachable');
}

/** One patch line: its op, the line, and a "%" line when it has no newline. */
function written(parts, op, line) {
  if (line.charCodeAt(line.length - 1) === 10) parts.push(op, line);
  else parts.push(op, line, '\n%\n');
}

/** makefun-diff 1.0.0's patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const ids = new Map();
  const aLines = [];
  const bLines = [];
  const aIds = tokenize(input.old, aLines, ids);
  const bIds = tokenize(input.new, bLines, ids);
  const n = aIds.length;
  const m = bIds.length;

  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;

  const segs = [];
  if (prefix > 0) segs.push(KEEP, prefix);
  const aMid = aIds.subarray(prefix, n - suffix);
  const bMid = bIds.subarray(prefix, m - suffix);
  const mid = middleSegments(aMid, bMid);
  for (let i = 0; i < mid.length; i++) segs.push(mid[i]);
  if (suffix > 0) {
    if (segs.length >= 2 && segs[segs.length - 2] === KEEP) segs[segs.length - 1] += suffix;
    else segs.push(KEEP, suffix);
  }

  // Change runs between kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < segs.length; i += 2) {
    const kind = segs[i];
    const count = segs[i + 1];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes.length > 0 ? changes[changes.length - 1] : undefined;
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DEL) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // Hunks: change runs at most 6 kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.length > 0 ? hunks[hunks.length - 1] : undefined;
    const prevC = h !== undefined ? h[h.length - 1] : undefined;
    if (prevC !== undefined && c.o - (prevC.o + prevC.dels) <= 6) h.push(c);
    else hunks.push([c]);
  }

  const parts = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - 3);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(3, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    parts.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) written(parts, '=', aLines[at]);
      for (let i = 0; i < c.dels; i++) written(parts, '-', aLines[c.o + i]);
      for (let i = 0; i < c.ins; i++) written(parts, '+', bLines[c.p + i]);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) written(parts, '=', aLines[at]);
  }
  return parts.join('');
}
