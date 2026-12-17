// Atari 2600 TIA and RIOT hardware register tables and address decoding.
// Follows the standard Stella Programmer's Guide and vcs.h register map.

export interface RegisterInfo {
  name: string;
  about: string;
}

export const TIA_WRITE: Record<number, RegisterInfo> = {
  0x00: { name: 'VSYNC', about: 'vertical sync set-clear' },
  0x01: { name: 'VBLANK', about: 'vertical blank set-clear' },
  0x02: { name: 'WSYNC', about: 'wait for horizontal blank' },
  0x03: { name: 'RSYNC', about: 'reset horizontal sync counter' },
  0x04: { name: 'NUSIZ0', about: 'number-size player/missile 0' },
  0x05: { name: 'NUSIZ1', about: 'number-size player/missile 1' },
  0x06: { name: 'COLUP0', about: 'color-lum player 0' },
  0x07: { name: 'COLUP1', about: 'color-lum player 1' },
  0x08: { name: 'COLUPF', about: 'color-lum playfield and ball' },
  0x09: { name: 'COLUBK', about: 'color-lum background' },
  0x0a: { name: 'CTRLPF', about: 'control playfield ball size and collisions' },
  0x0b: { name: 'REFP0', about: 'reflect player 0' },
  0x0c: { name: 'REFP1', about: 'reflect player 1' },
  0x0d: { name: 'PF0', about: 'playfield register byte 0' },
  0x0e: { name: 'PF1', about: 'playfield register byte 1' },
  0x0f: { name: 'PF2', about: 'playfield register byte 2' },
  0x10: { name: 'RESP0', about: 'reset player 0' },
  0x11: { name: 'RESP1', about: 'reset player 1' },
  0x12: { name: 'RESM0', about: 'reset missile 0' },
  0x13: { name: 'RESM1', about: 'reset missile 1' },
  0x14: { name: 'RESBL', about: 'reset ball' },
  0x15: { name: 'AUDC0', about: 'audio control 0' },
  0x16: { name: 'AUDC1', about: 'audio control 1' },
  0x17: { name: 'AUDF0', about: 'audio frequency 0' },
  0x18: { name: 'AUDF1', about: 'audio frequency 1' },
  0x19: { name: 'AUDV0', about: 'audio volume 0' },
  0x1a: { name: 'AUDV1', about: 'audio volume 1' },
  0x1b: { name: 'GRP0', about: 'graphics player 0' },
  0x1c: { name: 'GRP1', about: 'graphics player 1' },
  0x1d: { name: 'ENAM0', about: 'enable missile 0' },
  0x1e: { name: 'ENAM1', about: 'enable missile 1' },
  0x1f: { name: 'ENABL', about: 'enable ball' },
  0x20: { name: 'HMP0', about: 'horizontal motion player 0' },
  0x21: { name: 'HMP1', about: 'horizontal motion player 1' },
  0x22: { name: 'HMM0', about: 'horizontal motion missile 0' },
  0x23: { name: 'HMM1', about: 'horizontal motion missile 1' },
  0x24: { name: 'HMBL', about: 'horizontal motion ball' },
  0x25: { name: 'VDELP0', about: 'vertical delay player 0' },
  0x26: { name: 'VDELP1', about: 'vertical delay player 1' },
  0x27: { name: 'VDELBL', about: 'vertical delay ball' },
  0x28: { name: 'RESMP0', about: 'reset missile 0 to player 0' },
  0x29: { name: 'RESMP1', about: 'reset missile 1 to player 1' },
  0x2a: { name: 'HMOVE', about: 'apply horizontal motion' },
  0x2b: { name: 'HMCLR', about: 'clear horizontal motion registers' },
  0x2c: { name: 'CXCLR', about: 'clear collision latches' },
};

export const TIA_READ: Record<number, RegisterInfo> = {
  0x0: { name: 'CXM0P', about: 'collision M0-P1, M0-P0' },
  0x1: { name: 'CXM1P', about: 'collision M1-P0, M1-P1' },
  0x2: { name: 'CXP0FB', about: 'collision P0-PF, P0-BL' },
  0x3: { name: 'CXP1FB', about: 'collision P1-PF, P1-BL' },
  0x4: { name: 'CXM0FB', about: 'collision M0-PF, M0-BL' },
  0x5: { name: 'CXM1FB', about: 'collision M1-PF, M1-BL' },
  0x6: { name: 'CXBLPF', about: 'collision BL-PF' },
  0x7: { name: 'CXPPMM', about: 'collision P0-P1, M0-M1' },
  0x8: { name: 'INPT0', about: 'paddle 0' },
  0x9: { name: 'INPT1', about: 'paddle 1' },
  0xa: { name: 'INPT2', about: 'paddle 2' },
  0xb: { name: 'INPT3', about: 'paddle 3' },
  0xc: { name: 'INPT4', about: 'fire button port 0' },
  0xd: { name: 'INPT5', about: 'fire button port 1' },
};

export const RIOT: Record<number, RegisterInfo> = {
  0x280: { name: 'SWCHA', about: 'joystick directions port 0 and port 1' },
  0x281: { name: 'SWACNT', about: 'port A data direction' },
  0x282: { name: 'SWCHB', about: 'console switches' },
  0x283: { name: 'SWBCNT', about: 'port B data direction' },
  0x284: { name: 'INTIM', about: 'timer output' },
  0x285: { name: 'TIMINT', about: 'timer interrupt flag' },
  0x294: { name: 'TIM1T', about: 'set 1 clock interval' },
  0x295: { name: 'TIM8T', about: 'set 8 clock interval' },
  0x296: { name: 'TIM64T', about: 'set 64 clock interval' },
  0x297: { name: 'T1024T', about: 'set 1024 clock interval' },
};

export interface DecodedAddress {
  name: string;
  about?: string;
  where: 'tia' | 'riot' | 'ram' | 'rom';
}

export function hex(value: number, digits: number): string {
  return value.toString(16).toUpperCase().padStart(digits, '0');
}

export function lookUpAddress(address: number, writing: boolean): DecodedAddress {
  if (address & 0x1000) return { name: '', where: 'rom' };
  if (address & 0x0080) {
    if (address & 0x0200) {
      let riot: RegisterInfo | undefined;
      if ((address & 0x04) === 0) {
        riot = RIOT[0x280 | (address & 0x03)];
      } else if (!writing) {
        riot = RIOT[0x284 | (address & 0x01)];
      } else if (address & 0x10) {
        riot = RIOT[0x294 | (address & 0x03)];
      }
      return riot ? { ...riot, where: 'riot' } : { name: `$${hex(address, 4)}`, where: 'riot' };
    }
    return { name: `ram_${hex(0x80 | (address & 0x7f), 2)}`, where: 'ram' };
  }
  const tia = writing ? TIA_WRITE[address & 0x3f] : TIA_READ[address & 0x0f];
  return tia ? { ...tia, where: 'tia' } : { name: `$${hex(address, 2)}`, where: 'tia' };
}
