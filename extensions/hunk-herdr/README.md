# hunk-herdr

[繁體中文](README.zh-TW.md)

Opens this Pi session's working diff in a new Herdr tab, and carries Hunk review notes back to Pi.

Requires Herdr Desktop and Hunk 0.25.0 or later on the PATH that started Pi.

## Open the review

Run `/hunk-herdr` in a Herdr terminal. pi-extras opens `hunk diff` in a new tab in the space that holds the calling terminal, with `folder` set to this Pi's working directory. Hunk is resolved to its absolute path from Pi's PATH, so a login shell that does not inherit that PATH still runs the same Hunk.

Press `q` to quit Hunk and close the review pane. Herdr closes the tab only if this was its last pane. Other panes and the launching Pi stay open.

## Send notes to Pi

Press Ctrl+Enter in Hunk. If the batch includes new threads, choose where to send them:

- **Main (this Pi)** sends all pending Main notes in one message. The Pi session that opened the tab is its first recipient.
- **New Pi (background thread)** starts a separate Pi session in the reviewed worktree for each thread. Pi can post an Agent Note reply in Hunk.

Once Pi accepts a thread's notes, replies in that thread keep their Main or Background destination. The destination picker applies only to new threads.

Background reuses the launching Pi's Node executable and CLI entry point. It does not need `pi` or `node` on the Herdr Desktop login shell's PATH.

If the Main Pi is offline or its session has changed, Hunk lists live interactive Pi sessions that have this extension and use the same working directory as the launcher. Hunk finds sessions under the same OS account even if they use different `TMPDIR` values. Choose a session even if only one is listed. It becomes Main for this Hunk window, including replies in existing Main threads. Hunk does not resend unchanged notes. If you cancel or no session is available, Main notes stay pending.

Main confirms delivery only when the Main Pi starts processing the exact follow-up as a user message. If Pi is busy and the follow-up is still queued when the wait ends, Main cannot confirm it. Hunk leaves the notes pending, but Pi may still process the follow-up. Check that Pi before retrying. If you retry, Hunk sends those notes only to the same Pi. If that Pi closes, the notes stay pending. You can still send other notes to a replacement Main or a background Pi.

The Hunk window disables the `send-to-pi` extension only for itself, so the old picker cannot send the same notes twice.

## Notes

- Review notes stay in Hunk. The Pi side sees them as a follow-up message, not as a Hunk write.
- Background handoffs for a worktree run one at a time within a single Hunk window. Separate review windows do not coordinate. Do not run edits to the same files concurrently from separate reviews.
- Background replies come back as an Agent Note in the reviewed thread. The notes are already delivered to the background conversation even if that reply fails.
