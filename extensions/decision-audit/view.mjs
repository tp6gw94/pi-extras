import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { KeybindingsManager, ProcessTerminal, setKeybindings, TUI_KEYBINDINGS, TuiAltScreen } from "pi-annotate-tui";
import { AuditApp } from "./app.mjs";
import { parseReport } from "./report.mjs";

const [path, socketPath] = process.argv.slice(2);
if (path === "--help" || path === "-h") {
	process.stdout.write("Usage: node view.mjs <report.json>\nOpen through /decision-audit-herdr to send notes to Main Pi.\n");
} else {
	try {
		if (!path || !process.stdin.isTTY || !process.stdout.isTTY) throw new Error("需要在互動式終端指定決策稽核 JSON。");
		const report = parseReport(await readFile(path, "utf8"));
		const client = socketPath ? (method, route, data) => new Promise((resolve, reject) => {
			const call = request({ socketPath, path: route, method }, (response) => {
				let text = "";
				response.setEncoding("utf8");
				response.on("data", (chunk) => { text += chunk; });
				response.on("error", reject);
				response.on("end", () => {
					try {
						const value = JSON.parse(text);
						if (response.statusCode !== 200) throw new Error(value.error);
						resolve(value);
					} catch (error) { reject(error); }
				});
			});
			call.setTimeout(5000, () => call.destroy(new Error("Main Pi 未回應。")));
			call.on("error", reject);
			call.end(data === undefined ? undefined : JSON.stringify(data));
		}) : undefined;

		setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.altScreen.pageUp": [], "tui.altScreen.pageDown": [] }));
		const tui = new TuiAltScreen(new ProcessTerminal());
		const app = new AuditApp(tui, report, client);
		tui.setLayoutRoot(app);
		tui.setFocus(app);
		process.once("SIGINT", app.finish);
		process.once("SIGTERM", app.finish);
		tui.start();
		const poll = client && setInterval(() => { void app.refresh(); }, 1000);
		try {
			void app.refresh();
			await app.done;
		} finally {
			clearInterval(poll);
			tui.stop();
		}
	} catch (error) {
		process.stderr.write(`Decision Audit: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	}
}
