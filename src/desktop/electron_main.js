import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
import { Store, resolveHomeDir } from '../core/store.js';
import { startServer } from '../server.js';

const { app, BrowserWindow, Menu, shell, dialog, nativeTheme, safeStorage } = electron;
app.setName('Kestryn');
if (process.platform === 'linux' && typeof app.setDesktopName === 'function') {
  app.setDesktopName('kestryn.desktop');
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ICON_PATH = path.resolve(__dirname, '../../assets/kestrel-512.png');

let mainWindow = null;
let serverHandle = null;

function resolveInitialWorkspace() {
  const cwd = process.cwd();
  const tmpDir = os.tmpdir().toLowerCase();
  const isUnusableRoot =
    !cwd ||
    cwd === '/' ||
    cwd === path.parse(cwd).root ||
    cwd.toLowerCase().startsWith(tmpDir) ||
    cwd.includes('.asar') ||
    /\\Windows\\System32$/i.test(cwd) ||
    cwd.includes('.app/Contents/');
  if (!isUnusableRoot && fs.existsSync(cwd)) {
    return cwd;
  }
  const defaultWs = path.join(os.homedir(), 'KestrynWorkspace');
  fs.mkdirSync(defaultWs, { recursive: true });
  return defaultWs;
}

function buildAppMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          },
        ]
      : []),
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function unlockOsKeystore() {
  if (!safeStorage?.isEncryptionAvailable?.()) return;
  try {
    const homeDir = resolveHomeDir();
    fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
    const safeFile = path.join(homeDir, 'keystore.safe');
    const legacyKeyFile = path.join(homeDir, '.keystore.key');
    if (fs.existsSync(safeFile)) {
      const dec = safeStorage.decryptString(fs.readFileSync(safeFile)).trim();
      if (/^[0-9a-f]{64}$/i.test(dec)) {
        process.env.KESTRYN_KEYSTORE_SECRET = dec;
        return;
      }
    }
    let hex = '';
    if (fs.existsSync(legacyKeyFile)) {
      const candidate = fs.readFileSync(legacyKeyFile, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(candidate)) hex = candidate;
    }
    if (!hex) hex = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(safeFile, safeStorage.encryptString(hex), { mode: 0o600 });
    if (fs.existsSync(legacyKeyFile)) fs.unlinkSync(legacyKeyFile);
    process.env.KESTRYN_KEYSTORE_SECRET = hex;
  } catch {
    // fallback to store default keystore if OS keychain is locked/unavailable
  }
}

async function createWindow() {
  unlockOsKeystore();
  const workspaceRoot = resolveInitialWorkspace();
  const store = new Store({ workspaceRoot });
  serverHandle = await startServer({ port: 0, host: '127.0.0.1', store });

  nativeTheme.themeSource = 'dark';
  const isMac = process.platform === 'darwin';
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 900,
    minHeight: 620,
    title: 'Kestryn',
    backgroundColor: '#121110',
    icon: ICON_PATH,
    autoHideMenuBar: !isMac,
    ...(isMac
      ? {
          titleBarStyle: 'hiddenInset',
          trafficLightPosition: { x: 14, y: 18 },
        }
      : {}),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: process.env.KESTRYN_DEVTOOLS === '1' || process.env.KESTREL_DEVTOOLS === '1',
    },
  });

  const localOrigin = `http://localhost:${serverHandle.port}`;

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (
      !url ||
      url === 'about:blank' ||
      /^https:\/\/(accounts\.google\.com|[^/]+\.(?:firebaseapp|web)\.app)\//i.test(url)
    ) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 500,
          height: 660,
          backgroundColor: '#121110',
          webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
        },
      };
    }
    if (/^https?:\/\//i.test(url) && !url.startsWith(serverHandle.url) && !url.startsWith(localOrigin)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, navUrl) => {
    if (
      /^https?:\/\//i.test(navUrl) &&
      !navUrl.startsWith(serverHandle.url) &&
      !navUrl.startsWith(localOrigin) &&
      !/^https:\/\/(accounts\.google\.com|[^/]+\.(?:firebaseapp|web)\.app)\//i.test(navUrl)
    ) {
      event.preventDefault();
      shell.openExternal(navUrl);
    }
  });

  mainWindow.webContents.on('context-menu', (_event, params) => {
    const menu = Menu.buildFromTemplate([
      ...(params.isEditable
        ? [
            { role: 'undo' },
            { role: 'redo' },
            { type: 'separator' },
            { role: 'cut' },
            { role: 'copy' },
            { role: 'paste' },
            { type: 'separator' },
            { role: 'selectAll' },
          ]
        : [{ role: 'copy', enabled: Boolean(params.selectionText) }, { role: 'selectAll' }]),
    ]);
    menu.popup({ window: mainWindow });
  });

  await mainWindow.loadURL(`${localOrigin}/?desktop=1&webterm=1${isMac ? '&platform=mac' : ''}`);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady()
  .then(async () => {
    buildAppMenu();
    await createWindow();
    app.on('activate', async () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        await createWindow();
      }
    });
  })
  .catch((err) => {
    console.error('Kestryn startup failed:', err);
    dialog?.showErrorBox?.('Kestryn failed to start', String(err?.stack || err));
    app.quit();
  });

app.on('before-quit', () => {
  if (serverHandle?.server) {
    serverHandle.server.closeAllConnections?.();
    serverHandle.server.close();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
