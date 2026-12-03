# hunk-herdr

[繁體中文](README.zh-TW.md)

Opens this Pi session's working diff in a new Herdr tab, and carries Hunk review notes back to Pi.

Requires Herdr Desktop and Hunk 0.25.0 or later on the PATH that started Pi.

## Open the review

Run `/hunk-herdr` in a Herdr terminal. pi-extras opens `hunk diff` in a new tab in the space that holds the calling terminal, with `folder` set to this Pi's working directory. Hunk is resolved to its absolute path from Pi's PATH, so a login shell that does not inherit that PATH still runs the same Hunk.

The tab also gets the only capability that can reach this Pi session. The socket lives in a private temporary directory, and Pi removes it on `/new`, `/reload`, and exit.

## Send notes to Pi

In the Hunk tab, press Ctrl+Enter. Choose one destination:

- **Main (this Pi)** sends every unsent user note as one follow-up to the Pi session that opened the tab. It never guesses from focus or working directory.
- **New Pi (background thread)** starts Pi outside this conversation, in the reviewed worktree, grouped by the note's root thread. It keeps one background conversation per thread and posts an optional Agent Note reply back into that thread.

Background reuses the launching Pi's Node executable and CLI entry point. It does not need `pi` or `node` on the Herdr Desktop login shell's PATH.

If Main reports that Pi is offline or that the session no longer matches, the notes were not sent and you can choose either destination again. Main never redirects to another Pi. If the tab finishes opening after the original Pi session ends, Main is unavailable but you can still choose Background.

Main confirms delivery only when the launching Pi starts processing the exact follow-up as a user message. If Pi is busy and the follow-up is still queued when the wait ends, Main cannot confirm it. The notes remain selectable in Hunk, but the follow-up may still run. Check the original Pi before retrying either destination to avoid duplicate work.

The Hunk window disables the `send-to-pi` extension only for itself, so the old picker cannot send the same notes twice.

## Notes

- Review notes stay in Hunk. The Pi side sees them as a follow-up message, not as a Hunk write.
- Background handoffs for a worktree run one at a time within a single Hunk window. Separate review windows do not coordinate. Do not run edits to the same files concurrently from separate reviews.
- Background replies come back as an Agent Note in the reviewed thread. The notes are already delivered to the background conversation even if that reply fails.
