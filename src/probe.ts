// Cartographer `probe`: inspects a 2600 ROM statically and dynamically
// to produce a draft description.json (hardware, start trigger, variations,
// active controls, responsiveness latency and candidate RAM roles).
import fs from 'node:fs';
import path from 'node:path';
import { analyzeStatic } from './disasm.js';
import { findTool, shortCartridgeName, stellaRomInfo } from './external.js';
import { hex } from './hardware.js';
import {
  AtariMachine,
  computeScreenStats,
  describeCartridge,
  fnv1aHex,
  parseSymFile,
  resolveCartridgeType,
  sha256Hex,
  type FrameResult,
  type MachineSnapshot,
} from './machine.js';
import {
  DESCRIPTION_SCHEMA,
  INPUT_BITS,
  PLAYER0_INPUTS,
  PLAYER1_INPUTS,
  type ActionInfo,
  type CrossCheck,
  type GameDescription,
  type InputName,
  type RamCandidate,
  type VariationMode,
} from './types.js';

export interface ProbeOptions {
  romPath: string;
  symPath?: string;
  cartridgeType?: string;
  /** Paths to the optional outside programs. Left out, they are looked for (see external.ts). */
  gopher2600Path?: string;
  stellaPath?: string;
  warmupFrames?: number;
  maxSelectProbes?: number;
  controlProbeFrames?: number;
}

/** A game that is slow to begin is given this long to answer the joystick, checked every so often. */
const MAX_START_WAIT = 900;
const START_WAIT_STEP = 30;

function countDiffPixels(a: Uint32Array, b: Uint32Array): number {
  const n = Math.min(a.length, b.length);
  let diff = 0;
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) diff++;
  }
  return diff;
}

function countDiffBytes(a: Uint8Array, b: Uint8Array, ignoreMask?: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  let diff = 0;
  for (let i = 0; i < n; i++) {
    if (ignoreMask && ignoreMask[i]) continue;
    if (a[i] !== b[i]) diff++;
  }
  return diff;
}

function maskedRamHash(ram: Uint8Array, ignoreMask: Uint8Array): string {
  const filtered = new Uint8Array(ram.length);
  for (let i = 0; i < ram.length; i++) {
    filtered[i] = ignoreMask[i] ? 0 : ram[i];
  }
  return fnv1aHex(filtered);
}

function signedByteDelta(fromVal: number, toVal: number): number {
  const d = (toVal - fromVal) & 0xff;
  return d > 127 ? d - 256 : d;
}

function ramOffsetToAddr(offset: number): string {
  if (offset < 128) return '0x' + hex(0x80 + offset, 2);
  return '0x' + hex(0xf080 + (offset - 128), 4);
}

function isValidBcd(byte: number): boolean {
  return (byte & 0x0f) <= 9 && ((byte >>> 4) & 0x0f) <= 9;
}

function bcdValue(byte: number): number {
  return ((byte >>> 4) & 0x0f) * 10 + (byte & 0x0f);
}

export async function probeRom(options: ProbeOptions): Promise<GameDescription> {
  const rom = new Uint8Array(fs.readFileSync(options.romPath));
  const romName = path.basename(options.romPath);
  const romSha = sha256Hex(rom);
  const cartridgeType = resolveCartridgeType(rom, options.cartridgeType);
  const cartridge = describeCartridge(rom, cartridgeType);
  const stat = await analyzeStatic(options.romPath, rom, findTool('gopher2600', options.gopher2600Path));

  const symbols = options.symPath ? parseSymFile(options.symPath) : {};
  const addrToSym = new Map<string, string>();
  for (const [symName, addr] of Object.entries(symbols)) {
    const key = addr.toUpperCase();
    if (!addrToSym.has(key)) addrToSym.set(key, symName);
  }

  const reads = [...stat.reads].sort();
  const writes = [...stat.writes].sort();
  const usesPaddles = ['INPT0', 'INPT1', 'INPT2', 'INPT3'].some((r) => stat.reads.has(r));
  const usesSwitches = stat.reads.has('SWCHB');
  const usesCollisions = reads.some((r) => r.startsWith('CX'));
  const soundChannels = ['AUDV0', 'AUDV1'].filter((r) => stat.writes.has(r)).length;

  const controllers: string[] = [];
  if (stat.reads.has('SWCHA') || stat.reads.has('INPT4')) controllers.push('joystick0');
  if (stat.reads.has('INPT5') || (stat.swchaBitsTested & 0x0f) !== 0) controllers.push('joystick1');
  if (usesPaddles) controllers.push('paddles');

  const warmupFrames = options.warmupFrames ?? 60;
  const pressFrames = 6;
  const settleFrames = 18;
  const totalStartWindow = pressFrames + settleFrames;

  const machine = await AtariMachine.create(rom, { seed: 1, cartridgeType, recordHardwareAccess: true });

  // Warm up past console startup and track bytes that tick while idle on the title screen.
  let prevRam = machine.ram();
  const titleIdleChanging = new Uint8Array(256);
  for (let f = 0; f < warmupFrames; f++) {
    machine.step(0, false);
    const curRam = machine.ram();
    if (f > 10) {
      for (let i = 0; i < curRam.length; i++) {
        if (curRam[i] !== prevRam[i]) titleIdleChanging[i] = 1;
      }
    }
    prevRam = curRam;
  }
  // Every picture after a load is compared, the first one too, so the saves keep it.
  const titleSnap = machine.save(true, true);

  // ---- 1. Probe SELECT variations from title screen ----
  // Mask out any scanline that animates during idle title frames (e.g. a walking
  // attract sprite's patrol band) so static variation labels ("LEVEL EASY/NORMAL/HARD",
  // "GAME 01") yield an exact SELECT cycle count.
  const maxSelect = options.maxSelectProbes ?? 24;
  await machine.load(titleSnap);
  const idleRef0 = machine.step(0, true);
  let idleAfter14!: FrameResult;
  const animatedLines = new Uint8Array(idleRef0.height);
  for (let f = 1; f < 30; f++) {
    const fr = machine.step(0, true);
    for (let y = 0; y < fr.height; y++) {
      if (animatedLines[y]) continue;
      const rowOff = y * fr.width;
      for (let x = 0; x < fr.width; x++) {
        if (fr.pixels[rowOff + x] !== idleRef0.pixels[rowOff + x]) {
          animatedLines[y] = 1;
          break;
        }
      }
    }
    if (f === 13) idleAfter14 = fr;
  }

  const staticLineHash = (pixels: Uint32Array, w: number, h: number): string => {
    let hash = 0x811c9dc5;
    for (let y = 0; y < h; y++) {
      if (animatedLines[y]) continue;
      const rowOff = y * w;
      for (let x = 0; x < w; x++) {
        const p = pixels[rowOff + x];
        hash ^= p & 0xff;
        hash = Math.imul(hash, 0x01000193) >>> 0;
        hash ^= (p >>> 8) & 0xff;
        hash = Math.imul(hash, 0x01000193) >>> 0;
        hash ^= (p >>> 16) & 0xff;
        hash = Math.imul(hash, 0x01000193) >>> 0;
      }
    }
    return hash.toString(16).padStart(8, '0');
  };

  const countStaticDiffPixels = (a: Uint32Array, b: Uint32Array, w: number, h: number): number => {
    let diff = 0;
    for (let y = 0; y < h; y++) {
      if (animatedLines[y]) continue;
      const rowOff = y * w;
      for (let x = 0; x < w; x++) {
        if (a[rowOff + x] !== b[rowOff + x]) diff++;
      }
    }
    return diff;
  };

  const idleStaticHash = staticLineHash(idleAfter14.pixels, idleAfter14.width, idleAfter14.height);

  await machine.load(titleSnap);
  let selectChangesScreen = false;
  const selectHashes: string[] = [idleStaticHash];
  let selectCycle: number | null = null;

  for (let tap = 1; tap <= maxSelect; tap++) {
    for (let f = 0; f < 4; f++) machine.step(INPUT_BITS.select, false);
    let lastFrame!: FrameResult;
    for (let f = 0; f < 10; f++) lastFrame = machine.step(0, f === 9);
    const sHash = staticLineHash(lastFrame.pixels, lastFrame.width, lastFrame.height);
    if (tap === 1) {
      const pDiff = countStaticDiffPixels(lastFrame.pixels, idleAfter14.pixels, lastFrame.width, lastFrame.height);
      if (pDiff < 8) {
        selectCycle = 1;
        break;
      }
      selectChangesScreen = true;
    }
    const prevIdx = selectHashes.indexOf(sHash);
    if (prevIdx !== -1) {
      selectCycle = tap - prevIdx;
      break;
    }
    selectHashes.push(sHash);
  }
  const selectCount = !selectChangesScreen ? 1 : (selectCycle ?? selectHashes.length);

  // ---- 2. Probe start trigger (fire, reset, up, right vs idle) ----
  await machine.load(titleSnap);
  let idleEndFrame!: FrameResult;
  for (let f = 0; f < totalStartWindow; f++) {
    idleEndFrame = machine.step(0, f === totalStartWindow - 1);
  }
  const idleEndRam = machine.ram();

  const triggerCandidates: Array<{ name: 'fire' | 'reset' | 'up' | 'right'; mask: number }> = [
    { name: 'fire', mask: INPUT_BITS.fire },
    { name: 'reset', mask: INPUT_BITS.reset },
    { name: 'up', mask: INPUT_BITS.up },
    { name: 'right', mask: INPUT_BITS.right },
  ];

  let bestTrigger: 'fire' | 'reset' | 'up' | 'right' | 'none' = 'none';
  let bestScore = 0;
  let bestEvidence = 'no trigger changed the screen beyond idle';
  let playSnap = titleSnap;
  let pressCount = 1;

  for (const cand of triggerCandidates) {
    await machine.load(titleSnap);
    let endFrame!: FrameResult;
    for (let f = 0; f < totalStartWindow; f++) {
      const m = f < pressFrames ? cand.mask : 0;
      endFrame = machine.step(m, f === totalStartWindow - 1);
    }
    const endRam = machine.ram();
    const pDiff = countDiffPixels(endFrame.pixels, idleEndFrame.pixels);
    const rDiff = countDiffBytes(endRam, idleEndRam, titleIdleChanging);
    const bonus = cand.name === 'fire' || cand.name === 'reset' ? 1.15 : 1.0;
    const score = (pDiff + rDiff * 120) * bonus;
    if ((pDiff >= 40 || rDiff >= 2) && score > bestScore) {
      bestScore = score;
      bestTrigger = cand.name;
      bestEvidence = `${pDiff} pixels and ${rDiff} non-timer RAM bytes changed vs idle`;
      playSnap = machine.save(true, true);
    }
  }

  // Handle multi-step start / timed story cards (e.g. Title -> Story card -> Play):
  // if directional inputs do nothing after 1 press, wait past any anti-skip lockout
  // (up to 55 frames total settle) and press the start trigger again (up to 3 presses).
  let finalSettleFrames = settleFrames;
  if (bestTrigger === 'fire' || bestTrigger === 'reset') {
    for (let step = 1; step < 3; step++) {
      await machine.load(playSnap);
      let refF!: FrameResult;
      for (let f = 0; f < 12; f++) refF = machine.step(0, f === 11);

      let dirMoved = false;
      for (const dir of ['left', 'right', 'up', 'down'] as InputName[]) {
        await machine.load(playSnap);
        let df!: FrameResult;
        for (let f = 0; f < 12; f++) df = machine.step(INPUT_BITS[dir], f === 11);
        if (countDiffPixels(df.pixels, refF.pixels) >= 12) {
          dirMoved = true;
          break;
        }
      }
      if (dirMoved) break;

      // Wait out any story-card input lockout before retrying the start button.
      const extraWait = 55 - settleFrames;
      await machine.load(playSnap);
      for (let f = 0; f < extraWait; f++) machine.step(0, false);
      const afterWaitSnap = machine.save(true, true);

      // First check if simply waiting brought us into active directional play.
      let waitRef!: FrameResult;
      for (let f = 0; f < 12; f++) waitRef = machine.step(0, f === 11);
      for (const dir of ['left', 'right', 'up', 'down'] as InputName[]) {
        await machine.load(afterWaitSnap);
        let df!: FrameResult;
        for (let f = 0; f < 12; f++) df = machine.step(INPUT_BITS[dir], f === 11);
        if (countDiffPixels(df.pixels, waitRef.pixels) >= 12) {
          dirMoved = true;
          playSnap = afterWaitSnap;
          finalSettleFrames = 55;
          break;
        }
      }
      if (dirMoved) break;

      // Otherwise press trigger again after the 55-frame settle and settle 55 frames more.
      const stepWindow = pressFrames + 55;
      await machine.load(afterWaitSnap);
      let nextF!: FrameResult;
      for (let f = 0; f < stepWindow; f++) {
        nextF = machine.step(f < pressFrames ? INPUT_BITS[bestTrigger] : 0, f === stepWindow - 1);
      }
      const nextR = machine.ram();
      const candidateSnap = machine.save(true, true);

      await machine.load(afterWaitSnap);
      let idle2F!: FrameResult;
      for (let f = 0; f < stepWindow; f++) idle2F = machine.step(0, f === stepWindow - 1);
      const idle2R = machine.ram();

      const pDiff2 = countDiffPixels(nextF.pixels, idle2F.pixels);
      const rDiff2 = countDiffBytes(nextR, idle2R, titleIdleChanging);
      if (pDiff2 >= 200 || rDiff2 >= 4) {
        pressCount = step + 1;
        finalSettleFrames = 55;
        playSnap = candidateSnap;
        bestEvidence += `; advanced past intro screen (${pressCount}x ${bestTrigger})`;
      } else {
        break;
      }
    }
  }

  // Some games build their world after the start press and ignore the joystick
  // until it is done. Wait until a direction or fire changes the picture. The
  // comparison is with no input from the same moment, so animation does not count.
  let waitFrames = 0;
  if (bestTrigger !== 'none') {
    const answers = async (from: MachineSnapshot): Promise<boolean> => {
      const pictureAfter = async (mask: number): Promise<Uint32Array> => {
        await machine.load(from);
        let fr!: FrameResult;
        for (let f = 0; f < 12; f++) fr = machine.step(mask, f === 11);
        return fr.pixels;
      };
      const idle = await pictureAfter(0);
      for (const name of PLAYER0_INPUTS) {
        if (countDiffPixels(await pictureAfter(INPUT_BITS[name]), idle) >= 4) return true;
      }
      return false;
    };
    let snap = playSnap;
    let waited = 0;
    let answered = await answers(snap);
    while (!answered && waited < MAX_START_WAIT) {
      await machine.load(snap);
      for (let f = 0; f < START_WAIT_STEP; f++) machine.step(0, false);
      waited += START_WAIT_STEP;
      snap = machine.save(true, true);
      answered = await answers(snap);
    }
    if (!answered) {
      bestEvidence += `; nothing on the joystick changed the picture in the ${MAX_START_WAIT} frames after it`;
    } else if (waited > 0) {
      waitFrames = waited;
      playSnap = snap;
      bestEvidence += `; answered the joystick only after ${waited} more frames`;
    }
  }

  // ---- 3. Probe console switches (difficulty A/B, B&W) ----
  // Compare exact same frame count from boot with identical inputs and seed.
  await machine.load(playSnap);
  const playHistory = playSnap.history;
  const refSwitchFrame = machine.step(0, true);
  const refSwitchRam = machine.ram();

  const probeSwitchEffect = async (
    variation: Partial<{ diffLeft: 'A' | 'B'; diffRight: 'A' | 'B'; bw: boolean }>,
  ): Promise<boolean> => {
    const alt = await AtariMachine.create(rom, { seed: 1, cartridgeType, variation });
    for (let f = 0; f < playHistory.length; f++) alt.step(playHistory[f], false);
    const altFrame = alt.step(0, true);
    const altRam = alt.ram();
    return countDiffPixels(altFrame.pixels, refSwitchFrame.pixels) > 20 || countDiffBytes(altRam, refSwitchRam) > 0;
  };

  const difficultyLeftUsed = (stat.swchbBitsTested & 0x40) !== 0 || (await probeSwitchEffect({ diffLeft: 'A' }));
  const difficultyRightUsed = (stat.swchbBitsTested & 0x80) !== 0 || (await probeSwitchEffect({ diffRight: 'A' }));
  const bwSwitchUsed = (stat.swchbBitsTested & 0x08) !== 0 || (await probeSwitchEffect({ bw: true }));

  // ---- 4. Probe active controls & RAM sensitivity in active play ----
  const controlFrames = options.controlProbeFrames ?? 18;
  await machine.load(playSnap);
  const idlePixelsByFrame: Uint32Array[] = [];
  const idleRamByFrame: Uint8Array[] = [];
  const idleAudioByFrame: string[] = [];
  const ramTickCount = new Uint32Array(256);
  const ramMonoStepCount = new Uint32Array(256);

  let lastIdleRam = machine.ram();
  const ramSize = lastIdleRam.length;

  for (let f = 0; f < controlFrames; f++) {
    const fr = machine.step(0, true);
    const curRam = machine.ram();
    idlePixelsByFrame.push(fr.pixels);
    idleRamByFrame.push(curRam);
    idleAudioByFrame.push(fr.audioWrites.map((w) => `${w.reg}:${w.value}`).join(','));
    for (let i = 0; i < ramSize; i++) {
      if (curRam[i] !== lastIdleRam[i]) {
        ramTickCount[i]++;
        const d = signedByteDelta(lastIdleRam[i], curRam[i]);
        if (Math.abs(d) === 1) ramMonoStepCount[i]++;
      }
    }
    lastIdleRam = curRam;
  }

  const playIdleChanging = new Uint8Array(ramSize);
  for (let i = 0; i < ramSize; i++) {
    if (ramTickCount[i] > 0) playIdleChanging[i] = 1;
  }

  const inputsToTest: InputName[] = [...PLAYER0_INPUTS];
  if (controllers.includes('joystick1')) inputsToTest.push(...PLAYER1_INPUTS);

  const activeInputs: InputName[] = [];
  const actions: Partial<Record<InputName, ActionInfo>> = {};
  // Track per-input RAM deltas for inferring X/Y positions and fire-coupled bytes.
  const deltasByInput = new Map<InputName, Int16Array>();

  for (const inputName of inputsToTest) {
    await machine.load(playSnap);
    const mask = INPUT_BITS[inputName];
    let firstLatency: number | null = null;
    let maxPixelDiff = 0;
    let maxRamDiff = 0;
    let triggersAudio = false;
    let endRam = machine.ram();

    for (let f = 0; f < controlFrames; f++) {
      const fr = machine.step(mask, true);
      const curRam = machine.ram();
      const pDiff = countDiffPixels(fr.pixels, idlePixelsByFrame[f]);
      const rDiff = countDiffBytes(curRam, idleRamByFrame[f], playIdleChanging);
      const audioSig = fr.audioWrites.map((w) => `${w.reg}:${w.value}`).join(',');
      const audioChanged = audioSig !== idleAudioByFrame[f] && fr.audioActive;

      if (pDiff > maxPixelDiff) maxPixelDiff = pDiff;
      if (rDiff > maxRamDiff) maxRamDiff = rDiff;
      if (audioChanged) triggersAudio = true;

      if (firstLatency === null && (pDiff >= 4 || audioChanged)) {
        firstLatency = f + 1;
      }
      if (f === controlFrames - 1) endRam = curRam;
    }

    const deltas = new Int16Array(ramSize);
    const idleEnd = idleRamByFrame[controlFrames - 1];
    for (let i = 0; i < ramSize; i++) {
      deltas[i] = signedByteDelta(idleEnd[i], endRam[i]);
    }
    deltasByInput.set(inputName, deltas);

    const isActive = maxPixelDiff >= 4 || maxRamDiff >= 1 || triggersAudio;
    if (isActive) activeInputs.push(inputName);

    actions[inputName] = {
      input: inputName,
      latencyFrames: firstLatency,
      ramBytesChanged: maxRamDiff,
      pixelDelta: maxPixelDiff,
      triggersAudio,
      verified: isActive,
    };
  }

  // ---- 5. Probe active play for monotonic BCD score candidates ----
  // Most 2600 scores are 2 or 3 BCD (decimal-coded) bytes that stay valid decimal
  // digits (00-99) and only increase during active play, carrying into an adjacent byte.
  await machine.load(playSnap);
  const bcdFrames = 90;
  const bcdBurstMasks = [
    INPUT_BITS.fire,
    INPUT_BITS.right | INPUT_BITS.fire,
    0,
    INPUT_BITS.left | INPUT_BITS.fire,
    INPUT_BITS.up | INPUT_BITS.fire,
    INPUT_BITS.down,
    INPUT_BITS.fire,
    0,
  ];
  const bcdTrace: Uint8Array[] = [machine.ram()];
  for (let f = 0; f < bcdFrames; f++) {
    const mask = bcdBurstMasks[Math.floor(f / 6) % bcdBurstMasks.length];
    machine.step(mask, false);
    bcdTrace.push(machine.ram());
  }

  const bcdScores = new Map<number, { confidence: number; evidence: string }>();
  for (let i = 0; i < ramSize; i++) {
    // Skip bytes that already tick steadily while completely idle (timers/clocks).
    if (ramTickCount[i] >= Math.floor(controlFrames * 0.5)) continue;

    let alwaysValid = true;
    let monotonic = true;
    let increases = 0;
    let carries = 0;
    let carryPartner: number | null = null;

    for (let t = 0; t < bcdTrace.length; t++) {
      const cur = bcdTrace[t][i];
      if (!isValidBcd(cur)) {
        alwaysValid = false;
        break;
      }
      if (t === 0) continue;
      const prev = bcdTrace[t - 1][i];
      if (cur === prev) continue;

      const prevV = bcdValue(prev);
      const curV = bcdValue(cur);
      if (curV > prevV) {
        increases++;
      } else {
        // Check for genuine BCD carry wrap (e.g. 99 -> 00) coupled with adjacent byte +1.
        let carried = false;
        if (prevV >= 80 && curV < 20) {
          for (const neighbor of [i - 1, i + 1]) {
            if (neighbor < 0 || neighbor >= ramSize) continue;
            if (ramTickCount[neighbor] >= Math.floor(controlFrames * 0.5)) continue;
            const nPrev = bcdTrace[t - 1][neighbor];
            const nCur = bcdTrace[t][neighbor];
            if (isValidBcd(nPrev) && isValidBcd(nCur) && bcdValue(nCur) === bcdValue(nPrev) + 1) {
              carried = true;
              carryPartner = neighbor;
              break;
            }
          }
        }
        if (carried) {
          increases++;
          carries++;
        } else {
          monotonic = false;
          break;
        }
      }
    }

    if (alwaysValid && monotonic && increases >= 1) {
      let conf = 0.55;
      if (increases >= 2) conf += 0.15;
      if (carries >= 1) conf += 0.1;
      if (ramTickCount[i] === 0) conf += 0.1;
      if (stat.usesDecimalMode) conf += 0.08;
      conf = Math.min(0.95, Number(conf.toFixed(2)));

      const startHex = hex(bcdTrace[0][i], 2);
      const endHex = hex(bcdTrace[bcdTrace.length - 1][i], 2);
      const parts = [
        `valid BCD across ${bcdFrames}f; increased ${increases}x (${startHex}->${endHex})`,
      ];
      if (carries > 0 && carryPartner !== null) {
        parts.push(`carried into ${ramOffsetToAddr(carryPartner)}`);
      }
      if (ramTickCount[i] === 0) parts.push('constant when idle');
      if (stat.usesDecimalMode) parts.push('ROM uses SED');
      bcdScores.set(i, { confidence: conf, evidence: parts.join('; ') });
    }
  }

  // ---- 6. Infer candidate RAM roles ----
  const candidates: RamCandidate[] = [];
  const leftD = deltasByInput.get('left');
  const rightD = deltasByInput.get('right');
  const upD = deltasByInput.get('up');
  const downD = deltasByInput.get('down');
  const fireD = deltasByInput.get('fire');

  for (let i = 0; i < ramSize; i++) {
    const addr = ramOffsetToAddr(i);
    const sym = addrToSym.get(addr.toUpperCase());

    // Position X: opposite non-zero deltas on left vs right
    if (leftD && rightD && leftD[i] !== 0 && rightD[i] !== 0 && Math.sign(leftD[i]) === -Math.sign(rightD[i])) {
      candidates.push({
        addr,
        offset: i,
        role: 'position_x',
        confidence: 0.85,
        evidence: `left delta ${leftD[i]}, right delta ${rightD[i]}`,
        ...(sym ? { symbol: sym } : {}),
      });
      continue;
    }

    // Position Y: opposite non-zero deltas on up vs down
    if (upD && downD && upD[i] !== 0 && downD[i] !== 0 && Math.sign(upD[i]) === -Math.sign(downD[i])) {
      candidates.push({
        addr,
        offset: i,
        role: 'position_y',
        confidence: 0.85,
        evidence: `up delta ${upD[i]}, down delta ${downD[i]}`,
        ...(sym ? { symbol: sym } : {}),
      });
      continue;
    }

    // Monotonic BCD score candidate (check before generic fire-coupled so score bytes get labeled score_bcd)
    const bcdHit = bcdScores.get(i);
    if (bcdHit) {
      candidates.push({
        addr,
        offset: i,
        role: 'score_bcd',
        confidence: bcdHit.confidence,
        evidence: bcdHit.evidence,
        ...(sym ? { symbol: sym } : {}),
      });
      continue;
    }

    // Timer/counter: ticks steadily during idle
    if (ramTickCount[i] >= Math.floor(controlFrames * 0.5)) {
      const isMono = ramMonoStepCount[i] >= Math.floor(ramTickCount[i] * 0.7);
      candidates.push({
        addr,
        offset: i,
        role: isMono ? 'timer' : 'counter',
        confidence: isMono ? 0.85 : 0.6,
        evidence: `changed on ${ramTickCount[i]}/${controlFrames} idle frames`,
        ...(sym ? { symbol: sym } : {}),
      });
      continue;
    }

    // Fire-coupled byte (e.g. shot active/timer/action flag)
    if (fireD && fireD[i] !== 0 && (!leftD || leftD[i] === 0) && (!rightD || rightD[i] === 0)) {
      candidates.push({
        addr,
        offset: i,
        role: 'input_coupled',
        confidence: 0.65,
        evidence: `changed by ${fireD[i]} when fire was held`,
        ...(sym ? { symbol: sym } : {}),
      });
    }
  }

  candidates.sort((a, b) => b.confidence - a.confidence || a.offset - b.offset);

  const modes: VariationMode[] = Array.from({ length: selectCount }, (_, idx) => ({
    id: idx + 1,
    selectPresses: idx,
    source: 'probe',
  }));

  // Merge dynamic hardware accesses observed during execution with static disassembly.
  const dynHw = machine.getObservedHardware();
  const allReadsSet = new Set<string>([...reads, ...dynHw.reads]);
  const allWritesSet = new Set<string>([...writes, ...dynHw.writes]);
  const mergedWrites = [...allWritesSet].sort();
  // A paddle game reads its paddle on every frame. One stray bus read on a few
  // frames is not a paddle, so a run-time read only counts if it keeps happening.
  const PADDLE_REGS = ['INPT0', 'INPT1', 'INPT2', 'INPT3'];
  // The run-time hook sees every bus read, including ones the CPU makes as a
  // side effect, so it cannot prove paddle use on its own. The listed code must
  // show a plain paddle read. A steady run-time read with no such code is
  // reported as a note for a person to judge.
  const hardwareNotes: string[] = [];
  const mergedUsesPaddles = PADDLE_REGS.some((r) => stat.reads.has(r));
  if (!mergedUsesPaddles) {
    for (const r of PADDLE_REGS) {
      const frames = dynHw.readFrames.get(r) ?? 0;
      if (frames >= 30) {
        hardwareNotes.push(
          `${r} was read on ${frames} frames while running, but no paddle read was found in the listed code, ` +
            'so this is not marked as a paddle game.',
        );
      } else {
        allReadsSet.delete(r);
      }
    }
  }
  const mergedReads = [...allReadsSet].sort();
  const mergedUsesSwitches = allReadsSet.has('SWCHB');
  const mergedUsesCollisions = mergedReads.some((r) => r.startsWith('CX'));
  const mergedSoundChannels = ['AUDV0', 'AUDV1'].filter((r) => allWritesSet.has(r)).length;
  const mergedControllers: string[] = [];
  if (allReadsSet.has('SWCHA') || allReadsSet.has('INPT4') || activeInputs.some((i) => PLAYER0_INPUTS.includes(i))) {
    mergedControllers.push('joystick0');
  }
  if (allReadsSet.has('INPT5') || (stat.swchaBitsTested & 0x0f) !== 0) mergedControllers.push('joystick1');
  if (mergedUsesPaddles) mergedControllers.push('paddles');

  const port0: 'joystick' | 'paddle' | 'none' = mergedUsesPaddles
    ? 'paddle'
    : mergedControllers.includes('joystick0')
      ? 'joystick'
      : 'none';
  const port1: 'joystick' | 'paddle' | 'none' = mergedUsesPaddles
    ? 'paddle'
    : mergedControllers.includes('joystick1')
      ? 'joystick'
      : 'none';

  // Second opinion on the cartridge type from Stella, when Stella is installed.
  const crossChecks: CrossCheck[] = [];
  const skipped: string[] = [];
  if (stat.source === 'none' && stat.note) skipped.push(stat.note);
  const stella = findTool('stella', options.stellaPath);
  if (!stella.path) {
    skipped.push(`Cartridge-type check skipped: Stella not found. To turn it on: ${stella.howToEnable}.`);
  } else {
    const info = await stellaRomInfo(stella.path, options.romPath);
    if (!info) {
      skipped.push('Cartridge-type check skipped: Stella gave no bankswitch type for this ROM.');
    } else {
      const ours = shortCartridgeName(cartridgeType, ramSize);
      crossChecks.push({
        tool: 'stella',
        field: 'cartridge',
        ours,
        theirs: info.bankswitch,
        status: ours === info.bankswitch ? 'matched' : 'mismatch',
      });
    }
  }

  return {
    schema: DESCRIPTION_SCHEMA,
    rom: {
      name: romName,
      path: path.resolve(options.romPath),
      sha256: romSha,
      size: rom.length,
      cartridge,
      cartridgeType,
      banks: Math.max(1, Math.round(rom.length / 4096)),
      ...(options.symPath ? { symFile: path.resolve(options.symPath) } : {}),
      ...(crossChecks.length > 0 ? { crossChecks } : {}),
    },
    hardware: {
      reads: mergedReads,
      writes: mergedWrites,
      controllers: mergedControllers,
      usesCollisions: mergedUsesCollisions,
      usesPaddles: mergedUsesPaddles,
      usesSwitches: mergedUsesSwitches,
      usesDecimalMode: stat.usesDecimalMode,
      soundChannels: mergedSoundChannels,
      instructions: stat.instructions,
      dataBytes: stat.dataBytes,
      unusedBytes: stat.unusedBytes,
      subroutines: stat.subroutines,
      staticSource: stat.source,
      ...(stat.note ? { staticNote: stat.note } : {}),
      ...(hardwareNotes.length > 0 ? { notes: hardwareNotes } : {}),
    },
    ...(skipped.length > 0 ? { skipped } : {}),
    start: {
      trigger: bestTrigger,
      ...(pressCount > 1 ? { pressCount } : {}),
      warmupFrames,
      pressFrames,
      settleFrames: finalSettleFrames,
      ...(waitFrames > 0 ? { waitFrames } : {}),
      confirmed: bestTrigger !== 'none',
      evidence: bestEvidence,
    },
    controls: {
      port0,
      port1,
      activeInputs,
      actions,
    },
    variations: {
      selectCount,
      difficultyLeftUsed,
      difficultyRightUsed,
      bwSwitchUsed,
      modes,
    },
    memory: {
      ramSize,
      symbols,
      candidates: candidates.slice(0, 24),
    },
  };
}

export function formatProbeSummary(desc: GameDescription): string {
  const lines: string[] = [];
  lines.push(`Cartographer probe: ${desc.rom.name}`);
  lines.push(`  Cartridge:    ${desc.rom.cartridge} (${desc.rom.size} bytes, ${desc.rom.banks} bank${desc.rom.banks === 1 ? '' : 's'})`);
  for (const c of desc.rom.crossChecks ?? []) {
    lines.push(
      c.status === 'matched'
        ? `  Check:        ${c.tool} agrees on ${c.field} (${c.theirs})`
        : `  Check:        MISMATCH on ${c.field}: Cartographer says ${c.ours}, ${c.tool} says ${c.theirs}`,
    );
  }
  if (desc.hardware.staticSource === 'none') {
    lines.push('  Static code:  not analysed');
  } else {
    lines.push(
      `  Static code:  ${desc.hardware.instructions} instructions, ${desc.hardware.subroutines} subroutines, ` +
        `${desc.hardware.dataBytes} other bytes, ${desc.hardware.unusedBytes} padding bytes (from Gopher2600)`,
    );
    if (desc.hardware.staticNote) lines.push(`                ${desc.hardware.staticNote}`);
  }
  for (const n of desc.hardware.notes ?? []) lines.push(`  Note:         ${n}`);
  for (const s of desc.skipped ?? []) lines.push(`  Skipped:      ${s}`);
  lines.push(
    `  Hardware:     controllers=${desc.hardware.controllers.join(',') || 'none'} | ` +
      `sound=${desc.hardware.soundChannels}ch | collisions=${desc.hardware.usesCollisions ? 'yes' : 'no'} | switches=${desc.hardware.usesSwitches ? 'yes' : 'no'}`,
  );
  lines.push(
    `  Start:        trigger=${desc.start.trigger} (${desc.start.confirmed ? 'confirmed' : 'unconfirmed'}: ${desc.start.evidence ?? ''})`,
  );
  lines.push(
    `  Variations:   selectCount=${desc.variations.selectCount} | ` +
      `diffL=${desc.variations.difficultyLeftUsed ? 'yes' : 'no'} | diffR=${desc.variations.difficultyRightUsed ? 'yes' : 'no'} | bw=${desc.variations.bwSwitchUsed ? 'yes' : 'no'}`,
  );
  lines.push(`  Active inputs (${desc.controls.activeInputs.length}): ${desc.controls.activeInputs.join(', ') || 'none detected'}`);
  for (const input of desc.controls.activeInputs) {
    const info = desc.controls.actions[input];
    if (!info) continue;
    const lat = info.latencyFrames !== null && info.latencyFrames !== undefined ? `${info.latencyFrames}f` : 'n/a';
    lines.push(
      `    - ${input.padEnd(8)} latency=${lat.padEnd(4)} pixelDiff=${String(info.pixelDelta ?? 0).padEnd(6)} ramDiff=${info.ramBytesChanged ?? 0}${info.triggersAudio ? ' +audio' : ''}`,
    );
  }
  if (desc.memory.candidates.length > 0) {
    lines.push(`  Candidate RAM bytes (${desc.memory.candidates.length}):`);
    for (const c of desc.memory.candidates.slice(0, 10)) {
      const symLabel = c.symbol ? ` (${c.symbol})` : '';
      lines.push(`    - ${c.addr}${symLabel}: ${c.role} [${Math.round(c.confidence * 100)}%] (${c.evidence})`);
    }
  }
  return lines.join('\n');
}
