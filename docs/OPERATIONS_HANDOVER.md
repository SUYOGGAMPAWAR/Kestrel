# Kestrel Operations & Handover Runbook

## 1. Deployment

### Local Node / Desktop
```bash
npm install
npm start            # Launches GTK4/WebKitGTK desktop app + built-in CLI
npm run serve        # Launches headless web/API server on 127.0.0.1:4173
```

### Production Container (Docker Compose)
```bash
docker compose up -d --build
# Optional with local private Ollama sidecar:
docker compose --profile local-llm up -d --build
```
- Data directory (`KESTREL_HOME=/data/.kestrel`) persists `state.json`, `keys.json` (`0600`), `rag-index.json`, and `audit-log.jsonl` (`0600`).

## 2. Security, Privacy & API Governance
- Configure via `POST /api/governance` (or CLI `/governance <mode>`):
  - `privacyMode`:
    - `redact_cloud` (default): Redacts PII/secrets before cloud LLM calls; local Ollama receives full local context.
    - `local_only`: Hard-blocks external cloud providers; only local Ollama may execute.
    - `standard`: Disables automatic outbound redaction.
  - `approvedDataDirs`: Array of directory paths approved for RAG indexing (`POST /api/rag/index`).
  - `apiAuthToken`: When non-empty, all `/api/*` endpoints require `Authorization: Bearer <token>` or `X-Kestrel-Token: <token>`.
- Export audit logs anytime via `GET /api/audit/export?limit=500`.

## 3. RAG Knowledge Base Operations
- **Build / Refresh Index:** `POST /api/rag/index` (or CLI `/rag`).
- **Verify Coverage:** `GET /api/rag/status` reports `docCount`, `chunkCount`, `indexedAt`, and `roots`.
- **Test Query:** `POST /api/rag/search` with `{"query": "..."}` returns ranked chunks with `path:startLine-endLine` citations.

## 4. Evaluation Gate & Regression Verification
- **Unit & Integration Tests:** `npm test` (validates routing, tools, RAG, failover, batch plugin install, debate execution, HTTP/SSE server, governance, and evals).
- **Runtime Evaluation Suite:**
  - CLI: `/eval` (offline deterministic suite) or `/eval --live` (includes live completion smoke check).
  - HTTP: `POST /api/eval/run` (`{"includeLiveLlm": false}`) and `GET /api/eval/latest`.
- Checks cover: `rag_grounded_retrieval`, `router_tier_classification`, `safety_path_and_ssrf_guard`, and `privacy_pii_and_local_only_policy`.

## 5. Monitoring & Troubleshooting
- **Health Check:** `GET /health` -> returns `status`, `uptimeSec`, `configuredProviders`, `rag`, `evalPassRate`, `memoryMb`.
- **Prometheus Metrics:** `GET /metrics` -> exports `kestrel_messages_total`, `kestrel_input_tokens_total`, `kestrel_output_tokens_total`, `kestrel_cost_usd_total`, `kestrel_pii_redactions_total`, `kestrel_model_failovers_total`, `kestrel_escalations_total`, `kestrel_rag_chunks_total`, and `kestrel_eval_pass_ratio`.
- **Common Incidents:**
  - *External provider rate-limit / EOL (`429`/`410`/`503`):* Inspect `routerLogs` in `GET /api/state`; Kestrel cools down failing models automatically and fails over to healthy cloud or local Ollama models.
  - *Blocked cloud call (`HTTP 403` governanceBlocked):* Check `privacyMode` (`local_only`) via `GET /api/governance` and verify Ollama is running if local-only mode is intended.
  - *API returning `HTTP 401`:* Ensure `Authorization: Bearer <token>` matches `governance.apiAuthToken`.
