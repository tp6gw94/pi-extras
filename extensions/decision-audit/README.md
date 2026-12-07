# Decision Audit

[繁體中文](README.zh-TW.md)

- `/decision-audit-herdr`: create and open an audit if this Pi session has no available report; otherwise return to its last report. Herdr focuses the existing review tab when it is still connected, or reopens the same report if it was closed.
- `/decision-audit-herdr refresh`: audit the current task again and open a new report without changing old notes.
- `/decision-audit-herdr load <filename>`: open an existing JSON report without running an audit. Use an absolute path or a path relative to the current Pi session's working directory.

Type `/decision-audit-herdr` followed by a space to see `refresh` and `load` in Pi's suggestions. Selecting `load` inserts a space for the filename.

When the Git workspace differs from when the report was first opened, the viewer displays a warning. It never reruns an audit just because files changed. The bundled skill is also available as `/skill:pi-decision-audit`.

## Review and send notes

- `j` / `k`: switch findings. `d` / `u`: jump to the first finding in the next or previous topic. Page Down and Page Up scroll the right pane when the detail does not fit.
- `c`: write a note for the current finding. Enter saves the draft without sending it. The left pane marks findings with `1*`, `2*`, and so on, counting drafts, user notes, and Pi replies.
- `Ctrl+Enter` (or `s`): confirm sending all drafts to **Main (this Pi)**. Only the Pi session that opened the report receives them. Nothing follows window focus.
- Tab jumps between the finding and notes. `[` / `]` switch threads; `r` saves a reply draft in the shown thread. Pi may answer in chat or use `decision_audit_reply` to post beside the user note.
- `q`: close the viewer. Reopening the same report in the same saved Pi session restores its notes. If Pi disconnects, the open review stops sending and never reroutes. Check the main conversation before following up on an unconfirmed note.

Herdr is the tab launcher; no mod is installed. Run `node extensions/decision-audit/view.mjs /path/to/report.json` from a pi-extras checkout to read the report without Herdr or a Pi connection.
