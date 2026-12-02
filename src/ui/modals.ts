import { App, Modal, Notice, Setting, SuggestModal, TFile } from "obsidian";
import type { PlaudRecording } from "../plaud/api";
import { formatDuration, recordingMoment } from "../plaud/note-format";

/** Lets the user open the Plaud sign-in page with a real tap (required on mobile). */
export class SignInLinkModal extends Modal {
	constructor(app: App, private url: string) {
		super(app);
	}

	onOpen() {
		const { contentEl } = this;
		this.setTitle("Sign in to Plaud");
		contentEl.createEl("p", {
			text: "Sign in to Plaud in your browser. When Plaud shows its green check mark, allow it to open Obsidian, or tap the blue link at the bottom of that page. You'll come back here signed in.",
		});
		const buttons = contentEl.createDiv({ cls: "plaud-mcp-signin-buttons" });
		// A real link: Obsidian opens external links in the system browser on every
		// platform, and a tap on it counts as a user gesture on iOS/Android.
		const link = buttons.createEl("a", {
			text: "Open Plaud sign-in",
			href: this.url,
			cls: "plaud-mcp-signin-link",
		});
		link.setAttr("target", "_blank");
		link.setAttr("rel", "noopener");
		this.registerDomClose(link);
		const copy = buttons.createEl("button", { text: "Copy link" });
		copy.addEventListener("click", () => void this.copyLink());
	}

	private registerDomClose(link: HTMLElement) {
		link.addEventListener("click", () => window.setTimeout(() => this.close(), 300));
	}

	private async copyLink() {
		await navigator.clipboard.writeText(this.url);
		new Notice("Sign-in link copied. Paste it into your browser.");
	}

	onClose() {
		this.contentEl.empty();
	}
}

/** A yes/no question that resolves to the user's answer. */
export class YesNoModal extends Modal {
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

export class RecordingSuggestModal extends SuggestModal<PlaudRecording> {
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
		el.createEl("small", { text: meta.filter(Boolean).join(" · "), cls: "plaud-mcp-suggest-meta" });
	}

	onChooseSuggestion(rec: PlaudRecording) {
		this.onPick(rec, this.existing.get(rec.id));
	}
}
