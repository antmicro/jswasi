const I32 = 0x7f;
const I64 = 0x7e;

export const LAZY_FUNCTIONS = 4096;

// All functions in the table have this number of parameters, see wasi-posix-cc
export const TABLE_FUNCTION_PARAMETERS = 32;

const number = (value: number): number[] =>
  value < 128 ? [value] : [(value & 127) | 128, ...number(value >>> 7)];
// Integer constants are signed
const constant = (value: number): number[] =>
  value < 64 ? [0x41, value] : [0x41, ...signed(value)];
const signed = (value: number): number[] =>
  value < 64 ? [value] : [(value & 127) | 128, ...signed(value >>> 7)];
const list = (items: number[][]) => [...number(items.length), ...items.flat()];
const vector = (bytes: number[]) => [...number(bytes.length), ...bytes];
const text = (value: string) => vector([...new TextEncoder().encode(value)]);
const section = (id: number, content: number[]) => [id, ...vector(content)];

// A module with functions for the table that replace those of libraries without
// an instance. Function `i` calls the imported `load(i)`, which returns the
// position in the table that has the right function now, and calls this one with
// the same arguments. `fill(position, first, count)` writes them to the table.
export function assembleLazyFunctions(
  count: number = LAZY_FUNCTIONS,
  parameters: number = TABLE_FUNCTION_PARAMETERS,
  type: number = I64
) {
  const indices = Array.from({ length: count }, (_, index) => index);
  const END = 0x0b;
  const GET_ARGUMENTS = Array.from({ length: parameters }, (_, index) => [
    0x20,
    ...number(index),
  ]).flat();
  const CALL_LOAD = [0x10, 0];
  const CALL_TABLE = [0x11, 0, 0];
  const TABLE_INIT = [0xfc, 12, 0, 0];

  const content = [
    section(1, list([
      [0x60, ...vector(Array(parameters).fill(type)), 1, type],
      [0x60, 1, I32, 1, I32],
      [0x60, 3, I32, I32, I32, 0],
    ])),
    section(2, list([
      [...text("env"), ...text("table"), 1, 0x70, 0, 0],
      [...text("env"), ...text("load"), 0, 1],
    ])),
    section(3, list([...indices.map(() => [0]), [2]])),
    section(7, list([[...text("fill"), 0, ...number(count + 1)]])),
    // Only used by `table.init`
    section(9, list([[1, 0, ...list(indices.map((index) => number(index + 1)))]])),
    section(10, list([
      ...indices.map((index) =>
        vector([0, ...GET_ARGUMENTS, ...constant(index), ...CALL_LOAD, ...CALL_TABLE, END])
      ),
      vector([0, 0x20, 0, 0x20, 1, 0x20, 2, ...TABLE_INIT, END]),
    ])),
  ];
  return Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...content.flat()]);
}
