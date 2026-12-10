import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(import.meta.url);

export function reviewArgv(herdr, argv) {
	return [process.execPath, launcher, herdr, ...argv];
}

function command(herdr, ...args) {
	const output = execFileSync(herdr, args, {
		encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], timeout: 15000,
	});
	const result = JSON.parse(output);
	if (result.error) throw new Error(result.error);
	return result;
}

function findReviewPane(herdr, terminal) {
	for (const space of command(herdr, "ls").spaces) {
		if (space.id.includes("/")) continue;
		for (const tab of space.tabs) {
			const pane = tab.terminals?.find((entry) => entry.terminal === terminal)?.pane;
			if (typeof pane === "string" && pane) return pane;
		}
	}
}

function withHerdr(action) {
	try {
		return action();
	} catch (error) {
		console.error(`Herdr review: ${error.message}`);
	}
}

async function runReview(herdr, executable, args) {
	const terminal = process.env.HC_TERMINAL_ID;
	const original = terminal && withHerdr(() => findReviewPane(herdr, terminal));
	const [code, signal] = await once(spawn(executable, args, { stdio: "inherit" }), "exit");
	if (signal) {
		process.kill(process.pid, signal);
		return;
	}
	process.exitCode = code;
	if (code !== 0 || !terminal) return;
	withHerdr(() => {
		const pane = findReviewPane(herdr, terminal);
		if (pane && (!original || pane === original)) {
			command(herdr, "do", "pane.close", JSON.stringify({ pane }));
		}
	});
}

if (process.argv[1] && resolve(process.argv[1]) === launcher) {
	const [, , herdr, executable, ...args] = process.argv;
	runReview(herdr, executable, args).catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
}
