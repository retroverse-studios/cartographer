// Thin, deterministic wrapper around 6502.ts.
// Every Cartographer tool talks to the emulator through this file alone.
import { FastStateStore, type FastState } from './faststate.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { lookUpAddress } from './hardware.js';
import { DEFAULT_VARIATION, INPUT_BITS, type VariationConfig } from './types.js';

const require = createRequire(import.meta.url);

function unwrap<T>(mod: unknown): T {
  let value = mod as { default?: unknown };
  while (value && typeof value === 'object' && 'default' in value) {
    value = value.default as { default?: unknown };
  }
  return value as unknown as T;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
const BoardCtor: any = unwrap(require('6502.ts/lib/machine/stella/Board'));
const ConfigMod: any = unwrap(require('6502.ts/lib/machine/stella/Config'));
const CartridgeFactoryCtor: any = unwrap(require('6502.ts/lib/machine/stella/cartridge/CartridgeFactory'));
const CartridgeDetectorCtor: any = unwrap(require('6502.ts/lib/machine/stella/cartridge/CartridgeDetector'));
const CartridgeInfoMod: any = unwrap(require('6502.ts/lib/machine/stella/cartridge/CartridgeInfo'));
export const Instruction: any = unwrap(require('6502.ts/lib/machine/cpu/Instruction'));
/* eslint-enable @typescript-eslint/no-explicit-any */

export const NTSC_SCANLINES = 262;
export const CLOCKS_PER_LINE = 228;

/**
 * The 15 pairs of objects the TIA can catch touching. 6502.ts builds its mask
 * with bitwise NOT, so the bits above these are set whether or not anything touched.
 */
const COLLISION_BITS = 0x7fff;

const SOUND_REGISTERS: Record<number, string> = {
  0x15: 'AUDC0',
  0x16: 'AUDC1',
  0x17: 'AUDF0',
  0x18: 'AUDF1',
  0x19: 'AUDV0',
  0x1a: 'AUDV1',
};

export interface TiaWriteEvent {
  line: number;
  hctr: number;
  reg: number;
  value: number;
}

export interface AudioWrite {
  reg: string;
  value: number;
}

export interface FrameResult {
  frame: number;
  scanlines: number;
  /** Scanlines of emulated time this step covered. Equal in any correct emulator, unlike frame counts. */
  linesStepped: number;
  width: number;
  height: number;
  pixels: Uint32Array;
  /** Pairs of objects that touched during this step, even if the game never clears the TIA's latches. */
  collisionMask: number;
  audioActive: boolean;
  audioWrites: AudioWrite[];
  tiaWrites?: TiaWriteEvent[];
  traps: string[];
}

export interface MachineSnapshot {
  seed: number;
  variation: VariationConfig;
  history: number[];
  /**
   * The machine's state itself, for a quick `load()`. Only good on the board
   * it was saved from; anywhere else `load()` replays `history`.
   */
  fast?: { board: object; state: FastState; wrapper: Record<string, unknown> };
}

export interface MachineOptions {
  seed?: number;
  variation?: Partial<VariationConfig>;
  cartridgeType?: string;
  recordTiaWrites?: boolean;
  recordHardwareAccess?: boolean;
  /**
   * End every step exactly at the start of a scanline (used by `verify`, so
   * that RAM is read at the same point in the line as Gopher2600 reads it).
   */
  alignStepsToLineStart?: boolean;
}

const CART_ALIASES: Record<string, string> = {
  '2k': 'vanilla_2k',
  '4k': 'vanilla_4k',
  cv: 'bankswitch_2k_cv',
  f8: 'bankswitch_8k_F8',
  e0: 'bankswitch_8k_E0',
  '3f': 'bankswitch_8k_3F',
  fe: 'bankswitch_8k_FE',
  ua: 'bankswitch_8k_UA',
  dpc: 'bankswitch_8k_DPC',
  fa: 'bankswitch_12k_FA',
  f6: 'bankswitch_16k_F6',
  e7: 'bankswitch_16k_E7',
  fa2: 'bankswitch_FA2',
  f4: 'bankswitch_32k_F4',
  f4sc: 'bankswitch_32k_F4',
  f0: 'bankswitch_64k_F0',
  ef: 'bankswitch_64k_EF',
  '3e': 'bankswitch_3E',
  'dpc+': 'bankswitch_dpc_plus',
  dpc_plus: 'bankswitch_dpc_plus',
  cdf: 'bankswitch_cdf',
};

function has3eBankswitchSignature(rom: Uint8Array): boolean {
  if (rom.length < 8192 || (rom.length & 0x7ff) !== 0) return false;
  // Standard 2600 TIA write registers end at $2C; zero-page stores to $3E/$3F
  // (STA/STX/STY $3E and $3F) are specific to Tigervision 3E bankswitching.
  let writes3e = 0;
  let writes3f = 0;
  for (let i = 0; i < rom.length - 1; i++) {
    const op = rom[i];
    if (op === 0x85 || op === 0x86 || op === 0x84) {
      const target = rom[i + 1];
      if (target === 0x3e) writes3e++;
      else if (target === 0x3f) writes3f++;
    }
  }
  return writes3e >= 1 && writes3f >= 1;
}

/** Resolves a 6502.ts CartridgeType, handling explicit overrides and 3E ROMs up to 256K. */
export function resolveCartridgeType(rom: Uint8Array, override?: string): string {
  if (override) {
    const key = override.trim().toLowerCase();
    const known: string[] = Object.values(CartridgeInfoMod.CartridgeType);
    const type = CART_ALIASES[key] ?? known.find((t) => t.toLowerCase() === key);
    if (!type) {
      throw new Error(`Unknown cartridge type "${override}". Use one of ${Object.keys(CART_ALIASES).map((k) => k.toUpperCase()).join(', ')}.`);
    }
    return type;
  }
  // 6502.ts's built-in detector misses 3E ROMs that lack `STA $3E; LDA #$00`,
  // and rejects >64K 3E images or misclassifies 64K 3E as F0.
  if (rom.length > 65536 && (rom.length & 0x7ff) === 0) {
    return CartridgeInfoMod.CartridgeType.bankswitch_3E;
  }
  if (has3eBankswitchSignature(rom)) {
    return CartridgeInfoMod.CartridgeType.bankswitch_3E;
  }
  try {
    return new CartridgeDetectorCtor().detectCartridgeType(rom);
  } catch {
    return CartridgeInfoMod.CartridgeType.unknown;
  }
}

export function sha256Hex(data: Uint8Array): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function describeCartridge(rom: Uint8Array, override?: string): string {
  try {
    const type = resolveCartridgeType(rom, override);
    return CartridgeInfoMod.describeCartridgeType(type);
  } catch {
    return 'unknown';
  }
}

export function fnv1aHex(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export interface ScreenStats {
  pixelDiff: number;
  flickerRatio: number;
  litFraction: number;
  lumaContrast: number;
  screenHash: string;
}

/** Computes visual craft and change stats from 0xAABBGGRR frame buffers. */
export function computeScreenStats(
  curr: Uint32Array,
  width: number,
  height: number,
  prev?: Uint32Array | null,
  prev2?: Uint32Array | null,
): ScreenStats {
  const n = curr.length;
  let pixelDiff = 0;
  let flickerPixels = 0;

  // Compute luma histogram (16 bins) to estimate dominant background and foreground contrast.
  const bins = new Uint32Array(16);
  const lumas = new Uint8Array(n);

  for (let i = 0; i < n; i++) {
    const p = curr[i];
    const r = p & 0xff;
    const g = (p >>> 8) & 0xff;
    const b = (p >>> 16) & 0xff;
    // Rec. 601 approximate luma 0..255
    const y = (r * 77 + g * 150 + b * 29) >>> 8;
    lumas[i] = y;
    bins[y >>> 4]++;

    if (prev && p !== prev[i]) {
      pixelDiff++;
      if (prev2 && p === prev2[i]) {
        flickerPixels++;
      }
    }
  }

  // Dominant bin = background luma.
  let bgBin = 0;
  let bgCount = 0;
  for (let b = 0; b < 16; b++) {
    if (bins[b] > bgCount) {
      bgCount = bins[b];
      bgBin = b;
    }
  }
  const bgLuma = bgBin * 16 + 8;

  let lit = 0;
  let fgDeltaSum = 0;
  let fgCount = 0;
  for (let i = 0; i < n; i++) {
    const delta = Math.abs(lumas[i] - bgLuma);
    if (delta >= 24) {
      lit++;
      fgDeltaSum += delta;
      fgCount++;
    }
  }

  const litFraction = n > 0 ? lit / n : 0;
  const lumaContrast = fgCount > 0 ? Math.min(1, fgDeltaSum / fgCount / 255) : 0;
  const flickerRatio = n > 0 ? flickerPixels / n : 0;

  // Coarse 16x12 downsampled luma digest for screen hashing / visual cells.
  const cols = 16;
  const rows = 12;
  const cellBytes = new Uint8Array(cols * rows);
  for (let ry = 0; ry < rows; ry++) {
    const y0 = Math.floor((ry * height) / rows);
    const y1 = Math.max(y0 + 1, Math.floor(((ry + 1) * height) / rows));
    for (let rx = 0; rx < cols; rx++) {
      const x0 = Math.floor((rx * width) / cols);
      const x1 = Math.max(x0 + 1, Math.floor(((rx + 1) * width) / cols));
      let sum = 0;
      let cnt = 0;
      for (let y = y0; y < y1; y++) {
        const rowOff = y * width;
        for (let x = x0; x < x1; x++) {
          sum += lumas[rowOff + x];
          cnt++;
        }
      }
      // Quantize to 8 luma levels to ignore subtle NTSC jitter.
      cellBytes[ry * cols + rx] = cnt > 0 ? Math.floor(sum / cnt / 32) : 0;
    }
  }

  return {
    pixelDiff,
    flickerRatio,
    litFraction,
    lumaContrast,
    screenHash: fnv1aHex(cellBytes),
  };
}

/** Parses a DASM .sym file into symbol -> 0xXXXX map. */
export function parseSymFile(symPath: string): Record<string, string> {
  const out: Record<string, string> = {};
  const text = fs.readFileSync(symPath, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';') || line.startsWith('-')) continue;
    const parts = line.split(/\s+/);
    if (parts.length >= 2 && /^[0-9a-fA-F]{1,4}$/.test(parts[1])) {
      const val = parseInt(parts[1], 16);
      // Keep zero-page RAM ($80-$FF) and Superchip RAM ($F000-$F0FF) or small addresses
      out[parts[0]] = '0x' + val.toString(16).toUpperCase().padStart(2, '0');
    }
  }
  return out;
}

/** The wrapper's own counters that a fast save has to keep. Per-step lists are rebuilt by every step. */
const WRAPPER_FIELDS = [
  'frameCount',
  'lineNow',
  'lineAtLastFrame',
  'lastScanlines',
  'vsyncHigh',
  'lineAtLastVsync',
  'lastVsyncScanlines',
  'sawVsyncSpan',
  'audv0',
  'audv1',
] as const;

export class AtariMachine {
  readonly rom: Uint8Array;
  private seed: number;
  private variation: VariationConfig;
  private cartridgeTypeOverride?: string;
  private recordTiaWrites: boolean;
  private recordHardwareAccess: boolean;
  private alignStepsToLineStart: boolean;

  /* eslint-disable @typescript-eslint/no-explicit-any */
  private board: any = null;
  private cartridge: any = null;
  private bus: any = null;
  private tia: any = null;
  private pia: any = null;
  /* eslint-enable @typescript-eslint/no-explicit-any */

  private observedReads = new Set<string>();
  private observedWrites = new Set<string>();
  /** For each TIA register read, the frames it was read on. Replays after load() land on the same frame numbers. */
  private observedReadFrames = new Map<string, Set<number>>();

  private width = 160;
  private height = 210;
  private lastBuffer: Uint32Array | null = null;
  private frameCount = 0;
  private lineNow = 0;
  private lineAtLastFrame = 0;
  private lastScanlines = NTSC_SCANLINES;
  private vsyncHigh = false;
  private lineAtLastVsync = -1;
  private lastVsyncScanlines = NTSC_SCANLINES;
  private sawVsyncSpan = false;

  private audv0 = 0;
  private audv1 = 0;
  private frameAudioActive = false;
  private frameAudioWrites: AudioWrite[] = [];
  private frameCollisionMask = 0;
  /** Collisions latched before this step began. Kept apart during a step so that new ones can be told from old. */
  private heldCollisions = 0;
  private frameTiaWrites: TiaWriteEvent[] = [];
  private frameTraps: string[] = [];

  private history: number[] = [];
  private fastStore: FastStateStore | null = null;
  private pictureBuffers = new WeakSet<object>();

  private constructor(rom: Uint8Array, options: MachineOptions = {}) {
    this.rom = new Uint8Array(rom);
    this.seed = options.seed ?? 1;
    this.variation = { ...DEFAULT_VARIATION, ...(options.variation ?? {}) };
    this.cartridgeTypeOverride = options.cartridgeType;
    this.recordTiaWrites = options.recordTiaWrites ?? false;
    this.recordHardwareAccess = options.recordHardwareAccess ?? false;
    this.alignStepsToLineStart = options.alignStepsToLineStart ?? false;
  }

  static async create(rom: Uint8Array, options: MachineOptions = {}): Promise<AtariMachine> {
    const m = new AtariMachine(rom, options);
    await m.reset();
    return m;
  }

  setRecordTiaWrites(enabled: boolean): void {
    this.recordTiaWrites = enabled;
  }

  getObservedHardware(): { reads: Set<string>; writes: Set<string>; readFrames: Map<string, number> } {
    const readFrames = new Map<string, number>();
    for (const [name, frames] of this.observedReadFrames) readFrames.set(name, frames.size);
    return { reads: new Set(this.observedReads), writes: new Set(this.observedWrites), readFrames };
  }

  getVariation(): VariationConfig {
    return { ...this.variation };
  }

  getFrameCount(): number {
    return this.frameCount;
  }

  getDimensions(): { width: number; height: number } {
    return { width: this.width, height: this.height };
  }

  async reset(variation?: Partial<VariationConfig>, seed?: number): Promise<void> {
    if (variation) this.variation = { ...this.variation, ...variation };
    if (seed !== undefined) this.seed = seed;

    const cartType = resolveCartridgeType(this.rom, this.cartridgeTypeOverride);
    const cartridge = await new CartridgeFactoryCtor().createCartridge(this.rom, cartType);
    const config = ConfigMod.create({
      tvMode: 0,
      enableAudio: false,
      randomSeed: this.seed,
    });
    const board = new BoardCtor(config, cartridge);
    const video = board.getVideoOutput();
    this.width = video.getWidth();
    this.height = video.getHeight();
    this.lastBuffer = null;

    video.setSurfaceFactory(() => {
      const pixels = new Uint32Array(this.width * this.height);
      this.pictureBuffers.add(pixels);
      const surface = {
        getWidth: () => this.width,
        getHeight: () => this.height,
        getBuffer: () => pixels,
        getByteOrder: () => 0,
        fill: (v: number) => {
          pixels.fill(v);
          return surface;
        },
      };
      return surface;
    });

    this.board = board;
    this.fastStore = null;
    this.cartridge = cartridge;
    this.bus = board.getBus();
    this.tia = board._tia;
    this.pia = board._pia;

    this.frameCount = 0;
    this.lineNow = 0;
    this.lineAtLastFrame = 0;
    this.lastScanlines = NTSC_SCANLINES;
    this.vsyncHigh = false;
    this.lineAtLastVsync = -1;
    this.lastVsyncScanlines = NTSC_SCANLINES;
    this.sawVsyncSpan = false;
    this.audv0 = 0;
    this.audv1 = 0;
    this.frameAudioActive = false;
    this.frameAudioWrites = [];
    this.frameCollisionMask = 0;
    this.frameTiaWrites = [];
    this.frameTraps = [];
    this.history = [];

    video.newFrame.addHandler((surface: { getBuffer: () => Uint32Array }) => {
      this.frameCount++;
      this.lastScanlines = this.lineNow - this.lineAtLastFrame;
      this.lineAtLastFrame = this.lineNow;
      this.lastBuffer = surface.getBuffer();
    });

    board.trap.addHandler((payload: { reason: number; message?: string }) => {
      this.frameTraps.push(payload.message ? `trap(${payload.reason}): ${payload.message}` : `trap(${payload.reason})`);
    });

    // Intercept TIA writes to track true VSYNC-to-VSYNC scanlines, audio, pre-CXCLR collisions,
    // and optional per-scanline kernel traces.
    const origWrite = this.tia.write.bind(this.tia);
    this.tia.write = (address: number, value: number) => {
      const reg = address & 0x3f;
      if (reg === 0x00) {
        const high = (value & 0x02) !== 0;
        if (high && !this.vsyncHigh) {
          if (this.lineAtLastVsync >= 0) {
            this.lastVsyncScanlines = this.lineNow - this.lineAtLastVsync;
            this.sawVsyncSpan = true;
          }
          this.lineAtLastVsync = this.lineNow;
        }
        this.vsyncHigh = high;
      }
      if (this.recordHardwareAccess) {
        const info = lookUpAddress(reg, true);
        if (info.where === 'tia' && !info.name.startsWith('$')) this.observedWrites.add(info.name);
      }
      if (reg === 0x2c) {
        // Capture collision latches right before CXCLR wipes them.
        this.heldCollisions = 0;
        this.frameCollisionMask |= this.tia._collisionMask & COLLISION_BITS;
      }
      const soundName = SOUND_REGISTERS[reg];
      if (soundName) {
        const masked = value & (soundName.startsWith('AUDF') ? 0x1f : 0x0f);
        this.frameAudioWrites.push({ reg: soundName, value: masked });
        if (soundName === 'AUDV0') this.audv0 = masked;
        if (soundName === 'AUDV1') this.audv1 = masked;
        if (this.audv0 > 0 || this.audv1 > 0) this.frameAudioActive = true;
      }
      if (this.recordTiaWrites) {
        const lineInFrame = this.lineNow - this.lineAtLastFrame;
        const hctr = typeof this.tia._hctr === 'number' ? this.tia._hctr : 0;
        this.frameTiaWrites.push({ line: lineInFrame, hctr, reg, value: value & 0xff });
      }
      origWrite(address, value);
    };

    // The game must still see collisions latched before this step.
    const plainRead = this.tia.read.bind(this.tia);
    this.tia.read = (address: number) => {
      if (this.heldCollisions === 0 || (address & 0x0f) > 7) return plainRead(address);
      const fresh = this.tia._collisionMask;
      this.tia._collisionMask = fresh | this.heldCollisions;
      const value = plainRead(address);
      this.tia._collisionMask = fresh;
      return value;
    };

    if (this.recordHardwareAccess) {
      const origTiaRead = this.tia.read.bind(this.tia);
      this.tia.read = (address: number) => {
        const info = lookUpAddress(address & 0x0f, false);
        if (info.where === 'tia' && !info.name.startsWith('$')) {
          this.observedReads.add(info.name);
          let frames = this.observedReadFrames.get(info.name);
          if (!frames) this.observedReadFrames.set(info.name, (frames = new Set()));
          frames.add(this.frameCount);
        }
        return origTiaRead(address);
      };
      const origPiaRead = this.pia.read.bind(this.pia);
      this.pia.read = (address: number) => {
        if (address & 0x0200) {
          const info = lookUpAddress(address, false);
          if (info.where === 'riot' && !info.name.startsWith('$')) this.observedReads.add(info.name);
        }
        return origPiaRead(address);
      };
      const origPiaWrite = this.pia.write.bind(this.pia);
      this.pia.write = (address: number, value: number) => {
        if (address & 0x0200) {
          const info = lookUpAddress(address, true);
          if (info.where === 'riot' && !info.name.startsWith('$')) this.observedWrites.add(info.name);
        }
        origPiaWrite(address, value);
      };
    }

    board.boot();
    this.applyStaticSwitches();
  }

  private applyStaticSwitches(): void {
    const panel = this.board.getControlPanel();
    // In 6502.ts Pia.js: read()===true pulls the SWCHB bit to 0.
    // On real 2600 hardware: bit 3 (0=B&W, 1=Color); bits 6/7 (0=Beginner/B, 1=Expert/A).
    panel.getColorSwitch().toggle(this.variation.bw);
    panel.getDifficultySwitchP0().toggle(this.variation.diffLeft === 'B');
    panel.getDifficultySwitchP1().toggle(this.variation.diffRight === 'B');
  }

  private applyInputMask(mask: number): void {
    const j0 = this.board.getJoystick0();
    j0.getLeft().toggle((mask & INPUT_BITS.left) !== 0);
    j0.getRight().toggle((mask & INPUT_BITS.right) !== 0);
    j0.getUp().toggle((mask & INPUT_BITS.up) !== 0);
    j0.getDown().toggle((mask & INPUT_BITS.down) !== 0);
    j0.getFire().toggle((mask & INPUT_BITS.fire) !== 0);

    const panel = this.board.getControlPanel();
    panel.getResetButton().toggle((mask & INPUT_BITS.reset) !== 0);
    panel.getSelectSwitch().toggle((mask & INPUT_BITS.select) !== 0);

    const j1 = this.board.getJoystick1();
    j1.getLeft().toggle((mask & INPUT_BITS.p1_left) !== 0);
    j1.getRight().toggle((mask & INPUT_BITS.p1_right) !== 0);
    j1.getUp().toggle((mask & INPUT_BITS.p1_up) !== 0);
    j1.getDown().toggle((mask & INPUT_BITS.p1_down) !== 0);
    j1.getFire().toggle((mask & INPUT_BITS.p1_fire) !== 0);
  }

  /** Steps exactly one TV frame with the given input bitmask. */
  step(mask = 0, clonePixels = false): FrameResult {
    this.history.push(mask);
    this.applyInputMask(mask);

    this.frameAudioWrites = [];
    this.frameAudioActive = this.audv0 > 0 || this.audv1 > 0;
    this.frameCollisionMask = 0;
    this.frameTiaWrites = [];
    this.frameTraps = [];
    this.heldCollisions = this.tia._collisionMask;
    this.tia._collisionMask = 0;

    const target = this.frameCount + 1;
    const maxLines = NTSC_SCANLINES * 4;
    let stepped = 0;
    while (this.frameCount < target && stepped < maxLines) {
      this.board.tick(CLOCKS_PER_LINE);
      this.lineNow++;
      stepped++;
    }
    if (this.alignStepsToLineStart && typeof this.tia._hctr === 'number') {
      // Run on, one colour clock at a time, to the start of the next scanline.
      let extra = 0;
      while (this.tia._hctr !== 0 && extra < CLOCKS_PER_LINE) {
        this.board.tick(1);
        extra++;
      }
      if (extra > CLOCKS_PER_LINE / 2) {
        this.lineNow++;
        stepped++;
      }
    }

    this.frameCollisionMask |= this.tia._collisionMask & COLLISION_BITS;
    this.tia._collisionMask |= this.heldCollisions;
    this.heldCollisions = 0;

    const pixels = this.lastBuffer
      ? clonePixels
        ? new Uint32Array(this.lastBuffer)
        : this.lastBuffer
      : new Uint32Array(this.width * this.height);

    return {
      frame: this.frameCount,
      scanlines: this.frameCount >= target ? (this.sawVsyncSpan ? this.lastVsyncScanlines : this.lastScanlines) : stepped,
      linesStepped: stepped,
      width: this.width,
      height: this.height,
      pixels,
      collisionMask: this.frameCollisionMask,
      audioActive: this.frameAudioActive,
      audioWrites: this.frameAudioWrites,
      tiaWrites: this.recordTiaWrites ? this.frameTiaWrites : undefined,
      traps: this.frameTraps,
    };
  }

  /** Reads the 128 bytes of RIOT RAM ($80-$FF), plus 128 bytes of Superchip RAM if active. */
  ram(): Uint8Array {
    const hasSC = Boolean(this.cartridge && this.cartridge._hasSC && this.cartridge._ram);
    const out = new Uint8Array(hasSC ? 256 : 128);
    for (let i = 0; i < 128; i++) {
      out[i] = this.bus.peek(0x80 + i) & 0xff;
    }
    if (hasSC) {
      const sc: Uint8Array = this.cartridge._ram;
      for (let i = 0; i < 128; i++) {
        out[128 + i] = sc[i] & 0xff;
      }
    }
    return out;
  }

  /**
   * Saves the current machine state. With `fast`, the state itself is kept as
   * well as the inputs, so loading it back on the same board takes about a
   * millisecond however far into the game it is. RAM is exact at once. The
   * half-drawn picture is left out to save memory, so the first picture after
   * the load can hold old lines and the second is exact. Set `keepPicture` when
   * that first picture matters.
   */
  save(fast = false, keepPicture = false): MachineSnapshot {
    const snap: MachineSnapshot = {
      seed: this.seed,
      variation: { ...this.variation },
      history: this.history.slice(),
    };
    if (fast) {
      this.fastStore ??= new FastStateStore(this.board, (o) => this.pictureBuffers.has(o));
      const self = this as unknown as Record<string, unknown>;
      const wrapper: Record<string, unknown> = {};
      for (const k of WRAPPER_FIELDS) wrapper[k] = self[k];
      snap.fast = { board: this.board, state: this.fastStore.save(keepPicture), wrapper };
    }
    return snap;
  }

  /** Restores the exact machine state from a snapshot. */
  async load(snapshot: MachineSnapshot): Promise<void> {
    if (snapshot.fast && snapshot.fast.board === this.board && this.fastStore) {
      this.fastStore.restore(snapshot.fast.state);
      Object.assign(this, snapshot.fast.wrapper);
      this.history = snapshot.history.slice();
      return;
    }
    const wasRecording = this.recordTiaWrites;
    this.recordTiaWrites = false;
    await this.reset(snapshot.variation, snapshot.seed);
    for (let i = 0; i < snapshot.history.length; i++) {
      this.step(snapshot.history[i], false);
    }
    this.recordTiaWrites = wasRecording;
  }
}
