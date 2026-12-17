// Cartographer `kernel`: per-scanline TIA write profiler and kernel classifier.
// Studies how a 2600 ROM draws its screen to classify kernel families and spot
// simplified kernel patterns.
import fs from 'node:fs';
import path from 'node:path';
import { AtariMachine, computeScreenStats, describeCartridge, sha256Hex, type FrameResult } from './machine.js';
import { INPUT_BITS, KERNEL_SCHEMA, type GameDescription, type KernelReport } from './types.js';

const VSYNC = 0x00;
const VBLANK = 0x01;
const WSYNC = 0x02;
const NUSIZ0 = 0x04;
const NUSIZ1 = 0x05;
const COLUP0 = 0x06;
const COLUP1 = 0x07;
const COLUPF = 0x08;
const COLUBK = 0x09;
const CTRLPF = 0x0a;
const PF0 = 0x0d;
const PF1 = 0x0e;
const PF2 = 0x0f;
const RESP0 = 0x10;
const RESP1 = 0x11;
const GRP0 = 0x1b;
const GRP1 = 0x1c;
const ENAM0 = 0x1d;
const ENAM1 = 0x1e;
const ENABL = 0x1f;
const VDELP0 = 0x25;
const VDELP1 = 0x26;
const HMOVE = 0x2a;

export interface KernelOptions {
  romPath: string;
  description?: GameDescription;
  cartridgeType?: string;
  sampleFrames?: number;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

export async function analyzeKernel(options: KernelOptions): Promise<KernelReport> {
  const rom = new Uint8Array(fs.readFileSync(options.romPath));
  const romName = path.basename(options.romPath);
  const romSha = sha256Hex(rom);
  const cartridgeType = options.cartridgeType ?? options.description?.rom.cartridgeType;
  const cartridge = describeCartridge(rom, cartridgeType);
  const sampleFrames = options.sampleFrames ?? 30;

  const machine = await AtariMachine.create(rom, { seed: 1, cartridgeType, recordTiaWrites: false });

  // Advance into active gameplay using description.start (or a standard fire+reset wakeup).
  const warmup = options.description?.start.warmupFrames ?? 60;
  const trigger = options.description?.start.trigger ?? 'fire';
  const press = options.description?.start.pressFrames ?? 6;
  const settle = options.description?.start.settleFrames ?? 20;

  for (let f = 0; f < warmup; f++) machine.step(0, false);
  const pressCount = options.description?.start.pressCount ?? 1;
  if (trigger !== 'none') {
    const mask = INPUT_BITS[trigger];
    for (let p = 0; p < pressCount; p++) {
      for (let f = 0; f < press; f++) machine.step(mask, false);
      for (let f = 0; f < settle; f++) machine.step(0, false);
    }
  } else {
    // Generic wake if no description was passed: tap fire.
    for (let f = 0; f < 6; f++) machine.step(INPUT_BITS.fire, false);
    for (let f = 0; f < settle; f++) machine.step(0, false);
  }

  // Now record per-scanline TIA writes during active frames (with light joystick motion so sprites show).
  machine.setRecordTiaWrites(true);

  let minScan = Infinity;
  let maxScan = 0;
  let oddCount = 0;

  let firstVisibleSum = 0;
  let lastVisibleSum = 0;
  let midlinePfRewritesSum = 0;
  let pfLinesChangedSum = 0;
  let pfColorChangesSum = 0;
  let bgColorChangesSum = 0;

  let pfEverUsed = false;
  let mirroredVotes = 0;
  let repeatedVotes = 0;

  let grp0LinesSum = 0;
  let grp1LinesSum = 0;
  let missilesUsed = false;
  let ballUsed = false;
  let resp0Sum = 0;
  let resp1Sum = 0;
  let usesVdel = false;
  let usesNusizMultiCopy = false;
  let usesThreeCopiesClose = false;

  let uniqueBgSum = 0;
  let uniquePfSum = 0;
  let uniqueP0Sum = 0;
  let uniqueP1Sum = 0;

  let wsyncSum = 0;
  let hmoveSum = 0;
  let tiaWritesSum = 0;

  const lineGaps: number[] = [];
  let prevPixels: Uint32Array | null = null;
  let prev2Pixels: Uint32Array | null = null;
  let flickerSum = 0;
  let flickerSamples = 0;

  const sampleMoves = [0, INPUT_BITS.right, INPUT_BITS.left, INPUT_BITS.fire, 0];

  for (let f = 0; f < sampleFrames; f++) {
    const mask = sampleMoves[Math.floor(f / 6) % sampleMoves.length];
    const res: FrameResult = machine.step(mask, true);

    if (res.scanlines < minScan) minScan = res.scanlines;
    if (res.scanlines > maxScan) maxScan = res.scanlines;
    if (res.scanlines !== 262) oddCount++;

    if (prevPixels && prev2Pixels) {
      const s = computeScreenStats(res.pixels, res.width, res.height, prevPixels, prev2Pixels);
      flickerSum += s.flickerRatio;
      flickerSamples++;
    }
    prev2Pixels = prevPixels;
    prevPixels = res.pixels;

    const writes = res.tiaWrites ?? [];
    tiaWritesSum += writes.length;

    let vblankOn = true;
    let vsyncOn = false;
    let firstVis = res.scanlines;
    let lastVis = 0;

    const pfWriteCountByLine = new Map<number, number>();
    const pfChangedLines = new Set<number>();
    const graphicChangeLines = new Set<number>();
    const grp0Lines = new Set<number>();
    const grp1Lines = new Set<number>();
    const bgColors = new Set<number>();
    const pfColors = new Set<number>();
    const p0Colors = new Set<number>();
    const p1Colors = new Set<number>();

    let wsync = 0;
    let hmove = 0;
    let resp0 = 0;
    let resp1 = 0;
    let pfColorWrites = 0;
    let bgColorWrites = 0;
    let midlinePf = 0;

    for (const w of writes) {
      if (w.reg === VSYNC) {
        vsyncOn = (w.value & 0x02) !== 0;
      } else if (w.reg === VBLANK) {
        vblankOn = (w.value & 0x02) !== 0;
      } else if (w.reg === WSYNC) {
        wsync++;
      } else if (w.reg === HMOVE) {
        hmove++;
      } else if (w.reg === CTRLPF) {
        if ((w.value & 0x01) !== 0) mirroredVotes++;
        else repeatedVotes++;
      } else if (w.reg === VDELP0 || w.reg === VDELP1) {
        if ((w.value & 0x01) !== 0) usesVdel = true;
      } else if (w.reg === NUSIZ0 || w.reg === NUSIZ1) {
        const mode = w.value & 0x07;
        if (mode === 1 || mode === 2 || mode === 3 || mode === 4 || mode === 6) {
          usesNusizMultiCopy = true;
        }
        if (mode === 3) usesThreeCopiesClose = true;
      } else if (w.reg === ENAM0 || w.reg === ENAM1) {
        if ((w.value & 0x02) !== 0) missilesUsed = true;
      } else if (w.reg === ENABL) {
        if ((w.value & 0x02) !== 0) ballUsed = true;
      }

      const visible = !vblankOn && !vsyncOn;
      if (visible) {
        if (w.line < firstVis) firstVis = w.line;
        if (w.line > lastVis) lastVis = w.line;

        if (w.reg === PF0 || w.reg === PF1 || w.reg === PF2) {
          if (w.value !== 0) pfEverUsed = true;
          pfChangedLines.add(w.line);
          graphicChangeLines.add(w.line);
          const key = (w.line << 4) | (w.reg - PF0);
          const count = (pfWriteCountByLine.get(key) ?? 0) + 1;
          pfWriteCountByLine.set(key, count);
          // Rewriting the same PF register on the same visible line, or writing mid-beam (hctr >= 132), signals asymmetric playfield.
          if (count === 2 || (w.hctr >= 132 && w.hctr <= 216)) {
            midlinePf++;
          }
        } else if (w.reg === GRP0) {
          if (w.value !== 0) {
            grp0Lines.add(w.line);
            graphicChangeLines.add(w.line);
          }
        } else if (w.reg === GRP1) {
          if (w.value !== 0) {
            grp1Lines.add(w.line);
            graphicChangeLines.add(w.line);
          }
        } else if (w.reg === RESP0) {
          resp0++;
        } else if (w.reg === RESP1) {
          resp1++;
        } else if (w.reg === COLUBK) {
          bgColors.add(w.value & 0xfe);
          bgColorWrites++;
        } else if (w.reg === COLUPF) {
          pfColors.add(w.value & 0xfe);
          pfColorWrites++;
        } else if (w.reg === COLUP0) {
          p0Colors.add(w.value & 0xfe);
        } else if (w.reg === COLUP1) {
          p1Colors.add(w.value & 0xfe);
        }
      }
    }

    if (firstVis <= lastVis) {
      firstVisibleSum += firstVis;
      lastVisibleSum += lastVis;
    }
    midlinePfRewritesSum += midlinePf;
    pfLinesChangedSum += pfChangedLines.size;
    pfColorChangesSum += pfColorWrites;
    bgColorChangesSum += bgColorWrites;
    grp0LinesSum += grp0Lines.size;
    grp1LinesSum += grp1Lines.size;
    resp0Sum += resp0;
    resp1Sum += resp1;
    uniqueBgSum += bgColors.size;
    uniquePfSum += pfColors.size;
    uniqueP0Sum += p0Colors.size;
    uniqueP1Sum += p1Colors.size;
    wsyncSum += wsync;
    hmoveSum += hmove;

    const sortedLines = [...graphicChangeLines].sort((a, b) => a - b);
    for (let i = 1; i < sortedLines.length; i++) {
      const gap = sortedLines[i] - sortedLines[i - 1];
      if (gap > 0 && gap <= 32) lineGaps.push(gap);
    }
  }

  const avg = (x: number) => Number((x / sampleFrames).toFixed(2));
  const firstVisibleLine = Math.round(firstVisibleSum / sampleFrames);
  const lastVisibleLine = Math.round(lastVisibleSum / sampleFrames);
  const visibleSpan = Math.max(0, lastVisibleLine - firstVisibleLine + 1);

  const midlinePerFrame = avg(midlinePfRewritesSum);
  const pfMode: KernelReport['playfield']['mode'] = !pfEverUsed
    ? 'none'
    : midlinePerFrame >= 8
      ? 'asymmetric-midline'
      : mirroredVotes >= repeatedVotes
        ? 'symmetric-mirror'
        : 'symmetric-repeat';

  const resp0Avg = avg(resp0Sum);
  const resp1Avg = avg(resp1Sum);
  const multiplexed = resp0Avg >= 1.5 || resp1Avg >= 1.5;
  const sixDigitScoreLikely = usesVdel && usesThreeCopiesClose;
  const flickerRatio = flickerSamples > 0 ? Number((flickerSum / flickerSamples).toFixed(4)) : 0;

  const medGap = median(lineGaps);
  const verticalResolution: KernelReport['timing']['verticalResolution'] =
    lineGaps.length < 4
      ? 'static'
      : medGap <= 1
        ? '1-line'
        : medGap <= 2
          ? '2-line'
          : 'banded';

  const uniqueBg = avg(uniqueBgSum);
  const uniquePf = avg(uniquePfSum);
  const bgChanges = avg(bgColorChangesSum);
  const tags: string[] = [verticalResolution];

  if (pfMode === 'asymmetric-midline') tags.push('asymmetric-playfield');
  else if (pfMode !== 'none') tags.push(pfMode);
  if (multiplexed) tags.push('multiplexed-sprites');
  if (sixDigitScoreLikely) tags.push('48px-score');
  if (usesVdel) tags.push('vdel');
  if (bgChanges >= 4 || uniqueBg >= 4) tags.push('colour-banded');
  if (flickerRatio >= 0.02) tags.push('flicker');
  if (oddCount === 0 && minScan === 262 && maxScan === 262) tags.push('clean-262');

  const familyParts: string[] = [verticalResolution];
  if (pfMode === 'asymmetric-midline') familyParts.push('asymmetric playfield');
  else if (pfMode !== 'none') familyParts.push(pfMode.replace('-', ' ') + ' playfield');
  else familyParts.push('sprite-only');
  if (multiplexed) familyParts.push('multiplexed sprites');
  else if (bgChanges >= 4) familyParts.push('colour bands');

  const family = familyParts.join(', ');
  const summary =
    `${family}; visible lines ${firstVisibleLine}-${lastVisibleLine} (${visibleSpan} lines), ` +
    `${avg(wsyncSum)} WSYNC/frame, ${avg(tiaWritesSum)} TIA writes/frame` +
    (sixDigitScoreLikely ? ', uses 48-pixel score routine' : '') +
    (flickerRatio >= 0.02 ? `, flicker ${(flickerRatio * 100).toFixed(1)}%` : ', steady picture') +
    '.';

  return {
    schema: KERNEL_SCHEMA,
    rom: { name: romName, sha256: romSha, size: rom.length, cartridge },
    framesSampled: sampleFrames,
    scanlines: {
      min: minScan === Infinity ? 0 : minScan,
      max: maxScan,
      oddCount,
      firstVisibleLine,
      lastVisibleLine,
      visibleSpan,
    },
    playfield: {
      used: pfEverUsed,
      mode: pfMode,
      midlineRewritesPerFrame: midlinePerFrame,
      distinctLinesChangedPerFrame: avg(pfLinesChangedSum),
      colorChangesPerFrame: avg(pfColorChangesSum),
    },
    sprites: {
      grp0ActiveLines: avg(grp0LinesSum),
      grp1ActiveLines: avg(grp1LinesSum),
      missilesUsed,
      ballUsed,
      resp0PerFrame: resp0Avg,
      resp1PerFrame: resp1Avg,
      multiplexed,
      usesVdel,
      usesNusizMultiCopy,
      sixDigitScoreLikely,
      flickerRatio,
    },
    colors: {
      uniqueBgPerFrame: uniqueBg,
      uniquePfPerFrame: uniquePf,
      uniqueP0PerFrame: avg(uniqueP0Sum),
      uniqueP1PerFrame: avg(uniqueP1Sum),
      bgChangesPerFrame: bgChanges,
    },
    timing: {
      wsyncPerFrame: avg(wsyncSum),
      hmovePerFrame: avg(hmoveSum),
      tiaWritesPerFrame: avg(tiaWritesSum),
      verticalResolution,
    },
    classification: {
      family,
      tags,
      summary,
    },
  };
}

export function formatKernelSummary(k: KernelReport): string {
  const lines: string[] = [];
  lines.push(`Cartographer kernel: ${k.rom.name} (${k.rom.cartridge})`);
  lines.push(`  Family:     ${k.classification.family}`);
  lines.push(`  Tags:       ${k.classification.tags.join(', ')}`);
  lines.push(
    `  Scanlines:  ${k.scanlines.min}-${k.scanlines.max} (${k.scanlines.oddCount} non-262) | ` +
      `visible ${k.scanlines.firstVisibleLine}-${k.scanlines.lastVisibleLine} (${k.scanlines.visibleSpan} lines)`,
  );
  lines.push(
    `  Playfield:  mode=${k.playfield.mode} | midlineRewrites=${k.playfield.midlineRewritesPerFrame}/f | ` +
      `linesChanged=${k.playfield.distinctLinesChangedPerFrame}/f`,
  );
  lines.push(
    `  Sprites:    GRP0=${k.sprites.grp0ActiveLines} lines, GRP1=${k.sprites.grp1ActiveLines} lines | ` +
      `RESP0=${k.sprites.resp0PerFrame}/f, RESP1=${k.sprites.resp1PerFrame}/f | ` +
      `multiplexed=${k.sprites.multiplexed ? 'yes' : 'no'} | 48pxScore=${k.sprites.sixDigitScoreLikely ? 'yes' : 'no'} | ` +
      `flicker=${(k.sprites.flickerRatio * 100).toFixed(2)}%`,
  );
  lines.push(
    `  Colours:    BG=${k.colors.uniqueBgPerFrame}, PF=${k.colors.uniquePfPerFrame}, ` +
      `P0=${k.colors.uniqueP0PerFrame}, P1=${k.colors.uniqueP1PerFrame} unique/frame (BG writes=${k.colors.bgChangesPerFrame}/f)`,
  );
  lines.push(
    `  Timing:     ${k.timing.wsyncPerFrame} WSYNC/f, ${k.timing.hmovePerFrame} HMOVE/f, ${k.timing.tiaWritesPerFrame} TIA writes/f`,
  );
  lines.push(`  Summary:    ${k.classification.summary}`);
  return lines.join('\n');
}
