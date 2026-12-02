import { moment } from "obsidian";
import { StdioMcpClient } from "./mcp-client";

/** Shapes returned by the Plaud MCP server (@plaud-ai/mcp). */

export interface PlaudRecording {
	id: string;
	name: string;
	created_at?: string;
	/** ISO timestamp in UTC without a zone suffix, e.g. 2026-11-20T19:01:32.800000 */
	start_at?: string;
	/** Milliseconds */
	duration?: number;
	is_team_file?: boolean;
}

export interface PlaudNote {
	data_id?: string;
	data_type?: string;
	data_title?: string;
	data_tab_name?: string;
	data_content?: string;
}

export interface PlaudSegment {
	start_time?: number; // ms
	end_time?: number;
	content?: string;
	speaker?: string;
}

export type TranscriptBlock = "transaction" | "transaction_polish";

export class PlaudApi {
	constructor(private client: StdioMcpClient) {}

	/** callTool with backoff on Plaud rate limits (HTTP 429). */
	private async call(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<any> {
		const delays = [5_000, 15_000, 30_000, 60_000];
		for (let attempt = 0; ; attempt++) {
			try {
				return await this.client.callTool(name, args, timeoutMs);
			} catch (err) {
				if (!isRateLimit(err) || attempt >= delays.length) throw err;
				await sleep(delays[attempt]);
			}
		}
	}

	async listFiles(page: number, pageSize: number, dateFrom?: string): Promise<PlaudRecording[]> {
		const args: Record<string, unknown> = { page, page_size: Math.max(10, pageSize) };
		if (dateFrom) args.date_from = dateFrom;
		const res = await this.call("list_files", args);
		return Array.isArray(res?.data) ? res.data : [];
	}

	async getNotes(fileId: string): Promise<PlaudNote[]> {
		const res = await this.call("get_note", { file_id: fileId }, 120_000);
		const notes = res?.notes ?? res?.note_list ?? [];
		return Array.isArray(notes) ? notes : [];
	}

	async getTranscript(fileId: string, block: TranscriptBlock): Promise<PlaudSegment[]> {
		const segments: PlaudSegment[] = [];
		let cursor: string | undefined;
		for (let i = 0; i < 200; i++) {
			const args: Record<string, unknown> = { file_id: fileId, block, limit: 500 };
			if (cursor) args.cursor = cursor;
			const res = await this.call("get_transcript", args, 120_000);
			// The server answers with plain text (not an error) when a block doesn't exist,
			// e.g. 'Block "transaction_polish" not available for this recording.'
			if (typeof res === "string") {
				if (block !== "transaction" && !segments.length) return this.getTranscript(fileId, "transaction");
				break;
			}
			const page = res?.segments ?? res?.items ?? [];
			if (Array.isArray(page)) segments.push(...page);
			cursor = res?.next_cursor || undefined;
			if (!cursor || res?.complete === true) break;
		}
		return segments;
	}

	async getRecording(fileId: string): Promise<PlaudRecording> {
		const res = await this.call("get_file", { file_id: fileId }, 120_000);
		if (!res || typeof res !== "object") throw new Error(`Recording ${fileId} not found`);
		return {
			id: res.id ?? fileId,
			name: res.name,
			created_at: res.created_at,
			start_at: res.start_at,
			duration: Number(res.duration) || undefined,
			is_team_file: res.is_team_file === true || res.is_team_file === "true",
		};
	}

	async getCurrentUser(): Promise<any> {
		return this.call("get_current_user", {});
	}

	async login(): Promise<string> {
		// OAuth runs in the browser; the server waits up to ~2 minutes for the callback.
		const res = await this.client.callTool("login", {}, 240_000);
		return typeof res === "string" ? res : JSON.stringify(res);
	}

	async logout(): Promise<string> {
		const res = await this.client.callTool("logout", {});
		return typeof res === "string" ? res : JSON.stringify(res);
	}
}

export function isRateLimit(err: unknown): boolean {
	return err instanceof Error && /\b429\b|too many requests|rate limit/i.test(err.message);
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => window.setTimeout(r, ms));
}

// -------------------------------------------------------------------------
// Formatting helpers

export function recordingMoment(rec: PlaudRecording): moment.Moment {
	const raw = rec.start_at || rec.created_at;
	if (!raw) return moment();
	// Plaud timestamps are UTC without a zone designator.
	const hasZone = /[zZ]|[+-]\d\d:?\d\d$/.test(raw);
	return (hasZone ? moment(raw) : moment.utc(raw)).local();
}

export function formatDuration(ms?: number): string {
	if (!ms || ms < 0) return "";
	const total = Math.round(ms / 1000);
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	return h > 0 ? `${h}h ${m}m` : m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function timestamp(ms?: number): string {
	const total = Math.floor((ms ?? 0) / 1000);
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	const mm = String(m).padStart(2, "0");
	const ss = String(s).padStart(2, "0");
	return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

// -------------------------------------------------------------------------
// Untrusted-content handling. Summaries and transcripts derive from whatever
// was said in a meeting (and from AI output), so treat them as untrusted text:
// nothing written into the vault may execute or phone home when opened.

const RISKY_HTML =
	/<(?=\/?\s*(?:img|iframe|frame|video|audio|source|object|embed|script|style|link|meta|svg|math|form|input|base)\b)/gi;

export function neutralizeMarkdown(md: string): string {
	return (
		md
			// Templater commands (run when Templater processes a new file)
			.replace(/<%/g, "<\\%")
			// Raw HTML that loads remote resources or executes
			.replace(RISKY_HTML, "&lt;")
			// Remote image embeds leak your IP when the note is opened: make them plain links
			.replace(/!\[([^\]\n]*)\]\(\s*<?(?:https?:)?\/\/[^)\n]*\)/gi, (m) => m.slice(1))
			// Code-fence languages (dataviewjs, js-engine, …) that plugins execute: render as plain text
			.replace(/^(\s*(?:>\s*)*)(`{3,}|~{3,})[ \t]*[^\s`~][^\n]*$/gm, "$1$2text")
			// Dataview inline queries (`= …` / `$= …`)
			.replace(/`(\s*\$?=)/g, "`\u200B$1")
	);
}

/** Single-line, neutralized text (speaker names, titles, transcript utterances). */
function inlineText(s: string): string {
	return neutralizeMarkdown(s.replace(/\s+/g, " ").trim());
}

/** Push every Markdown heading in a note down one level so it nests under our section heading. */
function demoteHeadings(md: string): string {
	let inFence = false;
	return md
		.split("\n")
		.map((line) => {
			if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
			if (!inFence && /^#{1,5}\s/.test(line)) return "#" + line;
			return line;
		})
		.join("\n");
}

export function formatTranscript(segments: PlaudSegment[]): string {
	// Merge consecutive segments from the same speaker into one paragraph.
	const out: string[] = [];
	let speaker: string | undefined;
	let buf: string[] = [];
	let start = 0;
	const flush = () => {
		if (!buf.length) return;
		const who = inlineText(speaker || "Speaker").replace(/\*/g, "") || "Speaker";
		out.push(`**${who}** (${timestamp(start)})\n${buf.join(" ")}`);
		buf = [];
	};
	for (const seg of segments) {
		const text = inlineText(seg.content ?? "");
		if (!text) continue;
		if (seg.speaker !== speaker || !buf.length) {
			flush();
			speaker = seg.speaker;
			start = seg.start_time ?? 0;
		}
		buf.push(text);
	}
	flush();
	return out.join("\n\n");
}

function yamlString(s: string): string {
	return JSON.stringify(s);
}

export function buildNote(
	rec: PlaudRecording,
	notes: PlaudNote[],
	transcript: string,
	opts: { tags: string[]; collapseTranscript: boolean }
): string {
	const when = recordingMoment(rec);
	const fm = [
		"---",
		`plaud_id: ${yamlString(rec.id)}`,
		`title: ${yamlString(rec.name || "Untitled recording")}`,
		`date: ${when.format("YYYY-MM-DDTHH:mm")}`,
		rec.duration ? `duration: ${yamlString(formatDuration(rec.duration))}` : "",
		rec.is_team_file ? "team_file: true" : "",
		opts.tags.length ? `tags:\n${opts.tags.map((t) => `  - ${t}`).join("\n")}` : "",
		"---",
	].filter(Boolean);

	const body: string[] = [`# ${inlineText(rec.name || "") || "Untitled recording"}`, ""];

	const usable = notes.filter((n) => (n.data_content ?? "").trim());
	for (const n of usable) {
		const heading = inlineText(n.data_title || n.data_tab_name || "") || "Summary";
		body.push(`## ${heading}`, "", demoteHeadings(neutralizeMarkdown(n.data_content!.trim())), "");
	}

	if (transcript) {
		if (opts.collapseTranscript) {
			body.push(
				"## Transcript",
				"",
				"> [!quote]- Transcript",
				transcript
					.split("\n")
					.map((l) => (l ? `> ${l}` : ">"))
					.join("\n"),
				""
			);
		} else {
			body.push("## Transcript", "", transcript, "");
		}
	}

	return fm.join("\n") + "\n\n" + body.join("\n").trimEnd() + "\n";
}

/** Strip characters that are illegal in file names on macOS/Windows/Obsidian links. */
export function sanitizeFileName(name: string): string {
	return name
		.replace(/[\\/:*?"<>|#^[\]]/g, "-")
		.replace(/\s+/g, " ")
		.replace(/^[.\s]+|[.\s]+$/g, "")
		.slice(0, 150) || "Untitled recording";
}

// -------------------------------------------------------------------------
// Edit detection: we stamp a hash of what we wrote so "refresh" can tell
// whether the user has changed the note since.

const HASH_LINE = /^plaud_hash: .*\n/m;

export function contentHash(content: string): string {
	// FNV-1a 32-bit ×2 (different seeds) — not cryptographic, just change detection.
	const body = content.replace(HASH_LINE, "");
	let a = 0x811c9dc5;
	let b = 0x01000193 ^ 0x5bd1e995;
	for (let i = 0; i < body.length; i++) {
		const c = body.charCodeAt(i);
		a = Math.imul(a ^ c, 0x01000193);
		b = Math.imul(b ^ c, 0x5bd1e995);
	}
	return ((a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0"));
}

/** Insert `plaud_hash` right after the plaud_id property. */
export function stampHash(content: string): string {
	const hash = contentHash(content);
	return content.replace(/^(plaud_id: .*\n)/m, `$1plaud_hash: ${hash}\n`);
}

/** True when the note still matches what the plugin last wrote. */
export function isUnedited(content: string): boolean {
	const m = content.match(/^plaud_hash: ([0-9a-f]+)$/m);
	return !!m && m[1] === contentHash(content);
}
