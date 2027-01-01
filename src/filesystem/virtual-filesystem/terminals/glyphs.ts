// Pictures of characters, drawn with the monospace font of the browser

export const CELL_WIDTH = 8;
export const CELL_HEIGHT = 16;

const FONT = "monospace";
const MAX_GLYPHS = 4096;

// Lines have to touch the borders of cells, but characters of fonts do not. The
// numbers are sides: 1 up, 2 right, 4 down, 8 left
const LINES: Record<string, number> = {
  "─": 10, "│": 5, "┌": 6, "┐": 12, "└": 3, "┘": 9,
  "├": 7, "┤": 13, "┬": 14, "┴": 11, "┼": 15,
  "╭": 6, "╮": 12, "╰": 3, "╯": 9,
  "╴": 8, "╵": 1, "╶": 2, "╷": 4,
};
const HEAVY_LINES: Record<string, number> = {
  "━": 10, "┃": 5, "┏": 6, "┓": 12, "┗": 3, "┛": 9,
  "┣": 7, "┫": 13, "┳": 14, "┻": 11, "╋": 15,
  "╸": 8, "╹": 1, "╺": 2, "╻": 4,
};
const DOUBLE_LINES: Record<string, number> = {
  "═": 10, "║": 5, "╔": 6, "╗": 12, "╚": 3, "╝": 9,
  "╠": 7, "╣": 13, "╦": 14, "╩": 11, "╬": 15,
};

type Rectangle = [x: number, y: number, width: number, height: number];

// `width` is the width of the line
function lineRectangles(sides: number, width: number): Rectangle[] {
  const left = (CELL_WIDTH - width) >> 1;
  const top = (CELL_HEIGHT - width) >> 1;
  const rectangles: Rectangle[] = [];
  if (sides & 1) rectangles.push([left, 0, width, top + width]);
  if (sides & 2) rectangles.push([left, top, CELL_WIDTH - left, width]);
  if (sides & 4) rectangles.push([left, top, width, CELL_HEIGHT - top]);
  if (sides & 8) rectangles.push([0, top, left + width, width]);
  return rectangles;
}

// Undefined if the font should draw the character. Parts of a character with
// `hole` are not filled.
function shape(char: string): { filled: Rectangle[]; hole?: Rectangle[] } | undefined {
  if (char in LINES) return { filled: lineRectangles(LINES[char], 1) };
  if (char in HEAVY_LINES) return { filled: lineRectangles(HEAVY_LINES[char], 2) };
  if (char in DOUBLE_LINES) {
    const sides = DOUBLE_LINES[char];
    return { filled: lineRectangles(sides, 3), hole: lineRectangles(sides, 1) };
  }

  const code = char.charCodeAt(0);
  const [width, height] = [CELL_WIDTH, CELL_HEIGHT];
  if (code === 0x2580) return { filled: [[0, 0, width, height / 2]] };
  // Blocks that fill eighths of the cell from the bottom or from the left
  if (code >= 0x2581 && code <= 0x2588) {
    const size = (height * (code - 0x2580)) / 8;
    return { filled: [[0, height - size, width, size]] };
  }
  if (code >= 0x2589 && code <= 0x258f)
    return { filled: [[0, 0, (width * (0x2590 - code)) / 8, height]] };
  if (code === 0x2590) return { filled: [[width / 2, 0, width / 2, height]] };
  return undefined;
}

export class Glyphs {
  private readonly context: OffscreenCanvasRenderingContext2D;
  private readonly size: number;
  private readonly baseline: number;
  private readonly glyphs = new Map<string, Uint8Array>();

  constructor() {
    this.context = new OffscreenCanvas(CELL_WIDTH * 2, CELL_HEIGHT).getContext("2d", {
      willReadFrequently: true,
    }) as OffscreenCanvasRenderingContext2D;
    // The largest size that fits in a cell
    let size = CELL_HEIGHT;
    let metrics: TextMetrics;
    let ascent = 0;
    let descent = 0;
    for (; size > 6; size -= 0.5) {
      this.context.font = `${size}px ${FONT}`;
      metrics = this.context.measureText("Mg|");
      ascent = Math.ceil(metrics.actualBoundingBoxAscent);
      descent = Math.ceil(metrics.actualBoundingBoxDescent);
      if (metrics.width <= CELL_WIDTH * 3 + 0.1 && ascent + descent <= CELL_HEIGHT)
        break;
    }
    this.size = size;
    this.baseline = ((CELL_HEIGHT - ascent - descent) >> 1) + ascent;
  }

  // Opacity of each pixel, 0-255
  get(code: number, isWide: boolean, isBold: boolean, isItalic: boolean): Uint8Array {
    const key = `${code} ${isWide} ${isBold} ${isItalic}`;
    let glyph = this.glyphs.get(key);
    if (glyph === undefined) {
      if (this.glyphs.size >= MAX_GLYPHS) this.glyphs.clear();
      glyph = this.draw(String.fromCodePoint(code), isWide, isBold, isItalic);
      this.glyphs.set(key, glyph);
    }
    return glyph;
  }

  private draw(
    char: string,
    isWide: boolean,
    isBold: boolean,
    isItalic: boolean
  ): Uint8Array {
    const { context } = this;
    const width = isWide ? CELL_WIDTH * 2 : CELL_WIDTH;
    context.clearRect(0, 0, CELL_WIDTH * 2, CELL_HEIGHT);
    context.fillStyle = "white";
    const parts = shape(char);
    if (parts !== undefined) {
      parts.filled.forEach((rectangle) => context.fillRect(...rectangle));
      parts.hole?.forEach((rectangle) => context.clearRect(...rectangle));
    } else {
      context.font = `${isItalic ? "italic " : ""}${isBold ? "bold " : ""}${this.size}px ${FONT}`;
      // Characters from another font can be wider
      context.fillText(char, 0, this.baseline, width);
    }

    const { data } = context.getImageData(0, 0, width, CELL_HEIGHT);
    return Uint8Array.from({ length: width * CELL_HEIGHT }, (_, i) => data[i * 4 + 3]);
  }
}
