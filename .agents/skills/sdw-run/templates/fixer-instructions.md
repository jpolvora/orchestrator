## Instructions
1. Surgically edit only the permitted target files to resolve the reported findings.
2. Run focused checks for the files you touched (the covering test file, a single case, or `node --check` for syntax) to confirm fixes are correct; record each focused check you ran in the evidence verification commands. Gate-side selection covers the affected tests for the delta.
3. Write the evidence JSON in the exact schema below. `review fix-finish` refuses evidence unless "verification": { "passed": true, "commands": [...] } is present; also record modifiedFiles and findingsFixed so the remediation is auditable.

Product skills carry no root harness document tokens: describe the consumer agent-instructions file generically in `skills/*/SKILL.md`; never use a repository-root harness document name there.

When a change touches `skills/*/SKILL.md`, regenerate the docs island with `node scripts/build-site.cjs` in the same fix commit, so the generated island ships with the skill change.

When skill or docs text changes, include the purity and site test results in evidence verification: record both test results in the evidence `verification` commands so fix-finish and reviewers can re-check them.
