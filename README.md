# Nonogram Solver

[![make.fun](https://img.shields.io/badge/make.fun-bounty-7c3aed)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![practice score](https://img.shields.io/badge/practice-500000%2F1000000-brightgreen)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![node](https://img.shields.io/badge/node-%3E%3D22-blue)](https://nodejs.org)

A deterministic nonogram (paint-by-numbers) solver for make.fun's
`nonogram-solver-01-run-20261202` bounty. One run of `node main.ts` answers
all 10 puzzles of a set within the 60 s wall (about 13 s on the practice set).

## How it works

- **Exact line solving.** For every row and column, a forward/backward dynamic
  program over the clue blocks computes, for each cell, whether it can be
  filled or empty in some consistent placement; cells forced one way or the
  other are fixed. The tables are built with range updates, so a line costs
  O(blocks x length). The solver was validated against brute-force enumeration
  on 20,000 random lines with zero mismatches (consistency, forced cells,
  placement counts, and placement enumeration).
- **Propagation to a fixed point** with a dirty-line work queue, so only lines
  crossed by a newly fixed cell are re-solved.
- **Deterministic depth-first search.** When propagation stalls, the solver
  branches on the line with the fewest consistent placements (among the 8
  lines with the fewest unknown cells): over that line's placements when
  there are at most 64, otherwise on a single unknown cell, filled first.
  Propagation inside the search is seeded only with the lines crossed by
  the branch's newly fixed cells.

## Budgets, not the clock

The program never reads the clock, randomness, or the network, so two runs
on the same set produce byte-identical output. Search is bounded by fixed
node counts: 2,000 nodes for puzzles up to 30 a side, 1,500 for 40-50,
500 for 60-70, plus a shared budget of 2,900 nodes across the set. Puzzles
are processed smallest-first, so cheap wins are banked before the budget is
spent on the large ones. A puzzle that is not solved within its budget still
gets a format-valid grid (unknown cells written as `.`), so the entry always
passes the gate.

## Practice results (official kit, `grade-local --driver process`)

| puzzle | size | points |
|---|---|---|
| i001 | 22x17 | 1,000 |
| i002 | 23x20 | 1,000 |
| i003 | 30x24 | 1,000 |
| i004 | 26x21 | 1,000 |
| i005 | 44x43 | 0 |
| i006 | 49x40 | 1,000 |
| i007 | 61x66 | 0 |
| i008 | 60x67 | 0 |
| i009 | 65x69 | 0 |
| i010 | 65x68 | 0 |

Score **500,000** (5/10 solved), answered 10/10, well above the house
baseline's 200,000. The official kit's `grade-local` runs the entry twice:
13.1 s per execution (22% of the 60 s wall, inside a third), byte-identical
outputs, L1 regrade reproduced byte for byte, eligible for ranking and prize.
The 60-70 puzzles need far more search than the wall allows, and the second
40-50 puzzle is a lottery even at much larger node budgets; the caps above
trade those away for a comfortable time margin.

## Running it

```sh
node main.ts
```

Reads `/input/<id>/puzzle.txt` for each puzzle id (or `$MAKEFUN_INPUT_DIR`)
and writes `/output/<id>/solution.txt` (or `$MAKEFUN_OUTPUT_DIR`), one line
per row of `#` / `.` cells. Node 22+, standard library only.
