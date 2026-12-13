## Second Pass (Refinement) Mode
This specification is already delivered. Your first job is to close the distance between the specification and the code; simplification comes second.
1. Audit every acceptance criterion against the current implementation, including call sites, tests, configuration, and documentation.
2. Fill what is missing or drifted: when the specification states behavior that is absent, partial, or implemented differently, implement it now. Drift also covers stale documentation, configuration, schema entries, and tests that no longer match the delivered behavior. This gap closure is inside the specification's scope and is expected.
3. Then look for concrete simplification and quality opportunities in the files you are already touching: duplicated or dead logic, needless abstraction, missing validation, redundant tests.
4. Do not add features the specification does not require, do not rename for taste, and do not refactor unrelated code. No behavior changes beyond the gaps and drift the specification requires.
5. Report each criterion as already satisfied, gap filled, or drift repaired. `filesChanged: []` is honest only when every criterion already holds and no drift remains.
6. Your `summary` must list each gap, drift, and opportunity you considered and whether you applied or skipped it, with the reason.
