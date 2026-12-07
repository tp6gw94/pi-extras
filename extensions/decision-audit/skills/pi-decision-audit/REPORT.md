# Report data

Write one JSON document. Supply `topics` and `unverified` arrays even when empty, and include only topics with findings. Array order is the display order.

```json
{
  "scope": "Report export compared with the approved plan",
  "topics": [
    {
      "title": "Report export",
      "findings": [
        {
          "title": "Clicking Export puts the request in line",
          "effect": "When you click Export, the service confirms that it got your request. You do not get the file in that response; a separate worker makes it later.\n\nTechnical detail: HTTP 202 means the export request was added to the queue.",
          "evidence": ["src/exports.ts:42 and src/worker.ts:18 (introduced in e7d31cf)"],
          "observed": "In the local test, the server returned HTTP 202 before the file existed."
        }
      ]
    }
  ],
  "unverified": [
    {
      "title": "Log retention",
      "missing": "The active deployment configuration is missing, so the retention period cannot be confirmed.",
      "evidence": ["deploy/service.conf:18"]
    }
  ]
}
```

## Explain each finding like ELI5

The viewer shows one finding at a time. Explain it to someone who knows the goal but has never seen this code. Use ordinary adult language, not baby talk. The first pass is for understanding; the second is for tracing the decision.

1. **Start with a scene.** Before drafting the title, pick the smallest concrete situation from the evidence: someone clicks a button, a job stops halfway, or an operator opens an old record. Start `effect` with a short sentence about what happens to that person or object. Use one action or outcome per sentence. Describe what a thing is for, not what the code calls it: "the number Pi gives a conversation," not "session identifier"; "a job that already finished," not "terminal state." Give each important branch its own sentence. For a handoff, name who takes over; for a limit, name what it limits and what happens at the limit.
2. **Title the decision, not the implementation.** Write `title` as the shortest statement of what was chosen that distinguishes it from the alternative. Lead with the behavior a reader can recognize. Keep a number or unit in the title when it is the choice; leave code names out of the title unless they are what the user must look for.
3. **Add technical handles after the explanation.** Preserve exact thresholds, status codes, filenames, and configuration names when they identify the choice. Put details that are useful only for tracing in a short final paragraph of `effect`, labeled "Technical detail" in the user's language. State what an identifier refers to before relying on it. Use the same name for the same object throughout the finding. Keep source locations in `evidence` so the explanation does not read like a code walkthrough.
4. **Run the standalone reading test.** Hide the technical paragraph and evidence, then say the title and main explanation out loud. Rewrite any sentence that makes the reader stop to ask what a term means, who acts, or what happens next. Keep every condition that could change the outcome. Never add a motive, guarantee, or next step that the evidence cannot support.

Before: "Recovery checks terminal state before replaying a cached success."

After: "If the app restarts and a job is already recorded as finished, a missing result file makes recovery stop and report a failure. It won't run the job again under the same attempt number."

Put evidence of attribution in `evidence`. Add `proposed: true` for plan-only choices. Use `observed` only for runtime evidence: name the scenario the test actually exercised and what it showed. Use `rationale` only for a recorded reason. For an unverified item, say what was checked and what is still missing in `missing`; `evidence` is optional.

## Open the review

Call `decision_audit_open` with the saved JSON path. The extension opens the first finding and binds the review to the calling Pi. The user can save a draft with `c` and Enter, then send drafts to Main Pi with Ctrl+Enter. The report stays read-only.

## Render HTML

Run from the skill directory, using absolute input and output paths:

```sh
node render.mjs /path/to/report.json /path/to/decision-audit.html
```

The HTML embeds the data and works without the JSON file, an internet connection, or a server. Deliver the HTML, not the intermediate JSON.
