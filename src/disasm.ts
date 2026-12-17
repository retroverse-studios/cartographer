// Static facts about a ROM's code, taken from Gopher2600's disassembler.
//
// Cartographer does not find code itself (decision 15). Gopher2600 decides
// which bytes are instructions; this file only reads its listing and counts
// what those instructions touch: TIA and RIOT registers, joystick and switch
// bits, decimal mode, subroutines.
//
// Limit to know about: Gopher2600's `disasm` mode follows code from the reset
// vector. On 3E and 3F cartridges the banks switched in by writing $3F are
// not followed, so only the fixed bank is listed and the counts are low.
import { runTool, type ToolInfo } from './external.js';
import { lookUpAddress } from './hardware.js';
import { Instruction } from './machine.js';

const OPERATIONS = [
  'ADC', 'AND', 'ASL', 'BCC', 'BCS', 'BEQ', 'BIT', 'BMI', 'BNE', 'BPL', 'BRK', 'BVC', 'BVS', 'CLC', 'CLD', 'CLI',
  'CLV', 'CMP', 'CPX', 'CPY', 'DEC', 'DEX', 'DEY', 'EOR', 'INC', 'INX', 'INY', 'JMP', 'JSR', 'LDA', 'LDX', 'LDY',
  'LSR', 'NOP', 'ORA', 'PHA', 'PHP', 'PLA', 'PLP', 'ROL', 'ROR', 'RTI', 'RTS', 'SBC', 'SEC', 'SED', 'SEI', 'STA',
  'STX', 'STY', 'TAX', 'TAY', 'TSX', 'TXA', 'TXS', 'TYA',
  // Undocumented 6502 opcodes used by 2600 code
  'NOP', 'NOP', 'ALR', 'AXS', 'DCP', 'LAX', 'ARR', 'SLO', 'SAX', 'LAR', 'ISC', 'ANC', 'ATX', 'RRA', 'RLA',
];

const enum Mode {
  implied = 0,
  immediate = 1,
  zeroPage = 2,
  absolute = 3,
  indirect = 4,
  relative = 5,
  zeroPageX = 6,
  absoluteX = 7,
  indexedIndirectX = 8,
  zeroPageY = 9,
  absoluteY = 10,
  indirectIndexedY = 11,
}

/** Operations from index 56 on in OPERATIONS are undocumented opcodes. */
const FIRST_UNDOCUMENTED = 56;
/** Undocumented opcodes that 2600 authors do use on purpose to write a register. */
const TRUSTED_UNDOCUMENTED_WRITERS = new Set(['SAX', 'DCP', 'ISC', 'SLO', 'RLA', 'RRA']);

/**
 * True when an operand is the address a person would write for a TIA or RIOT
 * register: $00-$3F or $0280-$0297. The hardware also answers at mirrors of
 * these all over the address space, but code that names a mirror is almost
 * always data that the disassembler has decoded as code.
 */
function isPlainRegisterAddress(addr: number): boolean {
  return addr <= 0x3f || (addr >= 0x0280 && addr <= 0x0297);
}

const WRITERS = new Set([
  'STA', 'STX', 'STY', 'SAX', 'ASL', 'LSR', 'ROL', 'ROR', 'INC', 'DEC', 'DCP', 'ISC', 'SLO', 'RLA', 'RRA',
]);

export interface StaticAnalysis {
  /** Which program found the code. 'none' means the static pass was skipped and the counts below are empty. */
  source: 'gopher2600' | 'none';
  /** Why the pass was skipped, or a limit that applies to these numbers. */
  note?: string;
  reads: Set<string>;
  writes: Set<string>;
  instructions: number;
  /** Bytes Gopher2600 did not list as code and that are not padding. May include code it could not reach. The instruction count may in turn include some data it decoded as code. */
  dataBytes: number;
  /** Runs of 16 or more $00 or $FF bytes. */
  unusedBytes: number;
  subroutines: number;
  swchaBitsTested: number;
  swchbBitsTested: number;
  usesDecimalMode: boolean;
}

export interface ListedInstruction {
  addr: number;
  bytes: number[];
}

function emptyAnalysis(note: string): StaticAnalysis {
  return {
    source: 'none',
    note,
    reads: new Set(),
    writes: new Set(),
    instructions: 0,
    dataBytes: 0,
    unusedBytes: 0,
    subroutines: 0,
    swchaBitsTested: 0,
    swchbBitsTested: 0,
    usesDecimalMode: false,
  };
}

/** Reads the output of `gopher2600 disasm -bytecode`. Label lines and anything else are ignored. */
export function parseGopherListing(text: string): ListedInstruction[] {
  const out: ListedInstruction[] = [];
  const lineRe = /^\s*((?:[0-9a-f]{2}\s+)+)\$([0-9a-f]{4})\s+\S/i;
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(lineRe);
    if (!m) continue;
    const bytes = m[1]
      .trim()
      .split(/\s+/)
      .map((b) => parseInt(b, 16));
    out.push({ addr: parseInt(m[2], 16), bytes });
  }
  return out;
}

function countPadding(rom: Uint8Array): number {
  let unused = 0;
  let i = 0;
  while (i < rom.length) {
    const v = rom[i];
    let run = 1;
    while (i + run < rom.length && rom[i + run] === v) run++;
    if (run >= 16 && (v === 0x00 || v === 0xff)) unused += run;
    i += run;
  }
  return unused;
}

/** Counts register use and code size from a list of instructions that Gopher2600 found. */
export function analyzeListing(rom: Uint8Array, listing: ListedInstruction[]): StaticAnalysis {
  const out = emptyAnalysis('');
  out.source = 'gopher2600';
  delete out.note;

  let codeBytes = 0;
  let lastReadReg = '';
  let prevStart = -1;
  let prevEnd = -1;
  let segment = 0;
  const subs = new Set<string>();

  for (const ins of listing) {
    // Banks are listed one after another with the same addresses, so an address
    // that goes backwards starts a new bank.
    // An instruction that starts inside the one before it is a second decoding
    // of the same bytes. At most one of the two is real, so it is counted as an
    // instruction but not trusted for register use.
    const overlapsPrevious = ins.addr > prevStart && ins.addr < prevEnd;
    if (ins.addr <= prevStart) segment++;
    if (ins.addr !== prevEnd) lastReadReg = '';
    prevStart = ins.addr;
    prevEnd = ins.addr + ins.bytes.length;

    const inst = Instruction.opcodes[ins.bytes[0]];
    if (!inst) continue;
    const name = OPERATIONS[inst.operation] ?? 'NOP';
    const mode = inst.effectiveAddressingMode as number;
    out.instructions++;
    codeBytes += ins.bytes.length;
    if (name === 'SED') out.usesDecimalMode = true;

    let operandAddr: number | null = null;
    if ((mode === Mode.zeroPage || mode === Mode.zeroPageX || mode === Mode.zeroPageY) && ins.bytes.length >= 2) {
      operandAddr = ins.bytes[1];
    } else if ((mode === Mode.absolute || mode === Mode.absoluteX || mode === Mode.absoluteY) && ins.bytes.length >= 3) {
      operandAddr = ins.bytes[1] | (ins.bytes[2] << 8);
    }

    if (name === 'JSR' && operandAddr !== null) subs.add(`${segment}:${operandAddr}`);

    // Gopher2600's listing includes some data decoded as code. Three rules keep
    // that from inventing hardware use: the address must be the plain one, a
    // read must come from a documented opcode, and an indexed read of a TIA
    // input (CXxx,X or INPTx,Y) does not count.
    const writing = WRITERS.has(name);
    const undocumented = inst.operation >= FIRST_UNDOCUMENTED;
    const indexed = mode === Mode.zeroPageX || mode === Mode.zeroPageY || mode === Mode.absoluteX || mode === Mode.absoluteY;
    const believable =
      operandAddr !== null &&
      !overlapsPrevious &&
      isPlainRegisterAddress(operandAddr) &&
      (writing ? !undocumented || TRUSTED_UNDOCUMENTED_WRITERS.has(name) : !undocumented && !(indexed && operandAddr <= 0x3f));

    if (operandAddr !== null && believable && name !== 'JMP' && name !== 'JSR') {
      const sym = lookUpAddress(operandAddr, writing);
      const named = !sym.name.startsWith('$');
      if ((sym.where === 'tia' || sym.where === 'riot') && named) {
        if (writing) {
          out.writes.add(sym.name);
        } else {
          out.reads.add(sym.name);
          lastReadReg = sym.name;
        }
      } else {
        lastReadReg = '';
      }
    } else if (mode === Mode.immediate && (name === 'AND' || name === 'BIT') && ins.bytes.length >= 2) {
      if (lastReadReg === 'SWCHA') out.swchaBitsTested |= ins.bytes[1];
      if (lastReadReg === 'SWCHB') out.swchbBitsTested |= ins.bytes[1];
    } else if (name !== 'BIT') {
      lastReadReg = '';
    }
  }

  out.subroutines = subs.size;
  out.unusedBytes = countPadding(rom);
  out.dataBytes = Math.max(0, rom.length - codeBytes - out.unusedBytes);
  if (out.instructions === 0) {
    out.note = 'Gopher2600 listed no code for this ROM.';
  } else if (rom.length > 4096 && codeBytes * 20 < rom.length - out.unusedBytes) {
    out.note =
      'Gopher2600 listed little of this ROM as code. It follows code from the reset vector, so banks reached only ' +
      'by bankswitching (3E, 3F and similar) are not counted.';
  }
  return out;
}

/** Runs Gopher2600's disassembler on a ROM file. If Gopher2600 is missing or fails, returns an empty result that says why. */
export async function analyzeStatic(romPath: string, rom: Uint8Array, gopher: ToolInfo): Promise<StaticAnalysis> {
  if (!gopher.path) {
    return emptyAnalysis(`Static disassembly skipped: Gopher2600 not found. To turn it on: ${gopher.howToEnable}.`);
  }
  const res = await runTool(gopher.path, ['disasm', '-bytecode', romPath], 120000);
  if (!res.ok) {
    const why = (res.stderr || res.stdout).trim().split(/\r?\n/)[0] ?? 'no output';
    return emptyAnalysis(`Static disassembly skipped: Gopher2600 failed (${why.slice(0, 160)}).`);
  }
  return analyzeListing(rom, parseGopherListing(res.stdout));
}
