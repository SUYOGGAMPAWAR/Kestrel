# Kestrel Solution Architecture

## 1. Use Cases, Target Users & Success Measures
- **Target Users:** Software/ML engineers, product operators, and technical analysts executing multi-step tasks over approved internal codebases and documentation.
- **Core Use Cases:**
  1. Grounded Q&A and codebase analysis using approved RAG indices with `path:line` citations.
  2. Multi-agent peer review and consensus synthesis (`Direct` auto-triage and 3-round `Debate` arbitration).
  3. Tool-assisted file editing, verification (`run_shell`), and plugin-based specialist extension.
- **Success Measures (KPIs tracked via `/metrics` & `/api/eval/latest`):**
  - Evaluation pass rate (`kestrel_eval_pass_ratio >= 0.95`).
  - Zero unapproved workspace escapes or SSRF violations.
  - Token cost per resolved turn (`kestrel_cost_usd_total`) and model failover resilience (`kestrel_model_failovers_total`).

## 2. High-Level System Architecture

```text
+-------------------------------------------------------------------+
|  Clients: GTK4/WebKitGTK Desktop App | Web UI | CLI (bin/mausbot)  |
+---------------------------------+---------------------------------+
                                  | HTTP / SSE + Optional Bearer Auth
                                  v
+-------------------------------------------------------------------+
|  HTTP Server & API Gateway (src/server.js)                         |
|  - /health, /metrics (Prometheus), /api/eval/*, /api/rag/*         |
|  - /api/governance, /api/audit/export, /api/chat (SSE)             |
+---------------------------------+---------------------------------+
                                  |
        +-------------------------+-------------------------+
        v                         v                         v
+---------------+       +-------------------+       +---------------+
| Smart Router  |       | Agent Engine      |       | RAG & Tools   |
| router.js     |       | engine.js         |       | rag.js        |
| - fast/bal/   |       | - Room triage     |       | - Approved    |
|   frontier    |       | - 3-round debate  |       |   dir index   |
| - RL UCB1     |       | - Tool approvals  |       | - BM25 search |
| - Failover    |       | - Audit logging   |       | - Path/SSRF   |
+-------+-------+       +---------+---------+       +-------+-------+
        |                         |                         |
        v                         v                         v
+-------------------------------------------------------------------+
|  Governance & Privacy Plane (src/core/governance.js)               |
|  - Outbound PII & secret redaction before cloud calls              |
|  - local_only enforcement (Ollama-only routing)                    |
|  - Append-only JSONL audit trail (audit-log.jsonl)                 |
+---------------------------------+---------------------------------+
                                  |
        +-------------------------+-------------------------+
        v                                                   v
+--------------------+                             +--------------------+
| Cloud LLM APIs     |                             | Local Private LLM  |
| Gemini / Groq /    |                             | Ollama (127.0.0.1) |
| Mistral / OR / etc |                             | (unredacted local) |
+--------------------+                             +--------------------+
```

## 3. Foundation Model Selection & Routing (`src/core/catalog.js`, `src/core/router.js`)
- **Capability Tiers:** `fast` (triage & lookups), `balanced` (coding & RAG synthesis), `frontier` (architecture & complex debugging).
- **Resilience:** Configurable stream watchdog (`failoverTimeoutSec`), degenerate repetition loop detector, `HTTP 400/404/410/413/429/503` per-model cooldowns, and contextual UCB1 bandit ranking reinforced by tool success and user feedback.

## 4. Approved Data & RAG Retrieval (`src/core/rag.js`, `src/core/tools.js`)
- Only explicitly approved directories (`workspaceRoot` + `governance.approvedDataDirs`) are indexed.
- Text documents are chunked into overlapping 36-line windows (`8`-line overlap), scored with BM25 + exact-phrase boosting, persisted to `rag-index.json`, and exposed to agents via `rag_search` (`path:startLine-endLine` citations).

## 5. Agent Workflows, Permissions & Human Escalation (`src/core/engine.js`, `src/core/presets.js`)
- **Least-Privilege Roles:** Read-only scouts/architects (`list_files`, `find_files`, `grep_search`, `read_file`, `rag_search`, `fetch_url`) vs. write-capable builders (`edit_file`, `write_file`, `run_shell`).
- **Human Approval Gate:** All file modifications and shell commands require explicit `Approve once` or `Allow for session` consent via diff preview (`requestApproval`); denials increment `escalationsTotal` and write to the audit log.

## 6. Privacy, Security & Governance (`src/core/governance.js`)
- **`redact_cloud` (default):** Scrubs API keys, Bearer tokens, private keys, SSNs, Luhn-validated payment cards, emails, and phone numbers before any non-Ollama external request.
- **`local_only`:** Blocks external cloud providers with `HTTP 403`, restricting execution strictly to local Ollama.
- **API Auth:** Optional timing-safe Bearer / `X-Kestrel-Token` protection on `/api/*`.
