import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { discoverRoms } from '../batch.js';
import { parseArgs, parseGoal } from '../flags.js';
import { resolveCartridgeType } from '../machine.js';
import { buildSyntheticRom } from './synthetic.js';

const CLI = fileURLToPath(new URL('../cli.js', import.meta.url));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cartographer-flags-'));
after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], (err, stdout, stderr) => {
      resolve({ code: err ? Number(err.code) : 0, stdout, stderr });
    });
  });
}

describe('Command line', () => {
  it('reads options in either form, and a switch does not swallow the next word', () => {
    const a = parseArgs('play', ['game.bin', '--frames', '60', '--seed=0', '--diff-left', 'a', '--player=random']);
    assert.deepEqual(a.positional, ['game.bin']);
    assert.equal(a.number('frames'), 60);
    assert.equal(a.number('seed'), 0);
    assert.equal(a.text('diff-left'), 'A');
    assert.equal(a.text('player'), 'random');
    assert.equal(a.text('out'), undefined);

    const b = parseArgs('batch', ['--recursive', 'roms', '--out', 'report']);
    assert.deepEqual(b.positional, ['roms']);
    assert.equal(b.on('recursive'), true);
    assert.equal(parseArgs('play', ['-h']).on('help'), true);
  });

  it('refuses mistakes and names the likely option', () => {
    assert.throws(() => parseArgs('play', ['g.bin', '--fames', '60']), /no option --fames\. Did you mean --frames\?/);
    assert.throws(() => parseArgs('play', ['g.bin', '--player', 'randm']), /Did you mean random\?/);
    assert.throws(() => parseArgs('play', ['g.bin', '--diff-left', 'C']), /one of A, B/);
    for (const bad of ['abc', '0', '-5', '1.5', '1e3']) {
      assert.throws(() => parseArgs('play', ['g.bin', '--frames', bad]), /whole number, 1 or more/, bad);
    }
    assert.throws(() => parseArgs('play', ['g.bin', '--out']), /--out needs a value/);
    assert.throws(() => parseArgs('play', ['g.bin', '--out', '--bw']), /--out needs a value/);
    assert.throws(() => parseArgs('play', ['g.bin', 'other.bin']), /"other\.bin" was not expected/);
    assert.throws(() => parseArgs('kernel', ['g.bin', '--goal', 'Level']), /"kernel" has no option --goal/);
    assert.throws(() => parseArgs('paly', []), /Did you mean play\?/);
    assert.throws(() => parseArgs('constructor', []), /Unknown command/);
    assert.throws(() => parseArgs('play', ['--constructor']), /no option/);
  });

  it('reads goals and refuses unknown conditions', () => {
    assert.deepEqual(parseGoal('Level:increment'), { symbol: 'Level', condition: 'increment' });
    assert.deepEqual(parseGoal('Level'), { symbol: 'Level', condition: 'increment' });
    assert.deepEqual(parseGoal('0x98:equals:0'), { ramAddr: '0x98', condition: 'equals', value: 0 });
    assert.throws(() => parseGoal('Level:incremnt'), /Did you mean increment\?/);
    assert.throws(() => parseGoal('Level:equals'), /needs a value/);
    assert.throws(() => parseGoal('Level:equals:abc'), /needs a value/);
    assert.throws(() => parseGoal('Level:nonzero:3'), /only "equals"/);
  });

  it('refuses unknown cartridge types and missing batch inputs', () => {
    assert.throws(() => resolveCartridgeType(new Uint8Array(4096), 'F9'), /Unknown cartridge type "F9"/);
    assert.equal(resolveCartridgeType(new Uint8Array(4096), 'bankswitch_3E'), 'bankswitch_3E');
    assert.throws(() => discoverRoms([path.join(tmpDir, 'nowhere')]), /No such file or folder/);
  });

  it('stops with an error, or warns when a trace came from another ROM', async () => {
    const one = path.join(tmpDir, 'one.bin');
    const two = path.join(tmpDir, 'two.bin');
    const trace = path.join(tmpDir, 'one.trace.json');
    fs.writeFileSync(one, buildSyntheticRom());
    fs.writeFileSync(two, buildSyntheticRom([0xea]));

    const wrong = await cli('play', one, '--player', 'randm');
    assert.equal(wrong.code, 1);
    assert.match(wrong.stderr, /Did you mean random\?/);

    assert.equal((await cli('play', one, '--player', 'random', '--frames', '20', '--out', trace)).code, 0);
    const same = await cli('play', one, '--script', trace);
    assert.equal(same.code, 0);
    assert.equal(same.stderr, '');
    const other = await cli('play', two, '--script', trace);
    assert.equal(other.code, 0);
    assert.match(other.stderr, /made from a different ROM file \(one\.bin\)/);

    const notTrace = path.join(tmpDir, 'other.json');
    fs.writeFileSync(notTrace, '{"schema":"cartographer.description/v1"}');
    assert.match((await cli('measure', notTrace)).stderr, /is not a play trace/);
  });
});
