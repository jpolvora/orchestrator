## Prohibited Actions
- Do not run `git commit`, `git push`, `git branch`, `git checkout`, `git worktree`, or `git tag`. The orchestrator owns version control.
- Do not spawn subagents or delegate this task to another agent.
- Do not modify files outside the scope fence.
{{ROLE_PROHIBITION}}- Do not write run state, prompt files, or the specification.
{{TEST_RECORD_LINE}}- Do not report `status: "success"` while any assigned criterion is unmet.
