// A tiny valid 4K 2600 ROM for tests, so that they need no game.

// Read SWCHA ($0280) and store to COLUBK ($09) and RAM $80
const COPY_JOYSTICK = [0xad, 0x80, 0x02, 0x85, 0x09, 0x85, 0x80];

/**
 * 262 scanlines a frame. The background colour and RAM $80 follow the joystick
 * directions (SWCHA), RAM $81 counts frames, and the fire button is never read.
 * `setup` is extra machine code to run once at power-on, and `everyFrame`
 * replaces the code that copies the joystick to the background.
 */
export function buildSyntheticRom(setup: number[] = [], everyFrame: number[] = COPY_JOYSTICK): Uint8Array {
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
    ...everyFrame,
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

/**
 * A game that is slow to begin. A coloured title waits for fire, then the
 * screen is black and the joystick ignored for `loadFrames` (1 to 255), then
 * the background follows the joystick.
 */
export function buildSlowStartRom(loadFrames: number): Uint8Array {
  // LDA #loadFrames; STA $82; LDA #0; STA $83 (0 title, 1 loading, 2 playing)
  const setup = [0xa9, loadFrames, 0x85, 0x82, 0xa9, 0x00, 0x85, 0x83];
  const playing = COPY_JOYSTICK;
  const loading = [
    0xa9, 0x00, 0x85, 0x09, // LDA #0; STA COLUBK
    0xc6, 0x82, 0xd0, 11, //   DEC $82; BNE done
    0xe6, 0x83, 0xd0, 7, //    INC $83; BNE done
  ];
  const title = [
    0xa9, 0x44, 0x85, 0x09, // LDA #$44; STA COLUBK
    0xa5, 0x0c, 0x30, 27, //   LDA INPT4; BMI done
    0xe6, 0x83, 0xd0, 23, //   INC $83; BNE done
  ];
  return buildSyntheticRom(setup, [
    0xa6, 0x83, 0xd0, title.length, // LDX $83; BNE past the title
    ...title,
    0xe0, 0x01, 0xd0, loading.length, // CPX #1; BNE playing
    ...loading,
    ...playing,
  ]);
}
