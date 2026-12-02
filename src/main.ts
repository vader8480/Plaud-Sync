import {
	App,
	Modal,
	Notice,
	Platform,
	Plugin,
	PluginSettingTab,
	Setting,
	SuggestModal,
	TFile,
	normalizePath,
} from "obsidian";
import { ElicitParams, ElicitResult, McpClient, McpToolError, StdioMcpClient } from "./mcp-client";
import { HttpMcpClient } from "./http-client";
import { AUTH_PROTOCOL_ACTION, CLOUD_MCP_URL, PlaudCloudAuth } from "./cloud-auth";
import {
	PlaudApi,
	PlaudRecording,
	TranscriptBlock,
	buildNote,
	formatDuration,
	formatTranscript,
	isRateLimit,
	isUnedited,
	recordingMoment,
	stampHash,
	sanitizeFileName,
} from "./plaud";

interface PlaudSyncSettings {
	folder: string;
	fileNameFormat: string;
	includeSummary: boolean;
	transcript: "none" | TranscriptBlock;
	collapseTranscript: boolean;
	tags: string;
	lookbackDays: number;
	minDurationSeconds: number;
	syncOnStartup: boolean;
	autoSyncMinutes: number;
}

/**
 * Per-device settings, kept in Obsidian's local storage — NOT in the vault's
 * data.json. The launch command must not be writable by anyone who can write to
 * the vault (sync, shared folders), and the connection mode / auto-sync choice
 * differ between a desktop and a phone sharing one synced vault.
 */
type ConnectionMode = "local" | "cloud";

interface ServerSettings {
	/** local = run the Plaud MCP server on this computer (desktop only); cloud = Plaud's hosted server. */
	mode: ConnectionMode;
	command: string;
	args: string;
	/**
	 * Whether this device runs startup/interval syncs. Off by default on mobile so
	 * a phone and a desktop don't both import the same new recording before
	 * Obsidian Sync carries one device's note to the other.
	 */
	autoSyncHere: boolean;
}

/** Pinned on purpose: upgrade deliberately, don't auto-run whatever npm serves as "latest". */
export const PLAUD_MCP_VERSION = "0.3.15";

const DEFAULT_SERVER: ServerSettings = {
	mode: Platform.isDesktopApp ? "local" : "cloud",
	autoSyncHere: !Platform.isMobile,
	command: "npx",
	args: `-y @plaud-ai/mcp@${PLAUD_MCP_VERSION}`,
};

const SERVER_STORAGE_KEY = "plaud-sync-server";

const DEFAULT_SETTINGS: PlaudSyncSettings = {
	folder: "Plaud",
	fileNameFormat: "YYYY-MM-DD HHmm",
	includeSummary: true,
	transcript: "transaction",
	collapseTranscript: true,
	tags: "plaud",
	lookbackDays: 30,
	minDurationSeconds: 30,
	syncOnStartup: false,
	autoSyncMinutes: 0,
};

export default class PlaudSyncPlugin extends Plugin {
	settings!: PlaudSyncSettings;
	server!: ServerSettings;
	cloudAuth!: PlaudCloudAuth;
	private client!: McpClient;
	private api!: PlaudApi;
	private statusEl!: HTMLElement;
	private syncing = false;
	private autoSyncHandle?: number;

	async onload() {
		await this.loadSettings();
		this.cloudAuth = new PlaudCloudAuth(this.app, "Obsidian Plaud Sync");
		this.createClient();

		// Plaud cloud sign-in returns here: obsidian://plaud-sync-auth?code=…&state=…
		this.registerObsidianProtocolHandler(AUTH_PROTOCOL_ACTION, (params) => void this.finishCloudLogin(params));

		this.statusEl = this.addStatusBarItem();
		this.setStatus("");

		this.addRibbonIcon("mic", "Sync Plaud recordings", () => void this.sync());

		this.addCommand({ id: "sync", name: "Sync recent recordings", callback: () => void this.sync() });
		this.addCommand({
			id: "import-recording",
			name: "Import a recording…",
			callback: () => void this.pickRecording(),
		});
		this.addCommand({
			id: "refresh-note",
			name: "Refresh this note from Plaud",
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				const id = file && this.app.metadataCache.getFileCache(file)?.frontmatter?.plaud_id;
				if (!file || typeof id !== "string") return false;
				if (!checking) void this.refreshNote(file, id);
				return true;
			},
		});
		this.addCommand({ id: "login", name: "Log in to Plaud", callback: () => void this.login() });
		this.addCommand({ id: "logout", name: "Log out of Plaud", callback: () => void this.logout() });
		this.addCommand({
			id: "check-connection",
			name: "Check connection",
			callback: () => void this.checkConnection(),
		});
		this.addCommand({
			id: "restart-server",
			name: "Restart Plaud connection",
			callback: () => {
				this.createClient();
				new Notice("Plaud connection will restart on next use.");
			},
		});

		this.addSettingTab(new PlaudSyncSettingTab(this.app, this));

		this.app.workspace.onLayoutReady(() => {
			if (this.settings.syncOnStartup && this.server.autoSyncHere) {
				window.setTimeout(() => void this.sync(true), 5000);
			}
		});
		this.scheduleAutoSync();
	}

	onunload() {
		this.client?.stop();
	}

	async loadSettings() {
		const data = (await this.loadData()) ?? {};
		// v1.0 kept command/args in data.json. Drop them rather than trusting a
		// command that came from the vault; only the old default is silently upgraded.
		if ("command" in data || "args" in data) {
			const wasDefault =
				(data.command ?? "npx") === "npx" && /^-y @plaud-ai\/mcp@[\w.]+$/.test(String(data.args ?? "").trim());
			if (!wasDefault) {
				new Notice(
					"Plaud Sync: the MCP server command is now a per-device setting and was reset to the default. Re-enter your custom command in settings if you need it.",
					15000
				);
			}
			delete data.command;
			delete data.args;
			await this.saveData(data);
		}
		this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
		const stored = this.app.loadLocalStorage(SERVER_STORAGE_KEY);
		this.server = Object.assign({}, DEFAULT_SERVER, stored && typeof stored === "object" ? stored : {});
		if (!Platform.isDesktopApp) this.server.mode = "cloud"; // mobile can't run local programs
	}

	get mode(): ConnectionMode {
		return Platform.isDesktopApp ? this.server.mode : "cloud";
	}

	saveServerSettings() {
		this.app.saveLocalStorage(SERVER_STORAGE_KEY, this.server);
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	createClient() {
		this.client?.stop();
		if (this.mode === "cloud") {
			this.client = new HttpMcpClient({
				url: CLOUD_MCP_URL,
				tokens: this.cloudAuth,
				clientName: "obsidian-plaud-sync",
				clientVersion: this.manifest.version,
			});
			this.api = new PlaudApi(this.client);
			return;
		}
		this.client = new StdioMcpClient({
			command: this.server.command.trim() || DEFAULT_SERVER.command,
			args: splitArgs(this.server.args),
			clientName: "obsidian-plaud-sync",
			clientVersion: this.manifest.version,
			onElicit: async (params) => {
				if (!ConfirmModal.isSupported(params)) {
					console.warn("[plaud-sync] declined unsupported elicitation request", params?.requestedSchema);
					return { action: "decline" };
				}
				return new ConfirmModal(this.app, params).ask();
			},
		});
		this.api = new PlaudApi(this.client);
	}

	scheduleAutoSync() {
		if (this.autoSyncHandle) window.clearInterval(this.autoSyncHandle);
		this.autoSyncHandle = undefined;
		const mins = this.settings.autoSyncMinutes;
		if (mins > 0 && this.server.autoSyncHere) {
			this.autoSyncHandle = window.setInterval(() => void this.sync(true), mins * 60_000);
			this.registerInterval(this.autoSyncHandle);
		}
	}

	private setStatus(text: string) {
		this.statusEl.setText(text ? `Plaud: ${text}` : "");
	}

	// ---------------------------------------------------------------------

	private handleError(err: unknown, context: string) {
		console.error(`[plaud-sync] ${context}`, err);
		if (err instanceof McpToolError && err.isAuthError) {
			new Notice(
				"Plaud: not signed in. Run “Plaud Sync: Log in to Plaud” from the command palette.",
				10000
			);
			return;
		}
		const msg = err instanceof Error ? err.message : String(err);
		new Notice(`Plaud ${context} failed: ${msg}`, 10000);
	}

	async login() {
		if (this.mode === "cloud") return this.startCloudLogin();
		const notice = new Notice("Plaud: starting sign-in… confirm the prompt, then finish in your browser.", 0);
		try {
			const text = await this.api.login();
			notice.hide();
			new Notice(`Plaud: ${summarize(text)}`, 10000);
			// Fresh process so it picks up the new token file.
			this.createClient();
		} catch (err) {
			notice.hide();
			this.handleError(err, "login");
		}
	}

	async startCloudLogin() {
		try {
			const url = await this.cloudAuth.startLogin();
			// Opened from a button tap: iOS/Android only let an app open the browser
			// in direct response to a tap, and the awaits above lose the original one.
			new SignInLinkModal(this.app, url).open();
		} catch (err) {
			this.handleError(err, "login");
		}
	}

	private async finishCloudLogin(params: Record<string, string | undefined>) {
		try {
			await this.cloudAuth.completeLogin(params);
			this.createClient();
			new Notice("Plaud: signed in to Plaud cloud.");
		} catch (err) {
			this.handleError(err, "login");
		}
	}

	async logout() {
		if (this.mode === "cloud") {
			await this.cloudAuth.logout();
			this.createClient();
			new Notice("Plaud: signed out of Plaud cloud on this device.");
			return;
		}
		try {
			const text = await this.api.logout();
			new Notice(`Plaud: ${summarize(text)}`);
			this.createClient();
		} catch (err) {
			this.handleError(err, "logout");
		}
	}

	async checkConnection() {
		const notice = new Notice("Plaud: connecting…", 0);
		try {
			const user = await this.api.getCurrentUser();
			notice.hide();
			const who =
				user?.nickname || user?.name || user?.email || user?.user?.nickname || user?.user?.email || "";
			const where = this.mode === "cloud" ? "Plaud cloud" : "local server";
			const ver = this.client.serverInfo?.version ? ` ${this.client.serverInfo.version}` : "";
			new Notice(`Plaud: connected${who ? ` as ${who}` : ""} via ${where}${ver}.`);
		} catch (err) {
			notice.hide();
			this.handleError(err, "connection check");
		}
	}

	/** Map plaud_id → file for every note in the vault that came from Plaud. */
	private existingRecordings(): Map<string, TFile> {
		const map = new Map<string, TFile>();
		for (const file of this.app.vault.getMarkdownFiles()) {
			const id = this.app.metadataCache.getFileCache(file)?.frontmatter?.plaud_id;
			if (typeof id === "string") map.set(id, file);
		}
		return map;
	}

	async sync(quiet = false) {
		if (this.syncing) {
			if (!quiet) new Notice("Plaud sync already running.");
			return;
		}
		this.syncing = true;
		this.setStatus("syncing…");
		let imported = 0;
		let pending = 0;
		let failed = 0;
		try {
			const existing = this.existingRecordings();
			const cutoff = window.moment().subtract(this.settings.lookbackDays, "days").startOf("day");
			const candidates: PlaudRecording[] = [];
			const pageSize = 50;
			for (let page = 1; page <= 20; page++) {
				const recs = await this.api.listFiles(page, pageSize, cutoff.clone().utc().format("YYYY-MM-DD"));
				let reachedCutoff = false;
				for (const rec of recs) {
					if (recordingMoment(rec).isBefore(cutoff)) {
						reachedCutoff = true;
						continue;
					}
					if (existing.has(rec.id)) continue;
					if ((rec.duration ?? 0) < this.settings.minDurationSeconds * 1000) continue;
					candidates.push(rec);
				}
				if (recs.length < pageSize || reachedCutoff) break;
			}

			for (const [i, rec] of candidates.entries()) {
				this.setStatus(`importing ${i + 1}/${candidates.length}`);
				try {
					const file = await this.importRecording(rec);
					if (file) imported++;
					else pending++;
				} catch (err) {
					if (err instanceof McpToolError && err.isAuthError) throw err;
					if (isRateLimit(err)) {
						// Still limited after backoff: stop; the rest are picked up next sync.
						pending += candidates.length - i;
						break;
					}
					failed++;
					console.error(`[plaud-sync] failed to import ${rec.id}`, err);
				}
			}

			if (!quiet || imported || failed) {
				const parts = [`${imported} imported`];
				if (pending) parts.push(`${pending} deferred to next sync`);
				if (failed) parts.push(`${failed} failed (see console)`);
				new Notice(`Plaud sync: ${parts.join(", ")}.`);
			}
		} catch (err) {
			this.handleError(err, "sync");
		} finally {
			this.syncing = false;
			this.setStatus("");
		}
	}

	/**
	 * Rebuild an imported note from Plaud. Overwrites the note, so if the user
	 * has edited it since import they must confirm first (quiet mode refuses).
	 */
	async refreshNote(file: TFile, plaudId: string, quiet = false): Promise<void> {
		const snapshot = await this.app.vault.read(file);
		if (!isUnedited(snapshot)) {
			if (quiet) throw new Error("note was edited since import; not overwriting");
			const ok = await new YesNoModal(
				this.app,
				"Overwrite your changes?",
				`“${file.basename}” has been edited since it was imported (or predates edit tracking). Refreshing replaces the whole note with Plaud's current version.`,
				"Overwrite"
			).ask();
			if (!ok) return;
		}
		const n = quiet ? undefined : new Notice("Plaud: refreshing note…", 0);
		try {
			const rec = await this.api.getRecording(plaudId);
			await this.importRecording(rec, true, { file, snapshot });
			n?.hide();
			if (!quiet) new Notice("Plaud: note refreshed.");
		} catch (err) {
			n?.hide();
			if (quiet) throw err;
			this.handleError(err, "refresh");
		}
	}

	/**
	 * Fetch notes + transcript and write a note. Returns undefined when Plaud
	 * has nothing to show yet (still processing) so it is retried next sync.
	 * With `target`, overwrites that note — only if it still equals `snapshot`.
	 */
	async importRecording(
		rec: PlaudRecording,
		force = false,
		target?: { file: TFile; snapshot: string }
	): Promise<TFile | undefined> {
		const s = this.settings;
		const notes = s.includeSummary ? await this.api.getNotes(rec.id).catch(soft) : [];
		const segments = s.transcript !== "none" ? await this.api.getTranscript(rec.id, s.transcript).catch(soft) : [];
		const transcript = formatTranscript(segments ?? []);
		const hasSummary = (notes ?? []).some((n) => (n.data_content ?? "").trim());
		if (!force && !hasSummary && !transcript) return undefined;

		const content = stampHash(buildNote(rec, notes ?? [], transcript, {
			tags: s.tags
				.split(/[,\s]+/)
				.map((t) => t.replace(/^#/, ""))
				.filter(Boolean),
			collapseTranscript: s.collapseTranscript,
		}));

		if (target) {
			await this.app.vault.process(target.file, (current) => {
				if (current !== target.snapshot) throw new Error("note changed while refreshing; not overwriting");
				return content;
			});
			return target.file;
		}

		const folder = normalizePath(s.folder || "/");
		if (folder !== "/" && !this.app.vault.getAbstractFileByPath(folder)) {
			await this.app.vault.createFolder(folder);
		}
		const prefix = s.fileNameFormat ? recordingMoment(rec).format(s.fileNameFormat) + " " : "";
		const base = sanitizeFileName(prefix + (rec.name || "Untitled recording"));
		let path = normalizePath(`${folder}/${base}.md`);
		for (let n = 2; this.app.vault.getAbstractFileByPath(path); n++) {
			path = normalizePath(`${folder}/${base} (${n}).md`);
		}
		return this.app.vault.create(path, content);
	}

	async pickRecording() {
		const notice = new Notice("Plaud: loading recordings…", 0);
		try {
			const recs: PlaudRecording[] = [];
			for (let page = 1; page <= 4; page++) {
				const batch = await this.api.listFiles(page, 50);
				recs.push(...batch);
				if (batch.length < 50) break;
			}
			notice.hide();
			new RecordingSuggestModal(this.app, recs, this.existingRecordings(), async (rec, existing) => {
				if (existing) {
					await this.app.workspace.getLeaf().openFile(existing);
					return;
				}
				const n = new Notice(`Plaud: importing “${rec.name}”…`, 0);
				try {
					const file = await this.importRecording(rec, true);
					n.hide();
					if (file) await this.app.workspace.getLeaf().openFile(file);
				} catch (err) {
					n.hide();
					this.handleError(err, "import");
				}
			}).open();
		} catch (err) {
			notice.hide();
			this.handleError(err, "listing recordings");
		}
	}
}

/**
 * A missing note/transcript shouldn't abort the import, but auth errors and
 * rate limits must — otherwise we'd write a note with a section silently missing.
 */
function soft(err: unknown): never[] {
	if (err instanceof McpToolError && err.isAuthError) throw err;
	if (isRateLimit(err)) throw err;
	console.warn("[plaud-sync]", err);
	return [];
}

function summarize(text: string): string {
	const t = text.replace(/\s+/g, " ").trim();
	return t.length > 300 ? t.slice(0, 300) + "…" : t;
}

/** Split a command-line string into args, honouring simple quotes. */
function splitArgs(s: string): string[] {
	const out: string[] = [];
	const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3]);
	return out;
}

// -------------------------------------------------------------------------

/** Shows an MCP elicitation request (Plaud uses it to confirm OAuth login). */
class ConfirmModal extends Modal {
	private resolve!: (r: ElicitResult) => void;
	private settled = false;

	constructor(app: App, private params: ElicitParams) {
		super(app);
	}

	ask(): Promise<ElicitResult> {
		return new Promise((resolve) => {
			this.resolve = resolve;
			this.open();
		});
	}

	private finish(result: ElicitResult) {
		if (this.settled) return;
		this.settled = true;
		this.resolve(result);
		this.close();
	}

	/**
	 * Plaud only ever asks a single yes/no ("confirm") question. Anything else is
	 * unexpected, so it is declined without being shown.
	 */
	static isSupported(params: ElicitParams): boolean {
		const props = Object.entries(params?.requestedSchema?.properties ?? {});
		return (
			typeof params?.message === "string" &&
			props.length === 1 &&
			props[0][1]?.type === "boolean"
		);
	}

	onOpen() {
		const { contentEl } = this;
		const [[field, spec]] = Object.entries(this.params.requestedSchema!.properties!);
		this.setTitle("Plaud is asking for confirmation");
		contentEl.createEl("p", { text: this.params.message, cls: "plaud-sync-elicit-message" });
		contentEl.createEl("small", {
			text: `Confirm answers “yes” to: ${spec.title || field}`,
			cls: "plaud-sync-suggest-meta",
		});
		new Setting(contentEl)
			.addButton((b) => b.setButtonText("Cancel").onClick(() => this.finish({ action: "decline" })))
			.addButton((b) =>
				b
					.setButtonText("Confirm")
					.setCta()
					.onClick(() => this.finish({ action: "accept", content: { [field]: true } }))
			);
	}

	onClose() {
		this.contentEl.empty();
		this.finish({ action: "cancel" });
	}
}

class RecordingSuggestModal extends SuggestModal<PlaudRecording> {
	constructor(
		app: App,
		private recs: PlaudRecording[],
		private existing: Map<string, TFile>,
		private onPick: (rec: PlaudRecording, existing?: TFile) => void
	) {
		super(app);
		this.setPlaceholder("Search Plaud recordings…");
	}

	getSuggestions(query: string): PlaudRecording[] {
		const q = query.toLowerCase();
		return this.recs.filter((r) => (r.name ?? "").toLowerCase().includes(q));
	}

	renderSuggestion(rec: PlaudRecording, el: HTMLElement) {
		el.createDiv({ text: rec.name || "Untitled recording" });
		const meta = [recordingMoment(rec).format("YYYY-MM-DD HH:mm"), formatDuration(rec.duration)];
		if (this.existing.has(rec.id)) meta.push("already imported");
		el.createEl("small", { text: meta.filter(Boolean).join(" · "), cls: "plaud-sync-suggest-meta" });
	}

	onChooseSuggestion(rec: PlaudRecording) {
		this.onPick(rec, this.existing.get(rec.id));
	}
}

class PlaudSyncSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: PlaudSyncPlugin) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		const s = this.plugin.settings;
		const save = async (restartClient = false) => {
			await this.plugin.saveSettings();
			if (restartClient) this.plugin.createClient();
		};
		containerEl.empty();

		const server = this.plugin.server;
		const saveServer = () => {
			this.plugin.saveServerSettings();
			this.plugin.createClient();
		};
		const cloud = this.plugin.mode === "cloud";

		if (Platform.isDesktopApp) {
			new Setting(containerEl)
				.setName("Connection")
				.setDesc(
					"Local runs Plaud's MCP server on this computer. Plaud cloud uses Plaud's hosted server (the only option on mobile). Applies to this device only."
				)
				.addDropdown((d) =>
					d
						.addOption("local", "Local (this computer)")
						.addOption("cloud", "Plaud cloud")
						.setValue(server.mode)
						.onChange((v) => {
							server.mode = v as ConnectionMode;
							saveServer();
							this.display();
						})
				);
		}

		const account = new Setting(containerEl)
			.setName("Account")
			.setDesc(
				cloud
					? this.plugin.cloudAuth.signedIn
						? "Signed in to Plaud cloud on this device."
						: "Not signed in. Log in opens your browser; you'll be sent back to Obsidian."
					: "Log in opens your browser for Plaud OAuth. The token is stored by the Plaud MCP server in ~/.plaud."
			)
			.addButton((b) => b.setButtonText("Log in").onClick(() => void this.plugin.login()))
			.addButton((b) => b.setButtonText("Check connection").onClick(() => void this.plugin.checkConnection()));
		if (cloud && this.plugin.cloudAuth.signedIn) {
			account.addButton((b) =>
				b.setButtonText("Log out").onClick(async () => {
					await this.plugin.logout();
					this.display();
				})
			);
		}

		new Setting(containerEl).setName("Import").setHeading();

		new Setting(containerEl)
			.setName("Folder")
			.setDesc("Where recording notes are created.")
			.addText((t) =>
				t.setPlaceholder("Plaud").setValue(s.folder).onChange(async (v) => {
					s.folder = v.trim();
					await save();
				})
			);

		new Setting(containerEl)
			.setName("File name date prefix")
			.setDesc("Moment.js format put before the recording name. Leave empty for no prefix.")
			.addText((t) =>
				t.setPlaceholder("YYYY-MM-DD HHmm").setValue(s.fileNameFormat).onChange(async (v) => {
					s.fileNameFormat = v;
					await save();
				})
			);

		new Setting(containerEl)
			.setName("Include AI summary")
			.setDesc("Adds Plaud's generated notes (summary, action items, templates).")
			.addToggle((t) =>
				t.setValue(s.includeSummary).onChange(async (v) => {
					s.includeSummary = v;
					await save();
				})
			);

		new Setting(containerEl)
			.setName("Transcript")
			.addDropdown((d) =>
				d
					.addOption("transaction", "Raw transcript")
					.addOption("transaction_polish", "AI-polished transcript")
					.addOption("none", "Don't include")
					.setValue(s.transcript)
					.onChange(async (v) => {
						s.transcript = v as PlaudSyncSettings["transcript"];
						await save();
					})
			);

		new Setting(containerEl)
			.setName("Collapse transcript")
			.setDesc("Put the transcript inside a folded callout.")
			.addToggle((t) =>
				t.setValue(s.collapseTranscript).onChange(async (v) => {
					s.collapseTranscript = v;
					await save();
				})
			);

		new Setting(containerEl)
			.setName("Tags")
			.setDesc("Comma-separated tags added to each note's properties.")
			.addText((t) =>
				t.setValue(s.tags).onChange(async (v) => {
					s.tags = v;
					await save();
				})
			);

		new Setting(containerEl).setName("Sync").setHeading();

		new Setting(containerEl)
			.setName("Look back (days)")
			.setDesc("Sync imports recordings from this many days back that aren't in the vault yet.")
			.addText((t) =>
				t.setValue(String(s.lookbackDays)).onChange(async (v) => {
					const n = parseInt(v, 10);
					if (n > 0) {
						s.lookbackDays = n;
						await save();
					}
				})
			);

		new Setting(containerEl)
			.setName("Minimum length (seconds)")
			.setDesc("Skip accidental recordings shorter than this.")
			.addText((t) =>
				t.setValue(String(s.minDurationSeconds)).onChange(async (v) => {
					const n = parseInt(v, 10);
					if (n >= 0) {
						s.minDurationSeconds = n;
						await save();
					}
				})
			);

		new Setting(containerEl)
			.setName("Sync on startup")
			.addToggle((t) =>
				t.setValue(s.syncOnStartup).onChange(async (v) => {
					s.syncOnStartup = v;
					await save();
				})
			);

		new Setting(containerEl)
			.setName("Automatic sync on this device")
			.setDesc(
				"Run the startup and interval syncs on this device. Keep it on for just one device (e.g. your computer) to avoid duplicate notes when several devices share a synced vault."
			)
			.addToggle((t) =>
				t.setValue(server.autoSyncHere).onChange((v) => {
					server.autoSyncHere = v;
					this.plugin.saveServerSettings();
					this.plugin.scheduleAutoSync();
				})
			);

		new Setting(containerEl)
			.setName("Auto-sync interval (minutes)")
			.setDesc("0 turns auto-sync off.")
			.addText((t) =>
				t.setValue(String(s.autoSyncMinutes)).onChange(async (v) => {
					const n = parseInt(v, 10);
					if (n >= 0) {
						s.autoSyncMinutes = n;
						await save();
						this.plugin.scheduleAutoSync();
					}
				})
			);

		if (cloud) return;

		new Setting(containerEl)
			.setName("Local MCP server")
			.setDesc("Stored on this device only, never in the vault.")
			.setHeading();

		new Setting(containerEl)
			.setName("Command")
			.setDesc("Launches the Plaud MCP server. Use a full path (e.g. /opt/homebrew/bin/npx) if npx isn't found.")
			.addText((t) =>
				t.setValue(server.command).onChange((v) => {
					server.command = v;
					saveServer();
				})
			);

		new Setting(containerEl)
			.setName("Arguments")
			.setDesc(
				`Pinned to @plaud-ai/mcp@${PLAUD_MCP_VERSION}. Change the version here to upgrade deliberately; avoid @latest, which runs any new release unreviewed.`
			)
			.addText((t) =>
				t.setValue(server.args).onChange((v) => {
					server.args = v;
					saveServer();
				})
			)
			.addExtraButton((b) =>
				b
					.setIcon("rotate-ccw")
					.setTooltip("Reset to default")
					.onClick(() => {
						Object.assign(server, { command: DEFAULT_SERVER.command, args: DEFAULT_SERVER.args });
						saveServer();
						this.display();
					})
			);
	}
}

class YesNoModal extends Modal {
	private resolve!: (ok: boolean) => void;
	private settled = false;

	constructor(app: App, private heading: string, private message: string, private yesLabel: string) {
		super(app);
	}

	ask(): Promise<boolean> {
		return new Promise((resolve) => {
			this.resolve = resolve;
			this.open();
		});
	}

	private finish(ok: boolean) {
		if (this.settled) return;
		this.settled = true;
		this.resolve(ok);
		this.close();
	}

	onOpen() {
		this.setTitle(this.heading);
		this.contentEl.createEl("p", { text: this.message });
		new Setting(this.contentEl)
			.addButton((b) => b.setButtonText("Cancel").onClick(() => this.finish(false)))
			.addButton((b) => b.setButtonText(this.yesLabel).setWarning().onClick(() => this.finish(true)));
	}

	onClose() {
		this.contentEl.empty();
		this.finish(false);
	}
}

/** Lets the user open the Plaud sign-in page with a real tap (required on mobile). */
class SignInLinkModal extends Modal {
	constructor(app: App, private url: string) {
		super(app);
	}

	onOpen() {
		const { contentEl } = this;
		this.setTitle("Sign in to Plaud");
		contentEl.createEl("p", {
			text: "Sign in to Plaud in your browser. When Plaud shows its green check mark, allow it to open Obsidian, or tap the blue link at the bottom of that page. You'll come back here signed in.",
		});
		const buttons = contentEl.createDiv({ cls: "plaud-sync-signin-buttons" });
		// A real link: Obsidian opens external links in the system browser on every platform.
		const link = buttons.createEl("a", {
			text: "Open Plaud sign-in",
			href: this.url,
			cls: "mod-cta plaud-sync-signin-link",
		});
		link.setAttr("target", "_blank");
		link.setAttr("rel", "noopener");
		link.addEventListener("click", () => window.setTimeout(() => this.close(), 300));
		const copy = buttons.createEl("button", { text: "Copy link" });
		copy.addEventListener("click", async () => {
			await navigator.clipboard.writeText(this.url);
			new Notice("Sign-in link copied. Paste it into your browser.");
		});
	}

	onClose() {
		this.contentEl.empty();
	}
}
