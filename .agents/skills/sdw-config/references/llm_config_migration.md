# `llmConfig` Migration Note (Spec 00080)

Single per-role `llmConfig` table replaces three scattered legacy knobs.
Legacy knobs remain supported overrides below an explicit `llmConfig` value.

## Before (scattered legacy knobs) → After (one unified table)

Before: each role is tuned in a different section.

- `scoring.judgeModel` (+ `judgeEffort`) drives the Step-5 judge.
- `codeReview.model` (+ `codeReview.effort`) drives the Step-7 reviewer.
- `harness.subagent.defaultModel` (+ `harness.subagent.defaultEffort`) drives
  implementation workers and is shared by test-authoring workers.

After: one `llmConfig` table in `.sdw/config.json` keys every role.
Absent, `null`, or `"current"` inherits the harness model (zero breaking change).

| Legacy knob | `llmConfig` role |
|---|---|
| `scoring.judgeModel` / `scoring.judgeEffort` | `"judge"` (`llmConfig.judge`) |
| `codeReview.model` / `codeReview.effort` (`codeReview` section) | `"reviewer"` (`llmConfig.reviewer`) |
| `harness.subagent.defaultModel` / `harness.subagent.defaultEffort` (`harness.subagent` section) | `"implement"` and `"test"` (`llmConfig.implement`, `llmConfig.test`) |
| (no knob; always `current`) | `"orch"`, `"fixer"`, `"ship"`, `"retro"`, `"refine"` |

Resolution precedence per role: explicit `llmConfig.<role>` > legacy
per-section knob (`scoring.judgeModel`, `codeReview.model`,
`harness.subagent.defaultModel`) > `"current"`.

## Unavailable-model fallback (`availableModels`)

Harness-native model ids are opaque to SDW, so no adapter can enumerate
them. The fallback producer is an optional operator-supplied inventory:
a top-level `availableModels` array in `.sdw/config.json`.

```json
{
  "llmConfig": { "implement": "my-custom-model" },
  "availableModels": ["my-custom-model", "other-model"]
}
```

When `availableModels` is absent or empty, the resolved model dispatches
literally (today's behavior, zero breaking change). When present and the
resolved model for a role is not listed, dispatch falls back to `"current"`
and logs the role, the requested model, and the fallback source; the run
continues instead of failing. The `"current"` sentinel itself is never
treated as unavailable and is never exported as a concrete model id
(command-mode judge/review commands omit the model variable for it).

## Recipes

Strong implement model with default everything else:

```json
{
  "llmConfig": {
    "implement": "opencode-go/muse-spark-1.3-contributor"
  }
}
```

Cheap judge and reviewer models with a strong implement model:

```json
{
  "llmConfig": {
    "implement": "opencode-go/muse-spark-1.3-contributor",
    "judge": "opencode-go/deepseek-v41-flash",
    "reviewer": "opencode-go/deepseek-v41-flash",
    "test": "current",
    "fixer": "current"
  }
}
```

The first recipe shows the strong implement pattern; the second recipe shows
the cheap judge and reviewer pattern alongside a strong implement model.
