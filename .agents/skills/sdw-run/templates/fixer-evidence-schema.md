## Evidence Schema (required by review fix-finish)
Write the evidence JSON with this exact shape (replace the example values; keep the field names and types):
```json
{{EVIDENCE_JSON}}
```
- "runId": the active run id (`state.runId`); fix-finish refuses evidence bound to another run.
- "iteration": the current review round number; fix-finish refuses evidence bound to another round.
- "modifiedFiles": list every file you modified (must stay inside the scope fence above).
- "findingsFixed": list the finding ids you fixed.
- "verification": { "passed": true, "commands": [...] } where passed must be exactly true and commands lists each verification command you ran; fix-finish refuses to commit otherwise (evidence.verification.passed must be true).
- "summary": state which neighboring writers/consumers were re-checked in the post-fix re-audit (sibling writers/producers re-audited for the fix delta); also list shapes-considered from the same-class sweep in the evidence summary.

Product skills carry no root harness document tokens: describe the consumer agent-instructions file generically in `skills/*/SKILL.md`; never use a repository-root harness document name there.

When a change touches `skills/*/SKILL.md`, regenerate the docs island with `node scripts/build-site.cjs` in the same fix commit, so the generated island ships with the skill change.

When skill or docs text changes, include the purity and site test results in evidence verification: record both test results in the evidence `verification` commands so fix-finish and reviewers can re-check them.
