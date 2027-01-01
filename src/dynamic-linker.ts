import { LAZY_FUNCTIONS, TABLE_FUNCTION_PARAMETERS } from "./lazy-functions.js";
import { readLEB128 } from "./utils.js";

// The program that has the C library. It is loaded first and starts the linker.
export const INTERPRETER = "/usr/lib/ld-jswasi.so";
export const LIBRARY_PATHS = ["/lib", "/usr/lib", "/usr/local/lib"];

// The addresses and links are undefined until the process loads the library
export type Library = {
  name: string;
  module: WebAssembly.Module;
  memoryBase?: number;
  tableBase?: number;
  // A number for each import, so other threads do not search the symbols: the
  // address for imports of addresses, or the index of the library or a `link`
  links?: Int32Array;
  // Position in the list of libraries. A new library can get the one of a closed
  // library, but not its serial number. Undefined if `dlopen` did not open it.
  id?: number;
  serial?: number;
};

const enum link {
  INTERPRETER = -1,
  // The function of wasi_posix that replaces one of wasi-libc
  REPLACED = -2,
  MISSING = -3,
}

type LibraryInfo = {
  memorySize: number;
  memoryAlignment: number;
  tableSize: number;
  tableAlignment: number;
  needed: string[];
};

type LoadedLibrary = Library & {
  info: LibraryInfo;
  // Undefined until there is an instance
  exports?: WebAssembly.Exports;
  // This thread did not need it until now, see `loadLater`
  isWaiting?: boolean;
  symbols?: Symbols;
  // Libraries that it uses, only for the thread that opens it
  dependencies: Set<LoadedLibrary>;
};

// `position` is that of a function in the function table of the library
type LibrarySymbol = { library: LoadedLibrary; name: string; position?: number };
type Symbols = Map<string, LibrarySymbol>;

// Numbers that all threads use: how often the libraries have changed, the first
// record of a library, a lock for both, and the last serial number
const enum state {
  CHANGES,
  FIRST,
  LOCK,
  SERIAL,
  SIZE,
}

// A library that was opened by `dlopen`: the address of the next record, the file,
// the name, where the library is, and who needs it
const enum record {
  NEXT,
  DATA,
  DATA_SIZE,
  NAME,
  MEMORY_BASE,
  MEMORY_SIZE,
  TABLE_BASE,
  TABLE_SIZE,
  LINKS,
  LINKS_COUNT,
  ID,
  SERIAL,
  // Number of calls of `dlopen` without `dlclose`
  USERS,
  // Can not be closed
  IS_PERMANENT,
  // A bit for each library that this one needs
  DEPENDENCIES,
  SIZE = DEPENDENCIES + 8,
}

// See `tls` in dl.c of wasi_posix
const MAX_LIBRARIES = 256;

// The saved stack of a process that forks, see `__dl_fork` in dl.c of wasi_posix
const enum fork {
  // Part of the buffer that Asyncify can use
  BUFFER,
  BUFFER_END,
  STACK_POINTER,
  // Arguments of the main function, or a function of wasi_posix_fork
  ARGUMENT_COUNT,
  ARGUMENTS,
  CHILD,
  CHILD_ARGUMENT,
  SIZE,
}

const enum forkState {
  IMPOSSIBLE,
  POSSIBLE,
  RETURNED,
}

const align = (value: number, alignment: number) =>
  Math.ceil(value / alignment) * alignment;

// Undefined if the module is a normal program.
// https://github.com/WebAssembly/tool-conventions/blob/main/DynamicLinking.md
export function getLibraryInfo(module: WebAssembly.Module): LibraryInfo | undefined {
  const [section] = WebAssembly.Module.customSections(module, "dylink.0");
  if (section === undefined) return undefined;

  const MEMORY_INFO = 1;
  const NEEDED = 2;
  const bytes = new Uint8Array(section);
  let offset = 0;
  const readNumber = () => {
    const { value, bytesRead } = readLEB128(bytes, offset);
    offset += bytesRead;
    return value;
  };

  const info: LibraryInfo = {
    memorySize: 0,
    memoryAlignment: 1,
    tableSize: 0,
    tableAlignment: 1,
    needed: [],
  };
  while (offset < bytes.length) {
    const type = bytes[offset++];
    const size = readNumber();
    const end = offset + size;
    if (type === MEMORY_INFO) {
      info.memorySize = readNumber();
      info.memoryAlignment = 2 ** readNumber();
      info.tableSize = readNumber();
      info.tableAlignment = 2 ** readNumber();
    } else if (type === NEEDED) {
      for (let count = readNumber(); count > 0; count--) {
        const length = readNumber();
        const name = new TextDecoder().decode(bytes.subarray(offset, offset + length));
        if (name !== INTERPRETER.split("/").pop()) info.needed.push(name);
        offset += length;
      }
    }
    offset = end;
  }
  return info;
}

// Positions of exported functions in the function table, see wasi-posix-dylink
function getFunctionPositions(module: WebAssembly.Module): number[] {
  const [section] = WebAssembly.Module.customSections(module, "jswasi.functions");
  if (section === undefined) throw Error("The module has no list of functions");

  const bytes = new Uint8Array(section);
  const count = readLEB128(bytes, 0);
  let offset = count.bytesRead;
  return Array.from({ length: count.value }, () => {
    const { value, bytesRead } = readLEB128(bytes, offset);
    offset += bytesRead;
    return value;
  });
}

// Connects the modules of a process. Each thread has its own instances and its
// own function table, but the modules have the same addresses in all of them.
export class DynamicLinker {
  // There are empty places after `dlclose`
  private libraries: (LoadedLibrary | undefined)[] = [];
  // Number of libraries that were not opened by `dlopen`, the program is the last
  private initialCount = 0;
  // Symbols of the program, its libraries and the interpreter, in this order, and
  // of libraries that were opened later. The first symbol with a name is used.
  // Undefined until this thread has to search for a symbol.
  private symbols: Symbols | undefined;
  private openedSymbols: Symbols | undefined;
  private state: Int32Array;
  // Value of `state.CHANGES` that this thread knows
  private changes = 0;
  private isSynchronizing = false;
  // The main thread is in a function that can fork
  private canFork = false;
  // Number of stack frames that are below it
  private outerFrames = 0;
  private isUnwinding = false;
  private isRewinding = false;
  private base: LoadedLibrary;
  private table: WebAssembly.Table;
  private message = "";
  // Instances of `lazyFunctions`, each one has a part of the table
  private lazyInstances: WebAssembly.Instance[] = [];
  // Libraries that `loadNow` loads
  private loadedNow: LoadedLibrary[] | undefined;

  constructor(
    private memory: WebAssembly.Memory,
    private interpreter: WebAssembly.Module,
    private initialLibraries: Library[],
    // Called when the libraries of the process change
    private onChange: (libraries: Library[]) => void,
    // See lazy-functions.ts. Without it, threads load all libraries at the start.
    private lazyFunctions?: WebAssembly.Module
  ) {}

  private get openedLibraries(): LoadedLibrary[] {
    return this.libraries
      .slice(this.initialCount)
      .filter((library) => library !== undefined)
      .sort((a, b) => a.serial - b.serial);
  }

  // Functions that the interpreter imports
  get imports(): WebAssembly.ModuleImports {
    return {
      start: (argc: number, argv: number) => this.start(argc, argv),
      find: (name: number) => {
        this.synchronize();
        return this.find(this.readString(name));
      },
      open: (data: number, size: number, name: number) =>
        this.open(data >>> 0, size >>> 0, name >>> 0),
      symbol: (handle: number, name: number, isFound: number) => {
        this.synchronize();
        const symbol = this.findInLibrary(this.readString(name), handle);
        this.words(isFound, 1)[0] = symbol ? 1 : 0;
        return symbol ? this.getAddress(symbol) : 0;
      },
      message: (buffer: number, size: number) =>
        this.writeString(this.message, buffer >>> 0, size),
      retain: (handle: number, isPermanent: number) => this.retain(handle, isPermanent),
      release: (handle: number) => this.release(handle),
      unused: () => this.findUnused(),
      close: (handle: number) => this.close(handle),
      owner: (address: number) => this.findOwner(address >>> 0),
      function_owner: (position: number) => this.findFunctionOwner(position),
      fork: () => this.prepareFork(),
      unwind: () => this.unwind(),
      continue: () => this.continueFork(),
    };
  }

  attach(instance: WebAssembly.Instance) {
    this.base = {
      name: INTERPRETER,
      module: this.interpreter,
      memoryBase: 0,
      tableBase: 0,
      info: undefined,
      dependencies: new Set(),
      exports: instance.exports,
    };
    this.table = instance.exports["__indirect_function_table"] as WebAssembly.Table;
    this.state = this.words(this.getBaseAddress("__dl_state"), state.SIZE);
  }

  private getBaseAddress(name: string): number {
    return (this.base.exports[name] as WebAssembly.Global).value;
  }

  // Load the libraries of the process in a new thread, before it runs
  startThread(stack: number, tls: number) {
    this.setGlobal(this.base, "__stack_pointer", stack);
    this.setGlobal(this.base, "__tls_base", tls);
    this.loadInitial();
    (this.base.exports["__dl_thread_start"] as Function)();
  }

  // Load the libraries in a copy of a process, which has the contents already
  startFork(tls: number) {
    this.setGlobal(this.base, "__tls_base", tls);
    // A thread that does not exist in the copy can have it
    this.state[state.LOCK] = 0;
    this.loadInitial();
  }

  private loadInitial() {
    const initial = this.initialLibraries.filter(({ serial }) => serial === undefined);
    this.initialCount = initial.length;
    for (const library of this.loadLater(initial)) this.initializeTls(library);
    this.synchronize();
  }

  // Most threads only use a small part of the libraries. Fill the table with
  // functions that load a library when the thread calls one of its functions.
  private loadLater(libraries: Library[]): LoadedLibrary[] {
    if (this.lazyFunctions === undefined || libraries.some(({ links }) => !links))
      return this.load(libraries);

    const { length } = this.table;
    const added = this.add(libraries);
    for (const library of added) {
      library.isWaiting = true;
      this.fillLazily(library.tableBase, library.tableBase + library.info.tableSize);
    }
    // Another thread can give this one a function of a library that is not known here
    const end = Math.max(...added.map(({ tableBase, info }) => tableBase + info.tableSize));
    const spare = end + LAZY_FUNCTIONS - this.table.length;
    if (spare > LAZY_FUNCTIONS / 2) this.table.grow(spare);
    this.fillLazily(Math.max(length, end), this.table.length);
    return added;
  }

  private fillLazily(start: number, end: number) {
    for (let position = start; position < end; ) {
      const index = Math.floor(position / LAZY_FUNCTIONS);
      const first = index * LAZY_FUNCTIONS;
      this.lazyInstances[index] ??= new WebAssembly.Instance(this.lazyFunctions, {
        env: {
          table: this.table,
          load: (offset: number) => this.loadFunction(first + offset),
        },
      });
      const count = Math.min(end, first + LAZY_FUNCTIONS) - position;
      const fill = this.lazyInstances[index].exports["fill"] as Function;
      fill(position, position - first, count);
      position += count;
    }
  }

  private loadFunction(position: number): number {
    const lazy = this.table.get(position);
    this.synchronize();
    const library = this.libraries.find(
      (library) =>
        library !== undefined &&
        position >= library.tableBase &&
        position < library.tableBase + library.info.tableSize
    );
    if (library?.isWaiting) this.loadNow(library);
    if (this.table.get(position) === lazy)
      throw Error(`There is no function at the position ${position}`);
    return position;
  }

  // Load a library and the ones that have functions which it calls
  private loadNow(library: LoadedLibrary) {
    const isFirst = this.loadedNow === undefined;
    this.loadedNow ??= [];
    library.isWaiting = false;
    this.loadedNow.push(library);
    this.instantiateLinked(library);
    if (!isFirst) return;

    const loaded = this.loadedNow;
    this.loadedNow = undefined;
    for (const library of loaded) this.initializeTls(library);
  }

  // Undefined while the library is loaded
  private getExports(library: LoadedLibrary): WebAssembly.Exports | undefined {
    if (library.isWaiting) this.loadNow(library);
    return library.exports;
  }

  // Load and remove libraries that other threads have opened and closed. A thread
  // can only know addresses in them after it waited for the other one.
  synchronize() {
    if (this.state === undefined || this.state[state.CHANGES] === this.changes) return;
    // Functions of the interpreter can call the kernel
    if (this.isSynchronizing) return;
    this.isSynchronizing = true;
    try {
      while (Atomics.load(this.state, state.CHANGES) !== this.changes) {
        // No functions of the interpreter here, they could wait for other threads
        const [removed, added] = this.withLock(() => {
          this.changes = this.state[state.CHANGES];
          const records = this.records;
          const serials = new Set(records.map((fields) => fields[record.SERIAL]));
          const removed = this.openedLibraries.filter(
            ({ serial }) => !serials.has(serial)
          );
          for (const library of removed) this.remove(library);
          const added = records
            .filter(
              (fields) =>
                this.libraries[fields[record.ID]]?.serial !== fields[record.SERIAL]
            )
            .map((fields) => this.loadLater([this.readRecord(fields)])[0]);
          return [removed, added];
        });
        for (const library of removed) this.freeTls(library);
        for (const library of added) this.initializeTls(library);
      }
    } finally {
      this.isSynchronizing = false;
    }
  }

  private withLock<T>(callback: () => T): T {
    const { state: words } = this;
    while (Atomics.compareExchange(words, state.LOCK, 0, 1) !== 0)
      Atomics.wait(words, state.LOCK, 1);
    try {
      return callback();
    } finally {
      Atomics.store(words, state.LOCK, 0);
      Atomics.notify(words, state.LOCK, 1);
    }
  }

  private start(argc: number, argv: number): number {
    this.initialCount = this.initialLibraries.length;
    this.initialize(this.load(this.allocate(this.initialLibraries)));
    return this.run(() => this.callMain(argc, argv));
  }

  private callMain(argc: number, argv: number): number {
    const program = this.libraries[this.initialCount - 1].exports;
    if (program["__main_argc_argv"])
      return (program["__main_argc_argv"] as Function)(argc, argv);
    const main = program["__main_void"] ?? program["__original_main"] ?? program["main"];
    if (!main) throw Error("The program has no main function");
    return (main as Function)(argc, argv);
  }

  // `fork` saves the WebAssembly stack in the memory, so the functions return to
  // this one. It copies the process, and both processes restore the stack.
  private run(callback: () => number): number {
    this.canFork = true;
    this.outerFrames = this.getStack().length;
    for (;;) {
      const result = callback();
      if (!this.isUnwinding) {
        this.canFork = false;
        return result;
      }
      this.callAsyncify("asyncify_stop_unwind");
      this.isUnwinding = false;
      (this.base.exports["__dl_copy_process"] as Function)();
      this.rewind();
    }
  }

  private callAsyncify(name: string, ...args: number[]) {
    for (const library of this.libraries)
      (library?.exports[name] as Function)?.(...args);
  }

  private getStack(): string[] {
    const { stackTraceLimit } = Error as any;
    (Error as any).stackTraceLimit = Infinity;
    const { stack } = new Error();
    (Error as any).stackTraceLimit = stackTraceLimit;
    return stack.trim().split("\n");
  }

  // All functions between `run` and `fork` have to be converted with Asyncify.
  // wasi-posix-cc gives them a name. Only Firefox limits the number of frames, then
  // this does not see the first ones.
  private prepareFork(): forkState {
    if (this.isRewinding) {
      this.callAsyncify("asyncify_stop_rewind");
      this.isRewinding = false;
      return forkState.RETURNED;
    }
    if (!this.canFork || this.isUnwinding) return forkState.IMPOSSIBLE;
    const stack = this.getStack();
    const frames = stack
      .slice(0, stack.length - this.outerFrames)
      .filter((frame) => frame.includes("wasm-function["));
    // The first one is `fork`
    return frames.slice(1).every((frame) => /\.fork\b/.test(frame))
      ? forkState.POSSIBLE
      : forkState.IMPOSSIBLE;
  }

  private unwind() {
    this.isUnwinding = true;
    this.callAsyncify("asyncify_start_unwind", this.getBaseAddress("__dl_fork"));
  }

  private rewind() {
    const address = this.getBaseAddress("__dl_fork");
    const stackPointer = this.words(address, fork.SIZE)[fork.STACK_POINTER];
    this.setGlobal(this.base, "__stack_pointer", stackPointer);
    this.isRewinding = true;
    this.callAsyncify("asyncify_start_rewind", address);
  }

  // Called in the child, or for a function that wasi_posix_fork starts
  private continueFork(): number {
    const fields = this.words(this.getBaseAddress("__dl_fork"), fork.SIZE);
    const child = fields[fork.CHILD];
    // Negative arguments are not possible for a pointer
    const argument = BigInt(fields[fork.CHILD_ARGUMENT] >>> 0);
    const [argc, argv] = [fields[fork.ARGUMENT_COUNT], fields[fork.ARGUMENTS]];
    if (fields[fork.BUFFER] !== 0) this.rewind();
    return this.run(() => {
      if (child === 0) return this.callMain(argc, argv);
      const args = Array(TABLE_FUNCTION_PARAMETERS).fill(0n);
      args[0] = argument;
      this.table.get(child)(...args);
      return 0;
    });
  }

  private find(name: string): number {
    return this.libraries.findIndex((library) => library?.name === name) + 1;
  }

  private open(data: number, size: number, namePointer: number): number {
    let library: Library | undefined;
    let loaded: LoadedLibrary[];
    try {
      const module = this.compile(data, size);
      const info = getLibraryInfo(module);
      if (info === undefined) throw Error("not a shared library");
      this.synchronize();
      const missing = info.needed.find((name) => this.find(name) === 0);
      if (missing !== undefined) {
        this.message = missing;
        return -1;
      }

      let id = this.initialCount;
      while (this.libraries[id] !== undefined) id++;
      [library] = this.allocate([
        {
          name: this.readString(namePointer),
          module,
          id,
          serial: ++this.state[state.SERIAL],
        },
      ]);
      loaded = this.load([library]);
      for (const name of info.needed)
        loaded[0].dependencies.add(this.libraries[this.find(name) - 1]);
      this.addRecord(loaded[0], data, size);
    } catch (error) {
      if (library !== undefined) this.freeMemory(library.memoryBase);
      this.message = `${(error as Error).message ?? error}`;
      return 0;
    }
    this.initialize(loaded);
    return loaded[0].id + 1;
  }

  // The functions for handles are only called by one thread at a time

  private getRecord(handle: number): Int32Array | undefined {
    this.synchronize();
    const library = this.libraries[handle - 1];
    return this.records.find((fields) => fields[record.SERIAL] === library?.serial);
  }

  private retain(handle: number, isPermanent: number) {
    const fields = this.getRecord(handle);
    if (fields === undefined) return;
    fields[record.USERS]++;
    if (isPermanent) fields[record.IS_PERMANENT] = 1;
  }

  private release(handle: number): number {
    const fields = this.getRecord(handle);
    if (fields === undefined) return this.libraries[handle - 1] === undefined ? 0 : 1;
    if (fields[record.USERS] === 0) return 0;
    fields[record.USERS]--;
    return 1;
  }

  // Handle of a library that nobody needs. Libraries come before the ones that they
  // need.
  private findUnused(): number {
    this.synchronize();
    const { records } = this;
    const used = new Set(
      records.filter((fields) => fields[record.USERS] || fields[record.IS_PERMANENT])
    );
    for (const user of used)
      for (const fields of records) {
        const id = fields[record.ID];
        if (user[record.DEPENDENCIES + (id >> 5)] & (1 << (id & 31))) used.add(fields);
      }
    const unused = records.filter((fields) => !used.has(fields)).pop();
    return unused === undefined ? 0 : unused[record.ID] + 1;
  }

  // Other threads remove their instances in `synchronize`
  private close(handle: number) {
    const fields = this.getRecord(handle);
    const library = this.libraries[handle - 1];
    this.withLock(() => {
      const previous = this.records.find(
        ({ [record.NEXT]: next }) => next === fields.byteOffset
      );
      if (previous === undefined) this.state[state.FIRST] = fields[record.NEXT];
      else previous[record.NEXT] = fields[record.NEXT];
      this.changes = Atomics.add(this.state, state.CHANGES, 1) + 1;
    });
    this.remove(library);
    this.freeTls(library);
    this.freeMemory(fields[record.MEMORY_BASE]);
    this.freeMemory(fields[record.DATA]);
    // The record is in the same block
    this.freeMemory(fields[record.LINKS]);
    this.reportLibraries();
  }

  // Remove the instance of this thread
  private remove({ id, tableBase, info }: LoadedLibrary) {
    const end = Math.min(tableBase + info.tableSize, this.table.length);
    if (this.lazyFunctions) this.fillLazily(tableBase, end);
    else for (let i = tableBase; i < end; i++) this.table.set(i, null);
    this.libraries[id] = undefined;
    this.openedSymbols = undefined;
  }

  // Handle of a library that `dlopen` opened and that has the address, or 0
  private findOwner(address: number): number {
    return this.findInRecords(address, record.MEMORY_BASE, record.MEMORY_SIZE);
  }

  private findFunctionOwner(position: number): number {
    return this.findInRecords(position, record.TABLE_BASE, record.TABLE_SIZE);
  }

  private findInRecords(value: number, start: record, size: record): number {
    return this.withLock(() => {
      const fields = this.records.find((fields) => {
        const offset = value - (fields[start] >>> 0);
        return offset >= 0 && offset < fields[size];
      });
      return fields === undefined ? 0 : fields[record.ID] + 1;
    });
  }

  private compile(data: number, size: number): WebAssembly.Module {
    // Browsers do not compile shared memory
    return new WebAssembly.Module(this.bytes(data, size).slice());
  }

  private allocate(libraries: Library[]): Library[] {
    let tableEnd = this.table.length;
    return libraries.map((library) => {
      const info = getLibraryInfo(library.module);
      const tableBase =
        this.findFreeTable(info) ?? align(tableEnd, info.tableAlignment);
      tableEnd = Math.max(tableEnd, tableBase + info.tableSize);
      const memoryBase = this.allocateMemory(info.memorySize, info.memoryAlignment);
      return { ...library, memoryBase, tableBase };
    });
  }

  // Positions of closed libraries
  private findFreeTable(info: LibraryInfo): number | undefined {
    const program = this.libraries[this.initialCount - 1];
    if (program === undefined) return undefined;
    const ranges = [program, ...this.openedLibraries]
      .map((library) => ({
        start: library.tableBase,
        end: library.tableBase + library.info.tableSize,
      }))
      .sort((a, b) => a.start - b.start);
    for (const [index, { end }] of ranges.entries()) {
      const start = align(end, info.tableAlignment);
      const next = ranges[index + 1]?.start ?? Infinity;
      if (start + info.tableSize <= next) return start;
    }
    return undefined;
  }

  private bytes(address: number, length: number): Uint8Array {
    // A browser can be late to show that a different thread has grown the memory
    if (address + length > this.memory.buffer.byteLength) this.memory.grow(0);
    return new Uint8Array(this.memory.buffer, address, length);
  }

  private freeMemory(address: number) {
    const { exports } = this.base;
    ((exports["__wrap_free"] ?? exports["free"]) as Function)(address);
  }

  private allocateMemory(size: number, alignment: number): number {
    const { exports } = this.base;
    const allocate = (exports["__wrap_aligned_alloc"] ??
      exports["aligned_alloc"]) as Function;
    const alignedTo = Math.max(16, alignment);
    const length = align(Math.max(size, 1), alignedTo);
    const address = allocate(alignedTo, length) >>> 0;
    if (address === 0) throw Error("out of memory");
    this.bytes(address, length).fill(0);
    return address;
  }

  // Add libraries to the list and make the table large enough
  private add(libraries: Library[]): LoadedLibrary[] {
    const loaded = libraries.map<LoadedLibrary>((library) => ({
      ...library,
      info: getLibraryInfo(library.module),
      dependencies: new Set(),
    }));
    const tableEnd = Math.max(
      ...loaded.map(({ tableBase, info }) => tableBase + info.tableSize)
    );
    // One time, because it is slow when many modules use the table
    if (tableEnd > this.table.length) this.table.grow(tableEnd - this.table.length);

    for (const [index, library] of loaded.entries()) {
      library.id ??= index;
      if (library.id >= MAX_LIBRARIES) throw Error("too many libraries");
      this.libraries[library.id] = library;
    }
    return loaded;
  }

  // Make instances of libraries and connect them
  private load(libraries: Library[]): LoadedLibrary[] {
    const loaded = this.add(libraries);
    try {
      const connect = loaded.map((library) =>
        library.links ? this.instantiateLinked(library) : this.instantiate(library)
      );
      for (const connectLibrary of connect) connectLibrary?.();
    } catch (error) {
      for (const library of loaded) this.remove(library);
      throw error;
    }
    return loaded;
  }

  private prepareSymbols() {
    if (this.symbols === undefined) {
      const libraries = this.libraries.slice(0, this.initialCount);
      this.symbols = new Map();
      this.addSymbols(this.symbols, libraries[libraries.length - 1]);
      for (const library of libraries.slice(0, -1)) this.addSymbols(this.symbols, library);
      this.addSymbols(this.symbols, this.base);
    }
    if (this.openedSymbols === undefined) {
      this.openedSymbols = new Map();
      for (const library of this.openedLibraries)
        for (const [name, symbol] of this.getSymbols(library))
          if (!this.openedSymbols.has(name)) this.openedSymbols.set(name, symbol);
    }
  }

  private getSymbols(library: LoadedLibrary): Symbols {
    if (library.symbols === undefined) {
      library.symbols = new Map();
      this.addSymbols(library.symbols, library);
    }
    return library.symbols;
  }

  private addSymbols(symbols: Symbols, library: LoadedLibrary) {
    const positions = getFunctionPositions(library.module);
    let index = 0;
    for (const { name, kind } of WebAssembly.Module.exports(library.module)) {
      const position = kind === "function" ? positions[index++] : undefined;
      // Each library has its own functions of the linker
      if (/^(__wasm_(call|apply|init)|__tls_|asyncify_)/.test(name)) continue;
      const symbol = { library, name, position };
      // Functions of wasi-libc that wasi_posix replaces
      if (library === this.base && name.startsWith("__wrap_")) {
        const replaced = symbols.get(name.slice("__wrap_".length));
        if (replaced === undefined || replaced.library === this.base)
          symbols.set(name.slice("__wrap_".length), symbol);
      }
      if (!symbols.has(name)) symbols.set(name, symbol);
    }
  }

  private getEnvironment({ memoryBase, tableBase }: Library): WebAssembly.ModuleImports {
    const constant = (value: number) =>
      new WebAssembly.Global({ value: "i32", mutable: false }, value);
    return {
      memory: this.memory,
      __indirect_function_table: this.table,
      __stack_pointer: this.base.exports["__stack_pointer"],
      __memory_base: constant(memoryBase),
      __table_base: constant(tableBase),
    };
  }

  // Returns a function that sets imported addresses, to call it when all
  // libraries have instances
  private instantiate(library: LoadedLibrary): () => void {
    this.openedSymbols = undefined;
    const env = this.getEnvironment(library);
    const imports: Record<string, WebAssembly.ModuleImports> = {
      env,
      "GOT.mem": {},
      "GOT.func": {},
    };
    const list = WebAssembly.Module.imports(library.module);
    library.links = new Int32Array(list.length);
    list.forEach(({ module: group, name, kind }, index) => {
      if (group !== "env") {
        imports[group][name] = new WebAssembly.Global({ value: "i32", mutable: true }, 0);
      } else if (!(name in env)) {
        const symbol = this.useSymbol(name, library);
        library.links[index] = this.getLink(name, symbol);
        env[name] =
          (symbol && this.getExports(symbol.library)?.[symbol.name]) ??
          (kind === "function" ? this.getLateFunction(name, library) : undefined);
      }
    });
    library.exports = new WebAssembly.Instance(library.module, imports).exports;

    return () =>
      list.forEach(({ module: group, name }, index) => {
        if (group === "env") return;
        const symbol = this.useSymbol(name, library);
        if (symbol === undefined) return;
        library.links[index] = this.getAddress(symbol);
        (imports[group][name] as WebAssembly.Global).value = library.links[index];
      });
  }

  private useSymbol(name: string, library: LoadedLibrary): LibrarySymbol | undefined {
    const symbol = this.findSymbol(name, library);
    if (symbol !== undefined) library.dependencies.add(symbol.library);
    return symbol;
  }

  private getLink(name: string, symbol: LibrarySymbol | undefined): number {
    if (symbol === undefined) return link.MISSING;
    if (symbol.library !== this.base) return symbol.library.id;
    return symbol.name === name ? link.INTERPRETER : link.REPLACED;
  }

  // Make an instance with the links that a different thread has found. The engine
  // reads the imports in their order, so a list of their names is not necessary.
  private instantiateLinked(library: LoadedLibrary): undefined {
    const env = this.getEnvironment(library);
    let index = 0;
    const getImport = (name: string) => {
      const value = library.links[index++];
      if (name in env) return env[name];
      if (value === link.INTERPRETER) return this.base.exports[name];
      if (value === link.REPLACED) return this.base.exports[`__wrap_${name}`];
      const provider = this.libraries[value];
      return (
        (provider && this.getExports(provider)?.[name]) ??
        this.getLateFunction(name, library)
      );
    };
    const getAddress = () =>
      new WebAssembly.Global({ value: "i32", mutable: true }, library.links[index++]);
    const functions = new Proxy({}, { get: (_, name) => getImport(name as string) });
    const addresses = new Proxy({}, { get: getAddress });
    library.exports = new WebAssembly.Instance(library.module, {
      env: functions,
      "GOT.mem": addresses,
      "GOT.func": addresses,
    }).exports;
    return undefined;
  }

  // The function can be in a library that is loaded later
  private getLateFunction(name: string, library: LoadedLibrary): Function {
    let found: Function | undefined;
    return (...args: any[]) => {
      if (found === undefined) {
        const symbol = this.findSymbol(name, library);
        if (symbol === undefined) throw Error(`undefined symbol: ${name}`);
        this.keepForLibrary(library, symbol.library);
        found = this.getExports(symbol.library)[symbol.name] as Function;
      }
      return found(...args);
    };
  }

  // The library uses a symbol of one that is possibly not in its list
  private keepForLibrary(library: LoadedLibrary, used: LoadedLibrary) {
    if (used.serial === undefined || used === library) return;
    this.withLock(() => {
      const { records } = this;
      const find = ({ serial }: LoadedLibrary) =>
        records.find((fields) => fields[record.SERIAL] === serial);
      const user = find(library);
      if (user === undefined) find(used)[record.IS_PERMANENT] = 1;
      else user[record.DEPENDENCIES + (used.id >> 5)] |= 1 << (used.id & 31);
    });
  }

  // For the first thread that loads the libraries
  private initialize(libraries: LoadedLibrary[]) {
    for (const { exports } of libraries)
      (exports["__wasm_apply_data_relocs"] as Function)?.();
    for (const library of libraries) this.initializeTls(library);
    this.reportLibraries();
    for (const { exports } of libraries)
      (exports["__wasm_call_ctors"] as Function)?.();
  }

  // For new threads and copies of this process
  private reportLibraries() {
    const initial = this.libraries.slice(0, this.initialCount);
    this.onChange(
      [...initial, ...this.openedLibraries].map(
        ({ name, module, memoryBase, tableBase, links, serial }) => ({
          name,
          module,
          memoryBase,
          tableBase,
          links,
          serial,
        })
      )
    );
  }

  // Address and serial number of the thread-local variables, see `tls` in dl.c
  private getTls({ id }: LoadedLibrary): Int32Array {
    const address = (this.base.exports["__dl_tls"] as Function)() >>> 0;
    return this.words(address + 8 * id, 2);
  }

  private freeTls(library: LoadedLibrary) {
    const tls = this.getTls(library);
    if (tls[0] === 0 || tls[1] !== library.serial) return;
    this.freeMemory(tls[0]);
    tls.fill(0);
  }

  private initializeTls(library: LoadedLibrary) {
    const { exports } = library;
    if (library.isWaiting) return;
    const size = (exports["__tls_size"] as WebAssembly.Global)?.value;
    if (!size) return;

    const serial = library.serial ?? 0;
    const tls = this.getTls(library);
    // In a copy of a process
    if (tls[0] !== 0 && tls[1] === serial) {
      this.setGlobal(library, "__tls_base", tls[0]);
      return;
    }
    const alignment = (exports["__tls_align"] as WebAssembly.Global).value;
    tls[0] = this.allocateMemory(size, alignment);
    tls[1] = serial;
    (exports["__wasm_init_tls"] as Function)(tls[0]);
  }

  // A symbol that the library uses
  private findSymbol(name: string, library?: LoadedLibrary): LibrarySymbol | undefined {
    this.prepareSymbols();
    return (
      this.symbols.get(name) ??
      library?.symbols?.get(name) ??
      this.openedSymbols.get(name)
    );
  }

  // A symbol of a library or of one that it needs, or of all without a handle
  private findInLibrary(name: string, handle: number): LibrarySymbol | undefined {
    const first = this.libraries[handle - 1];
    if (first === undefined) return handle > 0 ? undefined : this.findSymbol(name);

    const libraries = new Set([first]);
    for (const library of libraries) {
      const symbol = this.getSymbols(library).get(name);
      if (symbol !== undefined) return symbol;
      for (const needed of library.info.needed)
        libraries.add(this.libraries[this.find(needed) - 1]);
    }
    this.prepareSymbols();
    const symbol = this.symbols.get(name);
    return symbol?.library === this.base ? symbol : undefined;
  }

  private getAddress({ library, name, position }: LibrarySymbol): number {
    if (position !== undefined) return library.tableBase + position;
    return library.memoryBase + (this.getExports(library)[name] as WebAssembly.Global).value;
  }

  private setGlobal({ exports }: LoadedLibrary, name: string, value: number) {
    (exports[name] as WebAssembly.Global).value = value;
  }

  private words(address: number, length: number): Int32Array {
    const { buffer, byteOffset } = this.bytes(address >>> 0, 4 * length);
    return new Int32Array(buffer, byteOffset, length);
  }

  // Libraries that are opened now
  private get records(): Int32Array[] {
    const records: Int32Array[] = [];
    for (let next = this.state[state.FIRST]; next !== 0; ) {
      const fields = this.words(next, record.SIZE);
      records.push(fields);
      next = fields[record.NEXT];
    }
    return records;
  }

  private readRecord(fields: Int32Array): Library {
    const serial = fields[record.SERIAL];
    const known = this.initialLibraries.find((library) => library.serial === serial);
    return {
      name: this.readString(fields[record.NAME]),
      module:
        known?.module ??
        this.compile(fields[record.DATA] >>> 0, fields[record.DATA_SIZE]),
      memoryBase: fields[record.MEMORY_BASE] >>> 0,
      tableBase: fields[record.TABLE_BASE],
      links: this.words(fields[record.LINKS], fields[record.LINKS_COUNT]).slice(),
      id: fields[record.ID],
      serial,
    };
  }

  private addRecord(library: LoadedLibrary, data: number, size: number) {
    const name = new TextEncoder().encode(library.name);
    const linksSize = 4 * library.links.length;
    const linksAddress = this.allocateMemory(
      linksSize + 4 * record.SIZE + name.length + 1,
      4
    );
    this.words(linksAddress, library.links.length).set(library.links);
    const address = linksAddress + linksSize;
    const nameAddress = address + 4 * record.SIZE;
    this.bytes(nameAddress, name.length).set(name);
    const fields = this.words(address, record.SIZE);
    fields[record.DATA] = data;
    fields[record.DATA_SIZE] = size;
    fields[record.NAME] = nameAddress;
    fields[record.MEMORY_BASE] = library.memoryBase;
    fields[record.MEMORY_SIZE] = library.info.memorySize;
    fields[record.TABLE_BASE] = library.tableBase;
    fields[record.TABLE_SIZE] = library.info.tableSize;
    fields[record.LINKS] = linksAddress;
    fields[record.LINKS_COUNT] = library.links.length;
    fields[record.ID] = library.id;
    fields[record.SERIAL] = library.serial;

    this.withLock(() => {
      const last = this.records.pop();
      if (last === undefined) this.state[state.FIRST] = address;
      else last[record.NEXT] = address;
      this.changes = Atomics.add(this.state, state.CHANGES, 1) + 1;
    });
    for (const dependency of library.dependencies)
      this.keepForLibrary(library, dependency);
    library.dependencies.clear();
  }

  private readString(address: number): string {
    const start = address >>> 0;
    let end = start;
    while (this.bytes(end, 1)[0] !== 0) end++;
    return new TextDecoder().decode(this.bytes(start, end - start).slice());
  }

  private writeString(text: string, address: number, size: number) {
    const bytes = new TextEncoder().encode(text).subarray(0, size - 1);
    this.bytes(address, bytes.length + 1).set([...bytes, 0]);
  }
}
