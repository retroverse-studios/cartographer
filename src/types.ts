// Shared types for Cartographer's two JSON formats (description.json and trace.json)
// plus kernel and design-measure reports.

export const DESCRIPTION_SCHEMA = 'cartographer.description/v1';
export const TRACE_SCHEMA = 'cartographer.trace/v1';
export const KERNEL_SCHEMA = 'cartographer.kernel/v1';
export const MEASURE_SCHEMA = 'cartographer.measure/v1';

export type InputName =
  | 'left'
  | 'right'
  | 'up'
  | 'down'
  | 'fire'
  | 'reset'
  | 'select'
  | 'p1_left'
  | 'p1_right'
  | 'p1_up'
  | 'p1_down'
  | 'p1_fire';

export const INPUT_BITS: Record<InputName, number> = {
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

export const PLAYER0_INPUTS: InputName[] = ['left', 'right', 'up', 'down', 'fire'];
export const PLAYER1_INPUTS: InputName[] = ['p1_left', 'p1_right', 'p1_up', 'p1_down', 'p1_fire'];

export interface VariationConfig {
  selectPresses: number;
  diffLeft: 'A' | 'B';
  diffRight: 'A' | 'B';
  bw: boolean;
}

export const DEFAULT_VARIATION: VariationConfig = {
  selectPresses: 0,
  diffLeft: 'B',
  diffRight: 'B',
  bw: false,
};

export interface InputEvent {
  frame: number;
  mask: number;
}

export interface ActionInfo {
  input: InputName;
  meaning?: string;
  latencyFrames?: number | null;
  ramBytesChanged?: number;
  pixelDelta?: number;
  triggersAudio?: boolean;
  verified: boolean;
}

export interface VariationMode {
  id: number;
  selectPresses: number;
  name?: string;
  notes?: string;
  source: 'probe' | 'manual' | 'author';
}

export interface RamCandidate {
  addr: string;
  offset: number;
  role:
    | 'position_x'
    | 'position_y'
    | 'timer'
    | 'counter'
    | 'score_bcd'
    | 'input_coupled'
    | 'collision_coupled'
    | 'state_flag';
  confidence: number;
  evidence: string;
  symbol?: string;
}

export interface CrossCheck {
  /** The outside program that gave the second opinion. */
  tool: string;
  field: string;
  ours: string;
  theirs: string;
  status: 'matched' | 'mismatch';
}

export interface ManualCheck {
  claim: string;
  status: 'matched' | 'mismatch' | 'unverified';
  detail: string;
}

export interface ManualConflict {
  field: string;
  reason: 'source_disagreement' | 'ungrounded_llm_quote' | 'rom_mismatch';
  sources: Array<{ source: 'probe' | 'regex' | 'llm'; value: string }>;
  resolution: string;
}

export interface CellConfig {
  mode: 'ram_fields' | 'screen_digest';
  /** Symbol names (optionally with /N bucket divisor, e.g. "CharX/8") or hex addresses. */
  fields?: string[];
  addrs?: number[];
  /** Optional bucket divisors parallel to fields/addrs (default 1 = exact byte). */
  divisors?: number[];
  /**
   * Only keep a moment as a restart point when all of these hold, each written
   * "Name=value" or "0x86=0". For a jumping game: the speeds that are 0 when
   * everyone is standing, so no restart point hangs in mid-air.
   */
  when?: string[];
  /**
   * Signs of progress, each written as "Name=value" or "Name&0x80" (any of
   * those bits set). `explore` tries moments that show more of them more often.
   */
  prefer?: string[];
}

export interface GoalConfig {
  ramAddr?: string;
  symbol?: string;
  condition: 'increment' | 'equals' | 'nonzero';
  value?: number;
}

export interface GameDescription {
  schema: typeof DESCRIPTION_SCHEMA;
  rom: {
    name: string;
    path?: string;
    sha256: string;
    size: number;
    cartridge: string;
    cartridgeType?: string;
    banks: number;
    symFile?: string;
    crossChecks?: CrossCheck[];
  };
  hardware: {
    reads: string[];
    writes: string[];
    controllers: string[];
    usesCollisions: boolean;
    usesPaddles: boolean;
    usesSwitches: boolean;
    usesDecimalMode?: boolean;
    soundChannels: number;
    instructions: number;
    dataBytes: number;
    unusedBytes: number;
    subroutines: number;
    /** Which program found the code. 'none' means the static counts above are empty, not zero. */
    staticSource?: 'gopher2600' | 'none';
    staticNote?: string;
    /** Things seen that a person should judge, one line each. */
    notes?: string[];
  };
  /** Checks that were left out because an optional program was missing, one line each. */
  skipped?: string[];
  start: {
    trigger: 'fire' | 'reset' | 'up' | 'right' | 'none';
    pressCount?: number;
    warmupFrames: number;
    pressFrames: number;
    settleFrames: number;
    /** Frames to wait after the last press, for a game that takes a while to begin. */
    waitFrames?: number;
    confirmed: boolean;
    evidence?: string;
  };
  controls: {
    port0: 'joystick' | 'paddle' | 'none';
    port1: 'joystick' | 'paddle' | 'none';
    activeInputs: InputName[];
    actions: Partial<Record<InputName, ActionInfo>>;
  };
  variations: {
    selectCount: number;
    difficultyLeftUsed: boolean;
    difficultyRightUsed: boolean;
    bwSwitchUsed: boolean;
    modes: VariationMode[];
  };
  memory: {
    ramSize: number;
    symbols: Record<string, string>;
    candidates: RamCandidate[];
    cell?: CellConfig;
    goal?: GoalConfig;
  };
  manual?: {
    source: string;
    extractor?: 'regex' | 'regex+llm';
    title?: string;
    genre?: string;
    objective?: string;
    scoringRules?: string[];
    hints?: string[];
    notes: string[];
    checks: ManualCheck[];
    conflicts?: ManualConflict[];
  };
}

export interface FrameTelemetry {
  frame: number;
  scanlines: number;
  pixelDiff: number;
  ramDiffCount: number;
  ramHash: string;
  screenHash: string;
  litFraction: number;
  lumaContrast: number;
  flickerRatio: number;
  collisionMask: number;
  audioActive: boolean;
  audioWrites: number;
}

/** What the game did about one press (see `src/response.ts`). */
export interface InputResponse {
  /** Frame the press was made on, and the whole input from then on. */
  frame: number;
  mask: number;
  /** Frames until the picture or sound differed from a run without the press; 1 is the same frame. Null if it never did. */
  latencyFrames: number | null;
}

export interface RamSample {
  frame: number;
  hex: string;
}

export interface ExploreSummary {
  cellsVisited: number;
  stuckCells: number;
  goalReached: boolean;
  firstGoalFrame: number | null;
  bestPathFrames: number | null;
  bestPathInputs: InputEvent[];
  distinctRoutes: number;
  timingToleranceFrames?: number | null;
  /** With a repeated goal (several rooms in one run), one entry per goal tried, in order. */
  stages?: ExploreStage[];
}

export interface ExploreStage {
  /** 1 for the first goal, 2 for the next, and so on. */
  stage: number;
  goalReached: boolean;
  /** Frame of the trace at which this stage began. */
  startFrame: number;
  /** Frames from the start of the stage to its goal, or null if not reached. */
  frames: number | null;
  cellsVisited: number;
  /** Rollouts used, out of the limit for each stage. */
  iterations: number;
}

export interface KeyframeRecord {
  frame: number;
  reason: string;
  file: string;
}

export interface PlayTrace {
  schema: typeof TRACE_SCHEMA;
  rom: {
    name: string;
    sha256: string;
  };
  run: {
    player: string;
    seed: number;
    variation: VariationConfig;
    frames: number;
    startedAtFrame: number;
    fpsMeasured: number;
    voiceDelayFrames?: number;
  };
  inputs: InputEvent[];
  timing: {
    minScanlines: number;
    maxScanlines: number;
    oddFrames: Array<{ frame: number; scanlines: number }>;
    traps: Array<{ frame: number; reason: string }>;
  };
  frames: FrameTelemetry[];
  /** One entry for each press made in play. Missing from recorder exports and older traces. */
  responses?: InputResponse[];
  ramSamples: RamSample[];
  explore?: ExploreSummary;
  keyframes: KeyframeRecord[];
}

export interface KernelReport {
  schema: typeof KERNEL_SCHEMA;
  rom: {
    name: string;
    sha256: string;
    size: number;
    cartridge: string;
  };
  framesSampled: number;
  scanlines: {
    min: number;
    max: number;
    oddCount: number;
    firstVisibleLine: number;
    lastVisibleLine: number;
    visibleSpan: number;
  };
  playfield: {
    used: boolean;
    mode: 'none' | 'symmetric-mirror' | 'symmetric-repeat' | 'asymmetric-midline';
    midlineRewritesPerFrame: number;
    distinctLinesChangedPerFrame: number;
    colorChangesPerFrame: number;
  };
  sprites: {
    grp0ActiveLines: number;
    grp1ActiveLines: number;
    missilesUsed: boolean;
    ballUsed: boolean;
    resp0PerFrame: number;
    resp1PerFrame: number;
    multiplexed: boolean;
    usesVdel: boolean;
    usesNusizMultiCopy: boolean;
    sixDigitScoreLikely: boolean;
    flickerRatio: number;
  };
  colors: {
    uniqueBgPerFrame: number;
    uniquePfPerFrame: number;
    uniqueP0PerFrame: number;
    uniqueP1PerFrame: number;
    bgChangesPerFrame: number;
  };
  timing: {
    wsyncPerFrame: number;
    hmovePerFrame: number;
    tiaWritesPerFrame: number;
    verticalResolution: '1-line' | '2-line' | 'banded' | 'static';
  };
  classification: {
    family: string;
    tags: string[];
    summary: string;
  };
}

export interface SingleMeasure {
  romName: string;
  player: string;
  variation: VariationConfig;
  frames: number;
  frameHealth: {
    clean262: boolean;
    minScanlines: number;
    maxScanlines: number;
    oddFrameCount: number;
    trapCount: number;
  };
  /** Null when the trace does not say how the game answered each press. */
  responsiveness: {
    presses: number;
    answered: number;
    /** Null when nothing was pressed. */
    responseRate: number | null;
    minLatencyFrames: number | null;
    medianLatencyFrames: number | null;
  } | null;
  events: {
    firstMovementFrame: number | null;
    firstSoundFrame: number | null;
    firstCollisionFrame: number | null;
    firstMajorChangeFrame: number | null;
    estimatedRestartFrames: number | null;
  };
  visual: {
    meanFlickerRatio: number;
    peakFlickerRatio: number;
    meanLumaContrast: number;
    meanLitFraction: number;
    uniqueScreens: number;
  };
  pacing: {
    meanPixelDiff: number;
    earlyActivity: number;
    lateActivity: number;
    escalationRatio: number;
    collisionFrames: number;
    audioDutyCycle: number;
    uniqueRamStates: number;
    ramNoveltyRate: number;
  };
  explore?: {
    cellsVisited: number;
    stuckShare: number;
    goalReached: boolean;
    bestPathFrames: number | null;
    timingToleranceFrames: number | null;
  };
}

export interface MeasureReport {
  schema: typeof MEASURE_SCHEMA;
  traces: SingleMeasure[];
  comparison?: {
    kind: 'policy_spread' | 'variation_diff' | 'cross_game';
    highlights: string[];
  };
}
