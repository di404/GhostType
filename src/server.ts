import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { GhostTypeSessionManager, LoadRequest, ScriptStep } from './session';

export interface ServerInfo {
  host: string;
  port: number;
  pid: number;
  workspace: string | null;
  startedAt: string;
}

const DISCOVERY_DIR = path.join(os.homedir(), '.ghosttype');
const DISCOVERY_FILE = path.join(DISCOVERY_DIR, 'server.json');

export class GhostTypeControlServer implements vscode.Disposable {
  private server: http.Server | null = null;
  private info: ServerInfo | null = null;

  constructor(private readonly session: GhostTypeSessionManager) {}

  public getInfo(): ServerInfo | null {
    return this.info;
  }

  public async start(preferredPort: number): Promise<ServerInfo> {
    if (this.server && this.info) {
      return this.info;
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    const port = await this.listenWithFallback(server, preferredPort);
    this.server = server;
    this.info = {
      host: '127.0.0.1',
      port,
      pid: process.pid,
      workspace: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null,
      startedAt: new Date().toISOString(),
    };

    this.writeDiscoveryFile(this.info);
    return this.info;
  }

  public dispose(): void {
    if (this.server) {
      this.server.close();
      this.server = null;
    }
    if (this.info) {
      this.removeDiscoveryFileIfOwned(this.info.port);
      this.info = null;
    }
  }

  private listenWithFallback(server: http.Server, port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE' && port !== 0) {
          server.removeListener('error', onError);
          server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve(typeof addr === 'object' && addr ? addr.port : 0);
          });
          server.once('error', reject);
        } else {
          reject(err);
        }
      };

      server.once('error', onError);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', onError);
        const addr = server.address();
        resolve(typeof addr === 'object' && addr ? addr.port : port);
      });
    });
  }

  private writeDiscoveryFile(info: ServerInfo): void {
    try {
      fs.mkdirSync(DISCOVERY_DIR, { recursive: true });
      fs.writeFileSync(DISCOVERY_FILE, JSON.stringify(info, null, 2), 'utf8');
    } catch {
      // Non-fatal if home dir is read-only
    }
  }

  private removeDiscoveryFileIfOwned(port: number): void {
    try {
      if (!fs.existsSync(DISCOVERY_FILE)) {
        return;
      }
      const existing = JSON.parse(fs.readFileSync(DISCOVERY_FILE, 'utf8')) as ServerInfo;
      if (existing.port === port && existing.pid === process.pid) {
        fs.unlinkSync(DISCOVERY_FILE);
      }
    } catch {
      // Ignore cleanup errors
    }
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = (req.method ?? 'GET').toUpperCase();

    try {
      if (method === 'GET' && (url.pathname === '/health' || url.pathname === '/status')) {
        this.sendJson(res, 200, {
          ok: true,
          server: this.info,
          session: this.session.getStatus(),
        });
        return;
      }

      if (method !== 'POST') {
        this.sendJson(res, 405, { ok: false, error: 'Method not allowed' });
        return;
      }

      const body = await this.readJsonBody(req);

      switch (url.pathname) {
        case '/load': {
          const status = await this.session.load(body as LoadRequest);
          this.sendJson(res, 200, { ok: true, session: status });
          return;
        }
        case '/type': {
          const count = typeof body.count === 'number' ? body.count : undefined;
          const status = await this.session.typeChars(count);
          this.sendJson(res, 200, { ok: true, session: status });
          return;
        }
        case '/tab': {
          const mode =
            body.mode === 'word' || body.mode === 'line' || body.mode === 'smart'
              ? body.mode
              : 'smart';
          const status = await this.session.tabComplete(mode);
          this.sendJson(res, 200, { ok: true, session: status });
          return;
        }
        case '/enter': {
          const status = await this.session.enterLine();
          this.sendJson(res, 200, { ok: true, session: status });
          return;
        }
        case '/backspace': {
          const count = typeof body.count === 'number' ? body.count : 1;
          const status = await this.session.backspace(count);
          this.sendJson(res, 200, { ok: true, session: status });
          return;
        }
        case '/typo': {
          const text = typeof body.text === 'string' ? body.text : '';
          const pauseMs = typeof body.pauseMs === 'number' ? body.pauseMs : 200;
          const status = await this.session.simulateTypo(text, pauseMs);
          this.sendJson(res, 200, { ok: true, session: status });
          return;
        }
        case '/autoplay': {
          const status = await this.session.startAutoplay(body);
          this.sendJson(res, 200, { ok: true, session: status });
          return;
        }
        case '/run-script': {
          let steps: ScriptStep[];
          let baseDir: string | undefined =
            typeof body.baseDir === 'string' ? body.baseDir : undefined;

          if (typeof body.scriptFile === 'string') {
            const abs = path.resolve(body.scriptFile);
            const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
            steps = Array.isArray(parsed) ? parsed : parsed.steps;
            baseDir = baseDir ?? path.dirname(abs);
          } else if (Array.isArray(body.steps)) {
            steps = body.steps as ScriptStep[];
          } else {
            throw new Error('Provide "steps" array or "scriptFile" path');
          }

          const wait = body.wait !== false;
          const status = await this.session.runScript(steps, baseDir, wait);
          this.sendJson(res, 200, { ok: true, session: status });
          return;
        }
        case '/next-stage': {
          const status = await this.session.nextStage(Boolean(body.saveFirst));
          this.sendJson(res, 200, { ok: true, session: status });
          return;
        }
        case '/stage': {
          if (typeof body.index !== 'number') {
            throw new Error('Missing numeric "index"');
          }
          const status = await this.session.gotoStage(body.index, Boolean(body.saveFirst));
          this.sendJson(res, 200, { ok: true, session: status });
          return;
        }
        case '/save': {
          const saved = await this.session.saveTarget();
          this.sendJson(res, 200, { ok: true, saved, session: this.session.getStatus() });
          return;
        }
        case '/focus': {
          await this.session.focusEditor();
          this.sendJson(res, 200, { ok: true, session: this.session.getStatus() });
          return;
        }
        case '/pause': {
          const status = this.session.setPaused(true);
          this.sendJson(res, 200, { ok: true, session: status });
          return;
        }
        case '/resume': {
          const status = this.session.setPaused(false);
          this.sendJson(res, 200, { ok: true, session: status });
          return;
        }
        case '/stop': {
          this.session.stop();
          this.sendJson(res, 200, { ok: true, session: this.session.getStatus() });
          return;
        }
        case '/reset': {
          const status = await this.session.reset();
          this.sendJson(res, 200, { ok: true, session: status });
          return;
        }
        default:
          this.sendJson(res, 404, { ok: false, error: `Unknown endpoint: ${url.pathname}` });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.sendJson(res, 400, { ok: false, error: message });
    }
  }

  private readJsonBody(req: http.IncomingMessage): Promise<Record<string, any>> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(raw));
        } catch {
          reject(new Error('Invalid JSON body'));
        }
      });
      req.on('error', reject);
    });
  }

  private sendJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  }
}
