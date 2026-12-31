# Kestryn

**The multi-agent coding workstation that edits, tests, and ships—on any model.**

Kestryn spawns specialized agents that inspect your repo, debate architecture, patch files with **Undo/Redo checkpoints**, and run terminal tests—routing across 20+ cloud and local providers (Gemini, OpenAI, Anthropic, Groq, SambaNova, OpenRouter, Ollama, Unsloth, LM Studio, and more) with automatic failover.

- **Website & Downloads:** https://kestryn-psi.vercel.app
- **User Guide:** https://kestryn-psi.vercel.app/guide.html
- **Report a Bug:** https://kestryn-psi.vercel.app/bug.html

### Key Capabilities
- **Coding & Electronics Divisions:** First-run draggable priority onboarding (`Coding` vs `Electronics`); isolated projects per division, and `#1` opens automatically on launch.
- **Circuit Lab (Electronics Division):** Split-pane real-time simulator with an Agent Command Bar, animated `ESP32-DevKit` SVG board, live sensor/button controls, serial monitor, customizable Left/Right layout, and `.ino` export.
- **Sandboxed `/simulate` + 1-Click Apply:** Tests candidate changes in an isolated temp workspace before touching your real files.
- **`Ctrl+K` Command Palette & Chat Search:** Jump across conversations, messages, agents, rooms, and slash commands.
- **Smart Key Bar & `+ Local`:** Auto-detects 20+ cloud providers, imports local Ollama / Unsloth / LM Studio models, encrypts `keys.json` (`safeStorage`), and scrubs keys from child shells.
- **Release Channels:** Switch between `Stable`, `Beta`, and `Alpha` update channels under **Account & 2FA**.

---

## Quick Start from Source (2 Minutes)

Requires **Node.js 22.5+**:

```bash
git clone https://github.com/SUYOGGAMPAWAR/Kestryn.git
cd Kestrel
npm install
npm start       # Launches Kestryn Desktop
```

Or run in browser / CLI mode:
```bash
npm run web     # Local web UI
npm run lan     # LAN access
npm run cli     # Interactive terminal CLI
```

---

## Prebuilt Desktop Installers

Download ready-to-run installers from **[kestryn-psi.vercel.app](https://kestryn-psi.vercel.app)** or **[GitHub Releases](https://github.com/SUYOGGAMPAWAR/Kestryn/releases/latest)**:

- **Windows:** `Kestryn-Setup-*.exe` (installer) or `Kestryn-*-Portable.exe` *(unsigned: if SmartScreen prompts, click **More info → Run anyway**)*
- **macOS:** `Kestryn-*-arm64.dmg` (Apple Silicon) or `Kestryn-*-x64.dmg` (Intel) *(unsigned: drag Kestryn to Applications, then run `xattr -cr /Applications/Kestryn.app`)*
- **Linux:**
  - **Fedora / RHEL:** `.rpm` (double-click in Files to install via GNOME Software)
  - **Ubuntu / Debian:** `.deb` (`sudo apt install ./Kestryn-*.deb`)
  - **Universal:** `.AppImage` (`chmod +x Kestryn-*.AppImage && ./Kestryn-*.AppImage`)
- Verify any installer against `SHA256SUMS.txt` (`certutil -hashfile <file> SHA256` on Windows, `shasum -a 256` on macOS, `sha256sum` on Linux).

### 3. Android & Cross-Device Access (PWA + LAN / Cloud)
1. Start Kestrel on LAN or Docker:
   ```bash
   npm run lan       # Binds 0.0.0.0:4173 and prints your LAN URLs
   # or with Docker:
   docker compose up -d --build
   ```
2. For untrusted networks or cloud hosting, set an API token first:
   ```bash
   curl -X POST http://127.0.0.1:4173/api/governance \
     -H "Content-Type: application/json" \
     -d '{"apiAuthToken":"replace-with-strong-token"}'
   ```
3. Open the printed URL in **Android Chrome** (or Edge/Chrome on Windows/macOS) and tap **Add to Home screen / Install Kestrel** for a standalone mobile app. *(Note: Chrome requires HTTPS—or a Tailscale/Cloudflare tunnel—for standalone WebAPK install on non-localhost origins, while LAN HTTP works directly in the mobile browser.)*

---

## Core Capabilities

- **Smart 3-Tier Failover Routing**: Routes across `fast`, `balanced`, and `frontier` tiers with **Gemini**, **OpenAI**, **Anthropic**, **OpenRouter `:free`**, **Groq**, **NVIDIA NIM**, **Mistral**, **Cerebras**, and **Ollama (Local & Cloud)**, reinforced by a contextual UCB1 bandit.
- **Peer-Aware Triage & Consensus**: Agents inspect workspace context (`getWorkspaceSnapshot`), ignore out-of-domain tasks, debate `Work Together` vs `Ensemble Learning`, and apply verified edits (`edit_file`, `write_file`, `run_shell`) with diff approval prompts.
- **Plugin Importer**: Batch-install GitHub `.git` plugins, captions, or short `.mp4`/screenshot reels into dedicated domain-locked worker agents.
- **RAG, Governance & Evals**: `rag_search` BM25 retrieval over approved directories, outbound PII/secret scrubbing (`redact_cloud` / `local_only`), JSONL audit logs (`/api/audit/export`), Prometheus `/metrics`, `/health`, and automated evals (`/eval` / `POST /api/eval/run`).

---

## Documentation & Verification
- [Solution Architecture](docs/SOLUTION_ARCHITECTURE.md)
- [Operations & Handover Runbook](docs/OPERATIONS_HANDOVER.md)

```bash
npm test
```

## Push to GitHub
```bash
git add .
git commit -m "Multi-device Kestrel workstation with RAG, governance, and evals"
git remote add origin https://github.com/<your-username>/<your-repo>.git
git push -u origin master
```
