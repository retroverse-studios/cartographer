#!/usr/bin/env node
// Cartographer CLI: small commands sharing description.json and trace.json.
import fs from 'node:fs';
import path from 'node:path';
import { runBatch } from './batch.js';
import { formatDoctor, runDoctor } from './external.js';
import { parseArgs, parseGoal } from './flags.js';
import { analyzeKernel, formatKernelSummary } from './kernel.js';
import { sha256Hex } from './machine.js';
import { formatMeasureSummary, measureTraces } from './measure.js';
import { formatPlaySummary, playRom, type PlayerKind } from './play.js';
import { formatProbeSummary, probeRom } from './probe.js';
import { checkDoclingHealth, formatHeyStellaToml, formatReadSummary, readManualWithStats } from './read.js';
import { TRACE_SCHEMA, type GameDescription, type InputEvent, type PlayTrace } from './types.js';
import { formatVerifySummary, verifyTrace } from './verify.js';

function printHelp(): void {
  console.log(`Cartographer: inspect, play, map and measure Atari 2600 cartridges.

Usage:
  cartographer doctor  [--gopher2600 <path>] [--stella <path>]
  cartographer probe   <rom.bin> [--sym <file.sym>] [--cart-type <3E|F4|F6|F8|...>] [--gopher2600 <path>] [--stella <path>] [--out <description.json>]
  cartographer read    <manual.md|manual.pdf|extract.json|docling.json|url> [--desc <description.json>] [--docling-url <url>] [--force-ocr] [--no-cache] [--llm] [--llm-url <url>] [--llm-model <model>] [--check] [--out <description.json>] [--emit-hey-stella <profile.toml>]
  cartographer play    <rom.bin> [--desc <description.json>] [--cart-type <type>] [--player idle|random|sweep|script|explore] [--frames 600] [--seed 1] [--select 0] [--diff-left A|B] [--diff-right A|B] [--bw] [--voice-delay 0] [--iterations 40] [--rollout 45] [--cell-fields "Level,CharX/8,CharY/8"] [--cell-when "CharVYHi=0"] [--cell-prefer "HomeNow&0x80"] [--goal "Level:increment"] [--goal-count 1] [--script <trace.json>] [--ram-every 30] [--keyframes-dir <dir>] [--out <trace.json>]
  cartographer measure <trace1.json> [trace2.json ...] [--out <report.json>]
  cartographer verify  <rom.bin> --trace <trace.json> [--desc <description.json>] [--frames <max>] [--cart-type <type>] [--gopher2600 <path>] [--out <verify.json>]
  cartographer kernel  <rom.bin> [--desc <description.json>] [--cart-type <type>] [--frames 30] [--out <kernel.json>]
  cartographer batch   <rom-or-dir...> --out <report-dir> [--frames 240] [--seed 1] [--recursive] [--max-roms 100] [--with-manuals] [--cart-type <type>] [--gopher2600 <path>] [--stella <path>] [--title "Report title"]

Every command also takes --json, to print JSON in place of the short report.

Optional helpers: Gopher2600 (static disassembly) and Stella (cartridge-type check).
Run "cartographer doctor" to see which are found. A missing helper only skips its check.
`);
}

function writeJson(outPath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function readJson<T>(filePath: string): T {
  const text = fs.readFileSync(filePath, 'utf8');
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${filePath} is not a JSON file.`);
  }
}

/** Checks that a file is a play trace before anything relies on it. */
function asTrace(data: unknown, filePath: string): PlayTrace {
  const trace = data as Partial<PlayTrace> | null;
  if (trace?.schema !== TRACE_SCHEMA || !Array.isArray(trace.inputs) || !trace.run) {
    throw new Error(`${filePath} is not a play trace. "cartographer play <rom> --out trace.json" makes one.`);
  }
  return trace as PlayTrace;
}

function warnIfOtherRom(what: string, made: { name: string; sha256: string } | undefined, romPath: string): void {
  if (!made?.sha256 || made.sha256 === sha256Hex(new Uint8Array(fs.readFileSync(romPath)))) return;
  console.error(`Warning: this ${what} was made from a different ROM file (${made.name}), so it may not fit ${path.basename(romPath)}.`);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    printHelp();
    return;
  }

  const { positional, text: strFlag, number: numFlag, on } = parseArgs(cmd, rest);
  if (on('help')) {
    printHelp();
    return;
  }
  const outPath = strFlag('out');
  const jsonOnly = on('json');

  if (cmd === 'doctor') {
    const lines = await runDoctor({ gopher2600: strFlag('gopher2600'), stella: strFlag('stella') });
    if (jsonOnly) console.log(JSON.stringify(lines, null, 2));
    else console.log(formatDoctor(lines));
    return;
  }

  if (cmd === 'probe') {
    const romPath = positional[0];
    if (!romPath) throw new Error('probe requires <rom.bin>');
    const desc = await probeRom({
      romPath,
      symPath: strFlag('sym'),
      cartridgeType: strFlag('cart-type'),
      gopher2600Path: strFlag('gopher2600'),
      stellaPath: strFlag('stella'),
      warmupFrames: numFlag('warmup'),
      maxSelectProbes: numFlag('max-select'),
      controlProbeFrames: numFlag('control-frames'),
    });
    if (outPath) writeJson(outPath, desc);
    if (jsonOnly) console.log(JSON.stringify(desc, null, 2));
    else console.log(formatProbeSummary(desc));
    return;
  }

  if (cmd === 'read') {
    if (on('check')) {
      const url = strFlag('docling-url') ?? process.env.DOCLING_URL;
      if (!url) throw new Error('read --check requires --docling-url <url> or DOCLING_URL');
      const health = await checkDoclingHealth(url);
      if (!health.ok) throw new Error(`Docling health check failed (${health.status}): ${health.body}`);
      console.log(`Docling OK (${url}): ${health.body}`);
      return;
    }
    const source = positional[0];
    if (!source) throw new Error('read requires <manual.md|manual.pdf|extract.json|docling.json|url>');
    const descPath = strFlag('desc');
    const existing = descPath ? readJson<GameDescription>(descPath) : undefined;
    const { description: merged, stats } = await readManualWithStats({
      source,
      description: existing,
      doclingUrl: strFlag('docling-url'),
      forceOcr: on('force-ocr'),
      noCache: on('no-cache'),
      useLlm: on('llm'),
      llmUrl: strFlag('llm-url'),
      llmModel: strFlag('llm-model'),
    });
    if (outPath) writeJson(outPath, merged);
    const tomlPath = strFlag('emit-hey-stella');
    if (tomlPath) {
      fs.mkdirSync(path.dirname(path.resolve(tomlPath)), { recursive: true });
      fs.writeFileSync(tomlPath, formatHeyStellaToml(merged), 'utf8');
    }
    if (jsonOnly) console.log(JSON.stringify(merged, null, 2));
    else console.log(formatReadSummary(merged, stats));
    return;
  }

  if (cmd === 'kernel') {
    const romPath = positional[0];
    if (!romPath) throw new Error('kernel requires <rom.bin>');
    const descPath = strFlag('desc');
    const desc = descPath ? readJson<GameDescription>(descPath) : undefined;
    if (desc) warnIfOtherRom('description', desc.rom, romPath);
    const report = await analyzeKernel({
      romPath,
      description: desc,
      cartridgeType: strFlag('cart-type'),
      sampleFrames: numFlag('frames'),
    });
    if (outPath) writeJson(outPath, report);
    if (jsonOnly) console.log(JSON.stringify(report, null, 2));
    else console.log(formatKernelSummary(report));
    return;
  }

  if (cmd === 'play') {
    const romPath = positional[0];
    if (!romPath) throw new Error('play requires <rom.bin>');
    const descPath = strFlag('desc');
    const desc = descPath ? readJson<GameDescription>(descPath) : undefined;
    const cellFieldsFlag = strFlag('cell-fields');
    const goalFlag = strFlag('goal');
    if (!desc && (cellFieldsFlag || goalFlag)) throw new Error('--cell-fields and --goal need --desc <description.json>');
    if (desc && cellFieldsFlag) {
      desc.memory.cell = {
        mode: 'ram_fields',
        fields: cellFieldsFlag
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      };
    }
    const cellWhenFlag = strFlag('cell-when');
    if (cellWhenFlag) {
      if (!desc?.memory.cell) throw new Error('--cell-when needs --desc and --cell-fields');
      desc.memory.cell.when = cellWhenFlag.split(',').map((t) => t.trim()).filter(Boolean);
    }
    const cellPreferFlag = strFlag('cell-prefer');
    if (cellPreferFlag) {
      if (!desc?.memory.cell) throw new Error('--cell-prefer needs --desc and --cell-fields');
      desc.memory.cell.prefer = cellPreferFlag.split(',').map((t) => t.trim()).filter(Boolean);
    }
    if (desc && goalFlag) desc.memory.goal = parseGoal(goalFlag);
    if (desc) warnIfOtherRom('description', desc.rom, romPath);
    const scriptPath = strFlag('script');
    const player = (strFlag('player') ?? (scriptPath ? 'script' : 'random')) as PlayerKind;
    if (scriptPath && player !== 'script') throw new Error('--script plays back a trace, so it cannot be used with another --player');
    if (player === 'script' && !scriptPath) throw new Error('--player script needs --script <trace.json>');
    let scriptInputs: InputEvent[] | undefined;
    // A trace is played back on the machine it was recorded on, unless a flag says otherwise.
    let recorded: PlayTrace['run'] | undefined;
    if (scriptPath) {
      const parsed = readJson<PlayTrace | InputEvent[]>(scriptPath);
      if (Array.isArray(parsed)) {
        scriptInputs = parsed;
      } else {
        const trace = asTrace(parsed, scriptPath);
        scriptInputs = trace.inputs;
        recorded = trace.run;
        warnIfOtherRom('trace', trace.rom, romPath);
      }
    }

    const diffLeft = (strFlag('diff-left') ?? recorded?.variation?.diffLeft) === 'A' ? 'A' : 'B';
    const diffRight = (strFlag('diff-right') ?? recorded?.variation?.diffRight) === 'A' ? 'A' : 'B';

    const trace = await playRom({
      romPath,
      description: desc,
      cartridgeType: strFlag('cart-type'),
      player,
      frames: numFlag('frames') ?? recorded?.frames,
      ramSampleEvery: numFlag('ram-every'),
      seed: numFlag('seed') ?? recorded?.seed,
      variation: {
        selectPresses: numFlag('select') ?? recorded?.variation?.selectPresses ?? 0,
        diffLeft,
        diffRight,
        bw: on('bw') || Boolean(recorded?.variation?.bw),
      },
      scriptInputs,
      scriptStartFrame: recorded?.startedAtFrame,
      voiceDelayFrames: numFlag('voice-delay'),
      exploreIterations: numFlag('iterations'),
      exploreRolloutFrames: numFlag('rollout'),
      exploreGoalCount: numFlag('goal-count'),
      onExploreStage: jsonOnly
        ? undefined
        : (s) => console.error(`  goal ${s.stage}: ${s.goalReached ? `reached in ${s.frames} frames` : 'not reached'} (${s.cellsVisited} cells, ${s.iterations} rollouts)`),
      keyframesDir: strFlag('keyframes-dir'),
    });
    if (outPath) writeJson(outPath, trace);
    if (jsonOnly) console.log(JSON.stringify(trace, null, 2));
    else console.log(formatPlaySummary(trace));
    return;
  }

  if (cmd === 'verify') {
    const romPath = positional[0];
    const tracePath = strFlag('trace');
    if (!romPath || !tracePath) throw new Error('verify requires <rom.bin> and --trace <trace.json>');
    const descPath = strFlag('desc');
    const desc = descPath ? readJson<GameDescription>(descPath) : undefined;
    const report = await verifyTrace({
      romPath,
      trace: asTrace(readJson(tracePath), tracePath),
      cartridgeType: strFlag('cart-type') ?? desc?.rom.cartridgeType,
      gopher2600Path: strFlag('gopher2600'),
      maxFrames: numFlag('frames'),
      symbols: desc?.memory.symbols,
    });
    if (outPath) writeJson(outPath, report);
    if (jsonOnly) console.log(JSON.stringify(report, null, 2));
    else console.log(formatVerifySummary(report));
    if (report.ran && report.verdict === 'disagree') process.exitCode = 2;
    return;
  }

  if (cmd === 'measure') {
    if (positional.length === 0) throw new Error('measure requires one or more <trace.json> files');
    const traces = positional.map((p) => asTrace(readJson(p), p));
    const report = measureTraces(traces);
    if (outPath) writeJson(outPath, report);
    if (jsonOnly) console.log(JSON.stringify(report, null, 2));
    else console.log(formatMeasureSummary(report));
    return;
  }

  if (cmd === 'batch') {
    if (positional.length === 0) throw new Error('batch requires one or more ROM files or directories');
    const dir = outPath ?? 'out/report';
    const summary = await runBatch({
      inputs: positional,
      outDir: dir,
      frames: numFlag('frames'),
      seed: numFlag('seed'),
      recursive: on('recursive'),
      maxRoms: numFlag('max-roms'),
      cartridgeType: strFlag('cart-type'),
      gopher2600Path: strFlag('gopher2600'),
      stellaPath: strFlag('stella'),
      withManuals: on('with-manuals'),
      doclingUrl: strFlag('docling-url'),
      title: strFlag('title'),
      onProgress: jsonOnly ? undefined : (msg) => console.log(msg),
    });
    if (jsonOnly) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log('');
      console.log(`Batch complete: ${summary.succeeded}/${summary.totalRoms} ROMs succeeded, ${summary.clean262Count} clean 262, ${summary.clusters.length} kernel families.`);
      console.log(`Report HTML: ${path.resolve(dir, 'index.html')}`);
    }
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run "cartographer --help" for usage.`);
}

main().catch((err: unknown) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
