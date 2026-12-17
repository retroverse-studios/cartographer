// Cartographer `measure`: computes design, responsiveness, visual craft and
// pacing metrics from one or more trace.json files, including policy-spread,
// variation-diff and cross-game comparisons.
import {
  MEASURE_SCHEMA,
  type MeasureReport,
  type PlayTrace,
  type SingleMeasure,
} from './types.js';

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function round(v: number, digits = 3): number {
  const p = 10 ** digits;
  return Math.round(v * p) / p;
}

export function measureTrace(trace: PlayTrace): SingleMeasure {
  const startF = trace.run.startedAtFrame;
  const playFrames = trace.frames.filter((f) => f.frame >= startF);
  const frameMap = new Map(trace.frames.map((f) => [f.frame, f]));

  // ---- Responsiveness: latency from active input change to visual/audio/RAM response ----
  const latencies: number[] = [];
  let inputChanges = 0;
  let respondedChanges = 0;

  for (const ev of trace.inputs) {
    if (ev.frame < startF || ev.mask === 0) continue;
    inputChanges++;
    let found: number | null = null;
    for (let d = 1; d <= 10; d++) {
      const f = frameMap.get(ev.frame + d);
      if (!f) break;
      if (f.pixelDiff >= 6 || f.audioWrites > 0 || f.ramDiffCount > 0) {
        found = d;
        break;
      }
    }
    if (found !== null) {
      respondedChanges++;
      latencies.push(found);
    }
  }

  // ---- First events (relative to startedAtFrame) ----
  let firstMovementFrame: number | null = null;
  let firstSoundFrame: number | null = null;
  let firstCollisionFrame: number | null = null;
  let firstMajorChangeFrame: number | null = null;

  for (const f of playFrames) {
    const rel = f.frame - startF;
    if (firstMovementFrame === null && f.pixelDiff >= 12) firstMovementFrame = rel;
    if (firstSoundFrame === null && f.audioActive) firstSoundFrame = rel;
    if (firstCollisionFrame === null && f.collisionMask !== 0) firstCollisionFrame = rel;
    if (firstMajorChangeFrame === null && f.pixelDiff >= 1500) firstMajorChangeFrame = rel;
  }

  // Estimate restart friction: look for a large screen transition followed by quiet frames then activity.
  let estimatedRestartFrames: number | null = null;
  const restartSpans: number[] = [];
  for (let i = 5; i < playFrames.length - 10; i++) {
    if (playFrames[i].pixelDiff >= 2500) {
      // Check if screen settles briefly then resumes motion
      let quietLen = 0;
      let j = i + 1;
      while (j < playFrames.length && playFrames[j].pixelDiff < 20 && quietLen < 180) {
        quietLen++;
        j++;
      }
      if (quietLen >= 4 && j < playFrames.length && playFrames[j].pixelDiff >= 20) {
        restartSpans.push(quietLen);
        i = j;
      }
    }
  }
  if (restartSpans.length > 0) {
    estimatedRestartFrames = median(restartSpans);
  }

  // ---- Visual craft ----
  const flickers = playFrames.map((f) => f.flickerRatio);
  const contrasts = playFrames.map((f) => f.lumaContrast);
  const lits = playFrames.map((f) => f.litFraction);
  const uniqueScreens = new Set(playFrames.map((f) => f.screenHash)).size;

  let peakFlickerRatio = 0;
  for (const fl of flickers) if (fl > peakFlickerRatio) peakFlickerRatio = fl;

  // ---- Pacing & escalation ----
  const diffs = playFrames.map((f) => f.pixelDiff);
  const quarter = Math.max(1, Math.floor(playFrames.length / 4));
  const earlyActivity = mean(diffs.slice(0, quarter));
  const lateActivity = mean(diffs.slice(Math.max(0, playFrames.length - quarter)));
  const escalationRatio = earlyActivity > 0.5 ? lateActivity / earlyActivity : lateActivity > 0 ? 1 : 0;

  let collisionFrames = 0;
  let audioFrames = 0;
  const ramHashes = new Set<string>();
  for (const f of playFrames) {
    if (f.collisionMask !== 0) collisionFrames++;
    if (f.audioActive) audioFrames++;
    ramHashes.add(f.ramHash);
  }

  const measure: SingleMeasure = {
    romName: trace.rom.name,
    player: trace.run.player,
    variation: trace.run.variation,
    frames: playFrames.length,
    frameHealth: {
      clean262: trace.timing.oddFrames.length === 0 && trace.timing.minScanlines === 262 && trace.timing.maxScanlines === 262,
      minScanlines: trace.timing.minScanlines,
      maxScanlines: trace.timing.maxScanlines,
      oddFrameCount: trace.timing.oddFrames.length,
      trapCount: trace.timing.traps.length,
    },
    responsiveness: {
      inputChanges,
      respondedChanges,
      responseRate: inputChanges > 0 ? round(respondedChanges / inputChanges, 3) : 0,
      minLatencyFrames: latencies.length > 0 ? Math.min(...latencies) : null,
      medianLatencyFrames: median(latencies),
    },
    events: {
      firstMovementFrame,
      firstSoundFrame,
      firstCollisionFrame,
      firstMajorChangeFrame,
      estimatedRestartFrames,
    },
    visual: {
      meanFlickerRatio: round(mean(flickers), 4),
      peakFlickerRatio: round(peakFlickerRatio, 4),
      meanLumaContrast: round(mean(contrasts), 3),
      meanLitFraction: round(mean(lits), 3),
      uniqueScreens,
    },
    pacing: {
      meanPixelDiff: round(mean(diffs), 1),
      earlyActivity: round(earlyActivity, 1),
      lateActivity: round(lateActivity, 1),
      escalationRatio: round(escalationRatio, 2),
      collisionFrames,
      audioDutyCycle: playFrames.length > 0 ? round(audioFrames / playFrames.length, 3) : 0,
      uniqueRamStates: ramHashes.size,
      ramNoveltyRate: playFrames.length > 0 ? round(ramHashes.size / playFrames.length, 3) : 0,
    },
  };

  if (trace.explore) {
    measure.explore = {
      cellsVisited: trace.explore.cellsVisited,
      stuckShare:
        trace.explore.cellsVisited > 0 ? round(trace.explore.stuckCells / trace.explore.cellsVisited, 3) : 0,
      goalReached: trace.explore.goalReached,
      bestPathFrames: trace.explore.bestPathFrames,
      timingToleranceFrames: trace.explore.timingToleranceFrames ?? null,
    };
  }

  return measure;
}

export function measureTraces(traces: PlayTrace[]): MeasureReport {
  const singles = traces.map(measureTrace);
  const report: MeasureReport = {
    schema: MEASURE_SCHEMA,
    traces: singles,
  };

  if (singles.length >= 2) {
    const romNames = new Set(singles.map((s) => s.romName));
    const varKeys = new Set(
      singles.map((s) => `${s.variation.selectPresses}:${s.variation.diffLeft}:${s.variation.diffRight}:${s.variation.bw}`),
    );
    const kind: 'policy_spread' | 'variation_diff' | 'cross_game' =
      romNames.size > 1 ? 'cross_game' : varKeys.size > 1 ? 'variation_diff' : 'policy_spread';

    const highlights: string[] = [];

    if (kind === 'policy_spread') {
      const idle = singles.find((s) => s.player === 'idle');
      const active = singles.filter((s) => s.player !== 'idle');
      if (idle && active.length > 0) {
        for (const a of active) {
          const ramRatio =
            idle.pacing.uniqueRamStates > 0
              ? round(a.pacing.uniqueRamStates / idle.pacing.uniqueRamStates, 2)
              : a.pacing.uniqueRamStates;
          const screenDelta = a.visual.uniqueScreens - idle.visual.uniqueScreens;
          highlights.push(
            `${a.player} vs idle: RAM states ${a.pacing.uniqueRamStates} vs ${idle.pacing.uniqueRamStates} (${ramRatio}x), ` +
              `unique screens ${a.visual.uniqueScreens} vs ${idle.visual.uniqueScreens} (${screenDelta >= 0 ? '+' : ''}${screenDelta}), ` +
              `mean pixel activity ${a.pacing.meanPixelDiff} vs ${idle.pacing.meanPixelDiff}.`,
          );
        }
      } else {
        const sorted = singles.slice().sort((a, b) => b.pacing.uniqueRamStates - a.pacing.uniqueRamStates);
        highlights.push(
          `Most state exploration: ${sorted[0].player} (${sorted[0].pacing.uniqueRamStates} RAM states, ${sorted[0].visual.uniqueScreens} screens).`,
        );
      }
    } else if (kind === 'variation_diff') {
      const base = singles[0];
      for (let i = 1; i < singles.length; i++) {
        const alt = singles[i];
        highlights.push(
          `Variation select=${alt.variation.selectPresses} (${alt.variation.diffLeft}/${alt.variation.diffRight}) vs ` +
            `select=${base.variation.selectPresses}: activity ${alt.pacing.meanPixelDiff} vs ${base.pacing.meanPixelDiff}, ` +
            `RAM states ${alt.pacing.uniqueRamStates} vs ${base.pacing.uniqueRamStates}, ` +
            `screens ${alt.visual.uniqueScreens} vs ${base.visual.uniqueScreens}.`,
        );
      }
    } else {
      const byContrast = singles.slice().sort((a, b) => b.visual.meanLumaContrast - a.visual.meanLumaContrast);
      const byActivity = singles.slice().sort((a, b) => b.pacing.meanPixelDiff - a.pacing.meanPixelDiff);
      const withLat = singles.filter((s) => s.responsiveness.medianLatencyFrames !== null);
      if (withLat.length > 0) {
        withLat.sort((a, b) => a.responsiveness.medianLatencyFrames! - b.responsiveness.medianLatencyFrames!);
        highlights.push(
          `Fastest input response: ${withLat[0].romName} (median ${withLat[0].responsiveness.medianLatencyFrames} frames).`,
        );
      }
      highlights.push(
        `Highest luma contrast: ${byContrast[0].romName} (${byContrast[0].visual.meanLumaContrast}).`,
      );
      highlights.push(
        `Highest visual activity: ${byActivity[0].romName} (${byActivity[0].pacing.meanPixelDiff} px/frame).`,
      );
    }

    report.comparison = { kind, highlights };
  }

  return report;
}

export function formatMeasureSummary(report: MeasureReport): string {
  const lines: string[] = [];
  for (const m of report.traces) {
    lines.push(
      `Cartographer measure: ${m.romName} [${m.player}, select=${m.variation.selectPresses}, diff=${m.variation.diffLeft}/${m.variation.diffRight}]`,
    );
    lines.push(
      `  Frame health:   ${m.frameHealth.clean262 ? 'clean 262' : `ODD (${m.frameHealth.minScanlines}-${m.frameHealth.maxScanlines}, ${m.frameHealth.oddFrameCount} odd)`}` +
        (m.frameHealth.trapCount ? `, ${m.frameHealth.trapCount} traps` : ''),
    );
    lines.push(
      `  Responsiveness: ${m.responsiveness.respondedChanges}/${m.responsiveness.inputChanges} inputs responded (${Math.round(m.responsiveness.responseRate * 100)}%)` +
        (m.responsiveness.medianLatencyFrames !== null
          ? `, latency min=${m.responsiveness.minLatencyFrames}f median=${m.responsiveness.medianLatencyFrames}f`
          : ''),
    );
    lines.push(
      `  First events:   move=${m.events.firstMovementFrame ?? 'n/a'}f | sound=${m.events.firstSoundFrame ?? 'n/a'}f | ` +
        `collision=${m.events.firstCollisionFrame ?? 'n/a'}f | major=${m.events.firstMajorChangeFrame ?? 'n/a'}f` +
        (m.events.estimatedRestartFrames !== null ? ` | restart~${m.events.estimatedRestartFrames}f` : ''),
    );
    lines.push(
      `  Visual craft:   contrast=${m.visual.meanLumaContrast} | lit=${Math.round(m.visual.meanLitFraction * 100)}% | ` +
        `flicker=${(m.visual.meanFlickerRatio * 100).toFixed(2)}% (peak ${(m.visual.peakFlickerRatio * 100).toFixed(2)}%) | ` +
        `screens=${m.visual.uniqueScreens}`,
    );
    lines.push(
      `  Pacing:         activity=${m.pacing.meanPixelDiff} px/f (early=${m.pacing.earlyActivity}, late=${m.pacing.lateActivity}, ratio=${m.pacing.escalationRatio}) | ` +
        `audio=${Math.round(m.pacing.audioDutyCycle * 100)}% | RAM states=${m.pacing.uniqueRamStates} (novelty=${m.pacing.ramNoveltyRate})`,
    );
    if (m.explore) {
      lines.push(
        `  Explore:        cells=${m.explore.cellsVisited}, stuckShare=${Math.round(m.explore.stuckShare * 100)}%, ` +
          `goal=${m.explore.goalReached ? `yes (${m.explore.bestPathFrames}f)` : 'no'}` +
          (m.explore.timingToleranceFrames !== null ? `, tolerance=${m.explore.timingToleranceFrames}f` : ''),
      );
    }
  }

  if (report.comparison) {
    lines.push('');
    lines.push(`Comparison (${report.comparison.kind}):`);
    for (const h of report.comparison.highlights) {
      lines.push(`  - ${h}`);
    }
  }

  return lines.join('\n');
}
