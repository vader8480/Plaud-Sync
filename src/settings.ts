import { App, Platform, PluginSettingTab, Setting } from "obsidian";
import type { TranscriptBlock } from "./plaud/api";
import type PlaudMcpPlugin from "./main";

/** Vault-wide settings, stored in the plugin's data.json (synced with the vault). */
export interface PlaudMcpSettings {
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

export const DEFAULT_SETTINGS: PlaudMcpSettings = {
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

/**
 * Per-device settings, kept in Obsidian's local storage rather than the vault:
 * a phone and a computer sharing one synced vault need different answers.
 */
export interface DeviceSettings {
	/**
	 * Whether this device runs the startup/interval syncs. Off by default on
	 * mobile so two devices don't both import the same new recording before
	 * the vault sync carries one device's note to the other.
	 */
	autoSyncHere: boolean;
}

export const DEFAULT_DEVICE: DeviceSettings = {
	autoSyncHere: !Platform.isMobile,
};

export const DEVICE_STORAGE_KEY = "plaud-mcp-device";

export class PlaudMcpSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: PlaudMcpPlugin) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		const s = this.plugin.settings;
		const device = this.plugin.device;
		const save = () => this.plugin.saveSettings();
		containerEl.empty();

		const signedIn = this.plugin.cloudAuth.signedIn;
		const account = new Setting(containerEl)
			.setName("Account")
			.setDesc(
				signedIn
					? "Signed in to Plaud on this device."
					: "Not signed in. Log in opens your browser; you'll be sent back to Obsidian."
			)
			.addButton((b) => b.setButtonText("Log in").onClick(() => void this.plugin.login()))
			.addButton((b) => b.setButtonText("Check connection").onClick(() => void this.plugin.checkConnection()));
		if (signedIn) {
			account.addButton((b) => b.setButtonText("Log out").onClick(() => void this.logout()));
		}

		new Setting(containerEl).setName("Import").setHeading();

		new Setting(containerEl)
			.setName("Folder")
			.setDesc("Where recording notes are created.")
			.addText((t) =>
				t
					.setPlaceholder("Plaud")
					.setValue(s.folder)
					.onChange(async (v) => {
						s.folder = v.trim();
						await save();
					})
			);

		new Setting(containerEl)
			.setName("File name date prefix")
			.setDesc("Moment.js format put before the recording name. Leave empty for no prefix.")
			.addText((t) =>
				t
					.setPlaceholder("YYYY-MM-DD HHmm")
					.setValue(s.fileNameFormat)
					.onChange(async (v) => {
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

		new Setting(containerEl).setName("Transcript").addDropdown((d) =>
			d
				.addOption("transaction", "Raw transcript")
				.addOption("transaction_polish", "AI-polished transcript")
				.addOption("none", "Don't include")
				.setValue(s.transcript)
				.onChange(async (v) => {
					s.transcript = v as PlaudMcpSettings["transcript"];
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

		new Setting(containerEl).setName("Sync on startup").addToggle((t) =>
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
				t.setValue(device.autoSyncHere).onChange((v) => {
					device.autoSyncHere = v;
					this.plugin.saveDeviceSettings();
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
	}

	private async logout() {
		await this.plugin.logout();
		this.display();
	}
}
