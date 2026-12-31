# Cartographer

**Website:** https://cartographer.retroverse.studio/

A toolkit that inspects, plays and measures Atari 2600 cartridges. It studies a
ROM from the outside, reads its manual if you have one, runs it headless with
different players, maps what can be reached, fingerprints its display kernel,
and reports design measures.

It is a tool, not a game, and the sister of Cartwright, which makes cartridges.
Until 2026-11-30 it was called Atari Playtester.

**Status, 2027-01-01:** v0.1 built (M0 through M5 done, 38 tests).
The CLI commands (`doctor`, `probe`, `read`, `play`, `verify`, `measure`, `kernel`,
`batch`) and the offline browser human-play recorder (`recorder/index.html`)
run. Reviews on 2026-12-15 and 2026-12-22 found wrong measures. Responsiveness
and collisions are fixed since; see "Known problems" below for the rest. Tested across 16 RetroVerse cartridges (4K to 256K 3E), live Docling
async PDF/HTML conversion, and Go-Explore solving all ten rooms of Stella Was
Alone in one run (and Room 1 with a 30-frame voice delay) and the first three
floors of Stella Was Together. What to do next is in `docs/handover.md`.

## Install

You need Node 22 or later.

```
git clone https://github.com/retroverse-studios/cartographer.git
cd cartographer
npm install
npm run build
npm test
node dist/cli.js doctor
```

The examples below write `cartographer` for `node dist/cli.js`. Tests that
need a game's ROM look for that project in a folder beside this one, and are
skipped when it is not there. GitHub runs the others on every push. The documents use the same layout: `../keepers`
means the `keepers` project at https://github.com/retroverse-studios.

## The tools

Each tool is a small command that reads or writes two plain JSON formats: a
**game description** (`description.json`) and a **play trace** (`trace.json`).

| Command | Input | Output | What it does |
| --- | --- | --- | --- |
| `doctor` | none | A short list | Says which optional helper programs were found (see below) |
| `probe` | ROM (+ optional `.sym`) | Draft `description.json` | Reads Gopher2600's disassembly of the ROM, checks the cartridge type against Stella, and probes controls, start triggers, `SELECT` variations, difficulty switches and reactive RAM bytes |
| `read` | Manual PDF or URL + `description.json` | Enriched `description.json` | Extracts controls, goals and variation tables through a Docling server (or local text/Markdown), and checks them against `probe` |
| `play` | ROM + `description.json` + player | `trace.json` (+ optional PNG frames) | Runs the ROM headless with a player (`idle`, `random`, `sweep`, `script`, `explore`, or a recorded human run) and logs inputs, RAM, scanlines and sound |
| `verify` | ROM + `trace.json` | Agreement report (JSON and text) | Plays the trace's inputs through Gopher2600 as well and says whether RAM and frame lengths match 6502.ts at every step |
| `measure` | One or more `trace.json` files | Design report (JSON and text) | Computes which presses the game answered and how soon, flicker, contrast, time to first event, restart friction, policy spread, variation diffs and 262-line health |
| `kernel` | ROM | Kernel report (JSON and text) | Logs TIA writes per scanline to classify kernel shape, playfield symmetry, sprite multiplexing, score trick and timing headroom |
| `batch` | ROMs or folders | Offline HTML report + `summary.json` | Runs `probe`, `kernel`, `play` (with keyframe contact sheets) and `measure` across a batch of ROMs and clusters them by kernel family |

`read --llm` can also ask a language model to read the manual. It uses
`OPENAI_API_KEY` or `ANTHROPIC_API_KEY`. With `--llm-url` (or
`CARTOGRAPHER_LLM_URL`) it asks the server you name instead, such as a local
Ollama. That server is never sent your OpenAI key; if it needs a key, put it in
`CARTOGRAPHER_LLM_KEY`.

## Helper programs

Cartographer plays every ROM itself, on the 6502.ts emulator. For two jobs it
borrows from programs that already do them well, and for one check it uses a
second emulator (decision 15):

| Program | Used for | If it is missing |
| --- | --- | --- |
| [Gopher2600](https://github.com/JetSetIlly/Gopher2600) | The disassembly behind `probe`'s static facts, and the second emulator in `verify` | The static facts are left out and the report says so; `verify` says it was skipped |
| [Stella](https://stella-emu.github.io/) | A second opinion on the cartridge type (`stella -rominfo`) | That check is left out and the report says so |

Each is looked for in this order: a `--gopher2600 <path>` or `--stella <path>`
flag, the `CARTOGRAPHER_GOPHER2600` or `CARTOGRAPHER_STELLA` environment
variable, a `.tools/` folder in the project, then the PATH. Run
`cartographer doctor` to see what was found.

Gopher2600 has no Homebrew package. Build it from source with Go and SDL2:
clone the tagged release and run `go build`. The Apple Silicon release
download does not start from a script.

## What `verify` shows so far

`verify` keeps the two emulators in step by counting scanlines, then compares
all of RAM after every step of the trace. Two things are allowed for, and the
report says when either applies:

- Bytes whose value depends on what RAM held at power-on are left out and
  listed.
- The two emulators start at different points of a scanline, so some games
  settle one whole line apart. `verify` then starts Gopher2600 one line behind
  or ahead.

On 2026-12-15, with one random play trace of 300 to 420 frames for each of 15
RetroVerse cartridges, all 15 agree on every compared byte at every step. Ten
need no line offset. The five 3E cartridges (Agar, Collateral, Phosphor Deep,
Last Spur, Wake Diver) agree with Gopher2600 started one line behind. Long
Haul was not run because its ROM file was not built.

One trace per game is a small sample, and every trace used the joystick only.
Agreement on it does not prove the two emulators agree everywhere.

## Solving a game of rooms

`play --player explore` can reach a goal several times in one run. Each search
starts where the last one ended:

```
cartographer probe <rom> --sym <game.sym> --out game.json
cartographer play <rom> --desc game.json --player explore \
  --cell-fields "State,StateTimer/16,Active,CharX/16,CharY,0x81/16,0x83" \
  --cell-when "CharVYHi=0,0x87=0,CharVYLo=0,0x89=0" \
  --goal "Level:increment" --goal-count 10 --iterations 25000 --rollout 70 \
  --out route.json
```

- `--cell-fields` says which bytes make two moments count as different places.
- `--cell-when` keeps only settled moments as restart points. Here: both shapes
  standing still, not in mid-air.
- `--goal-count` is the number of rooms.

The names come from the game's symbol file. Addresses work too, for a ROM with
no symbols. `play --script route.json` plays a trace back with the switches and
random seed it was recorded with; add `--ram-every 1` to keep RAM for every
frame.

`compare/stella_was_alone.py` checks such a run against the Python solver that
comes with Stella Was Alone: is the ROM's goal rule the solver's goal rule, and
did the ROM ever let a shape stand where the solver says it cannot?

On 2026-12-17 the command above finished all ten rooms of Stella Was Alone in
one run from the title screen: 6,271 frames, every one 262 lines long. `verify`
found the same RAM in Gopher2600 at all 6,266 steps compared, and the solver
agreed with the ROM on every frame of play. Three other settings also finished
all ten rooms.

The route is in `examples/`, and it was made on the ROM you can
[download from the game's page](https://stellasevolution.retroverse.studio/alone/).
To play it back and check it in the second emulator:

```
cartographer play stella-was-alone-v1.0-rc3.bin \
  --script examples/stella-was-alone.route.json --out replay.json
cartographer verify stella-was-alone-v1.0-rc3.bin \
  --trace examples/stella-was-alone.route.json --frames 7000
```

These are routes, not best routes. Each room stops at the first one found, and
it used 5 to 16 jumps in the two-shape rooms where the solver plans 2 to 7
moves. The upside-down second run of the ten rooms has not been tried.

### Three characters: Stella Was Together

A floor ends when Stella, Alex and Marcus each stand on their own home ledge, and
on the first three floors someone has to be a step for Alex. A plain search
spreads itself over every mix of places the three can stand, and did not finish
floor 1 in 1,500 tries with any of three seeds. The game lights a lamp for each
character at home, so `--cell-prefer` points the search at those:

```
cartographer play <rom> --desc game.json --player explore --seed 3 \
  --cell-fields "State,Active,CharX/16,0x81/16,0x82/16,CharY,0x84,0x85" \
  --cell-when "OnGround=1,0x90=1,0x91=1" \
  --cell-prefer "HomeNow&0x80,HomeNow&0x40,HomeNow&0x20" \
  --goal "FloorSeq:increment" --goal-count 3 --iterations 2500 --rollout 100 \
  --out route.json
```

- `--cell-prefer` lists signs of progress. Moments that show more of them are
  tried more often, and the others still get a share.

On 2027-01-01 this finished the first three of the eleven floors in one run from
the title screen, in 355, 1,222 and 304 tries. The route is
`examples/stella-was-together.route.json`. Gopher2600 had the same RAM at all
4,506 steps compared. `compare/stella_was_together.py` checks the run against the
Python checker that comes with the game, and the two agree on who is home, where
each character can stand, and that Alex cannot get home without a friend. Memory
is read while this game is moving its characters, so a difference that lasts a
single frame is listed and not counted; this run had twelve.

The other eight floors are not done. They need the joystick pushed up to use a
door or a rift, and the comparison does not yet cover floors 7 to 11, which have
two worlds.

## Known problems

From the reviews of 2026-12-15 and 2026-12-22, and the 16-game report of
2026-12-29. Not fixed yet.

- Gopher2600's listing follows code from the reset vector. On 3E and 3F
  cartridges only the fixed bank is listed, so the static counts are low. The
  listing can also decode some data as code.
- `usesCollisions` is set by any read of a collision register address,
  including reads the CPU makes as a side effect.
- After the start press, `probe` waits up to 15 seconds for the joystick to
  change the picture. It does not wait like this before the press, so a title
  screen that ignores every button for its first second is reported as having no
  start button.

## What `measure` says about responsiveness

`play` tries each press twice from the same moment: once as it was made, and
once with that press left out. If the picture or the sound differs within 10
frames, the game answered, and the first frame that differs is the latency (1
is the same frame). `measure` reports the share of presses answered and the
median latency.

- A press with no answer is not always a fault. Fire in mid-air may rightly do
  nothing, and a press toward a wall may show nothing.
- It says how soon something changed, not whether the game feels good to play.
  That needs people.
- Traces from the recorder, and the route in `examples/`, hold only the inputs.
  Play them back first (`play --script <trace> --out replay.json`), then
  measure the new file.
- Traces and reports made before 2026-12-22 counted any change in memory as an
  answer, and marked a collision on every frame. Make them again.

## What it is for

A homebrew author or game-design student wants to learn things about a ROM that
are slow to measure by hand:

- What controls, switches and game variations does this ROM actually respond to?
- Can every room be finished, and where can a player get stuck?
- How responsive does it feel, how fast does it restart, and how much does a
  good player beat a random or idle one?
- Does any frame run long or short of 262 lines while played?
- What display kernel pattern does it use, and could a simpler kernel do the
  same job?

## Where it came from

It began as a companion to
[Stella's Evolution](https://github.com/retroverse-studios/stellas-evolution), whose games prove levels at
build time with a Python solver and needed a second check against the real ROM.
The [Keepers](https://github.com/retroverse-studios/keepers) series and
[Lockstep](https://github.com/retroverse-studios/lockstep) then showed how useful automated
design playtesting is when you have a Python rule model. Cartographer brings
that same kind of inspection to any 2600 ROM, with or without source code or a
Python model.

## The website

`site/` is the page at https://cartographer.retroverse.studio/. A push to
`main` that changes it publishes it, with a copy of `recorder/`. Its room maps
come from the route in `examples/`:
`node tools/make-room-maps.mjs stella-was-alone-v1.0-rc3.bin`.

## Read these

1. `docs/handover.md` for where things are and what to do next.
2. `docs/01-spec.md` for what the toolkit does and the build order.
3. `docs/02-formats.md` for the two shared JSON formats (`description.json` and `trace.json`).
4. `docs/decisions.md` for what is settled and what is open.
5. `recorder/index.html` to play any ROM offline in a browser and export a
   human `trace.json`, to play back with `play --script` and then measure.

## Rules

- No commercial ROMs are shipped in this repository or its tests. You can run
  Cartographer locally on any ROM you own.
- Generative AI does not play the games. It may read a manual in `read` or
  summarise a report after a run. See decision 3.
- Writing here follows plain-writing rules: no em dashes, plain words,
  sentence-case headings.

## Who made this, and how

The tool idea and direction are Michael Borck's. The specs, code and tests are
made with the help of generative AI models, working under his direction. See
[`AI-USE.md`](AI-USE.md) for the full account and how the work is checked.

Code is under the MIT licence ([`LICENSE`](LICENSE)). `recorder/recorder.js`
has 6502.ts and its libraries built in; their licences are in
[`recorder/THIRD-PARTY.md`](recorder/THIRD-PARTY.md).
