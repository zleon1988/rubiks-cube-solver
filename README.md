# Rubik's Cube Solver

A two-phase (Kociemba) Rubik's cube solver, written from scratch in
TypeScript. No dependencies; runs on plain Node 22 with type stripping.

## How it works

- **Cube model.** A cubie-level model: corner / edge permutation and
  orientation, with move tables for all 18 quarter-turn moves (derived
  from the standard Kociemba facelet / cubie definitions).
- **Phase 1** reaches the subgroup `<U, D, R2, L2, F2, B2>` (all edges
  oriented, all corners oriented, UD-slice edges in the slice), tracked
  by the flip (2048), twist (2187) and UD-slice (495) coordinates.
- **Phase 2** solves inside that subgroup, tracked by corner permutation
  (40320), UD-edge permutation (40320) and slice permutation (24).
- **Pruning tables** are built at startup by breadth-first search
  (flip/slice, twist/slice, twist/flip, slice-edge, corner/slice) — no
  tables are shipped, so the repository stays small.
- **Search.** Subgroup states are enumerated by increasing phase-1 depth;
  each state is solved shortest-first in phase 2 (iterative deepening
  from its heuristic lower bound, with a per-state node cap so bad states
  are skipped instead of ground on). The best solution found is kept and
  improved while the fixed per-cube node budget lasts. The search is
  budgeted by **node count, never by wall clock**, so it is fully
  deterministic: the same input always produces byte-identical output.
  For speed the phase-1 hot loop carries only coordinates: the corner
  permutation as a single coordinate (18-move table), the edge
  permutation replayed from the move path only at a subgroup state
  (leaves are ~1000x rarer than nodes), and the pruning check done in
  the parent so a hopeless child is never called.

## Running

The entry reads `/input/<id>/cube.txt` (a 54-character facelet string in
Kociemba order U, R, F, D, L, B) for each instance and writes
`/output/<id>/solution.txt` (moves separated by spaces, half-turn metric),
creating the output directories itself. For local runs the directories
can be overridden:

```
MAKEFUN_INPUT_DIR=.../practice/input MAKEFUN_OUTPUT_DIR=/tmp/out node main.ts
```

## Results

Practice set (10 cubes, pars 14–16): **666,718** points, all 10 solved,
move counts 20, 20, 19, 20, 20, 20, 21, 18, 19, 20 (mean 19.9). Two
independent runs produce byte-identical output. On two freshly generated
random sets the same solver scored 694,679 and 653,773, all solved —
the method generalises rather than overfitting the practice cubes.

Full run: about 14–15 s locally for the 10 cubes (limit 60 s), within
512 MB, no network.

## Limits

- Solutions average about 20 moves; the search finds shorter ones when a
  subgroup state with a short phase-2 distance turns up early, but it
  cannot prove optimality and the hardest cubes can stay at 21 moves.
- The per-cube node budget is fixed and equal; a cube that is still
  improving when its budget ends simply keeps its best solution so far.
