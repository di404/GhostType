export type EditStep =
  | { type: 'move'; offset: number }
  | { type: 'delete'; count: number }
  | { type: 'insert'; text: string };

interface LineHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

/**
 * Splits text into lines while preserving each line's trailing `\n` (if any),
 * so joining the array always reproduces the exact original string.
 */
function splitLinesKeepNewline(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) {
    lines.push(text.slice(start));
  }
  return lines;
}

/**
 * Computes line-level diff hunks using LCS (with common prefix/suffix trimming
 * for speed on large files).
 */
function computeLineHunks(oldLines: string[], newLines: string[]): LineHunk[] {
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix++;
  }

  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (
    oldEnd > prefix &&
    newEnd > prefix &&
    oldLines[oldEnd - 1] === newLines[newEnd - 1]
  ) {
    oldEnd--;
    newEnd--;
  }

  const a = oldLines.slice(prefix, oldEnd);
  const b = newLines.slice(prefix, newEnd);
  const m = a.length;
  const n = b.length;

  if (m === 0 && n === 0) {
    return [];
  }
  if (m === 0 || n === 0) {
    return [{ oldStart: prefix, oldCount: m, newStart: prefix, newCount: n }];
  }

  // Standard DP LCS table on the trimmed middle region
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  // Backtrack to collect contiguous diff hunks
  const hunks: LineHunk[] = [];
  let i = 0;
  let j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    const oldStart = prefix + i;
    const newStart = prefix + j;
    while (i < m || j < n) {
      if (i < m && j < n && a[i] === b[j]) {
        break;
      }
      if (i < m && (j === n || dp[i + 1][j] >= dp[i][j + 1])) {
        i++;
      } else {
        j++;
      }
    }
    hunks.push({
      oldStart,
      oldCount: prefix + i - oldStart,
      newStart,
      newCount: prefix + j - newStart,
    });
  }

  return hunks;
}

function lineOffset(lines: string[], lineIndex: number): number {
  let offset = 0;
  for (let i = 0; i < lineIndex && i < lines.length; i++) {
    offset += lines[i].length;
  }
  return offset;
}

/**
 * Generates a natural sequence of cursor moves, deletions, and insertions that
 * transforms `oldText` into `newText` in place.
 *
 * - Single-line edits are refined with common prefix/suffix so only the changed
 *   portion of the line is edited.
 * - Multi-line hunks move to the hunk, delete removed text, and type new text.
 */
export function computeEditSteps(oldTextRaw: string, newTextRaw: string): EditStep[] {
  const oldText = oldTextRaw.replace(/\r\n/g, '\n');
  const newText = newTextRaw.replace(/\r\n/g, '\n');

  if (oldText === newText) {
    return [];
  }

  if (oldText.length === 0) {
    return [{ type: 'insert', text: newText }];
  }

  const oldLines = splitLinesKeepNewline(oldText);
  const newLines = splitLinesKeepNewline(newText);
  const hunks = computeLineHunks(oldLines, newLines);

  const steps: EditStep[] = [];
  const liveLines = [...oldLines];
  let lineDelta = 0;

  for (const hunk of hunks) {
    const liveStart = hunk.oldStart + lineDelta;
    const baseOffset = lineOffset(liveLines, liveStart);
    const removedLines = liveLines.slice(liveStart, liveStart + hunk.oldCount);
    const addedLines = newLines.slice(hunk.newStart, hunk.newStart + hunk.newCount);

    if (removedLines.length === 1 && addedLines.length === 1) {
      // Refine single-line modification to edit only the changed inner span
      const oldLine = removedLines[0];
      const newLine = addedLines[0];

      let p = 0;
      const minLen = Math.min(oldLine.length, newLine.length);
      while (p < minLen && oldLine[p] === newLine[p]) {
        p++;
      }

      let s = 0;
      while (
        s < minLen - p &&
        oldLine[oldLine.length - 1 - s] === newLine[newLine.length - 1 - s]
      ) {
        s++;
      }

      const delLen = oldLine.length - p - s;
      const insText = newLine.slice(p, newLine.length - s);

      if (delLen > 0) {
        steps.push({ type: 'move', offset: baseOffset + p + delLen });
        steps.push({ type: 'delete', count: delLen });
      } else {
        steps.push({ type: 'move', offset: baseOffset + p });
      }

      if (insText.length > 0) {
        steps.push({ type: 'insert', text: insText });
      }
    } else {
      const delText = removedLines.join('');
      const insText = addedLines.join('');

      if (delText.length > 0) {
        steps.push({ type: 'move', offset: baseOffset + delText.length });
        steps.push({ type: 'delete', count: delText.length });
      } else {
        steps.push({ type: 'move', offset: baseOffset });
      }

      if (insText.length > 0) {
        steps.push({ type: 'insert', text: insText });
      }
    }

    liveLines.splice(liveStart, hunk.oldCount, ...addedLines);
    lineDelta += hunk.newCount - hunk.oldCount;
  }

  return steps;
}

/**
 * Pure helper to apply EditSteps to a string (useful for verifying diff invariants).
 */
export function applyEditSteps(initialText: string, steps: EditStep[]): string {
  let doc = initialText.replace(/\r\n/g, '\n');
  let cursor = 0;
  for (const step of steps) {
    if (step.type === 'move') {
      cursor = step.offset;
    } else if (step.type === 'delete') {
      const start = Math.max(0, cursor - step.count);
      doc = doc.slice(0, start) + doc.slice(cursor);
      cursor = start;
    } else if (step.type === 'insert') {
      doc = doc.slice(0, cursor) + step.text + doc.slice(cursor);
      cursor += step.text.length;
    }
  }
  return doc;
}
