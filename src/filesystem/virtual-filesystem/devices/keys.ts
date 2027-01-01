// Key codes of Linux for `KeyboardEvent.code`

const sequence = (first: number, codes: string): [string, number][] =>
  codes.split(" ").map((code, i) => [code, first + i]);

export const KEY_CODES: Record<string, number> = Object.fromEntries([
  ...sequence(
    1,
    "Escape Digit1 Digit2 Digit3 Digit4 Digit5 Digit6 Digit7 Digit8 Digit9 Digit0 " +
      "Minus Equal Backspace Tab KeyQ KeyW KeyE KeyR KeyT KeyY KeyU KeyI KeyO KeyP " +
      "BracketLeft BracketRight Enter ControlLeft KeyA KeyS KeyD KeyF KeyG KeyH KeyJ " +
      "KeyK KeyL Semicolon Quote Backquote ShiftLeft Backslash KeyZ KeyX KeyC KeyV " +
      "KeyB KeyN KeyM Comma Period Slash ShiftRight NumpadMultiply AltLeft Space " +
      "CapsLock F1 F2 F3 F4 F5 F6 F7 F8 F9 F10 NumLock ScrollLock Numpad7 Numpad8 " +
      "Numpad9 NumpadSubtract Numpad4 Numpad5 Numpad6 NumpadAdd Numpad1 Numpad2 " +
      "Numpad3 Numpad0 NumpadDecimal"
  ),
  ...sequence(86, "IntlBackslash F11 F12 IntlRo"),
  ...sequence(92, "Convert KanaMode NonConvert"),
  ...sequence(96, "NumpadEnter ControlRight NumpadDivide PrintScreen AltRight"),
  ...sequence(
    102,
    "Home ArrowUp PageUp ArrowLeft ArrowRight End ArrowDown PageDown Insert Delete"
  ),
  ...sequence(113, "AudioVolumeMute AudioVolumeDown AudioVolumeUp Power NumpadEqual"),
  ["Pause", 119],
  ...sequence(121, "NumpadComma Lang1 Lang2 IntlYen MetaLeft MetaRight ContextMenu"),
  ...sequence(183, "F13 F14 F15 F16 F17 F18 F19 F20 F21 F22 F23 F24"),
]);

// Set 1 of scan codes: other keys up to F12 have the same numbers as key codes,
// and these ones have the prefix 0xe0
const EXTENDED_SCAN_CODES: Record<number, number> = Object.fromEntries([
  [96, 0x1c],
  [97, 0x1d],
  [98, 0x35],
  [99, 0x37],
  [100, 0x38],
  [102, 0x47],
  [103, 0x48],
  [104, 0x49],
  [105, 0x4b],
  [106, 0x4d],
  [107, 0x4f],
  [108, 0x50],
  [109, 0x51],
  [110, 0x52],
  [111, 0x53],
  [125, 0x5b],
  [126, 0x5c],
  [127, 0x5d],
]);
const KEY_PAUSE = 119;

const RELEASED = 0x80;

export function scanCodes(key: number, isPressed: boolean): number[] {
  const release = isPressed ? 0 : RELEASED;
  if (key <= 88) return [key | release];
  if (key === KEY_PAUSE) return [0xe1, 0x1d | release, 0x45 | release];
  const code = EXTENDED_SCAN_CODES[key];
  return code === undefined ? [] : [0xe0, code | release];
}

export function mediumRawCodes(key: number, isPressed: boolean): number[] {
  const release = isPressed ? 0 : RELEASED;
  return key < 128
    ? [key | release]
    : [release, (key >> 7) | 0x80, (key & 0x7f) | 0x80];
}

const LETTER = 0x0b00;
const HOLE = 0x0200;

export const KEYMAP_SIZE = 256;

// Keymap of the Linux console: the US layout. There are maps for keys without
// modifiers, with Shift, and with AltGr
export function defaultKeymap(table: number): Uint16Array {
  const map = new Uint16Array(KEYMAP_SIZE).fill(HOLE);
  const setText = (first: number, plain: string, shifted: string) => {
    for (let i = 0; i < plain.length; i++) {
      const char = (table & 1 ? shifted : plain).charCodeAt(i);
      map[first + i] = /[a-z]/.test(plain[i]) ? LETTER | char : char;
    }
  };
  if (table < 2) {
    setText(2, "1234567890-=", "!@#$%^&*()_+");
    setText(16, "qwertyuiop[]", "QWERTYUIOP{}");
    setText(30, "asdfghjkl;'`", 'ASDFGHJKL:"~');
    setText(43, "\\zxcvbnm,./", "|ZXCVBNM<>?");
    setText(86, "<", ">");
  }
  map[1] = 27;
  map[14] = 127;
  map[15] = 9;
  map[57] = 32;

  // Enter, Control, Shift, Alt and locks
  map[28] = 0x201;
  map[29] = map[97] = 0x702;
  map[42] = map[54] = 0x700;
  map[56] = 0x703;
  map[100] = 0x701;
  map[58] = 0x207;
  map[69] = 0x208;
  map[70] = 0x209;
  // Function keys
  for (let i = 0; i < 10; i++) map[59 + i] = 0x100 + i;
  map[87] = 0x10a;
  map[88] = 0x10b;
  // Keypad
  map[55] = 0x30c;
  map.set(
    [
      0x307, 0x308, 0x309, 0x30b, 0x304, 0x305, 0x306, 0x30a, 0x301, 0x302, 0x303,
      0x300, 0x310,
    ],
    71
  );
  map[96] = 0x30e;
  map[98] = 0x30d;
  // Home, Up, Page Up, Left, Right, End, Down, Page Down, Insert, Delete, Pause
  map.set(
    [0x114, 0x603, 0x118, 0x601, 0x602, 0x117, 0x600, 0x119, 0x115, 0x116],
    102
  );
  map[119] = 0x11d;
  return map;
}

const CHARACTERS: Record<string, string> = {
  Enter: "\r",
  Tab: "\t",
  Backspace: "\x7f",
  Escape: "\x1b",
};
// Keys of xterm: `ESC [` with the last character, or with a number and `~`
const LETTER_KEYS: Record<string, string> = {
  ArrowUp: "A",
  ArrowDown: "B",
  ArrowRight: "C",
  ArrowLeft: "D",
  End: "F",
  Home: "H",
  F1: "P",
  F2: "Q",
  F3: "R",
  F4: "S",
};
const NUMBER_KEYS: Record<string, number> = {
  Insert: 2,
  Delete: 3,
  PageUp: 5,
  PageDown: 6,
  F5: 15,
  F6: 17,
  F7: 18,
  F8: 19,
  F9: 20,
  F10: 21,
  F11: 23,
  F12: 24,
};

type Key = Pick<KeyboardEvent, "key" | "ctrlKey" | "altKey" | "shiftKey"> & {
  isAltGr: boolean;
  // A mode of the terminal
  hasApplicationKeys: boolean;
};

// The browser knows the layout of the keyboard, so `key` has the right character
export function keyText(event: Key): string {
  const { key, ctrlKey, altKey, shiftKey, isAltGr, hasApplicationKeys } = event;
  const modifiers =
    1 + (shiftKey ? 1 : 0) + (altKey && !isAltGr ? 2 : 0) + (ctrlKey && !isAltGr ? 4 : 0);
  if (key in LETTER_KEYS) {
    if (modifiers > 1) return `\x1b[1;${modifiers}${LETTER_KEYS[key]}`;
    const isFunctionKey = key[0] === "F";
    return `\x1b${isFunctionKey || hasApplicationKeys ? "O" : "["}${LETTER_KEYS[key]}`;
  }
  if (key in NUMBER_KEYS)
    return `\x1b[${NUMBER_KEYS[key]}${modifiers > 1 ? `;${modifiers}` : ""}~`;
  if (key === "Tab" && shiftKey) return "\x1b[Z";

  let text = CHARACTERS[key] ?? ([...key].length === 1 ? key : "");
  if (ctrlKey && !isAltGr && key.length === 1) {
    const code = key.toUpperCase().charCodeAt(0);
    if (key === " ") text = "\0";
    else if (key === "/") text = "\x1f";
    else if (0x40 <= code && code < 0x60) text = String.fromCharCode(code & 0x1f);
  }
  // Alt also gives other characters on some systems
  if (altKey && !isAltGr && text.length > 0 && text.charCodeAt(0) < 0x80)
    text = "\x1b" + text;
  return text;
}
