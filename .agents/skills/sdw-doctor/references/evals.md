# Skill Evals: Location, Contract, and Authoring Rules

Every product skill ships a hand-authored eval case file. `scripts/validate_evals.cjs` checks the contract, and `scripts/verify_skills.cjs verify` runs that validation before it reports packaging success.

## Location

- Each skill under `skills/<skill-name>/` keeps its cases in `skills/<skill-name>/evals/evals.json`.
- The file lives inside the skill so it ships with the skill when packaging installs it.
- `scripts/verify_skills.cjs verify` fails packaging when any skill is missing its `evals/evals.json` or when the file violates the contract.

## Contract

A compliant file is a JSON object with exactly two keys:

| Key | Type | Rule |
|---|---|---|
| `skill_name` | string | Must equal the skill folder name. |
| `evals` | array | Non-empty; at least two cases. |

Each case in `evals` is an object with exactly four keys:

| Key | Type | Rule |
|---|---|---|
| `id` | integer | Unique, starts at 1, runs consecutively. |
| `prompt` | string | Non-empty request the skill must handle. |
| `expected_output` | string | Non-empty description of the correct result. |
| `assertions` | array | At least three non-empty strings. |

No other keys are allowed at the file or case level. Run `node scripts/validate_evals.cjs` to check the whole tree, or `node scripts/validate_evals.cjs --json` for structured `ok`, `files`, `skills`, and `errors` output.

## Authoring Rules

1. **Hand-author every case.** Write each `prompt`, `expected_output`, and `assertions` entry by hand so it reflects a real workflow the skill owns.
2. **Name the skill in every prompt.** Each case `prompt` must contain at least one literal entry from the skill's `invocation_names` frontmatter. The bare skill name is always an entry; when a skill declares no `invocation_names`, the folder name is the fallback entry.
3. **Keep ids consecutive.** Each case `id` must be a unique integer; ids start at 1 and run consecutively with no gaps.
4. **Keep the second case assertable.** Every assertion in the second case must be triggerable by that case's own `prompt` or `expected_output`; an assertion whose scenario the prompt cannot reach fails validation as not assertable.
5. **Keep eval text harness-neutral.** Use project-relative placeholders, never absolute host paths, model or harness names, or product version numbers.
6. **No bulk generator.** There is no bulk generator and no command that rewrites hand-authored eval cases; edit the JSON directly and re-run the validator.
7. **Mirror the skill's gates.** Assert the observable gates the skill already documents, not internal implementation details.

## Failure Signals

`validate_evals.cjs` exits non-zero and names the offending file and failing field, for example `skills/<skill>/evals/evals.json: evals[0]: notes: unknown key`. `verify_skills.cjs verify` folds those messages into its own error list and fails packaging.
