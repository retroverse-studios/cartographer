// Cartographer `verify`: plays one trace's inputs through two emulators,
// 6502.ts and Gopher2600, and reports whether they end up in the same state.
//
// This is the second-emulator check of decision 15. It answers "is what
// Cartographer saw a fact about the cartridge, or about 6502.ts?".
//
// The two emulators are kept in step by elapsed scanlines, not by frames.
// A frame is each emulator's own idea (they disagree when a game glitches its
// vertical sync), but the number of scanlines since power-on is the same
// machine time in both. So for each step of the trace, 6502.ts says how many
// scanlines the step took, Gopher2600 is stepped the same number, and the RAM
// of both is read at that same instant. Correct emulators then hold identical
// RAM, stack included.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { findTool } from './external.js';
import { hex } from './hardware.js';
import { AtariMachine, sha256Hex } from './machine.js';
import { DEFAULT_VARIATION, INPUT_BITS, type InputEvent, type InputName, type PlayTrace, type VariationConfig } from './types.js';

export const VERIFY_SCHEMA = 'cartographer.verify/v1';

/** Gopher2600's headless mode reads its input 256 bytes at a time and loses a command cut by that edge. */
const MAX_WRITE_BYTES = 230;

export interface VerifyOptions {
  romPath: string;
  trace: PlayTrace;
  cartridgeType?: string;
  gopher2600Path?: string;
  /** Stop after this many frames (default: the whole trace, at most 3600). */
  maxFrames?: number;
  /** Optional symbol table (name -> address) to label differing bytes. */
  symbols?: Record<string, string>;
}

export interface OddFrame {
  /** Step of the trace at which the odd frame was seen. */
  step: number;
  scanlines: number;
}

export interface VerifyReport {
  schema: typeof VERIFY_SCHEMA;
  rom: { name: string; sha256: string };
  ran: boolean;
  /** Set when the check could not run; `ran` is then false. */
  skipped?: string;
  stepsCompared: number;
  /** Scanlines Gopher2600 was moved at the start to line up with 6502.ts: 0, -1 or 1. */
  lineOffset: number;
  ram: {
    agrees: boolean;
    stepsIdentical: number;
    firstDifferentStep: number | null;
    /** True if the two were different at some step but identical again at the last one. */
    recovered: boolean;
    /** Bytes that differed on at least one step, most often first. */
    differingBytes: Array<{ addr: string; symbol?: string; steps: number }>;
    /**
     * Bytes left out of the comparison on at least one step because their value
     * there depends on what RAM held at power-on. They are found by running
     * 6502.ts again with different power-on contents: a byte that changes
     * between those runs cannot be expected to match another emulator, or a
     * real console.
     */
    powerOnBytes: string[];
    /** Steps on which at least one byte was left out for that reason. */
    powerOnSteps: number;
  };
  /** Frames that were not 262 lines long, as each emulator counts frames. */
  lineCounts: {
    agrees: boolean;
    odd6502ts: OddFrame[];
    oddGopher2600: OddFrame[];
  };
  /** 'not run' means nothing was compared; `skipped` says why. */
  verdict: 'agree' | 'state agrees, line counts differ' | 'disagree' | 'not run';
  warnings: string[];
}

function expandInputs(events: InputEvent[], frames: number): number[] {
  const sorted = events.slice().sort((a, b) => a.frame - b.frame);
  const out = new Array<number>(frames).fill(0);
  let idx = 0;
  let cur = 0;
  for (let f = 0; f < frames; f++) {
    while (idx < sorted.length && sorted[idx].frame <= f) cur = sorted[idx++].mask;
    out[f] = cur;
  }
  return out;
}

const STICK_BITS: Array<{ bit: InputName; port: 'LEFT' | 'RIGHT'; on: string; off: string }> = [
  { bit: 'left', port: 'LEFT', on: 'LEFT', off: 'NOLEFT' },
  { bit: 'right', port: 'LEFT', on: 'RIGHT', off: 'NORIGHT' },
  { bit: 'up', port: 'LEFT', on: 'UP', off: 'NOUP' },
  { bit: 'down', port: 'LEFT', on: 'DOWN', off: 'NODOWN' },
  { bit: 'fire', port: 'LEFT', on: 'FIRE', off: 'NOFIRE' },
  { bit: 'p1_left', port: 'RIGHT', on: 'LEFT', off: 'NOLEFT' },
  { bit: 'p1_right', port: 'RIGHT', on: 'RIGHT', off: 'NORIGHT' },
  { bit: 'p1_up', port: 'RIGHT', on: 'UP', off: 'NOUP' },
  { bit: 'p1_down', port: 'RIGHT', on: 'DOWN', off: 'NODOWN' },
  { bit: 'p1_fire', port: 'RIGHT', on: 'FIRE', off: 'NOFIRE' },
];

/**
 * The Gopher2600 debugger commands that replay a trace, as a list of small
 * writes. For each step: set the inputs, step the given number of scanlines,
 * then print the last frame's line count and RAM. Every write ends with `TV`,
 * whose "FR=" answer tells the driver the write has been handled.
 */
export function buildGopherBlocks(
  masks: number[],
  linesPerStep: number[],
  variation: VariationConfig,
  withCartRam: boolean,
): string[] {
  const blocks: string[] = [];
  let pending: string[] = [];
  let pendingBytes = 0;
  const flush = () => {
    if (pending.length === 0) return;
    blocks.push(pending.join('\n') + '\nTV\n');
    pending = [];
    pendingBytes = 0;
  };
  const add = (cmd: string) => {
    if (pendingBytes + cmd.length + 1 > MAX_WRITE_BYTES - 3) flush();
    pending.push(cmd);
    pendingBytes += cmd.length + 1;
  };

  add(`PANEL SET ${variation.diffLeft === 'A' ? 'P0PRO' : 'P0AM'}`);
  add(`PANEL SET ${variation.diffRight === 'A' ? 'P1PRO' : 'P1AM'}`);
  add(`PANEL SET ${variation.bw ? 'BW' : 'COL'}`);

  let prev = 0;
  for (let f = 0; f < masks.length; f++) {
    const mask = masks[f];
    const changed = mask ^ prev;
    if (changed) {
      for (const s of STICK_BITS) {
        const bit = INPUT_BITS[s.bit];
        if (changed & bit) add(`STICK ${s.port} ${mask & bit ? s.on : s.off}`);
      }
      if (changed & INPUT_BITS.reset) add(`PANEL ${mask & INPUT_BITS.reset ? 'HOLD' : 'RELEASE'} RESET`);
      if (changed & INPUT_BITS.select) add(`PANEL ${mask & INPUT_BITS.select ? 'HOLD' : 'RELEASE'} SELECT`);
      prev = mask;
    }
    for (let i = 0; i < linesPerStep[f]; i++) add('STEP SCANLINE');
    // Keep the three report commands in one write so their output arrives together.
    flush();
    pending.push('TV FRAME', 'RAM');
    if (withCartRam) pending.push('CARTRIDGE RAM');
    flush();
  }
  return blocks;
}

/**
 * Sends the writes to `gopher2600 headless` one at a time, waiting for each
 * "FR=" answer before sending the next.
 */
export function driveGopher(
  gopherPath: string,
  romPath: string,
  blocks: string[],
  perBlockTimeoutMs = 20000,
): Promise<{ text: string; completed: number; error?: string }> {
  return new Promise((resolve) => {
    const child = spawn(gopherPath, ['headless', romPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: string[] = [];
    let tail = '';
    let errText = '';
    let sent = 0;
    let completed = 0;
    let done = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (error?: string) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      child.kill('SIGKILL');
      resolve({ text: chunks.join(''), completed, ...(error ? { error } : {}) });
    };
    const sendNext = () => {
      if (sent >= blocks.length) {
        child.stdin.end('QUIT\n');
        finish();
        return;
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => finish(`no answer from Gopher2600 within ${perBlockTimeoutMs / 1000}s`), perBlockTimeoutMs);
      child.stdin.write(blocks[sent++]);
    };

    child.stdin.on('error', () => {});
    child.stderr.on('data', (d: Buffer) => {
      errText += d.toString('utf8');
    });
    child.stdout.on('data', (d: Buffer) => {
      const chunk = d.toString('utf8');
      chunks.push(chunk);
      tail += chunk;
      let nl: number;
      while ((nl = tail.indexOf('\n')) !== -1) {
        const line = tail.slice(0, nl);
        tail = tail.slice(nl + 1);
        if (/^FR=\d+\s+SL=/.test(line)) {
          completed++;
          sendNext();
        }
      }
    });
    child.on('error', (e) => finish(String(e)));
    child.on('close', () =>
      finish(completed < blocks.length ? errText.trim().split(/\r?\n/)[0] || 'Gopher2600 stopped early' : undefined),
    );
    sendNext();
  });
}

export interface GopherSample {
  /** Line count of the last frame Gopher2600 completed before this sample. */
  lastFrameScanlines: number;
  /** Gopher2600's own frame number at this sample. */
  frameNumber: number;
  ram: Uint8Array;
}

/** Reads what Gopher2600 printed for the writes made by buildGopherBlocks. */
export function parseGopherRun(text: string, ramSize: number): { samples: GopherSample[]; warnings: string[] } {
  const samples: GopherSample[] = [];
  const warnings: string[] = [];
  let cur: { scanlines: number; bytes: number[] } | null = null;
  for (const line of text.split(/\r?\n/)) {
    const frameLine = line.match(/^top:\s*-?\d+,\s*bottom:\s*-?\d+,\s*total:\s*(\d+)/);
    if (frameLine) {
      cur = { scanlines: Number(frameLine[1]), bytes: [] };
      continue;
    }
    const hexLine = line.match(/^[0-9a-f]{8}\s+((?:[0-9a-f]{2}\s+){1,16})/i);
    if (hexLine && cur) {
      for (const b of hexLine[1].trim().split(/\s+/)) cur.bytes.push(parseInt(b, 16));
      continue;
    }
    const tvLine = line.match(/^FR=(\d+)\s+SL=/);
    if (tvLine && cur) {
      const ram = new Uint8Array(ramSize);
      for (let i = 0; i < Math.min(ramSize, cur.bytes.length); i++) ram[i] = cur.bytes[i];
      samples.push({ lastFrameScanlines: cur.scanlines, frameNumber: Number(tvLine[1]), ram });
      cur = null;
      continue;
    }
    if (line.startsWith('* ') && warnings.length < 8) warnings.push(`Gopher2600: ${line.slice(2).trim()}`);
  }
  return { samples, warnings };
}

function offsetToAddr(offset: number): string {
  return offset < 128 ? '0x' + hex(0x80 + offset, 2) : '0x' + hex(0xf080 + (offset - 128), 4);
}

export async function verifyTrace(options: VerifyOptions): Promise<VerifyReport> {
  const rom = new Uint8Array(fs.readFileSync(options.romPath));
  const romName = path.basename(options.romPath);
  const romSha = sha256Hex(rom);
  const trace = options.trace;
  const warnings: string[] = [];

  const notRun = (skipped: string): VerifyReport => ({
    schema: VERIFY_SCHEMA,
    rom: { name: romName, sha256: romSha },
    ran: false,
    skipped,
    stepsCompared: 0,
    lineOffset: 0,
    ram: { agrees: false, stepsIdentical: 0, firstDifferentStep: null, recovered: false, differingBytes: [], powerOnBytes: [], powerOnSteps: 0 },
    lineCounts: { agrees: false, odd6502ts: [], oddGopher2600: [] },
    verdict: 'not run',
    warnings,
  });

  const gopher = findTool('gopher2600', options.gopher2600Path);
  if (!gopher.path) return notRun(`Second-emulator check skipped: Gopher2600 not found. To turn it on: ${gopher.howToEnable}.`);

  if (trace.rom.sha256 && trace.rom.sha256 !== romSha) {
    warnings.push(`The trace was recorded on a different ROM file (${trace.rom.name}); its inputs may not fit this one.`);
  }

  const variation: VariationConfig = { ...DEFAULT_VARIATION, ...(trace.run.variation ?? {}) };
  const steps = Math.min(trace.run.frames, options.maxFrames ?? 3600);
  if (steps < trace.run.frames) warnings.push(`Only the first ${steps} of ${trace.run.frames} frames were compared.`);
  const masks = expandInputs(trace.inputs, steps);

  // Side A: 6502.ts, the emulator every other Cartographer tool uses.
  const seed = trace.run.seed ?? 1;
  const play6502 = async (powerOnSeed: number) => {
    const machine = await AtariMachine.create(rom, {
      seed: powerOnSeed,
      variation,
      cartridgeType: options.cartridgeType,
      alignStepsToLineStart: true,
    });
    const ram: Uint8Array[] = [];
    const lines: number[] = [];
    const scanlines: number[] = [];
    for (let f = 0; f < steps; f++) {
      const fr = machine.step(masks[f], false);
      ram.push(machine.ram());
      lines.push(fr.linesStepped);
      scanlines.push(fr.scanlines);
    }
    return { ram, lines, scanlines };
  };
  const main = await play6502(seed);
  const ramA = main.ram;
  const linesPerStep = main.lines;
  const scanlinesA = main.scanlines;
  // The same inputs again with other power-on RAM, to learn which bytes depend on it.
  const others = [await play6502(seed + 1), await play6502(seed + 2)];
  if (others.some((o) => o.lines.join() !== linesPerStep.join())) {
    warnings.push('Frame lengths in 6502.ts change with the power-on RAM contents, so this game is hard to compare.');
  }
  const ramSize = ramA[0]?.length ?? 128;

  // Side B: Gopher2600, stepped the same number of scanlines per step.
  //
  // The two emulators do not start at the same point of a scanline, so a game
  // can settle one whole line earlier in one than in the other and stay that
  // way. That is a fact about power-on, not about the game. So if the plain
  // run does not match, Gopher2600 is tried again one line behind and one
  // line ahead, and the best of the three is reported with its offset.
  const settle = 5;
  const dependsOnPowerOn = (f: number, i: number) => others.some((o) => o.ram[f][i] !== ramA[f][i]);
  const countIdentical = (cand: GopherSample[]) => {
    let identical = 0;
    for (let f = settle; f < Math.min(steps, cand.length); f++) {
      let same = true;
      for (let i = 0; i < ramSize && same; i++) {
        if (ramA[f][i] !== cand[f].ram[i] && !dependsOnPowerOn(f, i)) same = false;
      }
      if (same) identical++;
    }
    return identical;
  };
  let best: { offset: number; samples: GopherSample[]; identical: number; warnings: string[]; error?: string } | null = null;
  for (const offset of [0, -1, 1]) {
    const lines = linesPerStep.slice();
    lines[0] = Math.max(1, lines[0] + offset);
    const run = await driveGopher(gopher.path, options.romPath, buildGopherBlocks(masks, lines, variation, ramSize > 128));
    const parsed = parseGopherRun(run.text, ramSize);
    const identical = countIdentical(parsed.samples);
    if (!best || identical > best.identical) {
      best = { offset, samples: parsed.samples, identical, warnings: parsed.warnings, error: run.error };
    }
    if (parsed.samples.length >= steps && identical === steps - settle) break;
  }
  const lineOffset = best!.offset;
  const samples = best!.samples;
  warnings.push(...best!.warnings);
  if (best!.error) warnings.push(`Gopher2600 run ended early: ${best!.error.slice(0, 160)}`);
  if (samples.length === 0) {
    return notRun(`Second-emulator check failed: Gopher2600 printed no RAM (${(best!.error ?? 'no output').slice(0, 160)}).`);
  }
  if (samples.length < steps) warnings.push(`Gopher2600 returned ${samples.length} of ${steps} steps.`);

  const n = Math.min(steps, samples.length);
  const powerOnSeen = new Uint8Array(ramSize);
  let powerOnSteps = 0;

  const diffCount = new Uint32Array(ramSize);
  let stepsIdentical = 0;
  let compared = 0;
  let firstDifferentStep: number | null = null;
  let lastIdentical = false;
  for (let f = settle; f < n; f++) {
    compared++;
    let same = true;
    let leftOut = false;
    for (let i = 0; i < ramSize; i++) {
      if (dependsOnPowerOn(f, i)) {
        powerOnSeen[i] = 1;
        leftOut = true;
        continue;
      }
      if (ramA[f][i] !== samples[f].ram[i]) {
        diffCount[i]++;
        same = false;
      }
    }
    if (leftOut) powerOnSteps++;
    lastIdentical = same;
    if (same) stepsIdentical++;
    else if (firstDifferentStep === null) firstDifferentStep = f;
  }

  const powerOnBytes: string[] = [];
  for (let i = 0; i < ramSize; i++) if (powerOnSeen[i]) powerOnBytes.push(offsetToAddr(i));

  const addrToSym = new Map<string, string>();
  for (const [name, addr] of Object.entries(options.symbols ?? {})) {
    const key = addr.toUpperCase();
    if (!addrToSym.has(key)) addrToSym.set(key, name);
  }
  const differingBytes = [...diffCount.entries()]
    .filter(([, c]) => c > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 16)
    .map(([i, c]) => {
      const addr = offsetToAddr(i);
      const symbol = addrToSym.get(addr.toUpperCase());
      return { addr, ...(symbol ? { symbol } : {}), steps: c };
    });

  // Odd frames, each emulator counting frames its own way. 6502.ts repeats the
  // last measured count on every step until a new one arrives, so only a change is noted.
  const odd6502ts: OddFrame[] = [];
  for (let f = Math.max(settle, 6); f < n; f++) {
    if (scanlinesA[f] !== 262 && scanlinesA[f] !== scanlinesA[f - 1]) odd6502ts.push({ step: f, scanlines: scanlinesA[f] });
  }
  const oddGopher2600: OddFrame[] = [];
  let lastFrameSeen = -1;
  for (let f = 0; f < n; f++) {
    const s = samples[f];
    if (s.frameNumber === lastFrameSeen) continue;
    lastFrameSeen = s.frameNumber;
    if (f >= Math.max(settle, 6) && s.lastFrameScanlines !== 262) oddGopher2600.push({ step: f, scanlines: s.lastFrameScanlines });
  }

  const ramAgrees = compared > 0 && stepsIdentical === compared;
  const linesAgree = odd6502ts.length === oddGopher2600.length;
  return {
    schema: VERIFY_SCHEMA,
    rom: { name: romName, sha256: romSha },
    ran: true,
    stepsCompared: compared,
    lineOffset,
    ram: {
      agrees: ramAgrees,
      stepsIdentical,
      firstDifferentStep,
      recovered: firstDifferentStep !== null && lastIdentical,
      differingBytes,
      powerOnBytes,
      powerOnSteps,
    },
    lineCounts: { agrees: linesAgree, odd6502ts: odd6502ts.slice(0, 32), oddGopher2600: oddGopher2600.slice(0, 32) },
    verdict: !ramAgrees ? 'disagree' : linesAgree ? 'agree' : 'state agrees, line counts differ',
    warnings,
  };
}

export function formatVerifySummary(r: VerifyReport): string {
  const lines: string[] = [`Cartographer verify: ${r.rom.name} (6502.ts against Gopher2600)`];
  if (!r.ran) {
    lines.push(`  ${r.skipped}`);
    return lines.join('\n');
  }
  lines.push(`  Verdict:     ${r.verdict.toUpperCase()}`);
  lines.push(`  RAM:         identical on ${r.ram.stepsIdentical} of ${r.stepsCompared} steps`);
  if (r.lineOffset !== 0) {
    lines.push(`               with Gopher2600 started one scanline ${r.lineOffset < 0 ? 'behind' : 'ahead'} (the two settle on different lines after power-on)`);
  }
  if (r.ram.firstDifferentStep !== null) {
    lines.push(
      `               first difference at step ${r.ram.firstDifferentStep}` +
        (r.ram.recovered ? '; identical again by the last step' : '; still different at the last step'),
    );
    for (const b of r.ram.differingBytes.slice(0, 8)) {
      lines.push(`               ${b.addr}${b.symbol ? ` (${b.symbol})` : ''} differed on ${b.steps} steps`);
    }
  }
  if (r.ram.powerOnBytes.length > 0) {
    const list = r.ram.powerOnBytes.slice(0, 4).join(', ') + (r.ram.powerOnBytes.length > 4 ? ', ...' : '');
    lines.push(`               ${r.ram.powerOnBytes.length} bytes left out on ${r.ram.powerOnSteps} steps: their value depends on what RAM held at power-on (${list})`);
  }
  const show = (odd: OddFrame[]) =>
    odd.length === 0 ? 'none' : odd.slice(0, 5).map((o) => `${o.scanlines} lines at step ${o.step}`).join(', ') + (odd.length > 5 ? ', ...' : '');
  lines.push(`  Line counts: frames not 262 lines long, as each emulator counts them`);
  lines.push(`               6502.ts:    ${r.lineCounts.odd6502ts.length} (${show(r.lineCounts.odd6502ts)})`);
  lines.push(`               Gopher2600: ${r.lineCounts.oddGopher2600.length} (${show(r.lineCounts.oddGopher2600)})`);
  for (const w of r.warnings) lines.push(`  Warning:     ${w}`);
  return lines.join('\n');
}
