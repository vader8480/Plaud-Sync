import type { ChildProcessWithoutNullStreams } from "child_process";

/**
 * Minimal MCP client speaking JSON-RPC 2.0 over stdio (newline-delimited JSON),
 * enough to drive the local Plaud MCP server (`npx -y @plaud-ai/mcp@<version>`).
 *
 * Node modules are required lazily: this file is also bundled for Obsidian
 * mobile, where `child_process`/`os`/`path` don't exist. Nothing here touches
 * Node until a StdioMcpClient is actually started (desktop only).
 */
const node = {
	cp: () => require("child_process") as typeof import("child_process"),
	os: () => require("os") as typeof import("os"),
	path: () => require("path") as typeof import("path"),
};

/** What PlaudApi needs from a transport (stdio on desktop, HTTP for Plaud cloud). */
export interface McpClient {
	readonly running: boolean;
	serverInfo?: { name: string; version: string };
	callTool(name: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<any>;
	stop(): void;
}

/** Unwrap a tools/call result: throw on isError, prefer structured content, else parse JSON text. */
export function parseToolResult(name: string, result: any): any {
	const text = Array.isArray(result?.content)
		? result.content
				.filter((c: any) => c?.type === "text")
				.map((c: any) => c.text)
				.join("\n")
		: "";
	if (result?.isError) {
		throw new McpToolError(text || `Plaud tool ${name} failed`, name);
	}
	if (result?.structuredContent !== undefined) return result.structuredContent;
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

export type ElicitHandler = (params: ElicitParams) => Promise<ElicitResult>;

export interface ElicitParams {
	message: string;
	requestedSchema?: {
		type: "object";
		properties?: Record<string, { type?: string; title?: string; description?: string; default?: unknown }>;
		required?: string[];
	};
}

export interface ElicitResult {
	action: "accept" | "decline" | "cancel";
	content?: Record<string, unknown>;
}

export interface McpClientOptions {
	command: string;
	args: string[];
	clientName: string;
	clientVersion: string;
	onElicit?: ElicitHandler;
	/** Startup can take a while the first time npx downloads the package. */
	startupTimeoutMs?: number;
	requestTimeoutMs?: number;
}

export class McpToolError extends Error {
	constructor(message: string, readonly tool: string) {
		super(message);
		this.name = "McpToolError";
	}

	get isAuthError(): boolean {
		return /AUTH_REQUIRED|not authenticated|unauthori[sz]ed|\b401\b|log ?in/i.test(this.message);
	}
}

interface Pending {
	resolve: (value: any) => void;
	reject: (err: Error) => void;
	timer: number;
}

interface JsonRpcMessage {
	jsonrpc: "2.0";
	id?: number | string;
	method?: string;
	params?: any;
	result?: any;
	error?: { code: number; message: string; data?: unknown };
}

export const PROTOCOL_VERSION = "2025-06-18";

/** A single JSON-RPC message larger than this is treated as a broken/hostile server. */
const MAX_LINE_BYTES = 64 * 1024 * 1024;

/** cmd.exe metacharacters: on Windows npx is a .cmd shim and must go through the shell. */
const WIN_SHELL_META = /[&|<>^%!"`\r\n]/;

export class StdioMcpClient implements McpClient {
	private proc?: ChildProcessWithoutNullStreams;
	private buffer = "";
	private stderrTail = "";
	private nextId = 1;
	private pending = new Map<number | string, Pending>();
	private initPromise?: Promise<void>;
	serverInfo?: { name: string; version: string };

	constructor(private opts: McpClientOptions) {}

	get running(): boolean {
		return !!this.proc;
	}

	async ensureStarted(): Promise<void> {
		if (!this.initPromise) {
			this.initPromise = this.start().catch((err) => {
				this.stop();
				throw err;
			});
		}
		return this.initPromise;
	}

	async callTool(name: string, args: Record<string, unknown> = {}, timeoutMs?: number): Promise<any> {
		await this.ensureStarted();
		const result = await this.send("tools/call", { name, arguments: args }, timeoutMs);
		return parseToolResult(name, result);
	}

	async listTools(): Promise<Array<{ name: string; description?: string }>> {
		await this.ensureStarted();
		const result = await this.send("tools/list", {});
		return result?.tools ?? [];
	}

	stop(): void {
		const proc = this.proc;
		this.proc = undefined;
		this.initPromise = undefined;
		this.buffer = "";
		this.failAll(new Error("Plaud MCP server stopped"));
		if (proc && proc.exitCode === null) {
			try {
				proc.stdin.end();
				proc.kill();
			} catch {
				/* already gone */
			}
		}
	}

	// ---------------------------------------------------------------------

	private async start(): Promise<void> {
		const isWin = process.platform === "win32";
		if (isWin && [this.opts.command, ...this.opts.args].some((a) => WIN_SHELL_META.test(a))) {
			throw new Error("Plaud MCP server command contains shell metacharacters (& | < > ^ % ! \" `), which are not allowed on Windows.");
		}
		const env = { ...process.env, PATH: await getUserPath() } as NodeJS.ProcessEnv;
		this.stderrTail = "";

		const proc = node.cp().spawn(this.opts.command, this.opts.args, {
			env,
			stdio: ["pipe", "pipe", "pipe"],
			shell: isWin,
			windowsHide: true,
		});
		this.proc = proc;

		proc.stdout.setEncoding("utf8");
		proc.stdout.on("data", (chunk: string) => this.onData(chunk));
		proc.stderr.setEncoding("utf8");
		proc.stderr.on("data", (chunk: string) => {
			this.stderrTail = (this.stderrTail + chunk).slice(-4000);
		});
		proc.on("error", (err) => {
			if (this.proc === proc) this.proc = undefined;
			this.initPromise = undefined;
			const hint =
				(err as NodeJS.ErrnoException).code === "ENOENT"
					? ` — could not find "${this.opts.command}". Set the full path to npx in Plaud Sync settings.`
					: "";
			this.failAll(new Error(`Failed to start Plaud MCP server: ${err.message}${hint}`));
		});
		proc.on("exit", (code, signal) => {
			if (this.proc === proc) this.proc = undefined;
			this.initPromise = undefined;
			const tail = this.stderrTail
				.split("\n")
				.filter((l) => l.trim() && !/npm warn/i.test(l))
				.slice(-5)
				.join("\n");
			this.failAll(
				new Error(`Plaud MCP server exited (${signal ?? `code ${code}`})${tail ? `: ${tail}` : ""}`)
			);
		});

		const init = await this.send(
			"initialize",
			{
				protocolVersion: PROTOCOL_VERSION,
				capabilities: {
					// Lets the server ask us to confirm OAuth login via an Obsidian modal.
					elicitation: { form: {} },
				},
				clientInfo: { name: this.opts.clientName, version: this.opts.clientVersion },
			},
			this.opts.startupTimeoutMs ?? 180_000
		);
		this.serverInfo = init?.serverInfo;
		this.write({ jsonrpc: "2.0", method: "notifications/initialized" });
	}

	private send(method: string, params: unknown, timeoutMs?: number): Promise<any> {
		const proc = this.proc;
		if (!proc) return Promise.reject(new Error("Plaud MCP server is not running"));
		const id = this.nextId++;
		const timeout = timeoutMs ?? this.opts.requestTimeoutMs ?? 60_000;
		return new Promise((resolve, reject) => {
			const timer = window.setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`Plaud MCP request "${method}" timed out after ${Math.round(timeout / 1000)}s`));
			}, timeout);
			this.pending.set(id, { resolve, reject, timer });
			this.write({ jsonrpc: "2.0", id, method, params });
		});
	}

	private write(msg: JsonRpcMessage): void {
		this.proc?.stdin.write(JSON.stringify(msg) + "\n");
	}

	private onData(chunk: string): void {
		this.buffer += chunk;
		if (this.buffer.length > MAX_LINE_BYTES && this.buffer.indexOf("\n") < 0) {
			this.failAll(new Error("Plaud MCP server sent an oversized message; stopping it."));
			this.stop();
			return;
		}
		let idx: number;
		while ((idx = this.buffer.indexOf("\n")) >= 0) {
			const line = this.buffer.slice(0, idx).trim();
			this.buffer = this.buffer.slice(idx + 1);
			if (!line) continue;
			let msg: JsonRpcMessage;
			try {
				msg = JSON.parse(line);
			} catch {
				continue; // non-protocol output
			}
			this.handleMessage(msg);
		}
	}

	private handleMessage(msg: JsonRpcMessage): void {
		// Response to one of our requests
		if (msg.id !== undefined && msg.method === undefined) {
			const p = this.pending.get(msg.id);
			if (!p) return;
			this.pending.delete(msg.id);
			window.clearTimeout(p.timer);
			if (msg.error) p.reject(new Error(msg.error.message));
			else p.resolve(msg.result);
			return;
		}
		// Request from the server
		if (msg.id !== undefined && msg.method) {
			void this.handleServerRequest(msg.id, msg.method, msg.params);
		}
		// Notifications (logging, progress, list_changed) are ignored.
	}

	private async handleServerRequest(id: number | string, method: string, params: any): Promise<void> {
		try {
			let result: unknown;
			switch (method) {
				case "ping":
					result = {};
					break;
				case "roots/list":
					result = { roots: [] };
					break;
				case "elicitation/create":
					result = this.opts.onElicit ? await this.opts.onElicit(params) : { action: "decline" };
					break;
				default:
					this.write({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
					return;
			}
			this.write({ jsonrpc: "2.0", id, result });
		} catch (err) {
			this.write({ jsonrpc: "2.0", id, error: { code: -32603, message: String(err) } });
		}
	}

	private failAll(err: Error): void {
		for (const [id, p] of this.pending) {
			window.clearTimeout(p.timer);
			p.reject(err);
			this.pending.delete(id);
		}
	}
}

// -------------------------------------------------------------------------
// PATH resolution: apps launched from the Dock/Finder don't inherit the
// user's shell PATH, so `npx` (Homebrew, nvm, volta, ...) often isn't found.

let cachedPath: Promise<string> | undefined;

export function getUserPath(): Promise<string> {
	if (!cachedPath) cachedPath = computeUserPath();
	return cachedPath;
}

async function computeUserPath(): Promise<string> {
	const path = node.path();
	const os = node.os();
	const sep = path.delimiter;
	const parts: string[] = [];
	const add = (p?: string) => {
		if (!p) return;
		for (const s of p.split(sep)) if (s && !parts.includes(s)) parts.push(s);
	};

	if (process.platform !== "win32") {
		add(await shellPath());
	}
	add(process.env.PATH);

	const home = os.homedir();
	if (process.platform === "win32") {
		add(process.env.APPDATA ? path.join(process.env.APPDATA, "npm") : undefined);
		add("C:\\Program Files\\nodejs");
	} else {
		add(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", path.join(home, ".volta", "bin"), path.join(home, ".local", "bin")].join(sep));
	}
	return parts.join(sep);
}

function shellPath(): Promise<string | undefined> {
	const shell = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
	const marker = "__PLAUD_SYNC_PATH__";
	return new Promise((resolve) => {
		node.cp().execFile(
			shell,
			["-ilc", `printf '%s' "${marker}$PATH${marker}"`],
			{ timeout: 5000, env: process.env },
			(_err, stdout) => {
				const m = typeof stdout === "string" ? stdout.split(marker) : [];
				resolve(m.length >= 3 ? m[1] : undefined);
			}
		);
	});
}
