# Kestrel

A local-first, cross-platform multi-agent workstation with **smart 3-tier model routing**, **peer-aware ensemble & debate rooms**, **approved-source RAG retrieval**, **PII/secret redaction governance**, **automated evals**, and a **built-in CLI & terminal**.

Works across **Linux** (native GTK4/WebKitGTK app), **Windows & macOS** (standalone Edge/Chrome app window, CLI, or Docker), and **Android / iOS** (installable PWA over LAN, Tailscale, or cloud HTTPS).

---

## Multi-Device Setup

### 0. Download Prebuilt Installers (`.exe`, `.dmg`, `.AppImage`, `.deb`)
- Download ready-to-run installers from the repository's **Releases** page (built automatically by [`.github/workflows/release.yml`](.github/workflows/release.yml) whenever a `v*` tag is pushed or triggered manually in **Actions**):
  - **Windows:** `Kestrel-Setup-1.0.0.exe` (installer) or `Kestrel-1.0.0-Portable.exe`
  - **macOS:** `Kestrel-1.0.0-arm64.dmg` (Apple Silicon) or `Kestrel-1.0.0-x64.dmg` (Intel)
  - **Linux:** `Kestrel-1.0.0-x86_64.AppImage` or `.deb`

To publish a release on GitHub:
```bash
git tag v1.0.0
git push origin v1.0.0
```

#### Code Signing Policy (Windows)
- Free open-source Windows code signing provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org).
- **Signed artifacts:** Windows `.exe` binaries (`Kestrel-Setup-*.exe`, `Kestrel-*-Portable.exe`) built automatically from tagged commits in this public repository via [`.github/workflows/release.yml`](.github/workflows/release.yml).
- **Team & approval:** Release signing requests require maintainer approval (`SUYOGGAMPAWAR`) before publication; no release binaries are built or signed on personal machines.
- **Privacy:** Kestrel is local-first and does not collect telemetry (outbound API calls occur only to user-configured LLM/search providers).

### 1. Linux (Native Desktop App + App Drawer)
```bash
npm start            # Launches GTK4/Adwaita + WebKitGTK + VTE PTY terminal
npm run install:app  # Adds Kestrel to your GNOME/KDE app launcher & PATH
```

### 2. Windows & macOS (Desktop App Mode + CLI)
Requires **Node.js 20+**:
```bash
npm start            # Launches Kestrel server + standalone Edge/Chrome --app window
npm run cli          # Standalone interactive multi-agent CLI
```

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
