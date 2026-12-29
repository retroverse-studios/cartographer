// Cartographer `batch`: runs probe, kernel, play (idle + random + keyframes)
// and measure across a set of ROMs or directories, clusters them by kernel
// family, and builds a standalone offline HTML report with contact sheets.
import fs from 'node:fs';
import path from 'node:path';
import { analyzeKernel } from './kernel.js';
import { measureTraces } from './measure.js';
import { playRom } from './play.js';
import { probeRom } from './probe.js';
import { readManualWithStats } from './read.js';
import type { GameDescription, KernelReport, SingleMeasure } from './types.js';

export const BATCH_SCHEMA = 'cartographer.batch/v1';

export interface BatchOptions {
  inputs: string[];
  outDir: string;
  frames?: number;
  seed?: number;
  recursive?: boolean;
  maxRoms?: number;
  cartridgeType?: string;
  gopher2600Path?: string;
  stellaPath?: string;
  withManuals?: boolean;
  doclingUrl?: string;
  title?: string;
  onProgress?: (msg: string) => void;
}

export interface BatchRomEntry {
  slug: string;
  name: string;
  romPath: string;
  ok: boolean;
  error?: string;
  elapsedSec?: number;
  description?: GameDescription;
  kernel?: KernelReport;
  idleMeasure?: SingleMeasure;
  randomMeasure?: SingleMeasure;
  contactSheetRel?: string;
  oddFramesSample?: Array<{ frame: number; scanlines: number }>;
}

export interface KernelCluster {
  family: string;
  count: number;
  games: string[];
  avgWsync: number;
  avgTiaWrites: number;
  commonTags: string[];
}

export interface BatchSummary {
  schema: typeof BATCH_SCHEMA;
  title: string;
  generatedAt: string;
  totalRoms: number;
  succeeded: number;
  failed: number;
  clean262Count: number;
  clusters: KernelCluster[];
  entries: BatchRomEntry[];
}

function isRomFile(fileName: string): boolean {
  if (fileName.startsWith('._') || fileName.startsWith('.')) return false;
  const ext = path.extname(fileName).toLowerCase();
  return ext === '.bin' || ext === '.a26';
}

export function discoverRoms(inputs: string[], recursive = false, maxRoms = 100): string[] {
  const found: string[] = [];
  const seen = new Set<string>();

  const addFile = (p: string) => {
    const abs = path.resolve(p);
    if (seen.has(abs)) return;
    seen.add(abs);
    found.push(abs);
  };

  const walkDir = (dir: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (found.length >= maxRoms) return;
      if (ent.name.startsWith('.') || ent.name === 'node_modules' || ent.name === 'dist' || ent.name === 'target') {
        continue;
      }
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (recursive) walkDir(full);
      } else if (ent.isFile() && isRomFile(ent.name)) {
        addFile(full);
      }
    }
  };

  for (const raw of inputs) {
    if (found.length >= maxRoms) break;
    const abs = path.resolve(raw);
    if (!fs.existsSync(abs)) throw new Error(`No such file or folder: ${raw}`);
    const st = fs.statSync(abs);
    if (st.isDirectory()) walkDir(abs);
    else if (st.isFile()) addFile(abs);
  }

  return found.slice(0, maxRoms);
}

function makeSlug(romPath: string, used: Set<string>): string {
  const base = path.basename(romPath, path.extname(romPath));
  const parent = path.basename(path.dirname(romPath));
  const grandParent = path.basename(path.dirname(path.dirname(romPath)));
  const clean = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');

  let candidate = clean(base) || 'rom';
  if (used.has(candidate)) {
    const prefix = parent === 'build' || parent === 'rom' ? clean(grandParent) : clean(parent);
    if (prefix) candidate = `${prefix}-${candidate}`;
  }
  let unique = candidate;
  let n = 2;
  while (used.has(unique)) {
    unique = `${candidate}-${n++}`;
  }
  used.add(unique);
  return unique;
}

function findCompanionSym(romPath: string): string | undefined {
  const parsed = path.parse(romPath);
  const sym = path.join(parsed.dir, `${parsed.name}.sym`);
  return fs.existsSync(sym) ? sym : undefined;
}

function findCompanionManual(romPath: string): string | undefined {
  const parsed = path.parse(romPath);
  const candidates = [
    path.join(parsed.dir, `${parsed.name}.md`),
    path.join(parsed.dir, 'MANUAL.md'),
    path.join(path.dirname(parsed.dir), 'MANUAL.md'),
    path.join(parsed.dir, `${parsed.name}.extract.json`),
    path.join(parsed.dir, `${parsed.name}.docling.json`),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return undefined;
}

function buildClusters(entries: BatchRomEntry[]): KernelCluster[] {
  const byFamily = new Map<string, BatchRomEntry[]>();
  for (const e of entries) {
    if (!e.ok || !e.kernel) continue;
    const fam = e.kernel.classification.family;
    if (!byFamily.has(fam)) byFamily.set(fam, []);
    byFamily.get(fam)!.push(e);
  }

  const clusters: KernelCluster[] = [];
  for (const [family, list] of byFamily.entries()) {
    const avgWsync = Number((list.reduce((s, e) => s + (e.kernel?.timing.wsyncPerFrame ?? 0), 0) / list.length).toFixed(1));
    const avgTiaWrites = Number(
      (list.reduce((s, e) => s + (e.kernel?.timing.tiaWritesPerFrame ?? 0), 0) / list.length).toFixed(1),
    );
    const tagCounts = new Map<string, number>();
    for (const e of list) {
      for (const t of e.kernel?.classification.tags ?? []) {
        tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
      }
    }
    const commonTags = [...tagCounts.entries()]
      .filter(([, cnt]) => cnt >= Math.ceil(list.length * 0.5))
      .sort((a, b) => b[1] - a[1])
      .map(([t]) => t);

    clusters.push({
      family,
      count: list.length,
      games: list.map((e) => e.slug),
      avgWsync,
      avgTiaWrites,
      commonTags,
    });
  }

  return clusters.sort((a, b) => b.count - a.count || a.family.localeCompare(b.family));
}

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** The start press, how many times, and any wait after it. */
function startText(d: GameDescription): string {
  const { trigger, pressCount, waitFrames } = d.start;
  return `${trigger}${pressCount ? ` x${pressCount}` : ''}${waitFrames ? ` +${(waitFrames / 60).toFixed(1)}s` : ''}`;
}

/** Median frames to answer a press, and the share of presses answered. */
function latencyText(m: SingleMeasure): string {
  const r = m.responsiveness;
  if (!r || r.responseRate === null) return 'n/a';
  const share = `${Math.round(r.responseRate * 100)}% of presses`;
  return r.medianLatencyFrames !== null ? `${r.medianLatencyFrames}f (${share})` : share;
}

export function renderBatchHtml(summary: BatchSummary): string {
  const okEntries = summary.entries.filter((e) => e.ok && e.description && e.kernel && e.randomMeasure && e.idleMeasure);
  const latencies = okEntries
    .map((e) => e.randomMeasure!.responsiveness?.medianLatencyFrames)
    .filter((v): v is number => v != null)
    .sort((a, b) => a - b);
  const medLat = latencies.length > 0 ? `${latencies[Math.floor(latencies.length / 2)]}f` : 'n/a';
  const avgContrast =
    okEntries.length > 0
      ? (okEntries.reduce((s, e) => s + e.randomMeasure!.visual.meanLumaContrast, 0) / okEntries.length).toFixed(3)
      : '0.000';

  const clusterCards = summary.clusters
    .map(
      (c) => `
      <div class="cluster-card">
        <div class="cluster-head">
          <span class="cluster-name">${esc(c.family)}</span>
          <span class="badge">${c.count} ROM${c.count === 1 ? '' : 's'}</span>
        </div>
        <div class="cluster-meta">Avg ${c.avgWsync} WSYNC/frame, ${c.avgTiaWrites} TIA writes/frame</div>
        <div class="tag-row">${c.commonTags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>
        <div class="cluster-games">${c.games.map((g) => `<a href="#card-${esc(g)}">${esc(g)}</a>`).join(', ')}</div>
      </div>`,
    )
    .join('\n');

  const tableRows = summary.entries
    .map((e) => {
      if (!e.ok || !e.description || !e.kernel || !e.randomMeasure || !e.idleMeasure) {
        return `<tr class="row-err" data-search="${esc(e.slug.toLowerCase())}">
          <td><strong>${esc(e.slug)}</strong></td>
          <td colspan="12" class="err-cell">Error: ${esc(e.error ?? 'unknown failure')}</td>
        </tr>`;
      }
      const d = e.description;
      const k = e.kernel;
      const rm = e.randomMeasure;
      const im = e.idleMeasure;
      const sizeKb = Math.round(d.rom.size / 1024);
      const startLabel = startText(d);
      const clean = rm.frameHealth.clean262;
      const scanText = clean
        ? '262 clean'
        : `${rm.frameHealth.minScanlines}-${rm.frameHealth.maxScanlines} (${rm.frameHealth.oddFrameCount} odd)`;
      const latVal = rm.responsiveness?.medianLatencyFrames ?? 999;
      const latText = latencyText(rm);
      const flickerPct = (rm.visual.meanFlickerRatio * 100).toFixed(2);
      const audioPct = Math.round(rm.pacing.audioDutyCycle * 100);
      const searchStr = `${e.slug} ${d.rom.name} ${d.rom.cartridge} ${k.classification.family} ${k.classification.tags.join(' ')}`.toLowerCase();

      return `<tr data-search="${esc(searchStr)}">
        <td data-sort="${esc(e.slug)}"><a href="#card-${esc(e.slug)}"><strong>${esc(e.slug)}</strong></a><div class="sub">${esc(d.rom.name)}</div></td>
        <td data-sort="${sizeKb}">${sizeKb}K<div class="sub">${esc(d.rom.cartridge.replace(/bankswitched /i, '').replace(/ scheme/i, ''))}</div></td>
        <td data-sort="${esc(startLabel)}">${esc(startLabel)}</td>
        <td data-sort="${d.variations.selectCount}">${d.variations.selectCount}</td>
        <td data-sort="${d.controls.activeInputs.length}">${d.controls.activeInputs.length}</td>
        <td data-sort="${clean ? 0 : rm.frameHealth.oddFrameCount}" class="${clean ? 'ok-pill' : 'warn-pill'}">${esc(scanText)}</td>
        <td data-sort="${latVal}">${esc(latText)}</td>
        <td data-sort="${rm.visual.meanLumaContrast}">${rm.visual.meanLumaContrast.toFixed(3)}</td>
        <td data-sort="${rm.visual.meanFlickerRatio}">${flickerPct}%</td>
        <td data-sort="${audioPct}">${audioPct}%</td>
        <td data-sort="${rm.visual.uniqueScreens - im.visual.uniqueScreens}">${im.visual.uniqueScreens} &rarr; ${rm.visual.uniqueScreens}</td>
        <td data-sort="${rm.pacing.meanPixelDiff}">${rm.pacing.meanPixelDiff}</td>
        <td data-sort="${esc(k.classification.family)}"><span class="fam-text">${esc(k.classification.family)}</span></td>
      </tr>`;
    })
    .join('\n');

  const galleryCards = okEntries
    .map((e) => {
      const d = e.description!;
      const k = e.kernel!;
      const rm = e.randomMeasure!;
      const im = e.idleMeasure!;
      const switches: string[] = [];
      if (d.variations.difficultyLeftUsed) switches.push('Diff-L');
      if (d.variations.difficultyRightUsed) switches.push('Diff-R');
      if (d.variations.bwSwitchUsed) switches.push('B&W');
      const posCands = d.memory.candidates.filter((c) => c.role === 'position_x' || c.role === 'position_y');
      const bcdCands = d.memory.candidates.filter((c) => c.role === 'score_bcd');
      const oddNote =
        e.oddFramesSample && e.oddFramesSample.length > 0
          ? `<div class="warn-box">Odd scanline frames: ${e.oddFramesSample.map((o) => `frame ${o.frame} (${o.scanlines} lines)`).join(', ')}</div>`
          : '';
      const manualNote = d.manual?.objective
        ? `<p class="manual-obj"><strong>Manual:</strong> ${esc(d.manual.objective)}</p>`
        : '';

      return `
      <article class="game-card" id="card-${esc(e.slug)}" data-search="${esc(`${e.slug} ${d.rom.name} ${k.classification.family} ${k.classification.tags.join(' ')}`.toLowerCase())}">
        <div class="card-header">
          <div>
            <h3>${esc(e.slug)}</h3>
            <div class="sub">${esc(d.rom.name)} &middot; ${Math.round(d.rom.size / 1024)}K &middot; ${esc(d.rom.cartridge)} &middot; ${d.memory.ramSize}B RAM</div>
          </div>
          <span class="status-pill ${rm.frameHealth.clean262 ? 'clean' : 'odd'}">${rm.frameHealth.clean262 ? 'Clean 262' : `${rm.frameHealth.minScanlines}-${rm.frameHealth.maxScanlines} (${rm.frameHealth.oddFrameCount} odd)`}</span>
        </div>
        ${e.contactSheetRel ? `<div class="sheet-wrap"><img src="${esc(e.contactSheetRel)}" alt="Keyframes for ${esc(e.slug)}" loading="lazy" /></div>` : ''}
        <p class="kernel-summary">${esc(k.classification.summary)}</p>
        ${manualNote}
        ${oddNote}
        <div class="tag-row">${k.classification.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>
        <dl class="kv-grid">
          <div><dt>Start / Select</dt><dd>${esc(startText(d))} / ${d.variations.selectCount} mode${d.variations.selectCount === 1 ? '' : 's'}</dd></div>
          <div><dt>Controls</dt><dd>${esc(d.controls.activeInputs.join(', ') || 'none')}${switches.length ? ` (${switches.join(', ')})` : ''}</dd></div>
          <div><dt>Responsiveness</dt><dd>${esc(latencyText(rm))}</dd></div>
          <div><dt>Visuals</dt><dd>contrast ${rm.visual.meanLumaContrast.toFixed(3)}, lit ${Math.round(rm.visual.meanLitFraction * 100)}%, flicker ${(rm.visual.meanFlickerRatio * 100).toFixed(2)}%</dd></div>
          <div><dt>Idle vs random</dt><dd>screens ${im.visual.uniqueScreens} &rarr; ${rm.visual.uniqueScreens}, activity ${im.pacing.meanPixelDiff} &rarr; ${rm.pacing.meanPixelDiff} px/f</dd></div>
          <div><dt>RAM candidates</dt><dd>${posCands.length} position, ${bcdCands.length} BCD score (${d.memory.candidates.length} total)</dd></div>
        </dl>
      </article>`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(summary.title)} - Cartographer report</title>
<style>
  :root {
    --bg: #111318;
    --panel: #191d26;
    --panel-alt: #202633;
    --border: #2c3445;
    --text: #e8ecf4;
    --muted: #98a3b8;
    --accent: #f0a43a;
    --ok: #38c172;
    --warn: #e06c75;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font-family: var(--sans); line-height: 1.45; }
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
  header { padding: 28px 32px 18px; border-bottom: 1px solid var(--border); background: #141821; }
  header h1 { margin: 0 0 6px; font-size: 24px; font-weight: 700; }
  header p { margin: 0; color: var(--muted); font-size: 14px; }
  main { max-width: 1440px; margin: 0 auto; padding: 24px 32px 64px; }
  h2 { font-size: 18px; margin: 28px 0 12px; font-weight: 600; }
  .kpi-strip { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 24px; }
  .kpi { background: var(--panel); border: 1px solid var(--border); border-radius: 8px; padding: 14px 16px; }
  .kpi .val { font-size: 26px; font-weight: 700; font-family: var(--mono); color: var(--accent); }
  .kpi .lbl { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; margin-top: 2px; }
  .clusters { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 12px; }
  .cluster-card { background: var(--panel); border: 1px solid var(--border); border-radius: 8px; padding: 14px 16px; }
  .cluster-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
  .cluster-name { font-weight: 600; font-size: 14px; }
  .badge { background: var(--panel-alt); border: 1px solid var(--border); border-radius: 999px; padding: 2px 9px; font-size: 12px; font-family: var(--mono); color: var(--accent); white-space: nowrap; }
  .cluster-meta { font-size: 12px; color: var(--muted); margin: 4px 0 8px; font-family: var(--mono); }
  .cluster-games { font-size: 13px; margin-top: 8px; }
  .tag-row { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0; }
  .tag { background: var(--panel-alt); color: #c7d2e8; border: 1px solid var(--border); border-radius: 4px; padding: 1px 7px; font-size: 11px; font-family: var(--mono); }
  .toolbar { display: flex; align-items: center; gap: 12px; margin: 12px 0; flex-wrap: wrap; }
  .toolbar input { background: var(--panel); border: 1px solid var(--border); color: var(--text); border-radius: 6px; padding: 8px 12px; font-size: 14px; width: 320px; max-width: 100%; }
  .toolbar .hint { color: var(--muted); font-size: 13px; }
  .table-wrap { overflow-x: auto; border: 1px solid var(--border); border-radius: 8px; background: var(--panel); }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { padding: 9px 10px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
  th { background: var(--panel-alt); color: var(--muted); font-weight: 600; cursor: pointer; user-select: none; white-space: nowrap; }
  th:hover { color: var(--text); }
  th.sorted-asc::after { content: " ▲"; color: var(--accent); }
  th.sorted-desc::after { content: " ▼"; color: var(--accent); }
  tr:hover td { background: rgba(255, 255, 255, 0.02); }
  .sub { font-size: 11px; color: var(--muted); font-family: var(--mono); }
  .ok-pill { color: var(--ok); font-family: var(--mono); }
  .warn-pill { color: var(--warn); font-family: var(--mono); }
  .err-cell { color: var(--warn); }
  .fam-text { font-size: 12px; }
  .gallery { display: grid; grid-template-columns: repeat(auto-fill, minmax(460px, 1fr)); gap: 16px; }
  .game-card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 16px; }
  .card-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 10px; }
  .card-header h3 { margin: 0 0 2px; font-size: 16px; }
  .status-pill { font-size: 11px; font-family: var(--mono); padding: 3px 9px; border-radius: 999px; white-space: nowrap; }
  .status-pill.clean { background: rgba(56, 193, 114, 0.15); color: var(--ok); border: 1px solid rgba(56, 193, 114, 0.4); }
  .status-pill.odd { background: rgba(224, 108, 117, 0.15); color: var(--warn); border: 1px solid rgba(224, 108, 117, 0.4); }
  .sheet-wrap { background: #0a0c10; border: 1px solid var(--border); border-radius: 6px; padding: 6px; margin: 10px 0; text-align: center; }
  .sheet-wrap img { max-width: 100%; height: auto; image-rendering: pixelated; display: block; margin: 0 auto; }
  .kernel-summary { font-size: 13px; color: #cfd8ea; margin: 8px 0; }
  .manual-obj { font-size: 13px; color: var(--muted); margin: 6px 0; }
  .warn-box { background: rgba(224, 108, 117, 0.12); border: 1px solid rgba(224, 108, 117, 0.35); color: #f5b7bc; border-radius: 6px; padding: 6px 10px; font-size: 12px; font-family: var(--mono); margin: 8px 0; }
  .kv-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 14px; margin: 12px 0 0; font-size: 12px; }
  .kv-grid dt { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.03em; }
  .kv-grid dd { margin: 2px 0 0; font-family: var(--mono); color: var(--text); }
  footer { margin-top: 40px; padding-top: 16px; border-top: 1px solid var(--border); color: var(--muted); font-size: 12px; }
  @media (max-width: 600px) { .gallery { grid-template-columns: 1fr; } .kv-grid { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<header>
  <h1>${esc(summary.title)}</h1>
  <p>Generated by Cartographer on ${esc(summary.generatedAt)}. All measures are raw emulator numbers; meanings stay hypotheses until checked against people playing.</p>
</header>
<main>
  <section class="kpi-strip">
    <div class="kpi"><div class="val">${summary.succeeded}/${summary.totalRoms}</div><div class="lbl">ROMs analysed</div></div>
    <div class="kpi"><div class="val">${summary.clean262Count}</div><div class="lbl">Clean 262-line</div></div>
    <div class="kpi"><div class="val">${summary.clusters.length}</div><div class="lbl">Kernel families</div></div>
    <div class="kpi"><div class="val">${esc(medLat)}</div><div class="lbl">Median latency</div></div>
    <div class="kpi"><div class="val">${esc(avgContrast)}</div><div class="lbl">Mean contrast</div></div>
  </section>

  <h2>Kernel families</h2>
  <section class="clusters">
    ${clusterCards}
  </section>

  <h2>Comparison table</h2>
  <div class="toolbar">
    <input id="filter" type="search" placeholder="Filter by game, cartridge, kernel or tag..." />
    <span class="hint">Click any column heading to sort.</span>
  </div>
  <div class="table-wrap">
    <table id="metrics-table">
      <thead>
        <tr>
          <th data-type="str">ROM</th>
          <th data-type="num">Size</th>
          <th data-type="str">Start</th>
          <th data-type="num">Select</th>
          <th data-type="num">Inputs</th>
          <th data-type="num">Scanlines</th>
          <th data-type="num">Latency</th>
          <th data-type="num">Contrast</th>
          <th data-type="num">Flicker</th>
          <th data-type="num">Audio</th>
          <th data-type="num">Screens (idle&rarr;rand)</th>
          <th data-type="num">Activity px/f</th>
          <th data-type="str">Kernel family</th>
        </tr>
      </thead>
      <tbody>
        ${tableRows}
      </tbody>
    </table>
  </div>

  <h2>Cartridge contact sheets and details</h2>
  <section class="gallery">
    ${galleryCards}
  </section>

  <footer>
    Cartographer offline report (${esc(summary.schema)}). Companion JSON data is in <code>summary.json</code> and per-game folders under <code>games/</code>.
  </footer>
</main>
<script>
  const filterInput = document.getElementById('filter');
  const tbody = document.querySelector('#metrics-table tbody');
  const cards = [...document.querySelectorAll('.game-card')];
  filterInput.addEventListener('input', () => {
    const q = filterInput.value.trim().toLowerCase();
    for (const tr of tbody.querySelectorAll('tr')) {
      tr.style.display = !q || (tr.dataset.search || '').includes(q) ? '' : 'none';
    }
    for (const c of cards) {
      c.style.display = !q || (c.dataset.search || '').includes(q) ? '' : 'none';
    }
  });

  const headers = [...document.querySelectorAll('#metrics-table th')];
  headers.forEach((th, colIdx) => {
    th.addEventListener('click', () => {
      const asc = !th.classList.contains('sorted-asc');
      headers.forEach((h) => h.classList.remove('sorted-asc', 'sorted-desc'));
      th.classList.add(asc ? 'sorted-asc' : 'sorted-desc');
      const isNum = th.dataset.type === 'num';
      const rows = [...tbody.querySelectorAll('tr')];
      rows.sort((a, b) => {
        const ac = a.children[colIdx]?.dataset.sort ?? '';
        const bc = b.children[colIdx]?.dataset.sort ?? '';
        const cmp = isNum ? (Number(ac) || 0) - (Number(bc) || 0) : ac.localeCompare(bc);
        return asc ? cmp : -cmp;
      });
      rows.forEach((r) => tbody.appendChild(r));
    });
  });
</script>
</body>
</html>
`;
}

export async function runBatch(options: BatchOptions): Promise<BatchSummary> {
  const romPaths = discoverRoms(options.inputs, options.recursive ?? false, options.maxRoms ?? 100);
  if (romPaths.length === 0) {
    throw new Error('No .bin or .a26 ROM files found in the given inputs.');
  }

  const outDir = path.resolve(options.outDir);
  fs.mkdirSync(outDir, { recursive: true });

  const frames = options.frames ?? 240;
  const seed = options.seed ?? 1;
  const usedSlugs = new Set<string>();
  const entries: BatchRomEntry[] = [];

  for (let i = 0; i < romPaths.length; i++) {
    const romPath = romPaths[i];
    const slug = makeSlug(romPath, usedSlugs);
    const gameDir = path.join(outDir, 'games', slug);
    fs.mkdirSync(gameDir, { recursive: true });
    const t0 = performance.now();

    try {
      const symPath = findCompanionSym(romPath);
      let desc = await probeRom({
        romPath,
        symPath,
        cartridgeType: options.cartridgeType,
        gopher2600Path: options.gopher2600Path,
        stellaPath: options.stellaPath,
      });

      if (options.withManuals) {
        const manualPath = findCompanionManual(romPath);
        if (manualPath) {
          const readRes = await readManualWithStats({
            source: manualPath,
            description: desc,
            doclingUrl: options.doclingUrl,
          });
          desc = readRes.description;
        }
      }

      const kernel = await analyzeKernel({
        romPath,
        description: desc,
        cartridgeType: options.cartridgeType,
        sampleFrames: 20,
      });

      const keyframesDir = path.join(gameDir, 'keyframes');
      const idleTrace = await playRom({
        romPath,
        description: desc,
        cartridgeType: options.cartridgeType,
        player: 'idle',
        frames,
        seed,
      });
      const randomTrace = await playRom({
        romPath,
        description: desc,
        cartridgeType: options.cartridgeType,
        player: 'random',
        frames,
        seed,
        keyframesDir,
      });

      const measured = measureTraces([idleTrace, randomTrace]);
      const elapsedSec = Number(((performance.now() - t0) / 1000).toFixed(1));

      fs.writeFileSync(path.join(gameDir, 'description.json'), JSON.stringify(desc, null, 2) + '\n', 'utf8');
      fs.writeFileSync(path.join(gameDir, 'kernel.json'), JSON.stringify(kernel, null, 2) + '\n', 'utf8');
      fs.writeFileSync(path.join(gameDir, 'idle.trace.json'), JSON.stringify(idleTrace, null, 2) + '\n', 'utf8');
      fs.writeFileSync(path.join(gameDir, 'random.trace.json'), JSON.stringify(randomTrace, null, 2) + '\n', 'utf8');

      const sheetAbs = path.join(keyframesDir, 'contact-sheet.png');
      const contactSheetRel = fs.existsSync(sheetAbs) ? `games/${slug}/keyframes/contact-sheet.png` : undefined;

      const entry: BatchRomEntry = {
        slug,
        name: path.basename(romPath),
        romPath,
        ok: true,
        elapsedSec,
        description: desc,
        kernel,
        idleMeasure: measured.traces[0],
        randomMeasure: measured.traces[1],
        contactSheetRel,
        oddFramesSample: randomTrace.timing.oddFrames.slice(0, 6),
      };
      entries.push(entry);
      options.onProgress?.(
        `[${i + 1}/${romPaths.length}] ${slug} (${elapsedSec}s): ${kernel.classification.family} | ` +
          `${measured.traces[1].frameHealth.clean262 ? 'clean 262' : `${measured.traces[1].frameHealth.oddFrameCount} odd`}`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      entries.push({
        slug,
        name: path.basename(romPath),
        romPath,
        ok: false,
        error: msg,
        elapsedSec: Number(((performance.now() - t0) / 1000).toFixed(1)),
      });
      options.onProgress?.(`[${i + 1}/${romPaths.length}] ${slug}: ERROR (${msg})`);
    }
  }

  const succeeded = entries.filter((e) => e.ok).length;
  const clean262Count = entries.filter((e) => e.ok && e.randomMeasure?.frameHealth.clean262).length;
  const clusters = buildClusters(entries);

  const summary: BatchSummary = {
    schema: BATCH_SCHEMA,
    title: options.title ?? 'Cartographer batch report',
    generatedAt: new Date().toISOString().slice(0, 19).replace('T', ' ') + ' UTC',
    totalRoms: entries.length,
    succeeded,
    failed: entries.length - succeeded,
    clean262Count,
    clusters,
    entries,
  };

  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(outDir, 'index.html'), renderBatchHtml(summary), 'utf8');

  return summary;
}
