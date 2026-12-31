# Shared JSON formats

All five Cartographer tools communicate through two plain JSON files:
`description.json` and `trace.json`. Any section may be omitted when not yet
known, and later tools enrich the file without breaking earlier fields.

## 1. Game description (`description.json`)

Describes a cartridge so `play`, `measure` and external tools (such as Hey
Stella or Cartwright) know how to start it, control it and read its state.

```json
{
  "schema": "cartographer.description/v1",
  "rom": {
    "name": "arcade.bin",
    "sha256": "...",
    "size": 32768,
    "cartridge": "F4SC (32K + Superchip)",
    "banks": 8,
    "symFile": "build/arcade.sym"
  },
  "hardware": {
    "reads": ["SWCHA", "SWCHB", "INPT4"],
    "writes": ["VSYNC", "VBLANK", "PF0", "PF1", "PF2", "GRP0", "GRP1", "AUDV0"],
    "controllers": ["joystick0"],
    "usesCollisions": false,
    "usesPaddles": false,
    "usesSwitches": true,
    "soundChannels": 2,
    "instructions": 1842,
    "dataBytes": 4210,
    "unusedBytes": 9120
  },
  "start": {
    "trigger": "fire",
    "warmupFrames": 60,
    "pressFrames": 6,
    "settleFrames": 15,
    "confirmed": true
  },
  "controls": {
    "port0": "joystick",
    "port1": "none",
    "activeInputs": ["left", "right", "up", "down", "fire"],
    "actions": {
      "left": { "input": "left", "meaning": "Walk left", "latencyFrames": 2, "verified": true },
      "right": { "input": "right", "meaning": "Walk right", "latencyFrames": 2, "verified": true },
      "fire": { "input": "fire", "meaning": "Interact or work", "latencyFrames": 1, "verified": true }
    }
  },
  "variations": {
    "selectCount": 3,
    "difficultyLeftUsed": false,
    "difficultyRightUsed": false,
    "bwSwitchUsed": false,
    "modes": [
      { "id": 1, "selectPresses": 0, "name": "Easy", "source": "manual" },
      { "id": 2, "selectPresses": 1, "name": "Normal", "source": "manual" },
      { "id": 3, "selectPresses": 2, "name": "Hard", "source": "manual" }
    ]
  },
  "memory": {
    "ramSize": 256,
    "symbols": {},
    "candidates": [
      { "addr": "0x84", "role": "position_x", "confidence": 0.8, "evidence": "increases on right, decreases on left" },
      { "addr": "0x91", "role": "timer", "confidence": 0.9, "evidence": "changes every frame while idle" }
    ],
    "cell": {
      "mode": "ram_fields",
      "fields": ["Room", "PlayerX", "PlayerY"]
    },
    "goal": {
      "ramAddr": "0x80",
      "condition": "increment"
    }
  },
  "manual": {
    "source": "MANUAL.md",
    "title": "Arcade",
    "objective": "Keep the arcade open through 1983.",
    "notes": [],
    "checks": [
      { "claim": "joystick control", "status": "matched", "detail": "ROM reads SWCHA" }
    ]
  }
}
```

### Design notes for `description.json`

- **Progressive enrichment:** `probe` produces `rom`, `hardware`, `start`,
  `controls.activeInputs`, `variations` (counts and switches), and
  `memory.candidates`. `read` adds `manual`, human names in `controls.actions`,
  `variations.modes`, and `manual.checks`. An author or Cartwright can supply
  exact `memory.symbols`, `memory.cell` and `memory.goal`.
- **Slow starts:** `start.waitFrames` is an optional wait after the last start
  press, for a game that builds its world before it answers the joystick.
  `probe` sets it; `play` and `kernel` wait that long before they begin.
- **Fallback when memory is undescribed:** if `memory.cell` is absent, `explore`
  uses a downsampled screen and RAM digest cell automatically.
- **Settled moments only:** `memory.cell.when` is an optional list such as
  `["CharVYHi=0", "0x87=0"]`. `explore` keeps a moment as a restart point only
  when all of them hold.
- **Signs of progress:** `memory.cell.prefer` is an optional list such as
  `["HomeNow&0x80", "HomeNow&0x40"]`, where `&` means "any of these bits set".
  `explore` first picks how many of the signs to start from, each number as
  likely as any other, and then the least tried moment that shows that many.
  `when` takes the same two kinds of condition.

## 2. Play trace (`trace.json`)

Records one deterministic run of a cartridge so `measure`, replayers and
visualisers can inspect it without re-running the emulator.

```json
{
  "schema": "cartographer.trace/v1",
  "rom": {
    "name": "arcade.bin",
    "sha256": "..."
  },
  "run": {
    "player": "random",
    "seed": 1,
    "variation": { "selectPresses": 0, "diffLeft": "B", "diffRight": "B", "bw": false },
    "frames": 1800,
    "startedAtFrame": 66,
    "fpsMeasured": 420.5
  },
  "inputs": [
    { "frame": 0, "mask": 0 },
    { "frame": 60, "mask": 16 },
    { "frame": 66, "mask": 0 },
    { "frame": 80, "mask": 2 }
  ],
  "timing": {
    "minScanlines": 262,
    "maxScanlines": 262,
    "oddFrames": []
  },
  "frames": [
    {
      "frame": 66,
      "scanlines": 262,
      "pixelDiff": 1420,
      "ramDiffCount": 5,
      "ramHash": "a1b2c3d4",
      "screenHash": "9f8e7d6c",
      "litFraction": 0.24,
      "lumaContrast": 0.61,
      "flickerRatio": 0.0,
      "collisionMask": 0,
      "audioActive": true,
      "audioWrites": 2
    }
  ],
  "responses": [
    { "frame": 80, "mask": 2, "latencyFrames": 1 }
  ],
  "ramSamples": [
    { "frame": 66, "hex": "..." }
  ],
  "explore": {
    "cellsVisited": 48,
    "stuckCells": 3,
    "goalReached": false,
    "bestPathInputs": [],
    "stages": [
      { "stage": 1, "goalReached": true, "startFrame": 182, "frames": 130, "cellsVisited": 13, "iterations": 14 }
    ]
  },
  "keyframes": [
    { "frame": 66, "reason": "start", "file": "keyframes/frame-0066.png" }
  ]
}
```

`responses` has one entry for each press made in play. `latencyFrames` counts
frames until the picture or sound differed from the same run without that press
(1 is the same frame), or is `null` if nothing differed within 10 frames. Traces
from the recorder, and those made before 2026-12-22, do not have it.

`collisionMask` holds the pairs of objects that touched during that frame, as 15
bits. The console remembers a touch until the game clears it; this does not.

`explore.stages` is present when the goal was set to be reached more than once
(`--goal-count`), with one entry for each goal tried.

### Input bitmask encoding

Compact integer bitmask per input change event (run-length encoded: only frames
where input changes are listed):

| Bit | Value | Input |
| --- | --- | --- |
| 0 | 1 | Player 0 Left |
| 1 | 2 | Player 0 Right |
| 2 | 4 | Player 0 Up |
| 3 | 8 | Player 0 Down |
| 4 | 16 | Player 0 Fire |
| 5 | 32 | Console Reset |
| 6 | 64 | Console Select |
| 7 | 128 | Player 1 Left |
| 8 | 256 | Player 1 Right |
| 9 | 512 | Player 1 Up |
| 10 | 1024 | Player 1 Down |
| 11 | 2048 | Player 1 Fire |
