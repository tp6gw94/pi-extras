import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readlink } from "node:fs/promises";
import { resolve } from "node:path";
import type { Run } from "../hunk-herdr/herdr.ts";

export async function workspaceSha(cwd: string, git: Run): Promise<string | undefined> {
	const head = await git(["rev-parse", "--verify", "HEAD"]);
	if (head.code !== 0) return;
	const diff = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--binary"];
	const [staged, unstaged, untracked] = await Promise.all([
		git([...diff, "--cached", "HEAD", "--", "."]),
		git([...diff, "--", "."]),
		git(["ls-files", "--others", "--exclude-standard", "-z", "--", "."]),
	]);
	if ([staged, unstaged, untracked].some((result) => result.code !== 0)) return;
	const snapshot = createHash("sha256").update(JSON.stringify([head.stdout, staged.stdout, unstaged.stdout]));
	for (const name of untracked.stdout.split("\0").filter(Boolean).sort()) {
		const path = resolve(cwd, name);
		const stat = await lstat(path);
		const contents = createHash("sha256");
		if (stat.isSymbolicLink()) contents.update(await readlink(path, { encoding: "buffer" }));
		else if (stat.isFile()) for await (const chunk of createReadStream(path)) contents.update(chunk);
		else continue;
		snapshot.update(JSON.stringify([name, stat.mode, contents.digest("hex")]));
	}
	return snapshot.digest("hex");
}
