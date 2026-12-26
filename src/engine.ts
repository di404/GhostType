export type TabMode = 'smart' | 'word' | 'line';

export interface EngineOptions {
  autoIndent?: boolean;
}

export interface EngineProgress {
  index: number;
  total: number;
  line: number;
  column: number;
  progress: number;
  done: boolean;
}

const WORD_CHAR_RE = /[A-Za-z0-9_$]/;

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && WORD_CHAR_RE.test(ch);
}

function isHorizSpace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t';
}

export class GhostTypeEngine {
  private source: string;
  private cursor = 0;
  private autoIndent: boolean;

  constructor(sourceText: string, options: EngineOptions = {}) {
    this.source = sourceText.replace(/\r\n/g, '\n');
    this.autoIndent = options.autoIndent ?? true;
  }

  public getSource(): string {
    return this.source;
  }

  public getCursor(): number {
    return this.cursor;
  }

  public setCursor(offset: number): void {
    this.cursor = Math.max(0, Math.min(offset, this.source.length));
  }

  public setAutoIndent(enabled: boolean): void {
    this.autoIndent = enabled;
  }

  public isDone(): boolean {
    return this.cursor >= this.source.length;
  }

  public reset(): void {
    this.cursor = 0;
  }

  public getProgress(): EngineProgress {
    const total = this.source.length;
    const index = this.cursor;
    let line = 1;
    let lastNewline = -1;
    for (let i = 0; i < index; i++) {
      if (this.source[i] === '\n') {
        line++;
        lastNewline = i;
      }
    }
    const column = index - lastNewline;
    const progress = total === 0 ? 1 : Number((index / total).toFixed(4));
    return {
      index,
      total,
      line,
      column,
      progress,
      done: index >= total,
    };
  }

  /**
   * Emits the next `count` characters (default 1).
   * When `autoIndent` is enabled, leading indentation at the start of a line is
   * seamlessly included so the presenter doesn't have to mash keys for spaces.
   */
  public nextChars(count = 1): string {
    if (this.cursor >= this.source.length || count <= 0) {
      return '';
    }

    const start = this.cursor;
    let end = start;

    // If at start of line and autoIndent is on, skip over leading indentation first
    if (this.autoIndent && this.isAtLineStart(end) && isHorizSpace(this.source[end])) {
      end = this.consumeIndent(end);
    }

    let remaining = count;
    while (remaining > 0 && end < this.source.length) {
      const ch = this.source[end];
      end++;
      remaining--;
      if (ch === '\n' && this.autoIndent && end < this.source.length) {
        end = this.consumeIndent(end);
      }
    }

    const chunk = this.source.slice(start, end);
    this.cursor = end;
    return chunk;
  }

  /**
   * Previews what `nextTab(mode)` will insert without advancing the cursor.
   */
  public peekTab(mode: TabMode = 'smart'): string {
    const end = this.computeTabEnd(this.cursor, mode);
    return this.source.slice(this.cursor, end);
  }

  /**
   * Smart Tab completion:
   * - `word`: completes the rest of the current identifier/token.
   * - `line`: completes the rest of the current line.
   * - `smart`: if inside a word, completes the rest of that word; otherwise
   *   completes the rest of the current line (or next line if sitting at `\n`).
   */
  public nextTab(mode: TabMode = 'smart'): string {
    const end = this.computeTabEnd(this.cursor, mode);
    if (end <= this.cursor) {
      return '';
    }
    const chunk = this.source.slice(this.cursor, end);
    this.cursor = end;
    return chunk;
  }

  /**
   * Advances to the next line (finishing any remaining characters on the current
   * line, inserting `\n`, and including the next line's leading indentation if
   * `autoIndent` is enabled).
   */
  public nextEnter(): string {
    if (this.cursor >= this.source.length) {
      return '';
    }

    const start = this.cursor;
    let end = this.findLineEnd(start);
    if (end < this.source.length && this.source[end] === '\n') {
      end++;
      if (this.autoIndent) {
        end = this.consumeIndent(end);
      }
    }

    const chunk = this.source.slice(start, end);
    this.cursor = end;
    return chunk;
  }

  /**
   * Steps back by `count` characters and returns the actual number of characters moved back.
   */
  public stepBack(count = 1): number {
    if (count <= 0 || this.cursor <= 0) {
      return 0;
    }
    const actual = Math.min(count, this.cursor);
    this.cursor -= actual;
    return actual;
  }

  /**
   * Returns a single-line hint string suitable for dimmed inline Ghost Text.
   */
  public getInlineHint(mode: TabMode = 'smart'): string {
    const preview = this.peekTab(mode);
    if (!preview || preview.startsWith('\n')) {
      return '';
    }
    const nl = preview.indexOf('\n');
    return nl === -1 ? preview : preview.slice(0, nl);
  }

  private computeTabEnd(pos: number, mode: TabMode): number {
    const len = this.source.length;
    if (pos >= len) {
      return pos;
    }

    if (mode === 'line') {
      if (this.source[pos] === '\n') {
        const nextLineStart = pos + 1;
        return this.findLineEnd(nextLineStart);
      }
      return this.findLineEnd(pos);
    }

    if (mode === 'word') {
      let end = pos;
      if (this.source[end] === '\n') {
        end++;
        end = this.consumeIndent(end);
      } else if (isHorizSpace(this.source[end])) {
        end = this.consumeIndent(end);
      }

      if (end >= len) {
        return end;
      }

      if (isWordChar(this.source[end])) {
        return this.findWordEnd(end);
      }

      // Consume consecutive non-word, non-whitespace punctuation (e.g., `=>`, `===`)
      while (end < len && !isWordChar(this.source[end]) && !isHorizSpace(this.source[end]) && this.source[end] !== '\n') {
        end++;
      }
      return end;
    }

    // mode === 'smart'
    if (this.source[pos] === '\n') {
      const nextLineStart = pos + 1;
      return this.findLineEnd(nextLineStart);
    }

    if (this.isAtLineStart(pos) && isHorizSpace(this.source[pos])) {
      return this.findLineEnd(pos);
    }

    if (isWordChar(this.source[pos])) {
      return this.findWordEnd(pos);
    }

    // Sitting on punctuation/whitespace mid-line -> complete the rest of the line
    return this.findLineEnd(pos);
  }

  private isAtLineStart(pos: number): boolean {
    return pos === 0 || this.source[pos - 1] === '\n';
  }

  private consumeIndent(pos: number): number {
    let i = pos;
    while (i < this.source.length && isHorizSpace(this.source[i])) {
      i++;
    }
    return i;
  }

  private findLineEnd(pos: number): number {
    const nl = this.source.indexOf('\n', pos);
    return nl === -1 ? this.source.length : nl;
  }

  private findWordEnd(pos: number): number {
    let i = pos;
    while (i < this.source.length && isWordChar(this.source[i])) {
      i++;
    }
    return i;
  }
}
