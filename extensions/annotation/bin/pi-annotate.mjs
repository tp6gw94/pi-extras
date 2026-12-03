#!/usr/bin/env node
import { join, resolve } from "node:path";
import { KeybindingsManager, ProcessTerminal, setKeybindings, TUI_KEYBINDINGS, TuiAltScreen } from "pi-annotate-tui";
import { AnnotationApp } from "../tui/app.mjs";
import { agentDir } from "../tui/source.mjs";

const USAGE = `Usage: pi-annotate [options]

Standalone Hunk-like annotation TUI for a live Pi session in this directory.

Options:
  --annotation-dir <dir>  Registry directory (default: <agent dir>/annotation)
  --cwd <dir>             Directory whose live Pi to annotate (default: current directory)
  -h, --help              Show this help

Keys:
  Transcript: j/k or ↑/↓ move; d/u or Ctrl+D/U scroll half-page; Enter toggles tool output
              ,/. previous/next message; v visual selection; c draft note
  Notes: j/k or ↓/↑ scroll one row; PgUp/PgDn scroll one page; ,/. previous/next note
         s send with destination; r reply; a append pending notes to the source editor
         e edit or d delete the selected pending note
  Composer: Enter saves a note or sends a reply
  Tab switch panes; R search again; q quit; Esc closes the composer or keeps the anchor
`;

function fail(message) {
	process.stderr.write(`pi-annotate: ${message}\nTry pi-annotate --help.\n`);
	process.exitCode = 2;
}

function parse(argv) {
	const options = {};
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "-h" || arg === "--help") return { help: true };
		const equals = arg.indexOf("=");
		const flag = equals < 0 ? arg : arg.slice(0, equals);
		const inline = equals < 0 ? undefined : arg.slice(equals + 1);
		if (flag !== "--annotation-dir" && flag !== "--cwd") {
			fail(`unknown option ${arg}`);
			return undefined;
		}
		const value = inline ?? argv[++index];
		if (!value) {
			fail(`${flag} needs a directory`);
			return undefined;
		}
		options[flag === "--cwd" ? "cwd" : "annotationDir"] = resolve(value);
	}
	return options;
}

const parsed = parse(process.argv.slice(2));
if (parsed?.help) {
	process.stdout.write(USAGE);
} else if (parsed) {
	if (!process.stdin.isTTY || !process.stdout.isTTY) {
		fail("requires an interactive terminal");
	} else {
		const annotationDir = parsed.annotationDir ?? join(agentDir(), "annotation");
		const cwd = parsed.cwd ?? process.cwd();
		setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, {
			"tui.altScreen.pageUp": [],
			"tui.altScreen.pageDown": [],
		}));
		const tui = new TuiAltScreen(new ProcessTerminal());
		const app = new AnnotationApp({ annotationDir, cwd, tui });
		tui.setLayoutRoot(app);
		tui.setFocus(app);
		const stop = () => {
			app.dispose();
			tui.stop();
		};
		process.once("SIGINT", () => app.finish());
		process.once("SIGTERM", () => app.finish());
		tui.start();
		await app.mount().catch((error) => {
			app.setStatus(error instanceof Error ? error.message : String(error), true);
		});
		await app.done;
		stop();
	}
}
