/** Transport-agnostic MCP pieces shared by the plugin. */

export const PROTOCOL_VERSION = "2025-06-18";

/** What PlaudApi needs from an MCP connection. */
export interface McpClient {
	readonly running: boolean;
	serverInfo?: { name: string; version: string };
	callTool(name: string, args?: Record<string, unknown>, timeoutMs?: number): Promise<any>;
	stop(): void;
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
