// Optional outside programs that Cartographer borrows from (decision 15):
// Gopher2600 for disassembly and Stella for a cartridge-type check.
// Neither is required. A missing program means its check is skipped and
// the report says so; nothing here ever stops to ask the user.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type ToolName = 'gopher2600' | 'stella';

export interface ToolInfo {
  name: ToolName;
  path: string | null;
  /** Where the path came from, for `doctor`. */
  foundBy: 'flag' | 'env' | 'project .tools' | 'PATH' | null;
  howToEnable: string;
}

const TOOL_ENV: Record<ToolName, string> = {
  gopher2600: 'CARTOGRAPHER_GOPHER2600',
  stella: 'CARTOGRAPHER_STELLA',
};

const TOOL_HELP: Record<ToolName, string> = {
  gopher2600:
    'build Gopher2600 from source (Go and SDL2), then put it on the PATH, link it at .tools/gopher2600, ' +
    'set CARTOGRAPHER_GOPHER2600, or pass --gopher2600 <path>',
  stella: 'install Stella (for example "brew install stella"), or set CARTOGRAPHER_STELLA, or pass --stella <path>',
};

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function isRunnableFile(p: string): boolean {
  try {
    if (!fs.statSync(p).isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function searchPath(name: string): string | null {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      if (isRunnableFile(candidate)) return candidate;
    }
  }
  return null;
}

/** Finds an optional program: explicit path, then environment variable, then `.tools/`, then the PATH. */
export function findTool(name: ToolName, explicitPath?: string): ToolInfo {
  const howToEnable = TOOL_HELP[name];
  if (explicitPath) {
    const abs = path.resolve(explicitPath);
    if (!isRunnableFile(abs)) {
      throw new Error(`--${name} "${explicitPath}" is not a program that can be run.`);
    }
    return { name, path: abs, foundBy: 'flag', howToEnable };
  }
  const fromEnv = process.env[TOOL_ENV[name]];
  if (fromEnv && isRunnableFile(fromEnv)) return { name, path: fromEnv, foundBy: 'env', howToEnable };

  for (const root of [process.cwd(), PACKAGE_ROOT]) {
    const local = path.join(root, '.tools', name);
    if (isRunnableFile(local)) return { name, path: local, foundBy: 'project .tools', howToEnable };
  }

  const onPath = searchPath(name);
  if (onPath) return { name, path: onPath, foundBy: 'PATH', howToEnable };
  return { name, path: null, foundBy: null, howToEnable };
}

export interface RunResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs a program with a time limit and no shell. Never throws; a failure comes back as ok=false. */
export function runTool(toolPath: string, args: string[], timeoutMs = 60000): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      toolPath,
      args,
      { timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : null) : 0;
        resolve({ ok: !err, code, stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );
  });
}

/** Runs a program, writes `input` to its standard input, and collects what it prints. Never throws. */
export function runToolWithInput(toolPath: string, args: string[], input: string, timeoutMs = 600000): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(toolPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, code: null, stdout: '', stderr: String(e) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        ok: code === 0 && !timedOut,
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: timedOut ? `timed out after ${Math.round(timeoutMs / 1000)}s` : Buffer.concat(err).toString('utf8'),
      });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

export async function toolVersion(tool: ToolInfo): Promise<string | null> {
  if (!tool.path) return null;
  if (tool.name === 'gopher2600') {
    const res = await runTool(tool.path, ['version'], 15000);
    const line = (res.stdout || res.stderr).trim().split(/\r?\n/)[0] ?? '';
    if (!res.ok || !line) return null;
    // A copy built from source without release flags reports "unreleased".
    return line === 'unreleased' ? 'built from source (reports "unreleased")' : line;
  }
  const res = await runTool(tool.path, ['-help'], 15000);
  const m = (res.stdout + res.stderr).match(/Stella version\s+([^\s]+)/i);
  return m ? m[1] : null;
}

export interface StellaRomInfo {
  /** Stella's short bankswitch name, e.g. "F4SC", "3E", "4K". */
  bankswitch: string;
  /** True when Stella worked the type out itself (it marks these with "*"). */
  autodetected: boolean;
  display?: string;
}

/** Asks Stella what it thinks a ROM is. Returns null if Stella gave no usable answer. */
export async function stellaRomInfo(stellaPath: string, romPath: string): Promise<StellaRomInfo | null> {
  const res = await runTool(stellaPath, ['-rominfo', romPath], 30000);
  const text = res.stdout + '\n' + res.stderr;
  const m = text.match(/Bankswitch Type:\s*([A-Za-z0-9+]+)(\*)?/);
  if (!m) return null;
  const display = text.match(/Display Format:\s*([A-Za-z0-9]+)/)?.[1];
  return { bankswitch: m[1].toUpperCase(), autodetected: m[2] === '*', ...(display ? { display } : {}) };
}

/** Turns a 6502.ts cartridge type into the short name Stella uses, so the two can be compared. */
export function shortCartridgeName(cartridgeType: string, ramSize: number): string {
  const t = cartridgeType.toLowerCase();
  if (t === 'vanilla_2k') return '2K';
  if (t === 'vanilla_4k') return '4K';
  if (t.includes('dpc_plus')) return 'DPC+';
  const last = t.split('_').pop() ?? t;
  const base = last.toUpperCase();
  const takesSuperchip = base === 'F8' || base === 'F6' || base === 'F4';
  return takesSuperchip && ramSize > 128 ? `${base}SC` : base;
}

export interface DoctorLine {
  label: string;
  status: 'found' | 'missing';
  detail: string;
}

export async function runDoctor(paths: { gopher2600?: string; stella?: string } = {}): Promise<DoctorLine[]> {
  const lines: DoctorLine[] = [];
  const uses: Record<ToolName, string> = {
    gopher2600: 'static disassembly in `probe` and the second-emulator check in `verify`',
    stella: 'cartridge-type check in `probe`',
  };
  for (const name of ['gopher2600', 'stella'] as ToolName[]) {
    const tool = findTool(name, paths[name]);
    if (!tool.path) {
      lines.push({ label: name, status: 'missing', detail: `not found; ${uses[name]} will be skipped. To turn it on: ${tool.howToEnable}.` });
      continue;
    }
    const version = await toolVersion(tool);
    lines.push({
      label: name,
      status: version ? 'found' : 'missing',
      detail: version
        ? `${tool.path} (${version}; found by ${tool.foundBy}); used for ${uses[name]}.`
        : `${tool.path} was found by ${tool.foundBy} but did not run; ${uses[name]} will be skipped.`,
    });
  }
  const docling = process.env.DOCLING_URL;
  lines.push({
    label: 'docling',
    status: docling ? 'found' : 'missing',
    detail: docling
      ? `DOCLING_URL is set (token ${process.env.DOCLING_TOKEN ? 'set' : 'not set'}); used by \`read\` for PDFs and web pages.`
      : 'DOCLING_URL is not set; `read` still takes Markdown, text and cached JSON, but not PDFs or web pages.',
  });
  return lines;
}

export function formatDoctor(lines: DoctorLine[]): string {
  const out = [`Cartographer doctor (Node ${process.version})`, '  6502.ts      built in; plays every ROM'];
  for (const l of lines) {
    out.push(`  ${l.label.padEnd(12)} ${l.status === 'found' ? 'OK     ' : 'MISSING'} ${l.detail}`);
  }
  return out.join('\n');
}
