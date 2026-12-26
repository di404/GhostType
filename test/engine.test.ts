import assert from 'node:assert/strict';
import test from 'node:test';
import { applyEditSteps, computeEditSteps } from '../src/diff';
import { GhostTypeEngine } from '../src/engine';
import { EditorAction, StageTypingController } from '../src/stageController';

function applyActionsToDoc(
  initialDoc: string,
  actions: EditorAction[],
  cursorState: { offset: number }
): string {
  let doc = initialDoc;
  for (const a of actions) {
    if (a.kind === 'move') {
      cursorState.offset = a.offset;
    } else if (a.kind === 'delete') {
      const start = Math.max(0, cursorState.offset - a.count);
      doc = doc.slice(0, start) + doc.slice(cursorState.offset);
      cursorState.offset = start;
    } else if (a.kind === 'insert') {
      doc = doc.slice(0, cursorState.offset) + a.text + doc.slice(cursorState.offset);
      cursorState.offset += a.text.length;
    }
  }
  return doc;
}

test('GhostTypeEngine: char-by-char typing with autoIndent', () => {
  const src = 'function hi() {\n  return 1;\n}\n';
  const engine = new GhostTypeEngine(src, { autoIndent: true });

  let out = '';
  while (!engine.isDone()) {
    out += engine.nextChars(1);
  }
  assert.equal(out, src);
});

test('GhostTypeEngine: smart Tab completes word first, then rest of line', () => {
  const src = 'const result = fetchData(url);\n';
  const engine = new GhostTypeEngine(src, { autoIndent: true });

  // Type "const re"
  let out = engine.nextChars(8);
  assert.equal(out, 'const re');

  // First Tab completes "sult"
  const tab1 = engine.nextTab('smart');
  assert.equal(tab1, 'sult');
  out += tab1;

  // Second Tab (sitting on space after word) completes rest of line
  const tab2 = engine.nextTab('smart');
  assert.equal(tab2, ' = fetchData(url);');
  out += tab2;

  // Enter finishes newline
  out += engine.nextEnter();
  assert.equal(out, src);
  assert.equal(engine.isDone(), true);
});

test('GhostTypeEngine: backspace steps back accurately', () => {
  const src = 'abcdef';
  const engine = new GhostTypeEngine(src);
  assert.equal(engine.nextChars(3), 'abc');
  assert.equal(engine.stepBack(2), 2);
  assert.equal(engine.nextChars(2), 'bc');
  assert.equal(engine.nextTab('line'), 'def');
  assert.equal(engine.isDone(), true);
});

test('computeEditSteps: exact round-trip across diverse diffs', () => {
  const pairs: Array<[string, string]> = [
    ['', 'hello\nworld\n'],
    ['const port = 3000;\n', 'const port = process.env.PORT || 3000;\n'],
    [
      'function fib(n) {\n  if (n <= 1) return n;\n  return fib(n - 1) + fib(n - 2);\n}\nconsole.log(fib(10));\n',
      'const cache = new Map();\n\nfunction fib(n) {\n  if (n <= 1) return n;\n  if (cache.has(n)) return cache.get(n);\n  const res = fib(n - 1) + fib(n - 2);\n  cache.set(n, res);\n  return res;\n}\nconsole.log(fib(40));\n',
    ],
    ['line1\nline2\nline3\n', 'line1\nline3\n'],
    ['a\nb\nc', 'a\nx\ny\nc'],
    ['only one line', 'only one line edited'],
  ];

  for (const [oldText, newText] of pairs) {
    const steps = computeEditSteps(oldText, newText);
    const result = applyEditSteps(oldText, steps);
    assert.equal(result, newText);
  }
});

test('computeEditSteps: single-line edit only touches changed inner span', () => {
  const oldLine = 'console.log("fib(10) =", fib(10));\n';
  const newLine = 'console.log("fib(40) =", fib(40));\n';
  const steps = computeEditSteps(oldLine, newLine);
  // Should not delete the entire line; prefix 'console.log("fib(' is preserved
  const totalDeleted = steps
    .filter((s) => s.type === 'delete')
    .reduce((sum, s) => sum + (s.type === 'delete' ? s.count : 0), 0);
  assert.ok(totalDeleted < oldLine.length / 2, `Expected small inner edit, got ${totalDeleted}`);
  assert.equal(applyEditSteps(oldLine, steps), newLine);
});

test('StageTypingController: multi-version editing in one file converges to each runnable version', () => {
  const v1 = 'function fib(n) {\n  return n <= 1 ? n : fib(n - 1) + fib(n - 2);\n}\nconsole.log(fib(10));\n';
  const v2 = 'const cache = new Map();\nfunction fib(n) {\n  if (cache.has(n)) return cache.get(n);\n  const v = n <= 1 ? n : fib(n - 1) + fib(n - 2);\n  cache.set(n, v);\n  return v;\n}\nconsole.log(fib(40));\n';
  const v3 = 'const cache = new Map();\nlet hits = 0;\nfunction fib(n) {\n  if (cache.has(n)) { hits++; return cache.get(n); }\n  const v = n <= 1 ? n : fib(n - 1) + fib(n - 2);\n  cache.set(n, v);\n  return v;\n}\nconsole.log(fib(40), hits);\n';

  const ctrl = new StageTypingController(
    [
      { label: 'v1', content: v1 },
      { label: 'v2', content: v2 },
      { label: 'v3', content: v3 },
    ],
    '',
    true
  );

  let doc = '';
  const cursor = { offset: 0 };

  // Stage 0: mix of char typing and Tab completion
  let toggle = 0;
  while (!ctrl.isStageDone()) {
    const actions = toggle % 5 === 0 ? ctrl.handleTab('smart') : ctrl.handleType(1);
    doc = applyActionsToDoc(doc, actions, cursor);
    toggle++;
  }
  assert.equal(doc, v1);

  // Stage 1: in-place diff edit v1 -> v2
  assert.equal(ctrl.nextStage(doc), true);
  while (!ctrl.isStageDone()) {
    const actions = ctrl.handleType(1);
    doc = applyActionsToDoc(doc, actions, cursor);
  }
  assert.equal(doc, v2);

  // Stage 2: in-place diff edit v2 -> v3 using Tab & Enter
  assert.equal(ctrl.nextStage(doc), true);
  while (!ctrl.isStageDone()) {
    const actions = ctrl.handleTab('smart');
    doc = applyActionsToDoc(doc, actions, cursor);
  }
  assert.equal(doc, v3);
  assert.equal(ctrl.isAllDone(), true);
});
