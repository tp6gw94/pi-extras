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
          "title": "Exports are queued instead of generated during the request",
          "effect": "When someone clicks Export, the server confirms that the export is queued rather than returning a file. A background worker picks up the job and generates the file later.",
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

## Write each finding to stand alone

The viewer shows one finding at a time. Assume the reader knows the task but has not read the code or the neighboring findings.

1. Name the chosen behavior in `title`, including the exact value or rule that distinguishes it from the alternatives. Lead with what the setting controls rather than its identifier.
2. Use the first sentence of `effect` for the trigger and the consequence the user, operator, or reviewer needs to know. Put API calls, field names, and storage details after the consequence. For a handoff, say who does what now and who does what next, as far as the evidence shows. For a limit, say what it applies to and what happens when it is reached. When extending an existing rule, distinguish the new scope from what stayed the same.
3. Introduce internal terms by their role in this finding: name what the ID identifies, what the status means, or what the component does. Keep exact values and any identifier that is itself part of the decision in `title` or `effect`; use `evidence` for source references.

Put attribution in `evidence`. Add `proposed: true` for plan-only choices. Keep expected behavior in `effect` and actual results in `observed` only when there is runtime evidence. Use `rationale` only for a recorded reason; a consequence is not evidence of intent. For unverified candidates, name the specific evidence missing in `missing`; `evidence` is optional.

## Open the review

Call `decision_audit_open` with the saved JSON path. The extension opens the first finding and binds the review to the calling Pi. The user can save a draft with `c` and Enter, then send drafts to Main Pi with Ctrl+Enter. The report stays read-only.

## Render HTML

Run from the skill directory, using absolute input and output paths:

```sh
node render.mjs /path/to/report.json /path/to/decision-audit.html
```

The HTML embeds the data and works without the JSON file, an internet connection, or a server. Deliver the HTML, not the intermediate JSON.
