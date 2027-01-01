import { describe, test, expect, beforeEach } from "@jest/globals";
import {
  DEFAULT_COLOR,
  RGB_COLOR,
  Screen,
  style,
} from "../../src/filesystem/virtual-filesystem/terminals/screen";

const COLUMNS = 10;
const ROWS = 4;

let screen: Screen;
let replies: string[];

const text = () =>
  screen.lines.map((line) => String.fromCodePoint(...line.chars).trimEnd());
const position = () => [screen.cursor.x, screen.cursor.y];

beforeEach(() => {
  replies = [];
  screen = new Screen(COLUMNS, ROWS, (reply) => replies.push(reply));
});

describe("Test text screen", () => {
  test("Lines should wrap only before the next character", () => {
    screen.write("0123456789");
    expect(position()).toEqual([COLUMNS, 0]);
    screen.write("\r\nab\bc");
    expect(text()).toEqual(["0123456789", "ac", "", ""]);
    screen.write("\x1b[?7l\r0123456789xy");
    expect(text()[1]).toBe("012345678y");
  });

  test("Only the region should scroll", () => {
    screen.write("a\r\nb\r\nc\r\nd\x1b[2;3r\x1b[3;1H\nx");
    expect(text()).toEqual(["a", "c", "x", "d"]);
    screen.write("\x1b[2;1H\x1bM\x1b[r");
    expect(text()).toEqual(["a", "", "c", "d"]);
    screen.write("\x1b[2;1H\x1b[M\x1b[1;1H\x1b[2L");
    expect(text()).toEqual(["", "", "a", "c"]);
  });

  test("Characters should be inserted, deleted and erased", () => {
    screen.write("abcdef\x1b[1;3H\x1b[2@\x1b[1;1H\x1b[P");
    expect(text()[0]).toBe("b  cdef");
    screen.write("\x1b[4hxy\x1b[4l\x1b[1;5H\x1b[2X");
    expect(text()[0]).toBe("xyb   def");
    screen.write("\x1b[1K\x1b[1;8H\x1b[K");
    expect(text()[0]).toBe("      d");
  });

  test("Styles should be kept in cells", () => {
    screen.write("\x1b[1;31;48;5;200ma\x1b[38;2;1;2;3;4mb\x1b[38:2::4:5:6;22mc\x1b[md");
    const [line] = screen.lines;
    expect([...line.foregrounds.slice(0, 4)]).toEqual([
      1, RGB_COLOR | 0x010203, RGB_COLOR | 0x040506, DEFAULT_COLOR,
    ]);
    expect([...line.backgrounds.slice(0, 4)]).toEqual([200, 200, 200, DEFAULT_COLOR]);
    expect([...line.styles.slice(0, 4)]).toEqual([
      style.BOLD, style.BOLD | style.UNDERLINE, style.UNDERLINE, 0,
    ]);
  });

  test("Wide characters should not be divided", () => {
    screen.write("漢字\x1b[1;2Hx");
    expect(text()[0]).toBe(" x字");
    screen.write("\r\n123456789漢");
    expect(position()).toEqual([2, 2]);
  });

  test("Other screen should not change the first one", () => {
    screen.write("ab\x1b[?1049h\x1b[Hfull\x1b[?1049lc");
    expect(text()[0]).toBe("abc");
  });

  test("Strings should not be printed", () => {
    screen.write("\x1b]0;title\x07a\x1bPdata\x1b\\b\x1b]P1aabbccc\x1b]Rd\x1b[>1ue");
    expect(text()[0]).toBe("abcde");
  });

  test("Lines should be drawn with the DEC character set", () => {
    screen.write("\x1b(0lqk\x1b(Bq\x1b)0\x0ex\x0fx");
    expect(text()[0]).toBe("┌─┐q│x");
  });

  test("Requests should be answered", () => {
    screen.write("\x1b[2;3H\x1b[6n\x1b[5n");
    expect(replies).toEqual(["\x1b[2;3R", "\x1b[0n"]);
  });

  test("Line with the cursor should stay after a resize", () => {
    screen.write("a\r\nb\r\nc\r\nd");
    screen.resize(5, 2);
    expect(text()).toEqual(["c", "d"]);
    expect(position()).toEqual([1, 1]);
  });
});
