// A faster drop-in for makefun-diff 1.0.0.
//
// run(input) returns exactly the answer makefun-diff 1.0.0 returns for the
// same input: make.fun's own patch of { old, new }, as one JSON string.
// Written from the rule the kit's reference states in its header (lines are
// cut after every "\n"; the common prefix, then the common suffix, are kept;
// between them Myers's greedy search with the deletion tie-break, the snake
// followed as far as it goes; the patch grammar with 3 lines of context and
// hunks merged across at most 6 kept lines).
//
// Speed comes from three changes over the reference, none of which changes
// the answer:
//   1. every line is interned to a small integer id once (one Map per case),
//      so the search compares integers instead of strings;
//   2. the Myers search keeps its V arrays in flat Int32Arrays, one per d,
//      instead of one heap object per path step and a linked list of
//      components; the edit script is rebuilt by walking those arrays back;
//   3. the patch is built from the integer runs, touching the line strings
//      only when a line is actually written out.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/** Run kinds, as small integers. */
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/**
 * A text's lines: the line bodies (each without its "\n"), one integer id
 * per line, and the index of the last line when it ends the text with no
 * newline (-1 when the text ends in one, or has no lines). Two lines share
 * an id exactly when they are the same code units, newline or its absence
 * included: the id is the interned body of the line times two, plus one
 * when the line ends in "\n". The empty text has no lines; "\n" has one,
 * an empty line.
 */
function tokenize(text, intern) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const count = last + (parts[last] !== '' ? 1 : 0);
  const ids = new Int32Array(count);
  for (let i = 0; i < last; i++) {
    const body = parts[i];
    let id = intern.get(body);
    if (id === undefined) {
      id = intern.size;
      intern.set(body, id);
    }
    ids[i] = id * 2 + 1;
  }
  let bare = -1;
  if (parts[last] !== '') {
    const body = parts[last];
    let id = intern.get(body);
    if (id === undefined) {
      id = intern.size;
      intern.set(body, id);
    }
    ids[last] = id * 2;
    bare = last;
  }
  parts.length = count;
  return { parts, ids, bare };
}

/**
 * The edit script of A[a0..a1) into B[b0..b1), as runs [kind, count] in
 * order: Myers's greedy search exactly as the reference runs it, with the
 * deletion tie-break. The V arrays are stored per d (V[d][k] is x + 2, the
 * old lines consumed after the snake on diagonal k, or 0 when the search
 * never reached that diagonal at that d), and the script is rebuilt by
 * walking them back from the first (d, k) that reaches both ends.
 */
function myersRuns(A, a0, a1, B, b0, b1) {
  const n = a1 - a0;
  const m = b1 - b0;
  if (n === 0 && m === 0) return [];
  if (n === 0) return [[INSERT, m]];
  if (m === 0) return [[DELETE, n]];

  // V[d] is an Int32Array of length 2d + 1, index k + d; V[d][k] is x + 2
  // (x the last old line consumed, -1 for none), 0 when the search never
  // reached that diagonal at that d. A fresh Int32Array is already all
  // zeroes, so no fill is needed; only indices of the parity of d are ever
  // read, the rest stay 0.
  const vs = [];
  let v = new Int32Array(1);
  let x = -1;
  let y = -1;
  while (x + 1 < n && y + 1 < m && A[a0 + x + 1] === B[b0 + y + 1]) {
    x++;
    y++;
  }
  v[0] = x + 2;
  vs.push(v);
  let foundD = -1;
  let foundK = 0;
  if (x + 1 >= n && y + 1 >= m) {
    foundD = 0;
  } else {
    const maxD = n + m;
    outer: for (let d = 1; d <= maxD; d++) {
      v = new Int32Array(2 * d + 1);
      vs.push(v);
      const prev = vs[d - 1];
      // For k strictly inside (-d, d) both neighbours were written at d-1;
      // at k = -d the deletion's diagonal was never reached, at k = d the
      // insertion's was not. rm is the deletion's x + 2, ad the insertion's.
      for (let k = -d; k <= d; k += 2) {
        const iRm = k + d - 2;
        const iAd = k + d;
        // The (d-1)-path on diagonal k-1 (a deletion) and on k+1 (an
        // insertion); a move past the end of either text is no candidate.
        const rm = iRm >= 0 ? prev[iRm] : 0;
        const ad = iAd < 2 * d - 1 ? prev[iAd] : 0;
        const canRemove = rm !== 0 && rm - 1 < n;
        const canAdd = ad !== 0 && ad - k - 2 < m;
        if (!canRemove && !canAdd) continue;
        // The candidate further into the old text, and the deletion when
        // both reach one point. rm - 1 is the deletion's x + 1, ad - 2 the
        // insertion's x.
        let kind;
        if (canRemove && (!canAdd || rm - 1 >= ad - 2)) {
          kind = DELETE;
          x = rm - 1;
        } else {
          kind = INSERT;
          x = ad - 2;
        }
        y = x - k;
        // Follow every run of lines equal in both as far as it goes.
        while (x + 1 < n && y + 1 < m && A[a0 + x + 1] === B[b0 + y + 1]) {
          x++;
          y++;
        }
        v[k + d] = x + 2;
        if (x + 1 >= n && y + 1 >= m) {
          foundD = d;
          foundK = k;
          break outer;
        }
      }
    }
  }
  if (foundD < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the V arrays back: at each d, the step into (d, k) was the same
  // choice the forward search made from V[d-1], then a snake of the lines
  // the forward search followed after it.
  const steps = [];
  let k = foundK;
  for (let d = foundD; d >= 1; d--) {
    const vd = vs[d];
    const prev = vs[d - 1];
    const xAfter = vd[k + d] - 2;
    const iRm = k + d - 2;
    const iAd = k + d;
    const rm = iRm >= 0 ? prev[iRm] : 0;
    const ad = iAd < 2 * d - 1 ? prev[iAd] : 0;
    const canRemove = rm !== 0 && rm - 1 < n;
    const canAdd = ad !== 0 && ad - k - 2 < m;
    let kind;
    let xMid;
    if (canRemove && (!canAdd || rm - 1 >= ad - 2)) {
      kind = DELETE;
      xMid = rm - 1;
      k = k - 1;
    } else {
      kind = INSERT;
      xMid = ad - 2;
      k = k + 1;
    }
    steps.push([kind, xAfter - xMid]);
  }
  // The d = 0 snake: the kept lines the search followed before any edit.
  const snake0 = vs[0][0] - 1;

  // Forward order: the first snake, then one edit and one snake per d,
  // merging runs of one kind, exactly as the reference's linked list reads.
  const runs = [];
  const push = (kind, count) => {
    if (count <= 0) return;
    const last = runs.length - 1;
    if (last >= 0 && runs[last][0] === kind) runs[last][1] += count;
    else runs.push([kind, count]);
  };
  push(KEEP, snake0);
  for (let i = steps.length - 1; i >= 0; i--) {
    push(steps[i][0], 1);
    push(KEEP, steps[i][1]);
  }
  return runs;
}

/** A line as the patch writes it: its op, the line body, a newline, and "%" on a line of its own when it had none. Pushed in pieces so no intermediate string is built. */
function written(op, parts, i, bare, out) {
  out.push(op, parts[i], i === bare ? '\n%\n' : '\n');
}

/** make.fun's own patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const intern = new Map();
  const a = tokenize(input.old, intern);
  const b = tokenize(input.new, intern);
  const n = a.ids.length;
  const m = b.ids.length;
  const ai = a.ids;
  const bi = b.ids;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  const pn = n < m ? n : m;
  while (prefix < pn && ai[prefix] === bi[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && ai[n - 1 - suffix] === bi[m - 1 - suffix]) suffix++;

  const runs = [];
  const push = (kind, count) => {
    if (count <= 0) return;
    const last = runs.length - 1;
    if (last >= 0 && runs[last][0] === kind) runs[last][1] += count;
    else runs.push([kind, count]);
  };
  push(KEEP, prefix);
  for (const r of myersRuns(ai, prefix, n - suffix, bi, prefix, m - suffix)) push(r[0], r[1]);
  push(KEEP, suffix);

  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r[0] === KEEP) {
      o += r[1];
      p += r[1];
      continue;
    }
    let c = changes.length > 0 ? changes[changes.length - 1] : undefined;
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r[0] === DELETE) {
      c.dels += r[1];
      o += r[1];
      deleted += r[1];
    } else {
      c.ins += r[1];
      p += r[1];
      inserted += r[1];
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.length > 0 ? hunks[hunks.length - 1] : undefined;
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const al = a.parts;
  const abare = a.bare;
  const bl = b.parts;
  const bbare = b.bare;
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = first.o - CONTEXT > 0 ? first.o - CONTEXT : 0;
    const newStart = first.p - (first.o - oldStart);
    const after = n - (last.o + last.dels) < CONTEXT ? n - (last.o + last.dels) : CONTEXT;
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) written('=', al, at, abare, out);
      for (let i = 0; i < c.dels; i++) written('-', al, c.o + i, abare, out);
      for (let i = 0; i < c.ins; i++) written('+', bl, c.p + i, bbare, out);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) written('=', al, at, abare, out);
  }
  return out.join('');
}
