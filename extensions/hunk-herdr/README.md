# hunk-herdr

[繁體中文](README.zh-TW.md)

Opens this Pi session's working diff in a new Herdr tab, and carries Hunk review notes back to Pi.

Requires Herdr Desktop and Hunk 0.25.0 or later on the PATH that started Pi.

## Open the review

Run `/hunk-herdr` in a Herdr terminal. pi-extras opens `hunk diff` in a new tab in the space that holds the calling terminal, with `folder` set to this Pi's working directory. Hunk is resolved to its absolute path from Pi's PATH, so a login shell that does not inherit that PATH still runs the same Hunk.

The tab also gets the only capability that can reach this Pi session. The socket lives in a private temporary directory, and Pi removes it on `/new`, `/reload`, and exit.

## Send notes to Pi

Press Ctrl+Enter in Hunk. If the batch includes new threads, choose where to send them:

- **Main (this Pi)** sends one follow-up to the Pi session that opened the tab.
- **New Pi (background thread)** starts a separate Pi session in the reviewed worktree for each thread. Pi can post an Agent Note reply in Hunk.

After Pi accepts a thread's notes, replies in the same Hunk window go to that Pi session. The picker only applies to new threads in the batch.

Background reuses the launching Pi's Node executable and CLI entry point. It does not need `pi` or `node` on the Herdr Desktop login shell's PATH.

If the original Pi session is offline or no longer matches, Main leaves its notes pending. You can choose another destination only for threads Pi hasn't accepted before.

Main confirms delivery only when the launching Pi starts processing the exact follow-up as a user message. If Pi is busy and the follow-up is still queued when the wait ends, Main cannot confirm it. Hunk leaves the notes pending, but Pi may still process the follow-up. Check the original Pi before retrying.

The Hunk window disables the `send-to-pi` extension only for itself, so the old picker cannot send the same notes twice.

## Notes

- Review notes stay in Hunk. The Pi side sees them as a follow-up message, not as a Hunk write.
- Background handoffs for a worktree run one at a time within a single Hunk window. Separate review windows do not coordinate. Do not run edits to the same files concurrently from separate reviews.
- Background replies come back as an Agent Note in the reviewed thread. The notes are already delivered to the background conversation even if that reply fails.
