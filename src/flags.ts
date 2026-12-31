// Reads the command line and refuses what it does not understand, so that a
// typing mistake is an error and not a different run.
import type { GoalConfig } from './types.js';

/**
 * What an option takes: some text, nothing (a switch), a whole number from 0,
 * a whole number from 1, or one of a list of words.
 */
export type FlagKind = 'text' | 'switch' | 'from0' | 'from1' | readonly string[];

export interface CommandSpec {
  /** Name of what the command works on, for messages, and how many it takes. */
  takes: string;
  max: number;
  flags: Record<string, FlagKind>;
}

const TOOLS = { gopher2600: 'text', stella: 'text' } as const;
const COMMON = { json: 'switch', help: 'switch' } as const;
export const PLAYERS = ['idle', 'random', 'sweep', 'script', 'explore'] as const;
const SIDES = ['A', 'B'] as const;

export const COMMANDS: Record<string, CommandSpec> = {
  doctor: { takes: 'nothing', max: 0, flags: { ...COMMON, ...TOOLS } },
  probe: {
    takes: 'one ROM file',
    max: 1,
    flags: { ...COMMON, ...TOOLS, sym: 'text', 'cart-type': 'text', out: 'text', warmup: 'from0', 'max-select': 'from1', 'control-frames': 'from1' },
  },
  read: {
    takes: 'one manual',
    max: 1,
    flags: {
      ...COMMON, desc: 'text', 'docling-url': 'text', 'force-ocr': 'switch', 'no-cache': 'switch', llm: 'switch',
      'llm-url': 'text', 'llm-model': 'text', check: 'switch', out: 'text', 'emit-hey-stella': 'text',
    },
  },
  play: {
    takes: 'one ROM file',
    max: 1,
    flags: {
      ...COMMON, desc: 'text', 'cart-type': 'text', player: PLAYERS, frames: 'from1', seed: 'from0', select: 'from0',
      'diff-left': SIDES, 'diff-right': SIDES, bw: 'switch', 'voice-delay': 'from0', iterations: 'from1', rollout: 'from1',
      'cell-fields': 'text', 'cell-when': 'text', 'cell-prefer': 'text', goal: 'text', 'goal-count': 'from1', script: 'text', 'ram-every': 'from1',
      'keyframes-dir': 'text', out: 'text',
    },
  },
  measure: { takes: 'trace files', max: Infinity, flags: { ...COMMON, out: 'text' } },
  verify: {
    takes: 'one ROM file',
    max: 1,
    flags: { ...COMMON, gopher2600: 'text', trace: 'text', desc: 'text', frames: 'from1', 'cart-type': 'text', out: 'text' },
  },
  kernel: { takes: 'one ROM file', max: 1, flags: { ...COMMON, desc: 'text', 'cart-type': 'text', frames: 'from1', out: 'text' } },
  batch: {
    takes: 'ROM files or folders',
    max: Infinity,
    flags: {
      ...COMMON, ...TOOLS, out: 'text', frames: 'from1', seed: 'from0', recursive: 'switch', 'max-roms': 'from1',
      'with-manuals': 'switch', 'docling-url': 'text', 'cart-type': 'text', title: 'text',
    },
  },
};

/** How many single-letter changes turn one word into the other. */
function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}

function didYouMean(word: string, known: readonly string[], prefix = ''): string {
  const near = known
    .map((k) => ({ k, d: editDistance(word.toLowerCase(), k.toLowerCase()) }))
    .sort((a, b) => a.d - b.d)[0];
  return near && near.d <= 2 ? ` Did you mean ${prefix}${near.k}?` : '';
}

export interface ParsedArgs {
  positional: string[];
  text(name: string): string | undefined;
  number(name: string): number | undefined;
  on(name: string): boolean;
}

export function parseArgs(command: string, argv: string[]): ParsedArgs {
  const spec = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!spec) {
    throw new Error(`Unknown command "${command}".${didYouMean(command, Object.keys(COMMANDS))} Run "cartographer --help" for usage.`);
  }
  const positional: string[] = [];
  const values = new Map<string, string | number | true>();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] === '-h' ? '--help' : argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    const kind = Object.hasOwn(spec.flags, name) ? spec.flags[name] : undefined;
    if (kind === undefined) {
      throw new Error(`"${command}" has no option --${name}.${didYouMean(name, Object.keys(spec.flags), '--')}`);
    }
    if (kind === 'switch') {
      if (eq !== -1) throw new Error(`--${name} takes no value.`);
      values.set(name, true);
      continue;
    }
    const raw = eq !== -1 ? arg.slice(eq + 1) : argv[i + 1];
    if (raw === undefined || raw === '' || (eq === -1 && raw.startsWith('--'))) throw new Error(`--${name} needs a value.`);
    if (eq === -1) i++;

    if (kind === 'text') {
      values.set(name, raw);
    } else if (kind === 'from0' || kind === 'from1') {
      const min = kind === 'from0' ? 0 : 1;
      const n = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < min) {
        throw new Error(`--${name} needs a whole number, ${min} or more, not "${raw}".`);
      }
      values.set(name, n);
    } else {
      const match = kind.find((k) => k.toLowerCase() === raw.toLowerCase());
      if (!match) throw new Error(`--${name} must be one of ${kind.join(', ')}, not "${raw}".${didYouMean(raw, kind)}`);
      values.set(name, match);
    }
  }

  if (positional.length > spec.max) {
    throw new Error(`"${command}" takes ${spec.takes}, so "${positional[spec.max]}" was not expected.`);
  }
  return {
    positional,
    text: (name) => {
      const v = values.get(name);
      return typeof v === 'string' ? v : undefined;
    },
    number: (name) => {
      const v = values.get(name);
      return typeof v === 'number' ? v : undefined;
    },
    on: (name) => values.get(name) === true,
  };
}

/** Reads a goal such as "Level:increment", "0x98:equals:3" or just "Level". */
export function parseGoal(text: string): GoalConfig {
  const [target, conditionText = 'increment', valueText, ...rest] = text.split(':').map((t) => t.trim());
  const conditions = ['increment', 'equals', 'nonzero'] as const;
  const condition = conditions.find((c) => c === conditionText);
  if (!target || rest.length > 0) throw new Error(`--goal "${text}" should look like Level:increment or 0x98:equals:3.`);
  if (!condition) {
    throw new Error(`--goal condition must be one of ${conditions.join(', ')}, not "${conditionText}".${didYouMean(conditionText, conditions)}`);
  }
  const value = valueText === undefined ? undefined : Number(valueText);
  if (condition === 'equals' ? !valueText || !Number.isInteger(value) || value! < 0 || value! > 255 : valueText !== undefined) {
    throw new Error(
      condition === 'equals'
        ? `--goal "${text}" needs a value from 0 to 255 to compare with, such as ${target}:equals:3.`
        : `--goal "${text}": only "equals" takes a value.`,
    );
  }
  return {
    ...(/^0x|^\$/i.test(target) ? { ramAddr: target } : { symbol: target }),
    condition,
    ...(value !== undefined ? { value } : {}),
  };
}
