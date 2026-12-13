## Rules
- `score` is an integer from 0 to 10 and must equal round(verified criteria in this subset / {{AC_COUNT}} supplied criteria * 10); the host derives the merged score from the merged verdicts.
- One entry per supplied criterion: every supplied criterion above appears exactly once in `verdicts`, with `verdict` set to `verified` or `failed`; judge no criterion outside this subset.
- `evidence` is a non-empty string citing a file path visible in the subset diff; when failing, state the missing behaviour instead.
- `qualitativeFindings` is required: an object of dimension assessments for this subset.
- `notes` must state that this is a split-judge subset ({{LABEL}}) and judge each criterion supplied exactly once from the diff supplied.
- Never assume work that is not visible in the subset diff, and never verify a criterion from hunks outside the subset diff supplied to you.
- This subset diff was carved from the uncapped full diff, never from the capped `step-5-judge.diff.txt`; if a criterion's behaviour is not visible in it, mark that criterion `failed` instead of verifying it.
{{TRUNCATED_LINE}}- Do not merge subset verdicts yourself: merging is host work, not judge work.
- No criterion may be host-judged: do not defer any supplied criterion to the host.
