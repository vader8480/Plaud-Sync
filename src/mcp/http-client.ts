import { requestUrl, RequestUrlResponse } from "obsidian";
import { McpClient, McpToolError, PROTOCOL_VERSION, parseToolResult } from "./client";
import type { TokenProvider } from "../auth/cloud-auth";

/**
 * MCP "Streamable HTTP" client for Plaud's hosted server. Uses Obsidian's
 * requestUrl (no CORS, works on mobile). Responses may be plain JSON or a
 * buffered SSE stream; both are handled. Server-initiated requests are not
 * needed for Plaud cloud and are ignored.
 */

interface Options {
	url: string;
	tokens: TokenProvider;
	clientName: string;
	clientVersion: string;
	requestTimeoutMs?: number;
}

class SessionExpired extends Error {}

export class HttpMcpClient implements McpClient {
	serverInfo?: { name: string; version: string };
	private sessionId?: string;
	private initPromise?: Promise<void>;
	private nextId = 1;

	constructor(private opts: Options) {}

	get running(): boolean {
		return !!this.initPromise;
	}

	async callTool(name: string, args: Record<string, unknown> = {}, timeoutMs?: number): Promise<any> {
		await this.ensureStarted();
		let result: any;
		try {
			result = await this.rpc("tools/call", { name, arguments: args }, timeoutMs);
		} catch (err) {
			if (!(err instanceof SessionExpired)) throw err;
			this.initPromise = undefined;
			await this.ensureStarted();
			result = await this.rpc("tools/call", { name, arguments: args }, timeoutMs);
		}
		return parseToolResult(name, result);
	}

	stop(): void {
		const sessionId = this.sessionId;
		this.sessionId = undefined;
		this.initPromise = undefined;
		if (sessionId) void this.endSession(sessionId);
	}

	/** Best effort: tell the server the session is over. */
	private async endSession(sessionId: string): Promise<void> {
		try {
			const token = await this.opts.tokens.getAccessToken();
			await requestUrl({
				url: this.opts.url,
				method: "DELETE",
				headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Mcp-Session-Id": sessionId },
				throw: false,
			});
		} catch {
			/* ignore */
		}
	}

	// ---------------------------------------------------------------------

	private ensureStarted(): Promise<void> {
		if (!this.initPromise) {
			this.initPromise = (async () => {
				try {
					await this.initialize();
				} catch (err) {
					this.initPromise = undefined;
					throw err;
				}
			})();
		}
		return this.initPromise;
	}

	private async initialize(): Promise<void> {
		this.sessionId = undefined;
		const result = await this.rpc(
			"initialize",
			{
				protocolVersion: PROTOCOL_VERSION,
				capabilities: {},
				clientInfo: { name: this.opts.clientName, version: this.opts.clientVersion },
			},
			60_000
		);
		this.serverInfo = result?.serverInfo;
		await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, 30_000);
	}

	private async rpc(method: string, params: unknown, timeoutMs?: number): Promise<any> {
		const id = this.nextId++;
		const res = await this.post({ jsonrpc: "2.0", id, method, params }, timeoutMs);
		const msg = findResponse(res, id);
		if (!msg) throw new Error(`Plaud cloud returned no response to "${method}"`);
		if (msg.error) throw new Error(msg.error.message ?? `Plaud cloud error on "${method}"`);
		return msg.result;
	}

	private async post(body: unknown, timeoutMs?: number, retried = false): Promise<RequestUrlResponse> {
		const token = await this.opts.tokens.getAccessToken();
		if (!token) throw new McpToolError("AUTH_REQUIRED: not signed in to Plaud cloud", "auth");

		const headers: Record<string, string> = {
			Authorization: `Bearer ${token}`,
			Accept: "application/json, text/event-stream",
			"MCP-Protocol-Version": PROTOCOL_VERSION,
		};
		if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;

		const res = await withTimeout(
			requestUrl({
				url: this.opts.url,
				method: "POST",
				contentType: "application/json",
				headers,
				body: JSON.stringify(body),
				throw: false,
			}),
			timeoutMs ?? this.opts.requestTimeoutMs ?? 120_000
		);

		if (res.status === 401) {
			if (!retried && (await this.opts.tokens.refresh())) return this.post(body, timeoutMs, true);
			throw new McpToolError("AUTH_REQUIRED: Plaud cloud sign-in expired", "auth");
		}
		if (res.status === 404 && this.sessionId) throw new SessionExpired("session expired");
		if (res.status === 429) throw new Error("Plaud cloud: 429 Too Many Requests");
		if (res.status >= 400) {
			throw new Error(`Plaud cloud HTTP ${res.status}: ${safeText(res).slice(0, 200)}`);
		}
		const sid = header(res, "mcp-session-id");
		if (sid) this.sessionId = sid;
		return res;
	}
}

function header(res: RequestUrlResponse, name: string): string | undefined {
	for (const [k, v] of Object.entries(res.headers ?? {})) {
		if (k.toLowerCase() === name) return v;
	}
	return undefined;
}

function safeText(res: RequestUrlResponse): string {
	try {
		return res.text ?? "";
	} catch {
		return "";
	}
}

/** Pull the JSON-RPC response with `id` out of a JSON or SSE body. */
function findResponse(res: RequestUrlResponse, id: number): any {
	const text = safeText(res);
	if (!text.trim()) return undefined;
	const messages: any[] = [];
	if ((header(res, "content-type") ?? "").includes("text/event-stream")) {
		for (const event of text.split(/\r?\n\r?\n/)) {
			const data = event
				.split(/\r?\n/)
				.filter((l) => l.startsWith("data:"))
				.map((l) => l.slice(5).replace(/^ /, ""))
				.join("\n");
			if (!data) continue;
			try {
				messages.push(JSON.parse(data));
			} catch {
				/* ignore malformed event */
			}
		}
	} else {
		try {
			const parsed = JSON.parse(text);
			messages.push(...(Array.isArray(parsed) ? parsed : [parsed]));
		} catch {
			return undefined;
		}
	}
	return messages.find((m) => m && m.id === id && (m.result !== undefined || m.error !== undefined));
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
	let timer = 0;
	const timeout = new Promise<never>((_, reject) => {
		timer = window.setTimeout(
			() => reject(new Error(`Plaud cloud request timed out after ${Math.round(ms / 1000)}s`)),
			ms
		);
	});
	try {
		return await Promise.race([p, timeout]);
	} finally {
		window.clearTimeout(timer);
	}
}
