export interface AutoplayOptions {
  /** Target words per minute (default: 95) */
  wpm?: number;
  /** Timing randomness 0..1 (default: 0.35) */
  jitter?: number;
  /** Probability 0..1 of using Tab completion mid-word/mid-line (default: 0.25) */
  tabRate?: number;
  /** Probability 0..1 of making a realistic adjacent-key typo and fixing it (default: 0.015) */
  typoRate?: number;
  /** Pause in ms after moving cursor to a new diff hunk (default: 420) */
  hunkPauseMs?: number;
  /** Extra pause in ms at newlines (default: 220) */
  linePauseMs?: number;
  /** Pause in ms while ghost text is shown before Tab completion (default: 240) */
  tabThinkMs?: number;
  /** If true and multiple versions are loaded, auto-advance through all stages (default: false) */
  allStages?: boolean;
  /** Pause in ms between stages when allStages is true (default: 1200) */
  stagePauseMs?: number;
  /** Auto-save target file after each stage finishes (default: true) */
  autoSaveStage?: boolean;
  /** Block HTTP response until playback finishes (default: false) */
  wait?: boolean;
}

const QWERTY_NEIGHBORS: Record<string, string> = {
  q: 'wa', w: 'qeas', e: 'wrds', r: 'etfd', t: 'rygf', y: 'tuhg', u: 'yijh', i: 'uokj', o: 'iplk', p: 'ol',
  a: 'qwsz', s: 'wedxza', d: 'erfcxs', f: 'rtgvcd', g: 'tyhbvf', h: 'yujnbg', j: 'uikmnh', k: 'iolmj', l: 'opk',
  z: 'asx', x: 'zsdc', c: 'xdfv', v: 'cfgb', b: 'vghn', n: 'bhjm', m: 'njk',
};

/**
 * Picks a plausible adjacent-key typo for a lowercase/uppercase letter.
 */
export function pickNeighborTypo(ch: string): string | null {
  const lower = ch.toLowerCase();
  const neighbors = QWERTY_NEIGHBORS[lower];
  if (!neighbors || neighbors.length === 0) {
    return null;
  }
  const picked = neighbors[Math.floor(Math.random() * neighbors.length)];
  return ch === lower ? picked : picked.toUpperCase();
}

/**
 * Triangular random multiplier centered around 1.0 within [1 - jitter, 1 + jitter].
 */
export function jitterFactor(jitter: number): number {
  const j = Math.max(0, Math.min(0.9, jitter));
  const tri = (Math.random() + Math.random()) / 2; // 0..1 peaked at 0.5
  return 1 + (tri * 2 - 1) * j;
}

/**
 * Computes a natural delay in milliseconds after emitting `chunk`.
 */
export function computeKeystrokeDelay(
  chunk: string,
  wpm: number,
  jitter: number,
  linePauseMs: number
): number {
  const baseMs = 60000 / (Math.max(15, wpm) * 5);
  const lastChar = chunk[chunk.length - 1] ?? '';

  let multiplier = 1.0;
  if (/[a-z ]/.test(lastChar)) {
    multiplier = 0.85;
  } else if (/[A-Z0-9]/.test(lastChar)) {
    multiplier = 1.15;
  } else if (/[{}()[\];:,.=<>+\-*/&|!?'"`]/.test(lastChar)) {
    multiplier = 1.35;
  }

  let delay = baseMs * multiplier * jitterFactor(jitter);

  if (chunk.includes('\n')) {
    const isBlankLine = chunk.trim() === '' && chunk.includes('\n');
    delay += (isBlankLine ? linePauseMs * 1.4 : linePauseMs) * jitterFactor(jitter);
  } else if (/[;{}]/.test(lastChar)) {
    delay += 75 * jitterFactor(jitter);
  }

  return Math.max(18, Math.round(delay));
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
