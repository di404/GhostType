import { computeEditSteps, EditStep } from './diff';
import { GhostTypeEngine, TabMode } from './engine';

export interface CodeVersion {
  label: string;
  content: string;
  sourcePath?: string;
}

export type EditorAction =
  | { kind: 'move'; offset: number }
  | { kind: 'delete'; count: number; selectFirst?: boolean }
  | { kind: 'insert'; text: string };

export interface StageStatus {
  stageIndex: number;
  stageCount: number;
  stageLabel: string;
  stageDone: boolean;
  allDone: boolean;
  completedOps: number;
  totalOps: number;
  progress: number;
  currentStepType: EditStep['type'] | 'done';
}

export class StageTypingController {
  private versions: CodeVersion[];
  private stageIndex = 0;
  private steps: EditStep[] = [];
  private stepIndex = 0;
  private deleteRemaining = 0;
  private insertEngine: GhostTypeEngine | null = null;
  private autoIndent: boolean;

  private totalCharsInStage = 0;
  private completedCharsInStage = 0;

  constructor(versions: CodeVersion[], initialDocText = '', autoIndent = true) {
    if (versions.length === 0) {
      throw new Error('At least one code version is required');
    }
    this.versions = versions.map((v) => ({
      ...v,
      content: v.content.replace(/\r\n/g, '\n'),
    }));
    this.autoIndent = autoIndent;
    this.loadStage(0, initialDocText);
  }

  public setAutoIndent(enabled: boolean): void {
    this.autoIndent = enabled;
    if (this.insertEngine) {
      this.insertEngine.setAutoIndent(enabled);
    }
  }

  public getVersions(): CodeVersion[] {
    return this.versions;
  }

  public getStageIndex(): number {
    return this.stageIndex;
  }

  public getCurrentVersion(): CodeVersion {
    return this.versions[this.stageIndex];
  }

  public hasNextStage(): boolean {
    return this.stageIndex + 1 < this.versions.length;
  }

  public isStageDone(): boolean {
    return this.stepIndex >= this.steps.length;
  }

  public isAllDone(): boolean {
    return this.isStageDone() && !this.hasNextStage();
  }

  public loadStage(index: number, currentDocText: string): void {
    if (index < 0 || index >= this.versions.length) {
      throw new Error(`Stage index ${index} out of range (0..${this.versions.length - 1})`);
    }
    this.stageIndex = index;
    this.steps = computeEditSteps(currentDocText, this.versions[index].content);
    this.stepIndex = 0;
    this.deleteRemaining = 0;
    this.insertEngine = null;

    this.totalCharsInStage = 0;
    this.completedCharsInStage = 0;
    for (const s of this.steps) {
      if (s.type === 'delete') {
        this.totalCharsInStage += s.count;
      } else if (s.type === 'insert') {
        this.totalCharsInStage += s.text.length;
      }
    }

    this.prepareCurrentStep();
  }

  public nextStage(currentDocText: string): boolean {
    if (!this.hasNextStage()) {
      return false;
    }
    this.loadStage(this.stageIndex + 1, currentDocText);
    return true;
  }

  public getCurrentStep(): EditStep | null {
    return this.stepIndex < this.steps.length ? this.steps[this.stepIndex] : null;
  }

  public getDeleteRemaining(): number {
    return this.deleteRemaining;
  }

  public getInsertEngine(): GhostTypeEngine | null {
    return this.insertEngine;
  }

  public getInlineHint(mode: TabMode = 'smart'): string {
    if (!this.insertEngine) {
      return '';
    }
    return this.insertEngine.getInlineHint(mode);
  }

  public getStatus(): StageStatus {
    const step = this.getCurrentStep();
    const progress =
      this.totalCharsInStage === 0
        ? 1
        : Number(
            Math.min(1, this.completedCharsInStage / this.totalCharsInStage).toFixed(4)
          );
    return {
      stageIndex: this.stageIndex,
      stageCount: this.versions.length,
      stageLabel: this.versions[this.stageIndex].label,
      stageDone: this.isStageDone(),
      allDone: this.isAllDone(),
      completedOps: this.completedCharsInStage,
      totalOps: this.totalCharsInStage,
      progress,
      currentStepType: step ? step.type : 'done',
    };
  }

  /**
   * Handles a printable keystroke in manual or scripted mode.
   */
  public handleType(count = 1): EditorAction[] {
    const actions: EditorAction[] = [];
    this.consumeMoveSteps(actions);

    const step = this.getCurrentStep();
    if (!step) {
      return actions;
    }

    if (step.type === 'delete') {
      const del = Math.min(count, this.deleteRemaining);
      if (del > 0) {
        actions.push({ kind: 'delete', count: del });
        this.deleteRemaining -= del;
        this.completedCharsInStage += del;
      }
      if (this.deleteRemaining <= 0) {
        this.advanceStep();
      }
      return actions;
    }

    if (step.type === 'insert' && this.insertEngine) {
      const chunk = this.insertEngine.nextChars(count);
      if (chunk.length > 0) {
        actions.push({ kind: 'insert', text: chunk });
        this.completedCharsInStage += chunk.length;
      }
      if (this.insertEngine.isDone()) {
        this.advanceStep();
      }
      return actions;
    }

    return actions;
  }

  /**
   * Handles Tab completion (or full-block delete if sitting on a delete step).
   */
  public handleTab(mode: TabMode = 'smart'): EditorAction[] {
    const actions: EditorAction[] = [];
    this.consumeMoveSteps(actions);

    const step = this.getCurrentStep();
    if (!step) {
      return actions;
    }

    if (step.type === 'delete') {
      const del = this.deleteRemaining;
      if (del > 0) {
        actions.push({ kind: 'delete', count: del, selectFirst: del > 12 });
        this.completedCharsInStage += del;
        this.deleteRemaining = 0;
      }
      this.advanceStep();
      return actions;
    }

    if (step.type === 'insert' && this.insertEngine) {
      const chunk = this.insertEngine.nextTab(mode);
      if (chunk.length > 0) {
        actions.push({ kind: 'insert', text: chunk });
        this.completedCharsInStage += chunk.length;
      }
      if (this.insertEngine.isDone()) {
        this.advanceStep();
      }
      return actions;
    }

    return actions;
  }

  /**
   * Handles Enter key (newline + auto-indent, or finishes current line + newline).
   */
  public handleEnter(): EditorAction[] {
    const actions: EditorAction[] = [];
    this.consumeMoveSteps(actions);

    const step = this.getCurrentStep();
    if (!step) {
      return actions;
    }

    if (step.type === 'delete') {
      return this.handleTab('smart');
    }

    if (step.type === 'insert' && this.insertEngine) {
      const chunk = this.insertEngine.nextEnter();
      if (chunk.length > 0) {
        actions.push({ kind: 'insert', text: chunk });
        this.completedCharsInStage += chunk.length;
      }
      if (this.insertEngine.isDone()) {
        this.advanceStep();
      }
      return actions;
    }

    return actions;
  }

  /**
   * Handles Backspace:
   * - If on a `delete` step, deletes `count` characters of the old code naturally.
   * - If on an `insert` step, steps back `count` characters (undoing what was just typed).
   */
  public handleBackspace(count = 1): EditorAction[] {
    const actions: EditorAction[] = [];
    this.consumeMoveSteps(actions);

    const step = this.getCurrentStep();
    if (!step) {
      return actions;
    }

    if (step.type === 'delete') {
      const del = Math.min(count, this.deleteRemaining);
      if (del > 0) {
        actions.push({ kind: 'delete', count: del });
        this.deleteRemaining -= del;
        this.completedCharsInStage += del;
      }
      if (this.deleteRemaining <= 0) {
        this.advanceStep();
      }
      return actions;
    }

    if (step.type === 'insert' && this.insertEngine) {
      const actual = this.insertEngine.stepBack(count);
      if (actual > 0) {
        actions.push({ kind: 'delete', count: actual });
        this.completedCharsInStage = Math.max(0, this.completedCharsInStage - actual);
      }
      return actions;
    }

    return actions;
  }

  /**
   * Peeks whether the very next step is a `move` step (useful for autoplay to
   * pause realistically after relocating the cursor to a new diff hunk).
   */
  public consumePendingMove(): EditorAction | null {
    const step = this.getCurrentStep();
    if (step && step.type === 'move') {
      this.advanceStep();
      return { kind: 'move', offset: step.offset };
    }
    return null;
  }

  private consumeMoveSteps(actions: EditorAction[]): void {
    while (this.stepIndex < this.steps.length && this.steps[this.stepIndex].type === 'move') {
      const moveStep = this.steps[this.stepIndex] as { type: 'move'; offset: number };
      actions.push({ kind: 'move', offset: moveStep.offset });
      this.advanceStep();
    }
  }

  private advanceStep(): void {
    this.stepIndex++;
    this.deleteRemaining = 0;
    this.insertEngine = null;
    this.prepareCurrentStep();
  }

  private prepareCurrentStep(): void {
    const step = this.getCurrentStep();
    if (!step) {
      return;
    }
    if (step.type === 'delete') {
      this.deleteRemaining = step.count;
    } else if (step.type === 'insert') {
      this.insertEngine = new GhostTypeEngine(step.text, { autoIndent: this.autoIndent });
    }
  }
}
