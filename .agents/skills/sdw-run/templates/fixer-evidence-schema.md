## Evidence Schema (required by review fix-finish)
Write the evidence JSON with this exact shape (replace the example values; keep the field names and types):
```json
{{EVIDENCE_JSON}}
```
- "modifiedFiles": list every file you modified (must stay inside the scope fence above).
- "findingsFixed": list the finding ids you fixed.
- "verification": { "passed": true, "commands": [...] } where passed must be exactly true and commands lists each verification command you ran; fix-finish refuses to commit otherwise (evidence.verification.passed must be true).
- "summary": state which neighboring writers/consumers were re-checked in the post-fix re-audit (sibling writers/producers re-audited for the fix delta); also list shapes-considered from the same-class sweep in the evidence summary.
