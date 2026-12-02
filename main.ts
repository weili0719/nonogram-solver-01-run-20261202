// Nonogram solver for make.fun bounty nonogram-solver-01-run-20261202.
// Deterministic: exact line DP + propagation to a fixed point + depth-first
// search over line placements. Node built-ins only; no clock, no randomness,
// no network. Work is budgeted by fixed node counts, never by wall time, so
// two runs on the same set produce byte-identical output.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// Placement counts are capped: anything above this is just "many".
const COUNT_CAP = 512;
const COUNT_LIMIT = COUNT_CAP + 1;
// Branch over a line's placements only when there are few of them.
const BRANCH_BY_PLACEMENT_MAX = 64;
// Branch candidates: the lines with the fewest unknown cells.
const BRANCH_CANDIDATES = 8;
// Shared node budget across the whole set. Kept well below the level the
// prototype could spend: the grader's sandbox runs slower than this machine,
// and a run must stay far inside the 60 s wall. The 40-50 tier can burn its
// whole cap without solving (the practice i005 fails even at 20,000 nodes),
// while a solvable puzzle of that tier needs only ~700 nodes here, so the
// per-puzzle caps below leave that headroom and the global budget leaves
// room for the large puzzles' share without letting them eat the wall.
const GLOBAL_NODE_BUDGET = 2900;

// ---------------------------------------------------------------------------
// Line analysis
//
// A line is an array of cells (UNKNOWN / FILLED / EMPTY) of length n with a
// clue of k blocks. Two tables decide everything:
//
//   pref[j][i]  first j blocks fit in cells [0, i), with every cell after the
//               last block inside [0, i) not filled.
//   suff[j][i]  blocks j..k-1 fit in cells [i, n).
//
// A block placed at [s, s+L) needs its gap cells (s-1 and s+L, when they
// exist) to be not filled, its own cells to be not known-empty, and the
// blocks before/after to fit beyond those gaps. Both tables are built with
// range updates, so each costs O(k*n): for a fixed block start s, every
// prefix end i that works forms one contiguous interval.
//
// From the tables: a cell can be filled iff some block can cover it in a
// placement consistent on both sides; a cell can be empty iff some split
// point j has pref[j][x] and suff[j][x+1]. A cell that cannot be empty is
// forced filled, one that cannot be filled is forced empty.
// ---------------------------------------------------------------------------

function makeLineKit(nMax, kMax) {
  const cells = (kMax + 1) * (nMax + 1);
  return {
    nMax,
    kMax,
    pref: new Uint8Array(cells),
    suff: new Uint8Array(cells),
    cnt: new Int32Array(cells),
    pf: new Int32Array(nMax + 1),
    pe: new Int32Array(nMax + 1),
    nextF: new Int32Array(nMax + 1),
    prevF: new Int32Array(nMax + 1),
    diff: new Int32Array(nMax + 2),
    line: new Int8Array(nMax),
    canFill: new Uint8Array(nMax),
    placeVals: new Int8Array(nMax),
    fIdx: new Int32Array(nMax),
    fVal: new Int8Array(nMax),
  };
}

// Analyse one line. Returns { ok, count, nChg }; forced changes land in
// kit.fIdx[0..nChg) / kit.fVal[0..nChg). `count` is the number of consistent
// placements, capped at COUNT_LIMIT (only computed when wantCount is true).
// Forced cells are only computed when wantForced is true: branch selection
// needs the count alone, and placement enumeration needs the tables alone.
// The pref/suff tables for this line stay in the kit afterwards, so a caller
// may enumerate placements immediately after this call on the same line.
function analyzeLine(kit, cells, n, blk, wantCount, wantForced = true) {
  const k = blk.length;
  const S = n + 1;
  const { pref, suff, cnt, pf, pe, nextF, prevF, diff } = kit;

  pf[0] = 0;
  pe[0] = 0;
  for (let i = 0; i < n; i++) {
    pf[i + 1] = pf[i] + (cells[i] === FILLED ? 1 : 0);
    pe[i + 1] = pe[i] + (cells[i] === EMPTY ? 1 : 0);
  }
  // First filled cell at or after i (n when there is none), and last filled
  // cell strictly before i (-1 when there is none).
  nextF[n] = n;
  for (let i = n - 1; i >= 0; i--) nextF[i] = cells[i] === FILLED ? i : nextF[i + 1];
  prevF[0] = -1;
  for (let i = 1; i <= n; i++) prevF[i] = cells[i - 1] === FILLED ? i - 1 : prevF[i - 1];

  // A fully known line is checked by direct run-length comparison, not DP.
  if (pf[n] + pe[n] === n) {
    let run = 0;
    let seen = 0;
    let ok = true;
    for (let i = 0; i < n; i++) {
      if (cells[i] === FILLED) {
        run++;
      } else if (run > 0) {
        if (seen >= k || blk[seen] !== run) ok = false;
        seen++;
        run = 0;
      }
    }
    if (run > 0) {
      if (seen >= k || blk[seen] !== run) ok = false;
      seen++;
    }
    if (seen !== k) ok = false;
    return { ok, count: ok ? 1 : 0, nChg: 0 };
  }

  // pref[0][i]: no block placed yet, so no filled cell may sit in [0, i).
  for (let i = 0; i <= n; i++) pref[i] = pf[i] === 0 ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const L = blk[j - 1];
    diff.fill(0, 0, n + 2);
    for (let s = 0; s + L <= n; s++) {
      if (pe[s + L] - pe[s] !== 0) continue; // block must not cover known-empty
      if (s > 0 && cells[s - 1] === FILLED) continue; // gap before the block
      if (!pref[(j - 1) * S + (s > 0 ? s - 1 : 0)]) continue; // blocks before fit
      const f = nextF[s + L]; // first filled at/after the block's end
      diff[s + L]++;
      diff[f + 1]--;
    }
    let acc = 0;
    for (let i = 0; i <= n; i++) {
      acc += diff[i];
      pref[j * S + i] = acc > 0 ? 1 : 0;
    }
  }
  if (!pref[k * S + n]) return { ok: false, count: 0, nChg: 0 };

  // suff[k][i]: no blocks left, so no filled cell may sit in [i, n).
  for (let i = 0; i <= n; i++) suff[k * S + i] = pf[n] - pf[i] === 0 ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const L = blk[j];
    diff.fill(0, 0, n + 2);
    for (let s = 0; s + L <= n; s++) {
      if (pe[s + L] - pe[s] !== 0) continue;
      if (s + L < n && cells[s + L] === FILLED) continue; // gap after the block
      if (!suff[(j + 1) * S + Math.min(s + L + 1, n)]) continue; // blocks after fit
      const lo = prevF[s] + 1; // earliest i with no filled cell in [i, s)
      diff[lo]++;
      diff[s + 1]--;
    }
    let acc = 0;
    for (let i = 0; i <= n; i++) {
      acc += diff[i];
      suff[j * S + i] = acc > 0 ? 1 : 0;
    }
  }

  // Forced cells, when the caller needs them: which cells can be filled is
  // the union of every block placement consistent on both sides; a cell that
  // can be empty in no placement is forced filled, and one that can be
  // filled in no placement is forced empty.
  let nChg = 0;
  if (wantForced) {
    const canFill = kit.canFill;
    diff.fill(0, 0, n + 1);
    for (let j = 0; j < k; j++) {
      const L = blk[j];
      for (let s = 0; s + L <= n; s++) {
        if (pe[s + L] - pe[s] !== 0) continue;
        if (s > 0 && cells[s - 1] === FILLED) continue;
        if (!pref[j * S + (s > 0 ? s - 1 : 0)]) continue;
        if (s + L < n && cells[s + L] === FILLED) continue;
        if (!suff[(j + 1) * S + Math.min(s + L + 1, n)]) continue;
        diff[s]++;
        diff[s + L]--;
      }
    }
    {
      let acc = 0;
      for (let x = 0; x < n; x++) {
        acc += diff[x];
        canFill[x] = acc > 0 ? 1 : 0;
      }
    }
    for (let x = 0; x < n; x++) {
      if (cells[x] !== UNKNOWN) continue;
      let canEmpty = cells[x] !== FILLED;
      if (canEmpty) {
        canEmpty = false;
        for (let j = 0; j <= k; j++) {
          if (pref[j * S + x] && suff[j * S + x + 1]) {
            canEmpty = true;
            break;
          }
        }
      }
      if (!canEmpty) {
        kit.fIdx[nChg] = x;
        kit.fVal[nChg] = FILLED;
        nChg++;
      } else if (!canFill[x]) {
        kit.fIdx[nChg] = x;
        kit.fVal[nChg] = EMPTY;
        nChg++;
      }
    }
  }

  let count = 0;
  if (wantCount) {
    // Count placements, capped at COUNT_LIMIT. The range-add keeps a running
    // total that is never capped mid-row (it stays small: at most (n+1) terms
    // of at most COUNT_LIMIT each); only the stored value is capped, which
    // preserves min(true count, COUNT_LIMIT) exactly because every term is
    // non-negative and each stored prefix count is already capped.
    for (let i = 0; i <= n; i++) cnt[i] = pf[i] === 0 ? 1 : 0;
    for (let j = 1; j <= k; j++) {
      const L = blk[j - 1];
      diff.fill(0, 0, n + 2);
      for (let s = 0; s + L <= n; s++) {
        if (pe[s + L] - pe[s] !== 0) continue;
        if (s > 0 && cells[s - 1] === FILLED) continue;
        const v = cnt[(j - 1) * S + (s > 0 ? s - 1 : 0)];
        if (!v) continue;
        const f = nextF[s + L];
        diff[s + L] += v;
        diff[f + 1] -= v;
      }
      let acc = 0;
      for (let i = 0; i <= n; i++) {
        acc += diff[i];
        cnt[j * S + i] = acc > COUNT_CAP ? COUNT_LIMIT : acc;
      }
    }
    count = cnt[k * S + n];
  }
  return { ok: true, count, nChg };
}

// Enumerate every consistent placement of a line, as arrays of block starts.
// Must be called right after analyzeLine on the same line (it reads that
// call's suff table and filled-prefix counts). Starts ascend, so the order is
// deterministic.
function enumeratePlacements(kit, cells, n, blk) {
  const k = blk.length;
  // A fully known line has no DP tables (analyzeLine verifies it directly),
  // so answer from its run lengths instead.
  let unknown = 0;
  for (let i = 0; i < n; i++) if (cells[i] === UNKNOWN) unknown++;
  if (unknown === 0) {
    const starts = [];
    let run = 0;
    let seen = 0;
    let pos = 0;
    for (let i = 0; i < n; i++) {
      if (cells[i] === FILLED) {
        if (run === 0) pos = i;
        run++;
      } else if (run > 0) {
        if (seen >= k || blk[seen] !== run) return [];
        starts.push(pos);
        seen++;
        run = 0;
      }
    }
    if (run > 0) {
      if (seen >= k || blk[seen] !== run) return [];
      starts.push(pos);
      seen++;
    }
    return seen === k ? [starts] : [];
  }
  const S = n + 1;
  const { suff, pf, pe } = kit;
  const span = new Int32Array(k + 1); // minimal span of blocks j..k-1
  for (let j = k - 1; j >= 0; j--) {
    span[j] = span[j + 1] + blk[j] + (j + 1 < k ? 1 : 0);
  }
  const starts = new Int32Array(k);
  const out = [];
  const rec = (j, prevEnd) => {
    if (j === k) {
      if (pf[n] - pf[prevEnd] === 0) out.push(Array.from(starts));
      return;
    }
    const L = blk[j];
    const lo = j === 0 ? 0 : prevEnd + 1;
    const hi = n - span[j];
    for (let s = lo; s <= hi; s++) {
      if (pf[s] - pf[prevEnd] !== 0) continue; // gap region must hold no filled cell
      if (pe[s + L] - pe[s] !== 0) continue; // block must not cover known-empty
      if (!suff[(j + 1) * S + Math.min(s + L + 1, n)]) continue; // rest must fit
      starts[j] = s;
      rec(j + 1, s + L);
    }
  };
  rec(0, 0);
  return out;
}

// ---------------------------------------------------------------------------
// Propagation
// ---------------------------------------------------------------------------

// Solve dirty lines until no line changes any cell. Returns false on a
// contradiction (a line with no consistent placement). `seedRows` /
// `seedCols` are the lines to start from; every newly fixed cell enqueues
// the line crossing it.
function propagate(g, ctx, seedRows, seedCols) {
  const { W, H, rowClues, colClues, kit } = ctx;
  const qR = [];
  const qC = [];
  const inR = new Uint8Array(H);
  const inC = new Uint8Array(W);
  const enqR = (r) => {
    if (!inR[r]) {
      inR[r] = 1;
      qR.push(r);
    }
  };
  const enqC = (c) => {
    if (!inC[c]) {
      inC[c] = 1;
      qC.push(c);
    }
  };
  for (const r of seedRows) enqR(r);
  for (const c of seedCols) enqC(c);
  let hr = 0;
  let hc = 0;
  while (hr < qR.length || hc < qC.length) {
    while (hr < qR.length) {
      const r = qR[hr++];
      inR[r] = 0;
      for (let c = 0; c < W; c++) kit.line[c] = g[r * W + c];
      const res = analyzeLine(kit, kit.line, W, rowClues[r], false);
      if (!res.ok) return false;
      for (let t = 0; t < res.nChg; t++) {
        const c = kit.fIdx[t];
        g[r * W + c] = kit.fVal[t];
        enqC(c);
      }
    }
    while (hc < qC.length) {
      const c = qC[hc++];
      inC[c] = 0;
      for (let r = 0; r < H; r++) kit.line[r] = g[r * W + c];
      const res = analyzeLine(kit, kit.line, H, colClues[c], false);
      if (!res.ok) return false;
      for (let t = 0; t < res.nChg; t++) {
        const r = kit.fIdx[t];
        g[r * W + c] = kit.fVal[t];
        enqR(r);
      }
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Depth-first search
// ---------------------------------------------------------------------------

function firstUnknown(g) {
  for (let i = 0; i < g.length; i++) if (g[i] === UNKNOWN) return i;
  return -1;
}

// Pick the branch line: among the 8 lines with the fewest unknown cells,
// the one with the fewest consistent placements.
function chooseBranch(g, ctx) {
  const { W, H, rowClues, colClues, kit } = ctx;
  const cands = [];
  for (let r = 0; r < H; r++) {
    let u = 0;
    for (let c = 0; c < W; c++) if (g[r * W + c] === UNKNOWN) u++;
    if (u > 0) cands.push({ isRow: true, idx: r, unknowns: u });
  }
  for (let c = 0; c < W; c++) {
    let u = 0;
    for (let r = 0; r < H; r++) if (g[r * W + c] === UNKNOWN) u++;
    if (u > 0) cands.push({ isRow: false, idx: c, unknowns: u });
  }
  if (cands.length === 0) return null;
  cands.sort((a, b) => a.unknowns - b.unknowns || (a.isRow === b.isRow ? 0 : a.isRow ? -1 : 1) || a.idx - b.idx);
  const short = cands.slice(0, BRANCH_CANDIDATES);
  let best = null;
  for (const cand of short) {
    const n = cand.isRow ? W : H;
    const blk = cand.isRow ? rowClues[cand.idx] : colClues[cand.idx];
    if (cand.isRow) {
      for (let c = 0; c < W; c++) kit.line[c] = g[cand.idx * W + c];
    } else {
      for (let r = 0; r < H; r++) kit.line[r] = g[r * W + cand.idx];
    }
    const res = analyzeLine(kit, kit.line, n, blk, true, false);
    const count = res.ok ? res.count : 0;
    if (best === null || count < best.count) best = { ...cand, count };
  }
  // Leave the kit's tables on the chosen line, so the caller can enumerate
  // its placements without analysing it again.
  if (best !== null) {
    const n = best.isRow ? W : H;
    const blk = best.isRow ? rowClues[best.idx] : colClues[best.idx];
    if (best.isRow) {
      for (let c = 0; c < W; c++) kit.line[c] = g[best.idx * W + c];
    } else {
      for (let r = 0; r < H; r++) kit.line[r] = g[r * W + best.idx];
    }
    analyzeLine(kit, kit.line, n, blk, false, false);
  }
  return best;
}

// Apply one branch option to a grid copy; returns the changed cells so the
// caller can seed propagation with the lines crossing them.
function applyBranch(g2, ctx, choice, option) {
  const { W, H, rowClues, colClues } = ctx;
  const changed = [];
  if (option.placement) {
    const n = choice.isRow ? W : H;
    const blk = choice.isRow ? rowClues[choice.idx] : colClues[choice.idx];
    const vals = ctx.kit.placeVals;
    vals.fill(EMPTY, 0, n);
    for (let j = 0; j < blk.length; j++) {
      for (let x = option.placement[j]; x < option.placement[j] + blk[j]; x++) vals[x] = FILLED;
    }
    if (choice.isRow) {
      for (let c = 0; c < W; c++) {
        if (g2[choice.idx * W + c] === UNKNOWN) {
          g2[choice.idx * W + c] = vals[c];
          changed.push([choice.idx, c]);
        }
      }
    } else {
      for (let r = 0; r < H; r++) {
        if (g2[r * W + choice.idx] === UNKNOWN) {
          g2[r * W + choice.idx] = vals[r];
          changed.push([r, choice.idx]);
        }
      }
    }
  } else {
    const [r, c] = option.cell;
    g2[r * W + c] = option.value;
    changed.push([r, c]);
  }
  return changed;
}

function search(g, ctx) {
  if (ctx.nodes >= ctx.nodeCap || ctx.global.n >= GLOBAL_NODE_BUDGET) return null;
  ctx.nodes++;
  ctx.global.n++;
  if (firstUnknown(g) < 0) return g;
  const choice = chooseBranch(g, ctx);
  if (choice === null) return null;

  // Build the branch options: whole-line placements when there are few,
  // otherwise a single unknown cell, filled first then empty.
  const options = [];
  if (choice.count <= BRANCH_BY_PLACEMENT_MAX && choice.count > 0) {
    // The kit's tables are still on the chosen line from chooseBranch.
    const { kit } = ctx;
    const n = choice.isRow ? ctx.W : ctx.H;
    const blk = choice.isRow ? ctx.rowClues[choice.idx] : ctx.colClues[choice.idx];
    if (choice.isRow) {
      for (let c = 0; c < ctx.W; c++) kit.line[c] = g[choice.idx * ctx.W + c];
    } else {
      for (let r = 0; r < ctx.H; r++) kit.line[r] = g[r * ctx.W + choice.idx];
    }
    for (const p of enumeratePlacements(kit, kit.line, n, blk)) {
      options.push({ placement: p });
    }
  } else {
    const { W } = ctx;
    let cell = null;
    if (choice.isRow) {
      for (let c = 0; c < W && cell === null; c++) {
        if (g[choice.idx * W + c] === UNKNOWN) cell = [choice.idx, c];
      }
    } else {
      for (let r = 0; r < ctx.H && cell === null; r++) {
        if (g[r * W + choice.idx] === UNKNOWN) cell = [r, choice.idx];
      }
    }
    if (cell === null) return null;
    options.push({ cell, value: FILLED }, { cell, value: EMPTY });
  }

  for (const option of options) {
    const g2 = g.slice();
    const changed = applyBranch(g2, ctx, choice, option);
    // The parent grid is already at a fixed point, so only the lines
    // crossed by the branch's newly fixed cells can change. The crossed
    // coordinates are distinct by construction: a row placement changes
    // one cell per column, a column placement one per row, and a cell
    // branch changes a single cell, so no de-duplication is needed.
    const seedR = [];
    const seedC = [];
    for (const [r, c] of changed) {
      if (option.placement) {
        if (choice.isRow) seedC.push(c);
        else seedR.push(r);
      } else {
        seedR.push(r);
        seedC.push(c);
      }
    }
    if (!propagate(g2, ctx, seedR, seedC)) continue;
    const solved = search(g2, ctx);
    if (solved) return solved;
    if (ctx.nodes >= ctx.nodeCap || ctx.global.n >= GLOBAL_NODE_BUDGET) return null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

function parseClue(text) {
  const t = text.trim();
  if (t === '' || t === '0') return [];
  return t.split(/\s+/).map(Number);
}

function parsePuzzle(text) {
  const lines = text.split('\n');
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  const [W, H] = lines[0].trim().split(/\s+/).map(Number);
  const rowClues = [];
  for (let r = 0; r < H; r++) rowClues.push(parseClue(lines[1 + r] ?? '0'));
  const colClues = [];
  for (let c = 0; c < W; c++) colClues.push(parseClue(lines[1 + H + c] ?? '0'));
  return { W, H, rowClues, colClues };
}

function nodeCapFor(side) {
  if (side <= 30) return 2000;
  // The 40-50 tier is a lottery: one practice puzzle solves in ~700 nodes,
  // the other fails even at 20,000. 1,500 keeps the solvable kind in reach
  // while bounding the hopeless kind's share of the wall.
  if (side <= 50) return 1500;
  // The 60-70 tier needs far more search than the wall allows, and its
  // nodes get more expensive as the grid fills in, so cap it low.
  return 500;
}

function solvePuzzle(p, kit, global) {
  const { W, H } = p;
  const side = Math.max(W, H);
  const ctx = {
    W,
    H,
    rowClues: p.rowClues,
    colClues: p.colClues,
    kit,
    nodes: 0,
    nodeCap: nodeCapFor(side),
    global,
  };
  const g = new Int8Array(W * H); // all UNKNOWN
  const allRows = Array.from({ length: H }, (_, r) => r);
  const allCols = Array.from({ length: W }, (_, c) => c);
  if (!propagate(g, ctx, allRows, allCols)) return { grid: g, nodes: ctx.nodes, solved: false };
  const solved = search(g, ctx);
  if (solved) return { grid: solved, nodes: ctx.nodes, solved: true };
  return { grid: g, nodes: ctx.nodes, solved: false };
}

function main() {
  const ids = readdirSync(IN_DIR).sort();
  const puzzles = [];
  for (const id of ids) {
    let text;
    try {
      text = readFileSync(join(IN_DIR, id, 'puzzle.txt'), 'utf8');
    } catch {
      continue;
    }
    puzzles.push({ id, ...parsePuzzle(text) });
  }
  // Smallest first, so cheap wins are banked before the shared node budget
  // is spent on the large puzzles.
  const order = [...puzzles].sort(
    (a, b) => Math.max(a.W, a.H) - Math.max(b.W, b.H) || a.W * a.H - b.W * b.H || (a.id < b.id ? -1 : 1),
  );
  let nMax = 0;
  let kMax = 0;
  for (const p of puzzles) {
    nMax = Math.max(nMax, p.W, p.H);
    for (const clues of [...p.rowClues, ...p.colClues]) kMax = Math.max(kMax, clues.length);
  }
  const kit = makeLineKit(nMax, kMax);
  const global = { n: 0 };
  const results = new Map();
  for (const p of order) {
    results.set(p.id, solvePuzzle(p, kit, global));
  }
  for (const p of puzzles) {
    const { grid } = results.get(p.id);
    const rows = [];
    for (let r = 0; r < p.H; r++) {
      let line = '';
      for (let c = 0; c < p.W; c++) line += grid[r * p.W + c] === FILLED ? '#' : '.';
      rows.push(line);
    }
    mkdirSync(join(OUT_DIR, p.id), { recursive: true });
    writeFileSync(join(OUT_DIR, p.id, 'solution.txt'), rows.join('\n') + '\n');
  }
}

main();
