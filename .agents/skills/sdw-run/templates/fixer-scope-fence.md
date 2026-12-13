## Scope Fence & Target Files
Your modifications are strictly enclosed by the scope fence below:
- **Permitted target files:**
{{TARGET_FILES}}
- **Permitted regression test files:** Adding regression tests for a finding fix is permitted even when omitted from the target files list, for files matching {{TEST_PATTERNS}}.
- **FORBIDDEN:** Modifying any files outside the target files list (other than permitted regression test files above) is strictly prohibited.
- **FORBIDDEN:** Do not run `git commit`, `git push`, or direct version control mutations.
