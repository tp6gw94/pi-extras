import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { CURSOR_MARKER, Editor, SelectList, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "pi-annotate-tui";
import {
	REVIEW_POLL_MS,
	SOURCE_POLL_MS,
	createReviewClient,
	discoverSources,
	lineAnchor,
	noteDestination,
	quoteLines,
	safeText,
	sourceName,
} from "./source.mjs";
import { deliverableNotes, sendRequest } from "../herdr-mod/model.js";
import { markdownTextLines, plainRow } from "./markdown.mjs";

const ESC = "\u001b[";
const paint = (code, text) => `${ESC}${code}m${text}${ESC}0m`;
const accent = (text) => paint("36", text);
const bold = (text) => paint("1", text);
const dim = (text) => paint("2", text);
const errorPaint = (text) => paint("31", text);
const success = (text) => paint("32", text);
const selected = (text) => paint("7", text);
const warning = (text) => paint("33", text);
const inlineNoteLabels = { pending: "Pending", thread: "You", sent: "Sent", appended: "In editor", agent: "Pi" };

const selectTheme = {
	selectedPrefix: (text) => accent(text),
	selectedText: (text) => selected(text),
	description: (text) => dim(text),
	scrollInfo: (text) => dim(text),
	noMatch: (text) => dim(text),
};

const editorTheme = {
	borderColor: (text) => dim(text),
	selectList: selectTheme,
};

function fit(text, width) {
	return truncateToWidth(text, Math.max(0, width), "…");
}

function pad(text, width) {
	const clipped = fit(text, width);
	const rest = width - visibleWidth(clipped);
	return rest > 0 ? `${clipped}${" ".repeat(rest)}` : clipped;
}

function wrapped(text, width) {
	if (width <= 0) return [""];
	return safeText(text)
		.split("\n")
		.flatMap((line) => (line === "" ? [""] : wrapTextWithAnsi(line, width).map((part) => part.replace(/\s+$/, ""))));
}

function wrappedMarkdown(text, width) {
	if (width <= 0) return [""];
	return markdownTextLines(String(text ?? "").replace(/\r\n?/g, "\n")).flatMap((line) =>
		line === "" ? [""] : wrapTextWithAnsi(line, width).map((part) => part.replace(/\s+$/, "")),
	);
}

function readingLength(text) {
	return stripVTControlCharacters(text).replace(/\s/g, "").length;
}

function compactText(text) {
	return safeText(text).replace(/\s+/g, " ").trim();
}

function clipPlain(text, limit) {
	const clean = compactText(text);
	return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

function toolLabel(text, width) {
	const label = compactText(text);
	const suffix = label.match(/ · \d+ lines?$/)?.[0];
	return suffix ? fit(label.slice(0, -suffix.length), width - visibleWidth(suffix)) + suffix : fit(label, width);
}

function shortId(id) {
	return typeof id === "string" ? id.slice(0, 8) : "";
}

function statusLabel(note) {
	switch (note.status) {
		case "pending":
			return "pending";
		case "appended":
			return "appended to editor";
		case "sent":
			return `sent to ${noteDestination(note)}`;
		case "thread":
			return `thread · ${noteDestination(note)}`;
		case "agent":
			return `Pi · ${note.author?.kind ?? "agent"}`;
		default:
			return String(note.status ?? "note");
	}
}

export class AnnotationApp {
	constructor(options) {
		this.annotationDir = options.annotationDir;
		this.cwd = options.cwd;
		this.tui = options.tui;
		this.fetchImpl = options.fetchImpl ?? fetch;
		this.pollMs = options.pollMs ?? REVIEW_POLL_MS;
		this.sourcePollMs = options.sourcePollMs ?? SOURCE_POLL_MS;
		this.done = new Promise((resolve) => {
			this.resolveDone = resolve;
		});
		this.target = undefined;
		this.client = undefined;
		this.connected = false;
		this.generation = 0;
		this.sourceGeneration = 0;
		this.polling = false;
		this.pollToken = 0;
		this.refreshing = false;
		this.items = [];
		this.markdownLines = new WeakMap();
		this.wrappedItems = new WeakMap();
		this.flatEntriesCache = undefined;
		this.visualCache = undefined;
		this.notes = [];
		this.inlineNotes = [];
		this.inlineNoteKey = "[]";
		this.showAgentNotes = true;
		this.expandedTools = new Set();
		this.itemIndex = 0;
		this.lineIndex = 0;
		this.noteIndex = 0;
		this.focus = "transcript";
		this.scroll = 0;
		this.readingAnchor = undefined;
		this.transcriptWidth = 0;
		this.resetNoteScroll();
		this.visualStart = undefined;
		this.draft = undefined;
		this.picker = undefined;
		this.help = false;
		this.busy = false;
		this.status = "Looking for a live Pi in this directory…";
		this.failed = false;
		this.persistedAnchor = undefined;
		this.transcriptViewport = 10;
		this.notesViewport = 8;
		this.pollTimer = undefined;
		this.sourceTimer = undefined;
		this.controller = new AbortController();
		this.editor = new Editor(this.tui, editorTheme);
		this.editor.focused = true;
		this.editor.onSubmit = (text) => {
			if (!this.draft) return;
			if (this.draft.mode === "reply") void this.sendReply(text);
			else void this.saveDraft(text);
		};
	}

	async mount() {
		this.startSourceTimer();
		await this.refreshSources();
	}

	dispose() {
		this.generation += 1;
		this.sourceGeneration += 1;
		this.controller.abort();
		clearInterval(this.pollTimer);
		clearInterval(this.sourceTimer);
		this.pollTimer = undefined;
		this.sourceTimer = undefined;
	}

	finish() {
		this.dispose();
		this.resolveDone();
	}

	setStatus(text, failed = false) {
		this.status = safeText(text);
		this.failed = failed;
		this.tui.requestRender();
	}

	startSourceTimer() {
		clearInterval(this.sourceTimer);
		this.sourceTimer = undefined;
		if (!this.target && this.sourcePollMs > 0) {
			this.sourceTimer = setInterval(() => void this.refreshSources(), this.sourcePollMs);
			this.sourceTimer.unref?.();
		}
	}

	startPollTimer() {
		clearInterval(this.pollTimer);
		this.pollTimer = undefined;
		if (this.target && this.pollMs > 0) {
			this.pollTimer = setInterval(() => void this.poll(), this.pollMs);
			this.pollTimer.unref?.();
		}
	}

	async refreshSources() {
		if (this.refreshing || this.target || this.picker?.kind === "source") return;
		this.refreshing = true;
		const generation = ++this.sourceGeneration;
		try {
			const sources = await discoverSources(this.annotationDir, this.cwd, this.fetchImpl, this.controller.signal);
			if (generation !== this.sourceGeneration || this.target) return;
			if (sources.length === 0) {
				this.setStatus("No live Pi here. Start Pi in this directory with annotation enabled, then press R.", true);
				return;
			}
			if (sources.length === 1) {
				await this.connect(sources[0]);
				return;
			}
			this.openSourcePicker(sources);
		} finally {
			this.refreshing = false;
		}
	}

	openSourcePicker(sources) {
		const list = new SelectList(
			sources.map((source, index) => ({
				value: String(index),
				label: sourceName(source),
				description: `${safeText(source.sessionId).slice(-8)} · :${safeText(source.port)}`,
			})),
			Math.min(8, sources.length),
			selectTheme,
		);
		list.onSelect = (item) => {
			this.picker = undefined;
			void this.connect(sources[Number(item.value)]);
		};
		list.onCancel = () => {
			this.picker = undefined;
			clearInterval(this.sourceTimer);
			this.setStatus("Press R to search for live Pi sessions.");
		};
		this.picker = { kind: "source", title: "Select the live Pi to annotate", list };
		this.setStatus(`${sources.length} live Pi sessions here. Choose one.`);
	}

	async connect(source) {
		this.generation += 1;
		this.pollToken += 1;
		this.polling = false;
		const generation = this.generation;
		this.target = source;
		this.client = createReviewClient(source, this.fetchImpl, this.controller.signal);
		this.connected = false;
		this.draft = undefined;
		this.visualStart = undefined;
		this.items = [];
		this.applyNotes([], true);
		this.expandedTools.clear();
		this.itemIndex = 0;
		this.lineIndex = 0;
		this.noteIndex = 0;
		this.resetNoteScroll();
		this.setScroll(0);
		this.picker = undefined;
		this.tui.terminal.setTitle?.(`Pi annotate · ${sourceName(source)}`);
		this.setStatus(`Connecting to ${sourceName(source)}…`);
		try {
			const [snapshot, review] = await Promise.all([this.client.snapshot(), this.client.review()]);
			if (generation !== this.generation) return;
			this.applySnapshot(snapshot, true);
			this.applyNotes(review.notes, true);
			this.connected = true;
			this.setStatus("");
			this.startPollTimer();
			this.startSourceTimer();
		} catch (error) {
			if (generation !== this.generation) return;
			this.disconnect(error instanceof Error ? error.message : String(error));
		}
	}

	disconnect(message, keepTarget = false) {
		this.generation += 1;
		this.pollToken += 1;
		this.polling = false;
		this.connected = false;
		if (!keepTarget) {
			this.target = undefined;
			this.client = undefined;
		}
		clearInterval(this.pollTimer);
		this.pollTimer = undefined;
		clearInterval(this.sourceTimer);
		const recovery = keepTarget && this.target ? ` Press Ctrl+R to reconnect to ${sourceName(this.target)}.` : " Press R to search again.";
		this.setStatus(`${message}${recovery}`, true);
	}

	async reconnect() {
		const source = this.target;
		if (!source || this.connected) return;
		this.generation += 1;
		this.pollToken += 1;
		const generation = this.generation;
		this.setStatus(`Reconnecting to ${sourceName(source)}…`);
		try {
			const available = await discoverSources(this.annotationDir, this.cwd, this.fetchImpl, this.controller.signal);
			if (generation !== this.generation) return;
			const next = available.find(candidate => candidate.sessionId === source.sessionId && candidate.port === source.port && candidate.token === source.token);
			if (!next) throw new Error("The original Pi connection is no longer available.");
			this.target = next;
			this.client = createReviewClient(next, this.fetchImpl, this.controller.signal);
			const [snapshot, review] = await Promise.all([this.client.snapshot(), this.client.review()]);
			if (generation !== this.generation) return;
			this.applySnapshot(snapshot, true);
			this.applyNotes(review.notes, true);
			this.connected = true;
			this.setStatus("Reconnected.");
			this.startPollTimer();
		} catch (error) {
			if (generation !== this.generation) return;
			this.disconnect(error instanceof Error ? error.message : String(error), true);
		}
	}

	applySnapshot(snapshot, resetPosition = false) {
		const previousItems = this.items;
		const previousId = previousItems[this.itemIndex]?.id;
		const items = snapshot.items.map((item, index) => {
			const next = { id: String(item.id), kind: String(item.kind), label: safeText(item.label), text: item.text };
			const previous = previousItems[index];
			return previous && previous.id === next.id && previous.kind === next.kind && previous.label === next.label && previous.text === next.text
				? previous
				: next;
		});
		const unchanged = !resetPosition && previousItems.length === items.length && items.every((item, index) => item === previousItems[index]);
		const { transcriptWidth: width, transcriptViewport: height, visualCache: previousLayout } = this;
		const remap = !resetPosition && !unchanged && previousLayout?.items === previousItems && previousLayout.width === width;
		const keepSelectionVisible = remap && this.selectionVisible(previousLayout, height);
		this.items = unchanged ? previousItems : items;
		if (resetPosition) {
			this.itemIndex = 0;
			this.lineIndex = items[0] && this.collapsed(items[0]) ? -1 : 0;
			this.setScroll(0);
		} else {
			const found = this.items.findIndex((item) => item.id === previousId);
			this.itemIndex = found >= 0 ? found : Math.max(0, Math.min(this.itemIndex, this.items.length - 1));
			const item = this.items[this.itemIndex];
			if (item && this.collapsed(item)) this.lineIndex = -1;
			else {
				const lines = item?.text.split("\n").length ?? 1;
				this.lineIndex = Math.max(0, Math.min(this.lineIndex, lines - 1));
			}
		}
		if (remap) {
			const layout = this.visualRows(width);
			this.remapScroll(previousLayout, layout);
			if (keepSelectionVisible) this.restoreSelectionVisibility(layout, height);
		}
	}

	applyNotes(notes, resetPosition = false) {
		const previousId = this.notes[this.noteIndex]?.id;
		this.notes = Array.isArray(notes) ? notes : [];
		if (resetPosition) {
			this.noteIndex = 0;
			this.resetNoteScroll();
		} else {
			const found = this.notes.findIndex((note) => note.id === previousId);
			this.noteIndex = found >= 0 ? found : Math.max(0, Math.min(this.noteIndex, this.notes.length - 1));
			if (found < 0) this.resetNoteScroll();
		}
		this.updateInlineNotes();
	}

	updateInlineNotes() {
		const inline = this.notes.flatMap((note) => {
			if (!note.anchor || (note.status === "agent" && !this.showAgentNotes)) return [];
			const label = inlineNoteLabels[note.status];
			const turn = note.status === "thread" ? note.turns.at(-1) : undefined;
			const answer = turn?.status === "running"
				? turn.receiptUnconfirmed ? "receipt unconfirmed, still waiting…" : "thinking…"
				: turn && clipPlain(turn.status === "completed" ? turn.reply : turn.error, 100);
			return [{ id: note.id, anchor: note.anchor, label, preview: clipPlain(note.text, 100), answer }];
		});
		const key = JSON.stringify(inline);
		if (key === this.inlineNoteKey) return;
		this.inlineNoteKey = key;
		this.inlineNotes = inline;
		const previous = this.visualCache;
		if (previous?.items === this.items) {
			const keepSelectionVisible = this.selectionVisible(previous, this.transcriptViewport);
			const layout = this.visualRows(previous.width);
			this.remapScroll(previous, layout);
			if (keepSelectionVisible) this.restoreSelectionVisibility(layout, this.transcriptViewport);
		}
	}

	async poll() {
		if (this.polling || !this.connected || this.busy) return;
		this.polling = true;
		const token = ++this.pollToken;
		const generation = this.generation;
		const current = () => generation === this.generation && token === this.pollToken;
		try {
			const [snapshot, review] = await Promise.all([this.client.snapshot(), this.client.review()]);
			if (!current()) return;
			this.applySnapshot(snapshot);
			this.applyNotes(review.notes);
			this.tui.requestRender();
		} catch (error) {
			if (current()) this.disconnect(error instanceof Error ? error.message : String(error), true);
		} finally {
			if (this.pollToken === token) this.polling = false;
		}
	}

	collapsed(item) {
		return item.kind === "tool" && !this.expandedTools.has(item.id);
	}

	flatEntries() {
		if (this.flatEntriesCache?.items === this.items) return this.flatEntriesCache.entries;
		const entries = [];
		const starts = [];
		for (const [itemIndex, item] of this.items.entries()) {
			starts.push(entries.length);
			const collapsed = this.collapsed(item);
			entries.push({ type: "head", item, itemIndex, lineIndex: -1, collapsed, selectable: collapsed });
			if (collapsed) continue;
			for (const [lineIndex, text] of item.text.split("\n").entries()) {
				entries.push({ type: "line", item, itemIndex, lineIndex, text, selectable: true });
			}
		}
		this.flatEntriesCache = { items: this.items, entries, starts };
		return entries;
	}

	visualRows(width = this.transcriptWidth || this.tui.terminal.columns || 80) {
		const entries = this.flatEntries();
		if (this.visualCache?.entries === entries && this.visualCache.width === width && this.visualCache.inlineNotes === this.inlineNotes) return this.visualCache;
		if (this.visualCache?.entries !== entries) this.readingAnchor = undefined;
		const notesByEntry = new Map();
		if (this.inlineNotes.length) {
			const indices = new Map(this.items.map((item, index) => [item.id, index]));
			for (const note of this.inlineNotes) {
				const { itemId, start, end, sourceText, quote } = note.anchor;
				const itemIndex = indices.get(itemId);
				const item = this.items[itemIndex];
				if (!item || item.text.slice(start, end) !== (sourceText ?? quote)) continue;
				const firstEntry = this.flatEntriesCache.starts[itemIndex];
				const index = this.collapsed(item) ? firstEntry : firstEntry + item.text.slice(0, start).split("\n").length;
				const group = notesByEntry.get(index);
				if (group) group.push(note);
				else notesByEntry.set(index, [note]);
			}
			for (const group of notesByEntry.values()) group.sort((left, right) => left.anchor.start - right.anchor.start);
		}
		const rows = [];
		const starts = [];
		const ends = [];
		let numberWidth = 4;
		for (const entry of entries) if (entry.type === "line") numberWidth = Math.max(numberWidth, String(entry.lineIndex + 1).length + 2);
		const contentWidth = Math.max(1, width - numberWidth);
		let fragmentsByLine;
		for (const [entryIndex, entry] of entries.entries()) {
			starts.push(rows.length);
			if (entry.type === "head") {
				rows.push({ entryIndex });
				if (!entry.collapsed) {
					let wrappedItem = this.wrappedItems.get(entry.item);
					if (wrappedItem?.width !== contentWidth) {
						wrappedItem = { width: contentWidth, fragmentsByLine: [] };
						this.wrappedItems.set(entry.item, wrappedItem);
					}
					fragmentsByLine = wrappedItem.fragmentsByLine;
				}
			} else {
				let fragments = fragmentsByLine[entry.lineIndex];
				if (!fragments) {
					let text;
					if (entry.item.kind === "tool") {
						text = plainRow(entry.text);
					} else {
						let lines = this.markdownLines.get(entry.item);
						if (!lines) {
							lines = markdownTextLines(entry.item.text);
							this.markdownLines.set(entry.item, lines);
						}
						text = lines[entry.lineIndex];
					}
					fragments = wrapTextWithAnsi(text, contentWidth);
					fragmentsByLine[entry.lineIndex] = fragments;
				}
				for (const [fragmentIndex, text] of fragments.entries()) rows.push({ entryIndex, fragmentIndex, text });
			}
			ends.push(rows.length);
			for (const note of notesByEntry.get(entryIndex) ?? []) {
				rows.push({ entryIndex, note });
				if (note.answer) rows.push({ entryIndex, note, answer: true });
			}
		}
		starts.push(rows.length);
		this.visualCache = { items: this.items, entries, width, rows, starts, ends, numberWidth, notesByEntry, inlineNotes: this.inlineNotes };
		return this.visualCache;
	}

	setScroll(scroll) {
		if (scroll !== this.scroll) this.readingAnchor = undefined;
		this.scroll = scroll;
	}

	remapScroll(previousLayout, { entries, starts, ends, rows, width }) {
		const row = previousLayout.rows[this.scroll];
		if (!row) return;
		const { item, lineIndex } = previousLayout.entries[row.entryIndex];
		const index = entries.findIndex((entry) => entry.item.id === item.id && entry.lineIndex === lineIndex);
		if (index < 0) return;
		if (row.note) {
			const next = rows.slice(ends[index], starts[index + 1]).findIndex(({ note, answer }) => note.id === row.note.id && answer === row.answer);
			this.setScroll(next < 0 ? starts[index] : ends[index] + next);
			return;
		}
		if (width !== previousLayout.width && entries === previousLayout.entries && row.fragmentIndex !== undefined) {
			const anchor = this.readingAnchor;
			this.readingAnchor = undefined;
			let offset = 0;
			if (anchor?.row === row) offset = anchor.offset;
			else {
				for (let i = previousLayout.starts[row.entryIndex]; i < this.scroll; i++) {
					offset += readingLength(previousLayout.rows[i].text);
				}
			}
			let end = 0;
			for (let i = starts[index]; i < ends[index]; i++) {
				end += readingLength(rows[i].text);
				if (offset >= end) continue;
				this.setScroll(i);
				this.readingAnchor = { row: rows[i], offset };
				return;
			}
		}
		this.setScroll(Math.min(starts[index] + (row.fragmentIndex ?? 0), ends[index] - 1));
	}

	selectedGlobalLine() {
		this.flatEntries();
		const start = this.flatEntriesCache.starts[this.itemIndex];
		return start === undefined ? 0 : start + this.lineIndex + 1;
	}

	selectionVisible({ starts, ends }, height) {
		const line = this.selectedGlobalLine();
		return starts[line] < this.scroll + height && ends[line] > this.scroll;
	}

	restoreSelectionVisibility(layout, height) {
		if (!this.selectionVisible(layout, height)) this.revealSelection(layout, height);
	}

	revealSelection({ starts, ends }, height) {
		const line = this.selectedGlobalLine();
		const start = starts[line];
		const end = ends[line];
		if (end === undefined) return;
		const bottom = this.scroll + height;
		if (end - start > height) {
			if (end <= this.scroll || start >= bottom) this.setScroll(start);
		} else if (start < this.scroll) this.setScroll(start);
		else if (end > bottom) this.setScroll(end - height);
	}

	ensureSelection() {
		this.revealSelection(this.visualRows(), this.transcriptViewport);
	}

	moveLine(delta) {
		if (this.items.length === 0) return;
		if (this.visualStart && this.visualStart.itemIndex !== this.itemIndex) this.visualStart = { itemIndex: this.itemIndex, lineIndex: this.lineIndex };
		const entries = this.flatEntries();
		const current = this.selectedGlobalLine();
		const entry = entries[current];
		const hasSelection = entry.selectable && entry.itemIndex === this.itemIndex && entry.lineIndex === this.lineIndex;
		const step = hasSelection ? delta : 1;
		let next = hasSelection ? current + step : 0;
		while (next >= 0 && next < entries.length && !entries[next].selectable) next += step;
		const row = entries[next] ?? entry;
		this.itemIndex = row.itemIndex;
		this.lineIndex = row.lineIndex;
		if (this.visualStart && this.visualStart.itemIndex !== this.itemIndex) {
			this.visualStart = { itemIndex: this.itemIndex, lineIndex: this.lineIndex };
		}
		this.ensureSelection();
	}

	moveItem(delta) {
		if (this.items.length === 0) return;
		let next = this.itemIndex;
		for (;;) {
			next += delta;
			if (next < 0 || next >= this.items.length) return;
			const item = this.items[next];
			if (!this.collapsed(item)) break;
		}
		this.itemIndex = next;
		this.lineIndex = 0;
		this.visualStart = undefined;
		this.ensureSelection();
	}

	scrollPage(direction, half = false) {
		const { rows } = this.visualRows();
		const height = Math.max(1, this.transcriptViewport);
		const page = half ? Math.max(1, Math.floor(height / 2)) : height;
		const maxScroll = Math.max(0, rows.length - height);
		this.setScroll(Math.max(0, Math.min(maxScroll, this.scroll + direction * page)));
	}

	resetNoteScroll() {
		this.noteOffset = 0;
		this.noteScrollDeltas = [];
	}

	selectNote(index) {
		if (index < 0 || index === this.noteIndex) return;
		this.noteIndex = index;
		this.resetNoteScroll();
	}

	moveNote(delta) {
		this.selectNote(Math.max(0, Math.min(this.notes.length - 1, this.noteIndex + delta)));
	}

	selectedNote() {
		return this.notes[this.noteIndex];
	}

	activeNote() {
		if (this.focus === "notes") return this.selectedNote();
		const group = this.visualRows().notesByEntry.get(this.selectedGlobalLine());
		if (!group) return undefined;
		const selected = this.selectedNote();
		return group.some(({ id }) => id === selected?.id) ? selected : this.notes.find(({ id }) => id === group[0].id);
	}

	jumpToNote(delta) {
		if (this.focus === "notes") {
			this.moveNote(delta);
			this.tui.requestRender();
			return;
		}
		const { notesByEntry } = this.visualRows();
		const ordered = [...notesByEntry].sort(([left], [right]) => left - right)
			.flatMap(([line, notes]) => notes.map(({ id }) => ({ line, id })));
		const active = this.activeNote();
		const current = this.selectedGlobalLine();
		const at = ordered.findIndex(({ id }) => id === active?.id);
		const next = at >= 0 ? ordered[at + delta]
			: delta > 0 ? ordered.find(({ line }) => line > current) : ordered.findLast(({ line }) => line < current);
		if (!next) return;
		const index = this.notes.findIndex(({ id }) => id === next.id);
		this.selectNote(index);
		this.visualStart = undefined;
		this.revealInlineNote(this.notes[index]);
		this.tui.requestRender();
	}

	pendingNotes() {
		return this.notes.filter((note) => note.status === "pending");
	}

	anchorForSelection() {
		const item = this.items[this.itemIndex];
		if (!item || this.collapsed(item)) return undefined;
		let start = this.lineIndex;
		let end = this.lineIndex;
		if (this.visualStart && this.visualStart.itemIndex === this.itemIndex) {
			start = Math.min(start, this.visualStart.lineIndex);
			end = Math.max(end, this.visualStart.lineIndex);
		}
		return lineAnchor(item, start, end);
	}

	focusNoteAnchor(note) {
		if (!note.anchor) return;
		const index = this.items.findIndex(({ id }) => id === note.anchor.itemId);
		if (index < 0) return;
		this.itemIndex = index;
		const item = this.items[index];
		if (this.collapsed(item)) {
			this.expandedTools.add(item.id);
			this.flatEntriesCache = undefined;
		}
		this.lineIndex = item.text.slice(0, note.anchor.start).split("\n").length - 1;
		this.ensureSelection();
	}

	revealInlineNote(note) {
		if (!note.anchor) return;
		this.focusNoteAnchor(note);
		const { rows, starts, ends } = this.visualRows();
		const line = this.selectedGlobalLine();
		const preview = rows.slice(ends[line], starts[line + 1]).findIndex((row) => row.note.id === note.id);
		if (preview < 0) return;
		const offset = ends[line] + preview - this.transcriptViewport + 1;
		this.setScroll(Math.max(this.scroll, Math.min(offset, ends[line] - 1)));
	}

	openDraft(note) {
		if (!note) {
			const item = this.items[this.itemIndex];
			if (item && this.collapsed(item)) {
				this.setStatus("Expand this tool result before annotating it.", true);
				return;
			}
		}
		const anchor = note ? (note.anchor ?? null) : this.anchorForSelection();
		if (!note && !anchor?.quote.trim()) {
			this.setStatus("Select a non-empty transcript line or range.", true);
			return;
		}
		if (note) this.focusNoteAnchor(note);
		this.persistedAnchor = anchor ?? undefined;
		this.draft = {
			mode: "note",
			noteId: note?.id,
			expectedText: note?.text,
			createId: randomUUID(),
			anchor,
		};
		this.editor.setText(note?.text ?? "");
		this.editor.focused = true;
		this.picker = undefined;
		this.visualStart = undefined;
		this.setStatus("");
	}

	openReply(note) {
		if (note?.status !== "thread") {
			this.setStatus("Select a thread before replying.", true);
			return;
		}
		if (note.turns?.some((turn) => turn.status === "running")) {
			this.setStatus("Pi is still answering that thread.", true);
			return;
		}
		this.selectNote(this.notes.indexOf(note));
		this.draft = { mode: "reply", noteId: note.id, requestId: randomUUID(), anchor: note.anchor, destination: noteDestination(note) };
		this.editor.setText("");
		this.editor.focused = true;
		this.picker = undefined;
		this.setStatus("");
	}

	closeComposer() {
		this.draft = undefined;
		this.editor.setText("");
		this.editor.focused = false;
		this.setStatus(this.persistedAnchor ? `Anchor kept at ${shortId(this.persistedAnchor.itemId)}:${this.persistedAnchor.start}.` : "Composer closed.");
	}

	async saveDraft(submitted) {
		if (!this.draft || this.draft.mode !== "note") return;
		const text = (submitted ?? this.editor.getExpandedText()).trim();
		if (!this.connected) {
			this.editor.setText(text);
			this.setStatus("Disconnected. Press Ctrl+R to reconnect; your draft is still here.", true);
			return;
		}
		if (text === "") {
			this.setStatus("Write a note before saving.", true);
			return;
		}
		const payload = this.draft.noteId
			? {
					action: "save",
					noteId: this.draft.noteId,
					expectedText: this.draft.expectedText,
					anchor: this.draft.anchor,
					text,
				}
			: { action: "save", anchor: this.draft.anchor, text, createId: this.draft.createId };
		await this.runAction(payload, async (response) => {
			this.applyNotes(response.notes);
			const saved = response.noteId ?? this.draft?.noteId;
			this.persistedAnchor = this.draft?.anchor;
			this.draft = undefined;
			this.editor.setText("");
			this.editor.focused = false;
			const index = this.notes.findIndex((note) => note.id === saved);
			this.selectNote(index);
			if (index >= 0 && this.focus === "transcript") this.revealInlineNote(this.notes[index]);
			this.setStatus("Note saved. Nothing was sent.");
		}, true).then((ok) => {
			if (!ok) this.editor.setText(text);
		});
	}

	async sendReply(submitted) {
		if (!this.draft || this.draft.mode !== "reply") return;
		const text = (submitted ?? this.editor.getExpandedText()).trim();
		if (!this.connected) {
			this.editor.setText(text);
			this.setStatus("Disconnected. Press Ctrl+R to reconnect; your reply is still here.", true);
			return;
		}
		if (text === "") {
			this.setStatus("Write a reply before sending.", true);
			return;
		}
		const noteId = this.draft.noteId;
		const requestId = this.draft.requestId;
		await this.runAction({ action: "reply", noteId, text, requestId }, async (response) => {
			this.applyNotes(response.notes);
			this.draft = undefined;
			this.editor.setText("");
			this.editor.focused = false;
			const index = this.notes.findIndex((note) => note.id === noteId);
			this.selectNote(index);
			this.setStatus("Reply sent. Waiting for Pi…");
		}, true).then((ok) => {
			if (!ok) this.editor.setText(text);
		});
	}

	async runAction(payload, apply, keepEditor = false) {
		if (!this.connected || this.busy) return false;
		this.busy = true;
		this.pollToken += 1;
		this.polling = false;
		this.setStatus(`Sending ${payload.action}…`);
		try {
			const response = await this.client.post(payload);
			await apply(response);
			this.tui.requestRender();
			return true;
		} catch (failure) {
			if (!keepEditor) this.draft = undefined;
			this.setStatus(failure instanceof Error ? failure.message : String(failure), true);
			return false;
		} finally {
			this.busy = false;
			this.tui.requestRender();
		}
	}

	openDestination(note) {
		if (note.status !== "pending") {
			this.setStatus("Only a pending note can be sent.", true);
			return;
		}
		const choices = [
			{ value: "original", label: "Original", description: "Send into this Pi session" },
			{ value: "new", label: "New session", description: "Start a separate Pi session" },
			{ value: "fork", label: "Fork session", description: "Fork the thread into a child session" },
		];
		const list = new SelectList(choices, choices.length, selectTheme);
		list.onSelect = (choice) => {
			this.picker = undefined;
			void this.startNote(note, choice.value);
		};
		list.onCancel = () => {
			this.picker = undefined;
			this.setStatus("Send cancelled. The note is still pending.");
		};
		this.picker = { kind: "destination", title: "Send this note to", list };
		this.setStatus(`Choose a destination for “${clipPlain(note.text, 42)}”.`);
	}

	async startNote(note, destination) {
		await this.runAction({ action: "start", noteId: note.id, destination, expectedVersion: note.version }, async (response) => {
			this.applyNotes(response.notes);
			const index = this.notes.findIndex((candidate) => candidate.id === note.id);
			this.selectNote(index);
			this.focus = "notes";
			this.setStatus(`Sent to ${destination}.`);
		});
	}

	async deleteNote(note) {
		if (note?.status !== "pending") {
			this.setStatus("Only a pending note can be deleted.", true);
			return;
		}
		await this.runAction({ action: "delete", noteId: note.id, expectedVersion: note.version }, async (response) => {
			this.applyNotes(response.notes);
			this.setStatus("Pending note deleted.");
		});
	}

	async sendPending() {
		if (!this.connected) {
			this.setStatus("Connect to the source Pi before sending notes.", true);
			return;
		}
		const notes = deliverableNotes(this.notes, this.items);
		const skipped = this.pendingNotes().length - notes.length;
		const request = sendRequest(new Map(notes.map(({ id, version }) => [id, version])), "", randomUUID());
		if (!request) {
			this.setStatus(skipped ? "No pending notes match the current transcript." : "No pending notes to send.", true);
			return;
		}
		await this.runAction(request, (response) => {
			this.applyNotes(response.notes);
			const stale = skipped ? ` ${skipped} stale note${skipped === 1 ? "" : "s"} left pending.` : "";
			this.setStatus(`Sent ${notes.length} note${notes.length === 1 ? "" : "s"} to Original.${stale}`);
		});
	}

	async appendPending() {
		const pending = this.pendingNotes();
		if (pending.length === 0) {
			this.setStatus("No pending notes to append.", true);
			return;
		}
		const noteIds = pending.map(note => note.id);
		const noteVersions = pending.map(note => note.version);
		await this.runAction({ action: "deliver", noteIds, noteVersions }, async (response) => {
			this.applyNotes(response.notes);
			this.setStatus(`Appended ${pending.length} note${pending.length === 1 ? "" : "s"} to the source editor.`);
		});
	}

	handleInput(data) {
		if (matchesKey(data, "ctrl+c")) {
			this.finish();
			return;
		}
		if (this.busy) return;
		if (this.picker) {
			this.picker.list.handleInput(data);
			this.tui.requestRender();
			return;
		}
		if (this.help) {
			if (matchesKey(data, "escape") || matchesKey(data, "?") || data === "?") this.help = false;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+r")) {
			if (this.connected) void this.poll();
			else void this.reconnect();
			return;
		}
		if (this.draft) {
			if (matchesKey(data, "escape")) {
				this.closeComposer();
				return;
			}
			if (matchesKey(data, "ctrl+s") && this.draft.mode === "note") {
				void this.saveDraft();
				return;
			}
			if (matchesKey(data, "ctrl+enter") && this.draft.mode === "reply") {
				void this.sendReply();
				return;
			}
			this.editor.handleInput(data);
			this.tui.requestRender();
			return;
		}
		if (data === "q") {
			this.finish();
			return;
		}
		if (data === "?") {
			this.help = true;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "escape")) {
			this.visualStart = undefined;
			this.setStatus(this.persistedAnchor ? `Anchor kept at ${shortId(this.persistedAnchor.itemId)}:${this.persistedAnchor.start}.` : "Selection kept.");
			return;
		}
		if (data === "S" || matchesKey(data, "shift+s") || matchesKey(data, "ctrl+enter")) {
			void this.sendPending();
			return;
		}
		if (data === "A" || matchesKey(data, "shift+a")) {
			void this.appendPending();
			return;
		}
		if (data === "a") {
			this.showAgentNotes = !this.showAgentNotes;
			this.updateInlineNotes();
			this.setStatus(this.showAgentNotes ? "Pi notes shown in the transcript." : "Pi notes hidden in the transcript.");
			return;
		}
		if (data === "{" || data === "}") {
			this.jumpToNote(data === "}" ? 1 : -1);
			return;
		}
		if (matchesKey(data, "tab")) {
			if (this.focus === "transcript") {
				const active = this.activeNote();
				if (active) this.selectNote(this.notes.indexOf(active));
				this.focus = "notes";
			} else {
				this.focus = "transcript";
				const note = this.selectedNote();
				if (note) this.focusNoteAnchor(note);
			}
			this.setStatus("");
			return;
		}
		const reply = data === "R" || matchesKey(data, "shift+r");
		const edit = data === "E" || matchesKey(data, "shift+e");
		const remove = data === "D" || matchesKey(data, "shift+d");
		if (data === "s" || reply || edit || remove) {
			const note = this.activeNote();
			if (data === "s" && note?.status === "pending") {
				this.openDestination(note);
				return;
			}
			if (reply && this.connected) {
				this.openReply(note);
				return;
			}
			if (edit || remove) {
				if (remove) void this.deleteNote(note);
				else if (note?.status === "pending") this.openDraft(note);
				else this.setStatus("Select a pending note to edit.", true);
				return;
			}
		}
		if (matchesKey(data, "ctrl+l") || reply) {
			if (this.target) this.disconnect("Searching for another Pi.", false);
			this.startSourceTimer();
			void this.refreshSources();
			return;
		}
		if (this.focus === "notes") {
			const down = data === "j" || matchesKey(data, "down");
			const pageDown = matchesKey(data, "pageDown");
			const pageUp = matchesKey(data, "pageUp");
			if (down || data === "k" || matchesKey(data, "up") || pageDown || pageUp) {
				if (this.notes.length === 0) return;
				const step = pageDown || pageUp ? Math.max(1, this.notesViewport - 1) : 1;
				this.noteScrollDeltas.push(down || pageDown ? step : -step);
				this.tui.requestRender();
				return;
			}
			const next = matchesKey(data, ".");
			if (next || matchesKey(data, ",")) {
				if (this.notes.length === 0) return;
				this.moveNote(next ? 1 : -1);
				this.tui.requestRender();
				return;
			}
		}
		if (this.focus === "notes" && this.notes.length > 0) {
			const note = this.selectedNote();
			if (data === "e" && note?.status === "pending") {
				this.openDraft(note);
				return;
			}
			if (data === "d" && note?.status === "pending") {
				void this.deleteNote(note);
				return;
			}
			if (data === "s") {
				this.setStatus("Select a pending note to send, or a thread to reply.", true);
				return;
			}
			if (data === "r" && note?.status === "thread") {
				this.openReply(note);
				return;
			}
			if (data === "c") {
				this.openDraft();
				return;
			}
		}
		const halfPageDown = data === "d" || matchesKey(data, "ctrl+d");
		const halfPageUp = data === "u" || matchesKey(data, "ctrl+u");
		const pageDown = matchesKey(data, "pageDown") || matchesKey(data, "space") || data === "f";
		const pageUp = matchesKey(data, "pageUp") || matchesKey(data, "shift+space") || data === "b";
		if (this.focus === "transcript" && (halfPageDown || halfPageUp || pageDown || pageUp)) {
			this.scrollPage(halfPageDown || pageDown ? 1 : -1, halfPageDown || halfPageUp);
			this.tui.requestRender();
			return;
		}
		if (this.focus === "transcript" && matchesKey(data, "enter")) {
			const item = this.items[this.itemIndex];
			if (item?.kind === "tool") {
				this.visualStart = undefined;
				if (this.expandedTools.has(item.id)) {
					this.expandedTools.delete(item.id);
					this.lineIndex = -1;
				} else {
					this.expandedTools.add(item.id);
					this.lineIndex = 0;
				}
				this.flatEntriesCache = undefined;
				this.ensureSelection();
				this.tui.requestRender();
			}
			return;
		}
		if (matchesKey(data, ",") || data === "[") {
			this.moveItem(-1);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, ".") || data === "]") {
			this.moveItem(1);
			this.tui.requestRender();
			return;
		}
		if (data === "s") {
			if (this.pendingNotes().length) {
				this.focus = "notes";
				this.setStatus("Select a pending note, then press s to choose its destination.");
			} else this.setStatus("Save a note first, then press s to choose a destination.", true);
			return;
		}
		if (data === "j" || matchesKey(data, "down")) {
			this.moveLine(1);
			this.tui.requestRender();
			return;
		}
		if (data === "k" || matchesKey(data, "up")) {
			this.moveLine(-1);
			this.tui.requestRender();
			return;
		}
		if (data === "g" || matchesKey(data, "home")) {
			this.setScroll(0);
			this.itemIndex = 0;
			this.lineIndex = this.items[0] && this.collapsed(this.items[0]) ? -1 : 0;
			this.tui.requestRender();
			return;
		}
		if (data === "G" || matchesKey(data, "shift+g") || matchesKey(data, "end")) {
			this.itemIndex = Math.max(0, this.items.length - 1);
			const item = this.items[this.itemIndex];
			this.lineIndex = item && this.collapsed(item) ? -1 : Math.max(0, (item?.text.split("\n").length ?? 1) - 1);
			this.ensureSelection();
			const { rows } = this.visualRows();
			this.setScroll(Math.max(0, rows.length - Math.max(1, this.transcriptViewport)));
			this.tui.requestRender();
			return;
		}
		if (data === "v") {
			const item = this.items[this.itemIndex];
			if (item && this.collapsed(item)) {
				this.setStatus("Expand this tool result before selecting it.", true);
				return;
			}
			this.visualStart = { itemIndex: this.itemIndex, lineIndex: this.lineIndex };
			this.setStatus("Visual line selection. Move with j/k, then press c.");
			return;
		}
		if (data === "c") {
			this.openDraft();
			return;
		}
		if (data === "r" && !this.target) {
			void this.refreshSources();
			return;
		}
		this.tui.requestRender();
	}

	headerLines(width) {
		const identity = this.target ? sourceName(this.target) : "no live Pi";
		const first = fit(`${bold("Pi annotate")}  ${accent(identity)}`, width);
		const count = this.items.length;
		const counts = `${count} message${count === 1 ? "" : "s"} · ${this.pendingNotes().length} pending`;
		const path = fit(dim(safeText(this.cwd)), Math.max(0, width - visibleWidth(counts) - 5));
		const second = fit(`${dim(counts)}${path ? `  │  ${path}` : ""}`, width);
		return [first, second];
	}

	messageRail(width, height) {
		const rows = [fit(bold("Messages"), width)];
		const count = Math.max(0, height - rows.length);
		const start = Math.max(0, Math.min(this.itemIndex - Math.floor(count / 2), this.items.length - count));
		for (const [index, item] of this.items.slice(start, start + count).entries()) {
			const active = start + index === this.itemIndex;
			const excerpt = item.text.slice(0, width * 2).split("\n", 1)[0];
			const preview = item.kind === "tool" || !excerpt.trim() ? item.label : `${item.label}: ${compactText(excerpt)}`;
			const row = fit(`${active ? "▸" : " "} ${preview}`, width);
			rows.push(active ? selected(row) : dim(row));
		}
		return rows;
	}

	transcriptLines(width, height) {
		const { transcriptWidth: previousWidth, transcriptViewport: previousHeight, visualCache: previousLayout } = this;
		const resized = width !== previousWidth || height !== previousHeight;
		const layout = this.visualRows(width);
		if (resized && previousLayout?.items === this.items && previousLayout.width === previousWidth) {
			const keepSelectionVisible = this.selectionVisible(previousLayout, previousHeight);
			if (width !== previousWidth) this.remapScroll(previousLayout, layout);
			if (keepSelectionVisible) this.restoreSelectionVisibility(layout, height);
		}
		this.transcriptWidth = width;
		this.transcriptViewport = height;
		const { entries, rows, numberWidth } = layout;
		const selectedLine = this.selectedGlobalLine();
		const activeNoteId = this.activeNote()?.id;
		const visual =
			this.visualStart && this.visualStart.itemIndex === this.itemIndex
				? [Math.min(this.visualStart.lineIndex, this.lineIndex), Math.max(this.visualStart.lineIndex, this.lineIndex)]
				: undefined;
		const maxScroll = Math.max(0, rows.length - height);
		this.setScroll(Math.max(0, Math.min(this.scroll, maxScroll)));
		const lines = [];
		for (let index = this.scroll; index < Math.min(rows.length, this.scroll + height); index++) {
			const row = rows[index];
			const entry = entries[row.entryIndex];
			if (row.note) {
				const { label, preview, answer } = row.note;
				const marker = activeNoteId === row.note.id ? accent("▌") : dim("│");
				const [text] = markdownTextLines(row.answer ? answer : preview);
				lines.push(fit(`${" ".repeat(numberWidth - 2)}${marker} ${bold(row.answer ? "Pi" : label)}  ${text}`, width));
				continue;
			}
			if (entry.type === "head") {
				const marker = entry.itemIndex === this.itemIndex ? "▸" : " ";
				const indicator = entry.item.kind === "tool" ? (entry.collapsed ? "▸ " : "▾ ") : "";
				const label = indicator ? toolLabel(entry.item.label, width - 4) : clipPlain(entry.item.label, Math.max(8, width - 8));
				const raw = `${marker} ${dim(indicator)}${accent(bold(label))}`;
				lines.push(fit(entry.itemIndex === this.itemIndex && entry.lineIndex === this.lineIndex ? selected(raw) : raw, width));
				continue;
			}
			const isSelected = row.entryIndex === selectedLine;
			const inVisual = visual !== undefined && entry.itemIndex === this.itemIndex && entry.lineIndex >= visual[0] && entry.lineIndex <= visual[1];
			const first = row.fragmentIndex === 0;
			const number = first
				? String(entry.lineIndex + 1).padStart(Math.max(1, numberWidth - 2))
				: " ".repeat(Math.max(1, numberWidth - 2));
			const raw = `${first && isSelected ? "›" : " "}${dim(number)} ${row.text}`;
			const style = isSelected ? "7" : inVisual ? "4;33" : undefined;
			lines.push(fit(style ? paint(style, raw.replaceAll(`${ESC}0m`, `${ESC}0m${ESC}${style}m`)) : raw, width));
		}
		while (lines.length < height) lines.push("");
		return lines;
	}

	cardLines(note, index, width) {
		const lines = [];
		const isSelected = index === this.noteIndex;
		const headerText =
			note.status === "agent"
				? `Pi · ${note.author?.kind ?? "agent"}${note.replyTo ? ` · reply to ${shortId(note.replyTo)}` : ""}`
				: `Your note · ${statusLabel(note)}`;
		const bar = isSelected ? accent("▌") : dim("▌");
		lines.push(fit(`${bar} ${isSelected ? selected(bold(headerText)) : bold(headerText)} ${dim(shortId(note.id))}`, width));
		const inner = Math.max(4, width - 2);
		if (note.anchor?.quote) {
			for (const line of wrapped(quoteLines(note.anchor.quote), inner)) lines.push(fit(`${dim("│")} ${dim(line)}`, width));
		}
		for (const line of wrappedMarkdown(note.text ?? "", inner)) lines.push(fit(`${dim("│")} ${line}`, width));
		const destination = noteDestination(note);
		if (destination) lines.push(fit(`${dim("│")} ${dim(`destination: ${destination}`)}`, width));
		if (note.status === "pending") lines.push(fit(`${dim("│")} ${dim("s send · E edit · D delete · A append all")}`, width));
		if (note.status === "appended") lines.push(fit(`${dim("│")} ${success("delivered to the source editor")}`, width));
		if (note.status === "thread") {
			for (const [turnIndex, turn] of (note.turns ?? []).entries()) {
				if (turnIndex > 0) {
					lines.push(fit(`${dim("│")} ${bold("Your reply")}`, width));
					for (const line of wrappedMarkdown(turn.text, inner)) lines.push(fit(`${dim("│")} ${line}`, width));
				}
				let turnHeader;
				if (turn.status === "running") turnHeader = turn.receiptUnconfirmed ? "Pi · receipt unconfirmed, still waiting…" : "Pi · thinking…";
				else if (turn.status === "completed") turnHeader = "Pi";
				else turnHeader = `Pi · ${turn.status ?? "error"}`;
				lines.push(fit(`${dim("│")} ${accent(turnHeader)}`, width));
				if (turn.status === "running") continue;
				if (turn.status === "completed") {
					for (const line of wrappedMarkdown(turn.reply ?? "", inner)) lines.push(fit(`${dim("│")} ${line}`, width));
				} else {
					for (const line of wrapped(turn.error ?? "Pi could not complete this turn.", inner)) lines.push(fit(`${dim("│")} ${errorPaint(line)}`, width));
				}
			}
		}
		lines.push("");
		return lines;
	}

	notesLines(width, height) {
		if (this.notes.length === 0) {
			const lines = [dim("No notes yet."), dim("Select a transcript line and press c.")];
			while (lines.length < height) lines.push("");
			return lines;
		}
		const selectedCard = this.cardLines(this.notes[this.noteIndex], this.noteIndex, width);
		const maxOffset = Math.max(0, selectedCard.length - height);
		const clampOffset = (offset) => Math.max(0, Math.min(offset, maxOffset));
		this.noteOffset = clampOffset(this.noteOffset);
		for (const delta of this.noteScrollDeltas) this.noteOffset = clampOffset(this.noteOffset + delta);
		this.noteScrollDeltas.length = 0;
		const lines = selectedCard.slice(this.noteOffset, this.noteOffset + height);
		for (let index = this.noteIndex + 1; index < this.notes.length && lines.length < height; index++) {
			lines.push(...this.cardLines(this.notes[index], index, width).slice(0, height - lines.length));
		}
		while (lines.length < height) lines.push("");
		return lines;
	}

	composerLines(width, height) {
		if (!this.draft) return [];
		const title =
			this.draft.mode === "reply"
				? `Reply to ${this.draft.destination}`
				: this.draft.noteId ? "Edit pending note" : "Your note";
		const quote = this.draft.anchor?.quote ? wrapped(quoteLines(this.draft.anchor.quote), Math.max(4, width - 2)).slice(0, 3) : [];
		const intro = [fit(accent(bold(title)), width), ...quote.map(line => fit(dim(line), width))];
		const editor = this.editor.render(width);
		const header = intro.slice(0, Math.max(0, height - Math.min(editor.length, 2)));
		const editorHeight = height - header.length;
		const cursor = editor.findIndex(line => line.includes(CURSOR_MARKER));
		const offset = Math.max(0, cursor - editorHeight + 1);
		return [...header, ...editor.slice(offset, offset + editorHeight)];
	}

	pickerLines(width) {
		if (!this.picker) return [];
		return [fit(accent(bold(this.picker.title)), width), ...this.picker.list.render(width).map((line) => fit(line, width))];
	}

	helpLines(width, height) {
		const rows = [
			bold("Pi annotate keys"),
			"",
			"j / k, ↓ / ↑      transcript: move by line; notes: scroll by row",
			"d / u, Ctrl+D/U   transcript: half-page scroll",
			", / . or [ / ]    previous / next message",
			"{ / }             previous / next anchored note",
			"PgUp / PgDn       scroll by page",
			"Enter             expand tool output; save a note if editing",
			"v                 select transcript lines, then press c",
			"c / Ctrl+S        write / save a note without sending it",
			"Ctrl+Enter or S   send all pending notes to Original",
			"s                 choose a destination for one note",
			"E / R / D         edit, reply to, or delete the active note",
			"a / A             toggle Pi notes / append pending notes to the Pi editor",
			"Tab               switch between transcript and note details",
			"Ctrl+L            find another live Pi session",
			"Ctrl+R            reconnect to the same Pi; keeps your draft",
			"q                 quit; Esc closes composer or keeps anchor",
			"",
			dim("Original, New session, and Fork session are separate destinations."),
		];
		const lines = rows.flatMap((row) => wrapped(row, width));
		while (lines.length < height) lines.push("");
		return lines.slice(0, height).map((line) => fit(line, width));
	}

	footerLines(width) {
		let hint;
		if (this.picker) hint = "↑/↓ choose · Enter confirm · Esc cancel";
		else if (this.draft?.mode === "reply") hint = "Ctrl+Enter send reply · Esc cancel";
		else if (this.draft) hint = "Ctrl+S save note · Esc cancel";
		else if (width < 60) hint = this.focus === "notes"
			? "R reply · Tab transcript · ? help"
			: "c note · S send all · Tab details · ?";
		else if (this.focus === "notes") hint = "R reply · S send all · E edit · D delete · Tab transcript · ? help";
		else hint = "c comment · Ctrl+Enter/S send all · {/} notes · Tab details · ? help";
		let state = this.status;
		if (this.busy) state = warning(this.status);
		else if (this.failed) state = errorPaint(this.status);
		return [fit(state, width), fit(dim(hint), width)];
	}

	render(width) {
		const screenWidth = width;
		const rows = this.tui.terminal.rows ?? 24;
		if (screenWidth < 1 || rows < 1) return [];
		if (screenWidth < 20 || rows < 8) return [fit("Widen terminal for Pi annotate", screenWidth)];
		const header = this.headerLines(screenWidth);
		const footer = this.footerLines(screenWidth);
		const auxMax = Math.max(0, rows - header.length - footer.length - 2);
		const composer = this.composerLines(screenWidth, auxMax);
		const picker = this.pickerLines(screenWidth).slice(0, auxMax);
		const fixed = header.length + footer.length + composer.length + picker.length;
		const bodyHeight = Math.max(1, rows - fixed);
		let body = [];
		if (this.help) {
			body = this.helpLines(screenWidth, bodyHeight);
		} else {
			this.notesViewport = bodyHeight;
			if (this.focus === "notes") {
				body = this.notesLines(screenWidth, bodyHeight);
			} else if (screenWidth >= 112) {
				const railWidth = Math.min(30, Math.floor(screenWidth / 4));
				const rail = this.messageRail(railWidth, bodyHeight);
				const transcript = this.transcriptLines(screenWidth - railWidth - 3, bodyHeight);
				const divider = dim(" │ ");
				body = transcript.map((line, index) => `${pad(rail[index] ?? "", railWidth)}${divider}${line}`);
			} else {
				body = this.transcriptLines(screenWidth, bodyHeight);
			}
		}
		const lines = [...header, ...body.slice(0, bodyHeight), ...composer, ...picker, ...footer];
		while (lines.length < rows) lines.push("");
		return lines.slice(0, rows).map((line) => fit(line, screenWidth));
	}

	invalidate() {
		this.editor.invalidate();
	}
}
