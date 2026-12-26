import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { GhostTypeControlServer } from './server';
import { GhostTypeSessionManager, ScriptStep } from './session';

let sessionManager: GhostTypeSessionManager | null = null;
let controlServer: GhostTypeControlServer | null = null;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  sessionManager = new GhostTypeSessionManager();
  controlServer = new GhostTypeControlServer(sessionManager);

  context.subscriptions.push(sessionManager, controlServer);

  const cfg = vscode.workspace.getConfiguration('ghosttype');
  if (cfg.get<boolean>('serverEnabled', true)) {
    const port = cfg.get<number>('serverPort', 37123);
    try {
      await controlServer.start(port);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      void vscode.window.showWarningMessage(
        `GhostType control server failed to start: ${msg}`
      );
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('ghosttype.startFromFile', async (uri?: vscode.Uri) => {
      let sourceUri = uri;
      if (!sourceUri) {
        const picked = await vscode.window.showOpenDialog({
          canSelectMany: false,
          openLabel: 'Select Finished Code File',
        });
        if (!picked || picked.length === 0) {
          return;
        }
        sourceUri = picked[0];
      }

      // If user picked a .ghosttype.json / script file, run it directly
      if (sourceUri.fsPath.endsWith('.ghosttype.json')) {
        await runScriptFromFile(sourceUri.fsPath);
        return;
      }

      await sessionManager!.load({ sourcePath: sourceUri.fsPath });
    }),

    vscode.commands.registerCommand('ghosttype.startFromActiveFile', async () => {
      const active = vscode.window.activeTextEditor;
      if (!active) {
        void vscode.window.showWarningMessage('No active editor to use as source.');
        return;
      }
      const doc = active.document;
      const content = doc.getText();
      const label = path.basename(doc.fileName || 'demo');
      await sessionManager!.load({
        versions: [{ label, content }],
        languageId: doc.languageId,
      });
    }),

    vscode.commands.registerCommand('ghosttype.startFromVersions', async () => {
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: true,
        openLabel: 'Select Version Files (v1, v2, ...)',
      });
      if (!picked || picked.length === 0) {
        return;
      }
      // Natural sort by filename so v1, v2, v10 stay in order
      const sorted = [...picked].sort((a, b) =>
        path.basename(a.fsPath).localeCompare(path.basename(b.fsPath), undefined, {
          numeric: true,
          sensitivity: 'base',
        })
      );

      const defaultTarget = path.join(
        path.dirname(sorted[0].fsPath),
        `demo${path.extname(sorted[0].fsPath)}`
      );
      const targetInput = await vscode.window.showInputBox({
        prompt:
          'Target file path to edit in place (leave empty for an untitled editor)',
        value: defaultTarget,
      });
      if (targetInput === undefined) {
        return;
      }

      await sessionManager!.load({
        versions: sorted.map((u) => ({
          label: path.basename(u.fsPath),
          file: u.fsPath,
        })),
        targetPath: targetInput.trim() || undefined,
        clearTarget: true,
      });
    }),

    vscode.commands.registerCommand('ghosttype.nextStage', async () => {
      try {
        await sessionManager!.nextStage(true);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showInformationMessage(`GhostType: ${msg}`);
      }
    }),

    vscode.commands.registerCommand('ghosttype.stop', () => {
      sessionManager!.stop();
    }),

    vscode.commands.registerCommand('ghosttype.togglePause', () => {
      sessionManager!.togglePause();
    }),

    vscode.commands.registerCommand('ghosttype.reset', async () => {
      await sessionManager!.reset();
    }),

    vscode.commands.registerCommand('ghosttype.autoplay', async () => {
      try {
        await sessionManager!.startAutoplay({ wait: false });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showWarningMessage(`GhostType: ${msg}`);
      }
    }),

    vscode.commands.registerCommand('ghosttype.runScriptFile', async (uri?: vscode.Uri) => {
      let scriptUri = uri;
      if (!scriptUri) {
        const picked = await vscode.window.showOpenDialog({
          canSelectMany: false,
          filters: { 'GhostType Script': ['json'] },
          openLabel: 'Run GhostType Script',
        });
        if (!picked || picked.length === 0) {
          return;
        }
        scriptUri = picked[0];
      }
      await runScriptFromFile(scriptUri.fsPath);
    }),

    vscode.commands.registerCommand('ghosttype.tab', async () => {
      await sessionManager!.tabComplete('smart');
    }),

    vscode.commands.registerCommand('ghosttype.completeLine', async () => {
      await sessionManager!.tabComplete('line');
    }),

    vscode.commands.registerCommand('ghosttype.enter', async () => {
      await sessionManager!.enterLine();
    }),

    vscode.commands.registerCommand('ghosttype.backspace', async () => {
      await sessionManager!.backspace(1);
    }),

    vscode.commands.registerCommand('ghosttype.showServerInfo', () => {
      const info = controlServer?.getInfo();
      if (!info) {
        void vscode.window.showInformationMessage('GhostType control server is not running.');
        return;
      }
      void vscode.window.showInformationMessage(
        `GhostType API: http://${info.host}:${info.port} (discovery: ~/.ghosttype/server.json)`
      );
    })
  );
}

async function runScriptFromFile(filePath: string): Promise<void> {
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const steps: ScriptStep[] = Array.isArray(parsed) ? parsed : parsed.steps;
  if (!Array.isArray(steps)) {
    void vscode.window.showErrorMessage('Invalid GhostType script: expected "steps" array.');
    return;
  }
  await sessionManager!.runScript(steps, path.dirname(filePath), false);
}

export function deactivate(): void {
  controlServer?.dispose();
  sessionManager?.dispose();
  controlServer = null;
  sessionManager = null;
}
