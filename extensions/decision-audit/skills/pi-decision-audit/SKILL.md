---
name: pi-decision-audit
description: Review the choices the agent made on your behalf in a two-pane terminal report.
disable-model-invocation: true
---

# Decision audit

Audit the choices the agent made on the user's behalf. Write the report without modifying the audited target; apply changes only if the user separately asks.

## 1. Compare the request with the result

Use the named target, or the current task's latest plan or result. Read the user's instructions, applicable project rules, and the relevant plan, diff, config, or tool calls. Compare against the state before the task when available. Mark plan-only choices as proposed.

Start with concrete behavior: timeouts, retries, limits, fallbacks, permissions, and retention. For each changed setting, inspect its name, exact value, default, and behavior when unset. Treat these as separate choices when the user could keep one and change another: approving a configurable database path does not approve the environment variable name or the fallback path. Check tool arguments as well as files. Include scope and acceptance choices when they change what was delivered or counted as done. Skip implementation details whose alternatives would not affect the user, an operator, or verification.

Completion: each candidate names a concrete setting or policy and points to the available evidence.

## 2. Attribute each choice

- **Requested, approved, or required:** Exclude choices specified or accepted by the user, or fixed by an applicable rule. Disclosure, delegation, and silence do not establish approval of a specific value.
- **Agent-selected:** Include choices the agent introduced, overrode, or explicitly decided to retain when alternatives were available. Include an explicit pin even if it matches an inherited default: the new pin prevents future default changes from taking effect.
- **Inherited:** Leave existing settings and untouched dependency defaults out of the findings. If an inherited value explains the effect of a new agent choice, cite the source and label it as inherited. An omitted parameter alone does not establish a default.
- **Unverified:** Track material candidates whose value or authorship cannot be established separately, with the missing evidence. Do not present them as agent choices.

Completion: every candidate has been classified, and duplicate effects of a single choice are merged.

## 3. Deliver the report

Finish attribution before writing the report so every finding is available without another chat turn. Put the user's focus first, then order topics and findings by impact. Write the JSON in the user's language using [the ELI5 writing procedure](REPORT.md#explain-each-finding-like-eli5). Explain the situation and consequence to a reader who knows what they asked for but has never seen the code. Run the standalone reading test before opening the report; a reader should not need another finding or a source link to understand this one. Use the requested output location, or a fresh temporary directory outside the audited target.

Call `decision_audit_open` with the JSON path to open the two-pane review in a new Herdr tab connected to this Pi. If opening fails, report the blocker and link the JSON rather than asking the user to run a command. If the user requests a standalone HTML file or has no interactive terminal, [render HTML](REPORT.md#render-html). Do not repeat the findings in chat.

Completion: the report is open in the new tab or the user has the requested export or a specific blocker.
