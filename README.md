# fast-diff

[![make.fun · diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/hmnk0311/fast-diff/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/hmnk0311/fast-diff/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)

A faster drop-in for make.fun's makefun-diff 1.0.0: `solve.js` exports
`run(input)`, which returns makefun-diff's exact patch of the case's
`{ old, new }` texts for every input — the same line splitting (a line
keeps its `\n`, and a last line without one is a different line), the
same edit script, and the same patch format (header counts, hunks with
3 lines of context, deletions before insertions in each change run, a
`%` line after a line that ends its text with no newline).

makefun-diff builds a linked list of path components for every
diagonal of every step of its Myers search, which is millions of
small objects on this contest's cases (20,000–40,000 lines, a few
thousand edits). fast-diff runs the identical search — common prefix
and suffix stripped first, then the greedy furthest-reaching search
with make.fun's tie-break (the candidate further into the old text,
the deletion on a tie) and full snakes — but keeps each step's
diagonal row in one flat typed-array history, indexed so the two
predecessors of a diagonal are the previous row's neighbouring
entries. Lines are interned to integer ids once, so the search
compares integers instead of strings.

The search is also confined to a band of diagonals around the
length difference between the two middles. On this generator the
net length change accumulates gradually — point edits are local and
moved blocks are at most 30 lines — so the winning path's diagonal
stays within a few dozen of that difference (measured on 116 drawn
cases: never more than 51 past it). Every state of that path inside
the band is computed from exactly the predecessors the unbanded
search would use, so the banded search returns the reference's own
path, not an approximation of it; a band that turns out too narrow
is retried wider, and the last retry is the full unbanded search.
Positions are stored as `Uint16` while they fit, and the middle
slices carry distinct negative sentinels so the snake loop needs no
bounds checks. The winning path is walked back through the stored
rows, recomputing each predecessor choice with the forward rule,
and the patch is assembled from the recovered script.

On the kit's practice set (4 cases, Node 24, this machine) the whole
program runs in about a quarter of the house baseline's time, and
`run()` alone is about 6x faster per case. Every practice answer is
byte-identical to makefun-diff 1.0.0's, as are 28 fresh sets drawn
with the kit's own generator (112 cases) and several thousand small
adversarial cases (repeated lines, CRLF, missing final newlines,
empty texts).
