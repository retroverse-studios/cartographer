// Cartographer `play`: runs a 2600 ROM headless with a selectable player
// (idle, random, sweep, script/replay, or Go-Explore `explore`) and writes
// a replayable trace.json plus optional keyframe PNGs and contact sheet.
import fs from 'node:fs';
import path from 'node:path';
import {
  AtariMachine,
  computeScreenStats,
  fnv1aHex,
  sha256Hex,
  type FrameResult,
  type MachineSnapshot,
} from './machine.js';
import { findResponses } from './response.js';
import { writeContactSheet, writePng, type SheetTile } from './png.js';
import {
  DEFAULT_VARIATION,
  INPUT_BITS,
  PLAYER0_INPUTS,
  TRACE_SCHEMA,
  type ExploreStage,
  type ExploreSummary,
  type FrameTelemetry,
  type GameDescription,
  type InputEvent,
  type InputName,
  type KeyframeRecord,
  type PlayTrace,
  type RamSample,
  type VariationConfig,
} from './types.js';

export type PlayerKind = 'idle' | 'random' | 'sweep' | 'script' | 'explore';

export interface PlayOptions {
  romPath: string;
  description?: GameDescription;
  cartridgeType?: string;
  player: PlayerKind;
  frames?: number;
  seed?: number;
  variation?: Partial<VariationConfig>;
  scriptInputs?: InputEvent[];
  /** Frame at which play began in the run being played back, so that measures leave out the title screen again. */
  scriptStartFrame?: number;
  voiceDelayFrames?: number;
  exploreIterations?: number;
  exploreRolloutFrames?: number;
  /**
   * Reach the goal this many times in one run, each search starting where the
   * last one ended (default 1). For a game of rooms: the number of rooms.
   */
  exploreGoalCount?: number;
  /** Called as each goal of a repeated goal is finished or given up on. */
  onExploreStage?: (stage: ExploreStage) => void;
  ramSampleEvery?: number;
  keyframesDir?: string;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function parseHexAddr(addrStr: string): number {
  const cleaned = addrStr.replace(/^0x/i, '').replace(/^\$/, '');
  return parseInt(cleaned, 16);
}

function readRamByAddr(ram: Uint8Array, addr: number): number {
  if (addr >= 0x80 && addr <= 0xff) return ram[addr - 0x80] ?? 0;
  if (addr >= 0xf080 && addr <= 0xf0ff) return ram[128 + (addr - 0xf080)] ?? 0;
  if (addr >= 0 && addr < ram.length) return ram[addr] ?? 0;
  return 0;
}

function resolveActionPool(description?: GameDescription): number[] {
  const active: InputName[] =
    description && description.controls.activeInputs.length > 0
      ? description.controls.activeInputs
      : PLAYER0_INPUTS;

  const masks = new Set<number>([0]);
  for (const name of active) masks.add(INPUT_BITS[name]);

  // Add fire with each direction (run + jump). A direction that did nothing when
  // `probe` tried it alone still gets its combination: Down + Fire can be a
  // command of its own, and one that only does something later in the game.
  const hasFire = active.includes('fire');
  for (const dir of ['left', 'right', 'up', 'down'] as InputName[]) {
    if (hasFire) {
      masks.add(INPUT_BITS[dir] | INPUT_BITS.fire);
    }
  }
  return [...masks];
}

function buildStartupInputs(description: GameDescription | undefined, variation: VariationConfig): {
  events: InputEvent[];
  startedAtFrame: number;
} {
  const warmup = description?.start.warmupFrames ?? 60;
  const trigger = description?.start.trigger ?? 'fire';
  const press = description?.start.pressFrames ?? 6;
  const settle = description?.start.settleFrames ?? 18;

  const events: InputEvent[] = [{ frame: 0, mask: 0 }];
  let cursor = warmup;

  // Press SELECT as requested for the chosen variation.
  for (let i = 0; i < variation.selectPresses; i++) {
    events.push({ frame: cursor, mask: INPUT_BITS.select });
    cursor += 4;
    events.push({ frame: cursor, mask: 0 });
    cursor += 8;
  }

  // Trigger game start (supports multi-step intro screens via pressCount).
  const pressCount = description?.start.pressCount ?? 1;
  if (trigger !== 'none') {
    for (let p = 0; p < pressCount; p++) {
      events.push({ frame: cursor, mask: INPUT_BITS[trigger] });
      cursor += press;
      events.push({ frame: cursor, mask: 0 });
      cursor += settle;
    }
    cursor += description?.start.waitFrames ?? 0;
  }

  return { events, startedAtFrame: cursor };
}

function expandEventsToMaskFn(events: InputEvent[]): (frame: number) => number {
  const sorted = events.slice().sort((a, b) => a.frame - b.frame);
  let idx = 0;
  let current = 0;
  return (frame: number) => {
    while (idx < sorted.length && sorted[idx].frame <= frame) {
      current = sorted[idx].mask;
      idx++;
    }
    return current;
  };
}

function compressHistoryToEvents(history: number[]): InputEvent[] {
  const out: InputEvent[] = [];
  let prev = -1;
  for (let f = 0; f < history.length; f++) {
    if (history[f] !== prev) {
      out.push({ frame: f, mask: history[f] });
      prev = history[f];
    }
  }
  return out;
}

function resolveCellSpecs(description?: GameDescription): Array<{ addr: number; divisor: number }> | null {
  const cell = description?.memory.cell;
  if (!cell || cell.mode !== 'ram_fields') return null;
  const specs: Array<{ addr: number; divisor: number }> = [];
  if (cell.addrs) {
    cell.addrs.forEach((addr, idx) => specs.push({ addr, divisor: Math.max(1, cell.divisors?.[idx] ?? 1) }));
  }
  if (cell.fields) {
    cell.fields.forEach((raw, idx) => {
      const [namePart, divPart] = raw.split('/');
      const divisor = divPart ? Math.max(1, Number(divPart) || 1) : Math.max(1, cell.divisors?.[idx] ?? 1);
      const symHex = description?.memory.symbols[namePart];
      const addr = symHex ? parseHexAddr(symHex) : /^0x|^\$/i.test(namePart) ? parseHexAddr(namePart) : NaN;
      if (Number.isNaN(addr)) {
        throw new Error(`Cell field "${namePart}" is not a known symbol or an address. Probe with --sym to add the game's symbols, or give an address such as 0x98.`);
      }
      specs.push({ addr, divisor });
    });
  }
  return specs.length > 0 ? specs : null;
}

type RamTest = (ram: Uint8Array) => boolean;

/** Reads conditions written "Name=value" or "Name&mask", where Name may be an address. */
function resolveConditions(description: GameDescription | undefined, list: string[] | undefined): RamTest[] {
  return (list ?? []).map((raw) => {
    const m = /^([^=&]+)([=&])([^=&]+)$/.exec(raw);
    const name = m?.[1].trim() ?? '';
    const value = m?.[3].trim() ? Number(m[3]) : NaN;
    const symHex = description?.memory.symbols[name];
    const addr = symHex ? parseHexAddr(symHex) : /^0x|^\$/i.test(name) ? parseHexAddr(name) : NaN;
    if (!m || Number.isNaN(addr) || Number.isNaN(value)) {
      throw new Error(`Cell condition "${raw}" should be Name=value, 0x86=0 or Name&0x80, with a known symbol or an address`);
    }
    return m[2] === '=' ? (ram) => readRamByAddr(ram, addr) === value : (ram) => (readRamByAddr(ram, addr) & value) !== 0;
  });
}

function resolveGoalAddr(description?: GameDescription): { addr: number; condition: 'increment' | 'equals' | 'nonzero'; value?: number } | null {
  const g = description?.memory.goal;
  if (!g) return null;
  let addr: number | null = null;
  if (g.ramAddr) addr = parseHexAddr(g.ramAddr);
  else if (g.symbol && description?.memory.symbols[g.symbol]) {
    addr = parseHexAddr(description.memory.symbols[g.symbol]);
  }
  if (addr === null || Number.isNaN(addr)) {
    throw new Error(`Goal "${g.symbol ?? g.ramAddr}" is not a known symbol or an address. Probe with --sym to add the game's symbols, or give an address such as 0x98.`);
  }
  return { addr, condition: g.condition, value: g.value };
}

interface ArchiveCell {
  key: string;
  snapshot: MachineSnapshot;
  visits: number;
  depth: number;
  edges: Set<string>;
  isGoal: boolean;
  /** How many of the preferred signs this moment shows. */
  progress: number;
}

/**
 * Picks the moment to try next: the least visited, with ties broken at random.
 * When signs of progress are given, it first picks how many signs to start from,
 * each number as likely as any other. A few good moments then get as many tries
 * as many poor ones, and the poor ones still get some, for when the way forward
 * is a step back.
 */
export function chooseCell<T extends { visits: number; progress: number }>(cells: T[], bySigns: boolean, rng: () => number): T | null {
  let from = cells;
  if (bySigns) {
    const levels = [...new Set(cells.map((c) => c.progress))].sort((a, b) => a - b);
    const level = levels[Math.floor(rng() * levels.length)];
    from = cells.filter((c) => c.progress === level);
  }
  let chosen: T | null = null;
  let bestScore = Infinity;
  for (const c of from) {
    const score = c.visits + rng() * 0.5;
    if (score < bestScore) {
      bestScore = score;
      chosen = c;
    }
  }
  return chosen;
}

async function runGoExplore(
  machine: AtariMachine,
  startSnap: MachineSnapshot,
  actionPool: number[],
  options: PlayOptions,
  stopAtGoal = false,
): Promise<{ bestHistory: number[]; endSnap: MachineSnapshot; iterationsUsed: number; summary: ExploreSummary }> {
  const rng = mulberry32(options.seed ?? 1);
  const iterations = options.exploreIterations ?? 35;
  const rolloutFrames = options.exploreRolloutFrames ?? 40;
  const delay = options.voiceDelayFrames ?? 0;

  const cellSpecs = resolveCellSpecs(options.description);
  const cellWhen = resolveConditions(options.description, options.description?.memory.cell?.when);
  const signs = resolveConditions(options.description, options.description?.memory.cell?.prefer);
  const progressOf = (ram: Uint8Array): number => signs.filter((sign) => sign(ram)).length;
  const goalSpec = resolveGoalAddr(options.description);

  // Also grab candidate position offsets from probe if no explicit cell fields exist.
  const probePosOffsets = (options.description?.memory.candidates ?? [])
    .filter((c) => c.role === 'position_x' || c.role === 'position_y')
    .map((c) => c.offset)
    .slice(0, 4);

  await machine.load(startSnap);
  const initialRam = machine.ram();
  const initialGoalVal = goalSpec ? readRamByAddr(initialRam, goalSpec.addr) : 0;
  const initialFrame = machine.step(0, !cellSpecs);
  const rootSnap = machine.save(true);

  const makeCellKey = (ram: Uint8Array, fr: FrameResult): string => {
    if (cellSpecs) {
      return cellSpecs
        .map((s) => Math.floor(readRamByAddr(ram, s.addr) / s.divisor).toString(16).padStart(2, '0'))
        .join(':');
    }
    const sHash = computeScreenStats(fr.pixels, fr.width, fr.height).screenHash;
    if (probePosOffsets.length > 0) {
      // Quantize inferred positions into coarse buckets (div 8) so nearby pixels group cleanly.
      const posKey = probePosOffsets.map((off) => ((ram[off] ?? 0) >>> 3).toString(16)).join(',');
      return `${sHash}|${posKey}`;
    }
    return sHash;
  };

  const checkGoal = (ram: Uint8Array): boolean => {
    if (!goalSpec) return false;
    const v = readRamByAddr(ram, goalSpec.addr);
    if (goalSpec.condition === 'increment') return v > initialGoalVal;
    if (goalSpec.condition === 'nonzero') return v !== 0;
    if (goalSpec.condition === 'equals') return v === (goalSpec.value ?? 1);
    return false;
  };

  const rootKey = makeCellKey(machine.ram(), initialFrame);
  const archive = new Map<string, ArchiveCell>();
  archive.set(rootKey, {
    key: rootKey,
    snapshot: rootSnap,
    visits: 0,
    depth: 0,
    edges: new Set(),
    isGoal: checkGoal(machine.ram()),
    progress: progressOf(machine.ram()),
  });

  let goalCell: ArchiveCell | null = archive.get(rootKey)!.isGoal ? archive.get(rootKey)! : null;
  let firstGoalFrame: number | null = goalCell ? goalCell.snapshot.history.length : null;
  let deepestCell: ArchiveCell = archive.get(rootKey)!;
  const distinctGoalPaths = new Set<string>();

  let iterationsUsed = 0;
  for (let iter = 0; iter < iterations; iter++) {
    if (stopAtGoal && goalCell) break;
    iterationsUsed++;
    const chosen = chooseCell([...archive.values()], signs.length > 0, rng);
    if (!chosen) break;
    chosen.visits++;

    await machine.load(chosen.snapshot);
    let currentKey = chosen.key;
    const delayQueue: number[] = [];

    let burstLeft = 0;
    let currentMask = 0;

    for (let f = 0; f < rolloutFrames; f++) {
      if (burstLeft <= 0) {
        currentMask = actionPool[Math.floor(rng() * actionPool.length)];
        burstLeft = 6 + Math.floor(rng() * 14);
      }
      burstLeft--;

      let appliedMask = currentMask;
      if (delay > 0) {
        delayQueue.push(currentMask);
        appliedMask = delayQueue.length > delay ? delayQueue.shift()! : 0;
      }

      const needCellCheck = (f + 1) % 5 === 0 || f === rolloutFrames - 1;
      const fr = machine.step(appliedMask, !cellSpecs && needCellCheck);
      const ram = machine.ram();
      const reachedGoal = checkGoal(ram);

      const keepable = cellWhen.every((test) => test(ram));
      if ((needCellCheck && keepable) || reachedGoal) {
        const key = makeCellKey(ram, fr);

        if (key !== currentKey) {
          archive.get(currentKey)?.edges.add(key);
          const existing = archive.get(key);
          const snap = machine.save(true);
          if (!existing) {
            const entry: ArchiveCell = {
              key,
              snapshot: snap,
              visits: 0,
              depth: chosen.depth + 1,
              edges: new Set(),
              isGoal: reachedGoal,
              progress: progressOf(ram),
            };
            archive.set(key, entry);
            if (entry.depth > deepestCell.depth) deepestCell = entry;
          } else if (snap.history.length < existing.snapshot.history.length) {
            existing.snapshot = snap;
          }
          currentKey = key;
        }

        if (reachedGoal) {
          const snap = machine.save(true);
          distinctGoalPaths.add(`${chosen.key}->${key}`);
          if (firstGoalFrame === null) firstGoalFrame = snap.history.length;
          if (!goalCell || snap.history.length < goalCell.snapshot.history.length) {
            goalCell = {
              key,
              snapshot: snap,
              visits: 1,
              depth: chosen.depth + 1,
              edges: new Set(),
              isGoal: true,
              progress: progressOf(ram),
            };
          }
          break;
        }
      }
    }
  }

  // Compute stuck cells:
  // If goal was reached, cells that cannot reach any goal cell via discovered edges.
  // Otherwise, cells with out-degree 0 (excluding the root if only 1 cell).
  let stuckCells = 0;
  if (goalCell) {
    const rev = new Map<string, string[]>();
    for (const c of archive.values()) {
      for (const nxt of c.edges) {
        if (!rev.has(nxt)) rev.set(nxt, []);
        rev.get(nxt)!.push(c.key);
      }
    }
    const canReachGoal = new Set<string>();
    const queue: string[] = [];
    for (const c of archive.values()) {
      if (c.isGoal) {
        canReachGoal.add(c.key);
        queue.push(c.key);
      }
    }
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const prev of rev.get(cur) ?? []) {
        if (!canReachGoal.has(prev)) {
          canReachGoal.add(prev);
          queue.push(prev);
        }
      }
    }
    for (const c of archive.values()) {
      if (!canReachGoal.has(c.key)) stuckCells++;
    }
  } else {
    for (const c of archive.values()) {
      if (c.edges.size === 0 && archive.size > 1) stuckCells++;
    }
  }

  const winningHistory = goalCell ? goalCell.snapshot.history : deepestCell.snapshot.history;

  // Measure input timing tolerance if a goal was reached.
  let timingToleranceFrames: number | null = null;
  if (goalCell && goalSpec) {
    const events = compressHistoryToEvents(winningHistory);
    const playEvents = events.filter((e) => e.frame >= startSnap.history.length);
    if (playEvents.length > 0) {
      let maxWorkingShift = 0;
      for (const shift of [1, 2, 4, 6, 10]) {
        const shifted = events.map((e) =>
          e.frame >= startSnap.history.length ? { frame: Math.max(startSnap.history.length, e.frame + shift), mask: e.mask } : e,
        );
        const maskAt = expandEventsToMaskFn(shifted);
        await machine.load(startSnap);
        let ok = false;
        const limit = winningHistory.length + shift + 15;
        for (let f = startSnap.history.length; f < limit; f++) {
          machine.step(maskAt(f), false);
          if (checkGoal(machine.ram())) {
            ok = true;
            break;
          }
        }
        if (ok) maxWorkingShift = shift;
        else break;
      }
      timingToleranceFrames = maxWorkingShift;
    }
  }

  return {
    bestHistory: winningHistory,
    endSnap: goalCell ? goalCell.snapshot : deepestCell.snapshot,
    iterationsUsed,
    summary: {
      cellsVisited: archive.size,
      stuckCells,
      goalReached: goalCell !== null,
      firstGoalFrame,
      bestPathFrames: goalCell ? goalCell.snapshot.history.length - startSnap.history.length : null,
      bestPathInputs: compressHistoryToEvents(winningHistory),
      distinctRoutes: Math.max(distinctGoalPaths.size, goalCell ? 1 : 0),
      timingToleranceFrames,
    },
  };
}

/**
 * Reaches the goal several times in a row. Each stage is its own search with an
 * empty archive, so a game of ten rooms costs ten room-sized searches, not one
 * search ten rooms deep. A stage stops at the first route it finds, and the run
 * stops at the first stage that finds none.
 */
async function runGoExploreStages(
  machine: AtariMachine,
  startSnap: MachineSnapshot,
  actionPool: number[],
  options: PlayOptions,
  goalCount: number,
): Promise<{ bestHistory: number[]; summary: ExploreSummary }> {
  if (!resolveGoalAddr(options.description)) {
    throw new Error('Reaching a goal more than once needs a goal: set memory.goal in the description or pass --goal');
  }
  const stages: ExploreStage[] = [];
  let from = startSnap;
  let cells = 0;
  let stuck = 0;
  let routes = 0;
  let firstGoalFrame: number | null = null;
  let tolerance: number | null = null;
  for (let i = 0; i < goalCount; i++) {
    const res = await runGoExplore(machine, from, actionPool, options, true);
    const reached = res.summary.goalReached;
    stages.push({
      stage: i + 1,
      goalReached: reached,
      startFrame: from.history.length,
      frames: res.summary.bestPathFrames,
      cellsVisited: res.summary.cellsVisited,
      iterations: res.iterationsUsed,
    });
    options.onExploreStage?.(stages[i]);
    cells += res.summary.cellsVisited;
    stuck += res.summary.stuckCells;
    routes += res.summary.distinctRoutes;
    firstGoalFrame ??= res.summary.firstGoalFrame;
    const tol = res.summary.timingToleranceFrames;
    if (tol !== null && tol !== undefined) tolerance = tolerance === null ? tol : Math.min(tolerance, tol);
    from = res.endSnap;
    if (!reached) break;
  }
  const allReached = stages.length === goalCount && stages.every((s) => s.goalReached);
  return {
    bestHistory: from.history,
    summary: {
      cellsVisited: cells,
      stuckCells: stuck,
      goalReached: allReached,
      firstGoalFrame,
      bestPathFrames: allReached ? from.history.length - startSnap.history.length : null,
      bestPathInputs: compressHistoryToEvents(from.history),
      distinctRoutes: routes,
      timingToleranceFrames: tolerance,
      stages,
    },
  };
}

export async function playRom(options: PlayOptions): Promise<PlayTrace> {
  const rom = new Uint8Array(fs.readFileSync(options.romPath));
  const romName = path.basename(options.romPath);
  const romSha = sha256Hex(rom);
  const seed = options.seed ?? 1;
  const variation: VariationConfig = { ...DEFAULT_VARIATION, ...(options.variation ?? {}) };
  const totalPlayFrames = options.frames ?? 600;
  const ramSampleEvery = options.ramSampleEvery ?? 30;
  const voiceDelay = options.voiceDelayFrames ?? 0;

  const cartridgeType = options.cartridgeType ?? options.description?.rom.cartridgeType;
  const machine = await AtariMachine.create(rom, { seed, variation, cartridgeType });
  const actionPool = resolveActionPool(options.description);

  let exploreSummary: ExploreSummary | undefined;
  let fullHistoryMaskFn: (frame: number) => number;
  let totalFramesToRun: number;
  let startedAtFrame: number;

  if (options.player === 'script' && options.scriptInputs) {
    fullHistoryMaskFn = expandEventsToMaskFn(options.scriptInputs);
    const lastEvFrame = options.scriptInputs.length > 0 ? options.scriptInputs[options.scriptInputs.length - 1].frame : 0;
    totalFramesToRun = options.frames ?? Math.max(totalPlayFrames, lastEvFrame + 30);
    startedAtFrame = Math.min(options.scriptStartFrame ?? 0, Math.max(0, totalFramesToRun - 1));
  } else if (options.player === 'explore') {
    const startup = buildStartupInputs(options.description, variation);
    startedAtFrame = startup.startedAtFrame;
    const startMaskFn = expandEventsToMaskFn(startup.events);
    for (let f = 0; f < startedAtFrame; f++) machine.step(startMaskFn(f), false);
    const startSnap = machine.save(true);

    const goalCount = options.exploreGoalCount ?? 1;
    const exp =
      goalCount > 1
        ? await runGoExploreStages(machine, startSnap, actionPool, options, goalCount)
        : await runGoExplore(machine, startSnap, actionPool, options);
    exploreSummary = exp.summary;
    const hist = exp.bestHistory;
    fullHistoryMaskFn = (frame: number) => (frame < hist.length ? hist[frame] : 0);
    totalFramesToRun = hist.length;
    await machine.reset(variation, seed);
  } else {
    const startup = buildStartupInputs(options.description, variation);
    startedAtFrame = startup.startedAtFrame;
    totalFramesToRun = startedAtFrame + totalPlayFrames;

    const events: InputEvent[] = [...startup.events];
    const rng = mulberry32(seed);

    if (options.player === 'idle') {
      // Nothing after start.
    } else if (options.player === 'random') {
      let f = startedAtFrame;
      while (f < totalFramesToRun) {
        const mask = actionPool[Math.floor(rng() * actionPool.length)];
        const hold = 6 + Math.floor(rng() * 16);
        events.push({ frame: f, mask });
        f += hold;
      }
    } else if (options.player === 'sweep') {
      let f = startedAtFrame;
      let idx = 0;
      while (f < totalFramesToRun) {
        const mask = actionPool[idx % actionPool.length];
        events.push({ frame: f, mask });
        f += 18;
        events.push({ frame: f, mask: 0 });
        f += 6;
        idx++;
      }
    }
    fullHistoryMaskFn = expandEventsToMaskFn(events);
  }

  // Replay / execute the full run cleanly while capturing telemetry and optional keyframes.
  const t0 = performance.now();
  const recordedHistory: number[] = [];
  const frames: FrameTelemetry[] = [];
  const ramSamples: RamSample[] = [];
  const oddFrames: Array<{ frame: number; scanlines: number }> = [];
  const traps: Array<{ frame: number; reason: string }> = [];
  const keyframes: KeyframeRecord[] = [];
  const sheetTiles: SheetTile[] = [];

  let minScanlines = Infinity;
  let maxScanlines = 0;
  let prevPixels: Uint32Array | null = null;
  let prev2Pixels: Uint32Array | null = null;
  let prevRam = machine.ram();
  const seenKeyframeScreens = new Set<string>();
  const delayQueue: number[] = [];

  const saveKeyframe = (frameIdx: number, reason: string, fr: FrameResult) => {
    if (!options.keyframesDir || keyframes.length >= 12) return;
    const filename = `frame-${String(frameIdx).padStart(4, '0')}-${reason}.png`;
    const fullPath = path.join(options.keyframesDir, filename);
    writePng(fullPath, fr.width, fr.height, fr.pixels, 2);
    keyframes.push({ frame: frameIdx, reason, file: filename });
    sheetTiles.push({ width: fr.width, height: fr.height, pixels: new Uint32Array(fr.pixels) });
  };

  for (let f = 0; f < totalFramesToRun; f++) {
    let rawMask = fullHistoryMaskFn(f);
    // The explore search returns the inputs as the machine received them, with
    // the voice delay already in them. Delaying them again here would write a
    // trace that does not reach the goal the search found.
    if (voiceDelay > 0 && options.player !== 'explore' && f >= startedAtFrame) {
      delayQueue.push(rawMask);
      rawMask = delayQueue.length > voiceDelay ? delayQueue.shift()! : 0;
    }

    recordedHistory.push(rawMask);
    const fr = machine.step(rawMask, true);
    const curRam = machine.ram();

    if (f > 5) {
      if (fr.scanlines < minScanlines) minScanlines = fr.scanlines;
      if (fr.scanlines > maxScanlines) maxScanlines = fr.scanlines;
      if (fr.scanlines !== 262) oddFrames.push({ frame: f, scanlines: fr.scanlines });
    }
    for (const trapMsg of fr.traps) traps.push({ frame: f, reason: trapMsg });

    let ramDiffCount = 0;
    for (let i = 0; i < curRam.length; i++) {
      if (curRam[i] !== prevRam[i]) ramDiffCount++;
    }

    const screenStats = computeScreenStats(fr.pixels, fr.width, fr.height, prevPixels, prev2Pixels);
    frames.push({
      frame: f,
      scanlines: fr.scanlines,
      pixelDiff: screenStats.pixelDiff,
      ramDiffCount,
      ramHash: fnv1aHex(curRam),
      screenHash: screenStats.screenHash,
      litFraction: Number(screenStats.litFraction.toFixed(4)),
      lumaContrast: Number(screenStats.lumaContrast.toFixed(4)),
      flickerRatio: Number(screenStats.flickerRatio.toFixed(4)),
      collisionMask: fr.collisionMask,
      audioActive: fr.audioActive,
      audioWrites: fr.audioWrites.length,
    });

    if (f === startedAtFrame || f % ramSampleEvery === 0 || f === totalFramesToRun - 1) {
      ramSamples.push({ frame: f, hex: Buffer.from(curRam).toString('hex') });
    }

    // Event-driven keyframe capture when requested.
    if (options.keyframesDir) {
      if (f === Math.min(30, totalFramesToRun - 1)) {
        saveKeyframe(f, 'title', fr);
        seenKeyframeScreens.add(screenStats.screenHash);
      } else if (f === startedAtFrame) {
        saveKeyframe(f, 'start', fr);
        seenKeyframeScreens.add(screenStats.screenHash);
      } else if (f > startedAtFrame && fr.collisionMask !== 0 && !keyframes.some((k) => k.reason === 'collision')) {
        saveKeyframe(f, 'collision', fr);
      } else if (
        f > startedAtFrame &&
        screenStats.pixelDiff > 1800 &&
        !seenKeyframeScreens.has(screenStats.screenHash) &&
        keyframes.length < 10
      ) {
        saveKeyframe(f, 'change', fr);
        seenKeyframeScreens.add(screenStats.screenHash);
      } else if (f === totalFramesToRun - 1) {
        saveKeyframe(f, 'end', fr);
      }
    }

    prev2Pixels = prevPixels;
    prevPixels = fr.pixels;
    prevRam = curRam;
  }

  if (options.keyframesDir && sheetTiles.length > 0) {
    writeContactSheet(path.join(options.keyframesDir, 'contact-sheet.png'), sheetTiles, 4, 4);
  }

  const elapsedSec = Math.max(0.001, (performance.now() - t0) / 1000);
  const fpsMeasured = Number((totalFramesToRun / elapsedSec).toFixed(1));

  await machine.reset(variation, seed);
  const responses = await findResponses(machine, recordedHistory, startedAtFrame);

  return {
    schema: TRACE_SCHEMA,
    rom: { name: romName, sha256: romSha },
    run: {
      player: options.player,
      seed,
      variation,
      frames: totalFramesToRun,
      startedAtFrame,
      fpsMeasured,
      ...(voiceDelay > 0 ? { voiceDelayFrames: voiceDelay } : {}),
    },
    inputs: compressHistoryToEvents(recordedHistory),
    timing: {
      minScanlines: minScanlines === Infinity ? 0 : minScanlines,
      maxScanlines,
      oddFrames: oddFrames.slice(0, 64),
      traps: traps.slice(0, 32),
    },
    frames,
    responses,
    ramSamples,
    ...(exploreSummary ? { explore: exploreSummary } : {}),
    keyframes,
  };
}

export function formatPlaySummary(trace: PlayTrace): string {
  const lines: string[] = [];
  lines.push(`Cartographer play: ${trace.rom.name} [${trace.run.player}]`);
  lines.push(
    `  Run:       ${trace.run.frames} frames (play from frame ${trace.run.startedAtFrame}), ` +
      `${trace.run.fpsMeasured} fps, seed=${trace.run.seed}, select=${trace.run.variation.selectPresses}, ` +
      `diff=${trace.run.variation.diffLeft}/${trace.run.variation.diffRight}`,
  );
  lines.push(
    `  Timing:    scanlines ${trace.timing.minScanlines}-${trace.timing.maxScanlines}, ` +
      `odd=${trace.timing.oddFrames.length}, traps=${trace.timing.traps.length}`,
  );
  lines.push(`  Inputs:    ${trace.inputs.length} change events, ${trace.ramSamples.length} RAM samples`);
  if (trace.explore) {
    lines.push(
      `  Explore:   cells=${trace.explore.cellsVisited}, stuck=${trace.explore.stuckCells}, ` +
        `goal=${trace.explore.goalReached ? `yes (${trace.explore.bestPathFrames}f)` : 'no'}` +
        (trace.explore.timingToleranceFrames !== null && trace.explore.timingToleranceFrames !== undefined
          ? `, tolerance=${trace.explore.timingToleranceFrames}f`
          : ''),
    );
    for (const s of trace.explore.stages ?? []) {
      lines.push(
        `    Goal ${String(s.stage).padStart(2)}:  ${s.goalReached ? `reached in ${s.frames} frames` : 'not reached'}, ` +
          `${s.cellsVisited} cells, ${s.iterations} rollouts`,
      );
    }
  }
  if (trace.keyframes.length > 0) {
    lines.push(`  Keyframes: ${trace.keyframes.length} saved (+ contact-sheet.png)`);
  }
  return lines.join('\n');
}
