# How AI was used to make Cartographer

Some people in the Atari 2600 scene would rather not use tools made with AI.
This page is here so they can decide with the facts in front of them.

## What generative AI models did

- Drafted the specs, decision log, format notes and README.
- Wrote the TypeScript code for the emulator wrapper, prober, kernel analyser,
  headless runner, Go-Explore searcher, design measurer, manual reader, batch
  report, browser play recorder, and the code that calls Gopher2600 and Stella.
- Wrote the automated tests.
- Designed and wrote the website, including its text. The room maps on it are
  drawn from a recorded run of the real cartridge, not by an image model.

Several different models were used over the life of the project.

## What Michael did

Michael Borck chose what Cartographer should do, set its design rules and
boundaries, directed the work, and reviews, edits and approves what is
published. He is a long-time watcher of the 2600 scene who makes things with
AI, not a 2600 hardware expert.

## What AI did not make

The emulator that runs the cartridges is [6502.ts](https://github.com/6502ts/6502.ts),
written by Christian Speckner and contributors. Cartographer uses it unchanged
behind a small interface. The disassembly that `probe` reads comes from
[Gopher2600](https://github.com/JetSetIlly/Gopher2600) by Stephen Illingworth,
and the cartridge-type check comes from [Stella](https://stella-emu.github.io/)
by Bradford Mott, Stephen Anthony and the Stella team. Cartographer runs both
as separate programs and includes no code from either. Optional document conversion uses
[Docling](https://github.com/DS4SD/docling). The search and analysis methods
stand on published work by others, listed in `docs/01-spec.md`.

## How the work is checked

- Michael checks the tool by running it on his own homebrew cartridges from
  [RetroVerse 2600](https://2600.retroverse.studio/) and comparing its findings
  against playing the games himself in Stella and on real hardware. I check the
  work by using it and checking its reports. I do not review the code line by
  line; the automated checks below do that job.
- Automated tests run the toolkit against generated test ROMs and local
  homebrew ROMs to check disassembly, probing, kernel classification, replay
  repeatability, save and load parity, and design metrics. GitHub runs the ones
  that need no game or second emulator on every push.
- The `verify` command plays the same inputs through a second emulator,
  Gopher2600, and compares memory at every step. On short test runs all
  fifteen cartridges matched; the README says what was and was not covered.
- `compare/stella_was_alone.py` checks a run of the real cartridge against the
  solver that comes with the game, frame by frame.

Mistakes may remain. If you find one, please
[open an issue](https://github.com/retroverse-studios/cartographer/issues) or
send a pull request.

## The project history

The git history starts on 2026-12-17 with one commit that holds all the work up
to then. That commit and later ones made with a generative AI model carry a
`Co-Authored-By` line. Treat the whole of Cartographer as made with generative
AI help.
