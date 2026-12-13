# DOME

**A motion design and video editor built for AI coding agents.** You describe the video; your AI agent writes every Scene as code; you review it, point at what to change, and export an MP4. No AI image or video model, no keyframes to drag.

![DOME desktop video editor](docs/images/dome.png)

## Download & Install (Mac & Windows)

- **Mac 1-line install (Apple Silicon & Intel — clears browser quarantine automatically):**
  ```sh
  DOME_REPO="itzparex/dome" bash <(curl -fsSL https://raw.githubusercontent.com/itzparex/dome/main/scripts/install-mac.sh)
  ```
- **Direct downloads:** [GitHub Releases (Mac universal `.dmg` & Windows `.exe`)](https://github.com/itzparex/dome/releases/latest)
  - *macOS note:* DOME is a free open-source release (not paid-Apple-notarized), so if you download the `.dmg` in a web browser instead of using the 1-line Terminal installer above, **Control-click (Right-click) `DOME.app` → Open** the very first time you launch it.

## How it helps

AI coding agents can already write animation as code. Without DOME, though, you can't see a frame of it, point at a spot to fix, or get an MP4 out. DOME supplies those parts:

- **Brief in, video out.** Drop a brief, a logo, fonts and a voiceover into a folder and ask your agent for "a DOME video from this brief". The bundled skill plans the shots and writes one HTML canvas page per Scene for 9:16, 16:9 or 1:1.
- **See every Frame.** DOME plays the real Scene pages with your audio, frame-accurately. It reloads a Scene the moment your agent saves it, so you watch the fix land.
- **Hand off to your choice of AI.** Send tasks directly to **Claude Code**, **Antigravity CLI**, **Codex**, **OpenCode**, **Grok CLI**, or **Cursor Agent** from the **Hand off** / **Send** menus—or copy the prompt to paste into any AI tool.
- **Point instead of describe.** Pause, press **N** and click the spot, draw a path with **P**, or mark a span on the Timeline. Click **Send** to hand the fixes directly to your chosen AI, or **Copy Prompt** to paste them anywhere. Your agent reads each Note's Frame and position, fixes the Scene, checks it with a still and ticks the Note off while you watch.
- **Export without a render farm.** MP4 (H.264) at 720p, 1080p, 1440p or 4K. The same code that draws the preview draws the export, so what you approved is what you get.
- **Yours to edit.** A Project is a plain folder: `project.json`, the Scene pages, your files and `notes.json`. Open it in any editor, put it in git, hand it to someone else.

Good for short-form ads, explainers, kinetic type, product promos and social cut-downs: anything where you'd rather direct than keyframe.

## Run from source

Needs:

- Node 24, or 26 and newer (`npm ci` stops on any other: vitest skips Node 25)
- ffmpeg 4.4 or newer on your PATH, with ffprobe (Export encodes with them)
- an Agent on your PATH that writes the Scenes: [Claude Code](https://claude.com/claude-code) (suggested), Codex, OpenCode, Antigravity CLI, Grok CLI or Cursor Agent
- optional, for Claude Code: the DOME skill in `~/.claude/skills/dome` (DOME installs it for you via the Setup window)
- Chrome or Edge (the Agent checks each Scene with a still from it; Windows ships with Edge)

```sh
npm ci
npm run dev
```

DOME checks all of these on every launch. While one is missing, the Setup window stands in for the editor and nothing opens. It shows the install command for your OS with Copy and Run buttons (Run opens a visible terminal running that row's fixed command, never anything typed in the page) and an **Install skill** button. With an Agent found, **Copy Prompt** copies one prompt that has it run the other install commands. Install what is missing, then press **Re-check**. Settings lists the same checks (plus optional power-ups like offline Whisper captions and the optional `sculta-3d` 3D modeling engine—see the [Tools, Plugins & Skill File Catalog](docs/TOOLS_AND_PLUGINS.md)).

Open a Project folder with the "Open folder" button, or drop the folder on the window. `examples/` holds two. Drop any other file on the window to copy it into the open Project: it shows in the Files panel, and audio files drag from there onto the Timeline.

## The DOME skill

`skills/dome/` holds the DOME instructions, written as a [Claude Code](https://claude.com/claude-code) skill, that turn a folder with a brief and references into a Project: it asks the format (9:16, 16:9 or 1:1), writes `project.json` and one page per Scene from the 2D canvas starter (`skills/dome/starter-2d.html`), and checks every Scene with a still before handing over.

Any Agent that reads and writes files can follow them: DOME ships the folder, and **Connect your agent** and **Copy Prompt** copy prompts that open with its path.

For Claude Code, the Setup window also installs it into `~/.claude/skills/dome` (**Install skill**), and offers **Update skill** whenever your copy differs from this checkout's, by a hash of every file. Update asks first, since it replaces the whole folder.

Then, in Claude Code, in a folder holding your `brief.md` and references: "make a DOME video from this brief". Open that folder in DOME when Claude is done.

Pin Notes on the Frames you want changed, then tell your agent "fix the Notes". It fixes the Scenes, checks each fix with a still and sets the Notes done (`skills/dome/mark-done.mjs`, needs Node 18 or later); DOME reloads the Scenes and turns each fixed Note into a check while you watch.

## Test & build

```sh
npm run typecheck
npm test
npm run e2e
npm run dist   # builds this OS's installer into release/
```

e2e and shots keep the DOME window see-through, click-through and unfocused; `DOME_HIDDEN=0 npm run e2e` shows it for debugging.

## Author & License

Created and maintained by **Rexbelly P. Zipagan ([@itzparex](https://github.com/itzparex))**.

MIT — see [LICENSE](LICENSE) for full copyright and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for upstream and font notices.
