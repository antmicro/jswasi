// Text screen that understands the escape sequences of xterm. It does not draw:
// see text-renderer.ts.

export const enum style {
  BOLD = 1,
  DIM = 2,
  UNDERLINE = 4,
  INVERSE = 8,
  HIDDEN = 16,
  STRIKE = 32,
  ITALIC = 64,
  // The first and the second cell of a wide character
  WIDE = 128,
  WIDE_END = 256,
}

export const DEFAULT_COLOR = 256;
// Colors with this bit are 0xRRGGBB, others are from the palette
export const RGB_COLOR = 0x1000000;

const SPACE = 0x20;
const TAB_SIZE = 8;
const MAX_PARAMETERS = 32;
// Control characters are not a part of a sequence
const ESC = "\x1b";

type Pen = { foreground: number; background: number; styles: number };

export class Line {
  chars: Uint32Array;
  foregrounds: Uint32Array;
  backgrounds: Uint32Array;
  styles: Uint16Array;

  constructor(columns: number) {
    this.chars = new Uint32Array(columns).fill(SPACE);
    this.foregrounds = new Uint32Array(columns).fill(DEFAULT_COLOR);
    this.backgrounds = new Uint32Array(columns).fill(DEFAULT_COLOR);
    this.styles = new Uint16Array(columns);
  }

  private get cells() {
    return [this.chars, this.foregrounds, this.backgrounds, this.styles];
  }

  // Erased cells keep only the background
  erase(start: number, end: number, background: number) {
    this.chars.fill(SPACE, start, end);
    this.foregrounds.fill(DEFAULT_COLOR, start, end);
    this.backgrounds.fill(background, start, end);
    this.styles.fill(0, start, end);
  }

  move(target: number, start: number, end: number) {
    for (const cells of this.cells) cells.copyWithin(target, start, end);
  }

  resized(columns: number): Line {
    const line = new Line(columns);
    line.cells.forEach((cells, i) => cells.set(this.cells[i].subarray(0, columns)));
    return line;
  }
}

type Position = { x: number; y: number };
type Cursor = Position & {
  pen: Pen;
  charsets: boolean[];
  charset: number;
  isOriginRelative: boolean;
};

// Line drawing characters of VT100: from ` to ~
const GRAPHICS = "◆▒␉␌␍␊°±␤␋┘┐┌└┼⎺⎻─⎼⎽├┤┴┬│≤≥π≠£·";

const WIDE_RANGES = [
  [0x1100, 0x115f],
  [0x231a, 0x231b],
  [0x2329, 0x232a],
  [0x23e9, 0x23ec],
  [0x2e80, 0x303e],
  [0x3041, 0xa4cf],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1f300, 0x1f64f],
  [0x1f680, 0x1f6ff],
  [0x1f900, 0x1f9ff],
  [0x20000, 0x3fffd],
];
const COMBINING = /^[\p{Mn}\p{Me}\p{Cf}]$/u;

function charWidth(code: number): number {
  if (code < 0x300) return code === 0xad ? 0 : 1;
  if (code >= 0x1100)
    for (const [first, last] of WIDE_RANGES) {
      if (code < first) break;
      if (code <= last) return 2;
    }
  return COMBINING.test(String.fromCodePoint(code)) ? 0 : 1;
}

const enum state {
  TEXT,
  ESCAPE,
  // The character after `ESC (` and similar ones
  CHARSET,
  IGNORED_CHAR,
  PARAMETERS,
  // Ends with BEL or ESC \
  STRING,
}

export class Screen {
  lines: Line[];
  cursor: Cursor;
  isCursorVisible: boolean = true;
  // Arrow keys send other sequences
  hasApplicationKeys: boolean = false;
  hasBracketedPaste: boolean = false;
  // Increases when everything has to be drawn again
  erased: number = 0;

  private saved: Cursor;
  private otherLines: Line[] | undefined = undefined;
  private top: number;
  private bottom: number;
  private tabs: Set<number>;
  private isWrapping: boolean;
  private isInserting: boolean;
  private isNewLineMode: boolean;
  // It can be repeated only by the next sequence
  private lastChar: number | undefined;

  private state: state = state.TEXT;
  private sequence: string = "";
  private charsetIndex: number = 0;

  // `reply` sends answers for requests of programs
  constructor(
    public columns: number,
    public rows: number,
    private reply: (text: string) => void
  ) {
    this.reset();
  }

  private reset() {
    this.otherLines = undefined;
    this.lines = Array.from({ length: this.rows }, () => new Line(this.columns));
    this.tabs = new Set();
    for (let x = TAB_SIZE; x < 1024; x += TAB_SIZE) this.tabs.add(x);
    this.softReset();
    this.cursor = this.newCursor();
    this.isWrapping = true;
    this.isNewLineMode = false;
    this.hasBracketedPaste = false;
    this.lastChar = undefined;
    this.erased++;
  }

  private softReset() {
    this.top = 0;
    this.bottom = this.rows - 1;
    this.isCursorVisible = true;
    this.hasApplicationKeys = false;
    this.isInserting = false;
    this.saved = this.newCursor();
    if (this.cursor) {
      const { x, y } = this.cursor;
      this.cursor = { ...this.newCursor(), x, y };
    }
  }

  private newCursor(): Cursor {
    return {
      x: 0,
      y: 0,
      pen: { foreground: DEFAULT_COLOR, background: DEFAULT_COLOR, styles: 0 },
      charsets: [false, false],
      charset: 0,
      isOriginRelative: false,
    };
  }

  resize(columns: number, rows: number) {
    if (columns === this.columns && rows === this.rows) return;
    // Keep the line with the cursor
    const removed = Math.max(this.cursor.y - rows + 1, 0);
    const resized = (lines: Line[]) =>
      Array.from(
        { length: rows },
        (_, y) => lines[y + removed]?.resized(columns) ?? new Line(columns)
      );
    this.lines = resized(this.lines);
    this.otherLines = this.otherLines && resized(this.otherLines);
    this.columns = columns;
    this.rows = rows;
    this.top = 0;
    this.bottom = rows - 1;
    this.cursor.y -= removed;
    for (const position of [this.cursor, this.saved]) {
      position.x = Math.min(position.x, columns - 1);
      position.y = Math.min(position.y, rows - 1);
    }
    this.erased++;
  }

  write(text: string) {
    for (const char of text) {
      const code = char.codePointAt(0);
      if (code < SPACE && this.state !== state.STRING) this.control(char);
      else if (this.state === state.TEXT) {
        if (code !== 0x7f) this.print(code);
      } else this.continueSequence(char);
    }
  }

  private control(char: string) {
    if (char !== ESC) this.lastChar = undefined;
    switch (char) {
      case "\b":
        // The cursor can be after the last column
        this.cursor.x = Math.max(Math.min(this.cursor.x, this.columns - 1) - 1, 0);
        break;
      case "\t":
        this.tab(1);
        break;
      case "\n":
      case "\v":
      case "\f":
        this.lineFeed();
        if (this.isNewLineMode) this.cursor.x = 0;
        break;
      case "\r":
        this.cursor.x = 0;
        break;
      case "\x0e":
      case "\x0f":
        this.cursor.charset = char === "\x0e" ? 1 : 0;
        break;
      // Cancel a sequence
      case "\x18":
      case "\x1a":
        this.state = state.TEXT;
        break;
      case ESC:
        this.state = state.ESCAPE;
        break;
    }
  }

  private print(code: number) {
    const { cursor, columns } = this;
    if (cursor.charsets[cursor.charset] && code >= 0x60 && code <= 0x7e)
      code = GRAPHICS.charCodeAt(code - 0x60);

    const width = charWidth(code);
    // Marks for the previous character are not supported
    if (width === 0 || width > columns) return;
    if (cursor.x + width > columns) {
      if (this.isWrapping) {
        cursor.x = 0;
        this.lineFeed();
      } else cursor.x = columns - width;
    }

    if (this.isInserting) this.insertCells(width);
    const line = this.lines[cursor.y];
    this.separate(line, cursor.x, cursor.x + width);
    for (let i = 0; i < width; i++) {
      const x = cursor.x + i;
      line.chars[x] = i === 0 ? code : SPACE;
      line.foregrounds[x] = cursor.pen.foreground;
      line.backgrounds[x] = cursor.pen.background;
      line.styles[x] =
        cursor.pen.styles |
        (width === 1 ? 0 : i === 0 ? style.WIDE : style.WIDE_END);
    }
    cursor.x += width;
    this.lastChar = code;
  }

  // Remove wide characters that have only one cell in the range
  private separate(line: Line, start: number, end: number) {
    for (const x of [start, end])
      if (x > 0 && x < this.columns && line.styles[x] & style.WIDE_END)
        line.erase(x - 1, x + 1, line.backgrounds[x]);
  }

  private lineFeed() {
    const { cursor } = this;
    if (cursor.y === this.bottom) this.scroll(1);
    else if (cursor.y < this.rows - 1) cursor.y++;
  }

  private reverseLineFeed() {
    const { cursor } = this;
    if (cursor.y === this.top) this.scroll(-1);
    else if (cursor.y > 0) cursor.y--;
  }

  // Positive numbers move lines up
  private scroll(count: number, top: number = this.top) {
    const { bottom } = this;
    const size = bottom - top + 1;
    const moved = Math.min(Math.abs(count), size);
    const lines = this.lines.splice(count > 0 ? top : bottom + 1 - moved, moved);
    for (const line of lines) line.erase(0, this.columns, this.cursor.pen.background);
    this.lines.splice(count > 0 ? bottom + 1 - moved : top, 0, ...lines);
  }

  private tab(count: number) {
    const step = Math.sign(count);
    let { x } = this.cursor;
    for (let i = 0; i < Math.abs(count); i++) {
      x += step;
      while (x > 0 && x < this.columns - 1 && !this.tabs.has(x)) x += step;
    }
    this.cursor.x = Math.min(Math.max(x, 0), this.columns - 1);
  }

  private continueSequence(char: string) {
    switch (this.state) {
      case state.ESCAPE:
        this.state = state.TEXT;
        this.escape(char);
        break;
      case state.CHARSET:
        this.cursor.charsets[this.charsetIndex] = char === "0";
        this.state = state.TEXT;
        break;
      case state.IGNORED_CHAR:
        this.state = state.TEXT;
        break;
      case state.PARAMETERS:
        if (char >= "@" && char <= "~") {
          this.state = state.TEXT;
          this.command(char, this.sequence);
        } else if (this.sequence.length < 256) this.sequence += char;
        break;
      case state.STRING:
        this.string(char);
        break;
    }
  }

  // Strings, for instance the title of the window, are not used
  private string(char: string) {
    if (char === "\x07" || char === "\x18" || char === "\x1a") this.state = state.TEXT;
    else if (char === ESC) this.state = state.ESCAPE;
    // The Linux console has sequences without an end: ESC ] R and ESC ] P with
    // 7 digits
    else if (this.sequence === "]" && char === "R") this.state = state.TEXT;
    else if (this.sequence.startsWith("]P") && this.sequence.length === 8)
      this.state = state.TEXT;
    else if (this.sequence.length < 9) this.sequence += char;
  }

  private escape(char: string) {
    if (char !== "[") this.lastChar = undefined;
    const { cursor } = this;
    switch (char) {
      case "[":
        this.state = state.PARAMETERS;
        this.sequence = "";
        break;
      case "]":
      case "P":
      case "X":
      case "^":
      case "_":
        this.state = state.STRING;
        this.sequence = char;
        break;
      case "(":
      case ")":
        this.state = state.CHARSET;
        this.charsetIndex = char === "(" ? 0 : 1;
        break;
      case "*":
      case "+":
      case "#":
      case "%":
      case " ":
        this.state = state.IGNORED_CHAR;
        break;
      case "7":
        this.saveCursor();
        break;
      case "8":
        this.restoreCursor();
        break;
      case "D":
        this.lineFeed();
        break;
      case "E":
        cursor.x = 0;
        this.lineFeed();
        break;
      case "M":
        this.reverseLineFeed();
        break;
      case "H":
        this.tabs.add(cursor.x);
        break;
      case "Z":
        this.reply("\x1b[?62c");
        break;
      case "c":
        this.reset();
        break;
    }
  }

  private saveCursor() {
    const { cursor } = this;
    this.saved = {
      ...cursor,
      pen: { ...cursor.pen },
      charsets: [...cursor.charsets],
    };
  }

  private restoreCursor() {
    this.cursor = this.saved;
    this.saveCursor();
  }

  private moveTo(x: number, y: number) {
    const { cursor } = this;
    const [top, bottom] = cursor.isOriginRelative
      ? [this.top, this.bottom]
      : [0, this.rows - 1];
    cursor.x = Math.min(Math.max(x, 0), this.columns - 1);
    cursor.y = Math.min(Math.max(y, top), bottom);
  }

  // Move up or down, but not out of the scrolling region
  private moveVertically(count: number) {
    const { cursor, top, bottom, rows } = this;
    const limit =
      count < 0
        ? cursor.y >= top ? top : 0
        : cursor.y <= bottom ? bottom : rows - 1;
    const y = cursor.y + count;
    cursor.y = count < 0 ? Math.max(y, limit) : Math.min(y, limit);
    cursor.x = Math.min(cursor.x, this.columns - 1);
  }

  private insertCells(count: number) {
    const { x, y, pen } = this.cursor;
    const line = this.lines[y];
    const start = Math.min(x, this.columns - 1);
    const end = Math.min(start + count, this.columns);
    this.separate(line, start, start);
    this.separate(line, this.columns - (end - start), this.columns);
    line.move(end, start, this.columns - (end - start));
    line.erase(start, end, pen.background);
  }

  private deleteCells(count: number) {
    const { x, y, pen } = this.cursor;
    const line = this.lines[y];
    const start = Math.min(x, this.columns - 1);
    const end = Math.min(start + count, this.columns);
    this.separate(line, start, end);
    line.move(start, end, this.columns);
    line.erase(this.columns - (end - start), this.columns, pen.background);
  }

  private eraseCells(start: number, end: number) {
    const line = this.lines[this.cursor.y];
    this.separate(line, start, end);
    line.erase(start, end, this.cursor.pen.background);
  }

  private eraseLines(start: number, end: number) {
    for (const line of this.lines.slice(start, end))
      line.erase(0, this.columns, this.cursor.pen.background);
  }

  // `text` has everything between `ESC [` and the last character
  private command(name: string, text: string) {
    const prefix = /^[<=>?]/.exec(text)?.[0] ?? "";
    // Characters before the last one also belong to the name
    name = (/[ -/]+$/.exec(text)?.[0] ?? "") + name;
    const { lastChar } = this;
    this.lastChar = undefined;
    const groups = text
      .slice(prefix.length)
      .replace(/[ -/]+$/, "")
      .split(";", MAX_PARAMETERS)
      .map((group) => group.split(":").map((number) => parseInt(number, 10) || 0));
    const parameters = groups.map(([first]) => first);
    const [first, second = 0] = parameters;
    const count = Math.max(first, 1);

    if (prefix !== "") {
      this.privateCommand(prefix + name, parameters);
      return;
    }

    const { cursor, columns, rows } = this;
    const x = Math.min(cursor.x, columns - 1);
    const firstLine = cursor.isOriginRelative ? this.top : 0;
    const isInRegion = cursor.y >= this.top && cursor.y <= this.bottom;
    switch (name) {
      case "@":
        this.insertCells(count);
        break;
      case "A":
        this.moveVertically(-count);
        break;
      case "B":
      case "e":
        this.moveVertically(count);
        break;
      case "C":
      case "a":
        cursor.x = Math.min(x + count, columns - 1);
        break;
      case "D":
        cursor.x = Math.max(x - count, 0);
        break;
      case "E":
        this.moveVertically(count);
        cursor.x = 0;
        break;
      case "F":
        this.moveVertically(-count);
        cursor.x = 0;
        break;
      case "G":
      case "`":
        cursor.x = Math.min(count, columns) - 1;
        break;
      case "H":
      case "f":
        this.moveTo(second - 1, firstLine + count - 1);
        break;
      case "d":
        this.moveTo(x, firstLine + count - 1);
        break;
      case "I":
        this.tab(count);
        break;
      case "Z":
        this.tab(-count);
        break;
      case "J":
        if (first === 0) {
          this.eraseCells(x, columns);
          this.eraseLines(cursor.y + 1, rows);
          // Programs clear the screen this way
          if (x === 0 && cursor.y === 0) this.erased++;
        } else if (first === 1) {
          this.eraseLines(0, cursor.y);
          this.eraseCells(0, x + 1);
        } else if (first === 2) {
          this.eraseLines(0, rows);
          this.erased++;
        }
        break;
      case "K":
        if (first <= 2)
          this.eraseCells(first === 0 ? x : 0, first === 1 ? x + 1 : columns);
        break;
      case "L":
      case "M":
        if (!isInRegion) break;
        this.scroll(name === "L" ? -count : count, cursor.y);
        cursor.x = 0;
        break;
      case "P":
        this.deleteCells(count);
        break;
      case "S":
        this.scroll(count);
        break;
      case "T":
        this.scroll(-count);
        break;
      case "X":
        this.eraseCells(x, Math.min(x + count, columns));
        break;
      case "b":
        if (lastChar === undefined) break;
        for (let i = 0; i < Math.min(count, columns * rows); i++) this.print(lastChar);
        break;
      case "c":
        this.reply("\x1b[?62c");
        break;
      case "g":
        if (first === 3) this.tabs.clear();
        else if (first === 0) this.tabs.delete(cursor.x);
        break;
      case "h":
      case "l":
        if (parameters.includes(4)) this.isInserting = name === "h";
        if (parameters.includes(20)) this.isNewLineMode = name === "h";
        break;
      case "m":
        this.setStyle(groups);
        break;
      case "n":
        if (first === 5) this.reply("\x1b[0n");
        else if (first === 6)
          this.reply(`\x1b[${cursor.y - firstLine + 1};${x + 1}R`);
        break;
      case "r": {
        const bottom = Math.min(second || rows, rows);
        if (count >= bottom) break;
        this.top = count - 1;
        this.bottom = bottom - 1;
        this.moveTo(0, cursor.isOriginRelative ? this.top : 0);
        break;
      }
      case "s":
        this.saveCursor();
        break;
      case "u":
        this.restoreCursor();
        break;
      case "!p":
        this.softReset();
        break;
    }
  }

  private privateCommand(name: string, parameters: number[]) {
    if (name === ">c") this.reply("\x1b[>0;0;0c");
    if (name !== "?h" && name !== "?l") return;

    const isSet = name === "?h";
    for (const mode of parameters)
      switch (mode) {
        case 1:
          this.hasApplicationKeys = isSet;
          break;
        case 6:
          this.cursor.isOriginRelative = isSet;
          this.moveTo(0, isSet ? this.top : 0);
          break;
        case 7:
          this.isWrapping = isSet;
          break;
        case 25:
          this.isCursorVisible = isSet;
          break;
        case 47:
        case 1047:
        case 1049:
          if (isSet === (this.otherLines !== undefined)) break;
          if (isSet) {
            if (mode === 1049) this.saveCursor();
            this.otherLines = this.lines;
            this.lines = Array.from({ length: this.rows }, () => new Line(this.columns));
          } else {
            this.lines = this.otherLines;
            this.otherLines = undefined;
            if (mode === 1049) this.restoreCursor();
          }
          break;
        case 1048:
          if (isSet) this.saveCursor();
          else this.restoreCursor();
          break;
        case 2004:
          this.hasBracketedPaste = isSet;
          break;
      }
  }

  private setStyle(groups: number[][]) {
    const { pen } = this.cursor;
    const set = (added: number, removed: number = 0) =>
      (pen.styles = (pen.styles & ~removed) | added);

    for (let i = 0; i < groups.length; i++) {
      const [code, ...details] = groups[i];
      if (code === 38 || code === 48) {
        // 5;n or 2;r;g;b, also with colons and then with an optional color space
        const isLong = details.length === 0;
        const values = isLong ? groups.slice(i + 1).map(([value]) => value) : details;
        let color: number | undefined = undefined;
        if (values[0] === 5) color = values[1] & 0xff;
        else if (values[0] === 2) {
          const start = !isLong && values.length > 4 ? 2 : 1;
          const [red = 0, green = 0, blue = 0] = values
            .slice(start, start + 3)
            .map((value) => value & 0xff);
          color = RGB_COLOR | (red << 16) | (green << 8) | blue;
        }
        if (isLong) i += values[0] === 5 ? 2 : values[0] === 2 ? 4 : 1;
        if (color !== undefined) pen[code === 38 ? "foreground" : "background"] = color;
      } else if (code >= 30 && code <= 37) pen.foreground = code - 30;
      else if (code >= 40 && code <= 47) pen.background = code - 40;
      else if (code >= 90 && code <= 97) pen.foreground = code - 90 + 8;
      else if (code >= 100 && code <= 107) pen.background = code - 100 + 8;
      else
        switch (code) {
          case 0:
            pen.foreground = pen.background = DEFAULT_COLOR;
            pen.styles = 0;
            break;
          case 1:
            set(style.BOLD);
            break;
          case 2:
            set(style.DIM);
            break;
          case 3:
            set(style.ITALIC);
            break;
          case 4:
            if (details[0] === 0) set(0, style.UNDERLINE);
            else set(style.UNDERLINE);
            break;
          case 7:
            set(style.INVERSE);
            break;
          case 8:
            set(style.HIDDEN);
            break;
          case 9:
            set(style.STRIKE);
            break;
          case 21:
            set(style.UNDERLINE);
            break;
          case 22:
            set(0, style.BOLD | style.DIM);
            break;
          case 23:
            set(0, style.ITALIC);
            break;
          case 24:
            set(0, style.UNDERLINE);
            break;
          case 27:
            set(0, style.INVERSE);
            break;
          case 28:
            set(0, style.HIDDEN);
            break;
          case 29:
            set(0, style.STRIKE);
            break;
          case 39:
            pen.foreground = DEFAULT_COLOR;
            break;
          case 49:
            pen.background = DEFAULT_COLOR;
            break;
        }
    }
  }
}
