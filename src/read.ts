// Cartographer `read`: ingests a game manual from:
//   - local Markdown or plain text (.md, .txt)
//   - cached Docling result JSON (.docling.json / result.json)
//   - lens-extract output JSON (.extract.json), preserving OCR span reporting
//   - PDF/DOCX/HTML files or URLs via a Docling Serve async API
//     (Bearer auth from DOCLING_TOKEN env var only; never written or logged)
//
// Extracts title, objective, controls and variation tables, merges them into
// description.json, cross-checks claims against `probe` facts, and can emit a
// Hey Stella control profile (.toml).
import fs from 'node:fs';
import path from 'node:path';
import {
  DESCRIPTION_SCHEMA,
  type GameDescription,
  type InputName,
  type ManualCheck,
  type ManualConflict,
  type VariationMode,
} from './types.js';

export interface ReadOptions {
  source: string;
  description?: GameDescription;
  doclingUrl?: string;
  forceOcr?: boolean;
  noCache?: boolean;
  pollWaitSeconds?: number;
  maxPollAttempts?: number;
  pollIntervalMs?: number;
  useLlm?: boolean;
  llmUrl?: string;
  llmModel?: string;
}

export interface ExtractionStats {
  sourceKind: 'markdown' | 'docling_cache' | 'docling_remote' | 'lens_extract';
  cachePath?: string;
  pageCount?: number;
  errors?: string[];
  ocrSpanCount?: number;
  ocrPages?: number[];
}

export interface ReadResult {
  description: GameDescription;
  stats: ExtractionStats;
}

export interface ParsedManual {
  title?: string;
  objective?: string;
  controlMeanings: Partial<Record<InputName, string>>;
  mentionsJoystick: boolean;
  mentionsPaddle: boolean;
  mentionsFire: boolean;
  mentionsSelect: boolean;
  mentionsReset: boolean;
  mentionsDifficulty: boolean;
  mentionsBw: boolean;
  variations: Array<{ id: number; name: string; notes?: string }>;
  notes: string[];
}

interface DoclingResultJson {
  status?: string;
  errors?: unknown[];
  document?: {
    md_content?: string;
    text_content?: string;
    json_content?: {
      pages?: Record<string, unknown> | unknown[];
      texts?: Array<{ label?: string; text?: string; content_layer?: string }>;
    };
  };
  md_content?: string;
  markdown?: string;
}

interface LensExtractSpan {
  page?: number;
  label?: string;
  origin?: string;
  layer?: string;
  text?: string;
  start?: number;
  end?: number;
}

interface LensExtractJson {
  text?: string;
  pages?: unknown[];
  page_count?: number;
  units?: LensExtractSpan[];
  spans?: LensExtractSpan[];
}

function doclingAuthHeaders(): Record<string, string> {
  const token = process.env.DOCLING_TOKEN;
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Checks GET /health on a Docling server using DOCLING_TOKEN from the environment. */
export async function checkDoclingHealth(doclingUrl: string): Promise<{ ok: boolean; status: number; body: string }> {
  const base = doclingUrl.replace(/\/+$/, '');
  const resp = await fetch(`${base}/health`, {
    method: 'GET',
    headers: doclingAuthHeaders(),
  });
  const body = await resp.text();
  return { ok: resp.ok && body.includes('ok'), status: resp.status, body: body.trim() };
}

function countDoclingPages(json: DoclingResultJson): number | undefined {
  const pages = json.document?.json_content?.pages;
  if (!pages) return undefined;
  if (Array.isArray(pages)) return pages.length;
  if (typeof pages === 'object') return Object.keys(pages).length;
  return undefined;
}

function extractMarkdownFromDoclingJson(json: DoclingResultJson): string {
  const md = json.document?.md_content ?? json.md_content ?? json.markdown ?? json.document?.text_content;
  if (typeof md === 'string' && md.trim().length > 0) return md;
  throw new Error('Docling result JSON does not contain document.md_content.');
}

function extractErrors(json: DoclingResultJson): string[] {
  if (!Array.isArray(json.errors)) return [];
  return json.errors.map((e) => (typeof e === 'string' ? e : JSON.stringify(e)));
}

/** Converts a PDF/DOCX/HTML file or URL using Docling Serve's async submit -> poll -> result API. */
export async function convertWithDoclingAsync(
  source: string,
  doclingUrl: string,
  opts: { forceOcr?: boolean; pollWaitSeconds?: number; maxPollAttempts?: number; pollIntervalMs?: number } = {},
): Promise<{ markdown: string; rawResult: DoclingResultJson; stats: ExtractionStats }> {
  const base = doclingUrl.replace(/\/+$/, '');
  const headers = doclingAuthHeaders();
  const isUrl = /^https?:\/\//i.test(source);
  const pollWait = opts.pollWaitSeconds ?? 20;
  const maxPolls = opts.maxPollAttempts ?? 90;
  const minPollIntervalMs = opts.pollIntervalMs ?? 1500;

  // 1. Verify server health before uploading.
  const health = await checkDoclingHealth(base);
  if (!health.ok) {
    throw new Error(`Docling health check failed (HTTP ${health.status}): ${health.body.slice(0, 200)}`);
  }

  // 2. Submit async conversion task.
  let submitResp: Response;
  if (isUrl) {
    submitResp = await fetch(`${base}/v1/convert/source/async`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        sources: [{ kind: 'http', url: source }],
        options: {
          to_formats: ['json', 'md'],
          image_export_mode: 'placeholder',
          do_ocr: true,
          ...(opts.forceOcr ? { force_ocr: true } : {}),
        },
      }),
    });
  } else {
    const fileBuf = fs.readFileSync(source);
    const form = new FormData();
    form.append('files', new Blob([fileBuf]), path.basename(source));
    form.append('to_formats', 'json');
    form.append('to_formats', 'md');
    form.append('image_export_mode', 'placeholder');
    if (opts.forceOcr) form.append('force_ocr', 'true');
    submitResp = await fetch(`${base}/v1/convert/file/async`, {
      method: 'POST',
      headers,
      body: form,
    });
  }

  if (!submitResp.ok) {
    const errText = await submitResp.text().catch(() => '');
    throw new Error(`Docling submit failed (HTTP ${submitResp.status}): ${errText.slice(0, 200)}`);
  }

  const submitJson = (await submitResp.json()) as { task_id?: string };
  if (!submitJson.task_id) {
    throw new Error('Docling async submit did not return a task_id.');
  }
  const taskId = submitJson.task_id;

  // 3. Poll until task_status is success or failure (with minimum backoff if server returns immediately).
  for (let attempt = 0; attempt < maxPolls; attempt++) {
    const pollStart = performance.now();
    const pollResp = await fetch(`${base}/v1/status/poll/${encodeURIComponent(taskId)}?wait=${pollWait}`, {
      method: 'GET',
      headers,
    });
    if (!pollResp.ok) {
      const errText = await pollResp.text().catch(() => '');
      throw new Error(`Docling poll failed (HTTP ${pollResp.status}): ${errText.slice(0, 200)}`);
    }
    const statusJson = (await pollResp.json()) as { task_status?: string; error?: string };
    const status = (statusJson.task_status ?? '').toLowerCase();
    if (status === 'success') break;
    if (status === 'failure') {
      throw new Error(`Docling task ${taskId} failed: ${JSON.stringify(statusJson)}`);
    }
    if (attempt === maxPolls - 1) {
      throw new Error(`Docling task ${taskId} timed out after ${maxPolls} polls (last status: ${status || 'unknown'}).`);
    }
    const elapsed = performance.now() - pollStart;
    if (elapsed < minPollIntervalMs) {
      await new Promise((r) => setTimeout(r, Math.ceil(minPollIntervalMs - elapsed)));
    }
  }

  // 4. Fetch final result JSON.
  const resultResp = await fetch(`${base}/v1/result/${encodeURIComponent(taskId)}`, {
    method: 'GET',
    headers,
  });
  if (!resultResp.ok) {
    const errText = await resultResp.text().catch(() => '');
    throw new Error(`Docling result fetch failed (HTTP ${resultResp.status}): ${errText.slice(0, 200)}`);
  }

  const rawResult = (await resultResp.json()) as DoclingResultJson;
  const markdown = extractMarkdownFromDoclingJson(rawResult);
  const stats: ExtractionStats = {
    sourceKind: 'docling_remote',
    pageCount: countDoclingPages(rawResult),
    errors: extractErrors(rawResult),
  };

  return { markdown, rawResult, stats };
}

/** Converts a lens-extract .extract.json document into clean Markdown + OCR span statistics. */
export function loadLensExtractJson(json: LensExtractJson): { markdown: string; stats: ExtractionStats } {
  const fullText = typeof json.text === 'string' ? json.text : '';
  const spans = Array.isArray(json.units) ? json.units : Array.isArray(json.spans) ? json.spans : [];
  const mdLines: string[] = [];
  const ocrPages = new Set<number>();
  const allPages = new Set<number>();
  let ocrSpanCount = 0;

  for (const span of spans) {
    if (typeof span.page === 'number') allPages.add(span.page);
    if (span.layer && span.layer !== 'body') continue;
    if (span.label === 'page_header' || span.label === 'page_footer') continue;

    const text = (
      typeof span.text === 'string'
        ? span.text
        : typeof span.start === 'number' && typeof span.end === 'number'
          ? fullText.slice(span.start, span.end)
          : ''
    ).trim();
    if (!text) continue;

    if (span.origin === 'ocr') {
      ocrSpanCount++;
      if (typeof span.page === 'number') ocrPages.add(span.page);
    }

    if (span.label === 'title') mdLines.push(`# ${text}`, '');
    else if (span.label === 'section_header') mdLines.push(`## ${text}`, '');
    else if (span.label === 'list_item') mdLines.push(`- ${text}`);
    else if (span.label === 'table_row') mdLines.push(`| ${text} |`);
    else mdLines.push(text, '');
  }

  const pageCount =
    typeof json.page_count === 'number'
      ? json.page_count
      : Array.isArray(json.pages)
        ? json.pages.length
        : allPages.size > 0
          ? Math.max(...allPages)
          : undefined;

  return {
    markdown: mdLines.length > 0 ? mdLines.join('\n') : fullText,
    stats: {
      sourceKind: 'lens_extract',
      pageCount,
      ocrSpanCount,
      ocrPages: [...ocrPages].sort((a, b) => a - b),
    },
  };
}

function defaultCachePathForFile(filePath: string): string {
  const parsed = path.parse(filePath);
  return path.join(parsed.dir, `${parsed.name}.docling.json`);
}

/** Loads manual text from .md/.txt, cached .docling.json, lens-extract .extract.json, or remote Docling API. */
export async function loadManualMarkdown(
  source: string,
  options: {
    doclingUrl?: string;
    forceOcr?: boolean;
    noCache?: boolean;
    pollWaitSeconds?: number;
    maxPollAttempts?: number;
    pollIntervalMs?: number;
  } = {},
): Promise<{ markdown: string; stats: ExtractionStats }> {
  const isUrl = /^https?:\/\//i.test(source);
  const ext = isUrl ? '' : path.extname(source).toLowerCase();

  // 1. Plain local Markdown / text
  if (!isUrl && (ext === '.md' || ext === '.txt' || ext === '.markdown' || ext === '.rst')) {
    return {
      markdown: fs.readFileSync(source, 'utf8'),
      stats: { sourceKind: 'markdown' },
    };
  }

  // 2. Existing JSON extraction file (either lens-extract .extract.json or Docling result JSON)
  if (!isUrl && ext === '.json') {
    const raw = JSON.parse(fs.readFileSync(source, 'utf8')) as DoclingResultJson & LensExtractJson;
    if (Array.isArray(raw.units) || Array.isArray(raw.spans)) {
      return loadLensExtractJson(raw);
    }
    return {
      markdown: extractMarkdownFromDoclingJson(raw),
      stats: {
        sourceKind: 'docling_cache',
        cachePath: source,
        pageCount: countDoclingPages(raw),
        errors: extractErrors(raw),
      },
    };
  }

  // 3. Check for a cached <name>.docling.json beside a local PDF/document before uploading again.
  if (!isUrl && !options.noCache && !options.forceOcr) {
    const cachePath = defaultCachePathForFile(source);
    if (fs.existsSync(cachePath)) {
      const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as DoclingResultJson;
      return {
        markdown: extractMarkdownFromDoclingJson(cached),
        stats: {
          sourceKind: 'docling_cache',
          cachePath,
          pageCount: countDoclingPages(cached),
          errors: extractErrors(cached),
        },
      };
    }
  }

  // 4. Remote Docling async API
  const serverUrl = options.doclingUrl ?? process.env.DOCLING_URL;
  if (!serverUrl) {
    throw new Error(
      `Source "${source}" requires Docling conversion. Pass --docling-url <url> or set DOCLING_URL (and DOCLING_TOKEN if required), ` +
        `or provide a local .md/.txt/.extract.json/.docling.json file.`,
    );
  }

  const converted = await convertWithDoclingAsync(source, serverUrl, options);

  // Save result.json next to local PDF so we never re-convert the same PDF twice.
  if (!isUrl) {
    const cachePath = defaultCachePathForFile(source);
    fs.writeFileSync(cachePath, JSON.stringify(converted.rawResult, null, 2) + '\n', 'utf8');
    converted.stats.cachePath = cachePath;
  }

  return { markdown: converted.markdown, stats: converted.stats };
}

/** Deterministic parser that extracts title, objective, controls and variations from Markdown. */
export function parseManualMarkdown(markdown: string): ParsedManual {
  const lines = markdown.split(/\r?\n/);
  let title: string | undefined;
  let objective: string | undefined;
  const controlMeanings: Partial<Record<InputName, string>> = {};
  const variations: Array<{ id: number; name: string; notes?: string }> = [];
  const notes: string[] = [];

  const lowerAll = markdown.toLowerCase();
  const mentionsJoystick = /\b(joystick|stick|d-pad)\b/i.test(lowerAll);
  const mentionsPaddle = /\bpaddle(s)?\b/i.test(lowerAll);
  const mentionsFire = /\b(fire|button|shoot|jump|action button)\b/i.test(lowerAll);
  const mentionsSelect = /\b(game\s+select|select\s+switch|select\s+button)\b/i.test(lowerAll);
  const mentionsReset = /\b(game\s+reset|reset\s+switch|reset\s+button)\b/i.test(lowerAll);
  const mentionsDifficulty = /\bdifficulty\s+(switch|a|b)\b/i.test(lowerAll);
  const mentionsBw = /\b(b\s*&\s*w|black\s+and\s+white|tv\s+type|colour\/b&w|color\/b&w)\b/i.test(lowerAll);

  // Extract first H1 heading as title.
  for (const raw of lines) {
    const m = raw.match(/^#\s+(.+)$/);
    if (m) {
      title = m[1].trim();
      break;
    }
  }

  let section = '';
  const introParagraphs: string[] = [];
  const objectiveParagraphs: string[] = [];

  const inputPatterns: Array<{ input: InputName; regex: RegExp }> = [
    { input: 'left', regex: /\b(?:joystick\s+)?left\b/i },
    { input: 'right', regex: /\b(?:joystick\s+)?right\b/i },
    { input: 'up', regex: /\b(?:joystick\s+)?up\b/i },
    { input: 'down', regex: /\b(?:joystick\s+)?down\b/i },
    { input: 'fire', regex: /\b(?:fire(?:\s+button)?|red\s+button|button)\b/i },
    { input: 'reset', regex: /\b(?:game\s+)?reset\b/i },
    { input: 'select', regex: /\b(?:game\s+)?select\b/i },
  ];

  const cleanCell = (s: string) => s.replace(/[*_`]/g, '').trim();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    const heading = line.match(/^#{1,4}\s+(.+)$/);
    if (heading) {
      section = heading[1].toLowerCase();
      continue;
    }

    const inControlsSection = /control|joystick|button|switch|how to play|playing|keys/.test(section);
    const inVariationsSection = /variation|mode|difficulty|level|game\s+select|option/.test(section);
    const inObjectiveSection = /objective|goal|about|overview|story|how to play|your job|the game/.test(section);

    if (!line.startsWith('|') && !line.startsWith('-') && !line.startsWith('*') && line.length >= 25) {
      if (inObjectiveSection && objectiveParagraphs.length < 2) objectiveParagraphs.push(cleanCell(line));
      else if (!section && introParagraphs.length < 2) introParagraphs.push(cleanCell(line));
    }

    if (line.startsWith('|') && line.endsWith('|')) {
      const cells = line
        .slice(1, -1)
        .split('|')
        .map(cleanCell);
      if (cells.every((c) => /^[-:]+$/.test(c) || c === '')) continue;

      if (cells.length >= 2) {
        const first = cells[0];
        const second = cells[1];

        if (inControlsSection || /^(left|right|up|down|fire|reset|select|stick)/i.test(first)) {
          for (const pat of inputPatterns) {
            if (
              pat.regex.test(first) &&
              !controlMeanings[pat.input] &&
              second.length > 0 &&
              !/^(action|meaning|effect|does)$/i.test(second)
            ) {
              controlMeanings[pat.input] = second;
            }
          }
        }

        if (inVariationsSection) {
          const numMatch = first.match(/^(?:game\s*)?(\d+)$/i);
          if (numMatch && second.length > 0 && !/^(name|mode|variation|description)$/i.test(second)) {
            variations.push({
              id: Number(numMatch[1]),
              name: second,
              ...(cells[2] ? { notes: cells[2] } : {}),
            });
          } else if (/^(easy|normal|hard|novice|expert|standard|practice|1\s*player|2\s*player)/i.test(first)) {
            variations.push({
              id: variations.length + 1,
              name: first,
              ...(second ? { notes: second } : {}),
            });
          }
        }
      }
      continue;
    }

    const bulletMatch = line.match(/^[-*]\s+(?:\*\*([^*]+)\*\*|([^:]{2,32}))\s*[:\-]\s*(.+)$/);
    if (bulletMatch) {
      const label = cleanCell(bulletMatch[1] ?? bulletMatch[2]);
      const desc = cleanCell(bulletMatch[3]);
      if (inControlsSection || /^(left|right|up|down|fire|reset|select|joystick|stick)/i.test(label)) {
        for (const pat of inputPatterns) {
          if (pat.regex.test(label) && !controlMeanings[pat.input]) {
            controlMeanings[pat.input] = desc;
          }
        }
      }
      if (inVariationsSection) {
        const numMatch = label.match(/^(?:game|mode|variation)\s*(\d+)/i);
        if (numMatch) {
          variations.push({ id: Number(numMatch[1]), name: desc });
        } else if (/^(easy|normal|hard|level\s*\d)/i.test(label)) {
          variations.push({ id: variations.length + 1, name: label, notes: desc });
        }
      }
    }
  }

  objective = objectiveParagraphs[0] ?? introParagraphs[0];
  if (mentionsDifficulty) notes.push('Manual mentions console difficulty switches.');
  if (mentionsBw) notes.push('Manual mentions TV Type (Color / B&W) switch.');

  return {
    title,
    objective,
    controlMeanings,
    mentionsJoystick,
    mentionsPaddle,
    mentionsFire,
    mentionsSelect,
    mentionsReset,
    mentionsDifficulty,
    mentionsBw,
    variations,
    notes,
  };
}

/** Cross-checks parsed manual claims against hardware & dynamic facts from `probe`. */
export function crossCheckManual(parsed: ParsedManual, desc: GameDescription): ManualCheck[] {
  const checks: ManualCheck[] = [];
  const reads = new Set(desc.hardware.reads);

  if (parsed.mentionsJoystick) {
    const ok = reads.has('SWCHA') || desc.controls.port0 === 'joystick';
    checks.push({
      claim: 'Joystick control',
      status: ok ? 'matched' : 'mismatch',
      detail: ok ? 'ROM reads SWCHA / joystick0.' : 'Manual mentions joystick, but probe did not see SWCHA reads.',
    });
  }

  if (parsed.mentionsPaddle) {
    const ok = desc.hardware.usesPaddles;
    checks.push({
      claim: 'Paddle control',
      status: ok ? 'matched' : 'mismatch',
      detail: ok ? 'ROM reads paddle registers (INPT0-3).' : 'Manual mentions paddles, but ROM does not read INPT0-3.',
    });
  }

  if (parsed.mentionsFire) {
    const ok = reads.has('INPT4') || reads.has('INPT5') || desc.controls.activeInputs.includes('fire');
    checks.push({
      claim: 'Fire button',
      status: ok ? 'matched' : 'mismatch',
      detail: ok ? 'ROM reads INPT4/INPT5 or responds to fire.' : 'Manual mentions fire button, but probe saw no fire activity.',
    });
  }

  if (parsed.mentionsDifficulty) {
    const ok = desc.variations.difficultyLeftUsed || desc.variations.difficultyRightUsed || desc.hardware.usesSwitches;
    checks.push({
      claim: 'Difficulty switches',
      status: ok ? 'matched' : 'unverified',
      detail:
        desc.variations.difficultyLeftUsed || desc.variations.difficultyRightUsed
          ? 'ROM uses difficulty switch bits in SWCHB.'
          : 'ROM reads SWCHB, though probe did not isolate a difficulty diff.',
    });
  }

  if (parsed.variations.length > 0) {
    const matched = desc.variations.selectCount === parsed.variations.length;
    checks.push({
      claim: `${parsed.variations.length} game variations`,
      status: matched ? 'matched' : 'unverified',
      detail: matched
        ? `Probe SELECT cycle matched (${desc.variations.selectCount}).`
        : `Manual lists ${parsed.variations.length} modes; probe SELECT cycle saw ${desc.variations.selectCount}.`,
    });
  }

  return checks;
}

export interface LlmExtractedManual {
  title?: string;
  genre?: string;
  objective?: string;
  controls?: Array<{ input: InputName; meaning: string; quote: string }>;
  variations?: Array<{ id: number; name: string; notes?: string; quote: string }>;
  scoringRules?: Array<{ rule: string; quote: string }>;
  hints?: Array<{ hint: string; quote: string }>;
}

function normalizeForQuoteCheck(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Verifies whether an LLM-cited quote actually appears in the source Markdown. */
export function isQuoteGrounded(quote: string | undefined, markdown: string): boolean {
  if (!quote) return false;
  const normQuote = normalizeForQuoteCheck(quote);
  if (normQuote.length < 6) return false;
  const normDoc = normalizeForQuoteCheck(markdown);
  if (normDoc.includes(normQuote)) return true;
  // Allow slight OCR/Markdown punctuation differences by checking longest 4-word contiguous span.
  const words = normQuote.split(' ');
  if (words.length >= 5) {
    const window = words.slice(0, 4).join(' ');
    if (normDoc.includes(window)) return true;
  }
  return false;
}

/** Optional LLM extractor (Decision 3: reads documentation only, never plays). */
export async function extractManualWithLlm(
  markdown: string,
  opts: { llmUrl?: string; llmModel?: string } = {},
): Promise<LlmExtractedManual> {
  const truncated = markdown.slice(0, 24000);
  const prompt = `Extract structured Atari 2600 game manual data as strict JSON only (no markdown fences).
For EVERY control, variation, scoring rule, and hint, include a short verbatim "quote" copied directly from the manual text so the caller can verify grounding. Do not invent anything not in the text.

Schema:
{
  "title": "string",
  "genre": "string",
  "objective": "string",
  "controls": [{"input": "left|right|up|down|fire|reset|select", "meaning": "string", "quote": "verbatim excerpt"}],
  "variations": [{"id": 1, "name": "string", "notes": "string", "quote": "verbatim excerpt"}],
  "scoringRules": [{"rule": "string", "quote": "verbatim excerpt"}],
  "hints": [{"hint": "string", "quote": "verbatim excerpt"}]
}

Manual text:
${truncated}`;

  const anthropicKey = process.env.ANTHROPIC_API_KEY;
  const openaiKey = process.env.OPENAI_API_KEY;
  const chosenUrl = opts.llmUrl ?? process.env.CARTOGRAPHER_LLM_URL;
  const customUrl = chosenUrl ?? process.env.OPENAI_BASE_URL;

  if (customUrl || openaiKey) {
    const base = (customUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
    // OPENAI_API_KEY only goes to OpenAI, or to the OPENAI_BASE_URL set beside
    // it. Any other server gets CARTOGRAPHER_LLM_KEY, or no key at all.
    const key = chosenUrl && new URL(base).origin !== 'https://api.openai.com' ? process.env.CARTOGRAPHER_LLM_KEY : openaiKey;
    const model = opts.llmModel ?? process.env.CARTOGRAPHER_LLM_MODEL ?? 'gpt-4o-mini';
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (key) headers.Authorization = `Bearer ${key}`;
    const resp = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    if (!resp.ok) throw new Error(`LLM API returned HTTP ${resp.status}`);
    const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const text = data.choices?.[0]?.message?.content ?? '{}';
    return JSON.parse(text.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim()) as LlmExtractedManual;
  }

  if (anthropicKey) {
    const model = opts.llmModel ?? process.env.CARTOGRAPHER_LLM_MODEL ?? 'claude-3-5-haiku-latest';
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': anthropicKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 2048,
        temperature: 0,
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    if (!resp.ok) throw new Error(`Anthropic API returned HTTP ${resp.status}`);
    const data = (await resp.json()) as { content?: Array<{ text?: string }> };
    const text = data.content?.[0]?.text ?? '{}';
    return JSON.parse(text.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim()) as LlmExtractedManual;
  }

  throw new Error(
    'LLM extraction requested (--llm), but no credentials/endpoint found. Set OPENAI_API_KEY, ANTHROPIC_API_KEY, or --llm-url (e.g. local Ollama).',
  );
}

/** Reconciles deterministic regex findings with optional LLM findings using verbatim-quote grounding. */
export function reconcileManualFindings(
  markdown: string,
  regexParsed: ParsedManual,
  llmParsed?: LlmExtractedManual,
): {
  title?: string;
  genre?: string;
  objective?: string;
  controlMeanings: Partial<Record<InputName, string>>;
  variations: Array<{ id: number; name: string; notes?: string }>;
  scoringRules: string[];
  hints: string[];
  conflicts: ManualConflict[];
} {
  const controlMeanings: Partial<Record<InputName, string>> = { ...regexParsed.controlMeanings };
  const variations = [...regexParsed.variations];
  const scoringRules: string[] = [];
  const hints: string[] = [];
  const conflicts: ManualConflict[] = [];

  if (!llmParsed) {
    return {
      title: regexParsed.title,
      objective: regexParsed.objective,
      controlMeanings,
      variations,
      scoringRules,
      hints,
      conflicts,
    };
  }

  const validInputs = new Set<InputName>([
    'left', 'right', 'up', 'down', 'fire', 'reset', 'select',
    'p1_left', 'p1_right', 'p1_up', 'p1_down', 'p1_fire',
  ]);

  // 1. Controls: check grounding, merge gaps, flag disagreements explicitly.
  for (const item of llmParsed.controls ?? []) {
    if (!validInputs.has(item.input) || !item.meaning?.trim()) continue;
    const grounded = isQuoteGrounded(item.quote, markdown);
    const existing = controlMeanings[item.input];

    if (!grounded) {
      conflicts.push({
        field: `controls.${item.input}`,
        reason: 'ungrounded_llm_quote',
        sources: [
          ...(existing ? [{ source: 'regex' as const, value: existing }] : []),
          { source: 'llm' as const, value: `${item.meaning} (quote: "${item.quote ?? ''}")` },
        ],
        resolution: existing ? 'kept_regex' : 'rejected_ungrounded_llm',
      });
      continue;
    }

    if (!existing) {
      controlMeanings[item.input] = item.meaning.trim();
    } else if (normalizeForQuoteCheck(existing) !== normalizeForQuoteCheck(item.meaning)) {
      // Check if one is simply a shorter substring of the other; if genuinely different, log a conflict.
      const a = normalizeForQuoteCheck(existing);
      const b = normalizeForQuoteCheck(item.meaning);
      if (!a.includes(b) && !b.includes(a)) {
        conflicts.push({
          field: `controls.${item.input}`,
          reason: 'source_disagreement',
          sources: [
            { source: 'regex', value: existing },
            { source: 'llm', value: item.meaning.trim() },
          ],
          resolution: 'kept_regex_for_review',
        });
      }
    }
  }

  // 2. Variations: only accept grounded LLM variations; flag count disagreement with regex.
  const groundedVars: Array<{ id: number; name: string; notes?: string }> = [];
  for (const v of llmParsed.variations ?? []) {
    if (!v.name?.trim()) continue;
    if (!isQuoteGrounded(v.quote, markdown)) {
      conflicts.push({
        field: `variations.${v.id}`,
        reason: 'ungrounded_llm_quote',
        sources: [{ source: 'llm', value: `${v.name} (quote: "${v.quote ?? ''}")` }],
        resolution: 'rejected_ungrounded_llm',
      });
      continue;
    }
    groundedVars.push({ id: v.id || groundedVars.length + 1, name: v.name.trim(), ...(v.notes ? { notes: v.notes.trim() } : {}) });
  }
  if (variations.length === 0 && groundedVars.length > 0) {
    variations.push(...groundedVars);
  } else if (variations.length > 0 && groundedVars.length > 0 && variations.length !== groundedVars.length) {
    conflicts.push({
      field: 'variations.count',
      reason: 'source_disagreement',
      sources: [
        { source: 'regex', value: `${variations.length} variations` },
        { source: 'llm', value: `${groundedVars.length} variations` },
      ],
      resolution: 'kept_regex_for_review',
    });
  }

  // 3. Scoring rules & gameplay hints: accept only grounded entries.
  for (const s of llmParsed.scoringRules ?? []) {
    if (s.rule?.trim() && isQuoteGrounded(s.quote, markdown)) scoringRules.push(s.rule.trim());
    else if (s.rule?.trim()) {
      conflicts.push({
        field: 'scoringRules',
        reason: 'ungrounded_llm_quote',
        sources: [{ source: 'llm', value: s.rule.trim() }],
        resolution: 'rejected_ungrounded_llm',
      });
    }
  }
  for (const h of llmParsed.hints ?? []) {
    if (h.hint?.trim() && isQuoteGrounded(h.quote, markdown)) hints.push(h.hint.trim());
    else if (h.hint?.trim()) {
      conflicts.push({
        field: 'hints',
        reason: 'ungrounded_llm_quote',
        sources: [{ source: 'llm', value: h.hint.trim() }],
        resolution: 'rejected_ungrounded_llm',
      });
    }
  }

  return {
    title: regexParsed.title ?? llmParsed.title,
    genre: llmParsed.genre,
    objective: regexParsed.objective ?? llmParsed.objective,
    controlMeanings,
    variations,
    scoringRules,
    hints,
    conflicts,
  };
}

export async function readManualWithStats(options: ReadOptions): Promise<ReadResult> {
  const { markdown, stats } = await loadManualMarkdown(options.source, {
    doclingUrl: options.doclingUrl,
    forceOcr: options.forceOcr,
    noCache: options.noCache,
    pollWaitSeconds: options.pollWaitSeconds,
    maxPollAttempts: options.maxPollAttempts,
    pollIntervalMs: options.pollIntervalMs,
  });
  const parsed = parseManualMarkdown(markdown);
  const llmParsed = options.useLlm ? await extractManualWithLlm(markdown, { llmUrl: options.llmUrl, llmModel: options.llmModel }) : undefined;
  const mergedFindings = reconcileManualFindings(markdown, parsed, llmParsed);

  const base: GameDescription = options.description
    ? structuredClone(options.description)
    : {
        schema: DESCRIPTION_SCHEMA,
        rom: { name: path.basename(options.source), sha256: '', size: 0, cartridge: 'unknown', banks: 0 },
        hardware: {
          reads: [],
          writes: [],
          controllers: parsed.mentionsPaddle ? ['paddles'] : parsed.mentionsJoystick ? ['joystick0'] : [],
          usesCollisions: false,
          usesPaddles: parsed.mentionsPaddle,
          usesSwitches: parsed.mentionsSelect || parsed.mentionsReset || parsed.mentionsDifficulty,
          soundChannels: 0,
          instructions: 0,
          dataBytes: 0,
          unusedBytes: 0,
          subroutines: 0,
        },
        start: { trigger: parsed.mentionsReset ? 'reset' : 'fire', warmupFrames: 60, pressFrames: 6, settleFrames: 18, confirmed: false },
        controls: {
          port0: parsed.mentionsPaddle ? 'paddle' : parsed.mentionsJoystick ? 'joystick' : 'none',
          port1: 'none',
          activeInputs: Object.keys(mergedFindings.controlMeanings) as InputName[],
          actions: {},
        },
        variations: {
          selectCount: Math.max(1, mergedFindings.variations.length),
          difficultyLeftUsed: parsed.mentionsDifficulty,
          difficultyRightUsed: false,
          bwSwitchUsed: parsed.mentionsBw,
          modes: [],
        },
        memory: { ramSize: 128, symbols: {}, candidates: [] },
      };

  for (const [inputKey, meaning] of Object.entries(mergedFindings.controlMeanings)) {
    const input = inputKey as InputName;
    const existing = base.controls.actions[input];
    base.controls.actions[input] = {
      ...(existing ?? { input, verified: false }),
      input,
      meaning,
    };
  }

  if (mergedFindings.variations.length > 0) {
    const merged: VariationMode[] = mergedFindings.variations.map((v, idx) => ({
      id: v.id || idx + 1,
      selectPresses: idx,
      name: v.name,
      ...(v.notes ? { notes: v.notes } : {}),
      source: 'manual',
    }));
    base.variations.modes = merged;
  }

  const notes = [...parsed.notes];
  if (stats.ocrSpanCount && stats.ocrSpanCount > 0) {
    notes.push(
      `OCR spans detected: ${stats.ocrSpanCount} spans on pages ${(stats.ocrPages ?? []).join(', ')}. Verify numbers and names against the scan.`,
    );
  }
  if (stats.errors && stats.errors.length > 0) {
    notes.push(`Docling reported ${stats.errors.length} conversion error(s): ${stats.errors.join('; ')}`);
  }

  const checks = options.description ? crossCheckManual(parsed, base) : [];
  const allConflicts: ManualConflict[] = [...mergedFindings.conflicts];
  for (const chk of checks) {
    if (chk.status === 'mismatch') {
      allConflicts.push({
        field: chk.claim,
        reason: 'rom_mismatch',
        sources: [
          { source: 'probe', value: chk.detail },
          { source: 'regex', value: chk.claim },
        ],
        resolution: 'kept_rom_hardware_truth',
      });
    }
  }

  base.manual = {
    source: options.source,
    extractor: options.useLlm ? 'regex+llm' : 'regex',
    ...(mergedFindings.title ? { title: mergedFindings.title } : {}),
    ...(mergedFindings.genre ? { genre: mergedFindings.genre } : {}),
    ...(mergedFindings.objective ? { objective: mergedFindings.objective } : {}),
    ...(mergedFindings.scoringRules.length > 0 ? { scoringRules: mergedFindings.scoringRules } : {}),
    ...(mergedFindings.hints.length > 0 ? { hints: mergedFindings.hints } : {}),
    notes,
    checks,
    ...(allConflicts.length > 0 ? { conflicts: allConflicts } : {}),
  };

  return { description: base, stats };
}

export async function readManualIntoDescription(options: ReadOptions): Promise<GameDescription> {
  return (await readManualWithStats(options)).description;
}

/** Emits a Hey Stella voice-control TOML profile derived from description.json. */
export function formatHeyStellaToml(desc: GameDescription): string {
  const title = desc.manual?.title ?? desc.rom.name.replace(/\.[^.]+$/, '');
  const lines: string[] = [];
  lines.push(`# Generated by Cartographer from ${desc.rom.name}`);
  lines.push('');
  lines.push('[game]');
  lines.push(`title = ${JSON.stringify(title)}`);
  lines.push('');
  lines.push('[profile]');
  lines.push(`mode = ${JSON.stringify(desc.controls.port0 === 'paddle' ? 'paddle' : 'joystick')}`);
  lines.push('port = "left"');
  lines.push('');
  lines.push('[defaults]');
  lines.push('tap_ms = 150');
  lines.push('');
  lines.push('[words]');
  lines.push('stop = { release = "all" }');

  const active = new Set(desc.controls.activeInputs);
  if (active.has('left')) lines.push('left = { hold = ["left"] }');
  if (active.has('right')) lines.push('right = { hold = ["right"] }');
  if (active.has('up')) lines.push('up = { hold = ["up"] }');
  if (active.has('down')) lines.push('down = { hold = ["down"] }');
  if (active.has('fire')) {
    const meaning = desc.controls.actions.fire?.meaning?.toLowerCase() ?? '';
    const word = meaning.includes('jump') ? 'jump' : meaning.includes('shoot') ? 'shoot' : 'fire';
    lines.push(`${word} = { tap = ["fire"] }`);
  }
  return lines.join('\n') + '\n';
}

export function formatReadSummary(desc: GameDescription, stats?: ExtractionStats): string {
  const lines: string[] = [];
  lines.push(`Cartographer read: ${desc.manual?.title ?? desc.rom.name}`);
  if (stats) {
    const bits: string[] = [`source=${stats.sourceKind}`];
    if (stats.pageCount !== undefined) bits.push(`pages=${stats.pageCount}`);
    if (stats.errors !== undefined) bits.push(`errors=${stats.errors.length}`);
    if (stats.ocrSpanCount !== undefined) {
      bits.push(`ocrSpans=${stats.ocrSpanCount}${stats.ocrPages?.length ? ` (pages ${stats.ocrPages.join(',')})` : ''}`);
    }
    if (stats.cachePath) bits.push(`cache=${path.basename(stats.cachePath)}`);
    lines.push(`  Extraction: ${bits.join(' | ')}`);
  }
  if (desc.manual?.objective) lines.push(`  Objective:  ${desc.manual.objective}`);
  const described = Object.values(desc.controls.actions).filter((a) => a && a.meaning);
  if (described.length > 0) {
    lines.push(`  Controls (${described.length}):`);
    for (const a of described) {
      if (!a) continue;
      lines.push(`    - ${a.input.padEnd(8)}: ${a.meaning}${a.verified ? ' [verified in ROM]' : ''}`);
    }
  }
  if (desc.variations.modes.length > 0) {
    lines.push(`  Variations (${desc.variations.modes.length}):`);
    for (const m of desc.variations.modes.slice(0, 8)) {
      lines.push(`    - #${m.id} (select=${m.selectPresses}): ${m.name ?? 'unnamed'}${m.notes ? ` (${m.notes})` : ''}`);
    }
  }
  if (desc.manual?.checks && desc.manual.checks.length > 0) {
    lines.push(`  Cross-checks against ROM:`);
    for (const c of desc.manual.checks) {
      lines.push(`    - [${c.status.toUpperCase()}] ${c.claim}: ${c.detail}`);
    }
  }
  if (desc.manual?.conflicts && desc.manual.conflicts.length > 0) {
    lines.push(`  Conflicts (${desc.manual.conflicts.length}):`);
    for (const c of desc.manual.conflicts) {
      lines.push(`    - [${c.reason}] ${c.field} -> ${c.resolution}`);
    }
  }
  return lines.join('\n');
}
