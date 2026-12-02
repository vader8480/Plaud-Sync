import type { McpClient } from "../mcp/client";

/** Shapes returned by Plaud's MCP server. */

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
	constructor(private client: McpClient) {}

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

}

export function isRateLimit(err: unknown): boolean {
	return err instanceof Error && /\b429\b|too many requests|rate limit/i.test(err.message);
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => window.setTimeout(r, ms));
}
