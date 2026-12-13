## Output contract
Reply with JSON only, no prose around it{{INTRO_TAIL}}:
```json
{
  "score": 0,
  "verdicts": [
    { "id": "{{EXAMPLE_ID}}", "verdict": "verified", "evidence": "path/to/file:line" }
  ],
  "qualitativeFindings": {
    "quality": "assessment of code quality and correctness",
    "simplicity": "YAGNI compliance assessment",
    "performance": "efficiency assessment"
  },
  "notes": "{{NOTES_TEXT}}"
}
```
