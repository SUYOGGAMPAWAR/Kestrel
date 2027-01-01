const state = {
  data: null,
  streaming: false,
  streamingChannelId: '',
  abortController: null,
  activeBotStream: null,
  activePlan: null,
  activeTriage: null,
  pluginMedia: null,
  chatMedia: null,
  streamError: '',
  debatePhaseBanner: '',
  handoffNotes: [],
  pendingApprovals: [],
  pendingSimulations: [],
  termHistory: [],
  termHistoryIdx: -1,
  createMode: 'bot',
  botTab: 'generate',
  roomMode: 'direct',
  routeOverride: 'auto',
  inspectorOpen: false,
  inspectorDraft: {
    routingMode: 'auto',
    preferredTier: 'balanced',
  },
  newBotTier: 'balanced',
  verifyStatus: {},
  agentsCollapsed: (() => {
    try {
      return localStorage.getItem('kestrel.agentsCollapsed') !== '0';
    } catch {
      return true;
    }
  })(),
  roomsCollapsed: (() => {
    try {
      return localStorage.getItem('kestrel.roomsCollapsed') !== '0';
    } catch {
      return true;
    }
  })(),
  mentionsExpanded: (() => {
    try {
      return localStorage.getItem('kestrel.mentionsExpanded') === '1';
    } catch {
      return false;
    }
  })(),
  uiZoom: (() => {
    try {
      const saved = Number(localStorage.getItem('kestrel.uiZoom'));
      return Number.isFinite(saved) && saved >= 70 && saved <= 140 ? Math.round(saved) : 100;
    } catch {
      return 100;
    }
  })(),
};

const el = (id) => document.getElementById(id);

let zoomToastTimer = null;
function applyUiZoom(pct = state.uiZoom) {
  const clamped = Math.max(70, Math.min(140, Math.round(Number(pct) || 100)));
  state.uiZoom = clamped;
  document.documentElement.style.zoom = (clamped / 100).toFixed(2);
  const slider = el('inspZoomSlider');
  const readout = el('inspZoomValue');
  if (slider) slider.value = String(clamped);
  if (readout) readout.textContent = `${clamped}%`;
  return clamped;
}

function showZoomToast(pct) {
  let toast = el('zoomToast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'zoomToast';
    toast.className = 'zoom-toast';
    toast.setAttribute('role', 'status');
    document.body.appendChild(toast);
  }
  toast.textContent = `Zoom ${pct}%`;
  toast.hidden = false;
  if (zoomToastTimer) clearTimeout(zoomToastTimer);
  zoomToastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 1100);
}

function setUiZoom(pct, showToast = false) {
  const clamped = applyUiZoom(pct);
  try {
    localStorage.setItem('kestrel.uiZoom', String(clamped));
  } catch {
    // ignore storage errors
  }
  if (showToast) showZoomToast(clamped);
  return clamped;
}

function stepUiZoom(delta, showToast = true) {
  return setUiZoom((state.uiZoom || 100) + delta, showToast);
}

applyUiZoom(state.uiZoom);

let themeTimer = null;
function applyTheme(theme = 'dark', animate = false) {
  const mode = theme === 'light' ? 'light' : 'dark';
  if (animate) {
    document.documentElement.classList.add('theme-transitioning');
    if (themeTimer) clearTimeout(themeTimer);
    themeTimer = setTimeout(() => document.documentElement.classList.remove('theme-transitioning'), 280);
  }
  document.documentElement.setAttribute('data-theme', mode);
  try {
    localStorage.setItem('kestrel.theme', mode);
  } catch {
    // ignore storage errors
  }
  const badge = el('themeModeBadge');
  if (badge) badge.textContent = mode === 'light' ? 'Light' : 'Dark';
  return mode;
}

function toggleTheme() {
  const cur = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
  const next = applyTheme(cur === 'light' ? 'dark' : 'light', true);
  if (el('circuitLabPane') && !el('circuitLabPane').hidden) renderCircuitBoard();
  return next;
}

try {
  applyTheme(localStorage.getItem('kestrel.theme') || 'dark', false);
} catch {
  applyTheme('dark', false);
}

function pulseConfirmBtn(btn) {
  if (!btn || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  btn.classList.remove('pulse-confirm');
  requestAnimationFrame(() => btn.classList.add('pulse-confirm'));
  setTimeout(() => btn.classList.remove('pulse-confirm'), 280);
}

async function copyToClipboard(text, triggerBtn = null) {
  const value = String(text ?? '');
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      if (triggerBtn) pulseConfirmBtn(triggerBtn);
      return true;
    }
  } catch {
    // Fallback below for WebKitGTK / non-clipboard-permission contexts
  }
  const ta = document.createElement('textarea');
  ta.value = value;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  document.body.removeChild(ta);
  if (ok && triggerBtn) pulseConfirmBtn(triggerBtn);
  return ok;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatInlineMarkdown(rawLine) {
  const codeTokens = [];
  const escaped = escapeHtml(rawLine).replace(/`([^`\n]+)`/g, (_m, code) => {
    const idx = codeTokens.length;
    codeTokens.push(`<code>${code}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  let html = escaped
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, href) => {
      return `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    })
    .replace(/\[([^\]]+)\]\(file:\/\/[^\s)]+\)/g, '<span class="md-file-ref">$1</span>')
    .replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_\n]+?)__/g, '<strong>$1</strong>')
    .replace(/(^|[^*\\])\*([^*\n]+?)\*(?!\*)/g, '$1<em>$2</em>')
    .replace(/(^|[\s(>])_([^_\n]+?)_(?=$|[\s).,;:!?<])/g, '$1<em>$2</em>');

  return html.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx) => codeTokens[Number(idx)] || '');
}

function renderMarkdownTextSegment(segment) {
  const lines = String(segment || '').split('\n');
  const out = [];
  let para = [];
  let listType = null;
  let listStart = 1;
  let listItems = [];
  let quoteLines = [];

  const flushPara = () => {
    if (!para.length) return;
    out.push(`<p>${para.map(formatInlineMarkdown).join('<br />')}</p>`);
    para = [];
  };
  const flushList = () => {
    if (!listType || !listItems.length) return;
    const tag = listType === 'ol' ? `<ol${listStart !== 1 ? ` start="${listStart}"` : ''}>` : '<ul>';
    out.push(`${tag}${listItems.map((item) => `<li>${formatInlineMarkdown(item)}</li>`).join('')}</${listType}>`);
    listType = null;
    listStart = 1;
    listItems = [];
  };
  const flushQuote = () => {
    if (!quoteLines.length) return;
    out.push(`<blockquote class="md-quote">${quoteLines.map(formatInlineMarkdown).join('<br />')}</blockquote>`);
    quoteLines = [];
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushPara();
      flushList();
      flushQuote();
      continue;
    }

    if (/^([-*_])(?:\s*\1){2,}$/.test(trimmed)) {
      flushPara();
      flushList();
      flushQuote();
      out.push('<hr class="md-hr" />');
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      flushPara();
      flushList();
      flushQuote();
      const level = Math.min(4, Math.max(2, headingMatch[1].length));
      out.push(`<h${level}>${formatInlineMarkdown(headingMatch[2])}</h${level}>`);
      continue;
    }

    const quoteMatch = rawLine.match(/^\s*>\s?(.*)$/);
    if (quoteMatch) {
      flushPara();
      flushList();
      quoteLines.push(quoteMatch[1]);
      continue;
    }
    flushQuote();

    const ulMatch = rawLine.match(/^\s*[-*•]\s+(.+)$/);
    if (ulMatch) {
      flushPara();
      if (listType !== 'ul') {
        flushList();
        listType = 'ul';
      }
      listItems.push(ulMatch[1]);
      continue;
    }

    const olMatch = rawLine.match(/^\s*(\d+)[.)]\s+(.+)$/);
    if (olMatch) {
      flushPara();
      if (listType !== 'ol') {
        flushList();
        listType = 'ol';
        listStart = Number(olMatch[1]) || 1;
      }
      listItems.push(olMatch[2]);
      continue;
    }

    flushList();
    para.push(rawLine);
  }

  flushPara();
  flushList();
  flushQuote();
  return out.join('');
}

function renderMarkdown(raw) {
  const text = String(raw || '').replace(/\r\n/g, '\n');
  const segments = [];
  const fenceRe = /```([^\n`]*)\n([\s\S]*?)```/g;
  let lastIdx = 0;
  let match;
  while ((match = fenceRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      segments.push({ type: 'text', value: text.slice(lastIdx, match.index) });
    }
    segments.push({ type: 'code', lang: match[1].trim(), code: match[2].replace(/\n$/, '') });
    lastIdx = fenceRe.lastIndex;
  }
  const tail = text.slice(lastIdx);
  const openFenceIdx = tail.indexOf('```');
  if (openFenceIdx !== -1) {
    if (openFenceIdx > 0) {
      segments.push({ type: 'text', value: tail.slice(0, openFenceIdx) });
    }
    const afterOpen = tail.slice(openFenceIdx + 3);
    const nlIdx = afterOpen.indexOf('\n');
    segments.push({
      type: 'code',
      lang: nlIdx >= 0 ? afterOpen.slice(0, nlIdx).trim() : '',
      code: nlIdx >= 0 ? afterOpen.slice(nlIdx + 1) : afterOpen,
    });
  } else if (tail) {
    segments.push({ type: 'text', value: tail });
  }

  return segments
    .map((seg) => {
      if (seg.type === 'code') {
        return `
          <div class="code-block">
            <div class="code-head">
              <span>${escapeHtml(seg.lang || 'text')}</span>
              <button type="button" class="quiet-chip copy-code-btn" data-code="${escapeHtml(seg.code)}">Copy</button>
            </div>
            <pre><code>${escapeHtml(seg.code)}</code></pre>
          </div>
        `;
      }
      return renderMarkdownTextSegment(seg.value);
    })
    .join('');
}

function getStoredApiToken() {
  if (state.sessionApiToken) return state.sessionApiToken;
  try {
    return (
      localStorage.getItem('kestrel.apiToken') ||
      document.querySelector('meta[name="kestrel-token"]')?.getAttribute('content') ||
      ''
    );
  } catch {
    return document.querySelector('meta[name="kestrel-token"]')?.getAttribute('content') || '';
  }
}

function getAuthHeaders(extra = {}) {
  const token = getStoredApiToken();
  return token ? { Authorization: `Bearer ${token}`, ...extra } : { ...extra };
}

function promptAndStoreApiToken() {
  const entered = window.prompt('Enter Kestryn API token:', getStoredApiToken());
  if (entered === null) return false;
  try {
    localStorage.setItem('kestrel.apiToken', entered.trim());
  } catch {
    // ignore storage errors
  }
  return Boolean(entered.trim());
}

async function api(url, options = {}) {
  const sendReq = () =>
    fetch(url, {
      credentials: 'same-origin',
      ...options,
      headers: getAuthHeaders({ 'Content-Type': 'application/json', ...(options.headers || {}) }),
    });
  let res = await sendReq();
  if (res.status === 401 && !window.location.search.includes('desktop=1') && promptAndStoreApiToken()) {
    res = await sendReq();
  }
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(payload.error || `Request failed (${res.status})`);
  return payload;
}

async function readSseResponse(res, onEvent) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';

  const dispatchBlock = (block) => {
    let event = 'message';
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length) {
      let parsed;
      try {
        parsed = JSON.parse(dataLines.join('\n'));
      } catch {
        return; // ignore malformed SSE JSON chunk
      }
      onEvent(event, parsed);
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf = (buf + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');
    let idx;
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      dispatchBlock(block);
    }
  }

  buf = (buf + decoder.decode()).replace(/\r\n/g, '\n');
  let tailIdx;
  while ((tailIdx = buf.indexOf('\n\n')) !== -1) {
    const block = buf.slice(0, tailIdx);
    buf = buf.slice(tailIdx + 2);
    dispatchBlock(block);
  }
  if (buf.trim()) dispatchBlock(buf);
}

function activeChannel() {
  const d = state.data;
  if (!d) return null;
  return d.channels.find((c) => c.id === d.activeChannelId) || d.channels[0];
}

function activeBot() {
  const d = state.data;
  const ch = activeChannel();
  if (!d || !ch || ch.kind !== 'dm') return null;
  return d.bots.find((b) => b.id === ch.botIds[0]) || null;
}

function appendTerminalLine(text, cls = '') {
  const out = el('terminalOutput');
  if (!out) return;
  const div = document.createElement('div');
  if (cls) div.className = cls;
  div.textContent = text;
  out.appendChild(div);
  out.scrollTop = out.scrollHeight;
}

function routeDisplayLabel() {
  const sec = state.data?.failoverTimeoutSec || 15;
  const v = state.routeOverride;
  if (v === 'auto') return `Route: Auto · ${sec}s`;
  if (v === 'fast') return `Tier: Fast · ${sec}s`;
  if (v === 'balanced') return `Tier: Balanced · ${sec}s`;
  if (v === 'frontier') return `Tier: Frontier · ${sec}s`;
  if (v.startsWith('model:')) {
    const id = v.slice(6);
    const found = (state.data?.catalog || []).find((m) => m.id === id);
    return found ? found.label : id;
  }
  return `Route: Auto · ${sec}s`;
}

function renderRoutePopover() {
  const pop = el('routePopover');
  const d = state.data;
  if (!pop || !d) return;

  const currentSec = d.failoverTimeoutSec || 15;
  pop.innerHTML = '';

  const timeoutHeading = document.createElement('div');
  timeoutHeading.className = 'popover-group-label';
  timeoutHeading.textContent = 'Switch model if silent after';
  pop.appendChild(timeoutHeading);

  const timeoutRow = document.createElement('div');
  timeoutRow.style.cssText = 'display:flex;align-items:center;gap:5px;padding:4px 8px 8px;border-bottom:1px solid var(--border);margin-bottom:4px;flex-wrap:wrap';
  for (const presetSec of [8, 15, 30, 60]) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `quiet-chip mono${currentSec === presetSec ? ' active' : ''}`;
    chip.style.cssText = currentSec === presetSec
      ? 'border-color:var(--accent);color:var(--accent);min-height:26px;padding:2px 7px'
      : 'min-height:26px;padding:2px 7px';
    chip.textContent = `${presetSec}s`;
    chip.addEventListener('click', async (e) => {
      e.stopPropagation();
      const res = await api('/api/settings', { method: 'POST', body: JSON.stringify({ failoverTimeoutSec: presetSec }) });
      state.data = res.state;
      el('routeMenuLabel').textContent = routeDisplayLabel();

  const eh = state.data?.editHistory;
  if (el('undoEditBtn')) el('undoEditBtn').disabled = !eh?.canUndo;
  if (el('redoEditBtn')) el('redoEditBtn').disabled = !eh?.canRedo;
      renderRoutePopover();
    });
    timeoutRow.appendChild(chip);
  }
  const customInput = document.createElement('input');
  customInput.type = 'number';
  customInput.min = '5';
  customInput.max = '120';
  customInput.value = String(currentSec);
  customInput.className = 'input-control mono';
  customInput.style.cssText = 'width:58px;min-height:26px;padding:2px 6px;font-size:11.5px;margin-left:auto';
  customInput.title = 'Seconds before auto-switching to next model (5-120s)';
  customInput.addEventListener('click', (e) => e.stopPropagation());
  customInput.addEventListener('change', async () => {
    const sec = Math.max(5, Math.min(120, Number(customInput.value) || 15));
    const res = await api('/api/settings', { method: 'POST', body: JSON.stringify({ failoverTimeoutSec: sec }) });
    state.data = res.state;
    el('routeMenuLabel').textContent = routeDisplayLabel();

  const eh = state.data?.editHistory;
  if (el('undoEditBtn')) el('undoEditBtn').disabled = !eh?.canUndo;
  if (el('redoEditBtn')) el('redoEditBtn').disabled = !eh?.canRedo;
    renderRoutePopover();
  });
  timeoutRow.appendChild(customInput);
  pop.appendChild(timeoutRow);

  const tiers = [
    { value: 'auto', label: 'Auto smart route', meta: 'Complexity matched' },
    { value: 'fast', label: 'Fast tier', meta: 'Low latency' },
    { value: 'balanced', label: 'Balanced tier', meta: 'Coding and tools' },
    { value: 'frontier', label: 'Frontier tier', meta: 'Deep reasoning' },
  ];
  const tierHeading = document.createElement('div');
  tierHeading.className = 'popover-group-label';
  tierHeading.textContent = 'Routing strategy';
  pop.appendChild(tierHeading);

  for (const t of tiers) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'popover-option';
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', String(state.routeOverride === t.value));
    btn.innerHTML = `<span>${escapeHtml(t.label)}</span><span class="popover-option-meta">${escapeHtml(t.meta)}</span>`;
    btn.addEventListener('click', () => selectRouteOption(t.value));
    pop.appendChild(btn);
  }

  const modelHeading = document.createElement('div');
  modelHeading.className = 'popover-group-label';
  modelHeading.textContent = 'Pin specific model';
  pop.appendChild(modelHeading);

  for (const m of d.catalog || []) {
    const val = `model:${m.id}`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'popover-option';
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', String(state.routeOverride === val));
    btn.innerHTML = `<span>${escapeHtml(m.label)}</span><span class="popover-option-meta mono">${escapeHtml(m.tier)}</span>`;
    btn.addEventListener('click', () => selectRouteOption(val));
    pop.appendChild(btn);
  }
}

function selectRouteOption(value) {
  state.routeOverride = value;
  el('routeMenuLabel').textContent = routeDisplayLabel();

  const eh = state.data?.editHistory;
  if (el('undoEditBtn')) el('undoEditBtn').disabled = !eh?.canUndo;
  if (el('redoEditBtn')) el('redoEditBtn').disabled = !eh?.canRedo;
  closeRoutePopover(true);
}

function openRoutePopover() {
  renderRoutePopover();
  const btn = el('routeMenuBtn');
  const pop = el('routePopover');
  const rect = btn.getBoundingClientRect();
  pop.hidden = false;
  btn.setAttribute('aria-expanded', 'true');
  const top = rect.bottom + 6;
  const left = Math.max(12, Math.min(window.innerWidth - 260, rect.right - 250));
  pop.style.top = `${top}px`;
  pop.style.left = `${left}px`;
  const activeOpt = pop.querySelector('[aria-selected="true"]') || pop.querySelector('.popover-option');
  activeOpt?.focus();
}

function closeRoutePopover(restoreFocus = false) {
  const pop = el('routePopover');
  if (pop.hidden) return;
  pop.hidden = true;
  el('routeMenuBtn').setAttribute('aria-expanded', 'false');
  if (restoreFocus) el('routeMenuBtn').focus();
}

function renderChatItemRow(ch) {
  const row = document.createElement('div');
  row.className = 'chat-nav-row';

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `nav-item-btn${ch.id === state.data.activeChannelId ? ' active' : ''}`;
  btn.innerHTML = `
    <span class="nav-item-left">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
      </svg>
      <span class="nav-item-name truncate">${escapeHtml(ch.name)}</span>
    </span>
  `;
  btn.addEventListener('click', () => switchChannel(ch.id));

  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'nav-mini-btn danger';
  del.title = 'Delete conversation';
  del.setAttribute('aria-label', `Delete ${ch.name}`);
  del.textContent = '×';
  del.addEventListener('click', async (e) => {
    e.stopPropagation();
    const target = row.closest('li') || row;
    target.classList.add('row-collapsing');
    const [res] = await Promise.all([
      api(`/api/chats/${encodeURIComponent(ch.id)}`, { method: 'DELETE' }),
      new Promise((r) => setTimeout(r, 120)),
    ]);
    state.data = res.state;
    renderAll();
  });

  row.appendChild(btn);
  row.appendChild(del);
  return row;
}

function renderSidebar() {
  const d = state.data;
  if (!d) return;
  el('workspacePathLabel').textContent = d.workspaceRoot;

  const enabledDomains = Array.isArray(d.domains) && d.domains.length ? d.domains : ['coding'];
  const labOpen = Boolean(el('circuitLabPane') && !el('circuitLabPane').hidden);
  ['openFilesBtn', 'runPreviewBtn', 'openGitDiffBtn', 'toggleTerminalBtn', 'openMindMapBtn', 'compactBtn', 'exportChatBtn'].forEach((id) => {
    const b = el(id);
    if (b) {
      b.hidden = labOpen;
      b.style.display = labOpen ? 'none' : '';
    }
  });
  if (el('roomModeSeg')) {
    el('roomModeSeg').hidden = labOpen;
    el('roomModeSeg').style.display = labOpen ? 'none' : '';
  }
  const activeDiv = labOpen
    ? 'electronics'
    : enabledDomains.includes('coding')
      ? 'coding'
      : enabledDomains[0];
  const divSwitcher = el('divisionSwitcher');
  if (divSwitcher) {
    divSwitcher.hidden = enabledDomains.length < 2;
    divSwitcher.querySelectorAll('.division-btn').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.division === activeDiv));
    });
  }
  document.querySelectorAll('.rail-icon-btn[data-rail-div]').forEach((btn) => {
    btn.hidden = enabledDomains.length < 2;
    btn.classList.toggle('active', btn.dataset.railDiv === activeDiv);
  });
  const hasElectronics = enabledDomains.includes('electronics');
  if (el('toggleCircuitLabBtn')) el('toggleCircuitLabBtn').hidden = !hasElectronics;
  if (el('openCircuitLabMenuBtn')) el('openCircuitLabMenuBtn').hidden = !hasElectronics;

  const projectList = el('projectNavList');
  if (projectList) {
    projectList.innerHTML = '';
    const projects = (d.projects || []).filter((p) => (p.domain || 'coding') === activeDiv);
    if (!projects.length) {
      const li = document.createElement('li');
      li.innerHTML = '<div style="padding:4px 8px;font-size:11.5px;color:var(--text-muted)">No project folders yet. Click + Folder.</div>';
      projectList.appendChild(li);
    }
    for (const proj of projects) {
      const li = document.createElement('li');
      li.className = 'project-folder';

      const expanded = proj.expanded !== false;
      const projRow = document.createElement('div');
      projRow.className = 'project-folder-row';
      projRow.title = proj.path;

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'project-toggle-btn';
      toggleBtn.innerHTML = `
        <span class="mono" style="font-size:10px;color:var(--text-muted)">${expanded ? '▾' : '▸'}</span>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
          <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
        </svg>
        <span class="truncate">${escapeHtml(proj.name)}</span>
      `;
      toggleBtn.addEventListener('click', async () => {
        const res = await api(`/api/projects/${encodeURIComponent(proj.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ expanded: !expanded }),
        });
        state.data = res.state;
        renderSidebar();
      });

      const actions = document.createElement('div');
      actions.className = 'project-actions';

      const addChatBtn = document.createElement('button');
      addChatBtn.type = 'button';
      addChatBtn.className = 'nav-mini-btn';
      addChatBtn.title = `New chat inside ${proj.name}`;
      addChatBtn.setAttribute('aria-label', `New chat in ${proj.name}`);
      addChatBtn.textContent = '+';
      addChatBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await createConversation(proj.id);
      });

      const delProjBtn = document.createElement('button');
      delProjBtn.type = 'button';
      delProjBtn.className = 'nav-mini-btn danger';
      delProjBtn.title = 'Remove project folder from sidebar';
      delProjBtn.setAttribute('aria-label', `Remove project ${proj.name}`);
      delProjBtn.textContent = '×';
      delProjBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        li.classList.add('row-collapsing');
        const [res] = await Promise.all([
          api(`/api/projects/${encodeURIComponent(proj.id)}`, { method: 'DELETE' }),
          new Promise((r) => setTimeout(r, 120)),
        ]);
        state.data = res.state;
        renderAll();
      });

      actions.appendChild(addChatBtn);
      actions.appendChild(delProjBtn);
      projRow.appendChild(toggleBtn);
      projRow.appendChild(actions);
      li.appendChild(projRow);

      if (expanded) {
        const chats = d.channels.filter((c) => c.kind === 'chat' && c.projectId === proj.id);
        const subUl = document.createElement('ul');
        subUl.className = 'project-chat-list';
        if (!chats.length) {
          const emptyLi = document.createElement('li');
          const startBtn = document.createElement('button');
          startBtn.type = 'button';
          startBtn.className = 'nav-item-btn';
          startBtn.style.color = 'var(--text-muted)';
          startBtn.textContent = '+ Start conversation';
          startBtn.addEventListener('click', () => createConversation(proj.id));
          emptyLi.appendChild(startBtn);
          subUl.appendChild(emptyLi);
        } else {
          for (const ch of chats) {
            const subLi = document.createElement('li');
            subLi.appendChild(renderChatItemRow(ch));
            subUl.appendChild(subLi);
          }
        }
        li.appendChild(subUl);
      }

      projectList.appendChild(li);
    }
  }

  const chatList = el('chatNavList');
  if (chatList) {
    chatList.innerHTML = '';
    const generalChats = d.channels.filter((c) => c.kind === 'chat' && !c.projectId && (c.domain || 'coding') === activeDiv);
    if (!generalChats.length) {
      const li = document.createElement('li');
      li.innerHTML = '<div style="padding:4px 8px;font-size:11.5px;color:var(--text-muted)">Click + New for a general chat.</div>';
      chatList.appendChild(li);
    } else {
      for (const ch of generalChats) {
        const li = document.createElement('li');
        li.appendChild(renderChatItemRow(ch));
        chatList.appendChild(li);
      }
    }
  }

  const dmChannels = d.channels.filter((c) => c.kind === 'dm');
  const agentsCountBadge = el('agentsCountBadge');
  if (agentsCountBadge) agentsCountBadge.textContent = String(dmChannels.length);
  const agentsGroup = el('agentsNavGroup');
  if (agentsGroup) agentsGroup.classList.toggle('collapsed', Boolean(state.agentsCollapsed));
  const toggleAgentsBtn = el('toggleAgentsBtn');
  if (toggleAgentsBtn) toggleAgentsBtn.setAttribute('aria-expanded', String(!state.agentsCollapsed));

  const botList = el('botNavList');
  botList.hidden = Boolean(state.agentsCollapsed);
  botList.innerHTML = '';
  for (const ch of dmChannels) {
    const bot = d.bots.find((b) => b.id === ch.botIds[0]);
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `nav-item-btn${ch.id === d.activeChannelId ? ' active' : ''}`;
    btn.innerHTML = `
      <span class="nav-item-left">
        <span class="bot-dot" style="background:${escapeHtml(bot?.accent || '#D4A359')}"></span>
        <span class="nav-item-name truncate">${escapeHtml(ch.name)}</span>
      </span>
      <span class="nav-item-tier">${escapeHtml(bot?.routingMode === 'auto' ? 'Auto' : bot?.preferredTier || 'Balanced')}</span>
    `;
    btn.addEventListener('click', () => switchChannel(ch.id));
    li.appendChild(btn);
    botList.appendChild(li);
  }

  const roomChannels = d.channels.filter((c) => c.kind === 'room');
  const roomsCountBadge = el('roomsCountBadge');
  if (roomsCountBadge) roomsCountBadge.textContent = String(roomChannels.length);
  const roomsGroup = el('roomsNavGroup');
  if (roomsGroup) roomsGroup.classList.toggle('collapsed', Boolean(state.roomsCollapsed));
  const toggleRoomsBtn = el('toggleRoomsBtn');
  if (toggleRoomsBtn) toggleRoomsBtn.setAttribute('aria-expanded', String(!state.roomsCollapsed));

  const roomList = el('roomNavList');
  roomList.hidden = Boolean(state.roomsCollapsed);
  roomList.innerHTML = '';
  for (const ch of roomChannels) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `nav-item-btn${ch.id === d.activeChannelId ? ' active' : ''}`;
    btn.innerHTML = `
      <span class="nav-item-left">
        <span class="mono" style="color:var(--text-muted)">#</span>
        <span class="nav-item-name truncate">${escapeHtml(ch.name)}</span>
      </span>
      <span class="nav-item-tier">${ch.botIds.length}</span>
    `;
    btn.addEventListener('click', () => switchChannel(ch.id));
    li.appendChild(btn);
    roomList.appendChild(li);
  }

  const importList = el('importNavList');
  if (importList) {
    importList.innerHTML = '';
    for (const ch of d.channels.filter((c) => c.kind === 'importer')) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `nav-item-btn${ch.id === d.activeChannelId ? ' active' : ''}`;
      btn.innerHTML = `
        <span class="nav-item-left">
          <span class="bot-dot" style="background:var(--accent)"></span>
          <span class="nav-item-name truncate">${escapeHtml(ch.name)}</span>
        </span>
        <span class="nav-item-tier">.git / Reel</span>
      `;
      btn.addEventListener('click', () => switchChannel(ch.id));
      li.appendChild(btn);
      importList.appendChild(li);
    }
  }

  const plugins = d.plugins || [];
  const pDot = el('pluginsStatusDot');
  if (el('pluginsStatusSub')) {
    if (plugins.length) {
      pDot?.classList.add('ready');
      el('pluginsStatusSub').textContent = `${plugins.length} active (${plugins.slice(0, 2).map((p) => p.name).join(', ')})`;
    } else {
      pDot?.classList.remove('ready');
      el('pluginsStatusSub').textContent = 'Add GitHub .git plugin…';
    }
  }

  const configured = Object.entries(d.providers || {}).filter(([, v]) => v.configured);
  const dot = el('keysStatusDot');
  if (configured.length) {
    dot.classList.add('ready');
    el('keysStatusSub').textContent = `${configured.length} ready (${configured.map(([k]) => k).join(', ')})`;
  } else {
    dot.classList.remove('ready');
    el('keysStatusSub').textContent = 'Simulated mode — add key';
  }
}

function renderTopbar() {
  const d = state.data;
  const ch = activeChannel();
  if (!d || !ch) return;

  const isImporter = ch.kind === 'importer';
  const project = ch.projectId ? (d.projects || []).find((p) => p.id === ch.projectId) : null;
  const isMultiAgent = ch.kind === 'room' || (ch.kind === 'chat' && Boolean(project));
  const bot = ch.kind === 'dm' ? d.bots.find((b) => b.id === ch.botIds[0]) : null;
  el('channelTitle').textContent = ch.kind === 'room' ? `#${ch.name}` : ch.name;
  el('channelSubtitle').textContent =
    isImporter
      ? 'Paste Reel links, GitHub .git repos, captions, or .mp4 / screenshots to install plugins'
      : ch.kind === 'chat'
        ? project
          ? `Project: ${project.path} · ${ch.botIds.length} agents`
          : 'Normal conversation · 1 efficient best-performing model (no co-working)'
        : ch.kind === 'room'
          ? `${ch.botIds.length} agents (${ch.botIds.map((id) => `@${id}`).join(', ')})`
          : bot?.role || 'Agent';
  if (el('promptInput')) {
    el('promptInput').placeholder =
      isImporter
        ? 'Paste Reel link (Instagram / YouTube Shorts / TikTok), GitHub .git link, caption, or attach .mp4 / screenshot…'
        : 'Write a message or task…';
  }

  const isWebEd = Boolean(d.webEdition);
  const webBadge = el('webEditionBadge');
  if (webBadge) {
    webBadge.hidden = !isWebEd;
    if (isWebEd) {
      const rem = Math.max(0, (d.webDailyLimit || 15) - (d.webQuotaUsed || 0));
      webBadge.textContent = state.webByok?.apiKey
        ? `Web (BYOK) · Get Desktop ↗`
        : `Web ${rem}/${d.webDailyLimit || 15} · Get Desktop ↗`;
    }
  }
  for (const deskId of ['toggleTerminalBtn', 'openMindMapBtn', 'openGitDiffBtn', 'undoEditBtn', 'redoEditBtn', 'newProjectBtn', 'openPluginsBtn', 'switchWorkspaceBtn']) {
    if (el(deskId)) el(deskId).hidden = isWebEd;
  }

  const routeWrap = el('routeMenuBtn')?.closest('.route-picker-wrap');
  if (routeWrap) routeWrap.hidden = isImporter;
  if (el('compactBtn')) el('compactBtn').hidden = isImporter;
  if (el('toggleInspectorBtn')) el('toggleInspectorBtn').hidden = isImporter;
  if (isImporter && state.inspectorOpen) setInspectorOpen(false);

  const thread = d.threads[ch.id] || { stats: {} };
  const totalTok = (thread.stats?.inputTokens || 0) + (thread.stats?.outputTokens || 0);
  const cost = Number(thread.stats?.costUsd || 0).toFixed(2);
  if (el('tokenMeter')) el('tokenMeter').textContent = `${totalTok.toLocaleString()} tok · $${cost}`;

  const wsName = (project?.name || d.workspaceRoot?.split(/[\\/]/).filter(Boolean).pop() || 'Workspace');
  const hasLocal = Boolean(d.providers?.ollama?.configured || d.providers?.unsloth?.configured);
  const hasCloud = Object.entries(d.providers || {}).some(([k, v]) => v.configured && k !== 'ollama' && k !== 'unsloth');
  const modeEnvLabel = hasCloud && hasLocal ? 'Cloud + Local' : hasLocal ? 'Local' : hasCloud ? 'Cloud' : 'No key';
  if (el('statusStripText')) {
    el('statusStripText').textContent = `${wsName} · ${routeDisplayLabel()} · ${modeEnvLabel} · $${cost}`;
  }

  el('routeMenuLabel').textContent = routeDisplayLabel();

  const eh = state.data?.editHistory;
  const hasEditHistory = Boolean(eh?.canUndo || eh?.canRedo);
  if (el('undoEditBtn')) {
    el('undoEditBtn').hidden = isWebEd || !hasEditHistory;
    el('undoEditBtn').disabled = !eh?.canUndo;
  }
  if (el('redoEditBtn')) {
    el('redoEditBtn').hidden = isWebEd || !hasEditHistory;
    el('redoEditBtn').disabled = !eh?.canRedo;
  }

  const roomModeSeg = el('roomModeSeg');
  if (isMultiAgent && ch.botIds.length >= 2) {
    roomModeSeg.hidden = false;
    renderSegmentedGroup(
      roomModeSeg,
      [
        { value: 'direct', label: 'Direct' },
        { value: 'debate', label: 'Debate' },
      ],
      state.roomMode,
      (m) => {
        state.roomMode = m;
        renderMessages();
      }
    );
  } else {
    roomModeSeg.hidden = true;
  }

  const mentionBar = el('mentionBar');
  if (isMultiAgent) {
    mentionBar.hidden = false;
    mentionBar.innerHTML = '';

    const appendMentionChip = (id, label = `@${id}`, extraClass = '') => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `quiet-chip mono${extraClass ? ` ${extraClass}` : ''}`;
      chip.textContent = label;
      chip.addEventListener('click', () => {
        const ta = el('promptInput');
        ta.value = `${ta.value ? `${ta.value.trimEnd()} ` : ''}@${id} `;
        ta.focus();
      });
      mentionBar.appendChild(chip);
    };

    appendMentionChip('all', '@all', 'mention-all-chip');

    if (ch.botIds.length > 0) {
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'quiet-chip mono mention-toggle-chip';
      toggleBtn.setAttribute('aria-expanded', String(Boolean(state.mentionsExpanded)));
      toggleBtn.textContent = state.mentionsExpanded
        ? `@agents (${ch.botIds.length}) ▾`
        : `@agents (${ch.botIds.length}) ▸`;
      toggleBtn.addEventListener('click', () => {
        state.mentionsExpanded = !state.mentionsExpanded;
        try {
          localStorage.setItem('kestrel.mentionsExpanded', state.mentionsExpanded ? '1' : '0');
        } catch {
          // ignore storage errors
        }
        renderTopbar();
      });
      mentionBar.appendChild(toggleBtn);
    }

    if (state.mentionsExpanded && ch.botIds.length > 0) {
      const popover = document.createElement('div');
      popover.className = 'mention-popover';
      popover.setAttribute('role', 'dialog');
      popover.setAttribute('aria-label', 'Select agent to mention');

      const head = document.createElement('div');
      head.className = 'mention-popover-head';
      const filterInput = document.createElement('input');
      filterInput.type = 'search';
      filterInput.className = 'mention-filter-input mono';
      filterInput.placeholder = `Filter ${ch.botIds.length} agents…`;
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'mention-popover-close';
      closeBtn.setAttribute('aria-label', 'Close agent list');
      closeBtn.textContent = '×';

      const closePopover = () => {
        state.mentionsExpanded = false;
        try {
          localStorage.setItem('kestrel.mentionsExpanded', '0');
        } catch {
          // ignore
        }
        renderTopbar();
      };

      closeBtn.addEventListener('click', closePopover);
      head.appendChild(filterInput);
      head.appendChild(closeBtn);
      popover.appendChild(head);

      const grid = document.createElement('div');
      grid.className = 'mention-popover-grid';

      const renderFilteredChips = (q = '') => {
        const needle = q.trim().toLowerCase();
        grid.innerHTML = '';
        const list = needle
          ? ch.botIds.filter((id) => id.toLowerCase().includes(needle))
          : ch.botIds;
        if (!list.length) {
          const empty = document.createElement('span');
          empty.className = 'mono';
          empty.style.cssText = 'font-size:11.5px;color:var(--text-muted);padding:4px 2px;';
          empty.textContent = 'No matching agents';
          grid.appendChild(empty);
          return;
        }
        for (const id of list) {
          const item = document.createElement('button');
          item.type = 'button';
          item.className = 'mention-grid-chip mono';
          item.textContent = `@${id}`;
          item.addEventListener('click', () => {
            const ta = el('promptInput');
            ta.value = `${ta.value ? `${ta.value.trimEnd()} ` : ''}@${id} `;
            closePopover();
            ta.focus();
          });
          grid.appendChild(item);
        }
      };

      let filterTimer = 0;
      filterInput.addEventListener('input', () => {
        clearTimeout(filterTimer);
        filterTimer = setTimeout(() => renderFilteredChips(filterInput.value), 90);
      });
      filterInput.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          closePopover();
          el('promptInput')?.focus();
        }
      });

      renderFilteredChips('');
      popover.appendChild(grid);
      mentionBar.appendChild(popover);
      requestAnimationFrame(() => filterInput.focus());
    }
  } else if (isImporter) {
    mentionBar.hidden = false;
    mentionBar.innerHTML = '';
    const helpers = [
      { label: '+ Instagram Reel Link', fill: 'https://www.instagram.com/reel/' },
      { label: '+ YouTube Shorts Link', fill: 'https://youtube.com/shorts/' },
      { label: '+ GitHub .git Link', fill: 'https://github.com/' },
      { label: 'List Plugins', send: 'list installed plugins' },
    ];
    for (const h of helpers) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'quiet-chip mono';
      chip.textContent = h.label;
      chip.addEventListener('click', () => {
        if (h.send) {
          sendPrompt(h.send);
        } else {
          const ta = el('promptInput');
          ta.value = h.fill;
          ta.focus();
          ta.setSelectionRange(ta.value.length, ta.value.length);
        }
      });
      mentionBar.appendChild(chip);
    }
  } else {
    mentionBar.hidden = true;
  }

  if (el('terminalCwdLabel')) {
    el('terminalCwdLabel').textContent = d.terminalCwd || d.workspaceRoot;
  }
}

function renderTriageCardHtml(triage) {
  if (!triage?.assessments?.length) return '';
  const pills = triage.assessments
    .map((a) => {
      const cls = a.capable ? 'capable' : 'ignored';
      const label = a.capable ? `@${a.botHandle}` : `@${a.botHandle} ignored`;
      return `<span class="triage-pill ${cls} mono" title="${escapeHtml(a.reason || '')}">${escapeHtml(label)} · ${escapeHtml(a.reason || '')}</span>`;
    })
    .join('');
  return `
    <div class="triage-card">
      <div class="triage-head">Team Capability Check · ${triage.capableBotIds?.length || 0} capable, ${triage.skippedBotIds?.length || 0} ignored</div>
      <div class="triage-pills">${pills}</div>
    </div>
  `;
}

function renderMessages() {
  const d = state.data;
  const ch = activeChannel();
  if (!d || !ch) return;
  const thread = d.threads[ch.id] || { messages: [], summary: '' };

  if (thread.summary) {
    el('summaryBanner').hidden = false;
    el('summaryContent').textContent = thread.summary;
    el('summaryCount').textContent = `${thread.compactedCount || 0} turns`;
  } else {
    el('summaryBanner').hidden = true;
  }

  const list = el('messageList');
  const prevScrollTop = list.scrollTop;
  const wasNearBottom = list.children.length === 0 || list.scrollHeight - list.scrollTop - list.clientHeight < 96;
  list.innerHTML = '';

  const msgs = [...(thread.messages || [])];
  if (!msgs.length && !state.activeBotStream) {
    const bot = activeBot();
    const project = ch.projectId ? (d.projects || []).find((p) => p.id === ch.projectId) : null;
    const starterPrompts =
      ch.kind === 'importer'
        ? [
            'https://www.instagram.com/reel/',
            'https://youtube.com/shorts/',
            'https://github.com/example/game-developer-plugin.git',
            'Find and install the Godot shaders & game physics plugin mentioned in the reel',
          ]
        : ch.kind === 'room' || ch.kind === 'chat'
          ? state.roomMode === 'debate'
            ? [
                'Should we keep JSON state storage or migrate to SQLite? Debate trade-offs',
                'Critique the current router and security boundaries in this codebase',
                'Argue the best caching strategy for multi-agent context compaction',
              ]
            : ch.kind === 'chat' && !project
              ? [
                  'Compare Python vs Rust for a low-latency telemetry ingestion pipeline',
                  'Design a CI/CD & MLOps deployment pipeline with canary rollouts',
                  'Explain the cleanest way to structure an ensemble agent evaluation',
                ]
              : [
                  'Explain this repo and how the main files connect',
                  'Find and fix failing tests in this workspace',
                  'Review uncommitted changes and summarize risks',
                ]
          : [
              'List the files in this workspace and explain how it is structured',
              'Review the routing and context compaction logic for edge cases',
              'Run git status via the shell tool and summarize uncommitted changes',
            ];
    if (Array.isArray(d.domains) && d.domains.includes('electronics')) {
      starterPrompts.unshift('Design and verify an ESP32 sketch that blinks an LED when temperature exceeds 30C');
      if (!d.domains.includes('coding') && starterPrompts.length > 3) {
        starterPrompts.splice(3);
      }
    }

    const rawName = authState?.user?.firstName || authState?.user?.name?.split(/\s+/)[0] || '';
    const firstName = rawName ? rawName.charAt(0).toUpperCase() + rawName.slice(1) : '';
    const hr = new Date().getHours();
    const dayPart = hr < 12 ? 'morning' : hr < 17 ? 'afternoon' : 'evening';
    const greetings = firstName
      ? [
          `Hi, ${firstName} — what are we doing today?`,
          `Good ${dayPart}, ${firstName}. What are we building today?`,
          `Hey ${firstName}, ready to ship something great?`,
          `Welcome back, ${firstName}. Drop a repo, spec, or question.`,
          `Hi ${firstName} — let's turn an idea into working code.`,
          `What's on the radar today, ${firstName}?`,
        ]
      : [];
    const quotables = [
      'Make it work, make it right, make it fast.',
      'Small verified steps beat giant unverified rewrites.',
      'Simple systems scale; clever ones page you at 3 AM.',
      'Read the code first, edit surgically, verify with tests.',
    ];
    let hash = 0;
    for (let i = 0; i < ch.id.length; i += 1) hash = (hash * 31 + ch.id.charCodeAt(i)) >>> 0;
    const greetingHeadline =
      ch.kind === 'chat' && greetings.length
        ? greetings[hash % greetings.length]
        : ch.kind === 'room'
          ? `#${ch.name}`
          : ch.name;
    const quotableLine = quotables[hash % quotables.length];

    const hasConfiguredProvider =
      Boolean(state.webByok?.apiKey) ||
      Object.values(d.providers || {}).some((p) => p?.configured);
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.innerHTML = `
      <h2>${escapeHtml(greetingHeadline)}</h2>
      <p>${escapeHtml(
        ch.kind === 'importer'
          ? 'Paste a GitHub .git link, paste a reel caption/mention, or attach a downloaded .mp4 reel / screenshot below. Kestryn observes the reel, searches GitHub on the internet, clones it, and creates a dedicated specialist agent.'
          : ch.kind === 'room' || ch.kind === 'chat'
            ? state.roomMode === 'debate'
              ? 'Debate mode active: agents give opening positions, critique each other across Round 2, and deliver one verified consensus verdict.'
              : project
                ? `Scoped to ${project.path} — "${quotableLine}"`
                : `"${quotableLine}" — 1 efficient responder ready for research, writing, and Q&A.`
            : `${bot?.role || 'Agent workspace'}. "${quotableLine}"`
      )}</p>
      ${
        !hasConfiguredProvider && !d.webEdition
          ? `<div class="onboarding-key-card">
              <div>
                <strong>Add an API key to run real coding tasks</strong>
                <div style="font-size:12px;color:var(--text-secondary);margin-top:2px">Groq gives free fast access, or import local Ollama / LM Studio models.</div>
              </div>
              <div class="onboarding-key-actions">
                <button type="button" class="primary-btn" id="emptyAddGroqBtn">Add free Groq key</button>
                <button type="button" class="subtle-btn" id="emptyDetectLocalBtn">+ Local</button>
              </div>
            </div>`
          : ''
      }
      <div class="starter-list"></div>
    `;
    empty.querySelector('#emptyAddGroqBtn')?.addEventListener('click', () => {
      openKeysModal();
      setTimeout(() => el('smartKeyInput')?.focus(), 40);
    });
    empty.querySelector('#emptyDetectLocalBtn')?.addEventListener('click', async (ev) => {
      const b = ev.currentTarget;
      b.disabled = true;
      b.textContent = 'Scanning…';
      try {
        const res = await api('/api/keys/local', { method: 'POST', body: '{}' });
        if (res.state) state.data = res.state;
        renderAll();
      } catch {
        openKeysModal();
      } finally {
        b.disabled = false;
        b.textContent = '+ Local';
      }
    });
    const starterList = empty.querySelector('.starter-list');
    for (const text of starterPrompts) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'starter-row';
      btn.innerHTML = `<span>${escapeHtml(text)}</span><span aria-hidden="true">↗</span>`;
      btn.addEventListener('click', () => {
        el('promptInput').value = text;
        el('promptInput').focus();
      });
      starterList.appendChild(btn);
    }
    list.appendChild(empty);
    return;
  }

  let lastDebateRoundKey = '';
  for (const m of msgs) {
    if (m.triage) {
      const triageEl = document.createElement('div');
      triageEl.innerHTML = renderTriageCardHtml(m.triage);
      if (triageEl.firstElementChild) list.appendChild(triageEl.firstElementChild);
    }
    if (m.debateMeta) {
      const isCollabEns = m.debateMeta.strategyMode === 'collaborate_or_ensemble';
      if (m.debateMeta.round === 1 && lastDebateRoundKey !== 'r1') {
        const div = document.createElement('div');
        div.className = 'debate-divider';
        div.textContent = isCollabEns ? 'Round 1 · Independent Capable Proposals' : 'Round 1 · Opening Positions';
        list.appendChild(div);
        lastDebateRoundKey = 'r1';
      } else if (m.debateMeta.round === 2 && lastDebateRoundKey !== 'r2') {
        const div = document.createElement('div');
        div.className = 'debate-divider';
        div.textContent = isCollabEns ? 'Round 2 · Work Together vs. Ensemble Scoring' : 'Round 2 · Critique & Rebuttal';
        list.appendChild(div);
        lastDebateRoundKey = 'r2';
      } else if (m.debateMeta.round === 3 && lastDebateRoundKey !== 'r3') {
        const div = document.createElement('div');
        div.className = 'debate-divider';
        div.textContent = isCollabEns ? 'Round 3 · Best Strategy & Winner' : 'Round 3 · Consensus Verdict';
        list.appendChild(div);
        lastDebateRoundKey = 'r3';
      }
    } else if (m.role === 'user') {
      lastDebateRoundKey = '';
    }

    const row = document.createElement('article');
    row.className = `msg-entry ${m.role}`;

    const sender = m.role === 'user' ? 'You' : (m.botName || 'Agent');
    const viaTag = m.delegatedBy ? `<span class="popover-option-meta">via @${escapeHtml(m.delegatedBy)}</span>` : '';
    const debateTag = m.debateMeta ? `<span class="popover-option-meta">${escapeHtml(m.debateMeta.phaseLabel)}</span>` : '';
    const route = m.route;
    const usage = m.usage;
    const hasToolFailure = Array.isArray(m.toolTrace) && m.toolTrace.some((t) => t.status === 'error' || t.status === 'rejected');
    const hasToolOk = Array.isArray(m.toolTrace) && m.toolTrace.some((t) => t.status === 'ok');
    const statusPillHtml =
      m.role === 'assistant'
        ? route?.simulated
          ? '<span class="status-pill simulated">Simulated</span>'
          : hasToolFailure
            ? '<span class="status-pill failed">Failed</span>'
            : hasToolOk
              ? '<span class="status-pill verified">Verified</span>'
              : ''
        : '';
    const badgeHtml = route
      ? `${statusPillHtml}<span class="route-pill${route.simulated ? ' sim' : ''} mono">${escapeHtml(
          route.simulated ? `${route.modelId}` : `${route.modelId} (${route.tier})`
        )}</span>`
      : statusPillHtml;
    const tokHtml = usage
      ? `<span class="mono">${(usage.inputTokens || 0) + (usage.outputTokens || 0)} tok  ${route?.latencyMs || 0}ms</span>`
      : '';

    let toolsHtml = '';
    if (Array.isArray(m.toolTrace) && m.toolTrace.length) {
      const okCount = m.toolTrace.filter((t) => t.status === 'ok').length;
      const errCount = m.toolTrace.length - okCount;
      const toolNames = [...new Set(m.toolTrace.map((t) => t.name))].slice(0, 4).join(', ');
      const statusSummary = errCount ? `${okCount} ok, ${errCount} err` : `${okCount} ok`;
      const itemsHtml = m.toolTrace
        .map(
          (t) => `
          <details class="tool-step-row">
            <summary class="tool-step-head">
              <span class="mono tool-step-status ${escapeHtml(t.status)}">${escapeHtml(t.name)} (${escapeHtml(t.status)})</span>
              <span class="mono tool-step-args">${escapeHtml(JSON.stringify(t.args).slice(0, 72))}</span>
            </summary>
            <pre class="tool-args">${escapeHtml(JSON.stringify(t.result, null, 2))}</pre>
          </details>
        `
        )
        .join('');
      toolsHtml = `
        <details class="tool-bundle">
          <summary class="tool-bundle-pill mono">
            <span class="tool-bundle-dot" aria-hidden="true"></span>
            <span>${m.toolTrace.length} ${m.toolTrace.length === 1 ? 'step' : 'steps'} · ${escapeHtml(statusSummary)}</span>
            <span class="tool-bundle-names">${escapeHtml(toolNames)}${m.toolTrace.length > 4 ? '…' : ''}</span>
            <span class="tool-bundle-chev" aria-hidden="true">▾</span>
          </summary>
          <div class="tool-bundle-list">${itemsHtml}</div>
        </details>
      `;
    }

    const dot =
      m.role === 'assistant'
        ? `<span class="bot-dot" style="background:${escapeHtml(m.botAccent || '#D4A359')}"></span>`
        : '';

    const planHtml = m.plan?.steps?.length
      ? `
        <div class="plan-card">
          <div class="plan-title">${escapeHtml(m.plan.goal || 'Execution plan')}</div>
          <ul class="plan-steps">
            ${m.plan.steps
              .map((s) => {
                const text = typeof s === 'string' ? s : s.label || s.title || s.step || s.task || s.description || '';
                const st = s?.status || 'pending';
                return `<li class="plan-step ${escapeHtml(st)}"><span class="mono">${
                  st === 'done' ? '[✓]' : st === 'in_progress' ? '[▸]' : '[ ]'
                }</span><span>${escapeHtml(text || 'Step')}</span></li>`;
              })
              .join('')}
          </ul>
        </div>
      `
      : '';

    const leadTarget = m.debateMeta?.leadHandle && m.debateMeta.leadHandle !== 'architect' && m.debateMeta.leadHandle !== 'scout'
      ? m.debateMeta.leadHandle
      : 'coder';
    const implementHtml =
      m.debateMeta?.round === 3 && (ch.kind === 'room' || ch.kind === 'chat')
        ? `<div class="consensus-actions"><button type="button" class="primary-btn implement-consensus-btn" data-lead="${escapeHtml(leadTarget)}">Implement with @${escapeHtml(leadTarget)}</button></div>`
        : m.importedBot?.id
          ? `<div class="consensus-actions"><button type="button" class="primary-btn open-imported-bot-btn" data-bot-id="${escapeHtml(m.importedBot.id)}">Open @${escapeHtml(m.importedBot.handle)}</button></div>`
          : m.openExternalUrl && /^https?:\/\//i.test(m.openExternalUrl)
            ? `<div class="consensus-actions"><a class="subtle-btn" href="${escapeHtml(m.openExternalUrl)}" target="_blank" rel="noreferrer">Open Reel Link ↗</a></div>`
            : '';
    const attachHtml = Array.isArray(m.attachmentsMeta) && m.attachmentsMeta.length
      ? `<div class="cap-pills">${m.attachmentsMeta.map((a) => `<span class="cap-pill mono">${escapeHtml(a.name)} (${escapeHtml(a.mimeType || 'file')})</span>`).join('')}</div>`
      : '';

    const bodyHtml = String(m.content || '').trim()
      ? renderMarkdown(m.content)
      : !toolsHtml
        ? `<p class="msg-empty-note mono">(No text returned — previous response produced 0 tokens)</p>`
        : '';

    const feedbackHtml =
      m.role === 'assistant'
        ? `<button type="button" class="quiet-chip feedback-btn${m.userFeedback === 1 ? ' voted-up' : ''}" data-msg-id="${escapeHtml(m.id)}" data-vote="1" title="Good response (reinforces RL router & saves lesson)">👍</button>` +
          `<button type="button" class="quiet-chip feedback-btn${m.userFeedback === -1 ? ' voted-down' : ''}" data-msg-id="${escapeHtml(m.id)}" data-vote="-1" title="Weak response (penalizes RL router)">👎</button>`
        : '';

    row.innerHTML = `
      <div class="msg-head">
        <div class="msg-sender">${dot}<span>${escapeHtml(sender)}</span>${viaTag}${debateTag}</div>
        <div class="msg-meta">
          ${badgeHtml}${tokHtml}
          ${feedbackHtml}
          <button type="button" class="quiet-chip copy-msg-btn" data-msg-id="${escapeHtml(m.id)}">Copy</button>
        </div>
      </div>
      ${planHtml}
      ${attachHtml}
      <div class="msg-body">${bodyHtml}</div>
      ${toolsHtml}
      ${implementHtml}
    `;
    list.appendChild(row);
  }

  const showLiveForChannel = !state.streamingChannelId || state.streamingChannelId === ch.id;
  if (showLiveForChannel && state.activeTriage) {
    const tEl = document.createElement('div');
    tEl.innerHTML = renderTriageCardHtml(state.activeTriage);
    if (tEl.firstElementChild) list.appendChild(tEl.firstElementChild);
  }

  if (showLiveForChannel && state.debatePhaseBanner) {
    const div = document.createElement('div');
    div.className = 'debate-divider';
    div.textContent = state.debatePhaseBanner;
    list.appendChild(div);
  }

  if (showLiveForChannel && state.activePlan?.steps?.length) {
    const planEl = document.createElement('div');
    planEl.className = 'plan-card';
    planEl.innerHTML = `
      <div class="plan-title">${escapeHtml(state.activePlan.goal || 'Execution plan')}</div>
      <ul class="plan-steps">
        ${state.activePlan.steps
          .map((s) => {
            const text = typeof s === 'string' ? s : s.label || s.title || s.step || s.task || s.description || '';
            const st = s?.status || 'pending';
            return `<li class="plan-step ${escapeHtml(st)}"><span class="mono">${
              st === 'done' ? '[✓]' : st === 'in_progress' ? '[▸]' : '[ ]'
            }</span><span>${escapeHtml(text || 'Step')}</span></li>`;
          })
          .join('')}
      </ul>
    `;
    list.appendChild(planEl);
  }

  if (showLiveForChannel) {
    for (const h of state.handoffNotes) {
      const note = document.createElement('div');
      note.className = 'handoff-note mono';
      note.textContent = `Handoff: @${h.from} → @${h.to} (${h.task.slice(0, 80)})`;
      list.appendChild(note);
    }
  }

  if (showLiveForChannel && state.activeBotStream) {
    const s = state.activeBotStream;
    const runningTool = [...(s.tools || [])].reverse().find((t) => t.status === 'running');
    const doneTools = (s.tools || []).filter((t) => t.status !== 'running').length;
    const liveToolsHtml = s.tools?.length
      ? `<div class="live-activity-pill mono">
          <span class="live-pulse-dot" aria-hidden="true"></span>
          <span>${
            runningTool
              ? `Running ${escapeHtml(runningTool.name)}…`
              : `Completed ${doneTools} ${doneTools === 1 ? 'step' : 'steps'}`
          }</span>
          <span style="color:var(--text-muted)">(${doneTools}/${s.tools.length})</span>
        </div>`
      : '';
    const failoversHtml = s.failovers?.length
      ? `<div class="live-tool-list">${s.failovers
          .map((f) => `<span class="live-tool-chip mono" style="color:var(--accent)">↻ ${escapeHtml(f)}</span>`)
          .join('')}</div>`
      : '';
    const elapsedSec = s.statusStartedAt ? Math.max(0, Math.floor((Date.now() - s.statusStartedAt) / 1000)) : 0;
    const waitBadge = s.content
      ? ''
      : `<p class="msg-empty-note mono">${escapeHtml(s.statusText || 'Waiting on model…')} <span id="liveElapsedBadge">(${elapsedSec}s)</span></p>`;
    const row = document.createElement('article');
    row.className = 'msg-entry assistant';
    row.innerHTML = `
      <div class="msg-head">
        <div class="msg-sender">
          <span class="bot-dot" style="background:${escapeHtml(s.bot.accent || '#D4A359')}"></span>
          <span>${escapeHtml(s.bot.name)}</span>
          <span style="color:var(--accent);font-weight:400">Responding…</span>
        </div>
        <div class="msg-meta">
          <span class="route-pill${s.route.simulated ? ' sim' : ''} mono">${escapeHtml(
            s.route.simulated ? `Simulated (${s.route.model.id})` : `${s.route.model.id} (${s.route.tier})`
          )}</span>
        </div>
      </div>
      ${liveToolsHtml}
      ${failoversHtml}
      <div class="msg-body" id="activeBotStreamBody">${s.content ? renderMarkdown(s.content) : waitBadge}</div>
    `;
    list.appendChild(row);
  }

  if (showLiveForChannel && state.streamError) {
    const errCard = document.createElement('div');
    errCard.className = 'stream-error-card mono';
    errCard.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <span>Error: ${escapeHtml(state.streamError)}</span>
        <button type="button" class="quiet-chip" id="explainStreamErrBtn">Explain &amp; Fix</button>
      </div>
    `;
    errCard.querySelector('#explainStreamErrBtn')?.addEventListener('click', () => {
      const msg = state.streamError;
      sendPrompt(`Explain what caused this error in plain language, propose a fix, and ask before applying it:\n${msg}`);
    });
    list.appendChild(errCard);
  }

  if (showLiveForChannel) {
    for (const ap of state.pendingApprovals) {
      const card = document.createElement('div');
      card.className = 'tool-card pending';
      const previewHtml = ap.previewDiff
        ? `<pre class="tool-args">${ap.previewDiff
            .split('\n')
            .map((line) => {
              const cls = line.startsWith('+') ? 'diff-line-add' : line.startsWith('-') ? 'diff-line-del' : '';
              return `<span class="${cls}">${escapeHtml(line)}</span>`;
            })
            .join('\n')}</pre>`
        : `<pre class="tool-args">${escapeHtml(JSON.stringify(ap.toolCall.args, null, 2))}</pre>`;
      const riskHtml = ap.risk?.risky
        ? `<div class="inline-error" style="margin:6px 0"><strong>High-risk (${escapeHtml(ap.risk.category || 'policy')}):</strong> ${escapeHtml(ap.risk.reason || 'Requires explicit approval')}</div>`
        : '';
      card.innerHTML = `
        <div class="tool-card-head">
          <strong>Approval required: ${escapeHtml(ap.bot.name)} wants to run <span class="mono">${escapeHtml(ap.toolCall.name)}</span></strong>
        </div>
        ${riskHtml}
        ${previewHtml}
        <div class="approval-actions">
          <button type="button" class="primary-btn" data-decision="once" ${ap._resolving ? 'disabled' : ''}>${ap._resolving ? 'Sending…' : 'Approve'}</button>
          ${ap.risk?.risky ? '' : `<button type="button" class="subtle-btn" data-decision="always" ${ap._resolving ? 'disabled' : ''}>Allow in session</button>`}
          <button type="button" class="danger-btn" data-decision="deny" ${ap._resolving ? 'disabled' : ''}>Reject</button>
        </div>
      `;
      card.querySelectorAll('button').forEach((btn) => {
        btn.addEventListener('click', () => resolveApproval(ap.id, btn.dataset.decision));
      });
      list.appendChild(card);
    }
  }

  for (const sim of state.pendingSimulations || []) {
    const card = document.createElement('div');
    card.className = 'tool-card';
    const badge = sim.testResult?.ran
      ? sim.testResult.ok
        ? `<span class="status-pill verified">Verified (${escapeHtml(sim.testResult.command)})</span>`
        : `<span class="status-pill failed">Failed (${escapeHtml(sim.testResult.command)})</span>`
      : '<span class="status-pill simulated">Sandbox Ready</span>';
    const filesHtml = (sim.changes || []).length
      ? sim.changes.map((c) => `<div class="mono" style="font-size:11.5px">${escapeHtml(c.kind)}: ${escapeHtml(c.relPath)}</div>`).join('')
      : '<div style="font-size:12px;color:var(--text-muted)">No file edits produced.</div>';
    card.innerHTML = `
      <div class="tool-card-head">
        <strong>Sandbox Simulation</strong>
        ${badge}
      </div>
      <div style="font-size:12.5px;color:var(--text-secondary);margin:6px 0">${escapeHtml((sim.summary || '').slice(0, 320))}</div>
      ${filesHtml}
      ${sim.testResult?.output ? `<pre class="diff-preview mono" style="max-height:120px;margin-top:6px">${escapeHtml(sim.testResult.output.slice(-600))}</pre>` : ''}
      <div class="approval-actions" style="margin-top:8px">
        ${(sim.changes || []).length ? `<button type="button" class="primary-btn" data-sim-apply="${escapeHtml(sim.simId)}">Apply to Workspace</button>` : ''}
        <button type="button" class="subtle-btn" data-sim-dismiss="${escapeHtml(sim.simId)}">Dismiss</button>
      </div>
    `;
    card.querySelector('[data-sim-apply]')?.addEventListener('click', async (e) => {
      e.target.disabled = true;
      e.target.textContent = 'Applying…';
      try {
        const res = await api('/api/simulate/apply', { method: 'POST', body: JSON.stringify({ simId: sim.simId }) });
        state.pendingSimulations = state.pendingSimulations.filter((s) => s.simId !== sim.simId);
        if (res.state) state.data = res.state;
        showCompletionToast('Simulation applied', `${(res.appliedFiles || []).length} file(s) updated`);
      } catch (err) {
        state.streamError = err.message;
      } finally {
        renderAll();
      }
    });
    card.querySelector('[data-sim-dismiss]')?.addEventListener('click', () => {
      state.pendingSimulations = state.pendingSimulations.filter((s) => s.simId !== sim.simId);
      renderMessages();
    });
    list.appendChild(card);
  }

  if (list.children.length === 0 && !state.streaming) {
    const guide = document.createElement('div');
    guide.className = 'guided-start-card';
    guide.innerHTML = `
      <strong style="font-size:15px">What do you want to make?</strong>
      <div style="font-size:12.5px;color:var(--text-secondary)">Pick a starting point or describe your goal below. Complex tasks preview a plain-language plan before editing files.</div>
      <div class="guided-start-chips">
        <button type="button" class="quiet-chip" data-guided-prompt="Explain this project structure and how to run tests">Explain this project</button>
        <button type="button" class="quiet-chip" data-guided-prompt="/plan Preview what you will change before editing, then fix any failing tests">Plan &amp; fix failing tests</button>
        <button type="button" class="quiet-chip" data-guided-prompt="/simulate Add a small health-check helper and verify with tests">Simulate change safely</button>
        <button type="button" class="quiet-chip" data-guided-lab="temperature-alarm">Electronics: Temperature Alarm</button>
      </div>
    `;
    guide.querySelectorAll('[data-guided-prompt]').forEach((b) => {
      b.addEventListener('click', () => sendPrompt(b.dataset.guidedPrompt));
    });
    guide.querySelector('[data-guided-lab]')?.addEventListener('click', () => {
      el('openCircuitLabMenuBtn')?.click();
    });
    list.appendChild(guide);
  }

  if (wasNearBottom) list.scrollTop = list.scrollHeight;
  else list.scrollTop = prevScrollTop;
}

function renderSegmentedGroup(container, options, currentVal, onChange) {
  container.innerHTML = '';
  for (const opt of options) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'seg-btn';
    btn.textContent = opt.label;
    btn.setAttribute('aria-pressed', String(currentVal === opt.value));
    btn.addEventListener('click', () => {
      onChange(opt.value);
      container.querySelectorAll('.seg-btn').forEach((b, i) => {
        b.setAttribute('aria-pressed', String(options[i].value === opt.value));
      });
    });
    container.appendChild(btn);
  }
}

function renderZoomSettingsHtml() {
  const pct = state.uiZoom || 100;
  const budgetUsd = Number(state.data?.governance?.dailyUsdBudget || 0);
  return `
    <div class="field-group">
      <span class="field-label">Interface & text zoom (saved permanently)</span>
      <div class="zoom-settings-card">
        <div class="zoom-settings-row">
          <button id="inspZoomOutBtn" type="button" class="subtle-btn zoom-step-btn" title="Zoom out (Ctrl+-)" aria-label="Zoom out">−</button>
          <input id="inspZoomSlider" class="zoom-slider" type="range" min="70" max="140" step="5" value="${pct}" aria-label="Interface zoom percentage" />
          <button id="inspZoomInBtn" type="button" class="subtle-btn zoom-step-btn" title="Zoom in (Ctrl+Shift++)" aria-label="Zoom in">+</button>
          <span id="inspZoomValue" class="zoom-readout mono">${pct}%</span>
          <button id="inspZoomResetBtn" type="button" class="quiet-chip" title="Reset zoom (Ctrl+0)">Reset</button>
        </div>
        <p class="zoom-hint">Shortcuts: <code class="mono">Ctrl+Shift++</code> zoom in · <code class="mono">Ctrl+-</code> zoom out · <code class="mono">Ctrl+0</code> reset.</p>
      </div>
    </div>
    <div class="field-group">
      <label for="inspBudgetUsd">Daily spend guardrail (USD, 0 = off)</label>
      <div class="zoom-settings-row">
        <input id="inspBudgetUsd" class="input-control mono" type="number" min="0" step="0.25" value="${budgetUsd}" />
        <button id="inspSaveBudgetBtn" type="button" class="subtle-btn">Apply</button>
      </div>
    </div>
  `;
}

function wireZoomSettings(container) {
  container.querySelector('#inspZoomSlider')?.addEventListener('input', (e) => {
    setUiZoom(Number(e.target.value), false);
  });
  container.querySelector('#inspZoomOutBtn')?.addEventListener('click', () => stepUiZoom(-5, false));
  container.querySelector('#inspZoomInBtn')?.addEventListener('click', () => stepUiZoom(5, false));
  container.querySelector('#inspZoomResetBtn')?.addEventListener('click', () => setUiZoom(100, false));
  container.querySelector('#inspSaveBudgetBtn')?.addEventListener('click', async () => {
    const val = Math.max(0, Number(container.querySelector('#inspBudgetUsd')?.value || 0));
    const res = await api('/api/governance', {
      method: 'POST',
      body: JSON.stringify({ dailyUsdBudget: val }),
    });
    if (res.governance) state.data.governance = res.governance;
    const btn = container.querySelector('#inspSaveBudgetBtn');
    if (btn) {
      btn.textContent = 'Saved';
      setTimeout(() => { btn.textContent = 'Apply'; }, 1000);
    }
  });
}

function renderInspector() {
  const ch = activeChannel();
  const container = el('inspectorBody');
  const footer = document.querySelector('.inspector-footer');
  if (!ch) return;

  if (ch.kind === 'room' || ch.kind === 'chat') {
    const isChat = ch.kind === 'chat';
    el('inspector').querySelector('h2').textContent = isChat ? 'Conversation settings' : 'Room settings';
    container.innerHTML = `
      ${renderZoomSettingsHtml()}
      <div class="field-group">
        <label for="inspRoomName">${isChat ? 'Conversation name' : 'Room name'}</label>
        <input id="inspRoomName" class="input-control" value="${escapeHtml(ch.name)}" autocomplete="off" />
      </div>
      <div class="field-group">
        <span class="field-label">Active members</span>
        <div class="checkbox-grid">
          ${(state.data.bots || [])
            .map(
              (b) => `
            <label class="check-pill">
              <input type="checkbox" name="inspRoomBot" value="${escapeHtml(b.id)}" ${ch.botIds.includes(b.id) ? 'checked' : ''} />
              <span>${escapeHtml(b.name)}</span>
            </label>
          `
            )
            .join('')}
        </div>
      </div>
      <div class="field-group">
        <span class="field-label">${isChat ? 'Conversation actions' : 'Room actions'}</span>
        <div class="inspector-actions-row">
          <button id="deleteRoomBtn" type="button" class="danger-btn">${isChat ? 'Delete conversation' : 'Delete room'}</button>
        </div>
      </div>
    `;
    wireZoomSettings(container);
    el('saveBotBtn').textContent = isChat ? 'Save conversation' : 'Save room';
    el('deleteRoomBtn').addEventListener('click', async () => {
      const btn = el('deleteRoomBtn');
      if (btn.dataset.armed !== '1') {
        btn.dataset.armed = '1';
        btn.textContent = 'Confirm delete?';
        setTimeout(() => {
          if (btn.dataset.armed === '1') {
            btn.dataset.armed = '';
            btn.textContent = isChat ? 'Delete conversation' : 'Delete room';
          }
        }, 3000);
        return;
      }
      const endpoint = isChat ? `/api/chats/${encodeURIComponent(ch.id)}` : `/api/rooms/${encodeURIComponent(ch.id)}`;
      const res = await api(endpoint, { method: 'DELETE' });
      state.data = res.state;
      setInspectorOpen(false);
      renderAll();
    });
    void footer;
    return;
  }

  const bot = activeBot();
  if (!bot) {
    el('inspector').querySelector('h2').textContent = 'Settings';
    container.innerHTML = `${renderZoomSettingsHtml()}<p style="color:var(--text-muted)">No agent selected.</p>`;
    wireZoomSettings(container);
    return;
  }

  el('inspector').querySelector('h2').textContent = 'Agent settings';
  el('saveBotBtn').textContent = 'Save changes';
  state.inspectorDraft.routingMode = bot.routingMode || 'auto';
  state.inspectorDraft.preferredTier = bot.preferredTier || 'balanced';

  const tools = ['list_files', 'find_files', 'grep_search', 'read_file', 'edit_file', 'write_file', 'run_shell', 'fetch_url'];
  container.innerHTML = `
    ${renderZoomSettingsHtml()}
    <div class="field-group">
      <label for="inspName">Agent name (@${escapeHtml(bot.handle)})</label>
      <input id="inspName" class="input-control" value="${escapeHtml(bot.name)}" autocomplete="off" />
    </div>
    <div class="field-group">
      <label for="inspRole">Role</label>
      <input id="inspRole" class="input-control" value="${escapeHtml(bot.role)}" autocomplete="off" />
    </div>
    <div class="field-group">
      <label for="inspCapabilities">Capabilities (comma-separated, used for @all triage)</label>
      <input id="inspCapabilities" class="input-control mono" value="${escapeHtml((bot.capabilities || []).join(', '))}" autocomplete="off" spellcheck="false" />
    </div>
    <div class="field-group">
      <span class="field-label">Routing policy</span>
      <div id="inspModeSeg" class="segmented-row" role="group" aria-label="Routing policy"></div>
    </div>
    <div class="field-group">
      <span class="field-label">Preferred tier</span>
      <div id="inspTierSeg" class="segmented-row" role="group" aria-label="Preferred tier"></div>
    </div>
    <div class="field-group">
      <label for="inspPinned">Pinned model ID (optional)</label>
      <input id="inspPinned" class="input-control mono" placeholder="groq:openai/gpt-oss-120b…" value="${escapeHtml(bot.pinnedModel || '')}" spellcheck="false" autocomplete="off" />
    </div>
    <div class="field-group">
      <label for="inspPrompt">System instructions</label>
      <textarea id="inspPrompt" class="textarea-control" rows="5">${escapeHtml(bot.systemPrompt)}</textarea>
    </div>
    <div class="field-group">
      <span class="field-label">Allowed workspace tools</span>
      <div class="checkbox-grid">
        ${tools
          .map(
            (t) => `
          <label class="check-pill mono">
            <input type="checkbox" name="inspTool" value="${t}" ${bot.tools?.includes(t) ? 'checked' : ''} />
            <span>${t}</span>
          </label>
        `
          )
          .join('')}
      </div>
    </div>
    <div class="field-group">
      <span class="field-label">Manage agent</span>
      <div class="inspector-actions-row">
        <button id="dupBotBtn" type="button" class="subtle-btn">Duplicate</button>
        <button id="delBotBtn" type="button" class="danger-btn">Delete agent</button>
      </div>
      <div id="inspectorErr" class="inline-error" hidden></div>
    </div>
  `;
  wireZoomSettings(container);

  renderSegmentedGroup(
    el('inspModeSeg'),
    [
      { value: 'auto', label: 'Auto' },
      { value: 'tier', label: 'Fixed tier' },
      { value: 'pinned', label: 'Pinned' },
    ],
    state.inspectorDraft.routingMode,
    (v) => {
      state.inspectorDraft.routingMode = v;
    }
  );

  renderSegmentedGroup(
    el('inspTierSeg'),
    [
      { value: 'fast', label: 'Fast' },
      { value: 'balanced', label: 'Balanced' },
      { value: 'frontier', label: 'Frontier' },
    ],
    state.inspectorDraft.preferredTier,
    (v) => {
      state.inspectorDraft.preferredTier = v;
    }
  );

  el('dupBotBtn').addEventListener('click', async () => {
    const res = await api(`/api/bots/${encodeURIComponent(bot.id)}/duplicate`, { method: 'POST' });
    state.data = res.state;
    setInspectorOpen(false);
    renderAll();
  });

  el('delBotBtn').addEventListener('click', async () => {
    const btn = el('delBotBtn');
    if (btn.dataset.armed !== '1') {
      btn.dataset.armed = '1';
      btn.textContent = 'Confirm delete?';
      setTimeout(() => {
        if (btn.dataset.armed === '1') {
          btn.dataset.armed = '';
          btn.textContent = 'Delete agent';
        }
      }, 3000);
      return;
    }
    try {
      const res = await api(`/api/bots/${encodeURIComponent(bot.id)}`, { method: 'DELETE' });
      state.data = res.state;
      setInspectorOpen(false);
      renderAll();
    } catch (err) {
      el('inspectorErr').textContent = err.message;
      el('inspectorErr').hidden = false;
    }
  });
}

function renderRouterLogs() {
  const logs = state.data?.routerLogs || [];
  const ls = state.data?.learningSummary;
  const list = el('routerLogList');
  if (!list) return;
  const topModels = (ls?.models || [])
    .slice(0, 4)
    .map((m) => `${m.modelId} [${m.taskType}]: ${Math.round(m.avgReward * 100)}% (${m.pulls})`)
    .join(' · ');
  const rlBanner = ls
    ? `<div class="rl-summary-bar">RL Bandit: ${ls.totalSignals || 0} reward signals · ${ls.lessonsCount || 0} project lessons${topModels ? ` — Top: ${escapeHtml(topModels)}` : ''}</div>`
    : '';
  if (!logs.length) {
    list.innerHTML = `${rlBanner}<div class="term-line-meta">No routing decisions recorded yet.</div>`;
    return;
  }
  list.innerHTML =
    rlBanner +
    logs
      .map(
        (l) => `
      <div class="router-log-row">
        <span style="color:var(--text-muted)">${escapeHtml(new Date(l.timestamp).toLocaleTimeString())}</span>
        <span style="color:var(--text-primary)">${escapeHtml(l.botName)}</span>
        <span style="color:var(--accent)">${escapeHtml(l.modelId)} (${escapeHtml(l.tier)})</span>
        <span style="color:var(--text-secondary)">${escapeHtml((l.reasons || []).join(', '))}${l.simulated ? ' [simulated]' : ''}</span>
      </div>
    `
      )
      .join('');
}

function renderAll() {
  renderSidebar();
  renderTopbar();
  renderMessages();
  if (state.inspectorOpen) renderInspector();
  renderRouterLogs();
}

function setInspectorOpen(open) {
  state.inspectorOpen = open;
  el('inspector').hidden = !open;
  el('toggleInspectorBtn').setAttribute('aria-expanded', String(open));
  el('toggleInspectorBtn').classList.toggle('active', open);
  if (open) renderInspector();
}

async function switchChannel(channelId) {
  const res = await api('/api/channels/active', { method: 'POST', body: JSON.stringify({ channelId }) });
  if (res.state) state.data = res.state;
  else state.data.activeChannelId = channelId;
  state.streamError = '';
  if (!state.streaming) {
    state.streamingChannelId = '';
    state.activeTriage = null;
    state.activePlan = null;
    state.debatePhaseBanner = '';
    state.handoffNotes = [];
    state.activeBotStream = null;
  }
  closeMobileDrawers();
  renderAll();
}

async function createConversation(projectId = null) {
  const res = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ name: 'New chat', projectId }),
  });
  state.data = res.state;
  state.streamError = '';
  if (!state.streaming) {
    state.streamingChannelId = '';
    state.activeTriage = null;
    state.activePlan = null;
    state.debatePhaseBanner = '';
    state.handoffNotes = [];
    state.activeBotStream = null;
  }
  closeMobileDrawers();
  renderAll();
  el('promptInput')?.focus();
}

async function loadFolderBrowser(dirPath) {
  const listEl = el('folderBrowserList');
  const curEl = el('folderBrowserCurrent');
  const upBtn = el('folderBrowserUpBtn');
  if (!listEl || !curEl) return;
  try {
    const res = await api(`/api/fs/dirs?path=${encodeURIComponent(dirPath || '')}`);
    curEl.textContent = res.current;
    if (upBtn) {
      upBtn.disabled = !res.parent;
      upBtn.dataset.parent = res.parent || '';
    }
    listEl.innerHTML = '';
    if (!res.dirs.length) {
      listEl.innerHTML = '<div style="padding:6px 8px;font-size:11.5px;color:var(--text-muted)">No subfolders inside this directory.</div>';
      return;
    }
    for (const d of res.dirs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'starter-row mono';
      btn.style.fontSize = '12px';
      btn.innerHTML = `<span class="truncate">📁 ${escapeHtml(d.name)}</span><span aria-hidden="true">→</span>`;
      btn.addEventListener('click', () => {
        el('projectPathInput').value = d.path;
        if (!el('projectNameInput').value.trim()) {
          el('projectNameInput').value = d.name;
        }
        loadFolderBrowser(d.path);
      });
      listEl.appendChild(btn);
    }
  } catch {
    listEl.innerHTML = '';
  }
}

function openProjectModal() {
  el('projectNameInput').value = '';
  el('projectPathInput').value = state.data.workspaceRoot || '';
  delete el('projectPathInput').dataset.manualEdit;
  delete el('projectPathInput').dataset.autoBase;
  el('projectCreateMissingCheck').checked = true;
  el('projectError').hidden = true;
  const list = el('recentProjectPathsList');
  if (list) {
    list.innerHTML = '';
    for (const dir of state.data.recentWorkspaces || []) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'starter-row mono';
      btn.style.fontSize = '12px';
      btn.innerHTML = `<span class="truncate">${escapeHtml(dir)}</span><span aria-hidden="true">↗</span>`;
      btn.addEventListener('click', () => {
        el('projectPathInput').value = dir;
        if (!el('projectNameInput').value.trim()) {
          const base = dir.split('/').filter(Boolean).pop() || '';
          el('projectNameInput').value = base;
        }
        loadFolderBrowser(dir);
      });
      list.appendChild(btn);
    }
  }
  loadFolderBrowser(state.data.workspaceRoot || '');
  el('projectModal').showModal();
  el('projectPathInput')?.focus();
}

async function resolveApproval(id, decision) {
  const target = state.pendingApprovals.find((a) => a.id === id);
  if (target) {
    target._resolving = true;
    renderMessages();
  }
  try {
    await api(`/api/approvals/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: JSON.stringify({ decision }),
    });
    state.pendingApprovals = state.pendingApprovals.filter((a) => a.id !== id);
    state.streamError = '';
  } catch (err) {
    if (target) target._resolving = false;
    state.streamError = `Approval failed to send (${err.message || 'network error'}). Please retry.`;
    appendTerminalLine(`Approval error: ${err.message || err}`, 'term-line-err');
  } finally {
    renderMessages();
  }
}

let streamBodyRenderScheduled = false;
let messagesRenderRaf = 0;
function scheduleMessagesRender() {
  if (messagesRenderRaf) return;
  messagesRenderRaf = requestAnimationFrame(() => {
    messagesRenderRaf = 0;
    renderMessages();
  });
}
function scheduleLiveStreamBodyUpdate() {
  if (streamBodyRenderScheduled) return;
  streamBodyRenderScheduled = true;
  const flush = () => {
    streamBodyRenderScheduled = false;
    const s = state.activeBotStream;
    if (!s || (state.streamingChannelId && state.streamingChannelId !== activeChannel()?.id)) return;
    const bodyEl = el('activeBotStreamBody');
    if (!bodyEl) {
      renderMessages();
      return;
    }
    const list = el('messageList');
    const nearBottom = list ? list.scrollHeight - list.scrollTop - list.clientHeight < 140 : true;
    bodyEl.innerHTML = s.content ? renderMarkdown(s.content) : '';
    if (list && nearBottom) list.scrollTop = list.scrollHeight;
  };
  setTimeout(() => requestAnimationFrame(flush), 50);
}

function showCompletionToast(title, detail = '') {
  let stack = el('toastStack');
  if (!stack) {
    stack = document.createElement('div');
    stack.id = 'toastStack';
    stack.className = 'toast-stack';
    document.body.appendChild(stack);
  }
  const toast = document.createElement('div');
  toast.className = 'completion-toast';
  toast.setAttribute('role', 'status');
  toast.innerHTML = `
    <span class="completion-toast-icon" aria-hidden="true">
      <svg class="check-draw-svg" width="16" height="16" viewBox="0 0 24 24" fill="none">
        <circle class="check-draw-circle" cx="12" cy="12" r="9.5" stroke="#7fb069" stroke-width="2"/>
        <path class="check-draw-tick" d="M8 12.5l2.8 2.8L16.5 9.5" stroke="#7fb069" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
    </span>
    <span class="completion-toast-body">
      <strong>${escapeHtml(title)}</strong>
      ${detail ? `<small class="mono">${escapeHtml(detail)}</small>` : ''}
    </span>
  `;
  const removeToast = () => {
    toast.classList.add('toast-leaving');
    setTimeout(() => toast.remove(), 140);
  };
  toast.addEventListener('click', removeToast);
  stack.appendChild(toast);
  while (stack.children.length > 4) {
    stack.firstElementChild?.remove();
  }
  setTimeout(removeToast, 4000);

  if (document.hidden && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    try {
      new Notification(title, { body: detail || 'Response completed.' });
    } catch {
      // ignore notification errors
    }
  }
}

async function sendPrompt(prompt, attachments = []) {
  const cleanPrompt = String(prompt || '').trim();
  const outgoingAttachments = attachments?.length ? attachments : state.chatMedia ? [state.chatMedia] : [];
  if ((!cleanPrompt && !outgoingAttachments.length) || state.streaming) return;
  const ch = activeChannel();
  if (!ch) return;
  if (/^\/simulate(?:\s+|$)/i.test(cleanPrompt)) {
    const simTask = cleanPrompt.replace(/^\/simulate\s*/i, '').trim();
    if (!simTask) {
      if (el('promptInput')) {
        el('promptInput').value = '/simulate ';
        el('promptInput').focus();
      }
      return;
    }
    el('sendBtn').disabled = true;
    el('sendBtn').textContent = 'Simulating…';
    try {
      const res = await api('/api/simulate', {
        method: 'POST',
        body: JSON.stringify({ channelId: ch.id, prompt: simTask }),
      });
      if (res.simulation) {
        state.pendingSimulations.push(res.simulation);
        renderMessages();
      }
    } catch (err) {
      state.streamError = err.message || 'Simulation failed.';
      renderMessages();
    } finally {
      el('sendBtn').disabled = false;
      el('sendBtn').textContent = 'Send';
    }
    return;
  }
  const reqStartedAt = Date.now();
  const savedChatMedia = state.chatMedia;
  let sawDone = false;
  let wasAborted = false;

  state.chatMedia = null;
  if (el('chatMediaInput')) el('chatMediaInput').value = '';
  if (el('chatMediaPill')) el('chatMediaPill').hidden = true;

  const routeVal = state.routeOverride;
  let overrideMode;
  let overrideModel;
  if (routeVal.startsWith('model:')) {
    overrideMode = 'pinned';
    overrideModel = routeVal.slice(6);
  } else if (routeVal !== 'auto') {
    overrideMode = routeVal;
  }

  state.streaming = true;
  state.streamingChannelId = ch.id;
  state.streamError = '';
  state.activeTriage = null;
  state.debatePhaseBanner = '';
  state.handoffNotes = [];
  state.abortController = new AbortController();
  el('sendBtn').disabled = true;
  el('sendBtn').textContent = 'Sending…';
  el('stopBtn').hidden = false;
  if (state.liveElapsedTimer) clearInterval(state.liveElapsedTimer);
  state.lastStreamEventAt = Date.now();

  // Optimistic UI: render the user's message immediately before network round-trip
  if (state.data?.threads) {
    if (!state.data.threads[ch.id]) state.data.threads[ch.id] = { messages: [], summary: '', stats: {} };
    state.data.threads[ch.id].messages = [
      ...(state.data.threads[ch.id].messages || []).filter((m) => !m._optimistic),
      {
        id: `opt-${Date.now()}`,
        _optimistic: true,
        role: 'user',
        content: cleanPrompt || (outgoingAttachments.length ? `[Attached ${outgoingAttachments[0].name || 'file'}]` : ''),
        attachmentsMeta: outgoingAttachments.map((a) => ({ name: a.name || 'attachment', mimeType: a.mimeType || '' })),
      },
    ];
    renderMessages();
  }
  state.liveElapsedTimer = setInterval(() => {
    const badge = el('liveElapsedBadge');
    if (badge && state.activeBotStream?.statusStartedAt) {
      const sec = Math.max(0, Math.floor((Date.now() - state.activeBotStream.statusStartedAt) / 1000));
      badge.textContent = `(${sec}s)`;
    }
    if (
      state.streaming &&
      !state.pendingApprovals.length &&
      Date.now() - (state.lastStreamEventAt || Date.now()) > 35_000
    ) {
      state.streamError = 'Connection to Kestrel backend stalled (>35s without heartbeat). Stopped waiting — click Send or retry.';
      state.abortController?.abort();
    }
  }, 1000);

  try {
    const res = await fetch('/api/chat/stream', {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        channelId: ch.id,
        prompt: cleanPrompt,
        attachments: outgoingAttachments,
        mode: ch.kind === 'room' || ch.kind === 'chat' ? state.roomMode : 'direct',
        overrideMode,
        overrideModel,
        ...(state.data?.webEdition && state.webByok?.apiKey ? { byok: state.webByok } : {}),
      }),
      signal: state.abortController.signal,
    });

    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson.error || `Request failed (${res.status})`);
    }

    await readSseResponse(res, (event, payload) => {
      state.lastStreamEventAt = Date.now();
      if (event === 'ping') return;
      if (event === 'user_message') {
        state.data.threads[ch.id].messages = [
          ...(state.data.threads[ch.id].messages || []).filter((m) => !m._optimistic),
          payload.message,
        ];
        if (ch.kind === 'chat' && /^new (chat|conversation)$/i.test(String(ch.name || '').trim()) && payload.message?.content) {
          const snip = String(payload.message.content).replace(/\s+/g, ' ').trim();
          ch.name = snip.length > 46 ? `${snip.slice(0, 45).trimEnd()}…` : snip;
          renderSidebar();
          renderTopbar();
        }
        renderMessages();
      } else if (event === 'capability_triage') {
        state.activeTriage = payload;
        renderMessages();
      } else if (event === 'debate_phase') {
        state.debatePhaseBanner = payload.title || '';
        scheduleMessagesRender();
      } else if (event === 'plan_update') {
        state.activePlan = { goal: payload.goal, steps: payload.steps || [] };
        scheduleMessagesRender();
      } else if (event === 'handoff') {
        state.handoffNotes.push({
          from: payload.fromBot?.handle || 'agent',
          to: payload.toBot?.handle || 'agent',
          task: payload.task || '',
        });
        scheduleMessagesRender();
      } else if (event === 'bot_start') {
        state.activeBotStream = {
          bot: payload.bot,
          route: payload.route,
          content: '',
          statusText: `Starting ${payload.route?.model?.id || 'model'}…`,
          statusStartedAt: Date.now(),
          failovers: [],
          tools: [],
        };
        scheduleMessagesRender();
      } else if (event === 'bot_status') {
        if (state.activeBotStream && payload.botId === state.activeBotStream.bot?.id) {
          state.activeBotStream.statusText = payload.status || '';
          state.activeBotStream.statusStartedAt = Date.now();
          if (payload.model) state.activeBotStream.route = { ...state.activeBotStream.route, model: payload.model };
          scheduleMessagesRender();
        }
      } else if (event === 'route_failover') {
        if (state.activeBotStream && payload.toModel) {
          state.activeBotStream.route = { ...state.activeBotStream.route, model: payload.toModel };
          if (state.activeBotStream.content && state.activeBotStream.content.length < 300) {
            state.activeBotStream.content = '';
          }
          state.activeBotStream.failovers = [
            ...(state.activeBotStream.failovers || []),
            `${payload.fromModel?.id} (${payload.reason}) → ${payload.toModel?.id}`,
          ].slice(-4);
          scheduleMessagesRender();
        }
        appendTerminalLine(`Failover: ${payload.fromModel?.id} (${payload.reason}) -> ${payload.toModel?.id}`, 'term-line-meta');
      } else if (event === 'token') {
        if (state.activeBotStream) {
          state.activeBotStream.content += payload.delta;
          scheduleLiveStreamBodyUpdate();
        }
      } else if (event === 'approval_request') {
        state.pendingApprovals.push(payload);
        renderMessages();
      } else if (event === 'tool_start') {
        if (state.activeBotStream) {
          state.activeBotStream.tools.push({
            id: payload.toolCall.id,
            name: payload.toolCall.name,
            args: payload.toolCall.args,
            status: 'running',
          });
          scheduleMessagesRender();
        }
        appendTerminalLine(`[${payload.botId}] $ ${payload.toolCall.name} ${JSON.stringify(payload.toolCall.args)}`, 'term-line-cmd');
      } else if (event === 'tool_result') {
        if (state.activeBotStream?.tools?.length) {
          const match = state.activeBotStream.tools.find((t) =>
            t.id && payload.toolCall?.id ? t.id === payload.toolCall.id : t.name === payload.toolCall?.name && t.status === 'running'
          );
          if (match) match.status = payload.status || 'ok';
          scheduleMessagesRender();
        }
      } else if (event === 'shell_output') {
        appendTerminalLine(payload.chunk.replace(/\n$/, ''), payload.stream === 'stderr' ? 'term-line-err' : '');
      } else if (event === 'bot_done') {
        state.activeBotStream = null;
        state.activePlan = null;
        state.activeTriage = null;
        state.debatePhaseBanner = '';
        state.data.threads[ch.id].messages.push(payload.message);
        renderMessages();
      } else if (event === 'mindmap_updated') {
        if (el('toolsModal')?.open && toolsModalMode === 'map') {
          openToolsModal('map', false);
        }
      } else if (event === 'done') {
        sawDone = true;
        state.data = payload.state;
        state.activePlan = null;
        state.activeTriage = null;
        state.debatePhaseBanner = '';
        state.handoffNotes = [];
        renderAll();
        const elapsedSec = Math.max(0.1, (Date.now() - reqStartedAt) / 1000).toFixed(1);
        showCompletionToast('Request completed', `${ch.name || 'Chat'} · ${elapsedSec}s`);
      } else if (event === 'error') {
        state.streamError = payload.message || 'Model request failed.';
        appendTerminalLine(`Error: ${payload.message}`, 'term-line-err');
        renderMessages();
      }
    });
  } catch (err) {
    if (err.name === 'AbortError') {
      wasAborted = true;
    } else {
      state.streamError = err.message || 'Stream error.';
      appendTerminalLine(`Stream error: ${err.message}`, 'term-line-err');
    }
  } finally {
    if (state.liveElapsedTimer) {
      clearInterval(state.liveElapsedTimer);
      state.liveElapsedTimer = null;
    }
    if (state.data?.threads?.[ch.id]?.messages) {
      state.data.threads[ch.id].messages = state.data.threads[ch.id].messages.filter((m) => !m._optimistic);
    }
    if (!sawDone) {
      if (!wasAborted && !state.streamError) {
        state.streamError = 'Stream ended before completion. Synced latest state — your draft was restored.';
      }
      if (state.streamError && !wasAborted) {
        const ta = el('promptInput');
        if (ta && !ta.value.trim() && cleanPrompt) {
          ta.value = cleanPrompt;
        }
        if (savedChatMedia && !state.chatMedia) {
          state.chatMedia = savedChatMedia;
          if (el('chatMediaLabel')) el('chatMediaLabel').textContent = savedChatMedia.name || 'attachment';
          if (el('chatMediaPill')) el('chatMediaPill').hidden = false;
        }
      }
      if (!wasAborted) {
        await refreshState().catch(() => {});
      }
    }
    state.streaming = false;
    state.activeBotStream = null;
    state.activePlan = null;
    state.activeTriage = null;
    state.debatePhaseBanner = '';
    state.handoffNotes = [];
    state.pendingApprovals = [];
    el('sendBtn').disabled = false;
    el('sendBtn').textContent = 'Send';
    el('stopBtn').hidden = true;
    renderAll();
  }
}

async function runTerminalCommand(command) {
  const trimmed = command.trim();
  if (!trimmed) return;
  state.termHistory.unshift(trimmed);
  state.termHistoryIdx = -1;

  appendTerminalLine(`$ ${trimmed}`, 'term-line-cmd');

  const res = await fetch('/api/terminal/exec', {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ command: trimmed }),
  });

  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    const json = await res.json();
    if (!res.ok) {
      appendTerminalLine(json.error || 'Command failed', 'term-line-err');
    } else if (json.cwd) {
      state.data.terminalCwd = json.cwd;
      el('terminalCwdLabel').textContent = json.cwd;
    }
    return;
  }

  await readSseResponse(res, (event, payload) => {
    if (event === 'data') {
      appendTerminalLine(payload.chunk.replace(/\n$/, ''), payload.stream === 'stderr' ? 'term-line-err' : '');
    } else if (event === 'exit') {
      if (payload.cwd) {
        state.data.terminalCwd = payload.cwd;
        el('terminalCwdLabel').textContent = payload.cwd;
      }
      appendTerminalLine(`[exit ${payload.exitCode} in ${payload.durationMs}ms]`, 'term-line-meta');
    }
  });
}

function openKeysModal() {
  const list = el('keysList');
  const providers = state.data.providers || {};
  const meta = state.data.providerMeta || {};
  const statusEl = el('smartKeyStatus');
  const smartInput = el('smartKeyInput');
  const addBtn = el('smartKeyAddBtn');
  const localBtn = el('detectLocalBtn');

  const setSmartStatus = (ok, msg) => {
    if (!statusEl) return;
    if (!msg) {
      statusEl.hidden = true;
      return;
    }
    statusEl.textContent = msg;
    statusEl.style.color = ok ? 'var(--ok)' : 'var(--danger)';
    statusEl.hidden = false;
  };

  if (addBtn && !addBtn.dataset.wired) {
    addBtn.dataset.wired = '1';
    addBtn.addEventListener('click', async () => {
      const val = smartInput?.value.trim() || '';
      if (!val) {
        setSmartStatus(false, 'Paste an API key first.');
        return;
      }
      addBtn.disabled = true;
      addBtn.textContent = 'Verifying…';
      setSmartStatus(true, '');
      try {
        if (state.data?.webEdition) {
          const prov = val.startsWith('gsk_')
            ? 'groq'
            : val.startsWith('sk-or-')
              ? 'openrouter'
              : val.startsWith('AIza')
                ? 'gemini'
                : 'openai';
          state.webByok = { providerId: prov, apiKey: val };
          try {
            sessionStorage.setItem('kestryn.webByok', JSON.stringify(state.webByok));
          } catch {}
          if (smartInput) smartInput.value = '';
          setSmartStatus(true, `Saved ${prov} key for this browser session.`);
          renderTopbar();
          openKeysModal();
          return;
        }
        const res = await api('/api/keys/detect', {
          method: 'POST',
          body: JSON.stringify({ apiKey: val }),
        });
        state.data = res.state;
        state.verifyStatus[res.providerId] = { ok: true, message: res.message };
        if (smartInput) smartInput.value = '';
        setSmartStatus(true, `Added ${res.providerName}: ${res.message}`);
        renderAll();
        openKeysModal();
      } catch (err) {
        setSmartStatus(false, err.message);
      } finally {
        addBtn.disabled = false;
        addBtn.textContent = 'Verify & Add';
      }
    });
  }

  if (localBtn && !localBtn.dataset.wired) {
    localBtn.dataset.wired = '1';
    localBtn.hidden = Boolean(state.data?.webEdition);
    localBtn.addEventListener('click', async () => {
      localBtn.disabled = true;
      localBtn.textContent = 'Scanning…';
      setSmartStatus(true, '');
      try {
        const res = await api('/api/keys/local', { method: 'POST', body: '{}' });
        state.data = res.state;
        state.verifyStatus.ollama = { ok: true, message: res.message };
        setSmartStatus(true, res.message);
        renderAll();
        openKeysModal();
      } catch (err) {
        setSmartStatus(false, err.message);
      } finally {
        localBtn.disabled = false;
        localBtn.textContent = '+ Local';
      }
    });
  }

  list.innerHTML = '';
  const catalog = state.data.catalog || [];
  const activeIds = Object.keys(meta).filter((id) => {
    const st = providers[id];
    const hasLocalModels = (id === 'ollama' || id === 'unsloth') && catalog.some((m) => m.provider === id);
    return st?.configured || hasLocalModels;
  });

  if (!activeIds.length) {
    list.innerHTML = '<p class="modal-desc">No providers connected yet. Paste any API key above or click <strong>+ Local</strong> to import local models.</p>';
  }

  for (const id of activeIds) {
    const info = meta[id];
    const status = providers[id] || { configured: false, source: 'none', masked: '' };
    const verifyMsg = state.verifyStatus[id];
    const importedModels = catalog.filter((m) => m.provider === id && (id === 'ollama' || id === 'unsloth' || id === 'openrouter' || id === 'groq'));
    const modelPreview =
      (id === 'ollama' || id === 'unsloth') && importedModels.length
        ? `<div class="cap-pills" style="margin-top:6px">${importedModels.slice(0, 6).map((m) => `<span class="cap-pill mono">${escapeHtml(m.rawId || m.id)}</span>`).join('')}</div>`
        : '';

    const row = document.createElement('div');
    row.className = 'key-row';
    row.innerHTML = `
      <div class="key-row-head">
        <span>${escapeHtml(info.name)}</span>
        <span class="mono" style="font-size:11.5px;color:var(--ok)">
          ${status.configured ? `${escapeHtml(status.masked || 'connected')} (${escapeHtml(status.source)})` : `${importedModels.length} local models`}
        </span>
      </div>
      <div class="key-row-controls" style="justify-content:flex-end">
        <button type="button" class="subtle-btn test-key-btn" data-provider="${id}">Test</button>
        <button type="button" class="danger-btn rm-key-btn" data-provider="${id}">Remove</button>
      </div>
      ${modelPreview}
      ${verifyMsg ? `<div class="mono" style="font-size:11.5px;color:${verifyMsg.ok ? 'var(--ok)' : 'var(--danger)'}">${escapeHtml(verifyMsg.message)}</div>` : ''}
    `;
    list.appendChild(row);
  }

  list.querySelectorAll('.test-key-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const prov = btn.dataset.provider;
      btn.disabled = true;
      btn.textContent = 'Testing…';
      try {
        const res = await api(`/api/providers/${encodeURIComponent(prov)}/verify`, { method: 'POST' });
        state.data = res.state;
        state.verifyStatus[prov] = { ok: res.ok, message: res.message };
        renderAll();
        openKeysModal();
      } finally {
        btn.disabled = false;
        btn.textContent = 'Test';
      }
    });
  });

  list.querySelectorAll('.rm-key-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const prov = btn.dataset.provider;
      const res = await api('/api/keys', { method: 'POST', body: JSON.stringify({ providerId: prov, apiKey: '' }) });
      state.data = res.state;
      delete state.verifyStatus[prov];
      renderSidebar();
      openKeysModal();
    });
  });

  if (!el('keysModal').open) el('keysModal').showModal();
}

function renderPluginsList() {
  const list = el('pluginsList');
  if (!list) return;
  const plugins = state.data?.plugins || [];
  if (!plugins.length) {
    list.innerHTML = '<p class="modal-desc">No plugins installed yet. Add a GitHub .git repo or markdown spec above.</p>';
    return;
  }
  list.innerHTML = plugins
    .map(
      (p) => `
      <div class="preset-row">
        <div class="preset-info">
          <div class="preset-title">${escapeHtml(p.name)} ${
            p.pluginType === 'behavior' || !p.botHandle
              ? '<span class="mono" style="font-size:11px;color:var(--ok)">behavior / rules</span>'
              : `<span class="mono" style="font-size:11px;color:var(--accent)">@${escapeHtml(p.botHandle || p.botId)}</span>`
          } · <span style="font-size:11.5px;color:var(--text-muted)">${escapeHtml(p.domain)}</span></div>
          <div class="preset-desc">${escapeHtml(p.behaviorRules || p.summary || p.sourceLabel)}</div>
          <div class="cap-pills">${(p.capabilities || []).slice(0, 6).map((c) => `<span class="cap-pill mono">${escapeHtml(c)}</span>`).join('')}</div>
        </div>
        <button type="button" class="danger-btn remove-plugin-btn" data-plugin-id="${escapeHtml(p.id)}">Remove</button>
      </div>
    `
    )
    .join('');

  list.querySelectorAll('.remove-plugin-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      btn.textContent = 'Removing…';
      try {
        const res = await api(`/api/plugins/${encodeURIComponent(btn.dataset.pluginId)}`, { method: 'DELETE' });
        state.data = res.state;
        renderAll();
        renderPluginsList();
      } catch (err) {
        el('pluginError').textContent = err.message;
        el('pluginError').hidden = false;
      }
    });
  });
}

function openPluginsModal() {
  el('pluginError').hidden = true;
  if (el('pluginMediaPill')) el('pluginMediaPill').hidden = !state.pluginMedia;
  renderPluginsList();
  if (!el('pluginsModal').open) el('pluginsModal').showModal();
}

function renderCreateBotBody() {
  const fields = el('createModalFields');
  const footer = el('createModalFooter');

  if (state.botTab === 'generate') {
    footer.hidden = false;
    el('createSubmitBtn').textContent = 'Generate agent';
    fields.innerHTML = `
      <div class="field-group">
        <label for="genBotBrief">Describe the specialist you need</label>
        <textarea id="genBotBrief" class="textarea-control" rows="3" required placeholder="Strict Rust performance reviewer that audits allocations and benchmarks…"></textarea>
      </div>
      <p class="modal-desc">Automatically configures role, least-privilege workspace tools, routing tier, and verification rules.</p>
    `;
  } else if (state.botTab === 'presets') {
    footer.hidden = true;
    const presets = state.data.presets || [];
    fields.innerHTML = `
      <div class="preset-list">
        ${presets
          .map(
            (p) => `
          <div class="preset-row">
            <div class="preset-info">
              <div class="preset-title">${escapeHtml(p.name)} <span class="mono" style="font-size:11px;color:var(--text-muted)">(${escapeHtml(p.preferredTier)})</span></div>
              <div class="preset-desc">${escapeHtml(p.description)}</div>
            </div>
            <button type="button" class="subtle-btn install-preset-btn" data-preset="${escapeHtml(p.id)}">Add</button>
          </div>
        `
          )
          .join('')}
      </div>
    `;
    fields.querySelectorAll('.install-preset-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = 'Adding…';
        const res = await api('/api/bots/preset', {
          method: 'POST',
          body: JSON.stringify({ presetId: btn.dataset.preset }),
        });
        state.data = res.state;
        el('createModal').close();
        renderAll();
      });
    });
  } else {
    footer.hidden = false;
    el('createSubmitBtn').textContent = 'Create agent';
    fields.innerHTML = `
      <div class="field-group">
        <label for="newBotName">Name</label>
        <input id="newBotName" class="input-control" required placeholder="Reviewer…" autocomplete="off" />
      </div>
      <div class="field-group">
        <label for="newBotRole">Role</label>
        <input id="newBotRole" class="input-control" placeholder="Security and code review…" autocomplete="off" />
      </div>
      <div class="field-group">
        <span class="field-label">Default tier</span>
        <div id="newBotTierSeg" class="segmented-row" role="group" aria-label="Default tier"></div>
      </div>
      <div class="field-group">
        <label for="newBotPrompt">System instructions</label>
        <textarea id="newBotPrompt" class="textarea-control" rows="3" placeholder="Focus areas and verification rules…"></textarea>
      </div>
    `;
    renderSegmentedGroup(
      el('newBotTierSeg'),
      [
        { value: 'fast', label: 'Fast' },
        { value: 'balanced', label: 'Balanced' },
        { value: 'frontier', label: 'Frontier' },
      ],
      state.newBotTier,
      (v) => {
        state.newBotTier = v;
      }
    );
  }
}

function openCreateModal(mode) {
  state.createMode = mode;
  state.newBotTier = 'balanced';
  const tabs = el('createModeTabs');
  const fields = el('createModalFields');
  const footer = el('createModalFooter');

  if (mode === 'bot') {
    el('createModalTitle').textContent = 'Add agent';
    tabs.hidden = false;
    renderSegmentedGroup(
      tabs,
      [
        { value: 'generate', label: 'Auto-generate' },
        { value: 'presets', label: 'Presets' },
        { value: 'custom', label: 'Custom' },
      ],
      state.botTab,
      (tab) => {
        state.botTab = tab;
        renderCreateBotBody();
      }
    );
    renderCreateBotBody();
  } else {
    el('createModalTitle').textContent = 'New multi-agent room';
    tabs.hidden = true;
    footer.hidden = false;
    el('createSubmitBtn').textContent = 'Create room';
    fields.innerHTML = `
      <div class="field-group">
        <label for="newRoomName">Room name</label>
        <input id="newRoomName" class="input-control" required placeholder="backend-launch…" autocomplete="off" />
      </div>
      <div class="field-group">
        <span class="field-label">Members</span>
        <div class="checkbox-grid">
          ${(state.data.bots || [])
            .map(
              (b) => `
            <label class="check-pill">
              <input type="checkbox" name="roomBot" value="${escapeHtml(b.id)}" checked />
              <span>${escapeHtml(b.name)}</span>
            </label>
          `
            )
            .join('')}
        </div>
      </div>
    `;
  }
  el('createModal').showModal();
}

function openWorkspaceModal() {
  el('workspaceDirInput').value = state.data.workspaceRoot || '';
  el('workspaceError').hidden = true;
  const list = el('recentWorkspacesList');
  list.innerHTML = '';
  for (const dir of state.data.recentWorkspaces || []) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'starter-row mono';
    btn.style.fontSize = '12px';
    btn.innerHTML = `<span class="truncate">${escapeHtml(dir)}</span><span aria-hidden="true">↗</span>`;
    btn.addEventListener('click', () => {
      el('workspaceDirInput').value = dir;
    });
    list.appendChild(btn);
  }
  el('workspaceModal').showModal();
}

function closeMobileDrawers() {
  el('app').classList.remove('sidebar-open');
  el('mobileBackdrop').hidden = true;
}

let toolsModalMode = 'map';
function renderMindMapVisual(m) {
  if (!m || m.isHomeDir || !m.nodeCount) {
    return `<div style="padding:12px;color:var(--text-muted);font-size:13px;line-height:1.5">${escapeHtml(
      m?.summaryText || 'No project files indexed yet. Open or create a Project folder in the sidebar.'
    )}</div>`;
  }
  const groups = (m.groups || []).slice(0, 8);
  const rowStep = 44;
  const totalRows = Math.max(
    1,
    groups.reduce((acc, g) => acc + Math.max(1, Math.min(3, (g.files || []).length)), 0)
  );
  const svgH = Math.max(260, totalRows * rowStep + 40);
  const svgW = 860;
  const rootX = 20;
  const rootY = Math.round(svgH / 2) - 20;
  const grpX = 250;
  const fileX = 520;

  let cursorY = 24;
  const paths = [];
  const nodesSvg = [];
  nodesSvg.push(
    `<rect x="${rootX}" y="${rootY}" width="170" height="40" rx="6" fill="#1e2430" stroke="#7ba6c9" stroke-width="1.5"/>` +
      `<text x="${rootX + 85}" y="${rootY + 24}" text-anchor="middle" fill="#e2e8f0" font-size="12" font-weight="600">${escapeHtml(
        (m.projectName || 'Project').slice(0, 22)
      )}</text>`
  );

  for (const grp of groups) {
    const files = (grp.files || []).slice(0, 3);
    const span = Math.max(1, files.length) * rowStep;
    const grpY = cursorY + Math.round(span / 2) - 18;
    const rMidX = rootX + 170;
    const rMidY = rootY + 20;
    const gInX = grpX;
    const gInY = grpY + 18;
    paths.push(
      `<path d="M ${rMidX} ${rMidY} C ${(rMidX + gInX) / 2} ${rMidY}, ${(rMidX + gInX) / 2} ${gInY}, ${gInX} ${gInY}" fill="none" stroke="#475569" stroke-width="1.3"/>`
    );
    nodesSvg.push(
      `<rect x="${grpX}" y="${grpY}" width="210" height="36" rx="5" fill="#181c24" stroke="#475569" stroke-width="1.2"/>` +
        `<text x="${grpX + 105}" y="${grpY + 22}" text-anchor="middle" fill="#cbd5e1" font-size="11.5">${escapeHtml(
          `${grp.name.slice(0, 24)} (${grp.count})`
        )}</text>`
    );

    files.forEach((f, idx) => {
      const fy = cursorY + idx * rowStep + 4;
      const gOutX = grpX + 210;
      const fInY = fy + 15;
      paths.push(
        `<path d="M ${gOutX} ${gInY} C ${(gOutX + fileX) / 2} ${gInY}, ${(gOutX + fileX) / 2} ${fInY}, ${fileX} ${fInY}" fill="none" stroke="#334155" stroke-width="1.1"/>`
      );
      const label = f.exports?.length ? `${f.name} [${f.exports[0]}]` : f.name;
      nodesSvg.push(
        `<rect x="${fileX}" y="${fy}" width="315" height="30" rx="4" fill="#12151c" stroke="#334155" stroke-width="1"/>` +
          `<text x="${fileX + 10}" y="${fy + 19}" fill="#94a3b8" font-size="11" font-family="monospace">${escapeHtml(
            label.slice(0, 42)
          )}</text>`
      );
    });
    cursorY += span;
  }

  return `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;font-size:12px;color:var(--text-muted)">
      <span class="mono">${escapeHtml(m.root)}</span>
      <span>${m.nodeCount} files · ${m.edgeCount} links · updated ${escapeHtml(new Date(m.updatedAt).toLocaleTimeString())}</span>
    </div>
    <div style="overflow:auto;border:1px solid var(--border);border-radius:8px;background:#0d1017;padding:8px">
      <svg viewBox="0 0 ${svgW} ${svgH}" width="100%" style="min-width:680px;height:auto;display:block">
        ${paths.join('')}
        ${nodesSvg.join('')}
      </svg>
    </div>
    <details style="margin-top:10px">
      <summary style="cursor:pointer;font-size:12px;color:var(--text-muted)">Mermaid & Text Summary</summary>
      <pre class="mono" style="margin-top:8px;font-size:11.5px;white-space:pre-wrap;color:var(--text-secondary)">${escapeHtml(
        `${m.summaryText}\n\n--- Mermaid ---\n${m.mermaid}`
      )}</pre>
    </details>
  `;
}

async function openToolsModal(mode, forceRebuild = false) {
  toolsModalMode = mode;
  el('toolsModalTitle').textContent = mode === 'map' ? 'Project Architecture Mind Map' : 'Git Status & Diff';
  el('toolsModalBody').textContent = 'Loading…';
  if (!el('toolsModal').open) el('toolsModal').showModal();
  try {
    if (mode === 'map') {
      const res = forceRebuild
        ? await api('/api/mindmap/rebuild', { method: 'POST', body: '{}' })
        : await api('/api/mindmap');
      el('toolsModalBody').innerHTML = renderMindMapVisual(res.mindmap);
    } else {
      const [st, df] = await Promise.all([api('/api/git/status'), api('/api/git/diff')]);
      el('toolsModalBody').innerHTML = `<pre class="tool-args" style="margin:0;white-space:pre-wrap">${escapeHtml(
        `${st.output || '(clean)'}\n\n${df.diff || '(no unstaged diff)'}`
      )}</pre>`;
    }
  } catch (err) {
    el('toolsModalBody').textContent = `Error: ${err.message}`;
  }
}

function toggleTerminal() {
  const drawer = el('terminalDrawer');
  const btn = el('toggleTerminalBtn');
  drawer.classList.toggle('collapsed');
  const isOpen = !drawer.classList.contains('collapsed');
  btn.classList.toggle('active', isOpen);
  if (isOpen) el('terminalInput')?.focus();
}

function wireEvents() {
  el('routeMenuBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    if (el('routePopover').hidden) openRoutePopover();
    else closeRoutePopover(true);
  });

  el('routePopover').addEventListener('keydown', (e) => {
    const opts = [...el('routePopover').querySelectorAll('.popover-option')];
    const idx = opts.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      opts[(idx + 1) % opts.length]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      opts[(idx - 1 + opts.length) % opts.length]?.focus();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeRoutePopover(true);
    }
  });

  document.addEventListener('click', (e) => {
    if (!el('routePopover').contains(e.target) && e.target !== el('routeMenuBtn')) {
      closeRoutePopover();
    }
  });

  el('composerForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const ta = el('promptInput');
    const text = ta.value.trim();
    if (!text && !state.chatMedia) return;
    ta.value = '';
    ta.style.height = 'auto';
    sendPrompt(text);
  });

  el('stopBtn').addEventListener('click', () => {
    state.abortController?.abort();
  });

  el('promptInput').addEventListener('keydown', (e) => {
    const slashEl = el('slashMenu');
    if (slashEl && !slashEl.hidden) {
      if (e.key === 'Escape') {
        slashEl.hidden = true;
        return;
      }
      if (e.key === 'Tab') {
        const first = slashEl.querySelector('.popover-option');
        if (first) {
          e.preventDefault();
          el('promptInput').value = `${first.dataset.cmd} `;
          slashEl.hidden = true;
          return;
        }
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (slashEl) slashEl.hidden = true;
      el('composerForm').requestSubmit();
    }
  });

  const SLASH_COMMANDS = [
    { cmd: '/temp', desc: 'Spawn a temporary one-off agent (auto-deletes when done)' },
    { cmd: '/pr', desc: 'Run tests, summarize diff, and open a GitHub PR' },
    { cmd: '/simulate', desc: 'Test solution in an isolated sandbox with 1-click Apply' },
    { cmd: '/init', desc: 'Generate KESTREL.md project memory' },
    { cmd: '/plan', desc: 'Read-only planning mode for next task' },
    { cmd: '/review', desc: 'Review git diff for bugs & security' },
    { cmd: '/graph', desc: 'Show & rebuild project architecture mind map' },
    { cmd: '/permissions', desc: 'Set ask | auto_edit | plan_only' },
    { cmd: '/effort', desc: 'Set reasoning effort: low | medium | high' },
    { cmd: '/budget', desc: 'Set daily USD spend guardrail' },
    { cmd: '/mcp', desc: 'List configured MCP servers' },
    { cmd: '/trust', desc: 'Trust workspace .kestrel/.claude hooks & MCP' },
    { cmd: '/craft-transitions', desc: 'Apply the 10 high-craft UI transitions to this project' },
    { cmd: '/undo', desc: 'Undo last workspace file edit' },
    { cmd: '/rewind', desc: 'Rewind turn & file edits to checkpoint' },
    { cmd: '/compact', desc: 'Summarize older conversation turns' },
    { cmd: '/cost', desc: 'Show thread token & cost usage' },
    { cmd: '/clear', desc: 'Clear current conversation' },
  ];

  let paletteSelectedIdx = 0;
  let paletteItems = [];

  function buildPaletteItems(rawQuery = '') {
    const q = String(rawQuery || '').trim().toLowerCase();
    const d = state.data;
    const items = [];
    const push = (item) => {
      if (!q || item.search.includes(q)) items.push(item);
    };

    const actions = [
      { label: 'New conversation', meta: 'Action', run: () => el('newChatBtn')?.click() },
      { label: 'Git status & diff', meta: 'Action', run: () => el('openGitDiffBtn')?.click() },
      { label: 'Toggle Terminal', meta: 'Ctrl+J', run: () => el('toggleTerminalBtn')?.click() },
      { label: 'API Providers & Keys', meta: 'Settings', run: () => el('openKeysBtn')?.click() },
      { label: 'Plugins & Importer', meta: 'Settings', run: () => el('openPluginsBtn')?.click() },
      { label: 'Architecture Map', meta: '/graph', run: () => el('openMindMapBtn')?.click() },
      { label: 'Compact context', meta: '/compact', run: () => el('compactBtn')?.click() },
      { label: 'Account & 2FA', meta: 'Settings', run: () => el('openAccountBtn')?.click() },
    ];
    for (const a of actions) {
      push({ label: a.label, meta: a.meta, search: `${a.label} ${a.meta}`.toLowerCase(), run: a.run });
    }
    for (const c of SLASH_COMMANDS) {
      push({
        label: c.cmd,
        meta: c.desc,
        search: `${c.cmd} ${c.desc}`.toLowerCase(),
        run: () => {
          const inp = el('promptInput');
          if (inp) {
            inp.value = `${c.cmd} `;
            inp.focus();
          }
        },
      });
    }
    for (const ch of d?.channels || []) {
      const kindLabel = ch.kind === 'room' ? 'Room' : ch.kind === 'dm' ? 'Agent' : ch.kind === 'importer' ? 'Importer' : 'Chat';
      push({
        label: ch.name || ch.id,
        meta: kindLabel,
        search: `${ch.name || ''} ${kindLabel}`.toLowerCase(),
        run: () => switchChannel(ch.id),
      });
      if (q.length >= 2) {
        const msgs = d.threads?.[ch.id]?.messages || [];
        for (let i = msgs.length - 1; i >= 0; i -= 1) {
          const txt = String(msgs[i]?.content || '');
          const idx = txt.toLowerCase().indexOf(q);
          if (idx !== -1) {
            const start = Math.max(0, idx - 24);
            const snip = `${start > 0 ? '…' : ''}${txt.slice(start, start + 88).replace(/\s+/g, ' ')}`;
            items.push({
              label: snip,
              meta: `Match in ${ch.name || 'Chat'}`,
              search: q,
              run: () => switchChannel(ch.id),
            });
            break;
          }
        }
      }
    }
    return items.slice(0, 24);
  }

  function renderCommandPalette() {
    const resEl = el('paletteResults');
    const inp = el('paletteSearchInput');
    if (!resEl || !inp) return;
    paletteItems = buildPaletteItems(inp.value);
    if (paletteSelectedIdx >= paletteItems.length) paletteSelectedIdx = 0;
    if (!paletteItems.length) {
      resEl.innerHTML = '<div style="padding:12px;color:var(--text-muted);font-size:13px">No matching chats, messages, or commands.</div>';
      return;
    }
    resEl.innerHTML = paletteItems
      .map(
        (it, idx) => `
          <button type="button" class="popover-option${idx === paletteSelectedIdx ? ' active' : ''}" data-pidx="${idx}" style="${
          idx === paletteSelectedIdx ? 'background:var(--surface-2);border-color:var(--border-strong)' : ''
        }">
            <span class="truncate">${escapeHtml(it.label)}</span>
            <span class="popover-option-meta mono">${escapeHtml(it.meta)}</span>
          </button>`
      )
      .join('');
    resEl.querySelectorAll('[data-pidx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const item = paletteItems[Number(btn.dataset.pidx)];
        el('commandPaletteModal')?.close();
        item?.run();
      });
    });
  }

  function openCommandPalette() {
    const modal = el('commandPaletteModal');
    const inp = el('paletteSearchInput');
    if (!modal || !inp) return;
    paletteSelectedIdx = 0;
    inp.value = '';
    renderCommandPalette();
    if (!modal.open) modal.showModal();
    inp.focus();
  }

  el('openPaletteBtn')?.addEventListener('click', openCommandPalette);
  el('paletteSearchInput')?.addEventListener('input', () => {
    paletteSelectedIdx = 0;
    renderCommandPalette();
  });
  el('paletteSearchInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' && paletteItems.length) {
      e.preventDefault();
      paletteSelectedIdx = (paletteSelectedIdx + 1) % paletteItems.length;
      renderCommandPalette();
    } else if (e.key === 'ArrowUp' && paletteItems.length) {
      e.preventDefault();
      paletteSelectedIdx = (paletteSelectedIdx - 1 + paletteItems.length) % paletteItems.length;
      renderCommandPalette();
    } else if (e.key === 'Enter' && paletteItems[paletteSelectedIdx]) {
      e.preventDefault();
      const item = paletteItems[paletteSelectedIdx];
      el('commandPaletteModal')?.close();
      item.run();
    }
  });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openCommandPalette();
    }
  });

  el('promptInput').addEventListener('input', () => {
    const slashEl = el('slashMenu');
    if (!slashEl) return;
    const val = el('promptInput').value;
    if (!val.startsWith('/') || val.includes(' ') || val.includes('\n')) {
      slashEl.hidden = true;
      return;
    }
    const q = val.toLowerCase();
    const matches = SLASH_COMMANDS.filter((c) => c.cmd.startsWith(q));
    if (!matches.length) {
      slashEl.hidden = true;
      return;
    }
    slashEl.innerHTML = matches
      .map(
        (m) =>
          `<button type="button" class="popover-option" data-cmd="${escapeHtml(m.cmd)}"><span class="mono">${escapeHtml(m.cmd)}</span><span class="popover-option-meta">${escapeHtml(m.desc)}</span></button>`
      )
      .join('');
    slashEl.querySelectorAll('.popover-option').forEach((btn) => {
      btn.addEventListener('click', () => {
        el('promptInput').value = `${btn.dataset.cmd} `;
        slashEl.hidden = true;
        el('promptInput').focus();
      });
    });
    slashEl.hidden = false;
  });

  document.querySelectorAll('[data-workflow]').forEach((btn) => {
    btn.addEventListener('click', () => {
      el('promptInput').value = btn.dataset.workflow || '';
      el('promptInput').focus();
    });
  });

  let speechRec = null;
  el('voiceBtn')?.addEventListener('click', () => {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      state.streamError = 'Voice dictation is not supported in this browser/WebView.';
      renderMessages();
      return;
    }
    if (speechRec) {
      speechRec.stop();
      return;
    }
    speechRec = new SR();
    speechRec.lang = 'en-US';
    speechRec.interimResults = false;
    el('voiceBtn').classList.add('recording');
    el('voiceBtn').textContent = 'Stop Mic';
    speechRec.onresult = (evt) => {
      const transcript = evt.results?.[0]?.[0]?.transcript || '';
      if (transcript) {
        const inp = el('promptInput');
        inp.value = `${inp.value ? `${inp.value.trimEnd()} ` : ''}${transcript}`;
      }
    };
    speechRec.onerror = () => {};
    speechRec.onend = () => {
      speechRec = null;
      el('voiceBtn')?.classList.remove('recording');
      if (el('voiceBtn')) el('voiceBtn').textContent = 'Mic';
    };
    speechRec.start();
  });

  el('openMindMapBtn')?.addEventListener('click', () => openToolsModal('map', false));
  el('openGitDiffBtn')?.addEventListener('click', () => openToolsModal('git', false));
  el('toolsModalRefreshBtn')?.addEventListener('click', () => openToolsModal(toolsModalMode, true));
  el('closeToolsModalBtn')?.addEventListener('click', () => el('toolsModal').close());

  el('promptInput').addEventListener('paste', async (e) => {
    const items = [...(e.clipboardData?.items || [])];
    const imgItem = items.find((it) => it.type && it.type.startsWith('image/'));
    if (!imgItem) return;
    const file = imgItem.getAsFile();
    if (!file) return;
    e.preventDefault();
    try {
      const picked = await readPickedFile(file);
      if (picked.kind === 'media') {
        state.chatMedia = picked.media;
        if (el('chatMediaLabel')) el('chatMediaLabel').textContent = `Pasted screenshot (${Math.max(1, Math.round(file.size / 1024))} KB)`;
        if (el('chatMediaPill')) el('chatMediaPill').hidden = false;
      }
    } catch (err) {
      state.streamError = err.message;
      renderMessages();
    }
  });

  el('promptInput').addEventListener('input', (e) => {
    e.target.style.height = 'auto';
    e.target.style.height = `${Math.min(160, e.target.scrollHeight)}px`;
  });

  el('messageList').addEventListener('click', async (e) => {
    const codeBtn = e.target.closest('.copy-code-btn');
    if (codeBtn) {
      await copyToClipboard(codeBtn.dataset.code || '', codeBtn);
      codeBtn.textContent = 'Copied';
      setTimeout(() => {
        codeBtn.textContent = 'Copy';
      }, 1200);
      return;
    }
    const fbBtn = e.target.closest('.feedback-btn');
    if (fbBtn && fbBtn.dataset.msgId) {
      const ch = activeChannel();
      const msg = (state.data?.threads?.[ch?.id]?.messages || []).find((m) => m.id === fbBtn.dataset.msgId);
      const rawVote = Number(fbBtn.dataset.vote || 0);
      const nextVote = msg?.userFeedback === rawVote ? 0 : rawVote;
      const res = await api(`/api/messages/${encodeURIComponent(fbBtn.dataset.msgId)}/feedback`, {
        method: 'POST',
        body: JSON.stringify({ vote: nextVote }),
      });
      state.data = res.state;
      renderMessages();
      renderRouterLogs();
      return;
    }
    const msgBtn = e.target.closest('.copy-msg-btn');
    if (msgBtn) {
      const ch = activeChannel();
      const msg = (state.data?.threads?.[ch?.id]?.messages || []).find((m) => m.id === msgBtn.dataset.msgId);
      if (msg) {
        await copyToClipboard(msg.content || '');
        msgBtn.textContent = 'Copied';
        setTimeout(() => {
          msgBtn.textContent = 'Copy';
        }, 1200);
      }
      return;
    }
    const implBtn = e.target.closest('.implement-consensus-btn');
    if (implBtn && !state.streaming) {
      const lead = implBtn.dataset.lead || 'coder';
      state.roomMode = 'direct';
      renderTopbar();
      sendPrompt(
        `@${lead} Implement the consensus plan above step by step in this workspace. Use update_plan, make clean edits, and verify with tests.`
      );
      return;
    }
    const openBotBtn = e.target.closest('.open-imported-bot-btn');
    if (openBotBtn && openBotBtn.dataset.botId) {
      switchChannel(`thread-${openBotBtn.dataset.botId}`);
    }
  });

  el('terminalForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const inp = el('terminalInput');
    const cmd = inp.value;
    inp.value = '';
    await runTerminalCommand(cmd);
  });

  el('terminalInput').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp' && state.termHistory.length) {
      e.preventDefault();
      state.termHistoryIdx = Math.min(state.termHistory.length - 1, state.termHistoryIdx + 1);
      e.target.value = state.termHistory[state.termHistoryIdx];
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      state.termHistoryIdx = Math.max(-1, state.termHistoryIdx - 1);
      e.target.value = state.termHistoryIdx >= 0 ? state.termHistory[state.termHistoryIdx] : '';
    }
  });

  document.querySelectorAll('[data-quick-cmd]').forEach((btn) => {
    btn.addEventListener('click', () => runTerminalCommand(btn.dataset.quickCmd));
  });

  el('clearTerminalBtn').addEventListener('click', () => {
    el('terminalOutput').innerHTML = '';
  });

  el('tabTerminalBtn').addEventListener('click', () => {
    el('tabTerminalBtn').classList.add('active');
    el('tabRouterBtn').classList.remove('active');
    el('terminalTabPanel').hidden = false;
    el('routerTabPanel').hidden = true;
  });

  el('tabRouterBtn').addEventListener('click', () => {
    el('tabRouterBtn').classList.add('active');
    el('tabTerminalBtn').classList.remove('active');
    el('terminalTabPanel').hidden = true;
    el('routerTabPanel').hidden = false;
  });

  el('toggleTerminalBtn').addEventListener('click', toggleTerminal);

  el('toggleRoomsBtn')?.addEventListener('click', () => {
    state.roomsCollapsed = !state.roomsCollapsed;
    try {
      localStorage.setItem('kestrel.roomsCollapsed', state.roomsCollapsed ? '1' : '0');
    } catch {
      // ignore storage errors
    }
    renderSidebar();
  });

  const moreBtn = el('topbarMoreBtn');
  const moreMenu = el('topbarMoreMenu');
  if (moreBtn && moreMenu) {
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = moreMenu.hidden;
      moreMenu.hidden = !willOpen;
      moreBtn.setAttribute('aria-expanded', String(willOpen));
    });
    document.addEventListener('click', (e) => {
      if (!moreMenu.hidden && !moreMenu.contains(e.target) && e.target !== moreBtn) {
        moreMenu.hidden = true;
        moreBtn.setAttribute('aria-expanded', 'false');
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !moreMenu.hidden) {
        moreMenu.hidden = true;
        moreBtn.setAttribute('aria-expanded', 'false');
      }
    });
    moreMenu.querySelectorAll('.popover-option').forEach((item) => {
      item.addEventListener('click', () => {
        moreMenu.hidden = true;
        moreBtn.setAttribute('aria-expanded', 'false');
      });
    });
  }

  el('toggleInspectorBtn').addEventListener('click', () => {
    setInspectorOpen(!state.inspectorOpen);
  });
  el('closeInspectorBtn').addEventListener('click', () => setInspectorOpen(false));

  el('saveBotBtn').addEventListener('click', async () => {
    const ch = activeChannel();
    if (!ch) return;
    const saveBtn = el('saveBotBtn');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';

    try {
      if (ch.kind === 'room' || ch.kind === 'chat') {
        const selected = [...el('inspectorBody').querySelectorAll('input[name="inspRoomBot"]:checked')].map((i) => i.value);
        const res = await api(`/api/rooms/${encodeURIComponent(ch.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({
            name: el('inspRoomName').value.trim() || ch.name,
            botIds: selected,
          }),
        });
        state.data = res.state;
        renderAll();
        saveBtn.textContent = 'Saved';
        setTimeout(() => {
          saveBtn.textContent = ch.kind === 'chat' ? 'Save conversation' : 'Save room';
        }, 1100);
      } else {
        const bot = activeBot();
        if (!bot) return;
        const selectedTools = [...el('inspectorBody').querySelectorAll('input[name="inspTool"]:checked')].map((i) => i.value);
        const rawCaps = (el('inspCapabilities')?.value || '')
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean);
        const res = await api('/api/bots', {
          method: 'POST',
          body: JSON.stringify({
            id: bot.id,
            handle: bot.handle,
            name: el('inspName').value.trim() || bot.name,
            role: el('inspRole').value.trim() || bot.role,
            capabilities: rawCaps,
            pluginId: bot.pluginId,
            domainOnly: bot.domainOnly,
            routingMode: state.inspectorDraft.routingMode,
            preferredTier: state.inspectorDraft.preferredTier,
            pinnedModel: el('inspPinned').value.trim(),
            systemPrompt: el('inspPrompt').value,
            tools: selectedTools,
          }),
        });
        state.data = res.state;
        renderAll();
        saveBtn.textContent = 'Saved';
        setTimeout(() => {
          saveBtn.textContent = 'Save changes';
        }, 1100);
      }
    } finally {
      saveBtn.disabled = false;
    }
  });

  el('openSidebarBtn').addEventListener('click', () => {
    el('app').classList.add('sidebar-open');
    el('mobileBackdrop').hidden = false;
  });
  el('closeSidebarBtn').addEventListener('click', closeMobileDrawers);
  el('mobileBackdrop').addEventListener('click', closeMobileDrawers);

  el('compactBtn').addEventListener('click', async () => {
    const ch = activeChannel();
    if (!ch) return;
    const res = await api(`/api/channels/${encodeURIComponent(ch.id)}/compact`, { method: 'POST' });
    state.data = res.state;
    renderAll();
  });

  el('exportChatBtn')?.addEventListener('click', async (e) => {
    const ch = activeChannel();
    const d = state.data;
    if (!ch || !d) return;
    const thread = d.threads?.[ch.id] || { messages: [], summary: '' };
    const msgs = thread.messages || [];
    const proj = ch.projectId ? (d.projects || []).find((p) => p.id === ch.projectId) : null;
    const lines = [
      `# ${ch.kind === 'room' ? `#${ch.name}` : ch.name}`,
      proj?.path ? `Project: ${proj.path}` : '',
      `Exported: ${new Date().toLocaleString()}`,
      '',
    ];
    if (thread.summary) {
      lines.push('## Compacted Context', '', thread.summary, '');
    }
    for (const m of msgs) {
      const who = m.role === 'user' ? 'You' : `${m.botName || 'Agent'}${m.route?.modelId ? ` (${m.route.modelId})` : ''}`;
      lines.push(`## ${who}`, '', String(m.content || '').trim() || '(no text)', '');
    }
    const md = lines.filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n');
    const btn = el('exportChatBtn');
    if (e.shiftKey) {
      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${(ch.name || 'chat').toLowerCase().replace(/[^a-z0-9_-]+/g, '-')}.md`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      pulseConfirmBtn(btn);
      showCompletionToast('Exported chat', `${msgs.length} messages (.md)`);
      return;
    }
    await copyToClipboard(md, btn);
    const prev = btn.textContent;
    btn.textContent = 'Copied ✓';
    setTimeout(() => {
      if (btn) btn.textContent = prev || 'Copy chat';
    }, 1500);
    showCompletionToast('Copied whole chat', `${msgs.length} messages`);
  });

  async function runEditHistoryAction(kind) {
    try {
      const res = await api(`/api/edits/${kind}`, { method: 'POST' });
      if (res.state) state.data = { ...res.state, editHistory: { canUndo: res.canUndo, canRedo: res.canRedo } };
      renderTopbar();
      appendTerminalLine(`${kind === 'undo' ? 'Undid' : 'Redid'} edit: ${res.path}`, 'term-line-meta');
    } catch (err) {
      appendTerminalLine(`${kind} skipped: ${err.message}`, 'term-line-meta');
    }
  }
  el('undoEditBtn')?.addEventListener('click', () => runEditHistoryAction('undo'));
  el('redoEditBtn')?.addEventListener('click', () => runEditHistoryAction('redo'));

  el('clearThreadBtn').addEventListener('click', async () => {
    const btn = el('clearThreadBtn');
    if (btn.dataset.armed !== '1') {
      btn.dataset.armed = '1';
      btn.textContent = 'Confirm clear?';
      setTimeout(() => {
        if (btn.dataset.armed === '1') {
          btn.dataset.armed = '';
          btn.textContent = 'Clear chat';
        }
      }, 3000);
      return;
    }
    btn.dataset.armed = '';
    btn.textContent = 'Clear chat';
    const ch = activeChannel();
    if (!ch) return;
    const res = await api(`/api/channels/${encodeURIComponent(ch.id)}/clear`, { method: 'POST' });
    state.data = res.state;
    state.streamError = '';
    renderAll();
  });

  el('openKeysBtn').addEventListener('click', openKeysModal);
  el('closeKeysModalBtn').addEventListener('click', () => el('keysModal').close());

  async function readPickedFile(file) {
    const isMedia =
      file.type.startsWith('image/') ||
      file.type.startsWith('video/') ||
      /\.(png|jpe?g|webp|gif|mp4|webm|mov|m4v)$/i.test(file.name);
    if (!isMedia) {
      return { kind: 'text', text: await file.text() };
    }
    if (file.size > 20 * 1024 * 1024) {
      throw new Error(`Selected file is ${Math.round(file.size / 1024 / 1024)}MB. Max inline screenshot/video size is 20MB.`);
    }
    const extMimeMap = {
      '.mp4': 'video/mp4',
      '.m4v': 'video/mp4',
      '.mov': 'video/quicktime',
      '.webm': 'video/webm',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
    };
    const ext = file.name.slice(file.name.lastIndexOf('.')).toLowerCase();
    const mimeType = file.type || extMimeMap[ext] || 'application/octet-stream';
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Failed to read selected file.'));
      reader.readAsDataURL(file);
    });
    const base64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;
    return {
      kind: 'media',
      media: { name: file.name, mimeType, data: base64 },
      label: `Attached: ${file.name} (${(file.size / (1024 * 1024)).toFixed(1)} MB)`,
    };
  }

  el('toggleAgentsBtn')?.addEventListener('click', () => {
    state.agentsCollapsed = !state.agentsCollapsed;
    try {
      localStorage.setItem('kestrel.agentsCollapsed', state.agentsCollapsed ? '1' : '0');
    } catch {
      // ignore storage errors
    }
    renderSidebar();
  });

  el('clearChatMediaBtn')?.addEventListener('click', () => {
    state.chatMedia = null;
    if (el('chatMediaInput')) el('chatMediaInput').value = '';
    if (el('chatMediaPill')) el('chatMediaPill').hidden = true;
  });

  el('chatMediaInput')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const picked = await readPickedFile(file);
      if (picked.kind === 'text') {
        const ta = el('promptInput');
        ta.value = ta.value ? `${ta.value}\n\n${picked.text}` : picked.text;
        ta.focus();
      } else {
        state.chatMedia = picked.media;
        el('chatMediaLabel').textContent = picked.label;
        el('chatMediaPill').hidden = false;
      }
    } catch (err) {
      state.streamError = err.message;
      renderMessages();
      e.target.value = '';
    }
  });

  el('openImporterChatBtn')?.addEventListener('click', () => {
    el('pluginsModal').close();
    switchChannel('channel-plugin-importer');
  });

  el('openPluginsBtn')?.addEventListener('click', openPluginsModal);
  el('closePluginsModalBtn')?.addEventListener('click', () => el('pluginsModal').close());
  el('cancelPluginsModalBtn')?.addEventListener('click', () => el('pluginsModal').close());
  el('clearPluginMediaBtn')?.addEventListener('click', () => {
    state.pluginMedia = null;
    if (el('pluginFileInput')) el('pluginFileInput').value = '';
    if (el('pluginMediaPill')) el('pluginMediaPill').hidden = true;
  });
  el('pluginFileInput')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const errEl = el('pluginError');
    errEl.hidden = true;
    try {
      const picked = await readPickedFile(file);
      if (picked.kind === 'text') {
        state.pluginMedia = null;
        if (el('pluginMediaPill')) el('pluginMediaPill').hidden = true;
        el('pluginSourceInput').value = picked.text;
      } else {
        state.pluginMedia = picked.media;
        el('pluginMediaLabel').textContent = picked.label;
        el('pluginMediaPill').hidden = false;
      }
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
      e.target.value = '';
    }
  });
  el('pluginsModalForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = el('installPluginBtn');
    const errEl = el('pluginError');
    const sourceText = el('pluginSourceInput').value.trim();
    if (!sourceText && !state.pluginMedia) {
      errEl.textContent = 'Enter a GitHub .git link, caption/spec, or attach a screenshot / .mp4 reel.';
      errEl.hidden = false;
      return;
    }
    errEl.hidden = true;
    btn.disabled = true;
    btn.textContent = state.pluginMedia ? 'Analyzing reel/media…' : 'Analyzing & Installing…';
    try {
      const res = await api('/api/plugins', {
        method: 'POST',
        body: JSON.stringify({
          source: sourceText,
          media: state.pluginMedia,
          joinRooms: el('pluginJoinRoomsCheck').checked,
        }),
      });
      state.data = res.state;
      state.pluginMedia = null;
      el('pluginSourceInput').value = '';
      if (el('pluginFileInput')) el('pluginFileInput').value = '';
      if (el('pluginMediaPill')) el('pluginMediaPill').hidden = true;
      if (res.errors?.length) {
        errEl.textContent = `Installed ${res.results?.length || 0} plugin(s); skipped ${res.errors.length}: ${res.errors.map((x) => `${x.source} (${x.error})`).join('; ')}`;
        errEl.hidden = false;
      }
      renderAll();
      renderPluginsList();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Install plugin';
    }
  });

  el('switchWorkspaceBtn').addEventListener('click', openWorkspaceModal);
  el('closeWorkspaceModalBtn').addEventListener('click', () => el('workspaceModal').close());
  el('cancelWorkspaceModalBtn').addEventListener('click', () => el('workspaceModal').close());
  el('workspaceModalForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await api('/api/workspace', {
        method: 'POST',
        body: JSON.stringify({ workspaceRoot: el('workspaceDirInput').value.trim() }),
      });
      state.data = res;
      el('workspaceModal').close();
      renderAll();
    } catch (err) {
      el('workspaceError').textContent = err.message;
      el('workspaceError').hidden = false;
    }
  });

  el('newProjectBtn')?.addEventListener('click', openProjectModal);
  el('projectNameInput')?.addEventListener('input', () => {
    const label = el('projectNameInput').value.trim().replace(/[\\/]+/g, '-');
    const baseDir = (el('folderBrowserCurrent')?.textContent || state.data.workspaceRoot || '').replace(/\/+$/, '');
    const curPath = el('projectPathInput').value.trim().replace(/\/+$/, '');
    const autoBase = el('projectPathInput').dataset.autoBase || baseDir;
    if (!el('projectPathInput').dataset.manualEdit || curPath === baseDir || curPath.startsWith(`${autoBase}/`)) {
      el('projectPathInput').dataset.autoBase = baseDir;
      el('projectPathInput').value = label ? `${baseDir}/${label}` : baseDir;
    }
  });
  el('projectPathInput')?.addEventListener('input', () => {
    el('projectPathInput').dataset.manualEdit = '1';
  });
  el('newChatBtn')?.addEventListener('click', () => createConversation(null));
  el('folderBrowserUpBtn')?.addEventListener('click', () => {
    const parent = el('folderBrowserUpBtn')?.dataset.parent;
    if (parent) {
      el('projectPathInput').value = parent;
      loadFolderBrowser(parent);
    }
  });
  el('folderBrowserNewBtn')?.addEventListener('click', () => {
    const row = el('folderNewRow');
    const inp = el('newFolderNameInput');
    if (!row || !inp) return;
    row.hidden = !row.hidden;
    if (!row.hidden) {
      inp.value = '';
      inp.focus();
    }
  });
  el('cancelNewFolderBtn')?.addEventListener('click', () => {
    if (el('folderNewRow')) el('folderNewRow').hidden = true;
  });
  el('createNewFolderBtn')?.addEventListener('click', async () => {
    const parentDir = el('folderBrowserCurrent')?.textContent || el('projectPathInput')?.value.trim() || state.data.workspaceRoot;
    const folderName = el('newFolderNameInput')?.value.trim();
    if (!folderName) {
      el('projectError').textContent = 'Enter a folder name.';
      el('projectError').hidden = false;
      return;
    }
    el('projectError').hidden = true;
    try {
      const res = await api('/api/fs/mkdir', {
        method: 'POST',
        body: JSON.stringify({ parentDir, name: folderName }),
      });
      if (res.ok && res.path) {
        el('projectPathInput').value = res.path;
        if (!el('projectNameInput').value.trim()) {
          el('projectNameInput').value = res.name;
        }
        if (el('folderNewRow')) el('folderNewRow').hidden = true;
        await loadFolderBrowser(res.path);
      }
    } catch (err) {
      el('projectError').textContent = err.message;
      el('projectError').hidden = false;
    }
  });
  el('newFolderNameInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      el('createNewFolderBtn')?.click();
    }
  });
  el('browseProjectFolderBtn')?.addEventListener('click', async () => {
    const btn = el('browseProjectFolderBtn');
    const errEl = el('projectError');
    errEl.hidden = true;
    btn.disabled = true;
    btn.textContent = 'Picking…';
    try {
      const res = await api('/api/fs/pick-folder', {
        method: 'POST',
        body: JSON.stringify({ startDir: el('projectPathInput').value.trim() || state.data.workspaceRoot }),
      });
      if (res.ok && res.path) {
        el('projectPathInput').value = res.path;
        if (!el('projectNameInput').value.trim()) {
          el('projectNameInput').value = res.path.split('/').filter(Boolean).pop() || '';
        }
        loadFolderBrowser(res.path);
      }
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Browse…';
    }
  });
  el('browseWorkspaceBtn')?.addEventListener('click', async () => {
    const btn = el('browseWorkspaceBtn');
    const errEl = el('workspaceError');
    errEl.hidden = true;
    btn.disabled = true;
    btn.textContent = 'Picking…';
    try {
      const res = await api('/api/fs/pick-folder', {
        method: 'POST',
        body: JSON.stringify({ startDir: el('workspaceDirInput').value.trim() || state.data.workspaceRoot }),
      });
      if (res.ok && res.path) {
        el('workspaceDirInput').value = res.path;
      }
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Browse…';
    }
  });
  el('closeProjectModalBtn')?.addEventListener('click', () => el('projectModal').close());
  el('cancelProjectModalBtn')?.addEventListener('click', () => el('projectModal').close());
  el('projectModalForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await api('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: el('projectNameInput').value.trim(),
          path: el('projectPathInput').value.trim(),
          createIfMissing: el('projectCreateMissingCheck').checked,
          openInitialChat: true,
        }),
      });
      state.data = res.state;
      el('projectModal').close();
      renderAll();
      el('promptInput')?.focus();
    } catch (err) {
      el('projectError').textContent = err.message;
      el('projectError').hidden = false;
    }
  });

  el('newBotBtn').addEventListener('click', () => openCreateModal('bot'));
  el('newRoomBtn').addEventListener('click', () => openCreateModal('room'));
  el('closeCreateModalBtn').addEventListener('click', () => el('createModal').close());
  el('cancelCreateModalBtn').addEventListener('click', () => el('createModal').close());

  el('createModalForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (state.createMode === 'bot') {
      if (state.botTab === 'generate') {
        const submitBtn = el('createSubmitBtn');
        submitBtn.disabled = true;
        submitBtn.textContent = 'Generating…';
        try {
          const res = await api('/api/bots/generate', {
            method: 'POST',
            body: JSON.stringify({ brief: el('genBotBrief').value.trim() }),
          });
          state.data = res.state;
        } finally {
          submitBtn.disabled = false;
          submitBtn.textContent = 'Generate agent';
        }
      } else {
        const res = await api('/api/bots', {
          method: 'POST',
          body: JSON.stringify({
            name: el('newBotName').value.trim(),
            role: el('newBotRole').value.trim(),
            preferredTier: state.newBotTier,
            systemPrompt: el('newBotPrompt').value.trim(),
          }),
        });
        state.data = res.state;
        state.data.activeChannelId = `thread-${res.bot.id}`;
      }
    } else {
      const selected = [...el('createModalFields').querySelectorAll('input[name="roomBot"]:checked')].map((i) => i.value);
      const res = await api('/api/rooms', {
        method: 'POST',
        body: JSON.stringify({
          name: el('newRoomName').value.trim(),
          botIds: selected,
        }),
      });
      state.data = res.state;
    }
    el('createModal').close();
    renderAll();
  });

  const resizer = el('terminalResizer');
  resizer.addEventListener('pointerdown', (startEvt) => {
    const drawer = el('terminalDrawer');
    const startY = startEvt.clientY;
    const startH = drawer.getBoundingClientRect().height;
    const onMove = (moveEvt) => {
      const nextH = Math.max(130, Math.min(window.innerHeight * 0.65, startH + (startY - moveEvt.clientY)));
      drawer.style.height = `${nextH}px`;
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeRoutePopover();
      if (state.inspectorOpen) setInspectorOpen(false);
    }
    if ((e.metaKey || e.ctrlKey) && !e.altKey) {
      const k = e.key;
      const code = e.code;
      if (k === '+' || k === '=' || code === 'Equal' || code === 'NumpadAdd') {
        e.preventDefault();
        stepUiZoom(5, true);
        return;
      }
      if (k === '-' || k === '_' || code === 'Minus' || code === 'NumpadSubtract') {
        e.preventDefault();
        stepUiZoom(-5, true);
        return;
      }
      if (k === '0' || code === 'Digit0' || code === 'Numpad0') {
        e.preventDefault();
        setUiZoom(100, true);
        return;
      }
      const tag = document.activeElement?.tagName;
      const inEditable = tag === 'INPUT' || tag === 'TEXTAREA' || document.activeElement?.isContentEditable;
      if (!inEditable && (k.toLowerCase() === 'z' || k.toLowerCase() === 'y')) {
        e.preventDefault();
        const isRedo = k.toLowerCase() === 'y' || e.shiftKey;
        el(isRedo ? 'redoEditBtn' : 'undoEditBtn')?.click();
        return;
      }
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j' && !document.body.classList.contains('desktop-mode')) {
      e.preventDefault();
      toggleTerminal();
    }
  });
}

let authState = {
  authenticated: false,
  hasUsers: false,
  googleConfigured: false,
  user: null,
  mode: 'register',
  totpChallenge: '',
};

function updateAccountUi() {
  const user = authState.user;
  const dot = el('accountStatusDot');
  const sub = el('accountStatusSub');
  if (user) {
    dot?.classList.add('ready');
    if (sub) sub.textContent = `${user.email}${user.totpEnabled ? ' · 2FA On' : ''}`;
  } else {
    dot?.classList.remove('ready');
    if (sub) sub.textContent = 'Not signed in';
  }
  if (el('accountUserName')) {
    el('accountUserName').textContent = user?.name || 'Account';
  }
  if (el('accountUserEmail')) {
    el('accountUserEmail').textContent = user?.email || 'Not signed in';
  }
  const enabled = Boolean(user?.totpEnabled);
  if (el('totpBadge')) {
    el('totpBadge').textContent = enabled ? '2FA On' : '2FA Off';
    el('totpBadge').style.color = enabled ? 'var(--ok)' : 'var(--text-muted)';
  }
  if (el('totpDisabledBox')) el('totpDisabledBox').hidden = enabled;
  if (el('totpEnabledBox')) el('totpEnabledBox').hidden = !enabled;
}

function setAuthMode(mode) {
  authState.mode = mode;
  const isReg = mode === 'register';
  el('authTabRegister')?.classList.toggle('active', isReg);
  el('authTabLogin')?.classList.toggle('active', !isReg);
  if (el('authRegisterFields')) el('authRegisterFields').hidden = !isReg;
  if (el('authConfirmPasswordGroup')) el('authConfirmPasswordGroup').hidden = !isReg;
  if (el('authFirstNameInput')) el('authFirstNameInput').required = isReg;
  if (el('authLastNameInput')) el('authLastNameInput').required = isReg;
  if (el('authAgeInput')) el('authAgeInput').required = isReg;
  if (el('authConfirmPasswordInput')) el('authConfirmPasswordInput').required = isReg;
  if (el('authPasswordInput')) el('authPasswordInput').autocomplete = isReg ? 'new-password' : 'current-password';
  if (el('authSubmitBtn')) {
    el('authSubmitBtn').textContent = isReg ? 'Create account' : 'Sign in';
  }
  if (el('authError')) el('authError').hidden = true;
}

function syncDesktopShellLock() {
  const locked = Boolean(el('authGate') && !el('authGate').hidden);
  const hasModal = Boolean(document.querySelector('dialog[open]'));
  document.title = locked ? 'Kestryn [locked]' : hasModal ? 'Kestryn [modal]' : 'Kestryn';
}

function showAuthGate({ challengeToken = '', email = '', errorMsg = '' } = {}) {
  const gate = el('authGate');
  if (!gate) return;
  gate.hidden = false;
  syncDesktopShellLock();
  if (challengeToken) {
    authState.totpChallenge = challengeToken;
    if (el('authCredentialsForm')) el('authCredentialsForm').hidden = true;
    if (el('authModeTabs')) el('authModeTabs').hidden = true;
    if (el('authDivider')) el('authDivider').hidden = true;
    if (el('googleAuthBtn')) el('googleAuthBtn').hidden = true;
    if (el('authTotpForm')) el('authTotpForm').hidden = false;
    if (el('authTotpEmail')) el('authTotpEmail').textContent = email || '';
    el('authTotpInput')?.focus();
  } else {
    authState.totpChallenge = '';
    if (el('authCredentialsForm')) el('authCredentialsForm').hidden = false;
    if (el('authModeTabs')) el('authModeTabs').hidden = false;
    if (el('authDivider')) el('authDivider').hidden = false;
    if (el('googleAuthBtn')) el('googleAuthBtn').hidden = false;
    if (el('authTotpForm')) el('authTotpForm').hidden = true;
    setAuthMode(authState.hasUsers ? 'login' : 'register');
  }
  if (errorMsg && el('authError')) {
    el('authError').textContent = errorMsg;
    el('authError').hidden = false;
  }
}

async function finishSignIn(prefetchedStatus = null) {
  const isDesktopMode = document.body.classList.contains('desktop-mode');
  const status = prefetchedStatus || (await api(`/api/auth/status${isDesktopMode ? '?desktop=1' : ''}`));
  if (status.apiToken) state.sessionApiToken = status.apiToken;
  authState = { ...authState, ...status };
  updateAccountUi();
  if (el('authGate')) el('authGate').hidden = true;
  syncDesktopShellLock();
  state.data = await api('/api/state');
  renderAll();
  if (el('toggleCircuitLabBtn')) {
    el('toggleCircuitLabBtn').hidden = !(state.data?.domains || []).includes('electronics');
  }
  if (!state.data?.domainsSelected && !state.data?.webEdition && el('domainModal') && !el('domainModal').open) {
    el('domainModal').showModal();
  } else if ((state.data?.activeDivision === 'electronics' || state.data?.domains?.[0] === 'electronics') && !state.data?.webEdition) {
    el('openCircuitLabMenuBtn')?.click();
  }
  if (el('releaseChannelSelect')) {
    el('releaseChannelSelect').value = state.data?.releaseChannel || 'stable';
  }
  appendTerminalLine(`Kestryn shell ready in ${state.data.terminalCwd}`, 'term-line-meta');
  if (!state.data?.webEdition && state.data?.appVersion && el('updateBadge')) {
    const cur = String(state.data.appVersion).replace(/^v/, '');
    const channel = state.data?.releaseChannel || 'stable';
    const isNewer = (a, b) => {
      const pa = a.split('-')[0].split('.').map(Number);
      const pb = b.split('-')[0].split('.').map(Number);
      for (let i = 0; i < 3; i += 1) {
        if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
      }
      return a !== b && a.includes('-') && !b.includes('-') ? false : a > b && pa.join('.') === pb.join('.');
    };
    const relUrl =
      channel === 'stable'
        ? 'https://api.github.com/repos/SUYOGGAMPAWAR/Kestryn/releases/latest'
        : 'https://api.github.com/repos/SUYOGGAMPAWAR/Kestryn/releases?per_page=10';
    fetch(relUrl)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        const rel = Array.isArray(data)
          ? data.find((r) => {
              if (r.draft) return false;
              if (channel === 'alpha') return true;
              if (channel === 'beta') return !/-alpha/i.test(r.tag_name || '');
              return !r.prerelease;
            })
          : data;
        const tag = String(rel?.tag_name || '').replace(/^v/, '');
        if (tag && isNewer(tag, cur)) {
          const badge = el('updateBadge');
          badge.textContent = `Update v${tag} ↗`;
          badge.href = `https://kestryn-psi.vercel.app/update.html?v=${encodeURIComponent(tag)}`;
          badge.hidden = false;
        }
      })
      .catch(() => {});
  }
}

function wireAuthEvents() {
  el('authTabRegister')?.addEventListener('click', () => setAuthMode('register'));
  el('authTabLogin')?.addEventListener('click', () => setAuthMode('login'));

  el('authCredentialsForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = el('authError');
    if (errEl) errEl.hidden = true;
    const email = el('authEmailInput')?.value.trim() || '';
    const password = el('authPasswordInput')?.value || '';
    try {
      const payload =
        authState.mode === 'register'
          ? {
              firstName: el('authFirstNameInput')?.value.trim() || '',
              lastName: el('authLastNameInput')?.value.trim() || '',
              age: el('authAgeInput')?.value || '',
              email,
              password,
              confirmPassword: el('authConfirmPasswordInput')?.value || '',
            }
          : { email, password };
      if (authState.mode === 'register' && payload.password !== payload.confirmPassword) {
        throw new Error('Passwords do not match.');
      }
      const endpoint = authState.mode === 'register' ? '/api/auth/register' : '/api/auth/login';
      const res = await api(endpoint, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (res.requiresTotp) {
        showAuthGate({ challengeToken: res.challengeToken, email: res.email });
        return;
      }
      await finishSignIn();
    } catch (err) {
      if (errEl) {
        errEl.textContent = err.message;
        errEl.hidden = false;
      }
    }
  });

  el('authTotpForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = el('authError');
    if (errEl) errEl.hidden = true;
    try {
      await api('/api/auth/totp/verify-login', {
        method: 'POST',
        body: JSON.stringify({
          challengeToken: authState.totpChallenge,
          code: el('authTotpInput')?.value.trim() || '',
        }),
      });
      if (el('authTotpInput')) el('authTotpInput').value = '';
      await finishSignIn();
    } catch (err) {
      if (errEl) {
        errEl.textContent = err.message;
        errEl.hidden = false;
      }
    }
  });

  el('authTotpBackBtn')?.addEventListener('click', () => showAuthGate());

  el('googleAuthBtn')?.addEventListener('click', async () => {
    if (el('authError')) el('authError').hidden = true;
    if (authState.firebaseConfigured && authState.firebaseConfig) {
      const btn = el('googleAuthBtn');
      const prevText = btn ? btn.textContent : '';
      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Connecting to Google…';
      }
      try {
        const [{ initializeApp, getApps }, { getAuth, GoogleAuthProvider, signInWithPopup }] = await Promise.all([
          import('https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js'),
          import('https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js'),
        ]);
        const fbApp = getApps().length ? getApps()[0] : initializeApp(authState.firebaseConfig);
        const fbAuth = getAuth(fbApp);
        const provider = new GoogleAuthProvider();
        provider.setCustomParameters({ prompt: 'select_account' });
        const cred = await signInWithPopup(fbAuth, provider);
        const idToken = await cred.user.getIdToken();
        const res = await api('/api/auth/firebase', {
          method: 'POST',
          body: JSON.stringify({ idToken }),
        });
        if (res.requiresTotp) {
          showAuthGate({ challengeToken: res.challengeToken, email: res.email });
          return;
        }
        await finishSignIn();
      } catch (err) {
        if (el('authError')) {
          el('authError').textContent = err.message || 'Firebase Google sign-in failed.';
          el('authError').hidden = false;
        }
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = prevText || 'Continue with Google';
        }
      }
      return;
    }
    if (!authState.googleConfigured) {
      if (el('authError')) {
        el('authError').textContent = 'Google sign-in is not configured yet. Sign in with email first, then add Firebase Google Auth (or Google OAuth) in Account & 2FA settings.';
        el('authError').hidden = false;
      }
      return;
    }
    window.location.href = '/api/auth/google/start';
  });

  const ACCT_TITLES = {
    home: 'Account',
    security: 'Account settings',
    updates: 'Updates',
    admin: 'Admin & Audit',
    developer: 'Developer setup',
  };
  function setAccountView(view = 'home') {
    document.querySelectorAll('#accountModal [data-acct-view]').forEach((pane) => {
      pane.hidden = pane.dataset.acctView !== view;
    });
    if (el('accountBackBtn')) el('accountBackBtn').hidden = view === 'home';
    if (el('accountModalTitle')) el('accountModalTitle').textContent = ACCT_TITLES[view] || 'Account';
  }
  document.querySelectorAll('#accountModal [data-acct-nav]').forEach((btn) => {
    btn.addEventListener('click', () => setAccountView(btn.dataset.acctNav));
  });
  el('accountBackBtn')?.addEventListener('click', () => setAccountView('home'));

  el('openAccountBtn')?.addEventListener('click', async () => {
    if (el('accountError')) el('accountError').hidden = true;
    if (el('totpSetupPanel')) el('totpSetupPanel').hidden = true;
    setAccountView('home');
    updateAccountUi();
    const isAdmin = authState?.user?.role === 'owner' || authState?.user?.role === 'admin';
    if (el('adminNavBtn')) el('adminNavBtn').hidden = !isAdmin;
    const adminSec = el('adminControlsSection');
    if (adminSec) {
      adminSec.hidden = !isAdmin;
      if (isAdmin && el('adminUsersList')) {
        try {
          const res = await api('/api/admin/users');
          el('adminUsersList').innerHTML = (res.users || [])
            .map(
              (u) => `
              <div class="key-row-head" style="gap:8px;padding:4px 0">
                <span class="mono" style="font-size:11.5px">${escapeHtml(u.email)}</span>
                <select class="input-control admin-role-select" data-user-id="${escapeHtml(u.id)}" style="width:auto;min-height:28px;padding:2px 6px;font-size:11.5px">
                  ${['owner', 'admin', 'developer', 'viewer'].map((r) => `<option value="${r}"${u.role === r ? ' selected' : ''}>${r}</option>`).join('')}
                </select>
              </div>`
            )
            .join('');
          el('adminUsersList').querySelectorAll('.admin-role-select').forEach((sel) => {
            sel.addEventListener('change', async () => {
              await api(`/api/admin/users/${encodeURIComponent(sel.dataset.userId)}/role`, {
                method: 'PATCH',
                body: JSON.stringify({ role: sel.value }),
              });
              showCompletionToast('Role updated', `${sel.value}`);
            });
          });
        } catch {
          el('adminUsersList').innerHTML = '';
        }
      }
    }
    el('accountModal')?.showModal();
  });
  el('verifyAuditBtn')?.addEventListener('click', async () => {
    const out = el('auditVerifyStatus');
    try {
      const res = await api('/api/audit/verify');
      if (out) {
        out.textContent = res.ok ? `Verified (${res.count} records)` : `Tamper detected: ${res.reason}`;
        out.style.color = res.ok ? 'var(--ok)' : 'var(--danger)';
      }
    } catch (err) {
      if (out) {
        out.textContent = err.message;
        out.style.color = 'var(--danger)';
      }
    }
  });
  el('closeAccountModalBtn')?.addEventListener('click', () => el('accountModal')?.close());

  el('setupTotpBtn')?.addEventListener('click', async () => {
    if (el('accountError')) el('accountError').hidden = true;
    try {
      const res = await api('/api/auth/totp/setup', { method: 'POST', body: '{}' });
      if (el('totpSecretOut')) el('totpSecretOut').value = res.secret;
      if (el('totpSetupPanel')) el('totpSetupPanel').hidden = false;
      el('totpEnableCodeInput')?.focus();
    } catch (err) {
      if (el('accountError')) {
        el('accountError').textContent = err.message;
        el('accountError').hidden = false;
      }
    }
  });

  el('copyTotpSecretBtn')?.addEventListener('click', () => {
    copyToClipboard(el('totpSecretOut')?.value || '', el('copyTotpSecretBtn'));
  });

  el('enableTotpBtn')?.addEventListener('click', async () => {
    if (el('accountError')) el('accountError').hidden = true;
    try {
      const res = await api('/api/auth/totp/enable', {
        method: 'POST',
        body: JSON.stringify({ code: el('totpEnableCodeInput')?.value.trim() || '' }),
      });
      authState.user = res.user;
      if (el('totpEnableCodeInput')) el('totpEnableCodeInput').value = '';
      if (el('totpSetupPanel')) el('totpSetupPanel').hidden = true;
      updateAccountUi();
      showCompletionToast('2FA enabled', 'Google Authenticator active');
    } catch (err) {
      if (el('accountError')) {
        el('accountError').textContent = err.message;
        el('accountError').hidden = false;
      }
    }
  });

  el('disableTotpBtn')?.addEventListener('click', async () => {
    if (el('accountError')) el('accountError').hidden = true;
    try {
      const res = await api('/api/auth/totp/disable', {
        method: 'POST',
        body: JSON.stringify({ code: el('totpDisableCodeInput')?.value.trim() || '' }),
      });
      authState.user = res.user;
      if (el('totpDisableCodeInput')) el('totpDisableCodeInput').value = '';
      updateAccountUi();
      showCompletionToast('2FA disabled', 'Authenticator removed');
    } catch (err) {
      if (el('accountError')) {
        el('accountError').textContent = err.message;
        el('accountError').hidden = false;
      }
    }
  });

  el('saveGoogleCfgBtn')?.addEventListener('click', async () => {
    if (el('accountError')) el('accountError').hidden = true;
    try {
      const res = await api('/api/auth/google/config', {
        method: 'POST',
        body: JSON.stringify({
          clientId: el('googleClientIdInput')?.value.trim() || '',
          clientSecret: el('googleClientSecretInput')?.value.trim() || '',
        }),
      });
      authState.googleConfigured = Boolean(res.googleConfigured);
      showCompletionToast('Google OAuth saved', authState.googleConfigured ? 'Ready' : 'Incomplete');
    } catch (err) {
      if (el('accountError')) {
        el('accountError').textContent = err.message;
        el('accountError').hidden = false;
      }
    }
  });

  el('saveFirebaseCfgBtn')?.addEventListener('click', async () => {
    if (el('accountError')) el('accountError').hidden = true;
    try {
      const res = await api('/api/auth/firebase/config', {
        method: 'POST',
        body: JSON.stringify({
          apiKey: el('firebaseApiKeyInput')?.value.trim() || '',
          authDomain: el('firebaseAuthDomainInput')?.value.trim() || '',
          projectId: el('firebaseProjectIdInput')?.value.trim() || '',
        }),
      });
      authState.firebaseConfigured = Boolean(res.firebaseConfigured);
      authState.firebaseConfig = res.firebaseConfig || null;
      showCompletionToast('Firebase Auth saved', authState.firebaseConfigured ? 'Ready for Google Sign-In' : 'Incomplete');
    } catch (err) {
      if (el('accountError')) {
        el('accountError').textContent = err.message;
        el('accountError').hidden = false;
      }
    }
  });

  el('logoutBtn')?.addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST', body: '{}' });
    authState.authenticated = false;
    authState.user = null;
    updateAccountUi();
    el('accountModal')?.close();
    showAuthGate();
  });

  function refreshDomainRanks() {
    const list = el('domainPriorityList');
    if (!list) return;
    Array.from(list.querySelectorAll('.domain-drag-row')).forEach((row, idx) => {
      const badge = row.querySelector('.domain-rank');
      if (badge) badge.textContent = `#${idx + 1}`;
    });
  }

  let draggedDomainRow = null;
  const domainList = el('domainPriorityList');
  if (domainList) {
    domainList.addEventListener('dragstart', (e) => {
      const row = e.target.closest('.domain-drag-row');
      if (!row) return;
      draggedDomainRow = row;
      row.style.opacity = '0.5';
    });
    domainList.addEventListener('dragend', () => {
      if (draggedDomainRow) draggedDomainRow.style.opacity = '1';
      draggedDomainRow = null;
      refreshDomainRanks();
    });
    domainList.addEventListener('dragover', (e) => {
      e.preventDefault();
      const target = e.target.closest('.domain-drag-row');
      if (!target || !draggedDomainRow || target === draggedDomainRow) return;
      const rect = target.getBoundingClientRect();
      const after = e.clientY > rect.top + rect.height / 2;
      domainList.insertBefore(draggedDomainRow, after ? target.nextSibling : target);
      refreshDomainRanks();
    });
    domainList.addEventListener('click', (e) => {
      const row = e.target.closest('.domain-drag-row');
      if (!row) return;
      if (e.target.closest('.domain-move-up') && row.previousElementSibling) {
        domainList.insertBefore(row, row.previousElementSibling);
        refreshDomainRanks();
      } else if (e.target.closest('.domain-move-down') && row.nextElementSibling) {
        domainList.insertBefore(row.nextElementSibling, row);
        refreshDomainRanks();
      }
    });
  }

  function openDomainModal() {
    const saved = state.data?.domains?.length ? state.data.domains : ['coding'];
    const selected = new Set(saved);
    if (domainList) {
      const rows = Array.from(domainList.querySelectorAll('.domain-drag-row'));
      rows.sort((a, b) => {
        const ia = saved.indexOf(a.dataset.domain);
        const ib = saved.indexOf(b.dataset.domain);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      });
      rows.forEach((r) => domainList.appendChild(r));
      refreshDomainRanks();
    }
    document.querySelectorAll('input[name="domainChoice"]').forEach((cb) => {
      cb.checked = selected.has(cb.value);
    });
    el('domainModal')?.showModal();
  }

  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-close-modal');
      if (id) el(id)?.close();
    });
  });

  el('openDomainsBtn')?.addEventListener('click', () => {
    if (el('topbarMoreMenu')) el('topbarMoreMenu').hidden = true;
    openDomainModal();
  });

  el('saveDomainsBtn')?.addEventListener('click', async () => {
    const rows = Array.from(el('domainPriorityList')?.querySelectorAll('.domain-drag-row') || []);
    const picked = rows
      .filter((r) => r.querySelector('input[name="domainChoice"]')?.checked)
      .map((r) => r.dataset.domain)
      .filter(Boolean);
    const res = await api('/api/domains', {
      method: 'POST',
      body: JSON.stringify({ domains: picked.length ? picked : ['coding'] }),
    });
    if (res.state) state.data = res.state;
    if (el('toggleCircuitLabBtn')) {
      el('toggleCircuitLabBtn').hidden = !(state.data?.domains || []).includes('electronics');
    }
    el('domainModal')?.close();
    renderAll();
    if (state.data?.domains?.[0] === 'electronics') {
      openCircuitLab();
    } else if (!el('circuitLabPane')?.hidden) {
      closeCircuitLab();
    }
    showCompletionToast('Domains saved', (res.domains || []).join(' → '));
  });

  document.querySelectorAll('.division-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const div = btn.dataset.division;
      if (!div) return;
      const res = await api('/api/division', {
        method: 'POST',
        body: JSON.stringify({ division: div }),
      });
      if (res.state) state.data = res.state;
      if (div === 'electronics') await openCircuitLab();
      else closeCircuitLab();
      renderAll();
    });
  });

  el('releaseChannelSelect')?.addEventListener('change', async (e) => {
    const channel = e.target.value;
    const res = await api('/api/release-channel', {
      method: 'POST',
      body: JSON.stringify({ channel }),
    });
    if (res.state) state.data = res.state;
    showCompletionToast('Update channel saved', channel.toUpperCase());
  });

  el('simulateTaskBtn')?.addEventListener('click', () => {
    const inp = el('promptInput');
    if (!inp) return;
    const cur = inp.value.trim();
    if (!cur) {
      inp.value = '/simulate ';
      inp.focus();
      return;
    }
    inp.value = '';
    sendPrompt(cur.startsWith('/simulate') ? cur : `/simulate ${cur}`);
  });

  // --- Circuit Lab (Live Electronics Simulation + Agent Command Bar) ---
  let labCircuit = null;
  let labRunning = true;
  let labTickTimer = null;
  let labBlinkPhase = false;
  let labLastSerialKey = '';
  let labDragging = null;
  let labView3D = true;
  let labSelected = null;
  let labBeginnerMode = true;
  let labHwVerified = false;
  let labTickBusy = false;
  let lab3d = null;
  const labHistory = [];

  async function ensureLab3D() {
    const stage = el('labBoardStage');
    if (!stage || !labView3D || lab3d) return;
    try {
      const { CircuitLab3D } = await import('/lab3d.js');
      if (!labView3D) return;
      lab3d = new CircuitLab3D(stage, {
        onSelect: (sel) => {
          labSelected = sel;
          renderLabInspector();
        },
        onMove: (target, svgX, svgY) => {
          if (!labCircuit) return;
          if (target.kind === 'board') {
            labCircuit.boardPos = { x: svgX - 70, y: svgY - 55 };
          } else if (target.kind === 'part') {
            const p = (labCircuit.parts || []).find((x) => x.id === target.id);
            if (p) {
              p.x = svgX - 48;
              p.y = svgY - 28;
            }
          }
        },
      });
      await lab3d.initPromise;
      if (lab3d.ready && labCircuit && (labCircuit.board || labCircuit.parts?.length)) {
        lab3d.updateCircuit(labCircuit, labRunning);
      } else if (!lab3d.ready) {
        lab3d.dispose();
        lab3d = null;
      }
    } catch {
      lab3d = null;
    }
  }

  function pushLabHistory(label) {
    if (!labCircuit) return;
    labHistory.push({
      label: `${new Date().toLocaleTimeString()} · ${label}`,
      snapshot: JSON.parse(JSON.stringify(labCircuit)),
    });
    if (labHistory.length > 20) labHistory.shift();
    const sel = el('labHistorySelect');
    if (sel) {
      sel.innerHTML = `<option value="">History (${labHistory.length})</option>` +
        labHistory.map((h, i) => `<option value="${i}">${escapeHtml(h.label)}</option>`).reverse().join('');
    }
  }

  function applyLabLayout() {
    const pane = el('circuitLabPane');
    if (!pane) return;
    let swapped = false;
    try {
      swapped = localStorage.getItem('kestrel.labLayout') === 'swap';
    } catch {
      // ignore
    }
    pane.classList.toggle('swap-sides', swapped);
  }

  function appendLabSerial(line) {
    const box = el('labSerialMonitor');
    if (!box) return;
    const div = document.createElement('div');
    div.textContent = `[${new Date().toLocaleTimeString()}] ${line}`;
    box.appendChild(div);
    while (box.children.length > 40) box.firstElementChild?.remove();
    box.scrollTop = box.scrollHeight;
  }

  function appendLabLog(who, text) {
    const list = el('labLogList');
    if (!list) return;
    const item = document.createElement('div');
    item.className = 'lab-log-item';
    const formatted = escapeHtml(text)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\n/g, '<br>');
    item.innerHTML = `<strong style="color:var(--accent)">${escapeHtml(who)}:</strong> <span style="line-height:1.5">${formatted}</span>`;
    list.appendChild(item);
    list.scrollTop = list.scrollHeight;
  }

  function renderCircuitBoard(targetStage = null) {
    const stage = targetStage || el('labBoardStage');
    const fwEl = el('labFirmwarePreview');
    if (!stage || !labCircuit) return;
    if (!targetStage && fwEl && document.activeElement !== fwEl) fwEl.value = labCircuit.firmware || '';

    const parts = labCircuit.parts || [];
    if (!labCircuit.board && parts.length === 0) {
      if (!targetStage && lab3d) {
        lab3d.dispose();
        lab3d = null;
      }
      const isLight = document.documentElement.getAttribute('data-theme') === 'light';
      stage.innerHTML = `
        <svg viewBox="0 0 640 330" role="img" aria-label="Empty circuit canvas">
          <rect x="24" y="24" width="592" height="282" rx="14" fill="none" stroke="${isLight ? 'rgba(26,24,21,0.2)' : 'rgba(236,232,223,0.16)'}" stroke-dasharray="6 6" stroke-width="1.5"/>
          <text x="320" y="156" text-anchor="middle" fill="${isLight ? '#1A1815' : '#ece8df'}" font-size="14" font-weight="600">Clean slate</text>
          <text x="320" y="178" text-anchor="middle" fill="${isLight ? '#524D45' : '#aba498'}" font-size="11.5">Drag a board &amp; devices from the tray below, or tell the agent what to wire</text>
        </svg>
      `;
      return;
    }
    if (!targetStage && labView3D) {
      if (lab3d?.ready) {
        lab3d.updateCircuit(labCircuit, labRunning);
        return;
      }
      ensureLab3D();
    } else if (!targetStage && lab3d) {
      lab3d.dispose();
      lab3d = null;
    }

    const positions = [
      { x: 60, y: 55 },
      { x: 60, y: 205 },
      { x: 485, y: 55 },
      { x: 485, y: 205 },
      { x: 272, y: 245 },
    ];
    const boardPos = labCircuit.boardPos || { x: 250, y: 95 };
    const mcuX = Number(boardPos.x ?? 250);
    const mcuY = Number(boardPos.y ?? 95);
    const mcuW = 140;
    const mcuH = 110;
    const netTypes = new Set(['router', 'switch', 'l3switch', 'hub', 'ap', 'firewall', 'server', 'pc', 'printer', 'ipphone', 'cloud', 'modem']);

    const partCoords = parts.map((p, idx) => {
      const fallback = positions[idx % positions.length];
      return {
        p,
        idx,
        px: Number.isFinite(Number(p.x)) ? Number(p.x) : fallback.x,
        py: Number.isFinite(Number(p.y)) ? Number(p.y) : fallback.y,
      };
    });

    const wiresSvg = [];
    const partsSvg = [];

    // Smart wiring: hardware parts -> MCU board; network nodes -> Switch/Router/chain
    const netHub = partCoords.find((x) => x.p.type === 'switch' || x.p.type === 'l3switch' || x.p.type === 'hub') || partCoords.find((x) => x.p.type === 'router');
    const netNodes = partCoords.filter((x) => netTypes.has(x.p.type));

    partCoords.forEach(({ p, idx, px, py }) => {
      const cx = px + 48;
      const cy = py + 28;
      const isNet = netTypes.has(p.type);
      const isActive = Boolean(p.active || p.pressed || p.triggered || (p.type === 'servo' && Number(p.angle || 0) > 0) || (p.type === 'temp' && Number(p.value || 0) > 30));
      const wireColor = isNet ? (p.active ? '#58a6ff' : '#3d4f63') : (isActive ? '#d4a359' : '#4a463f');

      if (!isNet && labCircuit.board) {
        const mx = cx < mcuX + mcuW / 2 ? mcuX : mcuX + mcuW;
        const my = mcuY + 26 + ((idx * 22) % (mcuH - 36));
        wiresSvg.push(
          `<path d="M ${mx} ${my} C ${(mx + cx) / 2} ${my}, ${(mx + cx) / 2} ${cy}, ${cx} ${cy}" fill="none" stroke="${wireColor}" stroke-width="2.5" class="${isActive ? 'lab-wire-active' : ''}"/>`
        );
      } else if (isNet) {
        let targetNode = null;
        if (p.connectTo === 'none') {
          targetNode = null;
        } else if (p.connectTo) {
          targetNode = netNodes.find((n) => n.p.id === p.connectTo && n.p.id !== p.id) || null;
        } else if (netHub && netHub.p.id !== p.id) {
          targetNode = netHub;
        } else if (!netHub) {
          const nIdx = netNodes.findIndex((n) => n.p.id === p.id);
          if (nIdx > 0) targetNode = netNodes[nIdx - 1];
        }
        if (targetNode) {
          const hx = targetNode.px + 48;
          const hy = targetNode.py + 28;
          const dash = p.type === 'ap' ? 'stroke-dasharray="4 4"' : '';
          wiresSvg.push(
            `<line x1="${hx}" y1="${hy}" x2="${cx}" y2="${cy}" stroke="${wireColor}" stroke-width="2.2" ${dash} class="${isActive ? 'lab-wire-active' : ''}"/>`
          );
        }
      }
      if (isNet && labCircuit.board && (p.type === 'router' || p.type === 'ap' || p.type === 'switch')) {
        if (/esp32/i.test(labCircuit.board) || netNodes.length === 1) {
          const mx = mcuX + mcuW / 2;
          const my = mcuY + mcuH / 2;
          wiresSvg.push(
            `<line x1="${mx}" y1="${my}" x2="${cx}" y2="${cy}" stroke="${isActive ? '#58a6ff' : '#3d4f63'}" stroke-width="2" stroke-dasharray="5 4" class="${isActive ? 'lab-wire-active' : ''}"/>`
          );
        }
      }

      let glyph = '';
      if (labView3D) {
        if (p.type === 'led') {
          const lit = Boolean(p.active);
          const rawCol = String(p.color || '#ff5a4f').trim();
          const col = /^#[0-9a-f]{3,8}$/i.test(rawCol) ? rawCol : '#ff5a4f';
          glyph = `
            <ellipse cx="48" cy="36" rx="12" ry="4" fill="rgba(0,0,0,0.45)"/>
            <line x1="44" y1="30" x2="44" y2="41" stroke="#b9b2a4" stroke-width="1.8"/>
            <line x1="52" y1="30" x2="52" y2="39" stroke="#999184" stroke-width="1.8"/>
            <circle cx="48" cy="21" r="${lit ? 18 : 10}" fill="${col}" opacity="${lit ? '0.32' : '0'}" class="lab-led-glow"/>
            <path d="M 39 29 L 39 18 A 9 9 0 0 1 57 18 L 57 29 Z" fill="${lit ? col : '#2f2c26'}" stroke="${col}" stroke-width="1.6" class="lab-led-glow"/>
            <ellipse cx="48" cy="29" rx="10.5" ry="3.2" fill="${lit ? col : '#3d3932'}" stroke="${col}" stroke-width="1.2"/>
            <ellipse cx="44" cy="16" rx="2.5" ry="4.5" fill="#fff" opacity="${lit ? '0.55' : '0.18'}" transform="rotate(-18 44 16)"/>
          `;
        } else if (p.type === 'bulb') {
          const lit = Boolean(p.active);
          glyph = `
            <ellipse cx="48" cy="38" rx="12" ry="4" fill="rgba(0,0,0,0.45)"/>
            <circle cx="48" cy="18" r="${lit ? 19 : 11}" fill="#ffd25a" opacity="${lit ? '0.34' : '0'}" class="lab-led-glow"/>
            <path d="M 38 18 A 10 10 0 1 1 58 18 C 58 24 53 26 53 30 L 43 30 C 43 26 38 24 38 18 Z" fill="${lit ? 'url(#labBulbGlow)' : '#25231e'}" stroke="${lit ? '#ffe89e' : '#7b7468'}" stroke-width="1.6"/>
            <rect x="43" y="30" width="10" height="6" rx="1.5" fill="#9c9487"/>
            <path d="M 45 20 Q 48 14 51 20" fill="none" stroke="${lit ? '#fff6cf' : '#6c665d'}" stroke-width="1.4"/>
          `;
        } else if (p.type === 'temp') {
          glyph = `
            <ellipse cx="48" cy="38" rx="16" ry="4.5" fill="rgba(0,0,0,0.45)"/>
            <polygon points="33,15 51,9 65,15 47,21" fill="#3a89c9"/>
            <polygon points="33,15 47,21 47,36 33,30" fill="#236499"/>
            <polygon points="47,21 65,15 65,30 47,36" fill="#184770"/>
            <line x1="38" y1="32" x2="38" y2="40" stroke="#c8c2b6" stroke-width="1.5"/>
            <line x1="45" y1="35" x2="45" y2="42" stroke="#c8c2b6" stroke-width="1.5"/>
            <line x1="52" y1="34" x2="52" y2="41" stroke="#c8c2b6" stroke-width="1.5"/>
            <text x="56" y="29" text-anchor="middle" fill="#eef6ff" font-size="8.5" font-weight="700" font-family="monospace">${Number(p.value ?? 24)}°</text>
          `;
        } else if (p.type === 'button') {
          const down = Boolean(p.pressed);
          glyph = `
            <ellipse cx="48" cy="37" rx="15" ry="4.5" fill="rgba(0,0,0,0.45)"/>
            <polygon points="33,22 48,16 63,22 48,28" fill="#524d45"/>
            <polygon points="33,22 48,28 48,35 33,29" fill="#38342e"/>
            <polygon points="48,28 63,22 63,29 48,35" fill="#272420"/>
            <ellipse cx="48" cy="${down ? 21 : 18}" rx="6.5" ry="3.5" fill="${down ? '#d4a359' : '#c94c4c'}" stroke="#1c1916" stroke-width="1"/>
          `;
        } else if (p.type === 'buzzer') {
          glyph = `
            <ellipse cx="48" cy="37" rx="14" ry="4.5" fill="rgba(0,0,0,0.45)"/>
            <path d="M 35 20 L 35 31 A 13 5 0 0 0 61 31 L 61 20 Z" fill="#1d1b18" stroke="#4a453d" stroke-width="1.2"/>
            <ellipse cx="48" cy="20" rx="13" ry="5" fill="#2e2b25" stroke="${p.active ? '#d4a359' : '#6c665d'}" stroke-width="1.4"/>
            <circle cx="48" cy="20" r="2.6" fill="#0d0c0a"/>
            ${p.active ? '<path d="M 30 14 Q 26 20 30 26 M 66 14 Q 70 20 66 26" fill="none" stroke="#d4a359" stroke-width="1.6" stroke-linecap="round"/>' : ''}
          `;
        } else if (p.type === 'servo') {
          const ang = Number(p.angle || 0);
          glyph = `
            <ellipse cx="48" cy="38" rx="18" ry="4.5" fill="rgba(0,0,0,0.45)"/>
            <polygon points="30,20 50,13 66,19 46,26" fill="#2c7dc7"/>
            <polygon points="30,20 46,26 46,37 30,31" fill="#1e5c96"/>
            <polygon points="46,26 66,19 66,30 46,37" fill="#15426d"/>
            <ellipse cx="52" cy="17" rx="5" ry="2.6" fill="#d9e2ec"/>
            <line x1="52" y1="17" x2="67" y2="17" stroke="#f5f3ee" stroke-width="3" stroke-linecap="round" class="lab-servo-arm" style="transform:rotate(${-ang}deg)"/>
          `;
        } else if (p.type === 'motor') {
          const on = Boolean(p.active);
          glyph = `
            <ellipse cx="48" cy="38" rx="16" ry="4.5" fill="rgba(0,0,0,0.45)"/>
            <path d="M 32 18 L 54 18 A 6 10 0 0 1 54 34 L 32 34 Z" fill="#4f5661" stroke="#858e9b" stroke-width="1.2"/>
            <ellipse cx="32" cy="26" rx="5" ry="8" fill="#323740" stroke="#707885" stroke-width="1.2"/>
            <line x1="58" y1="26" x2="68" y2="26" stroke="#d4a359" stroke-width="3" stroke-linecap="round"/>
            <circle cx="67" cy="26" r="4.5" fill="none" stroke="${on ? '#7fb069' : '#6c665d'}" stroke-width="1.6" stroke-dasharray="${on ? '3 2' : 'none'}"/>
          `;
        } else if (p.type === 'pot') {
          const pct = Number(p.value ?? 50);
          const rot = -135 + (pct / 100) * 270;
          glyph = `
            <ellipse cx="48" cy="38" rx="14" ry="4.5" fill="rgba(0,0,0,0.45)"/>
            <ellipse cx="48" cy="29" rx="13" ry="6" fill="#1e5c96"/>
            <path d="M 38 19 L 38 28 A 10 4.5 0 0 0 58 28 L 58 19 Z" fill="#2e343d"/>
            <ellipse cx="48" cy="19" rx="10" ry="4.5" fill="#4b5360" stroke="#7ba6c9" stroke-width="1.2"/>
            <line x1="48" y1="19" x2="48" y2="11" stroke="#d4a359" stroke-width="2.2" stroke-linecap="round" style="transform-box:fill-box;transform-origin:48px 19px;transform:rotate(${rot}deg)"/>
          `;
        } else if (p.type === 'router') {
          glyph = `
            <ellipse cx="48" cy="38" rx="19" ry="6" fill="rgba(0,0,0,0.48)"/>
            <path d="M 30 21 L 30 33 A 18 7 0 0 0 66 33 L 66 21 Z" fill="url(#labCiscoSide)" stroke="#1b4965" stroke-width="1.2"/>
            <ellipse cx="48" cy="21" rx="18" ry="7" fill="url(#labCiscoTop)" stroke="#7cc6fe" stroke-width="1.2"/>
            <path d="M 41 21 L 55 21 M 48 17 L 48 25" stroke="#eef8ff" stroke-width="1.6" stroke-linecap="round"/>
            <circle cx="38" cy="33" r="1.6" fill="${p.active ? '#7fb069' : '#6c665d'}"/>
            <circle cx="43" cy="34" r="1.6" fill="${p.active ? '#d4a359' : '#6c665d'}"/>
          `;
        } else if (p.type === 'switch') {
          glyph = `
            <ellipse cx="48" cy="38" rx="22" ry="5" fill="rgba(0,0,0,0.48)"/>
            <polygon points="24,20 42,12 72,18 54,26" fill="#2d74a8"/>
            <polygon points="24,20 54,26 54,36 24,30" fill="#1c4e75"/>
            <polygon points="54,26 72,18 72,28 54,36" fill="#143754"/>
            <rect x="28" y="25" width="4" height="3" fill="#0d141c"/><rect x="34" y="26" width="4" height="3" fill="#0d141c"/>
            <rect x="40" y="27" width="4" height="3" fill="#0d141c"/><rect x="46" y="28" width="4" height="3" fill="#0d141c"/>
            <circle cx="30" cy="23.5" r="1.1" fill="${p.active ? '#7fb069' : '#555'}"/><circle cx="36" cy="24.5" r="1.1" fill="${p.active ? '#7fb069' : '#555'}"/>
            <path d="M 38 18 L 58 18 M 44 15 L 52 21" stroke="#d9f0ff" stroke-width="1.3" stroke-linecap="round"/>
          `;
        } else if (p.type === 'ap') {
          glyph = `
            <ellipse cx="48" cy="38" rx="18" ry="5" fill="rgba(0,0,0,0.45)"/>
            <line x1="36" y1="22" x2="33" y2="8" stroke="#9ea6b2" stroke-width="2" stroke-linecap="round"/>
            <line x1="60" y1="22" x2="63" y2="8" stroke="#9ea6b2" stroke-width="2" stroke-linecap="round"/>
            <polygon points="30,24 48,18 66,24 48,30" fill="#d9e2ec"/>
            <polygon points="30,24 48,30 48,36 30,30" fill="#9fb3c8"/>
            <polygon points="48,30 66,24 66,30 48,36" fill="#627d98"/>
            ${p.active ? '<path d="M 42 12 Q 48 7 54 12 M 38 9 Q 48 2 58 9" fill="none" stroke="#58a6ff" stroke-width="1.5" stroke-linecap="round"/>' : ''}
          `;
        } else if (p.type === 'firewall') {
          glyph = `
            <ellipse cx="48" cy="38" rx="20" ry="5" fill="rgba(0,0,0,0.48)"/>
            <polygon points="27,18 46,11 69,17 50,24" fill="#c94c4c"/>
            <polygon points="27,18 50,24 50,36 27,30" fill="#993030"/>
            <polygon points="50,24 69,17 69,29 50,36" fill="#6b1f1f"/>
            <line x1="38" y1="21" x2="38" y2="33" stroke="#e8a0a0" stroke-width="0.9" opacity="0.6"/>
            <line x1="27" y1="24" x2="50" y2="30" stroke="#e8a0a0" stroke-width="0.9" opacity="0.6"/>
            <circle cx="59" cy="25" r="2.2" fill="${p.active ? '#7fb069' : '#555'}"/>
          `;
        } else if (p.type === 'server') {
          glyph = `
            <ellipse cx="48" cy="40" rx="16" ry="4.5" fill="rgba(0,0,0,0.5)"/>
            <polygon points="34,12 48,7 62,12 48,17" fill="#525a66"/>
            <polygon points="34,12 48,17 48,39 34,34" fill="#2c323b"/>
            <polygon points="48,17 62,12 62,34 48,39" fill="#1c2026"/>
            <line x1="37" y1="20" x2="45" y2="23" stroke="#707987" stroke-width="1.6"/>
            <line x1="37" y1="25" x2="45" y2="28" stroke="#707987" stroke-width="1.6"/>
            <circle cx="44" cy="33" r="1.6" fill="${p.active ? '#7fb069' : '#555'}"/>
          `;
        } else if (p.type === 'pc') {
          glyph = `
            <ellipse cx="48" cy="39" rx="19" ry="4.5" fill="rgba(0,0,0,0.45)"/>
            <polygon points="30,13 54,10 54,28 30,31" fill="#28313d" stroke="#7b8794" stroke-width="1.3"/>
            <polygon points="33,16 51,14 51,25 33,27" fill="${p.active ? '#3a7ca5' : '#1b222c'}"/>
            <rect x="40" y="29" width="4" height="5" fill="#616e7c"/>
            <polygon points="56,17 66,14 66,35 56,37" fill="#323f4b" stroke="#616e7c" stroke-width="1"/>
          `;
        } else if (p.type === 'cloud') {
          glyph = `
            <ellipse cx="48" cy="38" rx="22" ry="4.5" fill="rgba(0,0,0,0.35)"/>
            <path d="M 32 31 A 7 7 0 0 1 34 18 A 10 10 0 0 1 54 15 A 8 8 0 0 1 65 23 A 6 6 0 0 1 62 31 Z" fill="#2a4365" stroke="#63b3ed" stroke-width="1.6"/>
            <text x="48" y="26" text-anchor="middle" fill="#bee3f8" font-size="8.5" font-weight="700" font-family="monospace">WAN</text>
          `;
        } else if (p.type === 'modem') {
          glyph = `
            <ellipse cx="48" cy="38" rx="18" ry="4.5" fill="rgba(0,0,0,0.45)"/>
            <polygon points="29,21 48,15 67,21 48,27" fill="#3e4c59"/>
            <polygon points="29,21 48,27 48,35 29,29" fill="#1f2933"/>
            <polygon points="48,27 67,21 67,29 48,35" fill="#141a21"/>
            <circle cx="35" cy="27" r="1.4" fill="${p.active ? '#7fb069' : '#555'}"/>
            <circle cx="40" cy="29" r="1.4" fill="${p.active ? '#58a6ff' : '#555'}"/>
            <circle cx="45" cy="31" r="1.4" fill="${p.active ? '#d4a359' : '#555'}"/>
          `;
        } else if (p.type === 'lcd') {
          glyph = `
            <ellipse cx="48" cy="38" rx="22" ry="4.5" fill="rgba(0,0,0,0.45)"/>
            <polygon points="24,16 68,11 72,30 28,35" fill="#1b5e20" stroke="#4caf50" stroke-width="1.1"/>
            <polygon points="28,18 65,14 68,27 31,31" fill="${p.active ? '#7fb069' : '#2e4d23'}"/>
            <text x="48" y="25" text-anchor="middle" fill="#0d1b0a" font-size="7" font-weight="700" font-family="monospace">16x2 LCD</text>
          `;
        } else if (p.type === 'oled') {
          glyph = `
            <ellipse cx="48" cy="38" rx="16" ry="4.5" fill="rgba(0,0,0,0.45)"/>
            <polygon points="32,14 64,11 66,31 34,34" fill="#143a66" stroke="#58a6ff" stroke-width="1.1"/>
            <polygon points="35,17 61,15 62,27 36,29" fill="#090c12"/>
            <text x="49" y="24" text-anchor="middle" fill="#58a6ff" font-size="7" font-family="monospace">SSD1306</text>
          `;
        } else if (p.type === 'l3switch') {
          glyph = `
            <ellipse cx="48" cy="38" rx="22" ry="5" fill="rgba(0,0,0,0.48)"/>
            <polygon points="24,19 42,11 72,17 54,25" fill="#2b6cb0"/>
            <polygon points="24,19 54,25 54,36 24,30" fill="#1a4971"/>
            <polygon points="54,25 72,17 72,28 54,36" fill="#11314d"/>
            <circle cx="48" cy="18" r="5" fill="none" stroke="#90cdf4" stroke-width="1.3"/>
            <path d="M 43 18 L 53 18 M 48 14 L 48 22" stroke="#eef8ff" stroke-width="1.2"/>
          `;
        } else if (p.type === 'hub') {
          glyph = `
            <ellipse cx="48" cy="38" rx="21" ry="5" fill="rgba(0,0,0,0.45)"/>
            <polygon points="26,21 44,14 70,20 52,27" fill="#4a5568"/>
            <polygon points="26,21 52,27 52,35 26,29" fill="#2d3748"/>
            <polygon points="52,27 70,20 70,28 52,35" fill="#1a202c"/>
            <path d="M 39 20 L 57 20" stroke="#e2e8f0" stroke-width="1.5" stroke-linecap="round"/>
          `;
        } else if (p.type === 'printer') {
          glyph = `
            <ellipse cx="48" cy="39" rx="18" ry="4.5" fill="rgba(0,0,0,0.45)"/>
            <polygon points="32,16 48,11 64,16 48,21" fill="#cbd5e0"/>
            <polygon points="32,16 48,21 48,35 32,30" fill="#a0aec0"/>
            <polygon points="48,21 64,16 64,30 48,35" fill="#718096"/>
            <polygon points="41,9 55,9 53,16 39,16" fill="#f7fafc"/>
          `;
        } else if (p.type === 'ipphone') {
          glyph = `
            <ellipse cx="48" cy="38" rx="16" ry="4.5" fill="rgba(0,0,0,0.45)"/>
            <polygon points="34,19 52,13 64,19 46,25" fill="#2d3748" stroke="#63b3ed" stroke-width="1"/>
            <polygon points="34,19 46,25 46,35 34,29" fill="#1a202c"/>
            <polygon points="46,25 64,19 64,29 46,35" fill="#171923"/>
            <rect x="44" y="16" width="9" height="5" fill="#4299e1" transform="skewY(-18)"/>
          `;
        } else {
          const on = Boolean(p.triggered || p.active);
          const isUltra = /ultra|hc-sr04|distance/i.test(p.label || '');
          glyph = isUltra
            ? `
              <ellipse cx="48" cy="38" rx="19" ry="4.5" fill="rgba(0,0,0,0.45)"/>
              <polygon points="27,18 65,12 69,26 31,32" fill="#1f5c99" stroke="#5aa1e3" stroke-width="1.2"/>
              <circle cx="39" cy="23" r="6" fill="#cfd6df" stroke="#6c7582" stroke-width="1.4"/>
              <circle cx="57" cy="20" r="6" fill="#cfd6df" stroke="#6c7582" stroke-width="1.4"/>
              <circle cx="39" cy="23" r="3" fill="#232830"/>
              <circle cx="57" cy="20" r="3" fill="#232830"/>
            `
            : `
              <ellipse cx="48" cy="38" rx="17" ry="4.5" fill="rgba(0,0,0,0.45)"/>
              <polygon points="29,20 48,13 67,20 48,27" fill="#1c5d99"/>
              <polygon points="29,20 48,27 48,34 29,27" fill="#144370"/>
              <polygon points="48,27 67,20 67,27 48,34" fill="#0d2f52"/>
              <circle cx="44" cy="19" r="3.2" fill="#1d222b" stroke="#8592a6" stroke-width="1"/>
              <circle cx="53" cy="21" r="3.2" fill="${on ? '#ff6b57' : '#d8dee9'}" stroke="#8592a6" stroke-width="1"/>
            `;
        }
      } else {
        if (p.type === 'led') {
          const lit = Boolean(p.active);
          const rawCol = String(p.color || '#ff5a4f').trim();
          const col = /^#[0-9a-f]{3,8}$/i.test(rawCol) ? rawCol : '#ff5a4f';
          glyph = `
            <circle cx="48" cy="24" r="${lit ? 16 : 11}" fill="${col}" opacity="${lit ? '0.28' : '0'}" class="lab-led-glow"/>
            <circle cx="48" cy="24" r="9" fill="${lit ? col : '#322f2a'}" stroke="${col}" stroke-width="2" class="lab-led-glow"/>
          `;
        } else if (p.type === 'bulb') {
          const lit = Boolean(p.active);
          glyph = `
            <circle cx="48" cy="22" r="${lit ? 18 : 11}" fill="#ffd25a" opacity="${lit ? '0.32' : '0'}" class="lab-led-glow"/>
            <circle cx="48" cy="22" r="10" fill="${lit ? '#ffd25a' : '#2b2822'}" stroke="${lit ? '#ffe89e' : '#7b7468'}" stroke-width="1.8"/>
            <rect x="43" y="31" width="10" height="5" rx="1.5" fill="#8b8376"/>
          `;
        } else if (p.type === 'motor') {
          const on = Boolean(p.active);
          glyph = `
            <circle cx="48" cy="24" r="11" fill="#232933" stroke="${on ? '#7fb069' : '#6c665d'}" stroke-width="2"/>
            <line x1="40" y1="24" x2="56" y2="24" stroke="${on ? '#d4a359' : '#9c9589'}" stroke-width="2.2"/>
            <line x1="48" y1="16" x2="48" y2="32" stroke="${on ? '#d4a359' : '#9c9589'}" stroke-width="2.2"/>
          `;
        } else if (p.type === 'pot') {
          const pct = Number(p.value ?? 50);
          const rot = -135 + (pct / 100) * 270;
          glyph = `
            <circle cx="48" cy="24" r="11" fill="#262420" stroke="#7ba6c9" stroke-width="1.8"/>
            <line x1="48" y1="24" x2="48" y2="14" stroke="#d4a359" stroke-width="2.2" stroke-linecap="round" style="transform-box:fill-box;transform-origin:48px 24px;transform:rotate(${rot}deg)"/>
          `;
        } else if (p.type === 'temp') {
          glyph = `<rect x="34" y="14" width="28" height="20" rx="4" fill="#232933" stroke="#7ba6c9" stroke-width="1.8"/><text x="48" y="28" text-anchor="middle" fill="#ece8df" font-size="10" font-family="monospace">${Number(p.value ?? 24)}°C</text>`;
        } else if (p.type === 'button') {
          glyph = `<rect x="34" y="12" width="28" height="24" rx="5" fill="#262420" stroke="#aba498" stroke-width="1.5"/><circle cx="48" cy="24" r="7" fill="${p.pressed ? '#d4a359' : '#6c665d'}"/>`;
        } else if (p.type === 'buzzer') {
          glyph = `<circle cx="48" cy="24" r="11" fill="#1e1c18" stroke="${p.active ? '#d4a359' : '#6c665d'}" stroke-width="2"/>${p.active ? '<circle cx="48" cy="24" r="16" fill="none" stroke="#d4a359" stroke-width="1.5" opacity="0.65"/>' : ''}<circle cx="48" cy="24" r="3" fill="#ece8df"/>`;
        } else if (p.type === 'servo') {
          const ang = Number(p.angle || 0);
          glyph = `<rect x="32" y="14" width="32" height="20" rx="4" fill="#232933" stroke="#7fb069" stroke-width="1.6"/><line x1="48" y1="24" x2="64" y2="24" stroke="#ece8df" stroke-width="3" stroke-linecap="round" class="lab-servo-arm" style="transform:rotate(${-ang}deg)"/>`;
        } else {
          const on = Boolean(p.triggered || p.active);
          glyph = `<rect x="30" y="13" width="36" height="22" rx="4" fill="#232933" stroke="${on ? '#58a6ff' : '#7ba6c9'}" stroke-width="1.8"/><circle cx="48" cy="24" r="5" fill="${on ? '#58a6ff' : '#4a463f'}"/>`;
        }
      }

      const isSel = labSelected && labSelected.kind === 'part' && labSelected.id === p.id;
      partsSvg.push(`
        <g class="lab-drag-node" data-drag-part="${escapeHtml(p.id)}" transform="translate(${px},${py})">
          <rect width="96" height="62" rx="10" fill="${labView3D ? 'rgba(23,22,19,0.72)' : '#171613'}" stroke="${isSel ? '#d4a359' : 'rgba(236,232,223,0.16)'}" stroke-width="${isSel ? '2' : '1.1'}"/>
          ${glyph}
          <text x="48" y="54" text-anchor="middle" fill="#cbc4b6" font-size="9.5" font-family="sans-serif">${escapeHtml(p.label)} (${escapeHtml(p.pin)})</text>
        </g>
      `);
    });

    let boardSvg = '';
    if (labCircuit.board) {
      if (labView3D) {
        const bName = labCircuit.board;
        const isEsp = /esp32/i.test(bName);
        const isPico = /pico/i.test(bName);
        const isStm = /stm32|bluepill/i.test(bName);
        const pcbTop = isEsp ? '#20242b' : isPico ? '#1f7a4c' : isStm ? '#184e9e' : '#16697a';
        const pcbEdge = isEsp ? '#111418' : isPico ? '#124a2e' : isStm ? '#0f3063' : '#0d4450';
        boardSvg = `
          <g class="lab-drag-node" data-drag-board="1" transform="translate(${mcuX},${mcuY})">
            <ellipse cx="70" cy="102" rx="64" ry="12" fill="rgba(0,0,0,0.48)"/>
            <polygon points="10,28 70,4 134,28 74,52" fill="${pcbTop}" stroke="#d4a359" stroke-width="1.2"/>
            <polygon points="10,28 74,52 74,62 10,38" fill="${pcbEdge}"/>
            <polygon points="74,52 134,28 134,38 74,62" fill="#09161b"/>
            <rect x="2" y="18" width="18" height="14" rx="2" fill="url(#labMetalGrad)" stroke="#555" stroke-width="0.9" transform="skewY(20)"/>
            <polygon points="56,22 76,14 96,22 76,30" fill="${isEsp ? '#bfc7d1' : '#18191d'}" stroke="#5e6570" stroke-width="0.9"/>
            <line x1="26" y1="31" x2="66" y2="47" stroke="#d4a359" stroke-width="2.4" stroke-dasharray="2 3"/>
            <line x1="78" y1="10" x2="118" y2="26" stroke="#d4a359" stroke-width="2.4" stroke-dasharray="2 3"/>
            <circle cx="112" cy="28" r="2.5" fill="${labRunning ? '#7fb069' : '#d4a359'}"/>
            <text x="70" y="82" text-anchor="middle" fill="#ece8df" font-size="12" font-weight="700">${escapeHtml(bName)}</text>
            <text x="70" y="96" text-anchor="middle" fill="#d4a359" font-size="9.5" font-family="monospace">${labRunning ? '3D SIM RUNNING' : 'PAUSED'}</text>
          </g>
        `;
      } else {
        boardSvg = `
          <g class="lab-drag-node" data-drag-board="1" transform="translate(${mcuX},${mcuY})">
            <rect width="${mcuW}" height="${mcuH}" rx="12" fill="#1b1a17" stroke="#d4a359" stroke-width="1.8"/>
            <rect x="34" y="-8" width="72" height="16" rx="3" fill="#3a3630"/>
            <text x="${mcuW / 2}" y="52" text-anchor="middle" fill="#ece8df" font-size="13" font-weight="700">${escapeHtml(labCircuit.board)}</text>
            <text x="${mcuW / 2}" y="72" text-anchor="middle" fill="#d4a359" font-size="10" font-family="monospace">${labRunning ? 'SIM RUNNING' : 'PAUSED'}</text>
          </g>
        `;
      }
    }

    stage.innerHTML = `
      <svg viewBox="0 0 640 330" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Live circuit and network diagram">
        <defs>
          <linearGradient id="labMetalGrad" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="#e2e8f0"/><stop offset="100%" stop-color="#718096"/>
          </linearGradient>
          <linearGradient id="labCiscoTop" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="#4ea8de"/><stop offset="100%" stop-color="#1d6fa5"/>
          </linearGradient>
          <linearGradient id="labCiscoSide" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#1b5e8a"/><stop offset="100%" stop-color="#0d3550"/>
          </linearGradient>
          <radialGradient id="labBulbGlow" cx="50%" cy="45%" r="55%">
            <stop offset="0%" stop-color="#fff8d6"/><stop offset="100%" stop-color="#f6c445"/>
          </radialGradient>
        </defs>
        ${wiresSvg.join('')}
        ${boardSvg}
        ${partsSvg.join('')}
      </svg>
    `;
  }

  const LAB_BOARD_SPECS = {
    'Arduino Uno': {
      specs: 'ATmega328P · 16 MHz · 5V · 14 Digital (6 PWM) · 6 Analog · 32 KB Flash',
      fields: [
        { key: 'baud', label: 'Serial Baud', type: 'select', options: ['9600', '115200'], def: '115200' },
        { key: 'vcc', label: 'Logic Voltage', type: 'select', options: ['5V'], def: '5V' },
      ],
    },
    'Arduino Mega 2560': {
      specs: 'ATmega2560 · 16 MHz · 5V · 54 Digital (15 PWM) · 16 Analog · 256 KB Flash',
      fields: [
        { key: 'baud', label: 'Serial Baud', type: 'select', options: ['9600', '115200'], def: '115200' },
        { key: 'vcc', label: 'Logic Voltage', type: 'select', options: ['5V'], def: '5V' },
      ],
    },
    'Arduino Nano': {
      specs: 'ATmega328P · 16 MHz · 5V · 22 Digital · 8 Analog · Mini-USB',
      fields: [
        { key: 'baud', label: 'Serial Baud', type: 'select', options: ['9600', '115200'], def: '115200' },
      ],
    },
    'ESP32-DevKit': {
      specs: 'Xtensa LX6 Dual-Core 240 MHz · 3.3V · 34 GPIO · Wi-Fi 802.11 b/g/n · BLE 4.2 · 4 MB Flash',
      fields: [
        { key: 'baud', label: 'Serial Baud', type: 'select', options: ['115200', '9600'], def: '115200' },
        { key: 'wifiMode', label: 'Wi-Fi Mode', type: 'select', options: ['STA', 'AP', 'OFF'], def: 'STA' },
        { key: 'ssid', label: 'SSID', type: 'text', def: 'Kestryn-IoT' },
      ],
    },
    'Raspberry Pi Pico': {
      specs: 'RP2040 Dual Cortex-M0+ 133 MHz · 3.3V · 26 GPIO · 3 ADC · 2 MB QSPI Flash',
      fields: [
        { key: 'baud', label: 'UART Baud', type: 'select', options: ['115200', '9600'], def: '115200' },
      ],
    },
    'STM32 BluePill': {
      specs: 'STM32F103C8T6 Cortex-M3 72 MHz · 3.3V · 37 GPIO · 64 KB Flash · CAN/USB',
      fields: [
        { key: 'baud', label: 'USART Baud', type: 'select', options: ['115200', '9600'], def: '115200' },
      ],
    },
  };

  const LAB_PART_SPECS = {
    led: { specs: '5mm LED · Vf 2.0–3.2V · If 20mA', fields: [{ key: 'pin', label: 'Anode (+) Pin', type: 'text' }, { key: 'resistor', label: 'Series Resistor', type: 'select', options: ['220 Ω', '330 Ω', '1 kΩ', 'None'], def: '220 Ω' }, { key: 'gnd', label: 'Cathode (−)', type: 'select', options: ['GND', 'Unconnected'], def: 'GND' }, { key: 'color', label: 'Color', type: 'select', options: ['#ff5a4f', '#7fb069', '#58a6ff', '#d4a359'], def: '#ff5a4f' }] },
    bulb: { specs: '5V Relay + Load · Coil 70mA · Contact 10A 250VAC', fields: [{ key: 'pin', label: 'IN Control Pin', type: 'text' }, { key: 'vcc', label: 'VCC (5V)', type: 'select', options: ['5V', 'Unconnected'], def: '5V' }, { key: 'gnd', label: 'GND', type: 'select', options: ['GND', 'Unconnected'], def: 'GND' }, { key: 'trigger', label: 'Trigger', type: 'select', options: ['Active HIGH', 'Active LOW'], def: 'Active HIGH' }] },
    temp: { specs: 'DHT11/DHT22 · 3.3–5V · 1-Wire Digital · 0–50°C / -40–80°C', fields: [{ key: 'pin', label: 'DATA Pin', type: 'text' }, { key: 'vcc', label: 'VCC', type: 'select', options: ['5V', '3.3V', 'Unconnected'], def: '5V' }, { key: 'gnd', label: 'GND', type: 'select', options: ['GND', 'Unconnected'], def: 'GND' }, { key: 'pullup', label: 'Pull-up', type: 'select', options: ['10 kΩ', 'Internal', 'None'], def: '10 kΩ' }, { key: 'model', label: 'Model', type: 'select', options: ['DHT11', 'DHT22'], def: 'DHT22' }] },
    button: { specs: 'Tactile Momentary Switch · 50mA 12VDC', fields: [{ key: 'pin', label: 'GPIO Pin', type: 'text' }, { key: 'gnd', label: 'GND', type: 'select', options: ['GND', 'Unconnected'], def: 'GND' }, { key: 'pullMode', label: 'Pin Mode', type: 'select', options: ['INPUT_PULLUP', 'INPUT'], def: 'INPUT_PULLUP' }] },
    pot: { specs: '10 kΩ Linear Potentiometer · 10-bit ADC (0–1023)', fields: [{ key: 'pin', label: 'Wiper (Analog)', type: 'text' }, { key: 'vcc', label: 'VCC', type: 'select', options: ['5V', '3.3V', 'Unconnected'], def: '5V' }, { key: 'gnd', label: 'GND', type: 'select', options: ['GND', 'Unconnected'], def: 'GND' }, { key: 'ohms', label: 'Resistance', type: 'select', options: ['10 kΩ', '50 kΩ', '100 kΩ'], def: '10 kΩ' }] },
    buzzer: { specs: 'Piezo Buzzer · 3.3–5V · Resonant ~2000 Hz', fields: [{ key: 'pin', label: 'Signal (+) Pin', type: 'text' }, { key: 'gnd', label: 'GND (−)', type: 'select', options: ['GND', 'Unconnected'], def: 'GND' }, { key: 'bzType', label: 'Type', type: 'select', options: ['Active', 'Passive'], def: 'Passive' }] },
    servo: { specs: 'SG90 Micro Servo · 4.8–6V · 50Hz PWM (500–2400µs)', fields: [{ key: 'pin', label: 'Signal (Orange)', type: 'text' }, { key: 'vcc', label: 'VCC (Red)', type: 'select', options: ['5V', 'VIN', 'Unconnected'], def: '5V' }, { key: 'gnd', label: 'GND (Brown)', type: 'select', options: ['GND', 'Unconnected'], def: 'GND' }] },
    motor: { specs: 'Brushed DC Motor · 3–12V · L298N / MOSFET Driver', fields: [{ key: 'pin', label: 'PWM Pin', type: 'text' }, { key: 'driver', label: 'Driver', type: 'select', options: ['L298N H-Bridge', 'MOSFET + Diode', 'Direct (Unsafe)'], def: 'MOSFET + Diode' }, { key: 'voltage', label: 'External Supply', type: 'select', options: ['5V', '9V', '12V', 'Unconnected'], def: '5V' }, { key: 'gnd', label: 'Common GND', type: 'select', options: ['GND', 'Unconnected'], def: 'GND' }] },
    lcd: { specs: 'HD44780 16x2 Character LCD · PCF8574 I2C · 5V', fields: [{ key: 'pin', label: 'I2C Addr', type: 'select', options: ['I2C 0x27', 'I2C 0x3F'], def: 'I2C 0x27' }, { key: 'vcc', label: 'VCC (5V)', type: 'select', options: ['5V', 'Unconnected'], def: '5V' }, { key: 'gnd', label: 'GND', type: 'select', options: ['GND', 'Unconnected'], def: 'GND' }, { key: 'backlight', label: 'Backlight', type: 'select', options: ['ON', 'OFF'], def: 'ON' }] },
    oled: { specs: 'SSD1306 128x64 OLED · I2C · 3.3–5V', fields: [{ key: 'pin', label: 'I2C Addr', type: 'select', options: ['I2C 0x3C', 'I2C 0x3D'], def: 'I2C 0x3C' }, { key: 'vcc', label: 'VCC', type: 'select', options: ['3.3V', '5V', 'Unconnected'], def: '3.3V' }, { key: 'gnd', label: 'GND', type: 'select', options: ['GND', 'Unconnected'], def: 'GND' }] },
    pir: { specs: 'HC-SR501 PIR Motion · 5–20V · 3.3V TTL OUT · 7m Range', fields: [{ key: 'pin', label: 'OUT Pin', type: 'text' }, { key: 'vcc', label: 'VCC (5V)', type: 'select', options: ['5V', 'VIN', 'Unconnected'], def: '5V' }, { key: 'gnd', label: 'GND', type: 'select', options: ['GND', 'Unconnected'], def: 'GND' }, { key: 'triggerMode', label: 'Jumper Mode', type: 'select', options: ['Repeat (H)', 'Single (L)'], def: 'Repeat (H)' }, { key: 'delaySec', label: 'Hold Delay (s)', type: 'text', def: '5' }] },
    ultrasonic: { specs: 'HC-SR04 Ultrasonic · 5V · 40 kHz · 2–400 cm', fields: [{ key: 'pin', label: 'TRIG Pin', type: 'text' }, { key: 'echoPin', label: 'ECHO Pin', type: 'text', def: 'D3' }, { key: 'vcc', label: 'VCC (5V)', type: 'select', options: ['5V', 'Unconnected'], def: '5V' }, { key: 'gnd', label: 'GND', type: 'select', options: ['GND', 'Unconnected'], def: 'GND' }] },
    ir: { specs: 'IR Obstacle Sensor · 3.3–5V · Active LOW · 2–30 cm', fields: [{ key: 'pin', label: 'OUT Pin', type: 'text' }, { key: 'vcc', label: 'VCC', type: 'select', options: ['5V', '3.3V', 'Unconnected'], def: '5V' }, { key: 'gnd', label: 'GND', type: 'select', options: ['GND', 'Unconnected'], def: 'GND' }, { key: 'logic', label: 'Output Logic', type: 'select', options: ['Active LOW', 'Active HIGH'], def: 'Active LOW' }] },
    ldr: { specs: 'LDR Photoresistor Module · 3.3–5V · 10 kΩ Divider', fields: [{ key: 'pin', label: 'AO / DO Pin', type: 'text' }, { key: 'vcc', label: 'VCC', type: 'select', options: ['5V', '3.3V', 'Unconnected'], def: '5V' }, { key: 'gnd', label: 'GND', type: 'select', options: ['GND', 'Unconnected'], def: 'GND' }] },
    mq2: { specs: 'MQ-2 Gas/Smoke Sensor · 5V Heater (~160mA) · Analog/Digital', fields: [{ key: 'pin', label: 'AO / DO Pin', type: 'text' }, { key: 'vcc', label: 'VCC (5V Heater)', type: 'select', options: ['5V', 'Unconnected'], def: '5V' }, { key: 'gnd', label: 'GND', type: 'select', options: ['GND', 'Unconnected'], def: 'GND' }, { key: 'gasTarget', label: 'Target Gas', type: 'select', options: ['Smoke / LPG', 'Methane', 'CO'], def: 'Smoke / LPG' }] },
    sensor: { specs: 'Digital/Analog Module · 3.3–5V', fields: [{ key: 'pin', label: 'Signal Pin', type: 'text' }, { key: 'vcc', label: 'VCC', type: 'select', options: ['5V', '3.3V', 'Unconnected'], def: '5V' }, { key: 'gnd', label: 'GND', type: 'select', options: ['GND', 'Unconnected'], def: 'GND' }] },
    router: { specs: 'Cisco IOS Router · Gi0/0, Gi0/1, S0/0/0', fields: [{ key: 'pin', label: 'Interface', type: 'text' }, { key: 'ip', label: 'IPv4 Address', type: 'text', def: '192.168.1.1' }, { key: 'mask', label: 'Subnet Mask', type: 'text', def: '255.255.255.0' }, { key: 'routing', label: 'Routing', type: 'select', options: ['Static', 'OSPF', 'RIPv2', 'EIGRP'], def: 'OSPF' }] },
    switch: { specs: 'Cisco 2960 L2 Switch · 24x Fa + 2x Gi · PVST+', fields: [{ key: 'pin', label: 'Port', type: 'text' }, { key: 'vlan', label: 'VLAN ID', type: 'text', def: '1' }, { key: 'portMode', label: 'Switchport Mode', type: 'select', options: ['Access', 'Trunk'], def: 'Access' }, { key: 'speed', label: 'Speed/Duplex', type: 'select', options: ['100/Full', '1000/Full', 'Auto'], def: 'Auto' }] },
    l3switch: { specs: 'Cisco 3560 Multilayer Switch · SVI + Inter-VLAN Routing', fields: [{ key: 'pin', label: 'Port', type: 'text' }, { key: 'ip', label: 'SVI IP', type: 'text', def: '192.168.10.1' }, { key: 'vlan', label: 'VLAN ID', type: 'text', def: '10' }, { key: 'ipRouting', label: 'IP Routing', type: 'select', options: ['Enabled', 'Disabled'], def: 'Enabled' }] },
    hub: { specs: 'Ethernet Hub · Layer 1 Half-Duplex Repeater', fields: [{ key: 'pin', label: 'Port', type: 'text' }] },
    ap: { specs: '802.11ac Dual-Band Access Point · 2.4 / 5 GHz', fields: [{ key: 'pin', label: 'Radio', type: 'text' }, { key: 'ssid', label: 'SSID', type: 'text', def: 'Corp-WiFi' }, { key: 'security', label: 'Security', type: 'select', options: ['WPA2-PSK', 'WPA3-SAE', 'Open'], def: 'WPA2-PSK' }, { key: 'channel', label: 'Channel', type: 'select', options: ['1', '6', '11', '36', '149'], def: '6' }] },
    firewall: { specs: 'Cisco ASA / NGFW · Inside / Outside / DMZ · Stateful + NAT', fields: [{ key: 'pin', label: 'Interface', type: 'text' }, { key: 'ip', label: 'Outside IP', type: 'text', def: '203.0.113.2' }, { key: 'nat', label: 'NAT', type: 'select', options: ['PAT/Overload', 'Static', 'Disabled'], def: 'PAT/Overload' }, { key: 'policy', label: 'ACL Policy', type: 'select', options: ['Inspect + Permit', 'Deny All'], def: 'Inspect + Permit' }] },
    server: { specs: 'Network Server · NIC0 · HTTP/HTTPS/DNS/DHCP/SSH', fields: [{ key: 'pin', label: 'NIC', type: 'text' }, { key: 'ip', label: 'IPv4 Address', type: 'text', def: '192.168.1.10' }, { key: 'mask', label: 'Subnet Mask', type: 'text', def: '255.255.255.0' }, { key: 'gateway', label: 'Gateway', type: 'text', def: '192.168.1.1' }, { key: 'service', label: 'Primary Service', type: 'select', options: ['HTTP :80', 'HTTPS :443', 'DHCP', 'DNS :53', 'SSH :22'], def: 'HTTPS :443' }] },
    pc: { specs: 'Workstation Host · Eth0 · IPv4 / DHCP', fields: [{ key: 'pin', label: 'NIC', type: 'text' }, { key: 'ipMode', label: 'IP Config', type: 'select', options: ['DHCP', 'Static'], def: 'DHCP' }, { key: 'ip', label: 'IPv4 Address', type: 'text', def: '192.168.1.101' }, { key: 'mask', label: 'Subnet Mask', type: 'text', def: '255.255.255.0' }, { key: 'gateway', label: 'Gateway', type: 'text', def: '192.168.1.1' }] },
    printer: { specs: 'Network Laser Printer · IPP / LPD / JetDirect :9100', fields: [{ key: 'pin', label: 'NIC', type: 'text' }, { key: 'ip', label: 'IPv4 Address', type: 'text', def: '192.168.1.50' }, { key: 'gateway', label: 'Gateway', type: 'text', def: '192.168.1.1' }] },
    ipphone: { specs: 'Cisco IP Phone 7960 · PoE 802.3af · SCCP/SIP · Voice VLAN', fields: [{ key: 'pin', label: 'Port', type: 'text' }, { key: 'vlan', label: 'Voice VLAN', type: 'text', def: '20' }, { key: 'ext', label: 'Extension', type: 'text', def: '1001' }] },
    cloud: { specs: 'ISP / WAN Cloud · Public ASN & Encapsulation', fields: [{ key: 'pin', label: 'Link', type: 'text' }, { key: 'encap', label: 'Encapsulation', type: 'select', options: ['Ethernet', 'PPP', 'Frame-Relay', 'MPLS'], def: 'Ethernet' }] },
    modem: { specs: 'Fiber ONT / Cable Modem · PON0 · Bridge/Router', fields: [{ key: 'pin', label: 'Uplink', type: 'text' }, { key: 'mode', label: 'Mode', type: 'select', options: ['Bridge', 'Router + NAT'], def: 'Bridge' }] },
  };

  function renderLabInspector() {
    const box = el('labInspector');
    if (!box || !labCircuit) return;
    if (!labSelected) {
      box.hidden = true;
      return;
    }
    let title = '';
    let specObj = null;
    let targetObj = null;
    if (labSelected.kind === 'board' && labCircuit.board) {
      title = labCircuit.board;
      specObj = LAB_BOARD_SPECS[labCircuit.board] || { specs: 'Microcontroller Board', fields: [] };
      targetObj = labCircuit.boardConfig || (labCircuit.boardConfig = {});
    } else if (labSelected.kind === 'part') {
      const part = (labCircuit.parts || []).find((p) => p.id === labSelected.id);
      if (!part) {
        labSelected = null;
        box.hidden = true;
        return;
      }
      title = `${part.label} (${part.pin})`;
      const lbl = `${part.id || ''} ${part.label || ''}`.toLowerCase();
      const specKey =
        part.type !== 'sensor'
          ? part.type
          : /\bpir|motion\b/.test(lbl)
            ? 'pir'
            : /\bultra|hc-sr04\b/.test(lbl)
              ? 'ultrasonic'
              : /\bir\b/.test(lbl)
                ? 'ir'
                : /\bldr|light\b/.test(lbl)
                  ? 'ldr'
                  : /\bmq-?2|gas\b/.test(lbl)
                    ? 'mq2'
                    : 'sensor';
      specObj = LAB_PART_SPECS[specKey] || LAB_PART_SPECS.sensor;
      targetObj = part;
    } else {
      box.hidden = true;
      return;
    }

    const netTypeSet = new Set(['router', 'switch', 'l3switch', 'hub', 'ap', 'firewall', 'server', 'pc', 'printer', 'ipphone', 'cloud', 'modem']);
    const isNetCompatible = (srcType, dstType) => {
      const infra = new Set(['switch', 'l3switch', 'hub', 'router', 'firewall']);
      if (srcType === 'cloud') return ['router', 'firewall', 'modem'].includes(dstType);
      if (dstType === 'cloud') return ['router', 'firewall', 'modem'].includes(srcType);
      if (srcType === 'switch' || srcType === 'l3switch' || srcType === 'hub') return dstType !== 'cloud';
      if (srcType === 'router' || srcType === 'firewall' || srcType === 'modem') return true;
      if (srcType === 'ipphone') return infra.has(dstType) || dstType === 'pc';
      if (srcType === 'pc') return infra.has(dstType) || dstType === 'ap' || dstType === 'ipphone';
      return infra.has(dstType) || dstType === 'ap';
    };
    let connectHtml = '';
    if (labSelected.kind === 'part' && netTypeSet.has(targetObj.type)) {
      const others = (labCircuit.parts || []).filter(
        (o) => netTypeSet.has(o.type) && o.id !== targetObj.id && isNetCompatible(targetObj.type, o.type)
      );
      const curConn = targetObj.connectTo ?? '';
      const connOpts = [
        `<option value=""${curConn === '' ? ' selected' : ''}>Auto (Switch / Router)</option>`,
        `<option value="none"${curConn === 'none' ? ' selected' : ''}>None (Unconnected)</option>`,
        ...others.map((o) => `<option value="${escapeHtml(o.id)}"${curConn === o.id ? ' selected' : ''}>${escapeHtml(o.label)} (${escapeHtml(o.pin)})</option>`),
      ].join('');
      connectHtml = `<label class="lab-inspector-field"><span>Connect To</span><select data-insp-key="connectTo">${connOpts}</select></label>`;
    }

    const fieldsHtml = connectHtml + (specObj.fields || [])
      .map((f) => {
        const val = targetObj[f.key] ?? f.def ?? '';
        if (f.type === 'select') {
          const opts = (f.options || [])
            .map((o) => `<option value="${escapeHtml(o)}"${String(val) === String(o) ? ' selected' : ''}>${escapeHtml(o)}</option>`)
            .join('');
          return `<label class="lab-inspector-field"><span>${escapeHtml(f.label)}</span><select data-insp-key="${escapeHtml(f.key)}">${opts}</select></label>`;
        }
        return `<label class="lab-inspector-field"><span>${escapeHtml(f.label)}</span><input type="text" value="${escapeHtml(String(val))}" data-insp-key="${escapeHtml(f.key)}" /></label>`;
      })
      .join('');

    const plainExplain = {
      board: 'Main microcontroller board: runs your sketch.ino code and supplies 5V / 3.3V power and GND to sensors & outputs.',
      led: 'Lights up when the connected pin goes HIGH. Always use a 220 Ω resistor so it does not burn out.',
      bulb: 'High-power light/relay load. Needs a relay or MOSFET driver rather than direct MCU power.',
      temp: 'Measures ambient temperature (°C) and sends digital readings to your board.',
      button: 'Momentary switch: reads LOW when pressed (with INPUT_PULLUP) and HIGH when released.',
      pot: 'Rotary knob that outputs a variable voltage (0–100%) to an analog pin.',
      buzzer: 'Emits a tone/beep when powered or pulsed by a digital/PWM pin.',
      servo: 'Rotates its arm to an exact angle (0–180°) from a PWM signal.',
      motor: 'Spins when powered; always drive through a transistor/MOSFET or H-bridge.',
      sensor: 'Detects motion, distance, light, or obstacles and triggers a digital signal.',
      lcd: '16×2 character display wired over I2C (0x27) to show sensor values and status text.',
      oled: '128×64 pixel OLED screen wired over I2C (0x3C) for crisp text and graphs.',
      router: 'Routes IP packets between different networks/subnets using IP addresses.',
      switch: 'Connects multiple local devices on the same LAN using MAC addresses.',
      l3switch: 'Multilayer switch: performs both Layer 2 switching and Layer 3 inter-VLAN IP routing.',
      hub: 'Layer 1 repeater that broadcasts incoming Ethernet frames to all ports.',
      ap: 'Wireless Access Point bridging Wi-Fi devices onto the wired Ethernet LAN.',
      firewall: 'Inspects and filters network traffic between Inside, Outside, and DMZ zones using ACLs & NAT.',
      server: 'Network host serving HTTP/HTTPS, DNS, DHCP, or SSH services on NIC0.',
      pc: 'Client workstation connected via Ethernet (Eth0) using DHCP or static IPv4.',
      printer: 'Networked laser printer reachable over IPP/JetDirect (:9100).',
      ipphone: 'VoIP desk phone (PoE 802.3af) with built-in 2-port switch (SW/PC) and Voice VLAN.',
      cloud: 'External ISP / WAN network cloud representing upstream internet routing.',
      modem: 'Fiber ONT / Broadband modem bridging your router to the ISP WAN link.',
    }[labSelected.kind === 'board' ? 'board' : (targetObj.type || 'sensor')] || 'Hardware / network component.';

    box.hidden = false;
    box.innerHTML = `
      <div class="lab-inspector-head">
        <div>
          <strong>${escapeHtml(title)}</strong>
          <div class="lab-inspector-specs">${labBeginnerMode ? escapeHtml(plainExplain) : escapeHtml(specObj.specs)}</div>
        </div>
        <div style="display:flex;gap:6px">
          <button type="button" class="quiet-chip" id="labInspRemoveBtn">Remove</button>
          <button type="button" class="quiet-chip" id="labInspCloseBtn">Close</button>
        </div>
      </div>
      <details ${labBeginnerMode ? '' : 'open'}>
        <summary style="cursor:pointer;font-size:11.5px;color:var(--text-muted)">Technical settings &amp; pinout</summary>
        <div class="lab-inspector-grid" style="margin-top:8px">${fieldsHtml}</div>
      </details>
    `;

    box.querySelectorAll('[data-insp-key]').forEach((ctrl) => {
      const getLiveTarget = () =>
        labSelected?.kind === 'board'
          ? (labCircuit.boardConfig || (labCircuit.boardConfig = {}))
          : (labCircuit.parts || []).find((p) => p.id === labSelected?.id) || targetObj;
      ctrl.addEventListener('input', () => {
        labStateVersion += 1;
        const live = getLiveTarget();
        if (live) live[ctrl.dataset.inspKey] = ctrl.value;
        renderCircuitBoard();
      });
      ctrl.addEventListener('change', () => {
        labStateVersion += 1;
        const live = getLiveTarget();
        if (live) {
          live[ctrl.dataset.inspKey] = ctrl.value;
          if (ctrl.dataset.inspKey === 'connectTo' && ctrl.value && ctrl.value !== 'none') {
            const dst = (labCircuit.parts || []).find((o) => o.id === ctrl.value);
            if (dst && Number.isFinite(Number(dst.x)) && Number.isFinite(Number(dst.y))) {
              const nextY = Number(dst.y) < 160 ? Number(dst.y) + 95 : Number(dst.y) - 95;
              live.x = Math.max(8, Math.min(536, Number(dst.x)));
              live.y = Math.max(12, Math.min(255, nextY));
            }
          }
        }
        renderLabControls();
        renderCircuitBoard();
      });
    });
    el('labInspCloseBtn')?.addEventListener('click', () => {
      labSelected = null;
      box.hidden = true;
      renderCircuitBoard();
    });
    el('labInspRemoveBtn')?.addEventListener('click', () => {
      if (labSelected?.kind === 'board') {
        labCircuit.board = '';
      } else if (labSelected?.kind === 'part') {
        labCircuit.parts = (labCircuit.parts || []).filter((p) => p.id !== labSelected.id);
        labCircuit.rules = (labCircuit.rules || []).filter((r) => r.inputId !== labSelected.id && r.targetId !== labSelected.id);
      }
      labSelected = null;
      box.hidden = true;
      renderLabControls();
      renderCircuitBoard();
    });
  }

  function renderLabControls() {
    const bar = el('labControlsBar');
    if (!bar || !labCircuit) return;
    const netTypes = new Set(['router', 'switch', 'l3switch', 'hub', 'ap', 'firewall', 'server', 'pc', 'printer', 'ipphone', 'cloud', 'modem']);
    const controls = [];
    for (const p of labCircuit.parts || []) {
      if (p.type === 'temp') {
        controls.push(`
          <label style="display:flex;align-items:center;gap:8px">
            <span>${escapeHtml(p.label)}:</span>
            <input type="range" min="0" max="60" value="${Number(p.value ?? 24)}" data-lab-temp="${escapeHtml(p.id)}" />
            <span class="mono" data-lab-temp-val="${escapeHtml(p.id)}">${Number(p.value ?? 24)}°C</span>
          </label>
        `);
      } else if (p.type === 'pot') {
        controls.push(`
          <label style="display:flex;align-items:center;gap:8px">
            <span>${escapeHtml(p.label)}:</span>
            <input type="range" min="0" max="100" value="${Number(p.value ?? 50)}" data-lab-pot="${escapeHtml(p.id)}" />
            <span class="mono" data-lab-pot-val="${escapeHtml(p.id)}">${Number(p.value ?? 50)}%</span>
          </label>
        `);
      } else if (p.type === 'button') {
        controls.push(`
          <button type="button" class="quiet-chip" data-lab-btn="${escapeHtml(p.id)}">${p.pressed ? 'Release Button' : 'Press Button'}</button>
        `);
      } else if (p.type === 'sensor') {
        controls.push(`
          <button type="button" class="quiet-chip" data-lab-sensor="${escapeHtml(p.id)}">${escapeHtml(p.label)}: ${p.triggered ? 'Triggered' : 'Clear'}</button>
        `);
      } else if (netTypes.has(p.type)) {
        controls.push(`
          <button type="button" class="quiet-chip" data-lab-net="${escapeHtml(p.id)}">${escapeHtml(p.label)}: ${p.active ? 'Link UP' : 'Down'}</button>
        `);
      }
    }
    bar.hidden = controls.length === 0;
    bar.innerHTML = controls.join('');
    const pingBtn = el('labPingTestBtn');
    if (pingBtn) {
      pingBtn.hidden = !(labCircuit.parts || []).some((p) => netTypes.has(p.type));
    }
    bar.querySelectorAll('[data-lab-net]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const part = labCircuit.parts.find((x) => x.id === btn.dataset.labNet);
        if (part) {
          part.active = !part.active;
          btn.textContent = `${part.label}: ${part.active ? 'Link UP' : 'Down'}`;
          appendLabSerial(`NET ${part.label} (${part.pin}) -> ${part.active ? 'LINK UP / TX' : 'LINK DOWN'}`);
          renderCircuitBoard();
        }
      });
    });
    bar.querySelectorAll('[data-lab-temp]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const part = labCircuit.parts.find((x) => x.id === inp.dataset.labTemp);
        if (part) {
          part.value = Number(inp.value);
          const lbl = bar.querySelector(`[data-lab-temp-val="${inp.dataset.labTemp}"]`);
          if (lbl) lbl.textContent = `${part.value}°C`;
          evaluateCircuitTick();
        }
      });
    });
    bar.querySelectorAll('[data-lab-pot]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const part = labCircuit.parts.find((x) => x.id === inp.dataset.labPot);
        if (part) {
          part.value = Number(inp.value);
          const lbl = bar.querySelector(`[data-lab-pot-val="${inp.dataset.labPot}"]`);
          if (lbl) lbl.textContent = `${part.value}%`;
          evaluateCircuitTick();
        }
      });
    });
    bar.querySelectorAll('[data-lab-btn]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const part = labCircuit.parts.find((x) => x.id === btn.dataset.labBtn);
        if (part) {
          part.pressed = !part.pressed;
          btn.textContent = part.pressed ? 'Release Button' : 'Press Button';
          evaluateCircuitTick();
        }
      });
    });
    bar.querySelectorAll('[data-lab-sensor]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const part = labCircuit.parts.find((x) => x.id === btn.dataset.labSensor);
        if (part) {
          part.triggered = !part.triggered;
          btn.textContent = `${part.label}: ${part.triggered ? 'Triggered' : 'Clear'}`;
          evaluateCircuitTick();
        }
      });
    });
  }

  function renderLabWiringAndGuide(wiring, guide, tickMode) {
    const banner = el('labWiringBanner');
    if (banner && wiring) {
      const errs = wiring.errors || [];
      const warns = wiring.warnings || [];
      if (errs.length === 0 && warns.length === 0) {
        banner.hidden = true;
        banner.dataset.sig = '';
      } else {
        banner.hidden = false;
        banner.className = `lab-wiring-banner${errs.length ? ' has-errors' : ''}`;
        const items = [...errs.map((e) => `Error: ${e.message}`), ...warns.map((w) => `Warning: ${w.message}`)];
        const firstFix = errs.find((e) => e.fixCommand) || warns.find((w) => w.fixField);
        const sig = JSON.stringify({ items, hasFix: Boolean(firstFix) });
        if (banner.dataset.sig !== sig) {
          banner.dataset.sig = sig;
          banner.innerHTML = `
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
              <strong>Wiring Checker (${errs.length} error, ${warns.length} warning)</strong>
              <button type="button" class="quiet-chip" id="labExplainFixWiringBtn">Explain &amp; Fix</button>
            </div>
            ${items.map((txt) => `<div>• ${escapeHtml(txt)}</div>`).join('')}
          `;
          el('labExplainFixWiringBtn')?.addEventListener('click', () => {
          let dlg = el('labExplainFixModal');
          if (!dlg) {
            dlg = document.createElement('dialog');
            dlg.id = 'labExplainFixModal';
            dlg.className = 'modal';
            dlg.style.maxWidth = '540px';
            document.body.appendChild(dlg);
          }
          const explainWhy = (item) => {
            const id = String(item.id || '');
            if (id.startsWith('led-resistor')) return 'Without a 220 Ω series resistor, an LED draws excessive current (~100+ mA) and can burn out both the LED and the microcontroller GPIO pin.';
            if (id.startsWith('driver-')) return 'DC motors and high-load bulbs draw far more than the 40 mA GPIO limit and generate inductive voltage spikes; use an NPN/MOSFET driver or 5V relay + flyback diode.';
            if (id.startsWith('pin-conflict')) return 'Two components on the same pin cause signal collisions and erratic readings. Move one component to a free pin.';
            if (id.startsWith('vcc-open') || id.startsWith('gnd-open')) return 'Components need a complete power loop (VCC + common GND) to power up and reference logic levels.';
            if (id.startsWith('voltage-')) return 'Connecting 5V logic directly to a 3.3V board (ESP32/Pico/STM32) can damage the GPIO pin without a level shifter.';
            if (id === 'missing-board') return 'Add a microcontroller board (e.g. Arduino Uno or ESP32) to provide power, GPIO pins, and run your firmware.';
            return 'Review the highlighted component settings in the right Inspector.';
          };
          const issueRows = [
            ...errs.map((e) => `<div style="display:flex;flex-direction:column;gap:4px;padding:10px 12px;border-radius:8px;background:rgba(229,83,75,0.1);border:1px solid rgba(229,83,75,0.3)"><div style="display:flex;gap:8px;align-items:flex-start"><span class="mono" style="color:#ff7b72;font-weight:700;font-size:11px;margin-top:2px">ERROR</span><span style="font-size:12.5px;line-height:1.45">${escapeHtml(e.message)}</span></div><div style="font-size:11.5px;color:var(--text-secondary);padding-left:46px">${escapeHtml(explainWhy(e))}</div></div>`),
            ...warns.map((w) => `<div style="display:flex;flex-direction:column;gap:4px;padding:10px 12px;border-radius:8px;background:rgba(212,163,89,0.1);border:1px solid rgba(212,163,89,0.3)"><div style="display:flex;gap:8px;align-items:flex-start"><span class="mono" style="color:var(--accent);font-weight:700;font-size:11px;margin-top:2px">WARN</span><span style="font-size:12.5px;line-height:1.45">${escapeHtml(w.message)}</span></div><div style="font-size:11.5px;color:var(--text-secondary);padding-left:42px">${escapeHtml(explainWhy(w))}</div></div>`),
          ].join('');
          const fixableFields = [...errs, ...warns].filter((x) => x.fixField && x.partId);
          const fixCmdItem = [...errs, ...warns].find((x) => x.fixCommand);
          const fixLabels = [
            ...(fixCmdItem ? [fixCmdItem.fixCommand] : []),
            ...fixableFields.map((x) => `Set ${x.fixField.key} = ${x.fixField.value}`),
          ];
          const hasFix = fixLabels.length > 0;
          dlg.innerHTML = `
            <div class="modal-card" style="gap:14px">
              <div class="modal-head">
                <h2 style="margin:0;font-size:15px">Wiring Diagnostics &amp; Fix</h2>
                <button type="button" class="icon-btn" id="labFixCloseBtn" aria-label="Close">✕</button>
              </div>
              <div style="display:flex;flex-direction:column;gap:8px">${issueRows}</div>
              ${hasFix ? `
                <div style="padding:10px 12px;border-radius:8px;background:var(--bg);border:1px solid var(--border);display:flex;flex-direction:column;gap:4px">
                  <span style="font-size:11px;text-transform:uppercase;letter-spacing:0.04em;color:var(--text-muted)">Proposed Auto-Fix</span>
                  <code class="mono" style="font-size:12.5px;color:var(--accent)">${escapeHtml(fixLabels.join(' · '))}</code>
                </div>
              ` : ''}
              <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:2px">
                <button type="button" class="subtle-btn" id="labFixCancelBtn">Close</button>
                ${hasFix ? `<button type="button" class="primary-btn" id="labFixApplyBtn">Apply Fix</button>` : `<button type="button" class="primary-btn" id="labFixAskBtn">Log to Agent</button>`}
              </div>
            </div>
          `;
          dlg.showModal();
          el('labFixCloseBtn')?.addEventListener('click', () => dlg.close());
          el('labFixCancelBtn')?.addEventListener('click', () => dlg.close());
          el('labFixApplyBtn')?.addEventListener('click', async () => {
            dlg.close();
            labStateVersion += 1;
            banner.dataset.sig = '';
            for (const f of fixableFields) {
              const part = (labCircuit?.parts || []).find((p) => p.id === f.partId);
              if (part) part[f.fixField.key] = f.fixField.value;
            }
            if (fixCmdItem?.fixCommand) {
              await runLabCommand(fixCmdItem.fixCommand);
            } else {
              renderLabInspector();
              await evaluateCircuitTick({ force: true });
            }
            appendLabLog('Agent', `Applied fix: ${fixLabels.join(', ')}. ${[...errs, ...warns].map((x) => explainWhy(x)).join(' ')}`);
            showCompletionToast('Wiring fixed', fixLabels.join(', '));
          });
          el('labFixAskBtn')?.addEventListener('click', () => {
            dlg.close();
            setLabTab('agent');
            appendLabLog('Agent', [...errs, ...warns].map((x) => `${x.message} — ${explainWhy(x)}`).join('\n'));
          });
        });
        }
      }
    }

    const guidePanel = el('labGuidePanel');
    if (guidePanel && guide) {
      const bomHtml = (guide.bom || []).map((b) => `<li>${escapeHtml(b)}</li>`).join('') || '<li>No parts placed yet.</li>';
      const stepsHtml = (guide.steps || []).map((s) => `<li>${escapeHtml(s)}</li>`).join('') || '<li>Add parts to see wiring steps.</li>';
      const maBadge = wiring?.estimatedMa ? `<div class="mono" style="font-size:11.5px;color:var(--text-muted);margin-bottom:6px">Estimated Load: ~${wiring.estimatedMa} mA</div>` : '';
      guidePanel.innerHTML = `
        ${maBadge}
        <div><strong>Parts List (BOM)</strong><ul style="margin:4px 0 0 16px;padding:0">${bomHtml}</ul></div>
        <div><strong>Wiring Steps</strong><ol style="margin:4px 0 0 16px;padding:0">${stepsHtml}</ol></div>
      `;
    }

    const st = el('labSimStatus');
    if (st) {
      if (labHwVerified) {
        st.textContent = 'Verified on Hardware';
        st.className = 'status-pill verified';
      } else if (wiring && wiring.errors?.length) {
        st.textContent = 'Wiring Warning';
        st.className = 'status-pill failed';
      } else if (!labRunning) {
        st.textContent = 'Paused';
        st.className = 'status-pill simulated';
      } else if (tickMode === 'firmware' || tickMode === 'rules') {
        st.textContent = 'Tested in Simulation';
        st.className = 'status-pill verified';
      } else {
        st.textContent = 'Drafted';
        st.className = 'status-pill simulated';
      }
    }
  }

  let labStateVersion = 0;

  async function evaluateCircuitTick({ force = false } = {}) {
    if (!labCircuit || (!force && (!labRunning || labTickBusy))) return;
    labTickBusy = true;
    const tickVer = labStateVersion;
    try {
      labBlinkPhase = !labBlinkPhase;
      const res = await api('/api/circuit/tick', {
        method: 'POST',
        body: JSON.stringify({ circuit: labCircuit, blinkPhase: labBlinkPhase }),
      });
      if (tickVer !== labStateVersion) return;
      if (Array.isArray(res.circuit?.parts)) {
        const byId = new Map(res.circuit.parts.map((sp) => [sp.id, sp]));
        for (const lp of labCircuit.parts || []) {
          const sp = byId.get(lp.id);
          if (sp) {
            if ('active' in sp) lp.active = sp.active;
            if ('angle' in sp) lp.angle = sp.angle;
          }
        }
      }
      renderLabWiringAndGuide(res.wiring, res.guide, res.tick?.mode);
      for (const line of res.tick?.serialLines || []) {
        appendLabSerial(line);
      }
      const summaryKey = (labCircuit.parts || [])
        .map((p) => `${p.id}:${p.type === 'temp' || p.type === 'pot' ? p.value : p.type === 'servo' ? p.angle : p.active || p.pressed || p.triggered ? 1 : 0}`)
        .join('|');
      if (summaryKey !== labLastSerialKey) {
        labLastSerialKey = summaryKey;
        const tempP = (labCircuit.parts || []).find((p) => p.type === 'temp');
        const ledP = (labCircuit.parts || []).find((p) => p.type === 'led' || p.type === 'bulb');
        const msg = `${tempP ? `TEMP=${tempP.value}°C ` : ''}${ledP ? `${ledP.type.toUpperCase()}(${ledP.pin})=${ledP.active ? 'HIGH' : 'LOW'}` : ''}`.trim();
        if (msg) appendLabSerial(msg);
      }
      if (!labDragging) renderCircuitBoard();
    } catch {
      // ignore transient tick errors
    } finally {
      labTickBusy = false;
    }
  }

  function setCodingTopbarVisible(visible) {
    ['openFilesBtn', 'runPreviewBtn', 'openGitDiffBtn', 'toggleTerminalBtn', 'openMindMapBtn', 'compactBtn', 'exportChatBtn'].forEach((id) => {
      const b = el(id);
      if (b) {
        b.hidden = !visible;
        b.style.display = visible ? '' : 'none';
      }
    });
    if (el('roomModeSeg')) {
      el('roomModeSeg').hidden = !visible;
      el('roomModeSeg').style.display = visible ? '' : 'none';
    }
  }

  async function openCircuitLab() {
    applyLabLayout();
    setCodingTopbarVisible(false);
    document.querySelector('.chat-pane').hidden = true;
    el('circuitLabPane').hidden = false;
    if (state.data) state.data.activeDivision = 'electronics';
    renderSidebar();
    if (!labCircuit) {
      const res = await api('/api/circuit');
      labCircuit = res.circuit;
      appendLabLog('Agent', 'Circuit & Net Lab ready. Give a command (e.g. "Blink red LED when temp > 30C") or drag parts onto the canvas.');
    }
    renderLabControls();
    evaluateCircuitTick();
    if (labTickTimer) clearInterval(labTickTimer);
    labTickTimer = setInterval(evaluateCircuitTick, 350);
  }

  function closeCircuitLab() {
    setCodingTopbarVisible(true);
    el('circuitLabPane').hidden = true;
    document.querySelector('.chat-pane').hidden = false;
    if (state.data) state.data.activeDivision = 'coding';
    renderSidebar();
    if (labTickTimer) {
      clearInterval(labTickTimer);
      labTickTimer = null;
    }
  }

  el('labSwapSidesBtn')?.addEventListener('click', () => {
    const cur = el('circuitLabPane')?.classList.contains('swap-sides');
    try {
      localStorage.setItem('kestrel.labLayout', cur ? 'default' : 'swap');
    } catch {
      // ignore
    }
    applyLabLayout();
  });
  el('labToggleRunBtn')?.addEventListener('click', () => {
    labRunning = !labRunning;
    el('labToggleRunBtn').textContent = labRunning ? 'Pause' : 'Run';
    const st = el('labSimStatus');
    if (st) {
      st.textContent = labRunning ? 'Running' : 'Paused';
      st.className = `status-pill ${labRunning ? 'verified' : 'simulated'}`;
    }
    renderCircuitBoard();
  });
  el('labSaveWorkspaceBtn')?.addEventListener('click', async () => {
    if (!labCircuit) return;
    let res = await api('/api/circuit/save', { method: 'POST', body: JSON.stringify({ circuit: labCircuit }) });
    if (res.needsConfirm) {
      const ok = window.confirm(`Overwrite existing ${(res.existing || []).join(' and ')} in workspace?`);
      if (!ok) return;
      res = await api('/api/circuit/save', { method: 'POST', body: JSON.stringify({ circuit: labCircuit, overwrite: true }) });
    }
    if (res.ok) showCompletionToast('Circuit saved', (res.files || []).join(', '));
  });
  function setLabTab(tabName) {
    const body = el('labDrawerBody');
    if (body) body.hidden = false;
    if (el('labDrawerToggleBtn')) el('labDrawerToggleBtn').textContent = '▾ Hide';
    document.querySelectorAll('[data-lab-tab]').forEach((b) => {
      const active = b.dataset.labTab === tabName;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('[data-lab-panel]').forEach((p) => {
      p.hidden = p.dataset.labPanel !== tabName;
    });
  }

  document.querySelectorAll('[data-lab-tab]').forEach((btn) => {
    btn.addEventListener('click', () => setLabTab(btn.dataset.labTab));
  });

  el('labDrawerToggleBtn')?.addEventListener('click', () => {
    const body = el('labDrawerBody');
    if (!body) return;
    body.hidden = !body.hidden;
    el('labDrawerToggleBtn').textContent = body.hidden ? '▴ Show' : '▾ Hide';
  });

  el('collapseSidebarBtn')?.addEventListener('click', () => {
    document.querySelector('.app-shell')?.classList.toggle('sidebar-collapsed');
  });

  el('labFitBtn')?.addEventListener('click', () => {
    lab3d?.fitAll();
  });

  let labPanMode = false;
  el('labPanModeBtn')?.addEventListener('click', () => {
    labPanMode = !labPanMode;
    lab3d?.setPanMode(labPanMode);
    const btn = el('labPanModeBtn');
    if (btn) {
      btn.setAttribute('aria-pressed', String(labPanMode));
      btn.style.borderColor = labPanMode ? 'var(--accent)' : '';
      btn.style.color = labPanMode ? 'var(--accent)' : '';
    }
  });

  const toggleLabMenu = (btnId, menuId) => {
    const btn = el(btnId);
    const menu = el(menuId);
    if (!btn || !menu) return;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = menu.hidden;
      if (el('labTemplatesMenu')) el('labTemplatesMenu').hidden = true;
      if (el('labMoreMenu')) el('labMoreMenu').hidden = true;
      if (el('topbarMoreMenu')) el('topbarMoreMenu').hidden = true;
      menu.hidden = !willOpen;
      btn.setAttribute('aria-expanded', String(willOpen));
    });
  };
  toggleLabMenu('labTemplatesBtn', 'labTemplatesMenu');
  toggleLabMenu('labMoreBtn', 'labMoreMenu');
  document.addEventListener('click', () => {
    if (el('labTemplatesMenu')) el('labTemplatesMenu').hidden = true;
    if (el('labMoreMenu')) el('labMoreMenu').hidden = true;
  });

  let labCatFilter = 'all';
  function filterLabParts() {
    const q = String(el('labPartSearch')?.value || '').trim().toLowerCase();
    el('labDeviceTray')?.querySelectorAll('[data-tray-cat]').forEach((grp) => {
      const catMatch = labCatFilter === 'all' || grp.dataset.trayCat === labCatFilter;
      let visibleCount = 0;
      grp.querySelectorAll('.lab-device-chip').forEach((chip) => {
        const text = `${chip.textContent} ${chip.dataset.deviceId || ''} ${chip.dataset.deviceKind || ''}`.toLowerCase();
        const show = catMatch && (!q || text.includes(q));
        chip.hidden = !show;
        if (show) visibleCount += 1;
      });
      grp.hidden = visibleCount === 0;
    });
  }
  el('labPartSearch')?.addEventListener('input', filterLabParts);
  document.querySelectorAll('[data-lab-cat]').forEach((btn) => {
    btn.addEventListener('click', () => {
      labCatFilter = btn.dataset.labCat || 'all';
      document.querySelectorAll('[data-lab-cat]').forEach((b) => b.classList.toggle('active', b === btn));
      filterLabParts();
    });
  });

  async function runLabCommand(cmdText) {
    const clean = String(cmdText || '').trim();
    if (!clean) return;
    pushLabHistory(clean.slice(0, 28));
    labHwVerified = false;
    setLabTab('agent');
    appendLabLog('You', clean);
    const res = await api('/api/circuit/command', {
      method: 'POST',
      body: JSON.stringify({ command: clean, circuit: labCircuit }),
    });
    if (res.circuit) labCircuit = res.circuit;
    appendLabLog('Agent', res.summary || 'Updated circuit.');
    renderLabControls();
    evaluateCircuitTick();
  }
  el('labFirmwarePreview')?.addEventListener('input', (e) => {
    if (!labCircuit) return;
    labCircuit.firmware = e.target.value;
    labHwVerified = false;
  });
  el('labBeginnerBtn')?.addEventListener('click', () => {
    labBeginnerMode = !labBeginnerMode;
    if (el('labBeginnerState')) el('labBeginnerState').textContent = labBeginnerMode ? 'ON' : 'OFF';
    el('labBeginnerBtn').setAttribute('aria-pressed', String(labBeginnerMode));
    renderLabInspector();
  });
  el('labMarkVerifiedBtn')?.addEventListener('click', () => {
    labHwVerified = !labHwVerified;
    if (el('labMoreMenu')) el('labMoreMenu').hidden = true;
    evaluateCircuitTick();
  });
  el('labHistorySelect')?.addEventListener('change', (e) => {
    const idx = Number(e.target.value);
    if (!Number.isInteger(idx) || !labHistory[idx]) return;
    labCircuit = JSON.parse(JSON.stringify(labHistory[idx].snapshot));
    labHwVerified = false;
    renderLabControls();
    renderLabInspector();
    evaluateCircuitTick();
  });
  document.querySelectorAll('[data-lab-template]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (el('labTemplatesMenu')) el('labTemplatesMenu').hidden = true;
      pushLabHistory(`Before ${btn.dataset.labTemplate}`);
      const res = await api(`/api/circuit/template?name=${encodeURIComponent(btn.dataset.labTemplate)}`);
      if (res.circuit) labCircuit = res.circuit;
      labHwVerified = false;
      appendLabLog('Template', `Loaded ${btn.textContent}`);
      renderLabControls();
      renderLabWiringAndGuide(res.wiring, res.guide, 'firmware');
      evaluateCircuitTick();
    });
  });

  // --- Coding Workstation: File Explorer, Editor & One-Click Run & Preview ---
  let activeFePath = '';
  async function openFileExplorer({ autoRun = false } = {}) {
    const dlg = el('fileExplorerModal');
    if (!dlg) return;
    dlg.showModal();
    const listEl = el('feFileList');
    if (listEl) {
      listEl.innerHTML = '<div class="mono" style="font-size:11.5px;color:var(--text-muted)">Loading files…</div>';
      try {
        const res = await api('/api/files/list');
        listEl.innerHTML = '';
        for (const rel of res.files || []) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = `fe-file-item mono${activeFePath === rel ? ' active' : ''}`;
          btn.textContent = rel;
          btn.addEventListener('click', async () => {
            const fRes = await api(`/api/files/read?path=${encodeURIComponent(rel)}`);
            activeFePath = fRes.path;
            if (el('feActivePath')) el('feActivePath').textContent = activeFePath;
            if (el('feEditor')) el('feEditor').value = fRes.content || '';
            if (el('feSaveFileBtn')) el('feSaveFileBtn').disabled = false;
            listEl.querySelectorAll('.fe-file-item').forEach((x) => x.classList.toggle('active', x.textContent === rel));
          });
          listEl.appendChild(btn);
        }
      } catch (err) {
        listEl.innerHTML = `<div class="inline-error">${escapeHtml(err.message)}</div>`;
      }
    }
    if (autoRun) el('feRunTestsBtn')?.click();
  }
  el('openFilesBtn')?.addEventListener('click', () => openFileExplorer({ autoRun: false }));
  el('runPreviewBtn')?.addEventListener('click', () => openFileExplorer({ autoRun: true }));
  el('feSaveFileBtn')?.addEventListener('click', async () => {
    if (!activeFePath || !el('feEditor')) return;
    await api('/api/files/write', {
      method: 'POST',
      body: JSON.stringify({ path: activeFePath, content: el('feEditor').value }),
    });
    showCompletionToast('Saved file', activeFePath);
  });
  el('feRunTestsBtn')?.addEventListener('click', async () => {
    const outEl = el('feRunOutput');
    if (outEl) {
      outEl.hidden = false;
      outEl.textContent = 'Running workspace tests…';
    }
    try {
      const res = await api('/api/workspace/run', { method: 'POST', body: '{}' });
      if (outEl) outEl.textContent = `$ ${res.command} (exit ${res.exitCode})\n${res.output || ''}`;
    } catch (err) {
      if (outEl) outEl.textContent = `Run error: ${err.message}`;
    }
  });
  el('labCommandForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const inp = el('labCommandInput');
    const txt = inp?.value.trim() || '';
    if (!txt) return;
    inp.value = '';
    await runLabCommand(txt);
  });
  document.querySelectorAll('[data-lab-cmd]').forEach((btn) => {
    btn.addEventListener('click', () => runLabCommand(btn.dataset.labCmd));
  });

  function clientToLabSvg(clientX, clientY) {
    const svg = el('labBoardStage')?.querySelector('svg');
    if (!svg) return { x: 320, y: 165 };
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return { x: 320, y: 165 };
    return {
      x: ((clientX - rect.left) / rect.width) * 640,
      y: ((clientY - rect.top) / rect.height) * 330,
    };
  }

  function addDeviceToCircuit(kind, id, label, svgX, svgY) {
    if (!labCircuit) {
      labCircuit = { board: '', boardPos: { x: 250, y: 95 }, parts: [], rules: [], firmware: '' };
    }
    if (kind === 'board') {
      labCircuit.board = id;
      if (svgX != null && svgY != null) {
        labCircuit.boardPos = {
          x: Math.max(8, Math.min(490, Math.round(svgX - 70))),
          y: Math.max(12, Math.min(210, Math.round(svgY - 55))),
        };
      }
      appendLabLog('You', `Placed board: ${id}`);
    } else {
      const parts = labCircuit.parts || (labCircuit.parts = []);
      const usedPins = new Set(parts.map((p) => p.pin));
      const netIfaces = { router: 'Gi0/0', switch: 'Fa0/1', l3switch: 'Gi0/1', hub: 'Eth0', ap: 'WLAN0', firewall: 'Eth0', server: 'NIC0', pc: 'Eth0', printer: 'Eth0', ipphone: 'SW/PC', cloud: 'WAN', modem: 'PON0' };
      const isNetKind = Boolean(netIfaces[kind]);
      const pinPool = ['D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D8', 'D9', 'A0', 'A1', 'GPIO12', 'GPIO13'];
      const pin = isNetKind ? netIfaces[kind] : kind === 'lcd' ? 'I2C 0x27' : kind === 'oled' ? 'I2C 0x3C' : (pinPool.find((p) => !usedPins.has(p)) || `D${parts.length + 2}`);
      const slots = [
        { x: 55, y: 45 }, { x: 205, y: 45 }, { x: 355, y: 45 }, { x: 505, y: 45 },
        { x: 55, y: 140 }, { x: 205, y: 140 }, { x: 355, y: 140 }, { x: 505, y: 140 },
        { x: 55, y: 235 }, { x: 205, y: 235 }, { x: 355, y: 235 }, { x: 505, y: 235 },
      ];
      const isOccupied = (sx, sy) => parts.some((ep) => Math.hypot((Number(ep.x) || 0) - sx, (Number(ep.y) || 0) - sy) < 60);
      const fallback = slots.find((s) => !isOccupied(s.x, s.y)) || {
        x: 65 + ((parts.length * 73) % 440),
        y: 55 + ((parts.length * 59) % 190),
      };
      const px = svgX != null ? Math.max(8, Math.min(536, Math.round(svgX - 48))) : fallback.x;
      const py = svgY != null ? Math.max(8, Math.min(260, Math.round(svgY - 31))) : fallback.y;
      const uid = `${id}${parts.length + 1}`;
      const part = { id: uid, type: kind, label: label || id, pin, x: px, y: py };
      if (kind === 'led') {
        part.color = '#ff5a4f';
        part.active = false;
      } else if (kind === 'temp') {
        part.value = 24;
      } else if (kind === 'pot') {
        part.value = 50;
      } else if (kind === 'button') {
        part.pressed = false;
      } else if (kind === 'sensor') {
        part.triggered = false;
      } else if (kind === 'servo') {
        part.angle = 0;
      } else if (isNetKind || kind === 'lcd' || kind === 'oled') {
        part.active = true;
      } else {
        part.active = false;
      }
      parts.push(part);
      labSelected = { kind: 'part', id: part.id };
      appendLabLog('You', `Added ${part.label} on ${pin}`);
    }
    if (kind === 'board') labSelected = { kind: 'board' };
    if (!labCircuit.firmware || /Clean slate/i.test(labCircuit.firmware)) {
      const setupPins = (labCircuit.parts || []).map((p) => `  // ${p.label} -> ${p.pin}`);
      labCircuit.firmware = [
        `// ${labCircuit.board || 'Circuit Lab'} · sketch.ino`,
        'void setup() {',
        '  Serial.begin(115200);',
        ...setupPins,
        '}',
        '',
        'void loop() {',
        '  delay(100);',
        '}',
      ].join('\n');
    }
    renderLabControls();
    renderLabInspector();
    renderCircuitBoard();
  }

  el('labViewModeBtn')?.addEventListener('click', () => {
    labView3D = !labView3D;
    el('labViewModeBtn').textContent = labView3D ? '3D View' : '2D View';
    if (!labView3D && lab3d) {
      lab3d.dispose();
      lab3d = null;
    }
    renderCircuitBoard();
  });

  function downloadTextFile(filename, content, mimeType) {
    const a = document.createElement('a');
    a.href = `data:${mimeType};charset=utf-8,${encodeURIComponent(content)}`;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  document.querySelectorAll('.rail-icon-btn[data-rail-div]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.railDiv === 'electronics') openCircuitLab();
      else closeCircuitLab();
    });
  });
  el('railNewChatBtn')?.addEventListener('click', () => el('newChatBtn')?.click());
  el('railSearchBtn')?.addEventListener('click', () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
  });
  el('railDomainsBtn')?.addEventListener('click', () => openDomainModal());
  el('railThemeBtn')?.addEventListener('click', () => toggleTheme());
  el('toggleThemeBtn')?.addEventListener('click', () => {
    toggleTheme();
    if (el('topbarMoreMenu')) el('topbarMoreMenu').hidden = true;
  });

  el('labExportPngBtn')?.addEventListener('click', () => {
    if (el('labMoreMenu')) el('labMoreMenu').hidden = true;
    if (lab3d?.ready && lab3d?.renderer) {
      lab3d.renderer.render(lab3d.scene, lab3d.camera);
      const dataUrl = lab3d.renderer.domElement.toDataURL('image/png');
      const a = document.createElement('a');
      a.href = dataUrl;
      a.download = `kestryn-3d-circuit-${Date.now()}.png`;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      showCompletionToast('3D Image exported', 'Saved realistic 3D PNG snapshot.');
    } else {
      showCompletionToast('3D View required', 'Switch to 3D View to export a 3D PNG snapshot.');
    }
  });

  el('labExportSvgBtn')?.addEventListener('click', () => {
    if (el('labMoreMenu')) el('labMoreMenu').hidden = true;
    let svgEl = el('labBoardStage')?.querySelector('svg');
    if (!svgEl) {
      const tmp = document.createElement('div');
      renderCircuitBoard(tmp);
      svgEl = tmp.querySelector('svg');
    }
    if (!svgEl) return;
    const clone = svgEl.cloneNode(true);
    const bg = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    bg.setAttribute('width', '640');
    bg.setAttribute('height', '330');
    bg.setAttribute('fill', '#121110');
    clone.insertBefore(bg, clone.firstChild);
    const xml = new XMLSerializer().serializeToString(clone);
    const filename = `kestryn-diagram-${Date.now()}.svg`;
    downloadTextFile(filename, xml, 'image/svg+xml');
    showCompletionToast('Diagram exported', `Saved ${filename}`);
  });

  el('labExportBomBtn')?.addEventListener('click', () => {
    if (el('labMoreMenu')) el('labMoreMenu').hidden = true;
    const rows = ['Type,Label,Pin/Interface,Details'];
    if (labCircuit?.board) rows.push(`Board,"${String(labCircuit.board).replace(/"/g, '""')}",USB/GPIO,MCU`);
    for (const p of labCircuit?.parts || []) {
      const detail = p.resistor || p.ip || p.model || '';
      rows.push(`"${String(p.type || '').replace(/"/g, '""')}","${String(p.label || '').replace(/"/g, '""')}","${String(p.pin || '').replace(/"/g, '""')}","${String(detail).replace(/"/g, '""')}"`);
    }
    const filename = `kestryn-bom-${Date.now()}.csv`;
    downloadTextFile(filename, rows.join('\n'), 'text/csv');
    showCompletionToast('BOM exported', `Saved ${filename}`);
  });

  el('labOpenProjectBtn')?.addEventListener('click', () => {
    if (el('labMoreMenu')) el('labMoreMenu').hidden = true;
    el('labOpenJsonInput')?.click();
  });
  el('labOpenJsonInput')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (!parsed || !Array.isArray(parsed.parts)) {
        showCompletionToast('Invalid file', 'Selected JSON is not a valid circuit.json project.');
        return;
      }
      pushLabHistory(`Before ${file.name}`);
      labCircuit = parsed;
      labHwVerified = false;
      renderLabControls();
      renderLabInspector();
      evaluateCircuitTick();
      showCompletionToast('Opened project', file.name);
    } catch (err) {
      showCompletionToast('Open failed', err.message);
    } finally {
      e.target.value = '';
    }
  });

  el('labPingTestBtn')?.addEventListener('click', async () => {
    if (!labCircuit) return;
    const res = await api('/api/circuit/ping', {
      method: 'POST',
      body: JSON.stringify({ circuit: labCircuit }),
    });
    setLabTab('serial');
    appendLabSerial(`--- ${res.summary || 'Network Ping'} ---`);
    for (const line of res.logs || []) appendLabSerial(line);
    if (res.ok) {
      showCompletionToast('Network Ping', res.summary || 'Trace complete');
    } else {
      let warn = el('labWarnToast');
      if (!warn) {
        warn = document.createElement('div');
        warn.id = 'labWarnToast';
        warn.setAttribute('role', 'status');
        warn.style.cssText = 'position:fixed;right:20px;bottom:24px;z-index:90;display:flex;align-items:flex-start;gap:10px;padding:10px 14px;border-radius:10px;background:#1e1c18;border:1px solid rgba(229,83,75,0.6);color:#ece8df;box-shadow:0 12px 32px rgba(0,0,0,0.5);max-width:360px;';
        document.body.appendChild(warn);
      }
      warn.innerHTML = `<span class="mono" style="color:#ff7b72;font-weight:700;font-size:14px;line-height:1.2">!</span><div><div style="font-size:13px;font-weight:600">Network Ping Issue</div><div style="font-size:12px;color:#a0988d;margin-top:2px">${escapeHtml(res.summary || 'Connectivity check failed.')}</div></div>`;
      warn.style.display = 'flex';
      clearTimeout(warn._hideTimer);
      warn._hideTimer = setTimeout(() => { warn.style.display = 'none'; }, 4000);
    }
  });

  el('labClearBtn')?.addEventListener('click', () => {
    labCircuit = {
      board: '',
      boardPos: { x: 250, y: 95 },
      boardConfig: {},
      parts: [],
      rules: [],
      firmware: '// Clean slate — drag a board & parts onto the canvas, or tell the agent what to build.',
    };
    labSelected = null;
    labLastSerialKey = '';
    appendLabLog('System', 'Cleared canvas to clean slate.');
    renderLabControls();
    renderLabInspector();
    renderLabWiringAndGuide(
      { ok: true, errors: [], warnings: [], estimatedMa: 0 },
      { bom: [], steps: [] },
      ''
    );
    renderCircuitBoard();
  });

  el('labDeviceTray')?.querySelectorAll('.lab-device-chip').forEach((chip) => {
    chip.addEventListener('dragstart', (e) => {
      if (!e.dataTransfer) return;
      e.dataTransfer.effectAllowed = 'copy';
      e.dataTransfer.setData(
        'application/json',
        JSON.stringify({
          kind: chip.dataset.deviceKind,
          id: chip.dataset.deviceId,
          label: chip.dataset.deviceLabel || chip.dataset.deviceId,
        })
      );
    });
    chip.addEventListener('click', () => {
      addDeviceToCircuit(
        chip.dataset.deviceKind,
        chip.dataset.deviceId,
        chip.dataset.deviceLabel || chip.dataset.deviceId
      );
    });
  });

  const stageEl = el('labBoardStage');
  if (stageEl) {
    stageEl.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      stageEl.classList.add('drag-over');
    });
    stageEl.addEventListener('dragleave', () => {
      stageEl.classList.remove('drag-over');
    });
    stageEl.addEventListener('drop', (e) => {
      e.preventDefault();
      stageEl.classList.remove('drag-over');
      const raw = e.dataTransfer?.getData('application/json');
      if (!raw) return;
      try {
        const item = JSON.parse(raw);
        const pt = clientToLabSvg(e.clientX, e.clientY);
        addDeviceToCircuit(item.kind, item.id, item.label, pt.x, pt.y);
      } catch {
        // ignore invalid drop payload
      }
    });
    stageEl.addEventListener('pointerdown', (e) => {
      if (!labCircuit) return;
      const boardNode = e.target.closest?.('[data-drag-board]');
      const partNode = e.target.closest?.('[data-drag-part]');
      if (!boardNode && !partNode) return;
      const pt = clientToLabSvg(e.clientX, e.clientY);
      if (boardNode) {
        const bp = labCircuit.boardPos || (labCircuit.boardPos = { x: 250, y: 95 });
        labDragging = { kind: 'board', offX: pt.x - bp.x, offY: pt.y - bp.y, startX: pt.x, startY: pt.y, moved: false };
      } else if (partNode) {
        const part = (labCircuit.parts || []).find((p) => p.id === partNode.dataset.dragPart);
        if (!part) return;
        const px = Number.isFinite(Number(part.x)) ? Number(part.x) : 60;
        const py = Number.isFinite(Number(part.y)) ? Number(part.y) : 55;
        labDragging = { kind: 'part', part, offX: pt.x - px, offY: pt.y - py, startX: pt.x, startY: pt.y, moved: false };
      }
    });
    window.addEventListener('pointermove', (e) => {
      if (!labDragging || !labCircuit) return;
      const pt = clientToLabSvg(e.clientX, e.clientY);
      if (Math.hypot(pt.x - labDragging.startX, pt.y - labDragging.startY) > 4) {
        labDragging.moved = true;
      }
      if (!labDragging.moved) return;
      if (labDragging.kind === 'board') {
        labCircuit.boardPos = {
          x: Math.max(8, Math.min(490, Math.round(pt.x - labDragging.offX))),
          y: Math.max(12, Math.min(210, Math.round(pt.y - labDragging.offY))),
        };
      } else if (labDragging.kind === 'part' && labDragging.part) {
        labDragging.part.x = Math.max(8, Math.min(536, Math.round(pt.x - labDragging.offX)));
        labDragging.part.y = Math.max(8, Math.min(260, Math.round(pt.y - labDragging.offY)));
      }
      renderCircuitBoard();
    });
    window.addEventListener('pointerup', () => {
      if (labDragging && !labDragging.moved) {
        labSelected = labDragging.kind === 'board'
          ? { kind: 'board' }
          : { kind: 'part', id: labDragging.part.id };
        renderLabInspector();
        renderCircuitBoard();
      }
      labDragging = null;
    });
  }
}

async function init() {
  const list = el('messageList');
  if (list && !state.data) {
    list.innerHTML = '<div class="skeleton-stack" aria-hidden="true"><div class="skeleton-card short"></div><div class="skeleton-card"></div><div class="skeleton-card short"></div></div>';
  }
  const params = new URLSearchParams(window.location.search);
  const isDesktop = params.get('desktop') === '1';
  const keepWebTerm = params.get('webterm') === '1';
  if (params.get('platform') === 'mac') {
    document.body.classList.add('mac-electron');
  }
  if (isDesktop && !keepWebTerm) {
    document.body.classList.add('desktop-mode');
  } else if (!isDesktop && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  wireEvents();
  wireAuthEvents();
  const shellObserver = new MutationObserver(() => syncDesktopShellLock());
  document.querySelectorAll('dialog').forEach((dlg) => {
    shellObserver.observe(dlg, { attributes: true, attributeFilter: ['open'] });
  });
  if (el('authGate')) {
    shellObserver.observe(el('authGate'), { attributes: true, attributeFilter: ['hidden'] });
  }
  const status = await api(`/api/auth/status${isDesktop ? '?desktop=1' : ''}`);
  if (status.apiToken) state.sessionApiToken = status.apiToken;
  authState = { ...authState, ...status };
  updateAccountUi();
  const totpChallenge = params.get('totpChallenge') || '';
  const authError = params.get('authError') || '';
  if (totpChallenge || authError) {
    const cleanParams = new URLSearchParams();
    if (isDesktop) cleanParams.set('desktop', '1');
    if (params.get('webterm') === '1') cleanParams.set('webterm', '1');
    if (params.get('platform')) cleanParams.set('platform', params.get('platform'));
    const qs = cleanParams.toString();
    window.history.replaceState({}, '', qs ? `/?${qs}` : '/');
  }
  if (!status.authenticated) {
    showAuthGate({
      challengeToken: totpChallenge,
      email: params.get('email') || '',
      errorMsg: authError === 'google_not_configured'
        ? 'Google OAuth credentials are not configured yet.'
        : authError
          ? 'Google sign-in failed. Please try again.'
          : '',
    });
    return;
  }
  await finishSignIn(status);
}

init().catch((err) => {
  appendTerminalLine(`Init error: ${err.message}`, 'term-line-err');
  const list = el('messageList');
  if (list) {
    list.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'empty-state';
    box.innerHTML = `
      <h2>Could not start Kestryn</h2>
      <p style="color:#f08a7e">${escapeHtml(err?.message || 'Failed to connect to local Kestryn server.')}</p>
      <div class="starter-list">
        <button type="button" class="primary-btn" id="initRetryBtn">Retry</button>
      </div>
    `;
    box.querySelector('#initRetryBtn')?.addEventListener('click', () => window.location.reload());
    list.appendChild(box);
  }
});
