import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { chooseCell, mulberry32, playRom } from '../play.js';
import { probeRom } from '../probe.js';
import { buildSyntheticRom } from './synthetic.js';

describe('Explore', () => {
  it('tries a few good moments as often as many poor ones when told what progress looks like', () => {
    const triesOfTheGoodOne = (bySigns: boolean): number => {
      const cells = Array.from({ length: 101 }, (_, i) => ({ good: i === 100, progress: i === 100 ? 2 : 0, visits: 0 }));
      const rng = mulberry32(1);
      for (let i = 0; i < 1000; i++) chooseCell(cells, bySigns, rng)!.visits++;
      return cells[100].visits;
    };
    const plain = triesOfTheGoodOne(false);
    const guided = triesOfTheGoodOne(true);
    assert.ok(plain <= 11, `plain: ${plain} of 1000`);
    assert.ok(guided > 400 && guided < 600, `guided: ${guided} of 1000`);
  });

  it('takes both kinds of condition, and refuses one it cannot read', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cartographer-explore-'));
    try {
      const romPath = path.join(tmpDir, 'synthetic.bin');
      fs.writeFileSync(romPath, buildSyntheticRom());
      const description = await probeRom({ romPath });
      const search = (when: string[], prefer: string[]) => {
        description.memory.cell = { mode: 'ram_fields', fields: ['0x80'], when, prefer };
        return playRom({ romPath, player: 'explore', exploreIterations: 8, exploreRolloutFrames: 20, description });
      };
      // This ROM keeps the stick in RAM $80: bit $40 is clear while it is pushed left, so $BF is left alone.
      const pushed = await search(['0x80=0xBF'], ['0x80&0x40']);
      assert.equal(pushed.explore?.cellsVisited, 2, 'the start, and the stick pushed left');
      for (const bad of ['HomeNow&0x80', '0x80', '0x80&', '0x80=x']) {
        await assert.rejects(() => search([], [bad]), /should be Name=value/, bad);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
