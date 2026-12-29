#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/core/engine.js';
import { runEvaluationSuite } from '../src/core/eval.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kestryn-bench-'));
try {
  const store = new Store({ homeDir: path.join(tmp, 'home'), workspaceRoot: process.cwd() });
  const engine = new Engine(store);
  const start = Date.now();
  const report = await runEvaluationSuite({ store, engine, includeLiveLlm: false });
  const durationMs = Date.now() - start;
  console.log(JSON.stringify({
    benchmark: 'kestryn-offline-eval',
    passed: report.passed,
    total: report.total,
    passRate: report.passRate,
    durationMs,
  }, null, 2));
  if (report.passed !== report.total) process.exit(1);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
