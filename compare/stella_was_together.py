#!/usr/bin/env python3
"""Compares a run of the real ROM with the model in Stella Was Together's own checker.

The game's tools/check_levels.py proves each floor can be finished by
re-implementing the game's physics. This script takes a Cartographer trace that
played the assembled cartridge, and checks the two against each other on every
frame of play:

- home rule: the ROM lights a character's lamp, and ends the floor, exactly
             when the checker's rule says so
- footing:   every place the ROM let a character stand is a place the checker
             says that character can reach, or a friend's head
- help:      a character the checker says cannot get home alone did stand on a
             friend's head on the way

The game works out falling in the blanking below the picture, one character
after another, and Cartographer reads memory at about that moment. A frame can
therefore show some characters already moved and others not yet. A difference
counts only when it lasts for more than one frame; the shorter ones are listed.

The checker proves that a floor can be done; it does not plan a route, so there
are no moves to compare. Floors 7 to 11 have two worlds and are not covered.

The trace needs RAM on every frame. To make one:
    cartographer play <rom> --script <route.json> --ram-every 1 --out <trace.json>

Usage: python3 compare/stella_was_together.py <game folder> <trace.json>
Nothing in the game folder is changed.
"""
import json
import re
import sys

sys.dont_write_bytecode = True
PLAY, DONE = 1, 4


def main():
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    game, trace = sys.argv[1], json.load(open(sys.argv[2]))
    sys.path.insert(0, game + "/tools")
    import check_levels as checker

    rom, symbols = game + "/build/stella-was-together.bin", game + "/build/main.sym"
    floors, phys, count = checker.load(rom, symbols, game + "/src/main.asm")
    names, heights, widths = checker.NAMES, phys["h3"], phys["w3"]
    addr = {}
    for line in open(symbols):
        m = re.match(r"^(\S+)\s+([0-9a-f]{4})", line)
        if m:
            addr[m.group(1)] = int(m.group(2), 16) - 0x80

    samples = trace["ramSamples"]
    if len(samples) < trace["run"]["frames"] - trace["run"]["startedAtFrame"]:
        sys.exit("This trace does not have RAM for every frame. Make one with --ram-every 1.")

    played = {}
    for s in samples:
        ram = bytes.fromhex(s["hex"])
        get = lambda name: ram[addr[name]]
        if get("State") in (PLAY, DONE) and get("FloorSeq") < len(floors):
            row = {n: tuple(ram[addr[n]:addr[n] + count]) for n in ("CharX", "CharY", "OnGround")}
            played.setdefault(get("FloorSeq"), []).append(
                (get("State"), get("HomeNow"), row))

    bad = 0
    for number, rows in sorted(played.items()):
        floor = floors[number]
        if floor["boxesB"]:
            print(f"Floor {number + 1}: not checked, it has two worlds")
            continue
        # The frame that ends the floor is the last one checked; after it everyone holds still.
        end = next((i for i, r in enumerate(rows) if r[0] == DONE), len(rows) - 1)
        finished = rows[end][0] == DONE
        survey = checker.survey(floor, phys, floor["wrap"])
        sims = [checker.Char1(floor["boxes"], phys, c, floor["wrap"]) for c in range(count)]

        def home(c, x, y, grounded):
            left, right = floor["home_box"][c]
            return bool(grounded) and y == floor["homeY"][c] and x < right and x + widths[c] > left

        wrong = {}              # what differed -> the frames it differed on
        stood_on = [set() for _ in names]
        for i in range(1, end + 1):
            state, lamps, now = rows[i]
            before = rows[i - 1][2]
            homes = [home(c, now["CharX"][c], now["CharY"][c], now["OnGround"][c]) for c in range(count)]
            if all(homes) != (state == DONE):
                wrong.setdefault(("end of floor", None), []).append(i)
            for c in range(count):
                x, y, feet = now["CharX"][c], now["CharY"][c], now["CharY"][c] + heights[c]
                # The lamps are set after this frame's walk and before its fall.
                lit = bool(lamps & (0x80 >> c))
                if lit != home(c, x, before["CharY"][c], before["OnGround"][c]):
                    wrong.setdefault(("lamps", c), []).append(i)
                if not now["OnGround"][c]:
                    continue
                if sims[c].landing(feet, feet, x) is not None:
                    if x not in survey[c][2].get(feet, ()):
                        wrong.setdefault(("footing", c), []).append(i)
                    continue
                # Friends fall one after another, so one may be stood on where it was a frame ago.
                heads = [o for o in range(count) if o != c
                         and feet in (now["CharY"][o], before["CharY"][o])
                         and x < now["CharX"][o] + widths[o] and x + widths[c] > now["CharX"][o]]
                stood_on[c].update(heads)
                if not heads:
                    wrong.setdefault(("footing", c), []).append(i)

        lasting, short = {"lamps": 0, "end of floor": 0, "footing": 0}, 0
        for (kind, _), frames in wrong.items():
            for i in frames:
                if i - 1 in frames or i + 1 in frames or (kind == "end of floor" and i == end):
                    lasting[kind] += 1
                else:
                    short += 1

        print(f"Floor {number + 1}: {'finished' if finished else 'not finished'}, {end + 1} frames")
        help_diff = 0
        for c, name in enumerate(names):
            alone, helped, _ = survey[c]
            says = "can get home alone" if alone else "needs a friend" if helped else "cannot get home"
            heads = " and ".join(names[o] for o in sorted(stood_on[c]))
            print(f"  {name:7} checker: {says:19} ROM: {'stood on ' + heads if heads else 'stood on nobody'}")
            help_diff += finished and not alone and not (helped and heads)
        lasting["help"] = help_diff
        print("  differences: " + ", ".join(f"{k} {n}" for k, n in lasting.items())
              + f" (and {short} lasting one frame)")
        bad += sum(lasting.values())
    if not played:
        sys.exit("This trace has no frames of play.")
    print("The ROM and the checker agree on every frame checked." if bad == 0 else f"{bad} differences.")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
