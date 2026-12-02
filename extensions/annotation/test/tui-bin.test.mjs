import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("../bin/pi-annotate.mjs", import.meta.url));

test("CLI exposes help and rejects unknown options", () => {
	const help = spawnSync(process.execPath, [bin, "--help"], { encoding: "utf8" });
	assert.equal(help.status, 0);
	assert.match(help.stdout, /Usage: pi-annotate/);
	assert.match(help.stdout, /--annotation-dir/);
	assert.match(help.stdout, /--cwd/);

	const unknown = spawnSync(process.execPath, [bin, "--nope"], { encoding: "utf8" });
	assert.equal(unknown.status, 2);
	assert.match(unknown.stderr, /unknown option/);

	const piped = spawnSync(process.execPath, [bin], { encoding: "utf8" });
	assert.equal(piped.status, 2);
	assert.match(piped.stderr, /requires an interactive terminal/);
});

test("CLI is a direct Node executable", () => {
	const source = readFileSync(bin, "utf8");
	assert.match(source, /^#!\/usr\/bin\/env node\n/);
});
