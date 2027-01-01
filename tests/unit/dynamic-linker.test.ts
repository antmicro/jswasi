import { describe, test, expect, beforeEach, jest } from "@jest/globals";
import { DynamicLinker, getLibraryInfo, Library } from "../../src/dynamic-linker";
import { assembleLazyFunctions, LAZY_FUNCTIONS } from "../../src/lazy-functions";

// A small assembler
const I32 = 0x7f;
const END = 0x0b;
const text = (value: string) => vector([...value].map((c) => c.charCodeAt(0)));
const number = (value: number): number[] =>
  value < 128 ? [value] : [(value & 127) | 128, ...number(value >> 7)];
const vector = (bytes: number[]) => [...number(bytes.length), ...bytes];
const list = (items: number[][]) => [...number(items.length), ...items.flat()];
const section = (id: number, content: number[]) => [id, ...vector(content)];
const constant = (value: number) => {
  const bytes: number[] = [];
  for (; value > 63 || value < 0; value >>= 7) bytes.push((value & 127) | 128);
  return [0x41, ...bytes, value];
};
const assemble = (...sections: number[][]) =>
  Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...sections.flat()]);

const MEMORY = [...text("env"), ...text("memory"), 2, 3, 1, 10];
const TYPES = section(1, list([
  [0x60, 0, 1, I32],
  [0x60, 2, I32, I32, 1, I32],
]));
const functions = (positions: number[]) =>
  section(0, [...text("jswasi.functions"), ...list(positions.map(number))]);
const code = (...bodies: number[][]) =>
  section(10, list(bodies.map((body) => vector([0, ...body, END]))));
const exported = (name: string, kind: number, index: number) => [...text(name), kind, index];

const EVENTS = 64;
const TLS = 128;
const FREED = 384;
const HEAP = 4096;

// Memory from HEAP and the other addresses, and functions `base` (1) and
// `__wrap_replaced` (2), which has to be used for `replaced` (3)
const INTERPRETER = new WebAssembly.Module(
  assemble(
    TYPES,
    section(2, list([MEMORY])),
    section(3, list([[1], [0], [0], [0], [0], [1]])),
    section(4, list([[0x70, 0, 8]])),
    section(6, list([
      [I32, 1, ...constant(0), END],
      [I32, 1, ...constant(0), END],
      [I32, 1, ...constant(HEAP), END],
      [I32, 0, ...constant(EVENTS), END],
    ])),
    section(7, list([
      exported("__indirect_function_table", 1, 0),
      exported("__stack_pointer", 3, 0),
      exported("__tls_base", 3, 1),
      exported("__dl_state", 3, 3),
      exported("aligned_alloc", 0, 0),
      exported("__dl_tls", 0, 1),
      exported("base", 0, 2),
      exported("__wrap_replaced", 0, 3),
      exported("replaced", 0, 4),
      exported("__dl_thread_start", 0, 1),
      exported("free", 0, 5),
    ])),
    section(9, list([[0, ...constant(1), END, ...list([[0], [1], [2], [3], [4], [5]])]])),
    code(
      // heap += size
      [0x23, 2, 0x23, 2, 0x20, 1, 0x6a, 0x24, 2],
      constant(TLS), constant(1), constant(2), constant(3),
      // Write the address
      [...constant(FREED), 0x20, 0, 0x36, 2, 0, ...constant(0)]
    ),
    functions([1, 2, 3, 4, 5, 2, 6])
  )
);

// Has the variable `data` (8 bytes), a constructor that adds 1 to it, and
// functions: `name` and `call_name` which calls an imported function
const library = (name: string, callee: string, needed: string[] = []) =>
  assemble(
    section(0, [
      ...text("dylink.0"),
      1, ...vector([8, 3, 2, 0]),
      2, ...vector(list(needed.map(text))),
    ]),
    TYPES,
    section(2, list([
      MEMORY,
      [...text("env"), ...text("__indirect_function_table"), 1, 0x70, 0, 2],
      [...text("env"), ...text("__memory_base"), 3, I32, 0],
      [...text("env"), ...text("__table_base"), 3, I32, 0],
      [...text("GOT.mem"), ...text("data"), 3, I32, 1],
      [...text("GOT.func"), ...text(callee), 3, I32, 1],
      [...text("env"), ...text(callee), 0, 0],
    ])),
    section(3, list([[0], [0], [0], [0], [0]])),
    section(6, list([[I32, 0, ...constant(0), END]])),
    section(7, list([
      exported("data", 3, 4),
      exported(name, 0, 1),
      exported(`call_${name}`, 0, 2),
      exported(`pointer_${name}`, 0, 3),
      exported("__wasm_call_ctors", 0, 4),
      exported("main", 0, 5),
    ])),
    section(9, list([[0, 0x23, 1, END, ...list([[1], [2]])]])),
    code(
      constant(40),
      [0x10, 0],
      [0x23, 3],
      // data += 1
      [0x23, 2, 0x23, 2, 0x28, 2, 0, ...constant(1), 0x6a, 0x36, 2, 0, ...constant(0)],
      [0x10, 0]
    ),
    functions([0, 1, 0, 0, 0])
  );

describe("Test the dynamic linker", () => {
  let memory: WebAssembly.Memory;
  let libraries: Library[];
  let file: number;
  const onChange = jest.fn((changed: Library[]) => {
    libraries = changed;
  });

  const open = (initial: Library[], lazyFunctions?: WebAssembly.Module) => {
    const linker = new DynamicLinker(memory, INTERPRETER, initial, onChange, lazyFunctions);
    const instance = new WebAssembly.Instance(INTERPRETER, { env: { memory } });
    linker.attach(instance);
    const table = instance.exports.__indirect_function_table as WebAssembly.Table;
    return { table, imports: linker.imports as Record<string, Function>, linker };
  };
  const writeBytes = (bytes: Uint8Array, address: number) => {
    new Uint8Array(memory.buffer).set(bytes, address);
    return address;
  };
  const writeName = (name: string) =>
    writeBytes(new TextEncoder().encode(`${name}\0`), 512);
  const symbol = (imports: Record<string, Function>, name: string, handle = 0) =>
    imports.symbol(handle, writeName(name), 256);
  const dlopen = (imports: Record<string, Function>, name: string, bytes: Uint8Array) => {
    // Other threads read the file later
    file += 4096;
    writeBytes(bytes, file);
    return imports.open(file, bytes.length, writeName(name));
  };
  const program = (bytes: Uint8Array): Library => ({
    name: "program",
    module: new WebAssembly.Module(bytes),
  });

  beforeEach(() => {
    memory = new WebAssembly.Memory({ initial: 3, maximum: 10, shared: true });
    file = 65536;
    onChange.mockClear();
  });

  test("Information about a library should be read", () => {
    const module = new WebAssembly.Module(
      library("one", "base", ["libtwo.so", "ld-jswasi.so"])
    );
    expect(getLibraryInfo(module)).toEqual({
      memorySize: 8,
      memoryAlignment: 8,
      tableSize: 2,
      tableAlignment: 1,
      needed: ["libtwo.so"],
    });
    expect(getLibraryInfo(INTERPRETER)).toBeUndefined();
  });

  test("Program should use functions and data of libraries", () => {
    const one = { ...program(library("one", "base")), name: "libone.so" };
    const { imports, table } = open([one, program(library("two", "one"))]);
    expect(imports.start(1, 0)).toBe(40);

    // The address of a function is the same in all modules
    expect(table.get(symbol(imports, "pointer_one"))).toBeDefined();
    const pointer = symbol(imports, "one");
    expect(table.get(pointer)()).toBe(40);
    expect(table.get(symbol(imports, "call_one"))()).toBe(1);

    // Both modules have `data`, and the first one is used
    const data = symbol(imports, "data") / 4;
    expect(new Int32Array(memory.buffer)[data]).toBe(2);
    expect(imports.find(writeName("libone.so"))).toBe(1);
    expect(imports.find(writeName("libnone.so"))).toBe(0);
  });

  test("Functions that wasi_posix replaces should be used", () => {
    const { imports } = open([program(library("one", "replaced"))]);
    expect(imports.start(1, 0)).toBe(2);
  });

  test("Missing function should be reported when it is called", () => {
    const { imports } = open([program(library("one", "nothing"))]);
    expect(() => imports.start(1, 0)).toThrow("undefined symbol: nothing");
  });

  test("Library should be opened in all threads", () => {
    const first = open([program(library("one", "base"))]);
    first.imports.start(1, 0);
    const second = open(libraries);
    second.linker.startThread(0, 0);

    const handle = dlopen(first.imports, "libtwo.so", library("two", "one"));
    expect(handle).toBe(2);
    const pointer = symbol(first.imports, "call_two", handle);
    expect(first.table.get(pointer)()).toBe(40);
    expect(second.table.length).toBeLessThan(pointer + 1);
    second.linker.synchronize();
    expect(second.table.get(pointer)()).toBe(40);

    // A new thread and a copy of the process get it from the list
    expect(libraries.map(({ name }) => name)).toEqual(["program", "libtwo.so"]);
    const third = open(libraries);
    third.linker.startThread(0, 0);
    const copy = open(libraries);
    copy.linker.startFork(0);
    for (const { linker, table } of [third, copy]) {
      const { length } = table;
      linker.synchronize();
      expect(table.length).toBe(length);
      expect(table.get(pointer)()).toBe(40);
    }

    // Constructors run one time
    const data = symbol(first.imports, "data") / 4;
    expect(new Int32Array(memory.buffer)[data]).toBe(2);
  });

  test("Thread should load a library when it calls a function in it", () => {
    const named = (name: string, bytes: Uint8Array) => ({ ...program(bytes), name });
    const first = open([
      named("libone.so", library("one", "base")),
      named("libtwo.so", library("two", "one")),
      named("libthree.so", library("three", "base")),
      program(library("four", "two")),
    ]);
    first.imports.start(1, 0);

    // The functions in these libraries have no parameters
    const lazyFunctions = new WebAssembly.Module(
      assembleLazyFunctions(LAZY_FUNCTIONS, 0, I32)
    );
    const { Instance } = WebAssembly;
    const create = jest
      .spyOn(WebAssembly, "Instance")
      .mockImplementation((module, imports) => new Instance(module, imports));
    const loaded = () => {
      const modules = create.mock.calls.map(([module]) => module);
      return libraries.filter(({ module }) => modules.includes(module)).map(({ name }) => name);
    };
    try {
      const thread = open(libraries, lazyFunctions);
      thread.linker.startThread(0, 0);
      expect(loaded()).toEqual([]);

      const pointer = symbol(first.imports, "call_two");
      const lazy = thread.table.get(pointer);
      expect(lazy()).toBe(40);
      expect(loaded()).toEqual(["libone.so", "libtwo.so"]);
      expect(thread.table.get(pointer)).not.toBe(lazy);
      expect(thread.table.get(pointer)()).toBe(40);

      // A library that the first thread opens
      const handle = dlopen(first.imports, "libfive.so", library("five", "three"));
      const five = symbol(first.imports, "call_five", handle);
      const data = symbol(first.imports, "data");
      create.mockClear();
      // The thread does not know it yet
      expect(thread.table.get(five)()).toBe(40);
      // A new module for this thread is not in the list
      expect(loaded()).toEqual(["libthree.so"]);

      // dlopen in this thread, and the address of a variable
      const other = dlopen(thread.imports, "libsix.so", library("six", "four"));
      expect(loaded()).toEqual([
        "libthree.so", "program", "libfive.so", "libsix.so",
      ]);
      expect(thread.table.get(symbol(thread.imports, "call_six", other))()).toBe(40);
      expect(symbol(thread.imports, "data")).toBe(data);

      // The function of a closed library
      expect(() => thread.table.get(thread.table.length - 1)()).toThrow("no function");
    } finally {
      create.mockRestore();
    }
  });

  test("Errors of dlopen should be reported", () => {
    const { imports } = open([program(library("one", "base"))]);
    imports.start(1, 0);
    const message = () => {
      imports.message(300, 50);
      const bytes = new Uint8Array(memory.buffer).slice(300, 350);
      return new TextDecoder().decode(bytes.subarray(0, bytes.indexOf(0)));
    };
    expect(dlopen(imports, "a.so", library("two", "one", ["libx.so"]))).toBe(-1);
    expect(message()).toBe("libx.so");
    expect(dlopen(imports, "b.so", assemble())).toBe(0);
    expect(message()).toBe("not a shared library");
    expect(dlopen(imports, "c.so", Uint8Array.of(1, 2, 3, 4, 5))).toBe(0);
    expect(message()).toMatch(/WebAssembly.Module/);

    expect(symbol(imports, "nothing")).toBe(0);
    expect(new Int32Array(memory.buffer)[64]).toBe(0);
    symbol(imports, "one");
    expect(new Int32Array(memory.buffer)[64]).toBe(1);
  });

  test("Closed library should be removed from all threads", () => {
    const first = open([program(library("one", "base"))]);
    first.imports.start(1, 0);
    const second = open(libraries);
    second.linker.startThread(0, 0);

    const two = dlopen(first.imports, "libtwo.so", library("two", "one"));
    first.imports.retain(two, 0);
    first.imports.retain(two, 0);
    const three = dlopen(
      first.imports, "libthree.so", library("three", "two", ["libtwo.so"])
    );
    first.imports.retain(three, 0);
    const pointer = symbol(first.imports, "call_two", two);
    const end = first.table.length;
    second.linker.synchronize();
    const data = symbol(first.imports, "data", two);
    expect(first.imports.owner(data)).toBe(two);
    expect(first.imports.function_owner(pointer)).toBe(two);
    expect(first.imports.owner(8)).toBe(0);

    expect(first.imports.release(two)).toBe(1);
    expect(first.imports.release(two)).toBe(1);
    // The other library needs it
    expect(first.imports.unused()).toBe(0);
    expect(first.imports.release(three)).toBe(1);
    expect(first.imports.unused()).toBe(three);
    first.imports.close(three);
    expect(first.imports.unused()).toBe(two);
    first.imports.close(two);
    expect(new Int32Array(memory.buffer)[FREED / 4]).not.toBe(0);
    expect(first.imports.unused()).toBe(0);
    expect(first.imports.release(two)).toBe(0);
    expect(libraries.map(({ name }) => name)).toEqual(["program"]);

    expect(first.table.get(pointer)).toBeNull();
    expect(second.table.get(pointer)).not.toBeNull();
    second.linker.synchronize();
    expect(second.table.get(pointer)).toBeNull();

    // A new library gets the same place
    expect(dlopen(first.imports, "libfour.so", library("four", "base"))).toBe(two);
    expect(first.table.length).toBe(end);
    expect(symbol(first.imports, "call_four", two)).toBe(pointer);
    second.linker.synchronize();
    expect(second.table.get(pointer)()).toBe(1);
  });

  test("Permanent library should not be removed", () => {
    const { imports } = open([program(library("one", "base"))]);
    imports.start(1, 0);
    const handle = dlopen(imports, "libtwo.so", library("two", "one"));
    imports.retain(handle, 1);
    expect(imports.release(handle)).toBe(1);
    expect(imports.unused()).toBe(0);
  });

  test("Fork should fail outside of the main function", () => {
    const { imports } = open([program(library("one", "base"))]);
    expect(imports.fork()).toBe(0);
    imports.start(1, 0);
    expect(imports.fork()).toBe(0);
  });
});
