# Plaud Sync (Obsidian plugin)

Imports Plaud recordings — AI summaries/notes and transcripts — into your vault by talking to the
local **Plaud MCP server** (`@plaud-ai/mcp`) over stdio.

Desktop only (it launches `npx -y @plaud-ai/mcp@0.3.15` as a child process). Requires Node.js ≥ 20 and Obsidian ≥ 1.8.7.

## Install (manual)

```bash
npm install
npm run build
mkdir -p "<vault>/.obsidian/plugins/plaud-sync"
cp main.js manifest.json styles.css "<vault>/.obsidian/plugins/plaud-sync/"
```

Then enable **Plaud Sync** in *Settings → Community plugins*.

For development, `npm run dev` rebuilds `main.js` on change; symlink this folder into the vault's
plugins directory instead of copying.

## Sign in

Run **Plaud Sync: Log in to Plaud** (or the *Log in* button in settings). The Plaud server asks for
confirmation (shown as an Obsidian dialog), then opens your browser for OAuth on
`localhost:8199`. The token is saved by the server in `~/.plaud/tokens-mcp.json`, so it is shared
with any other local Plaud MCP client (Claude Desktop, Claude Code, …).

Alternatively, sign in from a terminal: `npx -y @plaud-ai/mcp@latest login`.

## Commands

| Command | What it does |
| --- | --- |
| Sync recent recordings | Imports recordings from the last *N* days that aren't in the vault yet (also the ribbon mic icon) |
| Refresh this note from Plaud | Rebuilds the open note from Plaud; asks first if you've edited it |
| Import a recording… | Fuzzy-pick any of your latest 200 recordings and import it (or open it if already imported) |
| Log in / Log out | Plaud OAuth via the MCP server |
| Check connection | Calls `get_current_user` |
| Restart Plaud MCP server | Kills the child process; it restarts on next use |

## How notes look

Each note has `plaud_id`, `title`, `date`, `duration` and `tags` properties, then a section per
Plaud note (Summary, templates…) with headings demoted to nest under it, then the transcript
(speaker-merged paragraphs with timestamps, optionally inside a folded callout).

Duplicates are detected by `plaud_id` in frontmatter anywhere in the vault, so you can rename and
move notes freely. Recordings with no summary or transcript yet are skipped and retried next sync.

## MCP tools used

`list_files`, `get_note`, `get_transcript` (paged via `next_cursor`), `get_current_user`, `login`,
`logout`.

## Troubleshooting

- **"could not find npx"** — Obsidian launched from the Dock doesn't inherit your shell `PATH`. The
  plugin tries your login shell's `PATH`, but you can set *Command* to an absolute path
  (`which npx`).
- **Not signed in / 401** — run *Log in to Plaud*. If token refresh keeps failing, delete
  `~/.plaud/tokens-mcp.json` and sign in again.
- First start can take a while as `npx` downloads the package.

## Security

- **Pinned server version.** The plugin runs a fixed `@plaud-ai/mcp` version, not `@latest`, so a
  new (or compromised) npm release never runs without you choosing it. To upgrade, change the
  version in *Settings → Plaud Sync → Arguments*.
- **Server command stays on this device.** *Command* and *Arguments* are kept in Obsidian's local
  storage, not in the vault, so anyone who can write to your vault (sync, shared folders) can't make
  the plugin run a different program.
- **Plaud text is treated as untrusted.** Summaries and transcripts are cleaned before they're
  written: Templater tags (`<%`) are escaped, code-block languages are changed to `text` (so
  `dataviewjs` and similar don't run), Dataview inline queries are disabled, remote image embeds
  become plain links, and HTML tags that load or run content (`<img>`, `<iframe>`, `<script>`, …)
  are escaped.
- **No silent overwrites.** Imported notes carry a `plaud_hash`; *Refresh* asks before replacing a
  note you've edited.
- **Narrow confirmations.** The only server prompt accepted is Plaud's single yes/no login
  confirmation; any other form request is declined.
- **Your token never passes through the plugin.** The Plaud server stores it in `~/.plaud/` with
  owner-only permissions. Short-lived download links are never written to notes.

## License

[MIT](LICENSE)
