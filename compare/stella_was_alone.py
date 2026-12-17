#!/usr/bin/env python3
"""Compares a run of the real ROM with the model in Stella Was Alone's own solver.

The game's tools/check_levels.py proves each room can be finished by
re-implementing the game's physics. This script takes a Cartographer trace that
played the assembled cartridge, and checks the two against each other on every
frame of play:

- goal rule: the ROM says a shape is home exactly when the solver's rule does
- footing:   every place the ROM let a shape stand is a place the solver knows
             (in the one-shape rooms, also one it says can be reached)

It also prints the jumps the run used beside the moves in the solver's plan. The
two are counted differently: the solver counts steps off a ledge and looks for
the fewest, and the run is the first route the search found.

The trace needs RAM on every frame. To make one:
    cartographer play <rom> --script <route.json> --ram-every 1 --out <trace.json>

Usage: python3 compare/stella_was_alone.py <game folder> <trace.json>
Nothing in the game folder is changed.
"""
import json
import re
import sys

sys.dont_write_bytecode = True
PLAY, DONE = 1, 2


def main():
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    game, trace = sys.argv[1], json.load(open(sys.argv[2]))
    sys.path.insert(0, game + "/tools")
    import check_levels as solver

    rom, symbols = game + "/build/stella-was-alone.bin", game + "/build/main.sym"
    levels, phys = solver.load(rom, symbols, game + "/src/main.asm")
    addr = {}
    for line in open(symbols):
        m = re.match(r"^(\S+)\s+([0-9a-f]{4})", line)
        if m:
            addr[m.group(1)] = int(m.group(2), 16) - 0x80

    samples = trace["ramSamples"]
    if len(samples) < trace["run"]["frames"] - trace["run"]["startedAtFrame"]:
        sys.exit("This trace does not have RAM for every frame. Make one with --ram-every 1.")

    rooms = {}
    for s in samples:
        ram = bytes.fromhex(s["hex"])
        get = lambda name, i=0: ram[addr[name] + i]
        if get("State") in (PLAY, DONE) and get("Level") < len(levels):
            rooms.setdefault(get("Level"), []).append((s["frame"], get("State"), {
                n: (get(n), get(n, 1)) for n in ("CharX", "CharY", "OnGround", "GoalDone", "GoalX", "GoalY")}))

    print("room  finished  frames  jumps in ROM  solver moves  goal rule differs  footing differs")
    bad = 0
    for number, rows in sorted(rooms.items()):
        level = solver.Level(levels[number])
        first = rows[0][2]
        goals = [(first["GoalX"][c], first["GoalY"][c]) for c in range(2)]
        sims = [solver.Sim(level, phys, c) for c in range(level.cc)]
        alone = sims[0].reachable(level.starts[0], goals[0])[1] if level.cc == 1 else None
        finished = any(state == DONE for _, state, _ in rows)
        # The frame that finishes the room is the last one checked; after it the room only glows.
        end = next((i for i, r in enumerate(rows) if r[1] == DONE), len(rows) - 1)
        jumps = goal_diff = foot_diff = 0
        prev = None
        for _, _, v in rows[:end + 1]:
            for c, sim in enumerate(sims):
                x, y, grounded = v["CharX"][c], v["CharY"][c], bool(v["OnGround"][c])
                if bool(v["GoalDone"][c]) != (grounded and sim.touch(x, y, goals[c])):
                    goal_diff += 1
                if grounded:
                    feet = y + phys["h"][c]
                    known = sim.landing(feet, feet, x) is not None
                    if not known and level.cc == 2:     # on the other shape's head
                        o = 1 - c
                        # UpdatePhysics moves Alex (1) before Stella (0), so he
                        # lands on her head where it was before her own move.
                        head = prev if c == 1 and prev else v
                        ox, oy = v["CharX"][o], head["CharY"][o]
                        known = feet == oy and x < ox + phys["w"][o] and x + phys["w"][c] > ox
                    if alone is not None and x not in alone.get(feet, ()):
                        known = False
                    foot_diff += not known
                elif prev and prev["OnGround"][c] and y < prev["CharY"][c]:
                    jumps += 1
            prev = v
        plan = solver.joint_plan(level, phys, goals) if level.cc == 2 else None
        moves = str(sum(step[4] for step in plan)) if plan else "-"
        bad += goal_diff + foot_diff
        print(f"{number + 1:4}  {'yes' if finished else 'no':>8}  {end + 1:6}  {jumps:12}  {moves:>12}"
              f"  {goal_diff:17}  {foot_diff:15}")
    print("The ROM and the solver agree on every frame checked." if bad == 0 else f"{bad} differences.")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
