'use strict';

const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  shell,
  Notification,
  clipboard,
  globalShortcut
} = require('electron');

const os = require('os');
const path = require('path');
const fs = require('fs');
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');

let win;
let lastCpu = null;
const reminders = new Map();
const allowedFolders = new Set();

const userData = () => app.getPath('userData');

function readJSON(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path.join(userData(), file), 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJSON(file, data) {
  fs.mkdirSync(userData(), { recursive: true });
  fs.writeFileSync(
    path.join(userData(), file),
    JSON.stringify(data, null, 2),
    'utf8'
  );
}

function safeText(value, max = 100000) {
  return String(value ?? '').slice(0, max);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1450,
    height: 900,
    minWidth: 1000,
    minHeight: 650,
    backgroundColor: '#080d19',
    title: 'KAIRO',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  win.loadFile('index.html');

  win.on('closed', () => {
    win = null;
  });
}

function getCpuUsage() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;

  for (const cpu of cpus) {
    for (const value of Object.values(cpu.times)) {
      total += value;
    }
    idle += cpu.times.idle;
  }

  const current = { idle, total };

  if (!lastCpu) {
    lastCpu = current;
    return 0;
  }

  const idleDiff = current.idle - lastCpu.idle;
  const totalDiff = current.total - lastCpu.total;
  lastCpu = current;

  if (totalDiff <= 0) return 0;

  return Math.round((1 - idleDiff / totalDiff) * 100);
}

function getSystemStats() {
  const total = os.totalmem();
  const free = os.freemem();

  return {
    cpu: getCpuUsage(),
    ramTotal: total,
    ramFree: free,
    ramUsed: total - free,
    ramPercent: Math.round(((total - free) / total) * 100),
    uptime: os.uptime(),
    platform: os.platform()
  };
}

function getSystemInfo() {
  return {
    platform: os.platform(),
    version: os.release(),
    architecture: os.arch(),
    hostname: os.hostname(),
    cpu: os.cpus()[0]?.model || 'Unknown',
    cores: os.cpus().length,
    totalMemory: os.totalmem(),
    uptime: os.uptime(),
    appVersion: app.getVersion()
  };
}

function runWindows(command, args = []) {
  return new Promise(resolve => {
    execFile(command, args, { windowsHide: true }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        output: stdout || '',
        error: error ? (stderr || error.message) : ''
      });
    });
  });
}

function normalizeUrl(value) {
  const url = new URL(value);

  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('فقط آدرس HTTP و HTTPS مجاز است.');
  }

  return url;
}

function decodeHtml(value) {
  return String(value || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) =>
      String.fromCodePoint(parseInt(hex, 16))
    )
    .replace(/&#(\d+);/g, (_, num) =>
      String.fromCodePoint(Number(num))
    );
}

function stripHtml(value) {
  return decodeHtml(
    String(value || '')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

function parseSearchResults(html) {
  const results = [];
  const seen = new Set();
  const source = String(html || '');
  const anchorPattern = /<a\b(?=[^>]*\bclass=["'][^"']*\bresult__a\b[^"']*["'])[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;

  while ((match = anchorPattern.exec(source)) && results.length < 12) {
    try {
      let rawUrl = decodeHtml(match[1]);
      const parsedLink = new URL(rawUrl, 'https://duckduckgo.com');

      if (parsedLink.searchParams.has('uddg')) {
        rawUrl = parsedLink.searchParams.get('uddg');
      } else {
        rawUrl = parsedLink.href;
      }

      const valid = normalizeUrl(rawUrl);
      if (seen.has(valid.href)) continue;
      seen.add(valid.href);

      const region = source.slice(
        anchorPattern.lastIndex,
        anchorPattern.lastIndex + 1800
      );

      const snippetMatch = region.match(
        /class=["'][^"']*\bresult__snippet\b[^"']*["'][^>]*>([\s\S]*?)(?:<\/div>|<\/a>)/i
      );

      const title = stripHtml(match[2]);
      if (!title) continue;

      results.push({
        title,
        url: valid.href,
        snippet: stripHtml(snippetMatch?.[1] || ''),
        domain: valid.hostname
      });
    } catch {
      // Ignore malformed or non-web result links.
    }
  }

  return results;
}

async function searchInternet(query) {
  query = safeText(query, 500).trim();

  if (!query) {
    return { ok: false, error: 'عبارت جست‌وجو خالی است.' };
  }

  const encoded = encodeURIComponent(query);

  const endpoints = [
    `https://html.duckduckgo.com/html/?q=${encoded}`,
    `https://lite.duckduckgo.com/lite/?q=${encoded}`
  ];

  let lastError = 'موتور جست‌وجو پاسخی برنگرداند.';

  for (const endpoint of endpoints) {
    try {
      const response = await fetch(endpoint, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'fa,en-US;q=0.8,en;q=0.7'
        },
        signal: AbortSignal.timeout(12000),
        redirect: 'follow'
      });

      if (!response.ok) {
        lastError = `خطای موتور جست‌وجو: ${response.status}`;
        continue;
      }

      const html = await response.text();
      const results = parseSearchResults(html);

      if (results.length) return { ok: true, results };

      lastError = 'صفحه دریافت شد، اما نتیجه قابل‌خواندنی در آن پیدا نشد.';
    } catch (error) {
      lastError = error?.name === 'TimeoutError'
        ? 'مهلت اتصال به موتور جست‌وجو تمام شد.'
        : (error?.message || 'اتصال به موتور جست‌وجو برقرار نشد.');
    }
  }

  return {
    ok: false,
    error: `${lastError} اتصال اینترنت، محدودیت دسترسی یا فیلترشکن را بررسی کن.`
  };
}async function askAI(config = {}) {
  try {
    const url = normalizeUrl(
      config.url || 'http://127.0.0.1:8080/v1/chat/completions'
    );

    const offline = config.mode !== 'online';
    const localHosts = ['127.0.0.1', 'localhost', '::1'];

    if (offline && !localHosts.includes(url.hostname)) {
      throw new Error('در حالت آفلاین فقط آدرس مدل محلی مجاز است.');
    }

    if (!offline && url.protocol !== 'https:' && !localHosts.includes(url.hostname)) {
      throw new Error('برای اتصال آنلاین از HTTPS استفاده کن.');
    }

    const messages = Array.isArray(config.messages)
      ? config.messages.slice(-30).map(message => ({
          role: ['system', 'user', 'assistant'].includes(message.role)
            ? message.role
            : 'user',
          content: safeText(message.content, 20000)
        }))
      : [];

    if (!messages.length) {
      throw new Error('پیامی برای ارسال وجود ندارد.');
    }

    // Qwen3: درخواست پاسخ مستقیم و بدون زنجیره تفکر طولانی
    if (offline) {
      const lastUserMessage = [...messages].reverse().find(message => message.role === 'user');

      if (lastUserMessage && !lastUserMessage.content.includes('/no_think')) {
        lastUserMessage.content += '\n/no_think';
      }
    }

    const headers = {
      'Content-Type': 'application/json'
    };

    if (config.key) {
      headers.Authorization = `Bearer ${safeText(config.key, 500)}`;
    }

    const maxTokensValue = Number(config.maxTokens ?? 700);
    const maxTokens = Number.isFinite(maxTokensValue)
      ? Math.max(64, Math.min(4096, Math.floor(maxTokensValue)))
      : 700;

    const requestBody = {
      model: safeText(config.model || 'qwen3', 100),
      messages,
      temperature: Math.max(0, Math.min(2, Number(config.temperature ?? 0.7))),
      top_p: Math.max(0.1, Math.min(1, Number(config.topP ?? 0.9))),
      max_tokens: maxTokens,
      stream: false
    };

    // مدل محلی روی CPU ممکن است برای پاسخ‌های طولانی به زمان بیشتری نیاز داشته باشد.
    const timeoutMs = offline ? 300000 : 120000;

    const response = await fetch(url.href, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(timeoutMs)
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      throw new Error(
        data.error?.message ||
        data.message ||
        `خطای سرور: ${response.status}`
      );
    }

    const message = data.choices?.[0]?.message;
    let answer = message?.content;

    // بعضی سرویس‌ها محتوا را به شکل آرایه‌ای از قطعه‌های متنی می‌فرستند.
    if (Array.isArray(answer)) {
      answer = answer
        .map(item => typeof item === 'string' ? item : (item?.text || ''))
        .join('');
    }

    answer = String(answer || '').trim();

    if (!answer) {
      if (message?.reasoning_content) {
        throw new Error(
          'مدل فقط بخش تفکر را فرستاده و پاسخ نهایی تولید نکرده است. ' +
          'مطمئن شو سرور Qwen3 از دستور /no_think پشتیبانی می‌کند.'
        );
      }

      throw new Error('پاسخی از مدل دریافت نشد.');
    }

    return {
      ok: true,
      answer,
      model: data.model || config.model || 'qwen3',
      usage: data.usage || null
    };
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';

    return {
      ok: false,
      error: timedOut
        ? 'زمان پاسخ‌گویی هوش مصنوعی تمام شد. مدل محلی ممکن است روی CPU کند باشد؛ سؤال کوتاه‌تری امتحان کن.'
        : (error?.message || 'خطای نامشخص در ارتباط با هوش مصنوعی.')
    };
  }
}

async function listAvailableModels(config = {}) {
  try {
    const url = normalizeUrl(
      config.url || 'http://127.0.0.1:8080/v1/chat/completions'
    );

    const offline = config.mode !== 'online';

    if (offline && !['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) {
      throw new Error('در حالت آفلاین فقط سرور محلی مجاز است.');
    }

    if (!offline && url.protocol !== 'https:' &&
        !['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) {
      throw new Error('برای سرویس آنلاین از HTTPS استفاده کن.');
    }

    const endpoint = new URL('/v1/models', url.origin);
    const headers = {};

    if (config.key) {
      headers.Authorization = `Bearer ${safeText(config.key, 1000)}`;
    }

    const response = await fetch(endpoint.href, {
      headers,
      signal: AbortSignal.timeout(12000)
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      throw new Error(
        data.error?.message ||
        data.message ||
        `خطای سرور: ${response.status}`
      );
    }

    const models = Array.isArray(data.data)
      ? data.data.map(item => item.id).filter(Boolean)
      : [];

    return { ok: true, models };
  } catch (error) {
    return {
      ok: false,
      error: error.message || 'دریافت مدل‌ها ناموفق بود.'
    };
  }
}

async function checkAI(urlValue) {
  try {
    const url = normalizeUrl(urlValue);

    if (!['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) {
      throw new Error('بررسی آفلاین فقط برای مدل محلی است.');
    }

    const healthUrl = new URL('/health', url.origin);

    let response = await fetch(healthUrl, {
      signal: AbortSignal.timeout(5000)
    });

    if (!response.ok) {
      const modelsUrl = new URL('/v1/models', url.origin);

      response = await fetch(modelsUrl, {
        signal: AbortSignal.timeout(5000)
      });
    }

    if (!response.ok) {
      throw new Error('مدل آماده پاسخ‌گویی نیست.');
    }

    return { ok: true, message: 'اتصال مدل برقرار است.' };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}function getGames() {
  return readJSON('games.json', []);
}

function saveGames(games) {
  writeJSON('games.json', games);
}

async function addGame() {
  const result = await dialog.showOpenDialog(win, {
    title: 'انتخاب بازی',
    properties: ['openFile'],
    filters: [{ name: 'Windows Applications', extensions: ['exe'] }]
  });

  if (result.canceled || !result.filePaths[0]) {
    return { ok: false, canceled: true };
  }

  const gamePath = result.filePaths[0];
  const games = getGames();

  const game = {
    id: crypto.randomUUID(),
    name: path.basename(gamePath, '.exe'),
    path: gamePath,
    addedAt: Date.now()
  };

  games.push(game);
  saveGames(games);

  return { ok: true, game };
}

function launchGame(id) {
  const game = getGames().find(item => item.id === id);

  if (!game || !fs.existsSync(game.path)) {
    return { ok: false, error: 'فایل بازی پیدا نشد.' };
  }

  try {
    const child = spawn(game.path, [], {
      detached: true,
      stdio: 'ignore',
      cwd: path.dirname(game.path),
      windowsHide: false
    });

    child.unref();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

function openWindowsApp(name) {
  const apps = {
    calculator: ['calc.exe', []],
    notepad: ['notepad.exe', []],
    taskmgr: ['taskmgr.exe', []],
    explorer: ['explorer.exe', []],
    control: ['control.exe', []],
    settings: ['cmd.exe', ['/c', 'start', 'ms-settings:']],
    cmd: ['cmd.exe', []],
    powershell: ['powershell.exe', []],
    paint: ['mspaint.exe', []],
    snipping: ['SnippingTool.exe', []],
    device: ['devmgmt.msc', []],
    disk: ['diskmgmt.msc', []],
    services: ['services.msc', []]
  };

  const selected = apps[name];

  if (!selected) {
    return { ok: false, error: 'این برنامه در فهرست مجاز نیست.' };
  }

  try {
    const child = spawn(selected[0], selected[1], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    });

    child.unref();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

function scheduleReminder(id, title, delay) {
  if (!id || !Number.isFinite(delay) || delay < 1000 ||
      delay > 30 * 24 * 60 * 60 * 1000) {
    return { ok: false, error: 'زمان یادآور معتبر نیست.' };
  }

  if (reminders.has(id)) {
    clearTimeout(reminders.get(id));
  }

  const timer = setTimeout(() => {
    reminders.delete(id);

    if (Notification.isSupported()) {
      new Notification({
        title: 'KAIRO',
        body: safeText(title, 500) || 'زمان یادآور رسیده است.'
      }).show();
    }

    if (win && !win.isDestroyed()) {
      win.webContents.send('kairo:reminder-fired', {
        id,
        title: safeText(title, 500)
      });
    }
  }, delay);

  reminders.set(id, timer);
  return { ok: true };
}

function mediaControl(action) {
  const keys = {
    play: 0xB3,
    pause: 0xB3,
    toggle: 0xB3,
    next: 0xB0,
    previous: 0xB1,
    stop: 0xB2
  };

  const key = keys[action];

  if (!key) {
    return { ok: false, error: 'فرمان رسانه نامعتبر است.' };
  }

  const script =
    `$sig='[DllImport("user32.dll")] public static extern void keybd_event(byte bVk,byte bScan,uint dwFlags,uint dwExtraInfo);';` +
    `Add-Type -MemberDefinition $sig -Name Keyboard -Namespace Win32;` +
    `[Win32.Keyboard]::keybd_event(${key},0,0,0);` +
    `[Win32.Keyboard]::keybd_event(${key},0,2,0);`;

  return new Promise(resolve => {
    execFile('powershell.exe', ['-NoProfile', '-Command', script],
      { windowsHide: true },
      error => resolve({
        ok: !error,
        error: error?.message || ''
      })
    );
  });
}

function registerHandlers() {
  ipcMain.handle('kairo:app', (_, name) => openWindowsApp(name));

  ipcMain.handle('kairo:external', async (_, value) => {
    try {
      const url = normalizeUrl(value);
      await shell.openExternal(url.href);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });

  ipcMain.handle('kairo:search', (_, query) =>
    searchInternet(query)
  );

  ipcMain.handle('kairo:ai', (_, config) =>
    askAI(config)
  );

  ipcMain.handle('kairo:aiHealth', (_, config) =>
    checkAI(config?.url)
  );

  ipcMain.handle('kairo:models:list', (_, config) =>
    listAvailableModels(config)
  );

  ipcMain.handle('kairo:systemInfo', () =>
    getSystemInfo()
  );

  ipcMain.handle('kairo:systemStats', () =>
    getSystemStats()
  );

  ipcMain.handle('kairo:clipboardRead', () => ({
    ok: true,
    text: clipboard.readText()
  }));

  ipcMain.handle('kairo:clipboardWrite', (_, value) => {
    clipboard.writeText(safeText(value));
    return { ok: true };
  });

  ipcMain.handle('kairo:lock', () => {
    if (process.platform !== 'win32') {
      return { ok: false, error: 'این قابلیت مخصوص ویندوز است.' };
    }

    spawn('rundll32.exe', ['user32.dll,LockWorkStation'], {
      detached: true,
      stdio: 'ignore'
    }).unref();

    return { ok: true };
  });

  ipcMain.handle('kairo:media', (_, action) =>
    mediaControl(action)
  );

  ipcMain.handle('kairo:reminder', (_, id, title, delay) =>
    scheduleReminder(id, title, delay)
  );

  ipcMain.handle('kairo:cancelReminder', (_, id) => {
    const timer = reminders.get(id);

    if (timer) clearTimeout(timer);
    reminders.delete(id);

    return { ok: true };
  });

  ipcMain.handle('kairo:notify', (_, title, body) => {
    if (Notification.isSupported()) {
      new Notification({
        title: safeText(title, 100),
        body: safeText(body, 500)
      }).show();

      return { ok: true };
    }

    return { ok: false, error: 'اعلان ویندوز پشتیبانی نمی‌شود.' };
  });

  ipcMain.handle('kairo:power', async (_, action) => {
    if (process.platform !== 'win32') {
      return { ok: false, error: 'این فرمان مخصوص ویندوز است.' };
    }

    const commands = {
      shutdown: ['/s', '/t', '60'],
      restart: ['/r', '/t', '60'],
      sleep: ['/h']
    };

    if (!commands[action]) {
      return { ok: false, error: 'فرمان نامعتبر است.' };
    }

    const result = await runWindows('shutdown.exe', commands[action]);

    return result.ok
      ? { ok: true }
      : { ok: false, error: result.error };
  });

  ipcMain.handle('kairo:cancelPower', async () => {
    const result = await runWindows('shutdown.exe', ['/a']);
    return { ok: result.ok, error: result.error };
  });

  ipcMain.handle('kairo:games:list', () => ({
    ok: true,
    games: getGames()
  }));

  ipcMain.handle('kairo:games:add', () => addGame());

  ipcMain.handle('kairo:games:remove', (_, id) => {
    const games = getGames().filter(item => item.id !== id);
    saveGames(games);
    return { ok: true };
  });

  ipcMain.handle('kairo:games:launch', (_, id) =>
    launchGame(id)
  );

  ipcMain.handle('kairo:file', async () => {
    const result = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      filters: [
        {
          name: 'Text and documents',
          extensions: ['txt', 'md', 'json', 'js', 'html', 'css', 'py', 'log', 'csv']
        }
      ]
    });

    if (result.canceled || !result.filePaths[0]) {
      return { ok: false, canceled: true };
    }

    const filePath = result.filePaths[0];

    try {
      const content = fs.readFileSync(filePath, 'utf8');

      return {
        ok: true,
        name: path.basename(filePath),
        path: filePath,
        content: content.slice(0, 2_000_000)
      };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });

  ipcMain.handle('kairo:saveText', async (_, content, name) => {
    const result = await dialog.showSaveDialog(win, {
      defaultPath: safeText(name, 150) || 'KAIRO.txt'
    });

    if (result.canceled || !result.filePath) {
      return { ok: false, canceled: true };
    }

    try {
      fs.writeFileSync(
        result.filePath,
        safeText(content, 5_000_000),
        'utf8'
      );

      return { ok: true, path: result.filePath };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });

  ipcMain.handle('kairo:chooseFolder', async () => {
    const result = await dialog.showOpenDialog(win, {
      properties: ['openDirectory']
    });

    if (result.canceled || !result.filePaths[0]) {
      return { ok: false, canceled: true };
    }

    const folder = result.filePaths[0];
    allowedFolders.add(folder);

    return { ok: true, path: folder };
  });

  ipcMain.handle('kairo:listFolder', async (_, folderPath) => {
    const folder = path.resolve(safeText(folderPath, 2000));

    if (!allowedFolders.has(folder)) {
      return {
        ok: false,
        error: 'ابتدا پوشه را از طریق انتخاب‌گر انتخاب کن.'
      };
    }

    try {
      const entries = fs.readdirSync(folder, { withFileTypes: true });

      return {
        ok: true,
        items: entries.slice(0, 500).map(entry => ({
          name: entry.name,
          directory: entry.isDirectory(),
          path: path.join(folder, entry.name)
        }))
      };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });

  ipcMain.handle('kairo:openPath', async (_, targetPath) => {
    const target = path.resolve(safeText(targetPath, 2000));

    const allowed = [...allowedFolders].some(folder =>
      target === folder || target.startsWith(folder + path.sep)
    );

    if (!allowed) {
      return {
        ok: false,
        error: 'این مسیر از طریق KAIRO انتخاب نشده است.'
      };
    }

    const error = await shell.openPath(target);

    return error
      ? { ok: false, error }
      : { ok: true };
  });

  ipcMain.handle('kairo:exportData', () => ({
    ok: true,
    settings: readJSON('settings.json', {}),
    games: getGames()
  }));

  ipcMain.handle('kairo:saveData', (_, data) => {
    if (!data || typeof data !== 'object') {
      return { ok: false, error: 'اطلاعات نامعتبر است.' };
    }

    if (data.settings && typeof data.settings === 'object') {
      writeJSON('settings.json', data.settings);
    }

    if (Array.isArray(data.games)) {
      saveGames(data.games.slice(0, 500));
    }

    return { ok: true };
  });
}

app.whenReady().then(() => {
  registerHandlers();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('will-quit', () => {
  for (const timer of reminders.values()) {
    clearTimeout(timer);
  }

  globalShortcut.unregisterAll();
});