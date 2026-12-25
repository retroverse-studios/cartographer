// Finds out which button presses the game answered, and how soon.
//
// Most games change some memory and part of the picture on every frame, so a
// change after a press proves nothing. Each press is instead tried twice from
// the same moment: once as it was made, and once with only that press left out.
// The emulator is deterministic, so any difference between the two is the
// game's answer to the press.
import type { AtariMachine } from './machine.js';
import type { InputResponse } from './types.js';

/** How many frames a game gets to answer a press. */
export const RESPONSE_WINDOW = 10;

interface Shown {
  pixels: Uint32Array;
  sound: string;
  audible: boolean;
}

function samePicture(a: Uint32Array, b: Uint32Array): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * `machine` must be freshly reset with the run's seed and variation; `masks`
 * is the input on every frame. Only presses from `startFrame` on are tried.
 * Letting a button go is not a press.
 */
export async function findResponses(machine: AtariMachine, masks: number[], startFrame: number): Promise<InputResponse[]> {
  const out: InputResponse[] = [];
  let now = 0;
  for (let press = Math.max(1, startFrame); press < masks.length; press++) {
    if ((masks[press] & ~masks[press - 1]) === 0) continue;
    // Save one frame early: after a fast load the picture is exact only from the second frame on.
    while (now < press - 1) machine.step(masks[now++], false);
    const before = machine.save(true);

    const show = async (mask: number, stopWhen?: (frame: number, shown: Shown) => boolean): Promise<Shown[]> => {
      await machine.load(before);
      machine.step(masks[press - 1], false);
      const seen: Shown[] = [];
      for (let f = 0; f < RESPONSE_WINDOW; f++) {
        const fr = machine.step(mask, true);
        seen.push({
          pixels: fr.pixels,
          sound: fr.audioWrites.map((w) => `${w.reg}:${w.value}`).join(','),
          audible: fr.audioActive,
        });
        if (stopWhen?.(f, seen[f])) break;
      }
      return seen;
    };

    const without = await show(masks[press] & masks[press - 1]);
    let latencyFrames: number | null = null;
    await show(masks[press], (f, withPress) => {
      const other = without[f];
      const heard = withPress.sound !== other.sound && (withPress.audible || other.audible);
      if (!heard && samePicture(withPress.pixels, other.pixels)) return false;
      latencyFrames = f + 1;
      return true;
    });
    out.push({ frame: press, mask: masks[press], latencyFrames });
    await machine.load(before);
  }
  return out;
}
