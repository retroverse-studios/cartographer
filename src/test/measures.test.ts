import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it, mock } from 'node:test';
import { analyzeKernel } from '../kernel.js';
import { AtariMachine } from '../machine.js';
import { formatMeasureSummary, measureTrace, measureTraces } from '../measure.js';
import { playRom } from '../play.js';
import { probeRom } from '../probe.js';
import { INPUT_BITS, type PlayTrace } from '../types.js';
import { verifyTrace } from '../verify.js';
import { buildSlowStartRom, buildSyntheticRom } from './synthetic.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cartographer-measures-'));
const romPath = path.join(tmpDir, 'synthetic.bin');
fs.writeFileSync(romPath, buildSyntheticRom());
after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

describe('Measures', () => {
  it('counts a press as answered only when it changed the picture or sound', async () => {
    const trace = await playRom({
      romPath,
      player: 'script',
      frames: 90,
      scriptInputs: [
        { frame: 0, mask: 0 },
        { frame: 20, mask: INPUT_BITS.left }, // changes the background colour
        { frame: 30, mask: 0 }, // letting go is not a press
        { frame: 40, mask: INPUT_BITS.fire }, // this ROM never reads fire
        { frame: 50, mask: INPUT_BITS.fire | INPUT_BITS.right },
        { frame: 60, mask: INPUT_BITS.fire }, // letting go of right only
      ],
    });
    assert.ok(trace.frames.slice(1).every((f) => f.ramDiffCount > 0), 'RAM changes on every frame, pressed or not');
    assert.deepEqual(
      trace.responses?.map((r) => [r.frame, r.latencyFrames !== null]),
      [[20, true], [40, false], [50, true]],
    );
    assert.ok(trace.responses!.every((r) => r.latencyFrames === null || r.latencyFrames <= 2));
    const m = measureTrace(trace).responsiveness;
    assert.equal(m?.presses, 3);
    assert.equal(m?.answered, 2);
  });

  it('measures a playback the same as the run it plays back', async () => {
    const first = await playRom({ romPath, player: 'random', frames: 90, seed: 4 });
    const again = await playRom({
      romPath,
      player: 'script',
      frames: first.run.frames,
      seed: 4,
      scriptInputs: first.inputs,
      scriptStartFrame: first.run.startedAtFrame,
    });
    assert.ok((first.responses?.length ?? 0) > 0);
    assert.deepEqual({ ...measureTrace(again), player: '' }, { ...measureTrace(first), player: '' });
  });

  it('refuses a trace that holds only inputs, and says when responses are missing', async () => {
    const trace = await playRom({ romPath, player: 'random', frames: 30 });
    assert.throws(() => measureTrace({ ...trace, frames: [] }), /Play it back first/);
    const older: PlayTrace = { ...trace, responses: undefined };
    const report = measureTraces([older]);
    assert.equal(report.traces[0].responsiveness, null);
    assert.match(formatMeasureSummary(report), /not recorded in this trace/);
  });

  it('counts every odd frame, not only the ones listed as examples', async () => {
    const trace = await playRom({ romPath, player: 'idle', frames: 100 });
    trace.frames.forEach((f) => (f.scanlines = 263));
    trace.timing.oddFrames = trace.frames.slice(6, 70).map((f) => ({ frame: f.frame, scanlines: 263 }));
    assert.equal(measureTrace(trace).frameHealth.oddFrameCount, trace.frames.length - 6);
  });

  it('reports a collision when two objects touch and none when nothing is drawn', async () => {
    // LDA #$FF; STA PF0; STA PF1; STA PF2; LDA #$02; STA ENABL: a ball on a solid playfield.
    const touching = [0xa9, 0xff, 0x85, 0x0d, 0x85, 0x0e, 0x85, 0x0f, 0xa9, 0x02, 0x85, 0x1f];
    // The same with the ball left off.
    const apart = [...touching.slice(0, 9), 0x00, 0x85, 0x1f];
    const collisions = async (setup: number[]): Promise<number> => {
      const m = await AtariMachine.create(buildSyntheticRom(setup), { seed: 1 });
      for (let f = 0; f < 5; f++) m.step();
      return m.step().collisionMask;
    };
    assert.equal(await collisions([]), 0);
    assert.equal(await collisions(apart), 0);
    assert.notEqual(await collisions(touching), 0);
  });

  it('counts a touch once, although the console remembers it until the game clears it', async () => {
    // A ball on a solid playfield for 100 lines, then the ball is switched off for good:
    // LDA #0; STA VBLANK; LDA #$FF; STA PF0; STA PF1; STA PF2; LDA #2; STA ENABL;
    // LDX #100; loop: STA WSYNC; DEX; BNE loop; LDA #0; STA ENABL
    const setup = [
      0xa9, 0x00, 0x85, 0x01, 0xa9, 0xff, 0x85, 0x0d, 0x85, 0x0e, 0x85, 0x0f, 0xa9, 0x02, 0x85, 0x1f,
      0xa2, 100, 0x85, 0x02, 0xca, 0xd0, 0xfb, 0xa9, 0x00, 0x85, 0x1f,
    ];
    const m = await AtariMachine.create(buildSyntheticRom(setup), { seed: 1 });
    const masks = Array.from({ length: 8 }, () => m.step().collisionMask);
    assert.notEqual(masks[0], 0);
    assert.deepEqual(masks.slice(3), [0, 0, 0, 0, 0]);
    const bus = (m as unknown as { bus: { peek(address: number): number } }).bus;
    assert.equal(bus.peek(0x06) & 0x80, 0x80, 'the game can still read the old touch in CXBLPF');
  });

  it('presses the start trigger in kernel only when the description has one', async () => {
    const description = await probeRom({ romPath });
    const step = mock.method(AtariMachine.prototype, 'step');
    const pressed = async (trigger: 'fire' | 'none'): Promise<number[]> => {
      step.mock.resetCalls();
      // One sampled frame, because the later ones move the joystick on purpose.
      await analyzeKernel({ romPath, description: { ...description, start: { ...description.start, trigger } }, sampleFrames: 1 });
      return [...new Set(step.mock.calls.map((c) => c.arguments[0] ?? 0))];
    };
    try {
      assert.deepEqual(await pressed('none'), [0]);
      assert.deepEqual(await pressed('fire'), [0, INPUT_BITS.fire]);
    } finally {
      step.mock.restore();
    }
  });

  it('waits for a game that is slow to begin before measuring it', async () => {
    const slowPath = path.join(tmpDir, 'slow.bin');
    fs.writeFileSync(slowPath, buildSlowStartRom(200));
    const description = await probeRom({ romPath: slowPath });
    assert.equal(description.start.trigger, 'fire');
    // The 200 frames begin at the press; the usual press and settle cover the first 24.
    assert.equal(description.start.waitFrames, 180);
    assert.equal(description.controls.actions?.left?.latencyFrames, 1);

    const played = await playRom({ romPath: slowPath, description, player: 'random', frames: 90, seed: 4 });
    assert.equal(played.run.startedAtFrame, 60 + 6 + 18 + 180);
    assert.ok(played.responses!.some((r) => r.latencyFrames !== null));

    const { waitFrames: _, ...start } = description.start;
    const tooSoon = await playRom({ romPath: slowPath, description: { ...description, start }, player: 'random', frames: 90, seed: 4 });
    assert.ok(tooSoon.responses!.every((r) => r.latencyFrames === null));

    fs.writeFileSync(slowPath, buildSlowStartRom(10));
    assert.equal((await probeRom({ romPath: slowPath })).start.waitFrames, undefined, 'a quick start needs no wait');
  });

  it('says "not run", not "disagree", when the second emulator gave nothing to compare', { skip: !fs.existsSync('/usr/bin/true') }, async () => {
    const trace = await playRom({ romPath, player: 'idle', frames: 5 });
    const report = await verifyTrace({ romPath, trace, gopher2600Path: '/usr/bin/true' });
    assert.equal(report.ran, false);
    assert.equal(report.verdict, 'not run');
  });
});
