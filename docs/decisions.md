# Decisions

Settled choices and open questions. Add to this file as things are decided.
Start a session by reading it, `01-spec.md` and `02-formats.md`.

## Settled

**1. A separate project.** Raised by the author on 2026-11-28 while planning
Game 3 of `../stellas-evolution`. It lives in its own folder and its own
sessions so that it does not slow the games down.

**2. It complements the solver and Lockstep, and does not replace them.** The
solver proves what cannot be done and Lockstep verifies a cartridge against its
Python model. Cartographer plays and analyses any real ROM directly.

**3. No generative AI as the player.** The author's direction: existing search,
probing and analysis methods play and measure the ROM. Generative AI may be
used outside the play loop to read a manual (`read`, after Docling conversion)
or to summarise a finished report, never to pick inputs frame by frame.

**4. Search and probing before learning.** Probing, rule-free bots and
Go-Explore need no training, work on zero-score puzzle games as well as arcade
games, and run fast on a laptop. Learning players stay optional at M7.

**5. Measures are reported as numbers. Meanings are guesses.** Difficulty,
findability, replay value, responsiveness and skill expression stay hypotheses
until compared with people playing.

**6. No commercial ROMs in the repository or its tests.** Clarified 2026-12-13:
no commercial ROMs are ever committed, shipped or downloaded by Cartographer.
The tool itself works on any 2600 ROM a user supplies locally for private study
and game-design analysis.

**7. Atari 2600 only.** The author's direction, 2026-11-30. The 2600 is unusual
enough to deserve its own tool, and its small state (128 bytes of RIOT RAM plus
optional cartridge RAM, two sticks and console switches) makes probing, kernel
profiling and search cheap.

**8. TypeScript / JavaScript on Node, running offline.** The author's direction,
2026-11-30, refined 2026-12-13. The emulator is `6502.ts`, which Cartwright,
Keepers and Spell Caster already use. The same core runs as a Node CLI and can
run in a browser page with no server. `headless.py` and Gopher2600 remain
optional second opinions for input replay.

**9. The name is Cartographer.** The author's choice, 2026-11-30, replacing the
working title "Atari Playtester". It maps a cartridge: controls, variations,
kernel shape, reachable states and design metrics. It pairs with Cartwright,
which makes cartridges.

**10. Five small tools sharing two JSON formats, inside Cartographer.**
Settled 2026-12-13. Rather than splitting into a separate sibling repo while
Cartographer had no code yet, Cartographer becomes the umbrella CLI with five
composable subcommands (`probe`, `read`, `play`, `measure`, `kernel`) passing
`description.json` and `trace.json` between them (`docs/02-formats.md`). The
original Go-Explore room mapper is the `explore` player inside `play`.

**11. Human recordings use the same trace format.** Settled 2026-12-13. A human
playthrough recorded as an input list feeds into `play` and `measure` just like
a bot run, giving a direct baseline for comparing bot measures against real
play.

**12. Start with `probe` and `kernel`, then `play`, `measure`, `read`.**
Settled 2026-12-13. `probe` reuses proven `6502.ts` inspection patterns from
Cartwright and creates the `description.json` that every later tool consumes.

**13. MIT licence.** Settled 2026-12-13 (`LICENSE`). Michael Borck is the
author of both Cartwright and Cartographer and chooses MIT for Cartographer to
match `../keepers`, `../lockstep`, `../hey-stella` and `../atari-lab-kit`.

**14. Direct Docling async API for `read`, with `.docling.json` caching and `lens-extract` JSON support.**
Settled 2026-12-13. Direct HTTP calls from Node keep Cartographer free of a
Python dependency and return Markdown tables directly (`document.md_content`).
Auth uses `DOCLING_TOKEN` from the environment only, never written to files or
code. Each converted PDF saves `<name>.docling.json` beside it so no PDF is
uploaded twice unless `--force-ocr` or `--no-cache` is passed. If a user runs
`lens-extract` externally for OCR provenance, `read` also accepts
`.extract.json` files directly and reports OCR span counts and pages.

**15. Borrow from Gopher2600 and Stella. Do not rebuild what they do.**
The author's direction, 2026-12-15. Cartographer's own work is automating
play, measuring, and reporting. Inspection that other tools already do well is
borrowed from them.

- **6502.ts plays.** It runs inside Node and in the browser recorder, fast
  enough for search and for long traces. `probe`, `play`, `measure` and
  `kernel` stay on it.
- **Gopher2600 gives the facts and the second opinion.** Its `disasm` mode
  finds the code; `src/disasm.ts` now only reads that listing and counts
  register use. Two limits found on the 16 RetroVerse ROMs: on 3E cartridges
  only the fixed bank is listed, and the listing decodes some data as code, so
  `src/disasm.ts` trusts a register access only at its plain address, from a
  documented opcode, in an instruction that does not overlap the one before. Its `headless` mode is the debugger with no
  window: commands on standard input, text back. Tried on Stella Was Alone
  with v0.57.2, these work: `STEP FRAME`, `STEP BACK`, `REWIND <frame>`,
  `STICK`, `PANEL`, `RAM`, `CPU`, `TV`, `CARTRIDGE`, `SCREENSHOT`. It is the
  second emulator of open question B: replay a trace's inputs there and
  compare RAM and line counts (now the `verify` command).
- **Stella gives a quick check.** `stella -rominfo <rom>` prints the cartridge
  type, to compare with Cartographer's own detection.
- **Both are optional programs, not packages.** Look on the PATH, allow a flag
  or environment variable for the path, and if one is missing skip that check
  and say so in one line. Never stop to ask. A `doctor` command lists what was
  found. Gopher2600 is GPL-3 and Stella is GPL; running them as separate
  programs leaves Cartographer's MIT licence as it is.
- **Getting Gopher2600.** It is not in Homebrew, and `go install` fails
  because the repository is over Go's size limit. The Apple Silicon release
  download aborts when started from a script (its bundled SDL2 library fails
  on load). Build it from source at a pinned tag with Go and SDL2, as
  `deep-six/.tools/gopher2600` was built.

**16. Facts first, then play. No single score yet.** The author's direction,
2026-12-15. The order of work on any ROM is the facts that need no play
(cartridge type, disassembly, symbols, how the screen is drawn), then probing,
then play and measures. Static facts cannot say how a game plays, so any
replay or design measure comes from running it. Puzzle games and shooters are
too different for one number; measures are compared within a family of similar
games until checked against people playing (decision 5).

## Open

**B. The second emulator.** Settled as Gopher2600 by decision 15, and built
on 2026-12-15 as the `verify` command (`src/verify.ts`). What was learned:

- Compare by scanlines, not frames. The two emulators end a frame at
  different points and count frames differently when a game's vertical sync
  is irregular. `verify` asks 6502.ts how many scanlines each step took,
  steps Gopher2600 the same number with `STEP SCANLINE`, and reads RAM from
  both at that instant.
- Gopher2600's headless mode reads 256 bytes of input at a time and loses a
  command cut by that edge. `SCRIPT <file>` does nothing there and `GOTO`
  does not return. So commands go in writes under 256 bytes, each ended by
  `TV`, and the next write waits for the answer.
- RAM that a game uses before setting it differs between emulators, as it
  does between consoles. `verify` plays the trace in 6502.ts with two other
  sets of power-on contents and leaves out any byte that changes.
- Read RAM at the start of a scanline in both. 6502.ts ends a step part way
  along a line; a byte that changes during the picture then differs for no
  real reason. For `verify`, each 6502.ts step runs on to the next line start
  (`alignStepsToLineStart` in `src/machine.ts`).
- Allow one line of offset. 6502.ts starts 21 colour clocks into a line and
  Gopher2600 starts at the line's beginning, so a game's first WSYNC can fall
  on different lines and the game stays one line apart from then on. Found by
  following byte $81 of Wake Diver line by line: Gopher2600 changed it exactly
  one line before 6502.ts, all through the frame. `verify` tries offsets 0,
  -1 and +1 and reports the one used. All five 3E cartridges need -1.
- With these, all fifteen cartridges match on every compared byte. The traces
  are short, random and joystick only, so this is a first result, not proof.

`stable-retro` is for learning players at M7 only.

**C. Fast save and load in 6502.ts.** Settled and built on 2026-12-17
(`src/faststate.ts`). It walks every object reachable from the board and
records its values, without naming any private field of 6502.ts, and puts them
back into the same objects. A load takes about 0.1 ms at any depth; a replay
load took longer the further into the game it was. On 15 cartridges, 70 steps
after each of six loads matched an unbroken run in RAM, pixels, scanlines and
collisions. `save(true)` makes a fast save; the inputs are always kept as well,
so a trace never depends on it. `save(true, true)` also keeps the half-drawn
picture, so the first picture after a load is exact. `probe` has used it since
2026-12-29: the same output on 16 cartridges in about a third of the processor
time.

**D. Sharing it.** Decide after running on real homebrew cartridges and seeing
what findings hold up. Being Node/TypeScript, it could go on npm later.

**E. A git repository.** Settled on 2026-12-17. Public at
https://github.com/retroverse-studios/cartographer, under MIT (decision 13).
Since 2026-12-22 GitHub runs the tests on every push.

**F. Optional LLM extractor in `read`.** Docling async conversion, caching and
deterministic Markdown extraction are implemented (decision 14). Optional LLM
extraction for messy scanned manuals remains open.

**G. Human play data.** A standalone offline browser recorder now lives in
`recorder/index.html` (Decision 11) and exports `trace.json` files using the
same `6502.ts` loop and `INPUT_BITS` encoding as the CLI. Collecting human play
baselines across multiple people remains open.
