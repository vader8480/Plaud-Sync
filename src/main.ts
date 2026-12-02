import { Notice, Plugin, TFile, moment, normalizePath } from "obsidian";
import { AUTH_PROTOCOL_ACTION, CLOUD_MCP_URL, PlaudCloudAuth } from "./auth/cloud-auth";
import { McpToolError } from "./mcp/client";
import { HttpMcpClient } from "./mcp/http-client";
import { PlaudApi, PlaudRecording, isRateLimit } from "./plaud/api";
import {
	buildNote,
	formatTranscript,
	isUnedited,
	recordingMoment,
	sanitizeFileName,
	stampHash,
} from "./plaud/note-format";
import {
	DEFAULT_DEVICE,
	DEFAULT_SETTINGS,
	DEVICE_STORAGE_KEY,
	DeviceSettings,
	PlaudMcpSettings,
	PlaudMcpSettingTab,
} from "./settings";
import { RecordingSuggestModal, SignInLinkModal, YesNoModal } from "./ui/modals";

export default class PlaudMcpPlugin extends Plugin {
	settings!: PlaudMcpSettings;
	device!: DeviceSettings;
	cloudAuth!: PlaudCloudAuth;
	private client!: HttpMcpClient;
	private api!: PlaudApi;
	private statusEl!: HTMLElement;
	private syncing = false;
	private autoSyncHandle?: number;

	async onload() {
		await this.loadSettings();
		this.cloudAuth = new PlaudCloudAuth(this.app, "Obsidian Plaud MCP");
		this.createClient();

		// The Plaud sign-in returns here: obsidian://plaud-mcp-auth?code=…&state=…
		this.registerObsidianProtocolHandler(AUTH_PROTOCOL_ACTION, (params) => void this.finishLogin(params));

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

		this.addSettingTab(new PlaudMcpSettingTab(this.app, this));

		this.app.workspace.onLayoutReady(() => {
			if (this.settings.syncOnStartup && this.device.autoSyncHere) {
				const timer = window.setTimeout(() => void this.sync(true), 5000);
				this.register(() => window.clearTimeout(timer));
			}
		});
		this.scheduleAutoSync();
	}

	onunload() {
		this.client?.stop();
	}

	async loadSettings() {
		const data = (await this.loadData()) ?? {};
		this.settings = Object.assign({}, DEFAULT_SETTINGS, pick(data, Object.keys(DEFAULT_SETTINGS)));
		const stored = this.app.loadLocalStorage(DEVICE_STORAGE_KEY);
		this.device = Object.assign({}, DEFAULT_DEVICE, stored && typeof stored === "object" ? stored : {});
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	saveDeviceSettings() {
		this.app.saveLocalStorage(DEVICE_STORAGE_KEY, this.device);
	}

	createClient() {
		this.client?.stop();
		this.client = new HttpMcpClient({
			url: CLOUD_MCP_URL,
			tokens: this.cloudAuth,
			clientName: "obsidian-plaud-mcp",
			clientVersion: this.manifest.version,
		});
		this.api = new PlaudApi(this.client);
	}

	scheduleAutoSync() {
		if (this.autoSyncHandle) window.clearInterval(this.autoSyncHandle);
		this.autoSyncHandle = undefined;
		const mins = this.settings.autoSyncMinutes;
		if (mins > 0 && this.device.autoSyncHere) {
			this.autoSyncHandle = window.setInterval(() => void this.sync(true), mins * 60_000);
			this.registerInterval(this.autoSyncHandle);
		}
	}

	private setStatus(text: string) {
		this.statusEl.setText(text ? `Plaud: ${text}` : "");
	}

	// ---------------------------------------------------------------------

	private handleError(err: unknown, context: string) {
		console.error(`[plaud-mcp] ${context}`, err);
		if (err instanceof McpToolError && err.isAuthError) {
			new Notice("Plaud: not signed in. Run “Log in to Plaud” from the command palette.", 10000);
			return;
		}
		const msg = err instanceof Error ? err.message : String(err);
		new Notice(`Plaud ${context} failed: ${msg}`, 10000);
	}

	async login() {
		try {
			const url = await this.cloudAuth.startLogin();
			// Opened from a button tap: iOS/Android only let an app open the browser
			// in direct response to a tap, and the awaits above lose the original one.
			new SignInLinkModal(this.app, url).open();
		} catch (err) {
			this.handleError(err, "login");
		}
	}

	private async finishLogin(params: Record<string, string | undefined>) {
		try {
			await this.cloudAuth.completeLogin(params);
			this.createClient();
			new Notice("Plaud: signed in.");
		} catch (err) {
			this.handleError(err, "login");
		}
	}

	async logout() {
		await this.cloudAuth.logout();
		this.createClient();
		new Notice("Plaud: signed out on this device.");
	}

	async checkConnection() {
		const notice = new Notice("Plaud: connecting…", 0);
		try {
			const user = await this.api.getCurrentUser();
			notice.hide();
			const who =
				user?.nickname || user?.name || user?.email || user?.user?.nickname || user?.user?.email || "";
			new Notice(`Plaud: connected${who ? ` as ${who}` : ""}.`);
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
			const cutoff = moment().subtract(this.settings.lookbackDays, "days").startOf("day");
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
					console.error(`[plaud-mcp] failed to import ${rec.id}`, err);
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
		const notes = s.includeSummary ? await optional(this.api.getNotes(rec.id)) : [];
		const segments = s.transcript !== "none" ? await optional(this.api.getTranscript(rec.id, s.transcript)) : [];
		const transcript = formatTranscript(segments);
		const hasSummary = notes.some((n) => (n.data_content ?? "").trim());
		if (!force && !hasSummary && !transcript) return undefined;

		const content = stampHash(
			buildNote(rec, notes, transcript, {
				tags: s.tags
					.split(/[,\s]+/)
					.map((t) => t.replace(/^#/, ""))
					.filter(Boolean),
				collapseTranscript: s.collapseTranscript,
			})
		);

		if (target) {
			await this.app.vault.process(target.file, (current) => {
				if (current !== target.snapshot) throw new Error("note changed while refreshing; not overwriting");
				return content;
			});
			return target.file;
		}

		const folder = normalizePath(s.folder || "/");
		if (folder !== "/" && !this.app.vault.getFolderByPath(folder)) {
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
			new RecordingSuggestModal(this.app, recs, this.existingRecordings(), (rec, existing) =>
				void this.openOrImport(rec, existing)
			).open();
		} catch (err) {
			notice.hide();
			this.handleError(err, "listing recordings");
		}
	}

	private async openOrImport(rec: PlaudRecording, existing?: TFile) {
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
	}
}

/**
 * A missing note/transcript shouldn't abort the import, but auth errors and
 * rate limits must — otherwise we'd write a note with a section silently missing.
 */
async function optional<T>(p: Promise<T[]>): Promise<T[]> {
	try {
		return await p;
	} catch (err) {
		if (err instanceof McpToolError && err.isAuthError) throw err;
		if (isRateLimit(err)) throw err;
		return [];
	}
}

function pick(obj: Record<string, unknown>, keys: string[]): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const k of keys) if (k in obj) out[k] = obj[k];
	return out;
}
