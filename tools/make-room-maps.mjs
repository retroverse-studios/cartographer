// Makes the landing page's room maps from a route that Cartographer found.
// Plays the route on the real ROM, saves a picture of each room, and writes
// where both shapes were on every frame.
//
// Usage: npm run build && node tools/make-room-maps.mjs <stella-was-alone.bin>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AtariMachine, sha256Hex } from '../dist/machine.js';
import { writePng } from '../dist/png.js';

const top = fileURLToPath(new URL('../', import.meta.url));
const romPath = process.argv[2];
if (!romPath) throw new Error('Give the path of stella-was-alone.bin');
const rom = new Uint8Array(fs.readFileSync(romPath));
const route = JSON.parse(fs.readFileSync(path.join(top, 'examples/stella-was-alone.route.json'), 'utf8'));
if (sha256Hex(rom) !== route.rom.sha256) throw new Error('This is not the ROM the route was made on.');

// RAM addresses from the game's symbol file, less $80.
const CHAR_X = 0x00, CHAR_Y = 0x02, GOAL_X = 0x0c, GOAL_Y = 0x0e, STATE = 0x16, LEVEL = 0x18;
const PLAY = 1, DONE = 2, ROOMS = 10, LINES = 200;
// Each shape's size. Its top line is drawn at twice its y, plus TOP.
const TOP = 4;
const SHAPES = [{ w: 8, h: 18 }, { w: 16, h: 6 }];

const coloured = (p) => (p & 255) !== ((p >> 8) & 255);

const machine = await AtariMachine.create(rom, { seed: route.run.seed, variation: route.run.variation });
const rooms = [];
let mask = 0, next = 0;
for (let frame = 0; frame < route.run.frames; frame++) {
  while (next < route.inputs.length && route.inputs[next].frame === frame) mask = route.inputs[next++].mask;
  const shot = machine.step(mask, true);
  const ram = machine.ram();
  const level = ram[LEVEL];
  if (level >= ROOMS || (ram[STATE] !== PLAY && ram[STATE] !== DONE)) continue;
  const room = (rooms[level] ??= { path: [], done: false, lights: [] });
  if (room.done) continue;
  const at = [ram[CHAR_X], ram[CHAR_Y], ram[CHAR_X + 1], ram[CHAR_Y + 1]];
  room.path.push(at);
  room.done = ram[STATE] === DONE;
  if (room.path.length === 4) {
    // Take the picture once the room is drawn. The shapes and lights are the
    // only coloured things in it, so note those pixels to fill in later.
    room.picture = shot.pixels.slice(0, shot.width * LINES);
    room.holes = [...room.picture.keys()].filter((i) => coloured(room.picture[i]));
  }
  // Fill each one from the first frame that shows what is behind it.
  room.holes = room.holes?.filter((i) => {
    if (coloured(shot.pixels[i])) return true;
    room.picture[i] = shot.pixels[i];
    return false;
  });
  // The lights blink. Copy each one from the first frame that shows it.
  for (let c = 0; c < at.length / 2 && room.picture; c++) {
    const x0 = ram[GOAL_X + c], y0 = ram[GOAL_Y + c] * 2 + 6;
    const covered = SHAPES.some((s, o) => at[o * 2] < x0 + 9 && at[o * 2] + s.w > x0 - 1);
    if (room.lights[c] || y0 + 22 > LINES || covered) continue;
    const light = [];
    for (let y = y0; y < y0 + 22; y++) {
      for (let x = x0; x < x0 + 8; x++) {
        const p = shot.pixels[y * shot.width + x];
        if (coloured(p)) light.push([y * shot.width + x, p]);
      }
    }
    if (light.length < 100) continue;
    room.lights[c] = light;
  }
}
if (rooms.length !== ROOMS || rooms.some((r) => !r.done)) throw new Error('The route did not finish ten rooms.');

rooms.forEach((r, i) => {
  if (!r.lights[0] || (i > 1 && !r.lights[1])) console.warn(`room ${i + 1}: a light was never seen`);
  if (r.holes.length) console.warn(`room ${i + 1}: ${r.holes.length} pixels never uncovered`);
  for (const [at, p] of r.lights.flat()) r.picture[at] = p;
  writePng(path.join(top, `site/rooms/${i + 1}.png`), 160, LINES, r.picture, 2);
});

// Rooms 1 and 2 have Stella alone, so Alex is left out.
const data = rooms.map((r, i) => r.path.map((p) => (i < 2 ? p.slice(0, 2) : p)));
fs.writeFileSync(
  path.join(top, 'site/rooms.js'),
  `// Made by tools/make-room-maps.mjs. One list per room, one entry per frame: Stella x, y, then Alex x, y.\nconst ROOMS = [\n${data.map((r) => JSON.stringify(r)).join(',\n')}\n];\n`,
);
console.log(data.map((r, i) => `room ${i + 1}: ${r.length} frames`).join('\n'));
