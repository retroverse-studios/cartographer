// A tiny valid 4K 2600 ROM for tests, so that they need no game.

/**
 * 262 scanlines a frame. The background colour and RAM $80 follow the joystick
 * directions (SWCHA), RAM $81 counts frames, and the fire button is never read.
 * `setup` is extra machine code to run once at power-on.
 */
export function buildSyntheticRom(setup: number[] = []): Uint8Array {
  const rom = new Uint8Array(4096);
  const loop = 0xf005 + setup.length;
  const code = [
    // $F000: SEI; CLD; LDX #$FF; TXS
    0x78, 0xd8, 0xa2, 0xff, 0x9a,
    ...setup,
    // MainLoop:
    // LDA #$02; STA VSYNC ($00); STA WSYNC ($02); STA WSYNC; STA WSYNC
    0xa9, 0x02, 0x85, 0x00, 0x85, 0x02, 0x85, 0x02, 0x85, 0x02,
    // LDA #$00; STA VSYNC ($00)
    0xa9, 0x00, 0x85, 0x00,
    // LDA #$02; STA VBLANK ($01)
    0xa9, 0x02, 0x85, 0x01,
    // VBlank 37 lines: LDX #37; loop: STA WSYNC; DEX; BNE -5
    0xa2, 37, 0x85, 0x02, 0xca, 0xd0, 0xfb,
    // Read SWCHA ($0280) and store to COLUBK ($09) and RAM $80
    0xad, 0x80, 0x02, 0x85, 0x09, 0x85, 0x80,
    // INC $81 (frame counter)
    0xe6, 0x81,
    // LDA #$00; STA VBLANK ($01)
    0xa9, 0x00, 0x85, 0x01,
    // Visible 192 lines: LDX #192; loop: STA WSYNC; DEX; BNE -5
    0xa2, 192, 0x85, 0x02, 0xca, 0xd0, 0xfb,
    // Overscan 30 lines: LDA #$02; STA VBLANK; LDX #30; loop: STA WSYNC; DEX; BNE -5
    0xa9, 0x02, 0x85, 0x01, 0xa2, 30, 0x85, 0x02, 0xca, 0xd0, 0xfb,
    // JMP MainLoop
    0x4c, loop & 0xff, loop >> 8,
  ];
  rom.set(code, 0);
  // Reset & BRK vectors -> $F000
  rom[0xffc] = 0x00;
  rom[0xffd] = 0xf0;
  rom[0xffe] = 0x00;
  rom[0xfff] = 0xf0;
  return rom;
}
