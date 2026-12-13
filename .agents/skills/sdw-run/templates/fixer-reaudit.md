## Post-Fix Re-Audit & Regression Tests
- After applying the fix, perform a post-fix re-audit: re-check the producers and consumers of every changed field/behavior, scoped to the fix delta (not the whole repository).
- Add regression tests per finding: at least one regression test per finding, covering the fixed behavior.
- The evidence `summary` must state which neighboring writers/consumers were re-checked (the sibling writers and producers/consumers re-audited for the fix delta).
- After fixing the reported finding, sweep the same function/area for other shapes of the same defect class: enumerate the variants you considered, fix any in-fence gap with a regression test, and list shapes-considered in the evidence summary. Out-of-fence suspicions are noted in the summary only, not fixed.
