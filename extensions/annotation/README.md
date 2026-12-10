# Pi annotation

Annotate a live Pi conversation in a terminal app. You read the transcript, add notes, and send them to Pi without leaving your terminal. The app connects to the Pi session that runs in the same working directory, so it reads the conversation as it grows.

`/annotate-herdr` opens the app in a normal Herdr terminal tab. You do not need to install a Herdr mod.

## Install

Use Node.js 22.19 or later. To use `/annotate-herdr`, install Herdr Desktop.

Install `pi-extras` in Pi with `pi install git:github.com/tp6gw94/pi-extras` if it is not already installed.

An npm install of `pi-extras` puts `pi-annotate` on your `PATH`.

In a Git checkout, install the package dependencies once, then run the app from the checkout:

```sh
npm install
node extensions/annotation/bin/pi-annotate.mjs
```

## Start the app

Run `pi-annotate` in a terminal. The app annotates the live Pi session whose working directory is the directory you started it in. Pass `--cwd <dir>` to annotate a Pi session in another directory, and `--annotation-dir <dir>` to use a different registry directory.

The app scans for live Pi sessions in that exact directory. It does not look in parent or child directories. If one session is live, the app connects to it. If several are live, the app shows a picker.

If no session appears, the app says so. Start Pi in that directory, or run `/reload` in the Pi session that was already running, then search again. Pi publishes a session to the app when the annotation extension loads.

### Open the app in Herdr

Run `/annotate-herdr` in a local Pi session in Herdr Desktop. The command opens a Herdr terminal tab that runs the app with the source session's working directory. Run the command again to return to the running app. The Pi you select in the app stays selected when you move focus to another pane.

If you opened the app with `/annotate-herdr`, press `q` to quit and close its review pane. Herdr closes the tab only if that was its last pane.

To open the tab yourself, use the Herdr CLI. The binary path must be absolute:

```sh
herdr-app do tab.new --name "Pi Annotation" --folder "$PWD" --argv '["/absolute/path/to/pi-annotate"]'
```

## Annotate the conversation

The message list is on the left in a wide terminal. On a narrow terminal, the transcript takes the full width. Notes and short Pi replies appear under the lines they refer to. Press `Tab` to read the full note and its replies.

- `j` and `k` move by line. `,` and `.` jump between messages. `{` and `}` jump between notes.
- `c` comments on the current line. To select multiple lines, press `v` first. `Ctrl+S` saves without sending.
- `E` edits a pending note, `D` deletes it, and `R` replies to an existing thread. Press `Ctrl+Enter` in the reply editor to send it to the same session.
- `a` shows or hides Pi-authored notes in the transcript. Press `?` for the rest of the shortcuts.

## Send notes to Pi

Press `S` or `Ctrl+Enter` in the review to send all pending notes as one message to the original Pi session. Notes already sent, assigned to a thread, or appended to the Pi editor are not sent again. If the quoted source text changed, the note stays pending. Press `A` to append pending notes to the Pi editor without sending.

To send one note, press `s` and choose a destination:

- **Original** sends the note to the Pi session you are reading.
- **New session** starts a clean Pi session with the note and any quoted text. It does not copy the source conversation.
- **Fork session** starts a child Pi session with the current branch and the note.

Replies go to the same Pi session and appear in the same thread, even after you reopen the app. A different thread can use a different destination.

## Notes from the legacy Herdr mod

Notes that the old Herdr mod saved stay in their existing per-session data paths. The app reads them.

Drafts that exist only in the mod's local storage do not move to the TUI.

The package keeps the old mod and installer for rollback. The new `/annotate-herdr` command does not launch the mod or change your Herdr configuration.
