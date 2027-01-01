# Kestryn — Complete User Guide

**Kestryn** is a local-first, multi-agent coding workstation. Unlike a passive chat assistant, Kestryn spawns specialized agents that inspect your codebase, debate architecture, edit files with Undo checkpoints, run terminal commands and tests, and route across 20+ cloud and local AI providers with automatic failover.

Your keys, chats, messages, accounts, and workspace files are stored on your machine (`~/.kestrel` / `%USERPROFILE%\.kestrel`). Cloud models receive your prompts and any file content the agents use, with automatic redaction that may not catch everything. Local-Only Mode uses local models; web and GitHub features still use the internet.

---

## Quick Start (2 Minutes)

1. **Install Kestryn** using the installer for your OS (or run from source below).
2. **Add a model:** Get a free API key from `console.groq.com` and paste it into **API Keys → Verify & Add** (or click **+ Local** if Ollama/LM Studio is running).
3. **Open a safe folder:** Switch to a **copy of a project or a repo committed to Git**, then ask: *"Explain this project"*.

---

## 1. Installation & Launching

### Desktop App (Windows, macOS, Linux)
Download the latest installer from **https://kestryn-psi.vercel.app**:
- **Windows:** `Kestryn-Setup-*.exe` (installer) or `Kestryn-*-Portable.exe`. *(Unsigned: if SmartScreen prompts, click **More info → Run anyway**.)*
- **macOS:** `Kestryn-*-arm64.dmg` (Apple Silicon) or `Kestryn-*-x64.dmg` (Intel). Drag **Kestryn** to **Applications**, then run once in Terminal:
  ```bash
  xattr -cr /Applications/Kestryn.app
  ```
- **Linux:**
  - **Fedora / RHEL:** `.rpm` — double-click in Files to install via GNOME Software (updates replace in-place).
  - **Ubuntu / Debian:** `.deb` — `sudo apt install ./Kestryn-*.deb`.
  - **Universal:** `.AppImage` — `chmod +x Kestryn-*.AppImage && ./Kestryn-*.AppImage`.

### Running from Source / Web Mode / CLI
Requires **Node.js 22.5+**:
```bash
git clone https://github.com/SUYOGGAMPAWAR/Kestryn.git
cd Kestryn
npm install
npm start       # Launch Desktop UI + local server
npm run web     # Start browser UI (localhost)
npm run lan     # Start browser UI accessible on your LAN
npm run cli     # Interactive terminal CLI
```

---

## 2. Divisions, Workspaces & Projects

- **Divisions & Priority Launch:** On first launch (or via **`⋯ → Domains`**), choose **Software & Coding**, **Electronics & Embedded**, or both, and drag to set priority. Your **#1** priority opens automatically on startup, Projects & Chats stay isolated per division, and Electronics UI stays hidden if you only use Coding.
- **Circuit Lab (Electronics Division):** Split-pane real-time simulator with an Agent Command Bar on one side and a live animated SVG board (`ESP32-DevKit`, LEDs, temp sensor, push button, buzzer, servo), live controls, serial monitor, customizable Left/Right swap, and **Save `.ino`**.
- **Default Workspace:** On first launch, Kestryn defaults to `~/KestrynWorkspace` (or your current project directory when launched from a terminal).
- **Switch Workspace:** Click the folder bar at the top-left of the sidebar (`Switch`) to point Kestryn at any repository on your machine.
- **Projects (`+ Folder`):** Add multiple project folders in the **Projects** sidebar section to switch between repositories without losing conversations.
- **Project Memory (`KESTREL.md` / `CLAUDE.md`):** Run `/init` in chat to generate a `KESTREL.md` file with your project's build/test commands and rules. Kestryn automatically reads `CLAUDE.md`, `KESTREL.md`, `.kestrel/CLAUDE.md`, and `.kestrel/memory.md` at the start of agent turns.

---

## 3. API Keys, Smart Detection & Local Models

Open **API Keys** in the bottom-left sidebar.

### Single Paste Bar (`Verify & Add`)
Paste **any** supported API key into the top input bar and click **Verify & Add**. Kestryn:
1. Detects the provider from the key prefix (or probes OpenAI-compatible endpoints).
2. Calls `/models` to verify the key is valid (invalid keys are never saved).
3. Encrypts the key locally in `keys.json` (wrapped with Electron `safeStorage` when available, with `0600` file permissions) and scrubs API keys from child shell environments.

Supported built-in providers include:
- **Free / No-Card Tiers:** Google Gemini, Groq, OpenRouter (`:free` models), NVIDIA NIM, Mistral AI, Z.AI, SambaNova Cloud, Hugging Face, Cohere, Chutes AI, Hyperbolic, SiliconFlow, Novita AI.
- **Major / Serverless / Custom:** OpenAI, Anthropic, Cerebras, DeepSeek, xAI (Grok), Together AI, Fireworks AI, Featherless AI, DeepInfra, Moonshot (Kimi), Baseten.
- **Any OpenAI-Compatible Endpoint:** Paste `https://your-endpoint/v1|YOUR_KEY` (or `url|key|model-id`).

### Local Models (`+ Local`)
Click **`+ Local`** to automatically scan and import models running on your machine:
- **Ollama** (`http://127.0.0.1:11434`)
- **Unsloth / vLLM** (`http://127.0.0.1:8000/v1`)
- **LM Studio** (`http://127.0.0.1:1234/v1`)

### Model Routing & Automatic Failover
- Use the top-bar route selector (**Auto**, **Fast**, **Balanced**, **Frontier**, or a specific model).
- In **Auto** mode, Kestryn classifies prompt complexity (`fast`, `balanced`, `frontier`) and routes accordingly.
- If a model stalls, hits rate limits (`429`), returns `503`, or enters a repetitive tool loop, Kestryn automatically cools down that model/provider and fails over to the next healthy model, recording the failover trail in **Router log**.

---

## 4. Conversations, Agents, Rooms & Temporary Agents

### Conversations (`+ New`)
Standard single-agent chats. Kestryn routes to the best healthy model for your task without unnecessary multi-agent overhead.

### Agents (`+ New`)
Create custom specialist agents with their own system prompt, role, preferred tier (`fast` / `balanced` / `frontier`), and tool permissions.
- Mention any agent with `@handle` (e.g. `@coder`, `@reviewer`) or `@all` to trigger workspace-aware triage.

### Rooms (`+ New`)
Collaborate with multiple agents in one thread. Switch room modes from the top-right **`⋯`** menu:
- **Direct:** Only `@mentioned` agents (or the triaged best match) respond.
- **Debate:** Runs structured multi-round group deliberation where agents critique and refine an approach, then executes the consensus edits through a write-capable agent.
- **Collaborate:** Independent Round 1 ensemble followed by synthesis.

### Chat-Driven Temporary Agents (`/temp`)
Need a one-off specialist without cluttering your sidebar? Type:
```text
/temp audit src/server.js for race conditions
```
or natural language like `"use a temporary agent to ..."`. Kestryn spawns an ephemeral agent, runs the task, and automatically deletes the temporary agent afterward.

---

## 5. Editing Files, Checkpoints, Git & Terminal

- **Autonomous Tool Loop:** Agents inspect your repo with `find_files`, `grep_search`, and `read_file`, edit with `edit_file` / `write_file`, and run tests via the workspace shell (with path containment and symlink checks).
- **Undo / Redo Checkpoints:** After an agent edits files, **Undo** (`Ctrl+Z`) and **Redo** (`Ctrl+Shift+Z`) appear in the top bar to revert or re-apply file changes safely.
- **Risky Action Approval Cards:** Destructive commands (e.g., deleting files, `git push`) and `fetch_url` calls outside an admin-configured allowed-domains list pause for explicit **Approve** / **Reject** confirmation with risk annotations.
- **Git Review (`Git` button / `/review`):** Inspect `git status` and diffs inside the workspace.
- **Terminal Drawer (`Terminal` button / `Ctrl+J`):** Run shell commands (`git status`, `npm test`, etc.) and inspect the **Router log** tab.

---

## 6. Slash Commands & Shortcuts

Type `/` in the message box to open the command menu:
- `/simulate <task>` — Test edits and run tests in an isolated sandbox copy before 1-click Apply.
- `/init` — Create `KESTREL.md` project memory in the active workspace.
- `/temp <task>` — Run a task with an auto-deleting temporary agent.
- `/review` — Open Git status & diff review.
- `/graph` — Open the Architecture Map.
- `/compact` — Summarize and compact long conversation history to save context tokens.
- `/pr` — Run tests, summarize changes and, with your approval, push and open a GitHub pull request.
- `/craft-transitions` — Append high-craft UI transition guidelines to `CLAUDE.md` / `KESTREL.md`.

**Keyboard Shortcuts:**
- `Ctrl+K` / `Cmd+K` — Command Palette & Conversation Search
- `Enter` — Send message (`Shift+Enter` for newline)
- `Ctrl+J` — Toggle Terminal drawer
- `Ctrl+Z` / `Ctrl+Shift+Z` — Undo / Redo last file edit
- `Ctrl+=` / `Ctrl+-` — Adjust UI zoom (`70%`–`140%`)

---

## 7. Plugins & Imports

Open **Plugins** in the bottom-left sidebar:
- Paste one or more GitHub repository `.git` URLs (or mixed bundles) to install specialist agents or behavior rules (behavior plugins like `ponytail` inject rules without creating unnecessary agents).
- Supports extracting GitHub links from notes, captions, and attached screenshots/videos.
- Use **Imports** in the sidebar to review installed plugins.

---

## 8. Account, 2FA, Enterprise SSO, Governance & Self-Hosting

Open **Account & 2FA** in the sidebar:
- **Local Accounts & 2FA:** Create local accounts with TOTP two-factor authentication.
- **Enterprise OIDC SSO:** Supports OIDC single sign-on (Google / Entra ID / Okta).
- **RBAC Roles:** `owner`, `admin`, `developer`, `member`, and `viewer` (read-only) access controls.
- **Privacy & Governance:**
  - Cloud requests automatically redact detected API keys, secrets, and PII (while preserving full local context for local Ollama/Unsloth).
  - **Local-Only Mode:** Blocks all cloud provider calls when enabled.
  - **Daily Spend Budget:** Cap estimated daily API spend.
  - **Hash-Chained Audit Log:** Audit events are hash-chained (`/api/audit/verify`), which helps detect edits to the log.
- **Self-Hosting & Observability:**
  - Deploy with `deploy/docker-compose.yml` or `deploy/k8s.yaml`.
  - Endpoints: `/health`, `/metrics`, `/api/rag`, `/api/eval`.

---

## 9. Reporting Bugs & Updates

- **In-App Updates & Release Channels:** Switch between `Stable`, `Beta`, and `Alpha` under **Account & 2FA** to opt into pre-release builds. When a new version is published, an **Update ↗** badge appears in the top bar linking to `https://kestryn-psi.vercel.app/update.html`.
- **Report a Bug:** Visit **https://kestryn-psi.vercel.app/bug.html** to submit bug details directly to our triage queue.

---

## Recent Updates & Bug Fixes
<!-- RELEASE_UPDATES -->
- **v1.0.31:** Add compatible Connect To network wiring, non-overlapping 3D grid, and in-place tick sync;Fix LED resistor regex, clean Circuit Lab templates, Explain & Fix modal, and 3D PNG export.
- **v1.0.30:** Refactor Account dialog into clean sub-views, add Light/Dark mode, detailed 3D parts, and UI fixes;Polish Light/Dark mode, detailed 3D models, icon-rail sidebar, SVG/CSV export, and UI isolation.
- **v1.0.29:** Redesign Circuit Lab IDE layout, 3D modeling, firmware simulator, and sidebar collapse;Add 3D Circuit Lab, real firmware simulator, wiring checker, and mobile-responsive site Add 3D Circuit Lab, real firmware simulator, wiring checker, and mobile-responsive site;Add 3D Circuit Lab, real firmware simulator, wiring checker, and mobile-responsive site Wire Circuit Lab commands to LLM agent and add Arduino/sensor support;Include domains, activeDivision, and releaseChannel in /api/state.
- **v1.0.28:** Add draggable domain priority onboarding and auto-open primary workspace.
- **v1.0.27:** Increase stalled-stream test timeout to 550ms for Windows CI;Add Circuit Lab split-pane real-time electronics simulator.
- **v1.0.26:** Add multi-select domain onboarding and sandboxed /simulate with 1-click Apply.
- **v1.0.25:** Add Ctrl+K command palette with conversation search and fix 7 UI/context bugs;Fix approval ack, duplicate message, stream recovery, scroll, draft restore, startup error, and context budget Add private Vercel Analytics/Speed Insights and local npm run stats monitor;Clarify cloud redaction limits and Local-Only Mode network scope in footers Add User Guide, Local-Only privacy copy, and auto-append release updates;Add downloadable User Guide and auto-append release updates.
- **v1.0.24:** Added Fedora `.rpm` packaging, fixed `.rpm` `BUILDROOT` compatibility (`electron-builder ^26.0.20`), added SambaNova / Hugging Face / 13+ lowkey open-source providers to smart key detection, and removed closed GitHub Models.
- **v1.0.20 – v1.0.23:** Wrapped keystore master secret with Electron `safeStorage`, added Phase 6 Enterprise OIDC SSO & risk-annotated approval cards, B&W Kestryn logo, Kubernetes & Docker deployment manifests, and offline benchmark suite.
- **v1.0.17 – v1.0.19:** Added `/temp` temporary agents, `K` Linux dock icon, dedicated `update.html` release page, Google Sign-In popup fix, and macOS ad-hoc `codesign`.
