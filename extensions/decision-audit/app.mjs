import { Editor, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "pi-annotate-tui";
import { clean } from "./report.mjs";

const bold = (text) => `\x1b[1m${text}\x1b[22m`;
const fit = (text, width) => truncateToWidth(text, width, "…");
const pad = (text, width) => {
	const clipped = fit(text, width);
	return clipped + " ".repeat(width - visibleWidth(clipped));
};
const wrap = (text, width) => clean(text).split("\n").flatMap((line) => line ? wrapTextWithAnsi(line, width) : [""]);
const statuses = { draft: "草稿", queued: "等待 Main Pi 確認", sent: "已送達", unconfirmed: "送達未確認" };
const editorTheme = { borderColor: (text) => text, selectList: {
	selectedPrefix: bold, selectedText: bold, description: (text) => text, scrollInfo: (text) => text, noMatch: (text) => text,
} };

export class AuditApp {
	constructor(tui, report, client) {
		this.tui = tui;
		this.report = report;
		this.client = client;
		this.selected = this.listTop = this.scroll = this.threadIndex = 0;
		this.notes = [];
		this.workspaceChanged = false;
		this.revision = 0;
		this.status = "";
		this.done = new Promise((resolve) => { this.finish = resolve; });
		this.editor = new Editor(tui, editorTheme);
		this.editor.onSubmit = (text) => { void this.saveDraft(text); };
		this.rows = [];
		this.topicStarts = [];
		for (const [index, finding] of report.findings.entries()) {
			if (finding.topicIndex !== report.findings[index - 1]?.topicIndex) {
				this.rows.push({ topic: finding.topic });
				this.topicStarts.push(index);
			}
			this.rows.push(finding);
		}
	}

	get finding() { return this.report.findings[this.selected]; }
	get threads() { return this.notes.filter((note) => note.findingId === this.finding?.id && !note.replyTo); }

	selectFinding(index) {
		if (index !== undefined && index !== this.selected) {
			this.selected = index;
			this.scroll = this.threadIndex = 0;
		}
	}

	async refresh() {
		if (!this.client || this.request || this.writing) return;
		this.request = true;
		const revision = this.revision;
		try {
			const { notes, workspaceChanged = false } = await this.client("GET", "/notes");
			if (revision !== this.revision) return;
			const changed = JSON.stringify(notes) !== JSON.stringify(this.notes) || workspaceChanged !== this.workspaceChanged || this.offline;
			this.notes = notes;
			this.workspaceChanged = workspaceChanged;
			this.offline = false;
			if (changed) this.tui.requestRender();
		} catch {
			if (revision === this.revision && !this.offline) {
				this.offline = true;
				this.tui.requestRender();
			}
		} finally { this.request = false; }
	}

	async update(path, body, onSuccess) {
		if (this.writing) return;
		this.writing = true;
		this.revision++;
		try {
			const result = await this.client("POST", path, body);
			this.notes = result.notes;
			this.workspaceChanged = result.workspaceChanged ?? false;
			onSuccess(result);
		} catch (error) {
			this.status = `無法完成：${error.message}`;
		} finally {
			this.writing = false;
			this.tui.requestRender();
		}
	}

	async saveDraft(text) {
		if (!this.composer || !text.trim()) return;
		const { findingId, replyTo } = this.composer;
		await this.update("/notes", { findingId, text, replyTo }, ({ noteId }) => {
			this.composer = undefined;
			this.editor.focused = false;
			if (!replyTo) this.threadIndex = this.threads.findIndex((note) => note.id === noteId);
			this.showNotes = true;
			this.status = "草稿已儲存。Ctrl+Enter 送給 Main Pi。";
		});
	}

	handleInput(data) {
		const key = (name) => matchesKey(data, name);
		if (key("ctrl+c")) { this.finish(); return; }
		if (this.composer) {
			if (key("escape") && !this.writing) { this.composer = undefined; this.editor.focused = false; }
			else if (!this.writing) this.editor.handleInput(data);
		} else if (this.confirm) {
			if (key("escape")) this.confirm = false;
			else if (key("enter")) {
				this.confirm = false;
				void this.update("/send", undefined, ({ notes }) => {
					this.status = notes.some((note) => note.status === "queued") ? "已交給 Main Pi 排隊。" : "Main Pi 已收到留言。";
				});
			}
		} else if (data === "q" || key("escape")) this.finish();
		else if (data === "j" || key("down") || data === "k" || key("up")) {
			const delta = data === "j" || key("down") ? 1 : -1;
			this.selectFinding(Math.max(0, Math.min(this.report.findings.length - 1, this.selected + delta)));
		} else if (key("d") || key("u")) {
			const topic = this.topicStarts.findLastIndex((index) => index <= this.selected);
			this.selectFinding(this.topicStarts[topic + (key("d") ? 1 : -1)]);
		} else if (key("pageDown")) this.scroll += this.pageSize;
		else if (key("pageUp")) this.scroll -= this.pageSize;
		else if (key("tab") && this.threads.length) this.scroll = this.scroll >= this.notesTop ? 0 : this.notesTop;
		else if ((data === "[" || data === "]") && this.threads.length) {
			this.threadIndex = Math.min(this.threads.length - 1, Math.max(0, this.threadIndex + (data === "]" ? 1 : -1)));
			this.scroll = this.notesRow;
		} else if (this.client && this.finding && (data === "c" || data === "r")) {
			const replyTo = data === "r" ? this.threads[this.threadIndex]?.id : undefined;
			if (data === "r" && !replyTo) this.status = "這筆決策還沒有留言串。按 c 新增。";
			else if (!this.offline) {
				this.composer = { findingId: this.finding.id, replyTo };
				this.editor.setText("");
				this.editor.focused = true;
			}
		} else if (this.client && (key("ctrl+enter") || data === "s")) {
			if (this.notes.some((note) => note.status === "draft") && !this.offline) this.confirm = true;
			else this.status = "沒有可送出的草稿。";
		}
		this.tui.requestRender();
	}

	render(width) {
		const height = this.tui.terminal.rows;
		if (width < 42 || height < 9) return [fit("請放大終端視窗到至少 42 × 9。", width)];
		const finding = this.finding;
		if (!finding) return [bold("決策稽核"), "這份報告沒有可查看的項目。", "q 離開"];
		const left = Math.min(48, Math.floor(width / 3));
		const right = width - left - 3;
		const noteCounts = new Map();
		let draftCount = 0;
		for (const note of this.notes) {
			noteCounts.set(note.findingId, (noteCounts.get(note.findingId) ?? 0) + 1);
			if (note.status === "draft") draftCount++;
		}
		const status = this.offline ? "Main Pi 已離線。此分頁不會改送到其他 Pi。" : this.status;
		const dialog = this.confirm ? [`送出 ${draftCount} 則草稿 → Main (this Pi)？ Enter 確認 · Esc 取消`] : this.composer
			? [`${this.composer.findingId} ${this.composer.replyTo ? "回覆" : "留言"} · Enter 儲存草稿 · Esc 取消`, ...this.editor.render(width).slice(0, Math.floor(height / 2))]
			: undefined;
		const footer = dialog ?? ["", ...(this.workspaceChanged ? ["Git 檔案自開啟報告後已有變更。要重跑請用 /decision-audit-herdr refresh。"] : []), ...(status ? [clean(status)] : [])];
		const bodyHeight = height - 2 - footer.length;
		this.pageSize = Math.max(1, bodyHeight - 1);
		const currentRow = this.rows.indexOf(finding);
		this.listTop = Math.max(0, Math.min(this.listTop, currentRow), currentRow - bodyHeight + 1);
		const detail = wrap(finding.title, right).map(bold);
		for (const [label, content] of finding.fields) detail.push("", bold(label), ...wrap(content, right));
		const threads = this.threads;
		this.notesRow = detail.length;
		if (threads.length) {
			const root = threads[this.threadIndex] ?? threads[0];
			detail.push("", bold(`留言串 ${threads.indexOf(root) + 1}/${threads.length} · [ / ] 切換 · r 回覆`));
			const belongs = new Set([root.id]);
			for (const note of this.notes) {
				if (note.id !== root.id && !belongs.has(note.replyTo)) continue;
				belongs.add(note.id);
				detail.push(bold(note.author === "pi" ? "Main Pi" : `你 · ${statuses[note.status]}`), ...wrap(note.text, right), "");
			}
		}
		detail.push("", bold("報告範圍"), ...wrap(this.report.scope, right));
		const limit = Math.max(0, detail.length - bodyHeight);
		this.notesTop = Math.min(this.notesRow, limit);
		if (this.showNotes) { this.scroll = this.notesTop; this.showNotes = false; }
		this.scroll = Math.max(0, Math.min(this.scroll, limit));
		if (!dialog) {
			const scrollHint = limit ? `PgUp/PgDn 捲右欄 ${this.scroll + 1}–${this.scroll + bodyHeight}/${detail.length}` : "右欄已完整顯示";
			const actions = this.client ? "c 留言  Ctrl+Enter 或 s 送出  q 離開" : "q 離開";
			footer[0] = `j/k 逐筆  d/u 跳主題  ${scrollHint}  ${actions}`;
		}
		const body = Array.from({ length: bodyHeight }, (_, index) => {
			const row = this.rows[this.listTop + index];
			let label = "";
			if (row?.id) {
				const selected = row === finding;
				const count = noteCounts.get(row.id);
				const mark = (count ? `${count}*` : "").padStart(3);
				const title = row.title.replace(/\s+/g, " ");
				label = selected ? bold(`> ${mark} ${title}`) : `  ${count ? bold(mark) : mark} ${title}`;
			} else if (row) {
				label = bold(row.topic.replace(/\s+/g, " "));
			}
			return `${pad(label, left)} │ ${detail[this.scroll + index] ?? ""}`;
		});
		return [`${pad(bold("決策稽核"), left)} │ ${fit(bold(`${finding.topic.replace(/\s+/g, " ")} · ${this.selected + 1}/${this.report.findings.length}`), right)}`,
			"─".repeat(width), ...body, ...footer].map((line) => fit(line, width));
	}

	invalidate() { this.editor.invalidate(); }
}
