import http from 'http';
import fs from 'fs';
import path from 'path';

import {
  DATA_DIR,
  GROUPS_DIR,
  NANOCLAW_WEB_UI_ENABLED,
  NANOCLAW_WEB_UI_HOST,
  NANOCLAW_WEB_UI_PORT,
} from './config.js';
import { getLiveContainerLogSnapshot } from './container-runner.js';
import { getAllChats, getAllRegisteredGroups, getRecentMessages } from './db.js';
import { logger } from './logger.js';
import { Channel } from './types.js';

interface MonitorServerDeps {
  getChannel: () => Channel | undefined;
}

interface MonitorServerHandle {
  close: () => Promise<void>;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function parseLimit(raw: string | null, fallback: number): number {
  if (!raw) return fallback;
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.min(parsed, 1000));
}

function parseBytes(raw: string | null, fallback: number): number {
  if (!raw) return fallback;
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.min(parsed, 2_000_000));
}

function getUiDistDir(): string {
  return path.resolve(process.cwd(), 'dist', 'monitor-ui');
}

function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
      return 'application/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    case '.ico':
      return 'image/x-icon';
    case '.woff':
      return 'font/woff';
    case '.woff2':
      return 'font/woff2';
    default:
      return 'application/octet-stream';
  }
}

function safeResolve(rootDir: string, urlPath: string): string | null {
  const stripped = urlPath.replace(/^\//, '');
  const resolved = path.resolve(rootDir, stripped);
  if (!resolved.startsWith(rootDir + path.sep) && resolved !== rootDir) return null;
  return resolved;
}

function serveStaticUi(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  if (!req.url) return false;

  const url = new URL(req.url, 'http://local');
  const uiDir = getUiDistDir();

  // Default route.
  const requestedPath = url.pathname === '/' ? '/index.html' : url.pathname;
  const resolved = safeResolve(uiDir, requestedPath);
  if (!resolved) {
    sendJson(res, 400, { error: 'bad path' });
    return true;
  }

  // If UI hasn't been built yet, show a helpful fallback.
  if (!fs.existsSync(uiDir)) {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(`<!doctype html>
<html>
<head><meta charset="utf-8"><title>NanoClaw Monitor</title></head>
<body style="font-family: system-ui; padding: 24px; max-width: 720px;">
  <h1>NanoClaw Monitor UI</h1>
  <p>The UI bundle was not found. Build it with:</p>
  <pre>npm run build:ui</pre>
  <p>During development, run:</p>
  <pre>npm run dev:ui</pre>
  <p>Then open the Vite dev server and it will proxy <code>/api</code> to this monitor server.</p>
</body>
</html>`);
    return true;
  }

  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    sendJson(res, 404, { error: 'not found' });
    return true;
  }

  const mime = getMimeType(resolved);
  res.writeHead(200, { 'content-type': mime, 'cache-control': 'no-store' });
  fs.createReadStream(resolved).pipe(res);
  return true;
}

function listContainerRunLogs(groupFolder: string): Array<{
  file: string;
  fullPath: string;
  mtimeMs: number;
  size: number;
}> {
  const logsDirs = [
    path.join(DATA_DIR, 'sessions', groupFolder, 'logs'),
    path.join(GROUPS_DIR, groupFolder, 'logs'), // legacy fallback
  ];
  const entries = new Map<string, { file: string; fullPath: string; mtimeMs: number; size: number }>();

  for (const logsDir of logsDirs) {
    if (!fs.existsSync(logsDir)) continue;
    for (const f of fs.readdirSync(logsDir)) {
      if (!f.startsWith('container-') || !f.endsWith('.log')) continue;
      const fullPath = path.join(logsDir, f);
      const stat = fs.statSync(fullPath);
      const current = entries.get(f);
      if (!current || stat.mtimeMs > current.mtimeMs) {
        entries.set(f, { file: f, fullPath, mtimeMs: stat.mtimeMs, size: stat.size });
      }
    }
  }

  return Array.from(entries.values()).sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function readFileTailBytes(filePath: string, limitBytes: number): string {
  try {
    const stat = fs.statSync(filePath);
    const size = stat.size;
    const start = Math.max(0, size - limitBytes);
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return buf.toString('utf-8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function tailUtf8Bytes(content: string, limitBytes: number): string {
  const buf = Buffer.from(content, 'utf-8');
  if (buf.length <= limitBytes) return content;
  return buf.slice(buf.length - limitBytes).toString('utf-8');
}

export function startMonitorServer(
  deps: MonitorServerDeps,
): MonitorServerHandle | undefined {
  if (!NANOCLAW_WEB_UI_ENABLED) {
    logger.info('Monitor UI disabled (NANOCLAW_WEB_UI_ENABLED=false)');
    return undefined;
  }

  const server = http.createServer((req, res) => {
    if (!req.url) {
      sendJson(res, 400, { error: 'missing url' });
      return;
    }

    const url = new URL(req.url, 'http://local');

    // --- API routes ---
    if (url.pathname === '/api/chats') {
      const limit = parseLimit(url.searchParams.get('limit'), 100);
      const chats = getAllChats().slice(0, limit);
      const registeredJids = Object.keys(getAllRegisteredGroups());
      const channel = deps.getChannel();
      sendJson(res, 200, {
        chats,
        registeredJids,
        channel: channel
          ? {
              name: channel.name,
              connected: channel.isConnected(),
            }
          : null,
      });
      return;
    }

    if (url.pathname === '/api/messages') {
      const jid = url.searchParams.get('jid');
      if (!jid) {
        sendJson(res, 400, { error: 'jid is required' });
        return;
      }
      const limit = parseLimit(url.searchParams.get('limit'), 200);
      const messages = getRecentMessages(jid, limit);
      sendJson(res, 200, { messages });
      return;
    }

    if (url.pathname === '/api/logs/list') {
      const jid = url.searchParams.get('jid');
      if (!jid) {
        sendJson(res, 400, { error: 'jid is required' });
        return;
      }
      const group = getAllRegisteredGroups()[jid];
      if (!group) {
        sendJson(res, 404, { error: 'chat not registered' });
        return;
      }
      const files = listContainerRunLogs(group.folder);
      sendJson(res, 200, {
        groupFolder: group.folder,
        files: files.map(({ file, mtimeMs, size }) => ({ file, mtimeMs, size })),
      });
      return;
    }

    if (url.pathname === '/api/logs/tail') {
      const jid = url.searchParams.get('jid');
      if (!jid) {
        sendJson(res, 400, { error: 'jid is required' });
        return;
      }
      const group = getAllRegisteredGroups()[jid];
      if (!group) {
        sendJson(res, 404, { error: 'chat not registered' });
        return;
      }

      const files = listContainerRunLogs(group.folder);
      const requested = url.searchParams.get('file');
      const selected = requested
        ? files.find((f) => f.file === requested)
        : files[0];
      if (!selected) {
        sendJson(res, 404, { error: 'no log files' });
        return;
      }

      const bytes = parseBytes(url.searchParams.get('bytes'), 200_000);
      const content = readFileTailBytes(selected.fullPath, bytes);
      sendJson(res, 200, {
        groupFolder: group.folder,
        file: selected.file,
        bytes,
        content,
      });
      return;
    }

    if (url.pathname === '/api/logs/latest') {
      const jid = url.searchParams.get('jid');
      if (!jid) {
        sendJson(res, 400, { error: 'jid is required' });
        return;
      }
      const group = getAllRegisteredGroups()[jid];
      if (!group) {
        sendJson(res, 404, { error: 'chat not registered' });
        return;
      }

      const bytes = parseBytes(url.searchParams.get('bytes'), 200_000);
      const live = getLiveContainerLogSnapshot(group.folder);
      if (live) {
        sendJson(res, 200, {
          groupFolder: group.folder,
          source: 'live',
          bytes,
          content: tailUtf8Bytes(live.content, bytes),
          live,
        });
        return;
      }

      const files = listContainerRunLogs(group.folder);
      const selected = files[0];
      if (!selected) {
        sendJson(res, 404, { error: 'no log files' });
        return;
      }

      const content = readFileTailBytes(selected.fullPath, bytes);
      sendJson(res, 200, {
        groupFolder: group.folder,
        source: 'file',
        file: selected.file,
        bytes,
        content,
      });
      return;
    }

    if (url.pathname === '/api/health') {
      const channel = deps.getChannel();
      sendJson(res, 200, {
        ok: true,
        channel: channel
          ? { name: channel.name, connected: channel.isConnected() }
          : null,
        now: new Date().toISOString(),
      });
      return;
    }

    // --- UI static bundle ---
    serveStaticUi(req, res);
  });

  server.listen(NANOCLAW_WEB_UI_PORT, NANOCLAW_WEB_UI_HOST, () => {
    logger.info(
      {
        host: NANOCLAW_WEB_UI_HOST,
        port: NANOCLAW_WEB_UI_PORT,
        uiDistDir: getUiDistDir(),
      },
      'Monitor UI started',
    );
  });

  server.on('error', (err) => {
    logger.error({ err }, 'Monitor UI server error');
  });

  return {
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
  };
}
