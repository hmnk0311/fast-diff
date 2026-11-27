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
//     the deletion on a tie), no edge pruning, and full snakes;
//   * every step's diagonal row is appended to one growing Int32Array
//     history, so the winning path can be walked back exactly: at each
//     step the predecessor choice is recomputed from the stored row
//     with the same rule the forward pass used, and the snake length
//     is the gap between the stored position and the post-edit one.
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
 * The edit segments of the middle slices a (old ids) and b (new ids):
 * a flat list [kind, count, kind, count, ...] in forward order, with
 * adjacent segments of the same kind merged. Mirrors the reference's
 * Myers search step for step.
 *
 * The search's rows live in one growing Int32Array history: row d
 * holds d + 1 entries, one per diagonal k = -d, -d + 2, ..., d, at
 * offset d * (d + 1) / 2, each the furthest old position reached on
 * that diagonal or -1 when no live path sits there. Writing the
 * loop over t = (k + d) / 2 makes the two predecessors of the entry
 * at (d, t) simply the previous row's entries t - 1 (the deletion's
 * diagonal) and t (the insertion's), so the inner loop is a handful
 * of flat array accesses and the snake.
 */
function middleSegments(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0) return m === 0 ? [] : [INS, m];
  if (m === 0) return [DEL, n];

  let histCap = 1 << 22;
  let hist = new Int32Array(histCap);

  // Step 0: the initial snake on diagonal 0.
  let x = 0;
  while (x < n && x < m && a[x] === b[x]) x++;
  hist[0] = x;
  let finalD = -1;
  let finalT = 0;
  if (x >= n && x >= m) finalD = 0;

  for (let d = 1; finalD < 0; d++) {
    const offPrev = (d - 1) * d / 2;
    const off = d * (d + 1) / 2;
    if (off + d + 1 > histCap) {
      let cap = histCap;
      while (cap < off + d + 1) cap *= 2;
      const next = new Int32Array(cap);
      next.set(hist.subarray(0, offPrev + d));
      hist = next;
      histCap = cap;
    }
    let idx = off;
    for (let t = 0; t <= d; t++, idx++) {
      const k = 2 * t - d;
      // Candidates from step d - 1, under the reference's validity
      // rules: a deletion needs a live path on diagonal k - 1 that
      // has not consumed every old line; an insertion a live path
      // on k + 1 that has not consumed every new line.
      let xDel = -2;
      let xIns = -2;
      if (t > 0) {
        const pv = hist[offPrev + t - 1];
        if (pv !== -1 && pv < n) xDel = pv + 1;
      }
      if (t < d) {
        const pv = hist[offPrev + t];
        if (pv !== -1 && pv - (k + 1) < m) xIns = pv;
      }
      if (xDel === -2 && xIns === -2) {
        hist[idx] = -1;
        continue;
      }
      let cx = xDel >= xIns ? xDel : xIns;
      let cy = cx - k;
      while (cx < n && cy < m && a[cx] === b[cy]) {
        cx++;
        cy++;
      }
      hist[idx] = cx;
      if (cx >= n && cy >= m) {
        finalD = d;
        finalT = t;
        break;
      }
    }
  }

  if (finalD === 0) return x > 0 ? [KEEP, x] : [];

  // Walk the winning path back through the stored rows: at step d
  // with row index t, the deletion's predecessor is (d - 1, t - 1)
  // and the insertion's is (d - 1, t), chosen by the forward rule.
  const revKind = [];
  const revCount = [];
  let t = finalT;
  for (let d = finalD; d >= 1; d--) {
    const off = d * (d + 1) / 2;
    const offPrev = (d - 1) * d / 2;
    const xd = hist[off + t];
    const k = 2 * t - d;
    let xDel = -2;
    let xIns = -2;
    if (t > 0) {
      const pv = hist[offPrev + t - 1];
      if (pv !== -1 && pv < n) xDel = pv + 1;
    }
    if (t < d) {
      const pv = hist[offPrev + t];
      if (pv !== -1 && pv - (k + 1) < m) xIns = pv;
    }
    let preX;
    let kind;
    if (xDel >= xIns) {
      preX = xDel;
      kind = DEL;
      t = t - 1;
    } else {
      preX = xIns;
      kind = INS;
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
