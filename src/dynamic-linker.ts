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
  symbols?: Symbols;
};

// `position` is that of a function in the function table of the library
type LibrarySymbol = { library: LoadedLibrary; name: string; position?: number };
type Symbols = Map<string, LibrarySymbol>;

// Fields of a record of `dlopen`, which other threads read: addresses of the next
// record, the file and the name, and where the library is
const enum record {
  NEXT,
  DATA,
  DATA_SIZE,
  NAME,
  MEMORY_BASE,
  TABLE_BASE,
  LINKS,
  LINKS_COUNT,
  SIZE,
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
  private libraries: LoadedLibrary[] = [];
  // Number of libraries that were not opened by `dlopen`, the program is the last
  private initialCount = 0;
  // Symbols of the program, its libraries and the interpreter, in this order, and
  // of libraries that were opened later. The first symbol with a name is used.
  // Undefined until this thread has to search for a symbol.
  private symbols: Symbols | undefined;
  private openedSymbols: Symbols | undefined;
  // Number of libraries which have their symbols in these maps
  private searchedCount = 0;
  // Number of libraries that were opened by `dlopen`, and the first and the last
  // record of them
  private events: Int32Array;
  // What this thread has loaded of them
  private openedCount = 0;
  private lastRecord = 0;
  private base: LoadedLibrary;
  private table: WebAssembly.Table;
  private message = "";

  constructor(
    private memory: WebAssembly.Memory,
    private interpreter: WebAssembly.Module,
    private initialLibraries: Library[],
    // Called when the libraries of the process change
    private onChange: (libraries: Library[]) => void
  ) {}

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
        new DataView(this.memory.buffer).setInt32(isFound >>> 0, symbol ? 1 : 0, true);
        return symbol ? this.getAddress(symbol) : 0;
      },
      message: (buffer: number, size: number) =>
        this.writeString(this.message, buffer >>> 0, size),
    };
  }

  attach(instance: WebAssembly.Instance) {
    this.base = {
      name: INTERPRETER,
      module: this.interpreter,
      memoryBase: 0,
      tableBase: 0,
      info: undefined,
      exports: instance.exports,
    };
    this.table = instance.exports["__indirect_function_table"] as WebAssembly.Table;
    this.events = this.words(
      (instance.exports["__dl_events"] as WebAssembly.Global).value,
      3
    );
  }

  // Load the libraries of the process in a new thread, before it runs
  startThread(stack: number, tls: number) {
    this.setGlobal(this.base, "__stack_pointer", stack);
    this.setGlobal(this.base, "__tls_base", tls);
    this.loadInitial(true);
  }

  // Load the libraries in a copy of a process, which has the contents already
  startFork(tls: number) {
    this.setGlobal(this.base, "__tls_base", tls);
    this.loadInitial(false);
  }

  private loadInitial(isNew: boolean) {
    this.load(this.initialLibraries);
    for (const library of this.libraries) this.initializeTls(library, isNew);

    // The list can have less libraries than the memory has records
    const addresses = new Set(this.libraries.map(({ memoryBase }) => memoryBase));
    for (;;) {
      const next = this.nextRecord;
      if (next === 0 || !addresses.has(this.words(next)[record.MEMORY_BASE] >>> 0))
        break;
      this.lastRecord = next;
      this.openedCount++;
    }
    this.initialCount = this.libraries.length - this.openedCount;
  }

  // Load the libraries that other threads have opened. A thread can only know
  // addresses in them after it waited for the other one.
  synchronize() {
    if (this.events === undefined || this.events[0] === this.openedCount) return;
    const count = Atomics.load(this.events, 0);
    while (this.openedCount < count) {
      const next = this.nextRecord;
      const fields = this.words(next);
      const [library] = this.load([
        {
          name: this.readString(fields[record.NAME]),
          module: this.compile(
            fields[record.DATA] >>> 0,
            fields[record.DATA_SIZE] >>> 0
          ),
          memoryBase: fields[record.MEMORY_BASE] >>> 0,
          tableBase: fields[record.TABLE_BASE] >>> 0,
          links: this.words(fields[record.LINKS], fields[record.LINKS_COUNT]),
        },
      ]);
      this.lastRecord = next;
      this.openedCount++;
      this.initializeTls(library, true);
    }
  }

  private start(argc: number, argv: number): number {
    this.initialCount = this.initialLibraries.length;
    this.initialize(this.load(this.allocate(this.initialLibraries)));

    const program = this.libraries[this.libraries.length - 1].exports;
    if (program["__main_argc_argv"])
      return (program["__main_argc_argv"] as Function)(argc, argv);
    const main = program["__main_void"] ?? program["__original_main"] ?? program["main"];
    if (!main) throw Error("The program has no main function");
    return (main as Function)(argc, argv);
  }

  private find(name: string): number {
    return this.libraries.findIndex((library) => library.name === name) + 1;
  }

  private open(data: number, size: number, namePointer: number): number {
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

      const name = this.readString(namePointer);
      const libraries = this.load(this.allocate([{ name, module }]));
      this.addRecord(libraries[0], data, size);
      this.initialize(libraries);
      return this.libraries.length;
    } catch (error) {
      this.message = `${(error as Error).message ?? error}`;
      return 0;
    }
  }

  private compile(data: number, size: number): WebAssembly.Module {
    // Browsers do not compile shared memory
    return new WebAssembly.Module(
      new Uint8Array(this.memory.buffer, data, size).slice()
    );
  }

  private allocate(libraries: Library[]): Library[] {
    let tableEnd = this.table.length;
    return libraries.map((library) => {
      const info = getLibraryInfo(library.module);
      const tableBase = align(tableEnd, info.tableAlignment);
      tableEnd = tableBase + info.tableSize;
      const memoryBase = this.allocateMemory(info.memorySize, info.memoryAlignment);
      return { ...library, memoryBase, tableBase };
    });
  }

  private allocateMemory(size: number, alignment: number): number {
    const { exports } = this.base;
    const allocate = (exports["__wrap_aligned_alloc"] ??
      exports["aligned_alloc"]) as Function;
    const alignedTo = Math.max(16, alignment);
    const length = align(Math.max(size, 1), alignedTo);
    const address = allocate(alignedTo, length) >>> 0;
    if (address === 0) throw Error("out of memory");
    new Uint8Array(this.memory.buffer, address, length).fill(0);
    return address;
  }

  // Make instances of libraries and connect them
  private load(libraries: Library[]): LoadedLibrary[] {
    const loaded = libraries.map<LoadedLibrary>((library) => ({
      ...library,
      info: getLibraryInfo(library.module),
    }));
    const tableEnd = Math.max(
      ...loaded.map(({ tableBase, info }) => tableBase + info.tableSize)
    );
    // One time, because it is slow when many modules use the table
    if (tableEnd > this.table.length) this.table.grow(tableEnd - this.table.length);

    const first = this.libraries.length;
    this.libraries.push(...loaded);
    try {
      const connect = loaded.map((library) =>
        library.links ? this.instantiateLinked(library) : this.instantiate(library)
      );
      for (const connectLibrary of connect) connectLibrary?.();
    } catch (error) {
      this.libraries.length = first;
      this.symbols = undefined;
      throw error;
    }
    return loaded;
  }

  private prepareSymbols() {
    if (this.symbols === undefined) {
      const libraries = this.libraries.slice(0, this.initialCount);
      this.symbols = new Map();
      this.openedSymbols = new Map();
      this.searchedCount = this.initialCount;
      this.addSymbols(this.symbols, libraries[libraries.length - 1]);
      for (const library of libraries.slice(0, -1)) this.addSymbols(this.symbols, library);
      this.addSymbols(this.symbols, this.base);
    }
    for (; this.searchedCount < this.libraries.length; this.searchedCount++)
      for (const [name, symbol] of this.getSymbols(this.libraries[this.searchedCount]))
        if (!this.openedSymbols.has(name)) this.openedSymbols.set(name, symbol);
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
      if (/^__(wasm_(call|apply|init)|tls_)/.test(name)) continue;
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
    this.prepareSymbols();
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
        const symbol = this.findSymbol(name, library);
        library.links[index] = this.getLink(name, symbol);
        env[name] =
          symbol?.library.exports?.[symbol.name] ??
          (kind === "function" ? this.getLateFunction(name, library) : undefined);
      }
    });
    library.exports = new WebAssembly.Instance(library.module, imports).exports;

    return () =>
      list.forEach(({ module: group, name }, index) => {
        if (group === "env") return;
        const symbol = this.findSymbol(name, library);
        if (symbol === undefined) return;
        library.links[index] = this.getAddress(symbol);
        (imports[group][name] as WebAssembly.Global).value = library.links[index];
      });
  }

  private getLink(name: string, symbol: LibrarySymbol | undefined): number {
    if (symbol === undefined) return link.MISSING;
    if (symbol.library !== this.base) return this.libraries.indexOf(symbol.library);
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
      const exports = this.libraries[value]?.exports;
      if (value === link.INTERPRETER) return this.base.exports[name];
      if (value === link.REPLACED) return this.base.exports[`__wrap_${name}`];
      return exports?.[name] ?? this.getLateFunction(name, library);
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
        found = symbol.library.exports[symbol.name] as Function;
      }
      return found(...args);
    };
  }

  // For the first thread that loads the libraries
  private initialize(libraries: LoadedLibrary[]) {
    for (const { exports } of libraries)
      (exports["__wasm_apply_data_relocs"] as Function)?.();
    for (const library of libraries) this.initializeTls(library, true);
    this.onChange(
      this.libraries.map(({ name, module, memoryBase, tableBase, links }) => ({
        name,
        module,
        memoryBase,
        tableBase,
        links,
      }))
    );
    for (const { exports } of libraries)
      (exports["__wasm_call_ctors"] as Function)?.();
  }

  private initializeTls(library: LoadedLibrary, isNew: boolean) {
    const { exports } = library;
    const size = (exports["__tls_size"] as WebAssembly.Global)?.value;
    if (!size) return;

    const addresses = (this.base.exports["__dl_tls"] as Function)() >>> 2;
    const index = addresses + this.libraries.indexOf(library);
    const memory = () => new Uint32Array(this.memory.buffer);
    if (!isNew) {
      this.setGlobal(library, "__tls_base", memory()[index]);
      return;
    }
    const alignment = (exports["__tls_align"] as WebAssembly.Global).value;
    const address = this.allocateMemory(size, alignment);
    memory()[index] = address;
    (exports["__wasm_init_tls"] as Function)(address);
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
    if (first === undefined) return this.findSymbol(name);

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
    return library.memoryBase + (library.exports[name] as WebAssembly.Global).value;
  }

  private setGlobal({ exports }: LoadedLibrary, name: string, value: number) {
    (exports[name] as WebAssembly.Global).value = value;
  }

  // 0 if there is none
  private get nextRecord(): number {
    return this.openedCount === 0
      ? this.events[1]
      : this.words(this.lastRecord)[record.NEXT];
  }

  private words(address: number, length: number = record.SIZE): Int32Array {
    return new Int32Array(this.memory.buffer, address >>> 0, length);
  }

  private addRecord(library: Library, data: number, size: number) {
    const name = new TextEncoder().encode(library.name);
    const linksSize = 4 * library.links.length;
    const linksAddress = this.allocateMemory(
      linksSize + 4 * record.SIZE + name.length + 1,
      4
    );
    this.words(linksAddress, library.links.length).set(library.links);
    const address = linksAddress + linksSize;
    const nameAddress = address + 4 * record.SIZE;
    new Uint8Array(this.memory.buffer, nameAddress).set(name);
    const fields = this.words(address);
    fields[record.DATA] = data;
    fields[record.DATA_SIZE] = size;
    fields[record.NAME] = nameAddress;
    fields[record.MEMORY_BASE] = library.memoryBase;
    fields[record.TABLE_BASE] = library.tableBase;
    fields[record.LINKS] = linksAddress;
    fields[record.LINKS_COUNT] = library.links.length;

    const events = this.events;
    if (events[0] === 0) events[1] = address;
    else this.words(events[2])[record.NEXT] = address;
    events[2] = address;
    this.lastRecord = address;
    this.openedCount++;
    Atomics.add(events, 0, 1);
  }

  private readString(address: number): string {
    const bytes = new Uint8Array(this.memory.buffer);
    const start = address >>> 0;
    return new TextDecoder().decode(bytes.slice(start, bytes.indexOf(0, start)));
  }

  private writeString(text: string, address: number, size: number) {
    const bytes = new TextEncoder().encode(text).subarray(0, size - 1);
    new Uint8Array(this.memory.buffer).set([...bytes, 0], address);
  }
}
