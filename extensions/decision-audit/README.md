# Decision Audit

[繁體中文](README.zh-TW.md)

Run `/decision-audit [scope]` to audit choices made on your behalf. Pi writes a JSON report and opens it in a two-pane Herdr terminal tab, with the first finding already selected. Run `/decision-audit-herdr /absolute/path/to/report.json` to review an existing report. The bundled workflow is also available as `/skill:pi-decision-audit`; the distinct name avoids shadowing a separately installed `decision-audit` skill.

## Review and send notes

- `j` / `k`: switch findings. `d` / `u`: scroll the detail.
- `c`: write a note for the current finding. Enter saves the draft without sending it.
- `Ctrl+Enter` (or `s`): confirm sending all drafts to **Main (this Pi)**. Only the Pi session that opened the report receives them. Nothing follows window focus.
- Tab jumps between the finding and notes. `[` / `]` switch threads; `r` saves a reply draft in the shown thread. Pi may answer in chat or use `decision_audit_reply` to post beside the user note.
- `q`: close the viewer. Reopening the same report in the same saved Pi session restores its notes. If Pi disconnects, the open review stops sending and never reroutes. Check the main conversation before following up on an unconfirmed note.

Herdr is the tab launcher; no mod is installed. Run `node extensions/decision-audit/view.mjs /path/to/report.json` from a pi-extras checkout to read the report without Herdr or a Pi connection.
