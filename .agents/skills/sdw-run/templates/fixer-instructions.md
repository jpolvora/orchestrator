## Instructions
1. Surgically edit only the permitted target files to resolve the reported findings.
2. Run verification checks to confirm fixes are correct and no regressions exist.
3. Write the evidence JSON in the exact schema below. `review fix-finish` refuses evidence unless "verification": { "passed": true, "commands": [...] } is present; also record modifiedFiles and findingsFixed so the remediation is auditable.
