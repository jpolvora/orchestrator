## Split-judge completion for a truncated diff (diffTruncated)
- When `diffTruncated` is true, this prompt may be one of several disjoint criterion subsets: if you were dispatched as a supplementary fresh-context judge, judge only the criteria and the subset diff supplied to you.
- State in `notes` that this is a split-judge subset, and judge each criterion supplied to you exactly once from the diff supplied to you.
- Do not merge subset verdicts yourself and do not judge any criterion outside your subset diff: merging is host work (the host merges disjoint subset verdicts mechanically before `score submit`), not judge work.
- No criterion may be host-judged: judge only what is visible in the diff supplied to you, and say so in `notes` when the diff is truncated.
- The written `{{DIFF_FILE}}` is capped at 120000 bytes: subset diffs are carved from the uncapped full diff only (the `{{UNCAPPED_FILE}}` emitted beside it {{EMISSION}} when truncated, otherwise regenerated with `git diff <{{BASE_LABEL}}>`), never from the capped judge diff.
- Each supplementary dispatch prompt restates the verdict output contract (one entry per supplied criterion, non-empty evidence, `qualitativeFindings`, and the subset note in `notes`) and the criticity rubric above; the subset criteria and subset diff files carry criteria and hunks only.
