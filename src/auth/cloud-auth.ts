import { App, requestUrl } from "obsidian";

/**
 * OAuth 2.1 (authorization code + PKCE, dynamic client registration) against
 * Plaud's hosted MCP server. Works on desktop and mobile: the browser returns
 * to Obsidian through the `obsidian://plaud-mcp-auth` URI, which Plaud's server
 * supports via its native-app handoff page.
 *
 * Tokens live in Obsidian's device-local storage, never in the vault.
 */

export const CLOUD_ORIGIN = "https://mcp.plaud.ai";
export const CLOUD_MCP_URL = `${CLOUD_ORIGIN}/mcp`;
export const AUTH_PROTOCOL_ACTION = "plaud-mcp-auth";
export const REDIRECT_URI = `obsidian://${AUTH_PROTOCOL_ACTION}`;

const STORAGE_KEY = "plaud-mcp-cloud-auth";
const PENDING_MAX_AGE_MS = 15 * 60_000;

interface AuthMetadata {
	authorization_endpoint: string;
	token_endpoint: string;
	registration_endpoint: string;
	revocation_endpoint?: string;
}

const FALLBACK_METADATA: AuthMetadata = {
	authorization_endpoint: `${CLOUD_ORIGIN}/authorize`,
	token_endpoint: `${CLOUD_ORIGIN}/token`,
	registration_endpoint: `${CLOUD_ORIGIN}/register`,
	revocation_endpoint: `${CLOUD_ORIGIN}/revoke`,
};

interface Stored {
	clientId?: string;
	accessToken?: string;
	refreshToken?: string;
	/** epoch ms */
	expiresAt?: number;
	pending?: { state: string; verifier: string; clientId: string; createdAt: number };
}

export interface TokenProvider {
	getAccessToken(): Promise<string | undefined>;
	/** Try to get a fresh access token; false when the user must sign in again. */
	refresh(): Promise<boolean>;
}

export class PlaudCloudAuth implements TokenProvider {
	private metadataPromise?: Promise<AuthMetadata>;
	private refreshing?: Promise<boolean>;

	constructor(private app: App, private clientName: string) {}

	get signedIn(): boolean {
		const s = this.load();
		return !!(s.accessToken || s.refreshToken);
	}

	/** Prepare a sign-in and return the URL to open in the browser. */
	async startLogin(): Promise<string> {
		const meta = await this.metadata();
		const s = this.load();
		const clientId = s.clientId ?? (await this.register(meta));
		const verifier = randomString(64);
		const state = randomString(32);
		this.save({ ...s, clientId, pending: { state, verifier, clientId, createdAt: Date.now() } });

		const url = new URL(meta.authorization_endpoint);
		url.searchParams.set("response_type", "code");
		url.searchParams.set("client_id", clientId);
		url.searchParams.set("redirect_uri", REDIRECT_URI);
		url.searchParams.set("code_challenge", await pkceChallenge(verifier));
		url.searchParams.set("code_challenge_method", "S256");
		url.searchParams.set("state", state);
		url.searchParams.set("resource", CLOUD_MCP_URL);
		return url.toString();
	}

	/** Handle obsidian://plaud-mcp-auth?code=…&state=… */
	async completeLogin(params: Record<string, string | undefined>): Promise<void> {
		const s = this.load();
		const pending = s.pending;
		if (!pending || !params.state || params.state !== pending.state) {
			throw new Error("This sign-in response doesn't match a sign-in started on this device. Start the login again.");
		}
		this.save({ ...s, pending: undefined }); // single use
		if (Date.now() - pending.createdAt > PENDING_MAX_AGE_MS) {
			throw new Error("The sign-in took too long and expired. Start the login again.");
		}
		if (params.error) {
			throw new Error(`Plaud sign-in failed: ${params.error_description || params.error}`);
		}
		if (!params.code) throw new Error("Plaud sign-in returned no authorization code.");

		const meta = await this.metadata();
		const res = await this.tokenRequest(meta, {
			grant_type: "authorization_code",
			code: params.code,
			redirect_uri: REDIRECT_URI,
			client_id: pending.clientId,
			code_verifier: pending.verifier,
			resource: CLOUD_MCP_URL,
		});
		if (!res.ok) {
			if (res.error === "invalid_client") this.save({ ...this.load(), clientId: undefined });
			throw new Error(`Plaud sign-in failed: ${res.error_description || res.error || `HTTP ${res.status}`}`);
		}
		this.storeTokens(res.body, pending.clientId);
	}

	async getAccessToken(): Promise<string | undefined> {
		const s = this.load();
		if (s.accessToken && (!s.expiresAt || Date.now() < s.expiresAt - 60_000)) return s.accessToken;
		if (!s.refreshToken) return s.accessToken;
		return (await this.refresh()) ? this.load().accessToken : undefined;
	}

	refresh(): Promise<boolean> {
		if (!this.refreshing) {
			this.refreshing = this.doRefresh().finally(() => (this.refreshing = undefined));
		}
		return this.refreshing;
	}

	async logout(): Promise<void> {
		const s = this.load();
		const meta = await this.metadata();
		if (meta.revocation_endpoint && s.clientId) {
			for (const token of [s.refreshToken, s.accessToken]) {
				if (!token) continue;
				try {
					await requestUrl({
						url: meta.revocation_endpoint,
						method: "POST",
						contentType: "application/x-www-form-urlencoded",
						body: form({ token, client_id: s.clientId }),
						throw: false,
					});
				} catch {
					/* best effort: tokens are cleared locally regardless */
				}
			}
		}
		this.save({ clientId: s.clientId });
	}

	// ---------------------------------------------------------------------

	private async doRefresh(): Promise<boolean> {
		const s = this.load();
		if (!s.refreshToken || !s.clientId) return false;
		const meta = await this.metadata();
		const res = await this.tokenRequest(meta, {
			grant_type: "refresh_token",
			refresh_token: s.refreshToken,
			client_id: s.clientId,
			resource: CLOUD_MCP_URL,
		});
		if (!res.ok) {
			// Only a definitive rejection signs the user out; network blips keep the refresh token.
			if (res.status === 400 || res.status === 401) this.save({ clientId: s.clientId });
			return false;
		}
		this.storeTokens(res.body, s.clientId);
		return true;
	}

	private storeTokens(body: any, clientId: string) {
		if (!body?.access_token) throw new Error("Plaud sign-in returned no access token.");
		const prev = this.load();
		this.save({
			clientId,
			accessToken: body.access_token,
			refreshToken: body.refresh_token ?? prev.refreshToken,
			expiresAt: typeof body.expires_in === "number" ? Date.now() + body.expires_in * 1000 : undefined,
		});
	}

	private async register(meta: AuthMetadata): Promise<string> {
		const res = await requestUrl({
			url: meta.registration_endpoint,
			method: "POST",
			contentType: "application/json",
			body: JSON.stringify({
				client_name: this.clientName,
				redirect_uris: [REDIRECT_URI],
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
				token_endpoint_auth_method: "none",
			}),
			throw: false,
		});
		const clientId = res.status < 300 ? res.json?.client_id : undefined;
		if (typeof clientId !== "string") {
			throw new Error(`Could not register with Plaud (HTTP ${res.status}).`);
		}
		this.save({ ...this.load(), clientId });
		return clientId;
	}

	private async tokenRequest(
		meta: AuthMetadata,
		params: Record<string, string>
	): Promise<{ ok: boolean; status: number; body?: any; error?: string; error_description?: string }> {
		const res = await requestUrl({
			url: meta.token_endpoint,
			method: "POST",
			contentType: "application/x-www-form-urlencoded",
			headers: { Accept: "application/json" },
			body: form(params),
			throw: false,
		});
		let body: any;
		try {
			body = res.json;
		} catch {
			body = undefined;
		}
		return {
			ok: res.status >= 200 && res.status < 300,
			status: res.status,
			body,
			error: body?.error,
			error_description: body?.error_description,
		};
	}

	/**
	 * Discover endpoints, but only accept ones on Plaud's own origin: tokens and
	 * codes must never be sent anywhere else, whatever the metadata says.
	 */
	private metadata(): Promise<AuthMetadata> {
		if (!this.metadataPromise) {
			this.metadataPromise = (async () => {
				try {
					const res = await requestUrl({
						url: `${CLOUD_ORIGIN}/.well-known/oauth-authorization-server`,
						throw: false,
					});
					const m = res.status === 200 ? res.json : undefined;
					const pick = (k: keyof AuthMetadata) =>
						typeof m?.[k] === "string" && sameOrigin(m[k]) ? m[k] : FALLBACK_METADATA[k];
					return {
						authorization_endpoint: pick("authorization_endpoint")!,
						token_endpoint: pick("token_endpoint")!,
						registration_endpoint: pick("registration_endpoint")!,
						revocation_endpoint: pick("revocation_endpoint"),
					};
				} catch {
					this.metadataPromise = undefined;
					return FALLBACK_METADATA;
				}
			})();
		}
		return this.metadataPromise;
	}

	private load(): Stored {
		const v = this.app.loadLocalStorage(STORAGE_KEY);
		return v && typeof v === "object" ? (v as Stored) : {};
	}

	private save(s: Stored) {
		this.app.saveLocalStorage(STORAGE_KEY, s);
	}
}

function sameOrigin(url: string): boolean {
	try {
		return new URL(url).origin === CLOUD_ORIGIN;
	} catch {
		return false;
	}
}

function form(params: Record<string, string>): string {
	return new URLSearchParams(params).toString();
}

function randomString(len: number): string {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
	const bytes = crypto.getRandomValues(new Uint8Array(len));
	let out = "";
	for (const b of bytes) out += alphabet[b % alphabet.length];
	return out;
}

async function pkceChallenge(verifier: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	let bin = "";
	for (const b of new Uint8Array(digest)) bin += String.fromCharCode(b);
	return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
