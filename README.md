# Plaud MCP

Import your [Plaud](https://www.plaud.ai) recordings into Obsidian as notes, with Plaud's AI
summaries and speaker-labelled transcripts. It uses Plaud's official MCP server and works on
desktop and mobile.

## Requirements and disclosures

- **A Plaud account is required.** The plugin only reads recordings from your own Plaud account.
  Plaud's AI summaries and transcripts depend on your Plaud plan.
- **Network use.** The plugin connects only to Plaud's hosted MCP server at
  `https://mcp.plaud.ai`. It needs this to sign you in and to read your recordings' details,
  summaries and transcripts. Sign-in happens in your browser on Plaud's own pages. Your recordings
  are processed under [Plaud's privacy policy](https://www.plaud.ai/policies/privacy-policy).
- **No telemetry, no ads, and no files outside your vault.** The plugin writes notes only inside
  your vault. Your sign-in is kept in Obsidian's local storage on each device, never in the vault.

## Install

Until it's in the community directory, install it manually:

1. Download `main.js`, `manifest.json` and `styles.css` from the
   [latest release](https://github.com/vader8480/Plaud-Sync/releases/latest).
2. Put them in `<your vault>/.obsidian/plugins/plaud-mcp/`.
3. Enable **Plaud MCP** in *Settings → Community plugins*.

## Sign in

Run **Log in to Plaud** from the command palette (or the *Log in* button in the plugin's settings),
then tap **Open Plaud sign-in**. **Copy link** is there in case your browser doesn't open. Phones
only let an app open the browser from a tap.

After you sign in, Plaud shows a confirmation page with a green check mark, currently only in
Chinese. It sends you back to Obsidian; if it doesn't, tap the blue link at the bottom of that
page. Each device signs in separately, and the sign-in refreshes automatically.

## Commands

| Command | What it does |
| --- | --- |
| Sync recent recordings | Imports recordings from the last *N* days that aren't in the vault yet (also the ribbon mic icon) |
| Import a recording… | Pick any of your latest 200 recordings and import it (or open it if already imported) |
| Refresh this note from Plaud | Rebuilds the open note from Plaud; asks first if you've edited it |
| Log in to Plaud / Log out of Plaud | Signs this device in or out |
| Check connection | Confirms the plugin can reach your Plaud account |

## How notes look

Each note has `plaud_id`, `plaud_hash`, `title`, `date`, `duration` and `tags` properties, then a
section for each Plaud note (summary, templates…), then the transcript as speaker paragraphs with
timestamps, optionally inside a folded callout.

Duplicates are detected by `plaud_id` anywhere in the vault, so you can rename and move notes
freely. Recordings that Plaud is still processing are skipped and picked up by the next sync.

## Several devices, one vault

If your vault syncs (Obsidian Sync, iCloud…), let **one** device do the automatic syncing. Two
devices syncing at once can each import the same new recording before the other's note arrives.
*Automatic sync on this device* is on by default on desktop and off on mobile; you can still sync
by hand anywhere.

## Security

- **Plaud text is treated as untrusted.** Summaries and transcripts are cleaned before they're
  written: Templater tags (`<%`) are escaped, code-block languages are changed to `text` (so
  `dataviewjs` and similar don't run), Dataview inline queries are disabled, remote image embeds
  become plain links, and HTML tags that load or run content (`<img>`, `<iframe>`, `<script>`, …)
  are escaped.
- **Sign-in** uses OAuth 2.1 with PKCE. Codes and tokens are only ever sent to `mcp.plaud.ai`, and a
  sign-in response is accepted only if it matches one started on the same device.
- **No silent overwrites.** *Refresh* asks before replacing a note you've edited.

## Development

```bash
npm install
npm run dev     # rebuilds main.js on change
npm run build   # type-check and production build
```

### Releasing

```bash
npm version patch   # or minor / major: bumps manifest.json and versions.json, commits, tags x.y.z
git push --follow-tags
```

Pushing the tag runs the *Release Obsidian plugin* GitHub Action, which builds the plugin and
creates a **draft** release with `main.js`, `manifest.json` and `styles.css` attached. Review the
notes on GitHub and publish it. The action fails if the tag doesn't match `manifest.json`.

## License

[MIT](LICENSE)
