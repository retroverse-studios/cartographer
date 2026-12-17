// Browser-side deterministic 6502.ts runner + frame-exact human-play recorder.
// Uses the exact same Board, randomSeed=1, 3E cartridge resolution, SWCHB
// polarity, and INPUT_BITS encoding as Cartographer's Node CLI so exported
// human traces replay bit-for-bit identically in `cartographer play --player script`.
import * as BoardMod from '6502.ts/lib/machine/stella/Board';
import * as ConfigMod from '6502.ts/lib/machine/stella/Config';
import * as DetectorMod from '6502.ts/lib/machine/stella/cartridge/CartridgeDetector';
import * as FactoryMod from '6502.ts/lib/machine/stella/cartridge/CartridgeFactory';
import * as InfoMod from '6502.ts/lib/machine/stella/cartridge/CartridgeInfo';

function unwrap<T>(mod: unknown): T {
  let v = mod as { default?: unknown };
  while (v && typeof v === 'object' && 'default' in v) v = v.default as { default?: unknown };
  return v as unknown as T;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
const BoardCtor: any = unwrap(BoardMod);
const Config: any = unwrap(ConfigMod);
const CartridgeFactory: any = unwrap(FactoryMod);
const CartridgeDetector: any = unwrap(DetectorMod);
const CartridgeInfo: any = unwrap(InfoMod);
/* eslint-enable @typescript-eslint/no-explicit-any */

export const INPUT_BITS = {
  left: 1 << 0,
  right: 1 << 1,
  up: 1 << 2,
  down: 1 << 3,
  fire: 1 << 4,
  reset: 1 << 5,
  select: 1 << 6,
  p1_left: 1 << 7,
  p1_right: 1 << 8,
  p1_up: 1 << 9,
  p1_down: 1 << 10,
  p1_fire: 1 << 11,
};

const CLOCKS_PER_LINE = 228;
const NTSC_SCANLINES = 262;

function has3eSignature(rom: Uint8Array): boolean {
  if (rom.length < 8192 || (rom.length & 0x7ff) !== 0) return false;
  let w3e = 0;
  let w3f = 0;
  for (let i = 0; i < rom.length - 1; i++) {
    const op = rom[i];
    if (op === 0x85 || op === 0x86 || op === 0x84) {
      if (rom[i + 1] === 0x3e) w3e++;
      else if (rom[i + 1] === 0x3f) w3f++;
    }
  }
  return w3e >= 1 && w3f >= 1;
}

function resolveCartridgeType(rom: Uint8Array, override?: string): string {
  if (override && override !== 'auto') return override;
  if (rom.length > 65536 && (rom.length & 0x7ff) === 0) return CartridgeInfo.CartridgeType.bankswitch_3E;
  if (has3eSignature(rom)) return CartridgeInfo.CartridgeType.bankswitch_3E;
  return new CartridgeDetector().detectCartridgeType(rom);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const copy = new Uint8Array(bytes);
    const digest = await crypto.subtle.digest('SHA-256', copy);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  return '';
}

export interface RecorderVariation {
  selectPresses: number;
  diffLeft: 'A' | 'B';
  diffRight: 'A' | 'B';
  bw: boolean;
}

interface InputEvent {
  frame: number;
  mask: number;
}

export class BrowserRecorder {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  private board: any = null;
  private tia: any = null;
  /* eslint-enable @typescript-eslint/no-explicit-any */

  private rom: Uint8Array | null = null;
  private romName = '';
  private romSha = '';
  private cartDesc = '';
  private cartType = '';
  private seed = 1;
  private variation: RecorderVariation = { selectPresses: 0, diffLeft: 'B', diffRight: 'B', bw: false };

  private width = 160;
  private height = 210;
  private lastBuffer: Uint32Array | null = null;
  private frameCount = 0;
  private lineNow = 0;
  private vsyncHigh = false;
  private lineAtLastVsync = -1;
  private lastScanlines = NTSC_SCANLINES;
  private sawVsyncSpan = false;

  private liveMask = 0;
  private voiceDelayFrames = 0;
  private delayQueue: number[] = [];
  private history: number[] = [];
  private checkpointHistory: number[] | null = null;

  private replaying = false;
  private replayHistory: number[] = [];
  private replayIdx = 0;

  private paused = false;
  private rafId: number | null = null;
  private lastTickMs = 0;
  private accumMs = 0;

  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private imageData: ImageData | null = null;
  private onStats?: (stats: {
    frame: number;
    scanlines: number;
    mask: number;
    mode: string;
    cart: string;
    events: number;
    hasCheckpoint: boolean;
  }) => void;

  constructor(canvas: HTMLCanvasElement, onStats?: BrowserRecorder['onStats']) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas unavailable');
    this.ctx = ctx;
    this.onStats = onStats;
  }

  async loadRom(rom: Uint8Array, name: string, overrideType?: string): Promise<{ cart: string; size: number }> {
    this.stop();
    this.rom = new Uint8Array(rom);
    this.romName = name;
    this.romSha = await sha256Hex(this.rom);
    this.cartType = resolveCartridgeType(this.rom, overrideType);
    this.cartDesc = CartridgeInfo.describeCartridgeType(this.cartType);
    this.checkpointHistory = null;
    await this.resetMachine();
    this.start();
    return { cart: this.cartDesc, size: this.rom.length };
  }

  private async resetMachine(): Promise<void> {
    if (!this.rom) return;
    const cartridge = await new CartridgeFactory().createCartridge(this.rom, this.cartType);
    const config = Config.create({ tvMode: 0, enableAudio: false, randomSeed: this.seed });
    const board = new BoardCtor(config, cartridge);
    const video = board.getVideoOutput();
    this.width = video.getWidth();
    this.height = video.getHeight();
    this.canvas.width = this.width;
    this.canvas.height = this.height;
    this.imageData = this.ctx.createImageData(this.width, this.height);
    this.lastBuffer = null;

    video.setSurfaceFactory(() => {
      const pixels = new Uint32Array(this.width * this.height);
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
    this.tia = board._tia;
    this.frameCount = 0;
    this.lineNow = 0;
    this.vsyncHigh = false;
    this.lineAtLastVsync = -1;
    this.lastScanlines = NTSC_SCANLINES;
    this.sawVsyncSpan = false;
    this.history = [];
    this.delayQueue = [];

    video.newFrame.addHandler((surface: { getBuffer: () => Uint32Array }) => {
      this.frameCount++;
      this.lastBuffer = surface.getBuffer();
    });

    const origWrite = this.tia.write.bind(this.tia);
    this.tia.write = (address: number, value: number) => {
      if ((address & 0x3f) === 0x00) {
        const high = (value & 0x02) !== 0;
        if (high && !this.vsyncHigh) {
          if (this.lineAtLastVsync >= 0) {
            this.lastScanlines = this.lineNow - this.lineAtLastVsync;
            this.sawVsyncSpan = true;
          }
          this.lineAtLastVsync = this.lineNow;
        }
        this.vsyncHigh = high;
      }
      origWrite(address, value);
    };

    board.boot();
    this.applyStaticSwitches();
  }

  private applyStaticSwitches(): void {
    if (!this.board) return;
    const panel = this.board.getControlPanel();
    panel.getColorSwitch().toggle(this.variation.bw);
    panel.getDifficultySwitchP0().toggle(this.variation.diffLeft === 'B');
    panel.getDifficultySwitchP1().toggle(this.variation.diffRight === 'B');
  }

  private applyMask(mask: number): void {
    const j0 = this.board.getJoystick0();
    j0.getLeft().toggle((mask & INPUT_BITS.left) !== 0);
    j0.getRight().toggle((mask & INPUT_BITS.right) !== 0);
    j0.getUp().toggle((mask & INPUT_BITS.up) !== 0);
    j0.getDown().toggle((mask & INPUT_BITS.down) !== 0);
    j0.getFire().toggle((mask & INPUT_BITS.fire) !== 0);

    const panel = this.board.getControlPanel();
    panel.getResetButton().toggle((mask & INPUT_BITS.reset) !== 0);
    panel.getSelectSwitch().toggle((mask & INPUT_BITS.select) !== 0);
  }

  private stepOneFrame(mask: number, render: boolean): void {
    if (!this.board) return;
    this.history.push(mask);
    this.applyMask(mask);

    const target = this.frameCount + 1;
    let stepped = 0;
    while (this.frameCount < target && stepped < NTSC_SCANLINES * 4) {
      this.board.tick(CLOCKS_PER_LINE);
      this.lineNow++;
      stepped++;
    }

    if (render && this.lastBuffer && this.imageData) {
      const dst = this.imageData.data;
      const src = this.lastBuffer;
      for (let i = 0; i < src.length; i++) {
        const p = src[i];
        const o = i * 4;
        dst[o] = p & 0xff;
        dst[o + 1] = (p >>> 8) & 0xff;
        dst[o + 2] = (p >>> 16) & 0xff;
        dst[o + 3] = 255;
      }
      this.ctx.putImageData(this.imageData, 0, 0);
    }
  }

  setInputBit(bit: number, down: boolean): void {
    if (down) this.liveMask |= bit;
    else this.liveMask &= ~bit;
  }

  setVoiceDelay(frames: number): void {
    this.voiceDelayFrames = Math.max(0, Math.min(60, frames));
    this.delayQueue = [];
  }

  async setVariation(partial: Partial<RecorderVariation>): Promise<void> {
    this.variation = { ...this.variation, ...partial };
    this.replaying = false;
    await this.resetMachine();
  }

  async restartRecording(): Promise<void> {
    this.replaying = false;
    this.paused = false;
    await this.resetMachine();
  }

  saveCheckpoint(): void {
    if (!this.rom) return;
    this.checkpointHistory = this.history.slice();
    this.emitStats();
  }

  async restoreCheckpoint(): Promise<void> {
    if (!this.rom || !this.checkpointHistory) return;
    const saved = this.checkpointHistory.slice();
    this.replaying = false;
    await this.resetMachine();
    for (let i = 0; i < saved.length; i++) {
      this.stepOneFrame(saved[i], i === saved.length - 1);
    }
    this.emitStats();
  }

  async startReplay(): Promise<void> {
    if (!this.rom || this.history.length === 0) return;
    this.replayHistory = this.history.slice();
    this.replayIdx = 0;
    this.replaying = true;
    this.paused = false;
    await this.resetMachine();
  }

  togglePause(): boolean {
    this.paused = !this.paused;
    this.emitStats();
    return this.paused;
  }

  private compressEvents(): InputEvent[] {
    const out: InputEvent[] = [];
    let prev = -1;
    for (let f = 0; f < this.history.length; f++) {
      if (this.history[f] !== prev) {
        out.push({ frame: f, mask: this.history[f] });
        prev = this.history[f];
      }
    }
    return out;
  }

  exportTraceJson(): string {
    const events = this.compressEvents();
    const trace = {
      schema: 'cartographer.trace/v1',
      rom: { name: this.romName, sha256: this.romSha },
      run: {
        player: 'human',
        seed: this.seed,
        variation: this.variation,
        frames: this.history.length,
        startedAtFrame: 0,
        fpsMeasured: 60,
        ...(this.voiceDelayFrames > 0 ? { voiceDelayFrames: this.voiceDelayFrames } : {}),
      },
      inputs: events,
      timing: { minScanlines: this.lastScanlines, maxScanlines: this.lastScanlines, oddFrames: [], traps: [] },
      frames: [],
      ramSamples: [],
      keyframes: [],
    };
    return JSON.stringify(trace, null, 2) + '\n';
  }

  private emitStats(): void {
    if (!this.onStats) return;
    this.onStats({
      frame: this.frameCount,
      scanlines: this.sawVsyncSpan ? this.lastScanlines : NTSC_SCANLINES,
      mask: this.history.length > 0 ? this.history[this.history.length - 1] : 0,
      mode: this.paused ? 'paused' : this.replaying ? 'replaying' : 'recording',
      cart: this.cartDesc,
      events: this.compressEvents().length,
      hasCheckpoint: this.checkpointHistory !== null,
    });
  }

  start(): void {
    if (this.rafId !== null) return;
    this.lastTickMs = performance.now();
    this.accumMs = 0;
    const loop = (now: number) => {
      this.rafId = requestAnimationFrame(loop);
      const dt = Math.min(100, now - this.lastTickMs);
      this.lastTickMs = now;
      if (this.paused || !this.board) return;

      this.accumMs += dt;
      const frameMs = 1000 / 60;
      let steps = 0;
      while (this.accumMs >= frameMs && steps < 3) {
        this.accumMs -= frameMs;
        steps++;
        let mask = this.liveMask;
        if (this.replaying) {
          if (this.replayIdx < this.replayHistory.length) {
            mask = this.replayHistory[this.replayIdx++];
          } else {
            this.replaying = false;
            this.paused = true;
            break;
          }
        } else if (this.voiceDelayFrames > 0) {
          this.delayQueue.push(mask);
          mask = this.delayQueue.length > this.voiceDelayFrames ? this.delayQueue.shift()! : 0;
        }
        this.stepOneFrame(mask, true);
      }
      if (steps > 0) this.emitStats();
    };
    this.rafId = requestAnimationFrame(loop);
  }

  stop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }
}

(window as unknown as { CartographerRecorder: unknown }).CartographerRecorder = {
  BrowserRecorder,
  INPUT_BITS,
};
