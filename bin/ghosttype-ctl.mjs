#!/usr/bin/env node
/**
 * Zero-dependency CLI controller for GhostType VS Code extension.
 * Automatically discovers the running VS Code instance via ~/.ghosttype/server.json
 * (or override with --port / GHOSTTYPE_PORT).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function discoverServerUrl(portOverride) {
  if (portOverride) {
    return `http://127.0.0.1:${portOverride}`;
  }
  if (process.env.GHOSTTYPE_PORT) {
    return `http://127.0.0.1:${process.env.GHOSTTYPE_PORT}`;
  }
  const discoveryFile = path.join(os.homedir(), '.ghosttype', 'server.json');
  if (fs.existsSync(discoveryFile)) {
    try {
      const info = JSON.parse(fs.readFileSync(discoveryFile, 'utf8'));
      if (info && info.port) {
        return `http://${info.host || '127.0.0.1'}:${info.port}`;
      }
    } catch {
      // Fall back to default port
    }
  }
  return 'http://127.0.0.1:37123';
}

function parseFlags(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

async function request(baseUrl, method, endpoint, body) {
  const res = await fetch(`${baseUrl}${endpoint}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function printHelp() {
  console.log(`GhostType CLI controller

Usage:
  ghosttype-ctl <command> [args] [flags]

Commands:
  status                                  Show server & session status
  load <file> [--target <path>]           Load a single finished code file
  load-versions <v1> <v2> ... --target <path>
                                          Load multiple runnable versions targeting one file
  type [count]                            Type next N characters (default 1)
  tab [--mode smart|word|line]            Trigger smart Tab completion
  enter                                   Advance to next line with indent
  backspace [count]                       Step back N characters
  typo <wrongText> [--pause <ms>]         Simulate a typo and fix it
  autoplay [--wpm 95] [--tab-rate 0.25] [--typo-rate 0.015] [--all-stages] [--wait]
                                          Play naturally with human typing rhythm
  next-stage [--save]                     Transition to next version (in-place diff edit)
  stage <index> [--save]                  Jump to specific version stage (0-based)
  run <script.json> [--no-wait]           Execute a declarative JSON demo script
  save | focus | pause | resume | reset | stop

Global flags:
  --port <number>                         Override control server port
`);
}

async function main() {
  const { positional, flags } = parseFlags(process.argv.slice(2));
  const cmd = positional[0];
  if (!cmd || cmd === 'help' || flags.help) {
    printHelp();
    return;
  }

  const baseUrl = discoverServerUrl(flags.port);
  let result;

  switch (cmd) {
    case 'status':
      result = await request(baseUrl, 'GET', '/status');
      break;
    case 'load': {
      const file = positional[1];
      if (!file) throw new Error('Missing <file>');
      result = await request(baseUrl, 'POST', '/load', {
        sourcePath: path.resolve(file),
        targetPath: flags.target ? path.resolve(flags.target) : undefined,
        clearTarget: flags['no-clear'] ? false : true,
        languageId: flags.lang,
      });
      break;
    }
    case 'load-versions': {
      const files = positional.slice(1);
      if (files.length === 0) throw new Error('Provide at least one version file');
      result = await request(baseUrl, 'POST', '/load', {
        versions: files.map((f) => ({
          label: path.basename(f),
          file: path.resolve(f),
        })),
        targetPath: flags.target ? path.resolve(flags.target) : undefined,
        clearTarget: flags['no-clear'] ? false : true,
      });
      break;
    }
    case 'type':
      result = await request(baseUrl, 'POST', '/type', {
        count: positional[1] ? Number(positional[1]) : 1,
      });
      break;
    case 'tab':
      result = await request(baseUrl, 'POST', '/tab', {
        mode: flags.mode || 'smart',
      });
      break;
    case 'enter':
      result = await request(baseUrl, 'POST', '/enter', {});
      break;
    case 'backspace':
      result = await request(baseUrl, 'POST', '/backspace', {
        count: positional[1] ? Number(positional[1]) : 1,
      });
      break;
    case 'typo':
      result = await request(baseUrl, 'POST', '/typo', {
        text: positional[1] || 'teh',
        pauseMs: flags.pause ? Number(flags.pause) : 200,
      });
      break;
    case 'autoplay':
      result = await request(baseUrl, 'POST', '/autoplay', {
        wpm: flags.wpm ? Number(flags.wpm) : undefined,
        jitter: flags.jitter ? Number(flags.jitter) : undefined,
        tabRate: flags['tab-rate'] !== undefined ? Number(flags['tab-rate']) : undefined,
        typoRate: flags['typo-rate'] !== undefined ? Number(flags['typo-rate']) : undefined,
        allStages: Boolean(flags['all-stages']),
        wait: Boolean(flags.wait),
      });
      break;
    case 'next-stage':
      result = await request(baseUrl, 'POST', '/next-stage', {
        saveFirst: Boolean(flags.save),
      });
      break;
    case 'stage':
      result = await request(baseUrl, 'POST', '/stage', {
        index: Number(positional[1]),
        saveFirst: Boolean(flags.save),
      });
      break;
    case 'run': {
      const scriptFile = positional[1];
      if (!scriptFile) throw new Error('Missing <script.json>');
      result = await request(baseUrl, 'POST', '/run-script', {
        scriptFile: path.resolve(scriptFile),
        wait: !flags['no-wait'],
      });
      break;
    }
    case 'save':
    case 'focus':
    case 'pause':
    case 'resume':
    case 'reset':
    case 'stop':
      result = await request(baseUrl, 'POST', `/${cmd}`, {});
      break;
    default:
      throw new Error(`Unknown command: ${cmd}`);
  }

  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
