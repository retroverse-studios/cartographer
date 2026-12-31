# Spec

Written 2026-11-28, expanded 2026-12-13 to cover ROM probing, manual reading,
design measurement, kernel fingerprinting and assisted play alongside the
original reachability explorer. Figures in it are targets until a build measures
them. Claims about outside tools are marked where they still need checking.

## Background

### How machines learned to play and study Atari

- **The Arcade Learning Environment, 2013.** Wrapped Stella so a program could
  press the joystick and read back the screen and score. Hardcoded to a fixed
  set of commercial ROMs.
- **DQN, 2013 and 2015.** Learned dozens of score-based games from pixels and
  points alone, but stalled on sparse-reward games such as Montezuma's Revenge.
- **Go-Explore, 2019 (Nature 2021).** Solved sparse-reward exploration with a
  simple archive: store distinct cells reached so far, return to a promising
  cell via a saved state, and explore from there.
- **Exploration and design extraction.** Zhan, Aytemiz and Smith (2018) mapped
  reachable game states from the 2600 to the N64. Tom Murphy VII's learnfun and
  playfun (2013) played NES games from RAM with saved states. Osborn, Summerville
  and Mateas's Automated Game Design Learning (2017) and Mappy (2017) learned
  mechanics and maps directly from NES play. OCAtari (2023) mapped 2600 RAM
  bytes to game objects for around 24 classic games using hand-written rules.
- **Tool-assisted runs.** BizHawk records cycle-exact 2600 input movies and
  supports Lua scripting and RAM search.

A search in November and December 2026 found no single 2600 tool that ties ROM
probing, manual ingestion, headless playtesting, design metrics and kernel
fingerprinting together.

### Two halves of testing in RetroVerse

The `../stellas-evolution`, `../keepers` and `../lockstep` projects build a
Python copy of each game's rules beside the cartridge. That model lets code
players test balance and prove level solvability, and then a headless script
checks the built ROM against the model tick by tick.

That works only when you wrote the rules. Cartographer is the ROM-first half:
it works directly on any built 2600 ROM, with or without a symbol file, a
manual or a Python model.

| | Python model (Lockstep / solver) | Cartographer |
| --- | --- | --- |
| Works on | A copy of the game's rules | Any built 2600 ROM |
| Proves something is impossible | Yes | No, it can only fail to find it |
| Catches a gap between model and ROM | Only with a custom compare script | Yes, plays the real ROM directly |
| Analyses third-party or classic ROMs | No | Yes |
| Needs rewriting per game | Yes | No, driven by a JSON description |

## Architecture: five small tools, two JSON files

Cartographer is one package with five composable subcommands that communicate
through two plain JSON formats documented in `docs/02-formats.md`:

1. **`description.json`** describes a cartridge: hardware facts, controls,
   start sequence, variations, optional RAM bindings and manual-extracted rules.
2. **`trace.json`** records one playthrough: metadata, inputs, sampled RAM,
   frame scanline counts, TIA audio and collision events, screen digests and
   optional keyframe snapshots.

```
  ROM (.bin/.a26)               Manual PDF / URL / Markdown
        |                                  |
        v                                  v (Docling API or local file)
  [1. probe]                         [2. read]
  static + active ROM probe          extract controls, rules, variations
        |                                  |
        +-----> merge & cross-check <------+
                        |
                        v
                 description.json  (compatible with Hey Stella & Cartwright)
                        |
                        v
                  [3. play]  <--- players: idle, random, sweep, script,
                  headless 6502.ts         explore (Go-Explore), human replay
                        |
                        v
                    trace.json (+ optional PNG keyframes / filmstrip)
                        |
                        v
                 [4. measure]
                 design metrics, variation diffs, cross-game comparisons

  ROM (.bin/.a26) ---> [5. kernel] ---> kernel-report.json
                        per-scanline TIA write profiler & kernel classifier
```

## The parts

### 0. The machine interface

One small interface that any emulator can sit behind (`src/machine.ts`):

- `reset()` boots the console cleanly with deterministic state.
- `step(input)` advances one TV frame with joystick 0, joystick 1 and console
  switches (`reset`, `select`, `bw`, `diffLeft`, `diffRight`).
- `save()` and `load(state)` capture and restore full machine state.
- `ram()` returns the 128 bytes of RIOT RAM (plus Superchip/cartridge RAM when
  present).
- `frameInfo()` returns the line count of the last frame, the RGBA pixel
  buffer on request, and per-frame TIA events (sound writes, collision latches,
  per-scanline TIA register writes when profiling is enabled).

Everything else is written against this interface and nothing else.

### 1. `probe` (ROM in, draft `description.json` out)

Extends the static and dynamic inspection ideas from Cartwright's Learn tab
(`../cartwright/src/lib/learn/`):

- **Static pass:** reads Gopher2600's disassembly (`gopher2600 disasm`),
  records TIA/RIOT register reads and writes, counts instructions, other
  bytes, padding and subroutines. Skipped, with a line saying so, when
  Gopher2600 is not installed (decision 15).
- **Cartridge check:** compares the detected cartridge scheme with
  `stella -rominfo` when Stella is installed.
- **Symbol ingestion (optional):** if a DASM `.sym` file is provided, attaches
  exact variable names and RAM addresses.
- **Start-trigger probe:** from boot, branches saved states and tests waiting,
  pressing `RESET`, pressing `FIRE`, and moving the stick to discover what
  exits the title or attract screen.
- **Variation probe:** taps `SELECT` repeatedly from the title state and counts
  distinct screen/RAM signatures until they cycle (or hit a cap). Checks
  whether `SWCHB` difficulty and TV-type switches are read or alter state.
- **Control and RAM sensitivity probe:** once in play, forks a saved state and
  holds each direction (`left`, `right`, `up`, `down`, `fire`, and Player 2 if
  `SWCHA` low nibble / `INPT5` is read) for short windows. Records:
  - which inputs actually change RAM, pixels or sound
  - input-to-feedback latency (frames until first visual or audio change)
  - candidate RAM roles by watching change patterns across probes (position
    candidates that move monotonically with stick directions, timer candidates
    that tick at a steady rate, BCD score candidates that stay valid decimal
    digits and increase monotonically during play with carry into adjacent
    bytes, and fire-coupled bytes). Every inferred address is reported as a
    candidate with confidence and evidence, to be confirmed by a person or a
    symbol file.

### 2. `read` (manual or web page in, enriched `description.json` out)

Ingests a PDF manual, web page, cached Docling result, `lens-extract` output or
plain Markdown/text document:

- For PDFs and URLs, talks directly to a Docling Serve async API
  (`/health`, `/v1/convert/file/async` or `/v1/convert/source/async`,
  `/v1/status/poll/<task_id>`, `/v1/result/<task_id>`), reading `DOCLING_URL`
  and `DOCLING_TOKEN` from the environment only (never printed, saved or
  hardcoded). Saves `<name>.docling.json` next to each PDF and reuses the
  cached file on later runs unless `--force-ocr` or `--no-cache` is passed.
- Also reads local `.md`/`.txt` files directly with no server, and accepts
  `lens-extract` `.extract.json` files (filtering to `body` spans and reporting
  how many spans came from `ocr` and on which pages).
- Parses control names, semantic actions (e.g. `fire` = `"jump"`), console
  switch meanings, variation tables and game goals deterministically. Optional
  LLM extraction stays outside the play loop (decision 3).
- **Cross-checks** manual claims against `probe` findings and records any
  mismatches (for example, a manual claiming 16 variations when `SELECT` only
  cycles 8, or mentioning paddles when the ROM does not read `INPT0-3`).
- Emits control mappings compatible with `../hey-stella/profiles/` so one
  description serves both tools.

### 3. `play` (ROM + `description.json` + player in, `trace.json` out)

Runs the cartridge headless under a chosen player and writes a replayable
`trace.json` (and optional event-triggered PNG keyframes or contact sheet):

- **`idle`:** presses start, then holds nothing. Baseline for pressure and
  attract/death behaviour.
- **`random`:** holds random valid inputs from `description.json` for short
  runs (weighted toward active inputs discovered by `probe`).
- **`sweep`:** systematically exercises each control, combination and game
  variation (via `SELECT` and difficulty switches).
- **`script` / `replay`:** plays back an existing input schedule or a recorded
  human playthrough, optionally re-verifying RAM and 262-line stability.
- **`explore` (Go-Explore):** Cartographer's original reachability mapper.
  Keeps an archive of cells (from declared RAM fields when known, or coarse
  screen/RAM digests when unknown), returns to under-visited cells via `load()`,
  explores with varied inputs, and finds reachable rooms, stuck states and
  shortest routes. Supports constrained input models such as the Hey Stella
  voice latency model (M6).

Because `play` owns `save()`, `load()` and replayable input files, tool-assisted
runs (checkpoint rewind, ghost routes, frame-step editing) build directly on
the same trace format with no separate engine.

### 4. `measure` (one or more `trace.json` files in, design report out)

Turns raw traces into concrete, repeatable numbers. By decision 5, every metric
is reported as a measured number; any link to "fun" stays a hypothesis until
checked against people playing.

Single-trace measures:

- **Frame health:** min/max scanlines, count of non-262 frames, crash flags.
- **Responsiveness:** median and min frames from input change to first visible
  pixel change or audio write (`AUDV0`/`AUDV1`).
- **Time to first event:** frames from game start to first movement, first
  sound, first collision (`CX*`), first score change (if known) and first death
  or reset.
- **Restart friction:** frames from death/game-over back to active play.
- **Visual craft:** sprite/pixel flicker ratio (high-frequency alternating
  pixels across consecutive frames), foreground/background NTSC luminance
  contrast, mean screen fill (% lit pixels).
- **Pacing and escalation:** per-second pixel-delta rate, collision density,
  audio activity, and RAM novelty curve over the length of the run.
- **Reachability (from `explore` traces):** cells reached, stuck-state share,
  shortest finish in frames and inputs, timing tolerance (frames early/late an
  input can shift and still succeed), distinct route count.

Comparative measures (across multiple traces):

- **Policy spread (skill expression):** compare `idle` vs `random` vs `explore`
  vs a recorded human run. Screen and RAM novelty spreads work on any ROM with
  no memory map; score-based skill spread requires a confirmed score byte (from
  a symbol file or a confirmed `score_bcd` candidate), an `explore` goal, or a
  recorded human baseline.
- **Variation delta:** compare Variation 1 vs Variation N or Difficulty A vs B
  to see which switches materially change play.

### 5. `kernel` (ROM in, kernel report out)

A focused hardware-level lens for studying how 2600 games draw their screens
and spotting simplified kernel patterns:

- Hooks every TIA register write with its exact scanline and colour-clock
  position over a window of active gameplay frames.
- Classifies kernel structure:
  - active visible scanline span and vertical resolution (1-line, 2-line,
    multi-line banded)
  - playfield symmetry (`CTRLPF` mirror vs repeat, and whether `PF0/1/2` are
    rewritten mid-scanline for an asymmetric playfield)
  - sprite usage: `GRP0/1`, `NUSIZ0/1`, `VDELP0/1`, `RESP0/1` count per frame
    (detects vertical multiplexing and 48-pixel 6-digit score kernels)
  - flicker detection (sprites alternating presence across consecutive frames)
  - colour richness (distinct `COLUBK`, `COLUPF`, `COLUP0`, `COLUP1` per frame)
  - scanline timing pressure and VBLANK/Overscan balance.
- Outputs a compact fingerprint JSON so batches of cartridges can be clustered
  by kernel family.

## Which emulator

**6502.ts (v1.1.4), in TypeScript/Node, running offline.** Settled in decision
8. Cartwright (`../cartwright`), Keepers (`../keepers`) and Spell Caster
(`../hey-stella`) already use it. It handles 2K, 4K, F8, F6, F4, F4SC, E0, 3F,
3E, DPC, DPC+ and CDF cartridges.

**Save and load in 6502.ts:** 6502.ts does not ship a built-in `serialize()`
method. Cartographer supports two modes behind `save()` / `load()`:

1. **Replay snapshots (default baseline):** stores the exact input stream from
   boot and replays deterministically. Always exact, zero coupling to private
   emulator fields, and serves as the reference check for fast snapshots.
2. **Fast state snapshots (for Go-Explore):** deep-copies the processor, RIOT,
   TIA and cartridge register arrays, verified by tests against replay parity.

Secondary emulators (`headless.py`, Gopher2600, Stella, `stable-retro`) remain
optional second opinions that read the same `trace.json` input log.

## The test set

Tested on the author's own cartridges and tiny synthetic ROMs (never commercial
ROMs in the repository):

- `../stellas-evolution/games/01-stella-was-alone/build/stella-was-alone.bin`
  (4K puzzle platformer, 10 rooms, symbol file and manual available)
- `../stellas-evolution/games/02-stella-was-together/build/stella-was-together.bin`
  (8K F8 puzzle platformer, 11 floors, symbol file and solver available)
- `../keepers/games/01-arcade/build/arcade.bin` (32K F4SC management game,
  banded kernel, symbol file and manual available)
- `../keepers/games/02-junction/build/line.bin` and other Keepers cartridges
- `../hey-stella/rom/` (Spell Caster, for voice-model testing)

## Order of work

| Step | Status | Done when |
| --- | --- | --- |
| M0 | Done | Package scaffolded in TypeScript/Node (MIT). Machine interface wraps 6502.ts with VSYNC-to-VSYNC scanlines, 3E auto-detection up to 256K, Superchip RAM detection, TIA write hooks, audio/collision capture and deterministic replay save/load. `description.json` and `trace.json` schemas written down |
| M1 | Done | `probe` runs on any ROM, extracts static and dynamic facts, start trigger (including timed story cards), `SELECT` variations, active controls, input latency and candidate RAM roles (position, timer, BCD score with carry), writing a draft `description.json` |
| M2 | Done | `kernel` profiles per-scanline TIA writes, classifies kernel shape/symmetry/multiplexing/flicker/48px-score and prints a clean report |
| M3 | Done | `play` runs `idle`, `random`, `sweep`, `script` and `explore` (Go-Explore with quantized RAM cells, goal targeting and voice-delay model), saves `trace.json` and PNG keyframe contact sheets. Verified solving Room 1 of Stella Was Alone (72f normal, 173f at 30f voice delay) |
| M4 | Done | `measure` scores single traces and compares multiple traces (`policy_spread`, `variation_diff`, `cross_game`). `batch` builds a standalone offline HTML report with kernel clusters and contact sheets (run across 16 RetroVerse ROMs). Offline browser human-play recorder built in `recorder/index.html` |
| M5 | Done | `read` ingests local Markdown/text, `lens-extract` `.extract.json` (with OCR page counts), and PDF/HTML/URLs via Docling Serve async API (`DOCLING_TOKEN` from env, `.docling.json` caching), supports optional quote-grounded `--llm` extraction with conflict logging, cross-checks claims against `probe`, and emits Hey Stella `.toml` profiles |
| M6 | Part done | Done: Go-Explore finishes all ten rooms of Stella Was Alone from the title screen, checked against the game's solver (`compare/stella_was_alone.py`) and Gopher2600; fast savestates checked against unbroken runs. The first three floors of Stella Was Together, checked against that game's checker (`compare/stella_was_together.py`). To do: its other eight floors; voice input model checks every duel in Spell Caster |
| M7 | Part done | Second-emulator replay check: done as `verify` (Gopher2600 headless, scanline-locked RAM comparison); all fifteen test cartridges agree on short joystick traces. Later: learning players through `stable-retro` |

## Where it connects

- **Cartwright (`../cartwright`):** can export `description.json` directly from
  known game variables, and borrows/shares `6502.ts` inspection patterns.
- **Hey Stella (`../hey-stella`):** shares control-profile vocabulary and uses
  Cartographer's delayed-input model to test voice playability.
- **Lockstep (`../lockstep`) and Keepers (`../keepers`):** Cartographer checks
  finished ROMs independently of their Python rule models and lets you compare
  your cartridges against other 2600 games using the same metrics.
- **Design notes (`../atari-game-design`):** `measure` and `kernel` provide
  empirical data for studying why classic hits work and which simplified kernels
  cover a genre.

## Out of scope

- Generative AI playing games frame by frame.
- Modifying a game's ROM.
- Shipping or downloading commercial ROMs.
- Proving mathematical impossibility (that stays the solver's job).

## Sources

- Go-Explore: Ecoffet, Huizinga, Lehman, Stanley and Clune, "First return, then
  explore", Nature 590, 2021. https://www.nature.com/articles/s41586-020-03157-9
  and https://arxiv.org/abs/1901.10995
- Automated Game Design Learning: Osborn, Summerville and Mateas, 2017.
  https://arxiv.org/abs/1707.03333 and https://github.com/JoeOsborn/mechlearn
- Mappy: Osborn, Summerville and Mateas, "Automatic Mapping of NES Games with
  Mappy", 2017. https://arxiv.org/abs/1707.03908
- OCAtari: Delfosse et al., "OCAtari: Object-Centric Atari 2600 Reinforcement
  Learning Environments", 2023. https://arxiv.org/abs/2306.08649 and
  https://github.com/k4ntz/OC_Atari
- Zhan, Aytemiz and Smith, "Taking the Scenic Route: Automatic Exploration for
  Videogames", 2018. https://arxiv.org/abs/1812.03125
- Go-Explore for reachability testing in 3D games, 2022.
  https://arxiv.org/abs/2209.00570
- Tom Murphy VII, learnfun and playfun, 2013. http://tom7.org/mario/
- stable-retro game integration: https://stable-retro.farama.org/integration
- The Arcade Learning Environment: https://ale.farama.org/env-spec/
- BizHawk Atari 2600: https://tasvideos.org/BizHawk/Atari2600
- 6502.ts: https://github.com/6502ts/6502.ts
- Docling: https://github.com/DS4SD/docling
