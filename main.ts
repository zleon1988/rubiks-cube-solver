// Rubik's cube solver — a two-phase (Kociemba) solver written from scratch.
//
// Reads /input/<id>/cube.txt (54-character Kociemba facelet strings, faces
// U R F D L B) and writes /output/<id>/solution.txt for every instance.
// MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override /input and /output.
//
// Fully deterministic: the search is budgeted by node count, never by the wall
// clock. No randomness, no clock reads, no environment reads other than the
// two input/output directory overrides above.
//
// Method: cubie-level cube model; phase 1 reaches the subgroup
// <U,D,R2,L2,F2,B2> (edges oriented, corners oriented, UD-slice edges in the
// slice); phase 2 solves inside that subgroup. Coordinates, move tables and
// pruning tables are all built at startup from the definitions below.
// The search tries total lengths 18, 19, 20, ... to find a first solution,
// then tries to shorten it, all inside a fixed per-cube node budget. Within
// one total length, phase 1 is searched by iterative deepening on its own
// depth, so shallow subgroup states (which leave phase 2 the most room) are
// tried before deep ones.

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ------------------------------------------------------------------ moves
const FACES = 'URFDLB';
const OPP = [3, 4, 5, 0, 1, 2]; // opposite face of U R F D L B
const MOVE_NAMES: string[] = [];
for (let f = 0; f < 6; f++) {
  MOVE_NAMES.push(FACES[f]);
  MOVE_NAMES.push(FACES[f] + '2');
  MOVE_NAMES.push(FACES[f] + "'");
}

// Basic clockwise quarter turns, faces U R F D L B. A move is applied to a
// cube by: new cp[to] = old cp[CP[face][to]],
// new co[to] = (old co[CP[face][to]] + CO[face][to]) % 3, and likewise for
// edges with EP / EO. Move number m = face * 3 + power (0 quarter, 1 half,
// 2 counter-quarter); a half turn applies the quarter turn twice.
const CP: number[][] = [
  [3, 0, 1, 2, 4, 5, 6, 7],
  [4, 1, 2, 0, 7, 5, 6, 3],
  [1, 5, 2, 3, 0, 4, 6, 7],
  [0, 1, 2, 3, 5, 6, 7, 4],
  [0, 2, 6, 3, 4, 1, 5, 7],
  [0, 1, 3, 7, 4, 5, 2, 6],
];
const CO: number[][] = [
  [0, 0, 0, 0, 0, 0, 0, 0],
  [2, 0, 0, 1, 1, 0, 0, 2],
  [1, 2, 0, 0, 2, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 0, 0, 2, 1, 0],
  [0, 0, 1, 2, 0, 0, 2, 1],
];
const EP: number[][] = [
  [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11],
  [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0],
  [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11],
  [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11],
  [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11],
  [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7],
];
const EO: number[][] = [
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1],
];

// The 18 composed moves (face * 3 + power), built by repeating the quarter
// turn. M_CP[m] etc. are the cubie tables of the whole move.
const M_CP: number[][] = [];
const M_CO: number[][] = [];
const M_EP: number[][] = [];
const M_EO: number[][] = [];
for (let m = 0; m < 18; m++) {
  const face = (m / 3) | 0;
  const power = m % 3;
  let cp = [0, 1, 2, 3, 4, 5, 6, 7];
  let co = [0, 0, 0, 0, 0, 0, 0, 0];
  let ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
  let eo = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let k = 0; k <= power; k++) {
    const ncp = new Array(8);
    const nco = new Array(8);
    const nep = new Array(12);
    const neo = new Array(12);
    for (let to = 0; to < 8; to++) {
      const from = CP[face][to];
      ncp[to] = cp[from];
      nco[to] = (co[from] + CO[face][to]) % 3;
    }
    for (let to = 0; to < 12; to++) {
      const from = EP[face][to];
      nep[to] = ep[from];
      neo[to] = (eo[from] + EO[face][to]) % 2;
    }
    cp = ncp;
    co = nco;
    ep = nep;
    eo = neo;
  }
  M_CP.push(cp);
  M_CO.push(co);
  M_EP.push(ep);
  M_EO.push(eo);
}

// ------------------------------------------------------------- facelets
// Corner positions URF UFL ULB UBR DFR DLF DBL DRB; edge positions UR UF UL
// UB DR DF DL DB FR FL BL BR. Facelet indices: face * 9 + position, faces in
// U R F D L B order, read row by row as seen from outside with U up.
const CORNER_FACELET: number[][] = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET: number[][] = [
  [5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25],
  [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

type CubeState = { cp: number[]; co: number[]; ep: number[]; eo: number[] };

function fromFacelets(s: string): CubeState | null {
  if (!/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  const seenC = new Set<number>();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const c1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const c2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex(
      (cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === c1 && cc[2] === c2,
    );
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    cp[i] = j;
    co[i] = ori;
  }
  const seenE = new Set<number>();
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) {
      j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a);
      o = 1;
    }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    ep[i] = j;
    eo[i] = o;
  }
  const cube: CubeState = { cp, co, ep, eo };
  if (toFacelets(cube) !== s) return null;
  return cube;
}

function toFacelets(c: CubeState): string {
  const out = new Array(54);
  for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
  for (let i = 0; i < 8; i++) {
    for (let n = 0; n < 3; n++) {
      out[CORNER_FACELET[i][(n + c.co[i]) % 3]] = CORNER_COLOR[c.cp[i]][n];
    }
  }
  for (let i = 0; i < 12; i++) {
    for (let n = 0; n < 2; n++) {
      out[EDGE_FACELET[i][(n + c.eo[i]) % 2]] = EDGE_COLOR[c.ep[i]][n];
    }
  }
  return out.join('');
}

function applyMove(c: CubeState, m: number): void {
  const mcp = M_CP[m];
  const mco = M_CO[m];
  const mep = M_EP[m];
  const meo = M_EO[m];
  const ncp = new Array(8);
  const nco = new Array(8);
  const nep = new Array(12);
  const neo = new Array(12);
  for (let to = 0; to < 8; to++) {
    const from = mcp[to];
    ncp[to] = c.cp[from];
    nco[to] = (c.co[from] + mco[to]) % 3;
  }
  for (let to = 0; to < 12; to++) {
    const from = mep[to];
    nep[to] = c.ep[from];
    neo[to] = (c.eo[from] + meo[to]) % 2;
  }
  c.cp = ncp;
  c.co = nco;
  c.ep = nep;
  c.eo = neo;
}

function isSolved(c: CubeState): boolean {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

// ------------------------------------------------------------ coordinates
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const CNK: number[][] = [];
for (let n = 0; n <= 12; n++) {
  CNK.push([]);
  for (let k = 0; k <= 12; k++) {
    CNK[n][k] = k > n ? 0 : k === 0 || k === n ? 1 : CNK[n - 1][k - 1] + CNK[n - 1][k];
  }
}

// Permutation <-> Lehmer index (0 .. n! - 1).
function permToIndex(p: number[]): number {
  let idx = 0;
  const n = p.length;
  for (let i = 0; i < n - 1; i++) {
    let c = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) c++;
    idx += c * FACT[n - 1 - i];
  }
  return idx;
}
// Lehmer index of n consecutive entries of a flat array, no allocation.
function permToIndexFlat(a: Uint8Array, off: number, n: number): number {
  let idx = 0;
  for (let i = 0; i < n - 1; i++) {
    let c = 0;
    const v = a[off + i];
    for (let j = i + 1; j < n; j++) if (a[off + j] < v) c++;
    idx += c * FACT[n - 1 - i];
  }
  return idx;
}
function permToIndexFlatMinus8(a: Uint8Array, off: number, n: number): number {
  let idx = 0;
  for (let i = 0; i < n - 1; i++) {
    let c = 0;
    const v = a[off + i] - 8;
    for (let j = i + 1; j < n; j++) if (a[off + j] - 8 < v) c++;
    idx += c * FACT[n - 1 - i];
  }
  return idx;
}

function indexToPerm(idx: number, n: number): number[] {
  const p: number[] = [];
  const used = new Array(n).fill(false);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const d = (idx / f) | 0;
    idx %= f;
    let c = -1;
    for (let v = 0; v < n; v++) {
      if (!used[v]) {
        c++;
        if (c === d) {
          p.push(v);
          used[v] = true;
          break;
        }
      }
    }
  }
  return p;
}

// Edge orientation, 0 .. 2047: bit i is eo[i] for i < 11; eo[11] is the parity.
function flipToIndex(eo: number[]): number {
  let idx = 0;
  for (let i = 0; i < 11; i++) if (eo[i]) idx |= 1 << i;
  return idx;
}
function indexToFlip(idx: number): number[] {
  const eo = new Array(12).fill(0);
  let s = 0;
  for (let i = 0; i < 11; i++) {
    eo[i] = (idx >> i) & 1;
    s += eo[i];
  }
  eo[11] = s % 2;
  return eo;
}

// Corner orientation, 0 .. 2186: base-3 digits co[0..6]; co[7] is the residue.
function twistToIndex(co: number[]): number {
  let idx = 0;
  for (let i = 6; i >= 0; i--) idx = idx * 3 + co[i];
  return idx;
}
function indexToTwist(idx: number): number[] {
  const co = new Array(8).fill(0);
  let s = 0;
  for (let i = 0; i < 7; i++) {
    co[i] = idx % 3;
    idx = (idx / 3) | 0;
    s += co[i];
  }
  co[7] = (3 - (s % 3)) % 3;
  return co;
}

// UD-slice edge positions, 0 .. 494. The four slice edges (FR FL BL BR, ids
// 8..11) sit at positions q0<q1<q2<q3; with r_k = 11 - q_{3-k} the index is
// C(r_0,1)+C(r_1,2)+C(r_2,3)+C(r_3,4), so the solved set {8,9,10,11} is 0.
function sliceToIndex(ep: number[]): number {
  const q: number[] = [];
  for (let p = 0; p < 12; p++) if (ep[p] >= 8) q.push(p);
  let idx = 0;
  for (let k = 0; k < 4; k++) idx += CNK[11 - q[3 - k]][k + 1];
  return idx;
}
function indexToSliceSet(idx: number): boolean[] {
  const r = new Array(4);
  let rest = idx;
  for (let k = 3; k >= 0; k--) {
    let rr = k;
    while (rr + 1 <= 11 && CNK[rr + 1][k + 1] <= rest) rr++;
    r[k] = rr;
    rest -= CNK[rr][k + 1];
  }
  const set = new Array(12).fill(false);
  for (let k = 0; k < 4; k++) set[11 - r[k]] = true;
  return set;
}

// ------------------------------------------------------------ move tables
// Phase-1 coordinate move tables, indexed [coord * 18 + move].
const flipMove = new Uint16Array(2048 * 18);
const twistMove = new Uint16Array(2187 * 18);
const sliceMove = new Uint16Array(495 * 18);
for (let f = 0; f < 2048; f++) {
  const eo = indexToFlip(f);
  for (let m = 0; m < 18; m++) {
    const ne = new Array(12);
    for (let to = 0; to < 12; to++) ne[to] = eo[M_EP[m][to]] ^ M_EO[m][to];
    flipMove[f * 18 + m] = flipToIndex(ne);
  }
}
for (let t = 0; t < 2187; t++) {
  const co = indexToTwist(t);
  for (let m = 0; m < 18; m++) {
    const nc = new Array(8);
    for (let to = 0; to < 8; to++) nc[to] = (co[M_CP[m][to]] + M_CO[m][to]) % 3;
    twistMove[t * 18 + m] = twistToIndex(nc);
  }
}
for (let s = 0; s < 495; s++) {
  const set = indexToSliceSet(s);
  for (let m = 0; m < 18; m++) {
    const ns = new Array(12).fill(false);
    for (let to = 0; to < 12; to++) if (set[M_EP[m][to]]) ns[to] = true;
    const q: number[] = [];
    for (let p = 0; p < 12; p++) if (ns[p]) q.push(p);
    let idx = 0;
    for (let k = 0; k < 4; k++) idx += CNK[11 - q[3 - k]][k + 1];
    sliceMove[s * 18 + m] = idx;
  }
}

// Phase-2 moves: the subgroup <U,D,R2,L2,F2,B2> as move numbers, in the
// order they are tried. Phase-2 coordinates are corner permutation (40320),
// UD-edge permutation (40320) and UD-slice permutation (24); inside the
// subgroup the slice edges stay in the slice, so the slice permutation is a
// function of itself alone.
const P2 = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];
const P2_FACE = [0, 0, 0, 3, 3, 3, 1, 4, 2, 5];
const cpMove = new Uint16Array(40320 * 10);
const epMove = new Uint16Array(40320 * 10);
const spMove = new Uint16Array(24 * 10);
for (let c = 0; c < 40320; c++) {
  const p = indexToPerm(c, 8);
  for (let k = 0; k < 10; k++) {
    const m = P2[k];
    const np = new Array(8);
    for (let to = 0; to < 8; to++) np[to] = p[M_CP[m][to]];
    cpMove[c * 10 + k] = permToIndex(np);
  }
}
for (let e = 0; e < 40320; e++) {
  const p = indexToPerm(e, 8);
  for (let k = 0; k < 10; k++) {
    const m = P2[k];
    const np = new Array(8);
    for (let to = 0; to < 8; to++) np[to] = p[M_EP[m][to]];
    epMove[e * 10 + k] = permToIndex(np);
  }
}
for (let s = 0; s < 24; s++) {
  const p = indexToPerm(s, 4);
  for (let k = 0; k < 10; k++) {
    const m = P2[k];
    const np = new Array(4);
    for (let to = 0; to < 4; to++) np[to] = p[M_EP[m][8 + to] - 8];
    spMove[s * 10 + k] = permToIndex(np);
  }
}

// Corner-permutation move table for all 18 moves. Built from the quarter
// turns by composition (one permutation decode per (corner, face)), so the
// search can carry the corner permutation as a single coordinate instead of
// an 8-element array rewritten on every node.
const cpQ = new Uint16Array(40320 * 6);
for (let c = 0; c < 40320; c++) {
  const p = indexToPerm(c, 8);
  for (let f = 0; f < 6; f++) {
    const np = new Array(8);
    for (let to = 0; to < 8; to++) np[to] = p[CP[f][to]];
    cpQ[c * 6 + f] = permToIndex(np);
  }
}
const cpMove18 = new Uint16Array(40320 * 18);
for (let c = 0; c < 40320; c++) {
  for (let f = 0; f < 6; f++) {
    const q1 = cpQ[c * 6 + f];
    const q2 = cpQ[q1 * 6 + f];
    const q3 = cpQ[q2 * 6 + f];
    cpMove18[c * 18 + f * 3] = q1;
    cpMove18[c * 18 + f * 3 + 1] = q2;
    cpMove18[c * 18 + f * 3 + 2] = q3;
  }
}

// ---------------------------------------------------------- pruning tables
// Breadth-first distances in relaxed coordinate pairs, built once at startup.
// flipSlicePrun[flip * 495 + slice], twistSlicePrun[twist * 495 + slice],
// sliceEdgePrun[edgePerm * 24 + slicePerm],
// cornerSlicePrun[cornerPerm * 24 + slicePerm]. A value of 255 means
// unreachable (never visited by the search, which only follows real moves).
// Breadth-first distances over a pair of coordinates. moveA / moveB are the
// coordinate move tables ([coord * nMoves + move]); the pair index is
// a * sizeB + b. Written to avoid per-move closures and divisions: the
// coordinate split is done once per state, not once per move.
function buildPrun(
  sizeA: number,
  sizeB: number,
  moveA: Uint16Array,
  moveB: Uint16Array,
  nMoves: number,
): Uint8Array {
  const size = sizeA * sizeB;
  const prun = new Uint8Array(size).fill(255);
  const queue = new Int32Array(size);
  let qh = 0;
  let qt = 0;
  prun[0] = 0;
  queue[qt++] = 0;
  while (qh < qt) {
    const cur = queue[qh++];
    const d = prun[cur];
    const a = (cur / sizeB) | 0;
    const b = cur % sizeB;
    const baseA = a * nMoves;
    const baseB = b * nMoves;
    for (let m = 0; m < nMoves; m++) {
      const ni = moveA[baseA + m] * sizeB + moveB[baseB + m];
      if (prun[ni] === 255) {
        prun[ni] = d + 1;
        queue[qt++] = ni;
      }
    }
  }
  return prun;
}

const flipSlicePrun = buildPrun(2048, 495, flipMove, sliceMove, 18);
const twistSlicePrun = buildPrun(2187, 495, twistMove, sliceMove, 18);
const twistFlipPrun = buildPrun(2187, 2048, twistMove, flipMove, 18);
const sliceEdgePrun = buildPrun(40320, 24, epMove, spMove, 10);
const cornerSlicePrun = buildPrun(40320, 24, cpMove, spMove, 10);

// A pruning value of 255 (unreachable) contributes 0, never pruning a real
// state: the search only visits states reachable from a real cube.
function prunOrZero(v: number): number {
  return v === 255 ? 0 : v;
}

// ------------------------------------------------------------------ search
// Per-cube node budget. The whole set shares one 60 s wall; the budget below
// is tuned so a full run stays well inside it on this machine.
const NODES_PER_CUBE = 30000000;
// Node cap for one subgroup state's phase-2 attempts: a state whose shortest
// phase-2 solution costs more than this is skipped, so the budget is spent
// trying many states instead of grinding on one bad one.
const NODES_PER_STATE = 5000;
// Deepest phase-1 depth enumerated while improving (phase-1 distance is at
// most 12; deeper subgroup states are only needed to find a first solution
// at all, which the loop below still allows when none is found yet).
const D1_IMPROVE_MAX = 13;

const DIAG = true; // per-cube progress on stderr; does not affect outputs

let nodes = 0;
let nodeCap = 0;
let statP1 = 0;
let statP2 = 0;
let statStates = 0;
let statImprove = 0;
let statMaxD1 = 0;
let overBudget = false; // the per-cube node budget is spent: stop everything
let stateOver = false; // the per-state node cap is spent: skip this state
let stateCap = 0;
const path1 = new Array(24).fill(0);
const path2 = new Array(24).fill(0);
let foundLen2 = 0;
// Best solution found so far for the current cube.
let bestMoves: number[] | null = null;
let bestLen = 99;

// Edge permutations are NOT maintained along the phase-1 path: the hot loop
// only carries the three phase-1 coordinates and the corner coordinate, and
// the edge permutation is replayed from the move path only at a subgroup
// state (a leaf), where phase 2 needs it. Leaves are ~1e5 per cube while
// nodes are ~3e7, so this removes ~12 array writes per node at the cost of
// ~12 writes per move of the path per leaf.
const startEp = new Uint8Array(12);
const repA = new Uint8Array(12);
const repB = new Uint8Array(12);

// Phase-2 depth-first search for a solution within `limit` moves. Returns
// true with foundLen2 set on success. Aborts on either node cap.
function phase2(cp: number, ep: number, sp: number, depth: number, limit: number, lastFace: number): boolean {
  if (cp === 0 && ep === 0 && sp === 0) {
    foundLen2 = depth;
    return true;
  }
  if (depth === limit) return false;
  const rem = limit - depth;
  let h = prunOrZero(sliceEdgePrun[ep * 24 + sp]);
  const h2 = prunOrZero(cornerSlicePrun[cp * 24 + sp]);
  if (h2 > h) h = h2;
  if (h > rem) return false;
  for (let k = 0; k < 10; k++) {
    const face = P2_FACE[k];
    if (face === lastFace) continue;
    if (OPP[face] === lastFace && face < lastFace) continue;
    nodes++;
    statP2++;
    if (nodes >= nodeCap) {
      overBudget = true;
      return false;
    }
    if (nodes >= stateCap) {
      stateOver = true;
      return false;
    }
    path2[depth] = P2[k];
    if (phase2(cpMove[cp * 10 + k], epMove[ep * 10 + k], spMove[sp * 10 + k], depth + 1, limit, face)) return true;
    if (overBudget || stateOver) return false;
  }
  return false;
}

// Shortest phase-2 solution for one subgroup state, by iterative deepening
// from its heuristic lower bound up to maxLimit. Returns the move list, or
// null when the state has none within maxLimit (or costs more than the
// per-state cap). Iterative deepening costs little extra (the work is
// dominated by the largest limit tried) and returns the shortest solution
// for the state instead of the first long one a plain depth-first search
// would stumble on.
function phase2Shortest(cp: number, ep: number, sp: number, maxLimit: number): number[] | null {
  let h = prunOrZero(sliceEdgePrun[ep * 24 + sp]);
  const h2 = prunOrZero(cornerSlicePrun[cp * 24 + sp]);
  if (h2 > h) h = h2;
  stateCap = nodes + NODES_PER_STATE;
  for (let lim = h; lim <= maxLimit; lim++) {
    stateOver = false;
    foundLen2 = 0;
    if (phase2(cp, ep, sp, 0, lim, -1)) {
      return path2.slice(0, foundLen2);
    }
    if (overBudget || stateOver) return null;
  }
  return null;
}

// Enumerates subgroup states at exactly phase-1 depth d1Limit, trying phase 2
// on each. Returns false only when the per-cube budget is spent (unwind
// everything); true means keep going. A subgroup state reached before the
// target depth was already tried in an earlier iteration (with at least as
// much phase-2 room), so it backtracks.
function phase1Enum(flip: number, twist: number, slice: number, cpCoord: number, depth: number, d1Limit: number, lastFace: number): boolean {
  if (flip === 0 && twist === 0 && slice === 0) {
    if (depth === d1Limit) {
      const maxLimit = (bestLen === 99 ? 22 : bestLen - 1) - d1Limit;
      if (maxLimit >= 0) {
        const cp = cpCoord;
        let cur: Uint8Array = repA;
        let nxt: Uint8Array = repB;
        for (let i = 0; i < 12; i++) cur[i] = startEp[i];
        for (let d = 0; d < d1Limit; d++) {
          const mep = M_EP[path1[d]];
          for (let to = 0; to < 12; to++) nxt[to] = cur[mep[to]];
          const t = cur;
          cur = nxt;
          nxt = t;
        }
        const ep = permToIndexFlat(cur, 0, 8);
        const sp = permToIndexFlatMinus8(cur, 8, 4);
        statStates++;
        const sol2 = phase2Shortest(cp, ep, sp, maxLimit);
        if (sol2 !== null) {
          const total = d1Limit + sol2.length;
          if (total < bestLen) {
            statImprove++;
            bestLen = total;
            bestMoves = [];
            for (let i = 0; i < d1Limit; i++) bestMoves.push(path1[i]);
            for (const m of sol2) bestMoves.push(m);
          }
        }
        if (overBudget) return false;
      }
    }
    return true;
  }
  if (depth === d1Limit) return true;
  const rem = d1Limit - depth;
  let h = prunOrZero(flipSlicePrun[flip * 495 + slice]);
  const h2 = prunOrZero(twistSlicePrun[twist * 495 + slice]);
  if (h2 > h) h = h2;
  const h3 = prunOrZero(twistFlipPrun[twist * 2048 + flip]);
  if (h3 > h) h = h3;
  if (h > rem) return true;

  for (let m = 0; m < 18; m++) {
    const face = (m / 3) | 0;
    if (face === lastFace) continue;
    if (OPP[face] === lastFace && face < lastFace) continue;
    nodes++;
    statP1++;
    if (nodes >= nodeCap) {
      overBudget = true;
      return false;
    }
    path1[depth] = m;
    const cf = flipMove[flip * 18 + m];
    const ct = twistMove[twist * 18 + m];
    const cs = sliceMove[slice * 18 + m];
    const crem = d1Limit - depth - 1;
    let ch = prunOrZero(flipSlicePrun[cf * 495 + cs]);
    const ch2 = prunOrZero(twistSlicePrun[ct * 495 + cs]);
    if (ch2 > ch) ch = ch2;
    const ch3 = prunOrZero(twistFlipPrun[ct * 2048 + cf]);
    if (ch3 > ch) ch = ch3;
    if (ch > crem) continue;
    if (!phase1Enum(cf, ct, cs, cpMove18[cpCoord * 18 + m], depth + 1, d1Limit, face)) {
      return false;
    }
    if (overBudget) return false;
  }
  return true;
}

// Solves one cube: enumerates subgroup states by increasing phase-1 depth
// and keeps the shortest solution found, inside a fixed node budget. Each
// subgroup state is enumerated once; phase 2 is solved shortest-first for
// it, so the best total only improves. No wall clock, no randomness.
function solveCube(facelets: string): number[] | null {
  const start = fromFacelets(facelets);
  if (start === null) return null;
  const sFlip = flipToIndex(start.eo);
  const sTwist = twistToIndex(start.co);
  const sSlice = sliceToIndex(start.ep);
  for (let i = 0; i < 12; i++) startEp[i] = start.ep[i];
  const sCp = permToIndex(start.cp);

  bestMoves = null;
  bestLen = 99;
  statP1 = 0; statP2 = 0; statStates = 0; statImprove = 0; statMaxD1 = 0;
  nodes = 0;
  nodeCap = NODES_PER_CUBE;
  overBudget = false;
  stateOver = false;
  for (let d1 = 0; d1 <= 22; d1++) {
    if (bestLen !== 99 && d1 >= bestLen) break; // cannot improve any more
    if (bestLen !== 99 && d1 > D1_IMPROVE_MAX) break; // deep states: poor return
    statMaxD1 = d1;
    phase1Enum(sFlip, sTwist, sSlice, sCp, 0, d1, -1);
    if (overBudget) break;
  }
  if (DIAG) {
    console.error(`cube: len=${bestMoves === null ? -1 : bestMoves.length} nodes=${nodes} p1=${statP1} p2=${statP2} states=${statStates} improve=${statImprove} maxD1=${statMaxD1}`);
  }
  return bestMoves;
}

// -------------------------------------------------------------------- main
const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(IN_DIR).sort()) {
  // Only instance directories carry a cube.txt; ignore stray files in the
  // input directory (e.g. a manifest) instead of crashing on them.
  if (!statSync(join(IN_DIR, id)).isDirectory()) continue;
  const facelets = readFileSync(join(IN_DIR, id, 'cube.txt'), 'utf8').trim();
  const sol = solveCube(facelets);
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  const text = sol === null ? '' : sol.map((m) => MOVE_NAMES[m]).join(' ');
  writeFileSync(join(OUT_DIR, id, 'solution.txt'), text + '\n');
}
