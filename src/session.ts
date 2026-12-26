import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { TabMode } from './engine';
import {
  AutoplayOptions,
  computeKeystrokeDelay,
  jitterFactor,
  pickNeighborTypo,
  sleep,
} from './humanizer';
import {
  CodeVersion,
  EditorAction,
  StageStatus,
  StageTypingController,
} from './stageController';

export interface LoadRequest {
  /** Single source file path */
  sourcePath?: string;
  /** Multiple runnable version files (or inline content) */
  versions?: Array<{
    label?: string;
    file?: string;
    content?: string;
  }>;
  /** Real workspace file to edit in place (so it can be saved & executed) */
  targetPath?: string;
  /** Clear target file before starting stage 0 (default: true when targetPath is new/empty or single file) */
  clearTarget?: boolean;
  /** Language ID when opening an untitled editor */
  languageId?: string;
  /** Base directory for resolving relative paths */
  baseDir?: string;
}

export type ScriptStep =
  | ({ action: 'load' } & LoadRequest)
  | { action: 'wait'; ms: number }
  | { action: 'type'; count?: number; delayMs?: number }
  | { action: 'tab'; mode?: TabMode }
  | { action: 'enter' }
  | { action: 'backspace'; count?: number }
  | { action: 'typo'; text: string; pauseMs?: number }
  | ({ action: 'autoplay' } & AutoplayOptions)
  | { action: 'nextStage'; saveFirst?: boolean }
  | { action: 'stage'; index: number; saveFirst?: boolean }
  | { action: 'save' }
  | { action: 'focusEditor' }
  | { action: 'terminal'; text: string; name?: string; show?: boolean }
  | { action: 'command'; id: string; args?: unknown[] };

export interface SessionStatus {
  active: boolean;
  paused: boolean;
  playing: boolean;
  targetUri: string | null;
  targetPath: string | null;
  stage: StageStatus | null;
}

export class GhostTypeSessionManager implements vscode.Disposable {
  private controller: StageTypingController | null = null;
  private targetUri: vscode.Uri | null = null;
  private paused = false;
  private playing = false;
  private abortController: AbortController | null = null;
  private typeOverrideDisposable: vscode.Disposable | null = null;
  private ghostDecoration: vscode.TextEditorDecorationType;
  private statusBarItem: vscode.StatusBarItem;
  private terminals = new Map<string, vscode.Terminal>();
  private disposables: vscode.Disposable[] = [];
  private busyQueue: Promise<void> = Promise.resolve();

  constructor() {
    this.ghostDecoration = vscode.window.createTextEditorDecorationType({
      after: {
        color: new vscode.ThemeColor('editorGhostText.foreground'),
        fontStyle: 'normal',
      },
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    });

    this.statusBarItem = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      100
    );
    this.statusBarItem.command = 'ghosttype.togglePause';

    this.disposables.push(
      this.ghostDecoration,
      this.statusBarItem,
      vscode.window.onDidChangeActiveTextEditor(() => {
        this.syncContextKeys();
        this.refreshGhostHint();
      }),
      vscode.window.onDidCloseTerminal((term) => {
        for (const [k, v] of this.terminals.entries()) {
          if (v === term) {
            this.terminals.delete(k);
          }
        }
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('ghosttype')) {
          const cfg = this.getConfig();
          this.controller?.setAutoIndent(cfg.autoIndent);
          this.refreshGhostHint();
          this.updateStatusBar();
        }
      })
    );
  }

  public dispose(): void {
    this.stop();
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables = [];
  }

  public getConfig() {
    const cfg = vscode.workspace.getConfiguration('ghosttype');
    return {
      autoIndent: cfg.get<boolean>('autoIndent', true),
      showCompletionHint: cfg.get<boolean>('showCompletionHint', true),
      charsPerKeystroke: Math.max(1, cfg.get<number>('charsPerKeystroke', 1)),
      defaultWpm: cfg.get<number>('defaultWpm', 95),
      hideStatusBar: cfg.get<boolean>('hideStatusBar', false),
    };
  }

  public getStatus(): SessionStatus {
    return {
      active: this.controller !== null && this.targetUri !== null,
      paused: this.paused,
      playing: this.playing,
      targetUri: this.targetUri ? this.targetUri.toString() : null,
      targetPath:
        this.targetUri && this.targetUri.scheme === 'file' ? this.targetUri.fsPath : null,
      stage: this.controller ? this.controller.getStatus() : null,
    };
  }

  public async load(req: LoadRequest): Promise<SessionStatus> {
    this.cancelPlayback();

    const baseDir =
      req.baseDir ??
      vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ??
      process.cwd();

    const versions: CodeVersion[] = [];

    if (req.versions && req.versions.length > 0) {
      for (let i = 0; i < req.versions.length; i++) {
        const v = req.versions[i];
        if (v.content !== undefined) {
          versions.push({
            label: v.label ?? `v${i + 1}`,
            content: v.content,
          });
        } else if (v.file) {
          const abs = path.isAbsolute(v.file) ? v.file : path.resolve(baseDir, v.file);
          const content = fs.readFileSync(abs, 'utf8');
          versions.push({
            label: v.label ?? path.basename(abs),
            content,
            sourcePath: abs,
          });
        } else {
          throw new Error(`Version #${i + 1} must specify either "file" or "content"`);
        }
      }
    } else if (req.sourcePath) {
      const abs = path.isAbsolute(req.sourcePath)
        ? req.sourcePath
        : path.resolve(baseDir, req.sourcePath);
      const content = fs.readFileSync(abs, 'utf8');
      versions.push({
        label: path.basename(abs),
        content,
        sourcePath: abs,
      });
    } else {
      throw new Error('Load request must specify "sourcePath" or "versions"');
    }

    let doc: vscode.TextDocument;
    const clearTarget = req.clearTarget ?? true;

    if (req.targetPath) {
      const absTarget = path.isAbsolute(req.targetPath)
        ? req.targetPath
        : path.resolve(baseDir, req.targetPath);
      fs.mkdirSync(path.dirname(absTarget), { recursive: true });
      if (!fs.existsSync(absTarget)) {
        fs.writeFileSync(absTarget, '', 'utf8');
      }
      doc = await vscode.workspace.openTextDocument(vscode.Uri.file(absTarget));
    } else {
      const inferredLang =
        req.languageId ?? this.inferLanguageId(versions[0].sourcePath);
      doc = await vscode.workspace.openTextDocument({
        language: inferredLang,
        content: '',
      });
    }

    const editor = await vscode.window.showTextDocument(doc, {
      preview: false,
      preserveFocus: false,
    });

    if (clearTarget && doc.getText().length > 0) {
      const fullRange = new vscode.Range(
        doc.positionAt(0),
        doc.positionAt(doc.getText().length)
      );
      await editor.edit(
        (eb) => eb.delete(fullRange),
        { undoStopBefore: false, undoStopAfter: false }
      );
    }

    const initialText = editor.document.getText();
    const cfg = this.getConfig();
    this.controller = new StageTypingController(versions, initialText, cfg.autoIndent);
    this.targetUri = editor.document.uri;
    this.paused = false;

    const startPos = editor.document.positionAt(0);
    editor.selection = new vscode.Selection(startPos, startPos);

    this.installTypeOverride();
    this.syncContextKeys();
    this.refreshGhostHint();
    this.updateStatusBar();

    return this.getStatus();
  }

  public stop(): void {
    this.cancelPlayback();
    this.clearGhostHint();
    this.disposeTypeOverride();
    this.controller = null;
    this.targetUri = null;
    this.paused = false;
    this.syncContextKeys();
    this.updateStatusBar();
  }

  public setPaused(paused: boolean): SessionStatus {
    this.paused = paused;
    this.syncContextKeys();
    this.refreshGhostHint();
    this.updateStatusBar();
    return this.getStatus();
  }

  public togglePause(): SessionStatus {
    return this.setPaused(!this.paused);
  }

  public async reset(): Promise<SessionStatus> {
    if (!this.controller || !this.targetUri) {
      return this.getStatus();
    }
    this.cancelPlayback();
    const editor = await this.ensureTargetEditor();
    if (!editor) {
      return this.getStatus();
    }
    const text = editor.document.getText();
    if (text.length > 0) {
      const fullRange = new vscode.Range(
        editor.document.positionAt(0),
        editor.document.positionAt(text.length)
      );
      await editor.edit(
        (eb) => eb.delete(fullRange),
        { undoStopBefore: false, undoStopAfter: false }
      );
    }
    this.controller.loadStage(0, '');
    const zero = editor.document.positionAt(0);
    editor.selection = new vscode.Selection(zero, zero);
    this.paused = false;
    this.syncContextKeys();
    this.refreshGhostHint();
    this.updateStatusBar();
    return this.getStatus();
  }

  public async nextStage(saveFirst = false): Promise<SessionStatus> {
    if (!this.controller || !this.targetUri) {
      throw new Error('No active GhostType session');
    }
    const editor = await this.ensureTargetEditor();
    if (!editor) {
      throw new Error('Target editor is not available');
    }
    if (saveFirst && editor.document.uri.scheme === 'file') {
      await editor.document.save();
    }
    const moved = this.controller.nextStage(editor.document.getText());
    if (!moved) {
      throw new Error('Already at the last version stage');
    }
    this.refreshGhostHint();
    this.updateStatusBar();
    return this.getStatus();
  }

  public async gotoStage(index: number, saveFirst = false): Promise<SessionStatus> {
    if (!this.controller || !this.targetUri) {
      throw new Error('No active GhostType session');
    }
    const editor = await this.ensureTargetEditor();
    if (!editor) {
      throw new Error('Target editor is not available');
    }
    if (saveFirst && editor.document.uri.scheme === 'file') {
      await editor.document.save();
    }
    this.controller.loadStage(index, editor.document.getText());
    this.refreshGhostHint();
    this.updateStatusBar();
    return this.getStatus();
  }

  public async saveTarget(): Promise<boolean> {
    const editor = await this.ensureTargetEditor();
    if (!editor || editor.document.uri.scheme !== 'file') {
      return false;
    }
    return editor.document.save();
  }

  public async focusEditor(): Promise<void> {
    await this.ensureTargetEditor();
  }

  public async typeChars(count?: number): Promise<SessionStatus> {
    return this.enqueue(async () => {
      if (!this.controller) {
        return;
      }
      const n = count ?? this.getConfig().charsPerKeystroke;
      const actions = this.controller.handleType(n);
      await this.applyActions(actions);
    });
  }

  public async tabComplete(mode: TabMode = 'smart'): Promise<SessionStatus> {
    return this.enqueue(async () => {
      if (!this.controller) {
        return;
      }
      const actions = this.controller.handleTab(mode);
      await this.applyActions(actions);
    });
  }

  public async enterLine(): Promise<SessionStatus> {
    return this.enqueue(async () => {
      if (!this.controller) {
        return;
      }
      const actions = this.controller.handleEnter();
      await this.applyActions(actions);
    });
  }

  public async backspace(count = 1): Promise<SessionStatus> {
    return this.enqueue(async () => {
      if (!this.controller) {
        return;
      }
      const actions = this.controller.handleBackspace(count);
      await this.applyActions(actions);
    });
  }

  public async simulateTypo(wrongText: string, pauseMs = 200): Promise<SessionStatus> {
    return this.enqueue(async () => {
      const editor = await this.ensureTargetEditor();
      if (!editor || !wrongText) {
        return;
      }
      const cfg = this.getConfig();
      for (const ch of wrongText) {
        await this.insertRaw(editor, ch);
        await sleep(computeKeystrokeDelay(ch, cfg.defaultWpm, 0.25, 0));
      }
      await sleep(pauseMs);
      for (let i = 0; i < wrongText.length; i++) {
        await this.deleteRaw(editor, 1);
        await sleep(Math.round(55 * jitterFactor(0.25)));
      }
      this.refreshGhostHint();
    });
  }

  public async startAutoplay(options: AutoplayOptions = {}): Promise<SessionStatus> {
    if (!this.controller || !this.targetUri) {
      throw new Error('No active GhostType session');
    }
    this.cancelPlayback();

    const ac = new AbortController();
    this.abortController = ac;
    this.playing = true;
    this.paused = false;
    this.syncContextKeys();
    this.updateStatusBar();

    const runner = this.runAutoplayLoop(options, ac.signal).finally(() => {
      if (this.abortController === ac) {
        this.abortController = null;
        this.playing = false;
        this.syncContextKeys();
        this.updateStatusBar();
      }
    });

    if (options.wait) {
      await runner;
    } else {
      runner.catch(() => {
        // Ignore cancellation errors in background mode
      });
    }

    return this.getStatus();
  }

  public async runScript(
    steps: ScriptStep[],
    baseDir?: string,
    wait = true
  ): Promise<SessionStatus> {
    this.cancelPlayback();
    const ac = new AbortController();
    this.abortController = ac;
    this.playing = true;
    this.syncContextKeys();
    this.updateStatusBar();

    const runner = (async () => {
      for (const step of steps) {
        if (ac.signal.aborted) {
          break;
        }
        await this.waitWhilePaused(ac.signal);

        switch (step.action) {
          case 'load': {
            await this.load({ ...step, baseDir: step.baseDir ?? baseDir });
            // Re-attach this script's abortController because load() clears previous playback
            this.abortController = ac;
            this.playing = true;
            break;
          }
          case 'wait':
            await sleep(step.ms, ac.signal);
            break;
          case 'type': {
            const count = step.count ?? 1;
            if (step.delayMs && count > 1) {
              for (let i = 0; i < count; i++) {
                await this.typeChars(1);
                await sleep(step.delayMs, ac.signal);
              }
            } else {
              await this.typeChars(count);
            }
            break;
          }
          case 'tab':
            await this.tabComplete(step.mode ?? 'smart');
            break;
          case 'enter':
            await this.enterLine();
            break;
          case 'backspace':
            await this.backspace(step.count ?? 1);
            break;
          case 'typo':
            await this.simulateTypo(step.text, step.pauseMs ?? 200);
            break;
          case 'autoplay':
            await this.runAutoplayLoop({ ...step, wait: true }, ac.signal);
            break;
          case 'nextStage':
            await this.nextStage(step.saveFirst ?? false);
            break;
          case 'stage':
            await this.gotoStage(step.index, step.saveFirst ?? false);
            break;
          case 'save':
            await this.saveTarget();
            break;
          case 'focusEditor':
            await this.focusEditor();
            break;
          case 'terminal': {
            const name = step.name ?? 'GhostType Demo';
            let term = this.terminals.get(name);
            if (!term) {
              term = vscode.window.createTerminal(name);
              this.terminals.set(name, term);
            }
            if (step.show !== false) {
              term.show(true);
            }
            term.sendText(step.text, true);
            break;
          }
          case 'command':
            await vscode.commands.executeCommand(step.id, ...(step.args ?? []));
            break;
        }
      }
    })().finally(() => {
      if (this.abortController === ac) {
        this.abortController = null;
        this.playing = false;
        this.syncContextKeys();
        this.updateStatusBar();
      }
    });

    if (wait) {
      await runner;
    } else {
      runner.catch(() => {});
    }
    return this.getStatus();
  }

  private async runAutoplayLoop(
    options: AutoplayOptions,
    signal: AbortSignal
  ): Promise<void> {
    const cfg = this.getConfig();
    const wpm = options.wpm ?? cfg.defaultWpm;
    const jitter = options.jitter ?? 0.35;
    const tabRate = options.tabRate ?? 0.25;
    const typoRate = options.typoRate ?? 0.015;
    const hunkPauseMs = options.hunkPauseMs ?? 420;
    const linePauseMs = options.linePauseMs ?? 220;
    const tabThinkMs = options.tabThinkMs ?? 240;
    const allStages = options.allStages ?? false;
    const stagePauseMs = options.stagePauseMs ?? 1200;
    const autoSaveStage = options.autoSaveStage ?? true;

    let wordCharsTyped = 0;

    while (this.controller && !signal.aborted) {
      await this.waitWhilePaused(signal);

      if (this.controller.isStageDone()) {
        if (autoSaveStage) {
          await this.saveTarget();
        }
        if (allStages && this.controller.hasNextStage()) {
          await sleep(stagePauseMs, signal);
          await this.nextStage(false);
          wordCharsTyped = 0;
          continue;
        }
        break;
      }

      // Handle cursor jump to a new diff hunk with a natural visual pause
      const pendingMove = this.controller.consumePendingMove();
      if (pendingMove) {
        await this.applyActions([pendingMove]);
        await sleep(Math.round(hunkPauseMs * jitterFactor(0.25)), signal);
        wordCharsTyped = 0;
        continue;
      }

      const step = this.controller.getCurrentStep();
      if (!step) {
        break;
      }

      if (step.type === 'delete') {
        const remaining = this.controller.getDeleteRemaining();
        if (remaining > 24) {
          // Select multi-line block, pause briefly so viewer sees it, then delete
          const actions = this.controller.handleTab('smart');
          await this.applyActions(actions, signal);
          await sleep(Math.round(280 * jitterFactor(0.25)), signal);
        } else {
          // Natural rapid backspace for short deletions
          const actions = this.controller.handleBackspace(1);
          await this.applyActions(actions, signal);
          await sleep(Math.round(52 * jitterFactor(0.3)), signal);
        }
        continue;
      }

      if (step.type === 'insert') {
        const insertEngine = this.controller.getInsertEngine();
        const hint = insertEngine ? insertEngine.getInlineHint('smart') : '';

        // Realistic Tab completion after typing 2-4 chars of a longer token/line
        if (
          tabRate > 0 &&
          wordCharsTyped >= 2 &&
          hint.length >= 4 &&
          Math.random() < tabRate * 0.35
        ) {
          this.refreshGhostHint();
          await sleep(Math.round(tabThinkMs * jitterFactor(0.3)), signal);
          const actions = this.controller.handleTab('smart');
          await this.applyActions(actions, signal);
          wordCharsTyped = 0;
          await sleep(Math.round(130 * jitterFactor(0.3)), signal);
          continue;
        }

        // Optional realistic adjacent-key typo
        if (typoRate > 0 && insertEngine && Math.random() < typoRate) {
          const nextCh = insertEngine.getSource()[insertEngine.getCursor()];
          const wrong = nextCh ? pickNeighborTypo(nextCh) : null;
          if (wrong) {
            const editor = await this.ensureTargetEditor();
            if (editor) {
              await this.insertRaw(editor, wrong);
              await sleep(Math.round(170 * jitterFactor(0.3)), signal);
              await this.deleteRaw(editor, 1);
              await sleep(Math.round(75 * jitterFactor(0.25)), signal);
            }
          }
        }

        const actions = this.controller.handleType(1);
        await this.applyActions(actions, signal);

        const inserted = actions
          .filter((a): a is { kind: 'insert'; text: string } => a.kind === 'insert')
          .map((a) => a.text)
          .join('');

        if (/^[A-Za-z0-9_$]+$/.test(inserted)) {
          wordCharsTyped += inserted.length;
        } else {
          wordCharsTyped = 0;
        }

        const delay = computeKeystrokeDelay(inserted, wpm, jitter, linePauseMs);
        await sleep(delay, signal);
      }
    }
  }

  private async waitWhilePaused(signal: AbortSignal): Promise<void> {
    while (this.paused && !signal.aborted) {
      await sleep(80, signal);
    }
  }

  private cancelPlayback(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.playing = false;
  }

  private enqueue(fn: () => Promise<void>): Promise<SessionStatus> {
    this.busyQueue = this.busyQueue.then(fn, fn);
    return this.busyQueue.then(() => this.getStatus());
  }

  private async applyActions(
    actions: EditorAction[],
    signal?: AbortSignal
  ): Promise<void> {
    if (actions.length === 0) {
      this.refreshGhostHint();
      this.updateStatusBar();
      return;
    }
    const editor = await this.ensureTargetEditor();
    if (!editor) {
      return;
    }

    for (const action of actions) {
      if (action.kind === 'move') {
        const clamped = Math.max(
          0,
          Math.min(action.offset, editor.document.getText().length)
        );
        const pos = editor.document.positionAt(clamped);
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(
          new vscode.Range(pos, pos),
          vscode.TextEditorRevealType.InCenterIfOutsideViewport
        );
      } else if (action.kind === 'delete') {
        const endOffset = editor.document.offsetAt(editor.selection.active);
        const startOffset = Math.max(0, endOffset - action.count);
        const startPos = editor.document.positionAt(startOffset);
        const endPos = editor.document.positionAt(endOffset);
        if (action.selectFirst) {
          editor.selection = new vscode.Selection(startPos, endPos);
          editor.revealRange(
            new vscode.Range(startPos, endPos),
            vscode.TextEditorRevealType.InCenterIfOutsideViewport
          );
          await sleep(240, signal);
        }
        await editor.edit(
          (eb) => eb.delete(new vscode.Range(startPos, endPos)),
          { undoStopBefore: false, undoStopAfter: false }
        );
        const newPos = editor.document.positionAt(startOffset);
        editor.selection = new vscode.Selection(newPos, newPos);
        editor.revealRange(
          new vscode.Range(newPos, newPos),
          vscode.TextEditorRevealType.InCenterIfOutsideViewport
        );
      } else if (action.kind === 'insert') {
        await this.insertRaw(editor, action.text);
      }
    }

    this.refreshGhostHint();
    this.updateStatusBar();
  }

  private async insertRaw(editor: vscode.TextEditor, text: string): Promise<void> {
    const pos = editor.selection.active;
    const baseOffset = editor.document.offsetAt(pos);
    await editor.edit(
      (eb) => eb.insert(pos, text),
      { undoStopBefore: false, undoStopAfter: false }
    );
    const newPos = editor.document.positionAt(baseOffset + text.length);
    editor.selection = new vscode.Selection(newPos, newPos);
    editor.revealRange(
      new vscode.Range(newPos, newPos),
      vscode.TextEditorRevealType.InCenterIfOutsideViewport
    );
  }

  private async deleteRaw(editor: vscode.TextEditor, count: number): Promise<void> {
    const endOffset = editor.document.offsetAt(editor.selection.active);
    const startOffset = Math.max(0, endOffset - count);
    const startPos = editor.document.positionAt(startOffset);
    const endPos = editor.document.positionAt(endOffset);
    await editor.edit(
      (eb) => eb.delete(new vscode.Range(startPos, endPos)),
      { undoStopBefore: false, undoStopAfter: false }
    );
    const newPos = editor.document.positionAt(startOffset);
    editor.selection = new vscode.Selection(newPos, newPos);
  }

  private async ensureTargetEditor(): Promise<vscode.TextEditor | null> {
    if (!this.targetUri) {
      return null;
    }
    const active = vscode.window.activeTextEditor;
    if (active && active.document.uri.toString() === this.targetUri.toString()) {
      return active;
    }
    const visible = vscode.window.visibleTextEditors.find(
      (e) => e.document.uri.toString() === this.targetUri!.toString()
    );
    if (visible) {
      return vscode.window.showTextDocument(visible.document, {
        viewColumn: visible.viewColumn,
        preserveFocus: false,
      });
    }
    try {
      const doc = await vscode.workspace.openTextDocument(this.targetUri);
      return vscode.window.showTextDocument(doc, { preserveFocus: false });
    } catch {
      return null;
    }
  }

  private installTypeOverride(): void {
    if (this.typeOverrideDisposable) {
      return;
    }
    this.typeOverrideDisposable = vscode.commands.registerCommand(
      'type',
      async (args: { text: string }) => {
        const active = vscode.window.activeTextEditor;
        const isTargetFocused =
          this.controller !== null &&
          this.targetUri !== null &&
          !this.paused &&
          active !== undefined &&
          active.document.uri.toString() === this.targetUri.toString();

        if (!isTargetFocused) {
          await vscode.commands.executeCommand('default:type', args);
          return;
        }

        if (args.text === '\n' || args.text === '\r\n') {
          await this.enterLine();
        } else {
          await this.typeChars();
        }
      }
    );
  }

  private disposeTypeOverride(): void {
    if (this.typeOverrideDisposable) {
      this.typeOverrideDisposable.dispose();
      this.typeOverrideDisposable = null;
    }
  }

  private isTargetActive(): boolean {
    const active = vscode.window.activeTextEditor;
    return (
      this.controller !== null &&
      this.targetUri !== null &&
      active !== undefined &&
      active.document.uri.toString() === this.targetUri.toString()
    );
  }

  private syncContextKeys(): void {
    const active = this.isTargetActive();
    void vscode.commands.executeCommand('setContext', 'ghosttype.active', active);
    void vscode.commands.executeCommand('setContext', 'ghosttype.paused', this.paused);
  }

  private refreshGhostHint(): void {
    const editor = vscode.window.activeTextEditor;
    if (!editor || !this.isTargetActive() || !this.controller || this.paused) {
      this.clearGhostHint();
      return;
    }
    if (!this.getConfig().showCompletionHint) {
      this.clearGhostHint();
      return;
    }
    const hint = this.controller.getInlineHint('smart');
    if (!hint) {
      this.clearGhostHint();
      return;
    }
    const pos = editor.selection.active;
    editor.setDecorations(this.ghostDecoration, [
      {
        range: new vscode.Range(pos, pos),
        renderOptions: {
          after: {
            contentText: hint,
          },
        },
      },
    ]);
  }

  private clearGhostHint(): void {
    for (const editor of vscode.window.visibleTextEditors) {
      editor.setDecorations(this.ghostDecoration, []);
    }
  }

  private updateStatusBar(): void {
    if (!this.controller || this.getConfig().hideStatusBar) {
      this.statusBarItem.hide();
      return;
    }
    const st = this.controller.getStatus();
    const pct = Math.round(st.progress * 100);
    const stagePart =
      st.stageCount > 1 ? ` [${st.stageIndex + 1}/${st.stageCount}]` : '';
    const icon = this.paused
      ? '$(debug-pause)'
      : this.playing
      ? '$(play)'
      : st.stageDone
      ? '$(check)'
      : '$(keyboard)';
    this.statusBarItem.text = `${icon} GhostType${stagePart} ${pct}%`;
    this.statusBarItem.tooltip = this.paused
      ? 'GhostType paused (click to resume)'
      : st.stageDone && this.controller.hasNextStage()
      ? 'Stage complete! Run "GhostType: Next Version Stage" to continue'
      : `Stage: ${st.stageLabel} (${st.completedOps}/${st.totalOps})`;
    this.statusBarItem.show();
  }

  private inferLanguageId(filePath?: string): string | undefined {
    if (!filePath) {
      return undefined;
    }
    const ext = path.extname(filePath).toLowerCase();
    const map: Record<string, string> = {
      '.ts': 'typescript',
      '.tsx': 'typescriptreact',
      '.js': 'javascript',
      '.jsx': 'javascriptreact',
      '.mjs': 'javascript',
      '.cjs': 'javascript',
      '.py': 'python',
      '.go': 'go',
      '.rs': 'rust',
      '.java': 'java',
      '.kt': 'kotlin',
      '.c': 'c',
      '.cpp': 'cpp',
      '.h': 'cpp',
      '.cs': 'csharp',
      '.rb': 'ruby',
      '.php': 'php',
      '.swift': 'swift',
      '.sh': 'shellscript',
      '.zsh': 'shellscript',
      '.json': 'json',
      '.yaml': 'yaml',
      '.yml': 'yaml',
      '.html': 'html',
      '.css': 'css',
      '.scss': 'scss',
      '.sql': 'sql',
      '.md': 'markdown',
      '.gd': 'gdscript',
    };
    return map[ext];
  }
}
