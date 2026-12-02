import {
	App,
	Modal,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	SuggestModal,
	TFile,
	normalizePath,
} from "obsidian";
import { ElicitParams, ElicitResult, McpToolError, StdioMcpClient } from "./mcp-client";
import {
	PlaudApi,
	PlaudRecording,
	TranscriptBlock,
	buildNote,
	formatDuration,
	formatTranscript,
	isRateLimit,
	recordingMoment,
	sanitizeFileName,
} from "./plaud";

interface PlaudSyncSettings {
	command: string;
	args: string;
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

const DEFAULT_SETTINGS: PlaudSyncSettings = {
	command: "npx",
	args: "-y @plaud-ai/mcp@latest",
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
	private client!: StdioMcpClient;
	private api!: PlaudApi;
	private statusEl!: HTMLElement;
	private syncing = false;
	private autoSyncHandle?: number;

	async onload() {
		await this.loadSettings();
		this.createClient();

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
			name: "Restart Plaud MCP server",
			callback: () => {
				this.createClient();
				new Notice("Plaud MCP server will restart on next use.");
			},
		});

		this.addSettingTab(new PlaudSyncSettingTab(this.app, this));

		this.app.workspace.onLayoutReady(() => {
			if (this.settings.syncOnStartup) window.setTimeout(() => void this.sync(true), 5000);
		});
		this.scheduleAutoSync();
	}

	onunload() {
		this.client?.stop();
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	createClient() {
		this.client?.stop();
		this.client = new StdioMcpClient({
			command: this.settings.command.trim() || "npx",
			args: splitArgs(this.settings.args),
			clientName: "obsidian-plaud-sync",
			clientVersion: this.manifest.version,
			onElicit: (params) => new ConfirmModal(this.app, params).ask(),
		});
		this.api = new PlaudApi(this.client);
	}

	scheduleAutoSync() {
		if (this.autoSyncHandle) window.clearInterval(this.autoSyncHandle);
		this.autoSyncHandle = undefined;
		const mins = this.settings.autoSyncMinutes;
		if (mins > 0) {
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

	async logout() {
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
			const server = this.client.serverInfo ? ` (server ${this.client.serverInfo.version})` : "";
			new Notice(`Plaud: connected${who ? ` as ${who}` : ""}${server}.`);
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
	 * Fetch notes + transcript and write a note. Returns undefined when Plaud
	 * has nothing to show yet (still processing) so it is retried next sync.
	 */
	/** Rebuild an imported note's content from Plaud (overwrites the note body). */
	async refreshNote(file: TFile, plaudId: string, quiet = false): Promise<void> {
		const n = quiet ? undefined : new Notice("Plaud: refreshing note…", 0);
		try {
			const rec = await this.api.getRecording(plaudId);
			await this.importRecording(rec, true, file);
			n?.hide();
			if (!quiet) new Notice("Plaud: note refreshed.");
		} catch (err) {
			n?.hide();
			if (quiet) throw err;
			this.handleError(err, "refresh");
		}
	}

	async importRecording(rec: PlaudRecording, force = false, target?: TFile): Promise<TFile | undefined> {
		const s = this.settings;
		const notes = s.includeSummary ? await this.api.getNotes(rec.id).catch(soft) : [];
		const segments = s.transcript !== "none" ? await this.api.getTranscript(rec.id, s.transcript).catch(soft) : [];
		const transcript = formatTranscript(segments ?? []);
		const hasSummary = (notes ?? []).some((n) => (n.data_content ?? "").trim());
		if (!force && !hasSummary && !transcript) return undefined;

		const content = buildNote(rec, notes ?? [], transcript, {
			tags: s.tags
				.split(/[,\s]+/)
				.map((t) => t.replace(/^#/, ""))
				.filter(Boolean),
			collapseTranscript: s.collapseTranscript,
		});

		if (target) {
			await this.app.vault.modify(target, content);
			return target;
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

	onOpen() {
		const { contentEl } = this;
		this.setTitle("Plaud");
		contentEl.createEl("p", { text: this.params.message, cls: "plaud-sync-elicit-message" });
		new Setting(contentEl)
			.addButton((b) => b.setButtonText("Cancel").onClick(() => this.finish({ action: "decline" })))
			.addButton((b) =>
				b
					.setButtonText("Confirm")
					.setCta()
					.onClick(() => {
						// Accept: set every boolean field in the requested form to true.
						const content: Record<string, unknown> = {};
						for (const [k, v] of Object.entries(this.params.requestedSchema?.properties ?? {})) {
							content[k] = v.type === "boolean" ? true : v.default ?? "";
						}
						this.finish({ action: "accept", content });
					})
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

		new Setting(containerEl)
			.setName("Account")
			.setDesc("Sign in opens your browser for Plaud OAuth. The token is stored by the Plaud MCP server in ~/.plaud.")
			.addButton((b) => b.setButtonText("Log in").onClick(() => void this.plugin.login()))
			.addButton((b) => b.setButtonText("Check connection").onClick(() => void this.plugin.checkConnection()));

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

		new Setting(containerEl).setName("MCP server").setHeading();

		new Setting(containerEl)
			.setName("Command")
			.setDesc("Launches the Plaud MCP server. Use a full path (e.g. /opt/homebrew/bin/npx) if npx isn't found.")
			.addText((t) =>
				t.setValue(s.command).onChange(async (v) => {
					s.command = v;
					await save(true);
				})
			);

		new Setting(containerEl)
			.setName("Arguments")
			.addText((t) =>
				t.setValue(s.args).onChange(async (v) => {
					s.args = v;
					await save(true);
				})
			);
	}
}
