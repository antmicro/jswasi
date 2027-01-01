import { Framebuffer } from "../devices/framebuffer.js";
import { DEFAULT_COLOR, Line, RGB_COLOR, Screen, style } from "./screen.js";
import { CELL_HEIGHT, CELL_WIDTH, Glyphs } from "./glyphs.js";

// Colors of the Linux console, then a cube of 6x6x6 colors and 24 levels of gray
const PALETTE = new Uint32Array(256);
[
  0x000000, 0xaa0000, 0x00aa00, 0xaa5500, 0x0000aa, 0xaa00aa, 0x00aaaa, 0xaaaaaa,
  0x555555, 0xff5555, 0x55ff55, 0xffff55, 0x5555ff, 0xff55ff, 0x55ffff, 0xffffff,
].forEach((color, i) => (PALETTE[i] = color));
for (let i = 0; i < 216; i++) {
  const level = (value: number) => (value === 0 ? 0 : 55 + value * 40);
  PALETTE[16 + i] =
    (level(Math.floor(i / 36)) << 16) | (level(Math.floor(i / 6) % 6) << 8) | level(i % 6);
}
for (let i = 0; i < 24; i++) PALETTE[232 + i] = (8 + i * 10) * 0x010101;

const DEFAULT_FOREGROUND = 7;
const DEFAULT_BACKGROUND = 0;
// The text uses these colors if there is a color map
const BASIC_COLORS = 16;

const CURSOR = 0x8000;

const channels = (color: number) => [
  (color >> 16) & 0xff,
  (color >> 8) & 0xff,
  color & 0xff,
];

function closestBasicColor(color: number): number {
  const wanted = channels(color);
  let closest = 0;
  let smallest = Infinity;
  for (let i = 0; i < BASIC_COLORS; i++) {
    const distance = channels(PALETTE[i]).reduce(
      (sum, value, channel) => sum + (value - wanted[channel]) ** 2,
      0
    );
    if (distance < smallest) [closest, smallest] = [i, distance];
  }
  return closest;
}

// Draws the changes of a text screen on the framebuffer
export class TextRenderer {
  private readonly glyphs = new Glyphs();
  // What is on the framebuffer
  private drawn: Line[] = [];
  private erased: number | undefined = undefined;

  // The next time, draw everything
  invalidate() {
    this.erased = undefined;
  }

  static screenSize({ width, height }: { width: number; height: number }) {
    return {
      columns: Math.max(Math.floor(width / CELL_WIDTH), 1),
      rows: Math.max(Math.floor(height / CELL_HEIGHT), 1),
    };
  }

  draw(screen: Screen, framebuffer: Framebuffer) {
    let isChanged = false;
    if (this.erased !== screen.erased) {
      this.erased = screen.erased;
      framebuffer.bytes.fill(0);
      framebuffer.pan(0);
      framebuffer.setColors(PALETTE.subarray(0, BASIC_COLORS));
      // The code 0 is not in the screen, so everything is different
      this.drawn = Array.from({ length: screen.rows }, () => {
        const line = new Line(screen.columns);
        line.chars.fill(0);
        return line;
      });
      isChanged = true;
    }

    const { cursor, columns, lines } = screen;
    // The cursor waits after the last column until the next character
    const cursorX = Math.min(cursor.x, columns - 1);
    for (let y = 0; y < screen.rows; y++) {
      const line = lines[y];
      const drawn = this.drawn[y];
      for (let x = 0; x < columns; x++) {
        const hasCursor = screen.isCursorVisible && y === cursor.y && x === cursorX;
        const styles = line.styles[x] | (hasCursor ? CURSOR : 0);
        if (
          drawn.chars[x] === line.chars[x] &&
          drawn.styles[x] === styles &&
          drawn.foregrounds[x] === line.foregrounds[x] &&
          drawn.backgrounds[x] === line.backgrounds[x]
        )
          continue;

        drawn.chars[x] = line.chars[x];
        drawn.styles[x] = styles;
        drawn.foregrounds[x] = line.foregrounds[x];
        drawn.backgrounds[x] = line.backgrounds[x];
        this.drawCell(framebuffer, line, x, y, styles);
        isChanged = true;
      }
    }
    if (isChanged) framebuffer.changed();
  }

  private drawCell(
    framebuffer: Framebuffer,
    line: Line,
    x: number,
    y: number,
    styles: number
  ) {
    let foreground = line.foregrounds[x];
    let background = line.backgrounds[x];
    if (foreground === DEFAULT_COLOR) foreground = DEFAULT_FOREGROUND;
    if (background === DEFAULT_COLOR) background = DEFAULT_BACKGROUND;
    if (styles & style.BOLD && foreground < 8) foreground += 8;
    const color = (value: number) =>
      value & RGB_COLOR ? value & 0xffffff : PALETTE[value];
    foreground = color(foreground);
    background = color(background);
    if (styles & style.DIM) foreground = (foreground >> 1) & 0x7f7f7f;
    if (((styles & style.INVERSE) !== 0) !== ((styles & CURSOR) !== 0))
      [foreground, background] = [background, foreground];

    // The second cell of a wide character has the right half of its picture
    const isEnd = (styles & style.WIDE_END) !== 0;
    const isWide = isEnd || (styles & style.WIDE) !== 0;
    const code = isEnd ? line.chars[x - 1] : line.chars[x];
    const isEmpty = code === 0x20 || (styles & style.HIDDEN) !== 0;
    const glyph = isEmpty
      ? undefined
      : this.glyphs.get(
          code,
          isWide,
          (styles & style.BOLD) !== 0,
          (styles & style.ITALIC) !== 0
        );
    const glyphWidth = isWide ? CELL_WIDTH * 2 : CELL_WIDTH;
    const glyphStart = isEnd ? CELL_WIDTH : 0;

    const { bytes, lineLength, mode } = framebuffer;
    const bytesPerPixel = mode.bitsPerPixel / 8;
    const pixels =
      bytesPerPixel === 4
        ? new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 2)
        : bytesPerPixel === 2
        ? new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1)
        : bytes;
    const toPixel =
      bytesPerPixel === 4
        ? (value: number) => value
        : bytesPerPixel === 2
        ? (value: number) =>
            ((value >> 8) & 0xf800) | ((value >> 5) & 0x07e0) | ((value >> 3) & 0x1f)
        : closestBasicColor;
    const foregroundPixel = toPixel(foreground);
    const backgroundPixel = toPixel(background);
    const [red, green, blue] = channels(foreground);
    const [backRed, backGreen, backBlue] = channels(background);

    for (let row = 0; row < CELL_HEIGHT; row++) {
      let target = ((y * CELL_HEIGHT + row) * lineLength) / bytesPerPixel + x * CELL_WIDTH;
      if (row >= mode.height - y * CELL_HEIGHT) return;
      const isLine =
        (styles & style.UNDERLINE && row === CELL_HEIGHT - 2) ||
        (styles & style.STRIKE && row === CELL_HEIGHT / 2);
      for (let column = 0; column < CELL_WIDTH; column++, target++) {
        const opacity = isLine
          ? 255
          : glyph?.[row * glyphWidth + glyphStart + column] ?? 0;
        // There are no colors between the two ones in a color map
        if (opacity === 0 || (bytesPerPixel === 1 && opacity < 128))
          pixels[target] = backgroundPixel;
        else if (opacity === 255 || bytesPerPixel === 1) pixels[target] = foregroundPixel;
        else {
          const mix = (front: number, back: number) =>
            back + Math.round(((front - back) * opacity) / 255);
          pixels[target] = toPixel(
            (mix(red, backRed) << 16) | (mix(green, backGreen) << 8) | mix(blue, backBlue)
          );
        }
      }
    }
  }
}
