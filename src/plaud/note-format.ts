import { moment } from "obsidian";
import type { PlaudNote, PlaudRecording, PlaudSegment } from "./api";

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
