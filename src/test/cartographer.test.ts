import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runBatch } from '../batch.js';
import { analyzeListing, analyzeStatic, parseGopherListing } from '../disasm.js';
import { findTool, shortCartridgeName } from '../external.js';
import { analyzeKernel } from '../kernel.js';
import { AtariMachine, fnv1aHex, resolveCartridgeType, type MachineSnapshot } from '../machine.js';
import { measureTraces } from '../measure.js';
import { playRom } from '../play.js';
import { encodePng } from '../png.js';
import { probeRom } from '../probe.js';
import { extractManualWithLlm, formatHeyStellaToml, parseManualMarkdown, readManualIntoDescription, readManualWithStats, reconcileManualFindings } from '../read.js';
import { DEFAULT_VARIATION, INPUT_BITS } from '../types.js';
import { buildGopherBlocks, parseGopherRun, verifyTrace } from '../verify.js';

// Games that sit beside this folder. Tests that need one are skipped when it is not there.
const SIBLINGS = fileURLToPath(new URL('../../../', import.meta.url));
const ARCADE_ROM = path.join(SIBLINGS, 'keepers/games/01-arcade/build/arcade.bin');
const ARCADE_SYM = path.join(SIBLINGS, 'keepers/games/01-arcade/build/arcade.sym');
const ARCADE_MANUAL = path.join(SIBLINGS, 'keepers/games/01-arcade/MANUAL.md');
const STELLA1_ROM = path.join(SIBLINGS, 'stellas-evolution/games/01-stella-was-alone/build/stella-was-alone.bin');
const STELLA1_SYM = path.join(SIBLINGS, 'stellas-evolution/games/01-stella-was-alone/build/main.sym');

/** Builds a tiny valid 4K 2600 ROM (262 scanlines) that reads SWCHA and sets COLUBK from joystick bits. */
function buildSyntheticRom(): Uint8Array {
  const rom = new Uint8Array(4096);
  const code = [
    // $F000: SEI; CLD; LDX #$FF; TXS
    0x78, 0xd8, 0xa2, 0xff, 0x9a,
    // MainLoop ($F005):
    // LDA #$02; STA VSYNC ($00); STA WSYNC ($02); STA WSYNC; STA WSYNC
    0xa9, 0x02, 0x85, 0x00, 0x85, 0x02, 0x85, 0x02, 0x85, 0x02,
    // LDA #$00; STA VSYNC ($00)
    0xa9, 0x00, 0x85, 0x00,
    // LDA #$02; STA VBLANK ($01)
    0xa9, 0x02, 0x85, 0x01,
    // VBlank 37 lines: LDX #37; loop: STA WSYNC; DEX; BNE -5
    0xa2, 37, 0x85, 0x02, 0xca, 0xd0, 0xfb,
    // Read SWCHA ($0280) and store to COLUBK ($09) and RAM $80
    0xad, 0x80, 0x02, 0x85, 0x09, 0x85, 0x80,
    // INC $81 (frame counter)
    0xe6, 0x81,
    // LDA #$00; STA VBLANK ($01)
    0xa9, 0x00, 0x85, 0x01,
    // Visible 192 lines: LDX #192; loop: STA WSYNC; DEX; BNE -5
    0xa2, 192, 0x85, 0x02, 0xca, 0xd0, 0xfb,
    // Overscan 30 lines: LDA #$02; STA VBLANK; LDX #30; loop: STA WSYNC; DEX; BNE -5
    0xa9, 0x02, 0x85, 0x01, 0xa2, 30, 0x85, 0x02, 0xca, 0xd0, 0xfb,
    // JMP $F005
    0x4c, 0x05, 0xf0,
  ];
  rom.set(code, 0);
  // Reset & BRK vectors -> $F000
  rom[0xffc] = 0x00;
  rom[0xffd] = 0xf0;
  rom[0xffe] = 0x00;
  rom[0xfff] = 0xf0;
  return rom;
}

const GOPHER = findTool('gopher2600');

describe('Cartographer core', () => {
  it('reads a Gopher2600 listing and counts register use without running Gopher2600', () => {
    // Shape of `gopher2600 disasm -bytecode`: label lines, then bytes, address, text, cycles.
    const listing = [
      'Reset        ',
      '       78  $f000 sei                       2',
      '       f8  $f001 sed                       2',
      ' ad 80 02  $f002 lda           SWCHA       4',
      '    29 80  $f005 and            #$80       2',
      '    85 09  $f007 sta          COLUBK       3',
      ' 20 00 f1  $f009 jsr           $f100       6',
      '    85 3f  $f00c sta             $3f       3',
      '.sub         ',
      '       60  $f100 rts                       6',
    ].join('\n');
    const parsed = parseGopherListing(listing);
    assert.equal(parsed.length, 8);
    assert.deepEqual(parsed[2], { addr: 0xf002, bytes: [0xad, 0x80, 0x02] });

    const rom = new Uint8Array(4096);
    const stat = analyzeListing(rom, parsed);
    assert.equal(stat.source, 'gopher2600');
    assert.equal(stat.instructions, 8);
    assert.equal(stat.subroutines, 1);
    assert.equal(stat.usesDecimalMode, true);
    assert.ok(stat.reads.has('SWCHA'));
    assert.equal(stat.swchaBitsTested, 0x80, 'AND #$80 straight after reading SWCHA');
    assert.deepEqual([...stat.writes], ['COLUBK'], 'a write to $3F is a bankswitch, not a TIA register');
    assert.equal(stat.unusedBytes, 4096, 'an all-zero ROM is all padding');
  });

  it('skips the static pass and says so when Gopher2600 is missing', async () => {
    const stat = await analyzeStatic('/nonexistent.bin', new Uint8Array(4096), {
      name: 'gopher2600',
      path: null,
      foundBy: null,
      howToEnable: 'install it',
    });
    assert.equal(stat.source, 'none');
    assert.match(stat.note ?? '', /Gopher2600 not found/);
    assert.equal(stat.instructions, 0);
  });

  it('names cartridge types the way Stella does', () => {
    assert.equal(shortCartridgeName('vanilla_4k', 128), '4K');
    assert.equal(shortCartridgeName('bankswitch_8k_F8', 128), 'F8');
    assert.equal(shortCartridgeName('bankswitch_32k_F4', 256), 'F4SC');
    assert.equal(shortCartridgeName('bankswitch_3E', 128), '3E');
    assert.equal(shortCartridgeName('bankswitch_dpc_plus', 128), 'DPC+');
  });

  it('disassembles a synthetic 4K ROM through Gopher2600 and detects TIA/RIOT register access', { skip: !GOPHER.path }, async () => {
    const rom = buildSyntheticRom();
    const tmpRom = path.join(os.tmpdir(), `cartographer-static-${Date.now()}.bin`);
    fs.writeFileSync(tmpRom, rom);
    try {
      const stat = await analyzeStatic(tmpRom, rom, GOPHER);
      assert.equal(stat.source, 'gopher2600', stat.note);
      assert.ok(stat.reads.has('SWCHA'), 'should detect SWCHA read');
      assert.ok(stat.writes.has('VSYNC'), 'should detect VSYNC write');
      assert.ok(stat.writes.has('WSYNC'), 'should detect WSYNC write');
      assert.ok(stat.writes.has('COLUBK'), 'should detect COLUBK write');
      assert.ok(stat.unusedBytes > 3500, 'should count unused zero padding');
    } finally {
      fs.unlinkSync(tmpRom);
    }
  });

  it('builds Gopher2600 writes that fit its 256-byte reads and end with an acknowledged command', () => {
    const masks = [0, INPUT_BITS.fire | INPUT_BITS.left, INPUT_BITS.reset];
    const blocks = buildGopherBlocks(masks, [262, 262, 58], { ...DEFAULT_VARIATION, diffLeft: 'A' }, true);
    const all = blocks.join('');
    assert.ok(blocks.every((b) => b.length < 256), 'no write may reach 256 bytes');
    assert.ok(blocks.every((b) => b.endsWith('\nTV\n')), 'every write ends with TV');
    assert.equal((all.match(/^STEP SCANLINE$/gm) ?? []).length, 262 + 262 + 58);
    assert.match(all, /^PANEL SET P0PRO$/m);
    assert.match(all, /^STICK LEFT FIRE$/m);
    assert.match(all, /^STICK LEFT NOFIRE$/m);
    assert.match(all, /^PANEL HOLD RESET$/m);
    assert.equal((all.match(/^CARTRIDGE RAM$/gm) ?? []).length, 3);
  });

  it('reads Gopher2600 frame, RAM and Superchip output into samples', () => {
    const row = (off: number, first: string) => `000000${off.toString(16)}0  ${first} 00 00 00 00 00 00 00  00 00 00 00 00 00 00 00  |................|`;
    const text = [
      'FR=0000 SL=016 CL=-68',
      '* unrecognised command (X)',
      'top: 29, bottom: 242, total: 262',
      ...[0, 1, 2, 3, 4, 5, 6, 7].map((o) => row(o, o === 0 ? 'ab' : '00')),
      'Superchip',
      '---------',
      ...[0, 1, 2, 3, 4, 5, 6, 7].map((o) => row(o, o === 0 ? 'cd' : '00')),
      'FR=0001 SL=006 CL=-68',
    ].join('\n');
    const { samples, warnings } = parseGopherRun(text, 256);
    assert.equal(samples.length, 1);
    assert.equal(samples[0].lastFrameScanlines, 262);
    assert.equal(samples[0].frameNumber, 1);
    assert.equal(samples[0].ram[0], 0xab);
    assert.equal(samples[0].ram[128], 0xcd, 'Superchip RAM follows the 128 bytes of RIOT RAM');
    assert.deepEqual(warnings, ['Gopher2600: unrecognised command (X)']);
  });

  it('finds 6502.ts and Gopher2600 in the same state on a synthetic ROM', { skip: !GOPHER.path }, async () => {
    const tmpRom = path.join(os.tmpdir(), `cartographer-verify-${Date.now()}.bin`);
    fs.writeFileSync(tmpRom, buildSyntheticRom());
    try {
      const trace = await playRom({ romPath: tmpRom, player: 'random', frames: 40, seed: 3 });
      const report = await verifyTrace({ romPath: tmpRom, trace });
      assert.equal(report.ran, true, report.skipped);
      assert.equal(report.ram.agrees, true, JSON.stringify(report.ram));
      assert.equal(report.verdict, 'agree');
      assert.ok([0, -1, 1].includes(report.lineOffset));
      // The synthetic ROM never clears RAM and sets only $80 and counts in $81.
      assert.ok(report.ram.powerOnBytes.length > 100, 'unset RAM is reported, not counted as disagreement');
      assert.ok(!report.ram.powerOnBytes.includes('0x80'), '$80 is set from SWCHA every frame and must be compared');
    } finally {
      fs.unlinkSync(tmpRom);
    }
  });

  it('refuses a Gopher2600 path that is not a program', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cartographer-nogopher-'));
    const tmpRom = path.join(tmpDir, 'rom.bin');
    fs.writeFileSync(tmpRom, buildSyntheticRom());
    try {
      const trace = await playRom({ romPath: tmpRom, player: 'idle', frames: 5 });
      await assert.rejects(() => verifyTrace({ romPath: tmpRom, trace, gopher2600Path: path.join(tmpDir, 'missing') }), /not a program/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('save and load produce identical RAM and pixels afterwards', async () => {
    const rom = buildSyntheticRom();
    const m = await AtariMachine.create(rom, { seed: 42 });

    for (let f = 0; f < 10; f++) m.step(0, false);
    const snap = m.save();

    // Run 12 frames with mixed joystick inputs
    const inputs = [0, INPUT_BITS.left, INPUT_BITS.left, INPUT_BITS.right, INPUT_BITS.fire, 0, INPUT_BITS.up, 0, 0, INPUT_BITS.down, 0, 0];
    let expectedPixels!: Uint32Array;
    for (const mask of inputs) {
      expectedPixels = m.step(mask, true).pixels;
    }
    const expectedRam = m.ram();

    // Restore snapshot and replay the exact same 12 frames
    await m.load(snap);
    let actualPixels!: Uint32Array;
    for (const mask of inputs) {
      actualPixels = m.step(mask, true).pixels;
    }
    const actualRam = m.ram();

    assert.equal(fnv1aHex(actualRam), fnv1aHex(expectedRam), 'RAM must match after save/load');
    assert.equal(
      fnv1aHex(new Uint8Array(actualPixels.buffer)),
      fnv1aHex(new Uint8Array(expectedPixels.buffer)),
      'pixels must match after save/load',
    );
  });

  it('fast save and load match a full replay, in any order and after other play', async () => {
    const roms: Array<{ name: string; data: Uint8Array }> = [{ name: 'synthetic', data: buildSyntheticRom() }];
    for (const p of [STELLA1_ROM, ARCADE_ROM]) {
      if (fs.existsSync(p)) roms.push({ name: path.basename(p), data: new Uint8Array(fs.readFileSync(p)) });
    }
    for (const { name, data } of roms) {
      const masks = Array.from({ length: 120 }, (_, f) => [0, 16, 1, 17, 2, 18, 24, 8][Math.floor(f / 7) % 8]);
      const straight = await AtariMachine.create(data, { seed: 5 });
      const expected = masks.map((k) => {
        const fr = straight.step(k, true);
        return `${fnv1aHex(straight.ram())} ${fr.scanlines} ${fr.collisionMask} ${fnv1aHex(new Uint8Array(fr.pixels.buffer))}`;
      });

      const m = await AtariMachine.create(data, { seed: 5 });
      const snaps = new Map<number, MachineSnapshot>();
      for (let f = 0; f < 90; f++) {
        if (f % 30 === 10) snaps.set(f, m.save(true));
        m.step(masks[f], false);
      }
      for (const from of [40, 10, 70, 40]) {
        await m.load(snaps.get(from)!);
        for (let i = 0; i < 30; i++) {
          const fr = m.step(masks[from + i], true);
          const got = `${fnv1aHex(m.ram())} ${fr.scanlines} ${fr.collisionMask} ${fnv1aHex(new Uint8Array(fr.pixels.buffer))}`;
          if (i > 0) assert.equal(got, expected[from + i], `${name}: load from ${from}, step ${i}`);
          else assert.equal(got.split(' ')[0], expected[from].split(' ')[0], `${name}: RAM right after loading ${from}`);
        }
        for (let i = 0; i < 9; i++) m.step(INPUT_BITS.fire, false); // wander off before the next load
      }

      // On another machine the same snapshot still works, by replay.
      const other = await AtariMachine.create(data, { seed: 5 });
      await other.load(snaps.get(70)!);
      other.step(masks[70], false);
      assert.equal(fnv1aHex(other.ram()), expected[70].split(' ')[0], `${name}: replay load on another machine`);
    }
  });

  it('detects 3E cartridges at 64K-256K and honours explicit overrides', () => {
    const rom64 = new Uint8Array(65536);
    // Write STA $3E and STA $3F
    rom64[10] = 0x85;
    rom64[11] = 0x3e;
    rom64[20] = 0x85;
    rom64[21] = 0x3f;
    assert.equal(resolveCartridgeType(rom64), 'bankswitch_3E');

    const rom128 = new Uint8Array(131072);
    assert.equal(resolveCartridgeType(rom128), 'bankswitch_3E');

    assert.equal(resolveCartridgeType(new Uint8Array(8192), 'F8'), 'bankswitch_8k_F8');
  });

  it('encodes valid PNG bytes from RGBA frame buffer', () => {
    const pixels = new Uint32Array(16 * 8);
    pixels.fill(0xff4488cc);
    const png = encodePng(16, 8, pixels, 2);
    assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.equal(png.subarray(12, 16).toString('ascii'), 'IHDR');
    assert.ok(png.includes(Buffer.from('IEND')));
  });

  it('detects 2-byte BCD score candidates with carry in probe', async () => {
    // Synthetic 4K ROM: clears RAM $82/$83 to 00, and whenever Fire (INPT4 bit 7 = 0)
    // is held, adds 15 in decimal mode (SED) to $82 with carry into $83, and sets COLUBK=$82.
    const rom = new Uint8Array(4096);
    const code = [
      // $F000: SEI; CLD; LDX #$FF; TXS; LDA #$00; STA $82; STA $83
      0x78, 0xd8, 0xa2, 0xff, 0x9a, 0xa9, 0x00, 0x85, 0x82, 0x85, 0x83,
      // MainLoop ($F00B):
      // VSYNC (3 lines)
      0xa9, 0x02, 0x85, 0x00, 0x85, 0x02, 0x85, 0x02, 0x85, 0x02, 0xa9, 0x00, 0x85, 0x00,
      // VBLANK on + 37 lines
      0xa9, 0x02, 0x85, 0x01, 0xa2, 37, 0x85, 0x02, 0xca, 0xd0, 0xfb,
      // Check INPT4 ($0C): BIT $0C; BMI SkipScore (+14 bytes)
      0x24, 0x0c, 0x30, 0x0e,
      // SED; CLC; LDA $82; ADC #$15; STA $82; LDA $83; ADC #$00; STA $83; CLD
      0xf8, 0x18, 0xa5, 0x82, 0x69, 0x15, 0x85, 0x82, 0xa5, 0x83, 0x69, 0x00, 0x85, 0x83, 0xd8,
      // SkipScore: LDA $82; STA COLUBK ($09); INC $81 (frame counter)
      0xa5, 0x82, 0x85, 0x09, 0xe6, 0x81,
      // VBLANK off + 192 visible lines
      0xa9, 0x00, 0x85, 0x01, 0xa2, 192, 0x85, 0x02, 0xca, 0xd0, 0xfb,
      // Overscan 30 lines
      0xa9, 0x02, 0x85, 0x01, 0xa2, 30, 0x85, 0x02, 0xca, 0xd0, 0xfb,
      // JMP $F00B
      0x4c, 0x0b, 0xf0,
    ];
    rom.set(code, 0);
    rom[0xffc] = 0x00;
    rom[0xffd] = 0xf0;
    rom[0xffe] = 0x00;
    rom[0xfff] = 0xf0;

    const tmpRom = path.join(os.tmpdir(), `cartographer-bcd-${Date.now()}.bin`);
    fs.writeFileSync(tmpRom, rom);
    try {
      const desc = await probeRom({ romPath: tmpRom, warmupFrames: 20, maxSelectProbes: 2, controlProbeFrames: 12 });
      if (GOPHER.path) assert.equal(desc.hardware.usesDecimalMode, true, 'should detect SED instruction');
      const scoreLo = desc.memory.candidates.find((c) => c.addr === '0x82' && c.role === 'score_bcd');
      const scoreHi = desc.memory.candidates.find((c) => c.addr === '0x83' && c.role === 'score_bcd');
      assert.ok(scoreLo, 'should detect low BCD score byte at 0x82');
      assert.ok(scoreHi, 'should detect high BCD score byte at 0x83 via carry');
      assert.ok(scoreLo.confidence >= (GOPHER.path ? 0.85 : 0.8), `expected high confidence, got ${scoreLo.confidence}`);
      assert.match(scoreLo.evidence, /carried into 0x83/);
    } finally {
      fs.unlinkSync(tmpRom);
    }
  });

  it('parses Markdown manuals and emits a Hey Stella TOML profile', async () => {
    const md = `# Test Game

## Objective
Collect all the stars before time runs out.

## Controls
| Stick | What it does |
| --- | --- |
| Left, right | Move sideways |
| Fire | Jump over pits |

## Game Variations
| # | Mode | Notes |
| --- | --- | --- |
| 1 | Easy | Slow enemies |
| 2 | Hard | Fast enemies |
`;
    const parsed = parseManualMarkdown(md);
    assert.equal(parsed.title, 'Test Game');
    assert.match(parsed.objective ?? '', /Collect all the stars/);
    assert.equal(parsed.controlMeanings.left, 'Move sideways');
    assert.equal(parsed.controlMeanings.fire, 'Jump over pits');
    assert.equal(parsed.variations.length, 2);

    const tmpFile = path.join(os.tmpdir(), `cartographer-manual-${Date.now()}.md`);
    fs.writeFileSync(tmpFile, md, 'utf8');
    try {
      const desc = await readManualIntoDescription({ source: tmpFile });
      const toml = formatHeyStellaToml(desc);
      assert.match(toml, /title = "Test Game"/);
      assert.match(toml, /jump = \{ tap = \["fire"\] \}/);
    } finally {
      fs.unlinkSync(tmpFile);
    }
  });

  it('reads lens-extract .extract.json files, skips headers/footers and reports OCR pages', async () => {
    const extractDoc = {
      page_count: 3,
      units: [
        { page: 1, label: 'page_header', layer: 'furniture', origin: 'ocr', text: 'ATARI 2600 MANUAL' },
        { page: 1, label: 'title', layer: 'body', origin: 'text-layer', text: 'STAR RUNNER' },
        { page: 1, label: 'section_header', layer: 'body', origin: 'text-layer', text: 'Objective' },
        { page: 1, label: 'text', layer: 'body', origin: 'ocr', text: 'Pilot your craft through the asteroid belt and dock safely.' },
        { page: 2, label: 'section_header', layer: 'body', origin: 'ocr', text: 'Controls' },
        { page: 2, label: 'table_row', layer: 'body', origin: 'ocr', text: 'Left, right | Steer ship' },
        { page: 2, label: 'table_row', layer: 'body', origin: 'ocr', text: 'Fire | Launch laser' },
      ],
    };
    const tmpJson = path.join(os.tmpdir(), `cartographer-lens-${Date.now()}.extract.json`);
    fs.writeFileSync(tmpJson, JSON.stringify(extractDoc), 'utf8');
    try {
      const { description, stats } = await readManualWithStats({ source: tmpJson });
      assert.equal(stats.sourceKind, 'lens_extract');
      assert.equal(stats.pageCount, 3);
      assert.equal(stats.ocrSpanCount, 4);
      assert.deepEqual(stats.ocrPages, [1, 2]);
      assert.equal(description.manual?.title, 'STAR RUNNER');
      assert.equal(description.controls.actions.left?.meaning, 'Steer ship');
      assert.equal(description.controls.actions.fire?.meaning, 'Launch laser');
      assert.ok((description.manual?.notes ?? []).some((n) => n.includes('OCR spans detected: 4')));
    } finally {
      fs.unlinkSync(tmpJson);
    }
  });

  it('sends OPENAI_API_KEY only to OpenAI or OPENAI_BASE_URL, never to another --llm-url server', async () => {
    const names = ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_API_KEY', 'CARTOGRAPHER_LLM_URL', 'CARTOGRAPHER_LLM_KEY'];
    const before = names.map((n) => process.env[n]);
    const origFetch = globalThis.fetch;
    let sent: string | null = null;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      sent = new Headers(init?.headers).get('authorization');
      return new Response(JSON.stringify({ choices: [{ message: { content: '{}' } }] }), { status: 200 });
    }) as typeof fetch;
    const keySent = async (env: Record<string, string>, llmUrl?: string): Promise<string | null> => {
      for (const n of names) delete process.env[n];
      Object.assign(process.env, { OPENAI_API_KEY: 'openai-key' }, env);
      sent = null;
      await extractManualWithLlm('# GAME', { llmUrl });
      return sent;
    };
    try {
      assert.equal(await keySent({}), 'Bearer openai-key');
      assert.equal(await keySent({}, 'https://api.openai.com/v1'), 'Bearer openai-key');
      assert.equal(await keySent({ OPENAI_BASE_URL: 'https://proxy.example.test/v1' }), 'Bearer openai-key');
      assert.equal(await keySent({}, 'http://localhost:11434/v1'), null);
      assert.equal(await keySent({}, 'https://api.openai.com.example.test/v1'), null);
      assert.equal(await keySent({}, 'http://api.openai.com/v1'), null, 'not over plain http');
      assert.equal(await keySent({ CARTOGRAPHER_LLM_URL: 'https://other.example.test/v1' }), null);
      assert.equal(await keySent({ CARTOGRAPHER_LLM_KEY: 'other-key' }, 'https://other.example.test/v1'), 'Bearer other-key');
    } finally {
      globalThis.fetch = origFetch;
      names.forEach((n, i) => {
        if (before[i] === undefined) delete process.env[n];
        else process.env[n] = before[i];
      });
    }
  });

  it('uses Docling async submit -> poll -> result with Bearer auth and caches <name>.docling.json', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cartographer-docling-'));
    const fakePdf = path.join(tmpDir, 'manual.pdf');
    const cacheFile = path.join(tmpDir, 'manual.docling.json');
    fs.writeFileSync(fakePdf, '%PDF-1.4 fake');

    const origFetch = globalThis.fetch;
    const origToken = process.env.DOCLING_TOKEN;
    process.env.DOCLING_TOKEN = 'test-secret-token';

    const calls: Array<{ url: string; auth: string | null }> = [];
    let pollCalls = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const hdrs = new Headers(init?.headers);
      calls.push({ url, auth: hdrs.get('authorization') });

      if (url.endsWith('/health')) {
        return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
      }
      if (url.endsWith('/v1/convert/file/async')) {
        return new Response(JSON.stringify({ task_id: 'task-42' }), { status: 200 });
      }
      if (url.includes('/v1/status/poll/task-42')) {
        pollCalls++;
        return new Response(JSON.stringify({ task_status: pollCalls >= 2 ? 'success' : 'pending' }), { status: 200 });
      }
      if (url.endsWith('/v1/result/task-42')) {
        return new Response(
          JSON.stringify({
            status: 'success',
            errors: [],
            document: {
              md_content: '# ASTEROID RUN\n\n## Controls\n| Stick | What it does |\n| --- | --- |\n| Fire | Fire cannon |\n',
              json_content: { pages: { '1': {}, '2': {} } },
            },
          }),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    try {
      // First run hits remote Docling async flow and caches manual.docling.json
      const first = await readManualWithStats({
        source: fakePdf,
        doclingUrl: 'https://docling.example.test',
        pollWaitSeconds: 1,
        pollIntervalMs: 10,
      });
      assert.equal(first.stats.sourceKind, 'docling_remote');
      assert.equal(first.stats.pageCount, 2);
      assert.deepEqual(first.stats.errors, []);
      assert.equal(first.description.manual?.title, 'ASTEROID RUN');
      assert.equal(first.description.controls.actions.fire?.meaning, 'Fire cannon');
      assert.ok(fs.existsSync(cacheFile), 'should save cached manual.docling.json beside PDF');
      assert.ok(calls.every((c) => c.auth === 'Bearer test-secret-token'), 'every Docling call must send Bearer token');
      assert.equal(calls.length, 5, 'health + submit + 2 polls + result');

      // Second run must reuse cache with zero additional HTTP calls
      const second = await readManualWithStats({
        source: fakePdf,
        doclingUrl: 'https://docling.example.test',
      });
      assert.equal(second.stats.sourceKind, 'docling_cache');
      assert.equal(calls.length, 5, 'cached run must not hit Docling server again');
    } finally {
      globalThis.fetch = origFetch;
      if (origToken === undefined) delete process.env.DOCLING_TOKEN;
      else process.env.DOCLING_TOKEN = origToken;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reconciles regex and LLM findings, rejecting hallucinated quotes and logging conflicts', () => {
    const md = `# DOCK RUN\n\n## Controls\n- **Fire**: Open cargo hatch\n\nScore 50 points for every crate delivered.\n`;
    const regexParsed = parseManualMarkdown(md);
    const llmParsed = {
      title: 'DOCK RUN',
      genre: 'action',
      controls: [
        // Conflicting grounded claim vs regex
        { input: 'fire' as const, meaning: 'Detonate mines', quote: 'Fire: Open cargo hatch' },
        // Ungrounded hallucination
        { input: 'up' as const, meaning: 'Activate hyperdrive', quote: 'Push up to engage warp drive' },
      ],
      scoringRules: [
        { rule: '50 points per delivered crate', quote: 'Score 50 points for every crate delivered' },
        { rule: '1000 points for defeating boss', quote: 'Defeat the mega boss for 1000 points' },
      ],
      hints: [],
    };
    const res = reconcileManualFindings(md, regexParsed, llmParsed);
    // Regex kept on conflict, hallucinated `up` rejected
    assert.equal(res.controlMeanings.fire, 'Open cargo hatch');
    assert.equal(res.controlMeanings.up, undefined);
    // Grounded scoring rule accepted, hallucinated boss rule rejected
    assert.deepEqual(res.scoringRules, ['50 points per delivered crate']);
    assert.equal(res.conflicts.length, 3);
    assert.ok(res.conflicts.some((c) => c.reason === 'source_disagreement' && c.field === 'controls.fire'));
    assert.ok(res.conflicts.some((c) => c.reason === 'ungrounded_llm_quote' && c.field === 'controls.up'));
    assert.ok(res.conflicts.some((c) => c.reason === 'ungrounded_llm_quote' && c.field === 'scoringRules'));
  });

  it('runs batch on a folder of ROMs and builds summary.json, index.html and contact sheets', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cartographer-batch-'));
    const romsDir = path.join(tmpDir, 'roms');
    const outDir = path.join(tmpDir, 'report');
    fs.mkdirSync(romsDir, { recursive: true });
    fs.writeFileSync(path.join(romsDir, 'alpha.bin'), buildSyntheticRom());
    fs.writeFileSync(path.join(romsDir, 'beta.bin'), buildSyntheticRom());

    try {
      const summary = await runBatch({
        inputs: [romsDir],
        outDir,
        frames: 30,
        seed: 1,
        title: 'Synthetic test batch',
      });
      assert.equal(summary.totalRoms, 2);
      assert.equal(summary.succeeded, 2);
      assert.equal(summary.failed, 0);
      assert.ok(summary.clusters.length >= 1);
      assert.ok(fs.existsSync(path.join(outDir, 'summary.json')));
      const html = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
      assert.match(html, /Synthetic test batch/);
      assert.match(html, /alpha/);
      assert.match(html, /beta/);
      assert.ok(fs.existsSync(path.join(outDir, 'games/alpha/keyframes/contact-sheet.png')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Homebrew ROM integration (local workspace)', () => {
  it('probes, profiles kernel, reads manual, plays and measures Keepers Arcade', { skip: !fs.existsSync(ARCADE_ROM) }, async () => {
    const desc = await probeRom({ romPath: ARCADE_ROM, symPath: fs.existsSync(ARCADE_SYM) ? ARCADE_SYM : undefined });
    assert.equal(desc.start.trigger, 'fire');
    assert.equal(desc.variations.selectCount, 3, 'Arcade has 3 levels via SELECT');
    assert.equal(desc.memory.ramSize, 256, 'Arcade uses Superchip (256 bytes RAM)');
    assert.ok(desc.controls.activeInputs.includes('right'));

    const kernel = await analyzeKernel({ romPath: ARCADE_ROM, description: desc, sampleFrames: 12 });
    assert.equal(kernel.sprites.multiplexed, true);
    assert.equal(kernel.sprites.sixDigitScoreLikely, true);
    assert.equal(kernel.scanlines.oddCount, 0);

    if (fs.existsSync(ARCADE_MANUAL)) {
      const enriched = await readManualIntoDescription({ source: ARCADE_MANUAL, description: desc });
      assert.equal(enriched.manual?.title, 'ARCADE');
      assert.ok(enriched.controls.actions.left?.meaning);
      assert.ok((enriched.manual?.checks ?? []).some((c) => c.status === 'matched'));
    }

    const idleTrace = await playRom({ romPath: ARCADE_ROM, description: desc, player: 'idle', frames: 120, seed: 1 });
    const randTrace = await playRom({ romPath: ARCADE_ROM, description: desc, player: 'random', frames: 120, seed: 1 });
    const replayTrace = await playRom({
      romPath: ARCADE_ROM,
      description: desc,
      player: 'script',
      frames: randTrace.run.frames,
      seed: 1,
      scriptInputs: randTrace.inputs,
    });

    // Replay determinism check
    assert.equal(
      replayTrace.frames[replayTrace.frames.length - 1].ramHash,
      randTrace.frames[randTrace.frames.length - 1].ramHash,
      'script replay must reproduce identical final RAM',
    );

    const report = measureTraces([idleTrace, randTrace]);
    assert.equal(report.comparison?.kind, 'policy_spread');
    assert.ok(report.traces[1].visual.uniqueScreens > report.traces[0].visual.uniqueScreens, 'random should reach more screens than idle');
  });

  it('solves the first two rooms of Stella Was Alone in one run, and the trace replays to room 3', { skip: !fs.existsSync(STELLA1_ROM) || !fs.existsSync(STELLA1_SYM) }, async () => {
    const desc = await probeRom({ romPath: STELLA1_ROM, symPath: STELLA1_SYM });
    desc.memory.cell = { mode: 'ram_fields', fields: ['State', 'StateTimer/16', 'CharX/8', 'CharY/4'] };
    desc.memory.goal = { symbol: 'Level', condition: 'increment' };
    const run = { romPath: STELLA1_ROM, description: desc, player: 'explore' as const, seed: 1, exploreIterations: 1500, exploreRolloutFrames: 50 };
    const trace = await playRom({ ...run, exploreGoalCount: 2 });
    assert.deepEqual(trace.explore?.stages?.map((s) => s.goalReached), [true, true]);

    const levelAddr = parseInt(desc.memory.symbols.Level.replace(/^0x/i, ''), 16);
    const check = await AtariMachine.create(new Uint8Array(fs.readFileSync(STELLA1_ROM)), { seed: 1 });
    let mask = 0;
    let next = 0;
    for (let f = 0; f < trace.run.frames; f++) {
      while (next < trace.inputs.length && trace.inputs[next].frame <= f) mask = trace.inputs[next++].mask;
      check.step(mask, false);
    }
    assert.equal(check.ram()[levelAddr - 0x80], 2, 'Level counts from 0, so 2 is the third room');

    desc.memory.goal = { symbol: 'NoSuchName', condition: 'increment' };
    await assert.rejects(() => playRom(run), /NoSuchName/, 'a goal that cannot be found is an error, not a failed search');
  });

  it('profiles Stella Was Alone kernel cleanly at 262 scanlines and solves Room 1 with Go-Explore', { skip: !fs.existsSync(STELLA1_ROM) }, async () => {
    const kernel = await analyzeKernel({ romPath: STELLA1_ROM, sampleFrames: 12 });
    assert.equal(kernel.scanlines.min, 262);
    assert.equal(kernel.scanlines.max, 262);
    assert.equal(kernel.playfield.mode, 'asymmetric-midline');

    if (fs.existsSync(STELLA1_SYM)) {
      const desc = await probeRom({ romPath: STELLA1_ROM, symPath: STELLA1_SYM });
      desc.memory.cell = { mode: 'ram_fields', fields: ['Level', 'CharX/8', 'CharY/8', 'OnGround'] };
      desc.memory.goal = { symbol: 'GoalDone', condition: 'nonzero' };
      const exp = await playRom({
        romPath: STELLA1_ROM,
        description: desc,
        player: 'explore',
        seed: 1,
        exploreIterations: 80,
        exploreRolloutFrames: 50,
      });
      assert.equal(exp.explore?.goalReached, true, 'Go-Explore should finish Room 1 from the title screen');
      assert.ok((exp.explore?.bestPathFrames ?? 999) < 200, 'Room 1 solution should be under 200 frames');
      assert.equal(exp.timing.oddFrames.length, 0, 'Room 1 route should stay clean 262 lines');

      // With a voice delay, the written trace must still reach the goal when played back as it is.
      const delayed = await playRom({
        romPath: STELLA1_ROM,
        description: desc,
        player: 'explore',
        seed: 1,
        exploreIterations: 80,
        exploreRolloutFrames: 50,
        voiceDelayFrames: 30,
      });
      assert.equal(delayed.explore?.goalReached, true, 'Go-Explore should finish Room 1 with a 30-frame voice delay');
      const goalAddr = parseInt(desc.memory.symbols!.GoalDone, 16);
      const check = await AtariMachine.create(new Uint8Array(fs.readFileSync(STELLA1_ROM)), { seed: 1 });
      let mask = 0;
      let next = 0;
      let reached = false;
      for (let f = 0; f < delayed.run.frames && !reached; f++) {
        while (next < delayed.inputs.length && delayed.inputs[next].frame <= f) mask = delayed.inputs[next++].mask;
        check.step(mask, false);
        reached = check.ram()[goalAddr - 0x80] !== 0;
      }
      assert.equal(reached, true, 'the trace written with a voice delay must reach the goal on replay');
    }
  });
});
