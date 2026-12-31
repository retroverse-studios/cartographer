# Where Cartographer is, and what to do next

Written 2027-01-01. Start here after a break. Update it at the end of a session.

## In one minute

Cartographer runs an Atari 2600 cartridge with no screen, finds out how it
works, plays it, checks the run in a second emulator, and measures it.

1. `probe` works out how to start the game and what the joystick does.
2. `play` plays it: idle, at random, from a recording, or searching for a goal.
3. `verify` plays the same inputs in Gopher2600 and compares memory.
4. `measure` and `kernel` report on the run and on how the picture is drawn.
5. `batch` does all of this for a list of games and writes one report.

It expects a joystick. Paddles and keypads come later.

## What works

- All ten rooms of Stella Was Alone, solved in one run (2026-12-17).
- The first three of eleven floors of Stella Was Together, solved in one run
  (2027-01-01).
- Both routes are in `examples/`. Both match Gopher2600 and the checker that
  comes with each game (`compare/`).
- 38 tests. GitHub runs the ones that need no game and no second emulator on
  every push.

## Next: floors 4 to 6 of Stella Was Together

These floors have doors. A character goes through one when the joystick is
pushed up inside its blinking column.

1. **Let the search push up.** It only uses the directions `probe` saw doing
   something, and on floor 1 up does nothing. Up is tried together with fire,
   never alone. The place to change is `resolveActionPool` in `src/play.ts`.
2. **Run the README's command with `--goal-count 6`.** Floor 2 took 1,222 tries,
   so allow several minutes, and try two or more seeds side by side.
3. **Compare.** `compare/stella_was_together.py` reads the doors of floors 4 to 6
   from the game's own tables, but has never been run on them.

## After that

- **Floors 7 to 11.** They have two worlds. Add `CurWorld` to `--cell-fields`, so
  that the same spot in each world counts as two places. The comparison skips
  these floors now; the game's checker has `survey_dual` for them.
- **Make the report again.** The one in `out/retroverse-report` is from
  2026-12-29, it is not in git, and several games have changed since.
- **Odd frames.** `measure` says Stella Was Together has pairs of 263 and 261
  line frames when the screen changes. `verify` counts 262 for the same frames in
  both emulators. Find out which is right before trusting the figure for any game.
- **People.** Set the measures beside what people say after playing. No program
  can do this part.

## Smaller things, not fixed

- See "Known problems" in the README.
- `verify` ends without an error code when it could not run.
- The browser recorder's bundle cannot be rebuilt from this repo.
- `kernel` calls a playfield mirrored when its count is a tie.

## Working on it

```
npm install
npm test
node dist/cli.js doctor
```

- `npm test` builds first and takes a few minutes.
- `doctor` says whether Gopher2600 and Stella were found.
- Tests that need a game look for it in a folder beside this one. If one fails
  after a game has changed, check the game first: on 2027-01-01 a test failed
  because Keepers Arcade had moved to another cartridge type.
- `probe --sym <game.sym>` adds the game's own memory names, which the searches in
  the README use.

The other documents: `01-spec.md` has the milestones, `02-formats.md` the two JSON
formats, and `decisions.md` what is settled and what is open.
