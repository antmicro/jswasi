import { jest, describe, test, expect, beforeEach } from "@jest/globals";
import ProcessManager, { FdTable } from "../../src/process-manager";
import syscallCallback from "../../src/syscalls";
import { DriverManager } from "../../src/filesystem/virtual-filesystem/devices/driver-manager";
import { TopLevelFs } from "../../src/filesystem/top-level-fs";
import { VirtualFilesystem } from "../../src/filesystem/virtual-filesystem/virtual-filesystem";
import * as constants from "../../src/constants";

const EMPTY_MODULE = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0];
const CUSTOM_SECTION = [0, 2, 1, 0x61];

let manager: ProcessManager;
let tfs: TopLevelFs;
let compile: ReturnType<typeof jest.spyOn>;

const install = async (path: string, bytes: number[]) => {
  const { desc } = await tfs.open(path, 0, constants.WASI_O_CREAT | constants.WASI_O_TRUNC);
  await desc.write(Uint8Array.from(bytes).buffer);
  await desc.close();
};
const spawn = (path: string) =>
  manager.spawnProcess(null, null, path, new FdTable({}), [path], {}, false, "/");

beforeEach(async () => {
  (globalThis as any).Worker = class {
    postMessage() {}
    terminate() {}
  };
  tfs = new TopLevelFs();
  const vfs = new VirtualFilesystem();
  await vfs.initialize({});
  await tfs.addMountFs("/", vfs);
  await install("/program", EMPTY_MODULE);
  manager = new ProcessManager("process.js", tfs, new DriverManager());
  compile?.mockRestore();
  compile = jest.spyOn(WebAssembly, "compile");
});

describe("Test loading of programs", () => {
  test("Links to a program should use the same module", async () => {
    await tfs.addSymlink("/program", "/link");
    for (const path of ["/program", "/link", "/program"]) await spawn(path);
    expect(Object.keys(manager.processInfos)).toHaveLength(3);
    expect(compile).toHaveBeenCalledTimes(1);
  });

  test("Replaced program should be compiled again", async () => {
    await spawn("/program");
    await install("/program", [...EMPTY_MODULE, ...CUSTOM_SECTION]);
    await spawn("/program");
    expect(compile).toHaveBeenCalledTimes(2);
  });
});

describe("Test shared libraries", () => {
  const text = (value: string) => [value.length, ...Buffer.from(value)];
  // A module with only the list of needed libraries
  const library = (...needed: string[]) => {
    const names = needed.flatMap(text);
    const section = [...text("dylink.0"), 2, names.length + 1, needed.length, ...names];
    return [...EMPTY_MODULE, 0, section.length, ...section];
  };
  const messages: any[] = [];
  let parent: number;

  beforeEach(async () => {
    parent = (await spawn("/program")) as number;
    messages.length = 0;
    (globalThis as any).Worker.prototype.postMessage = (message: any) => {
      if (message[0] !== "clock") messages.push(message);
    };
    for (const directory of ["/usr", "/usr/lib", "/libraries"])
      await tfs.createDir(directory);
    await install("/program", library("libone.so", "ld-jswasi.so"));
    await install("/usr/lib/libone.so", library("libtwo.so"));
    await install("/libraries/libtwo.so", library());
  });

  const spawnLinked = (env: Record<string, string>) =>
    manager.spawnProcess(
      parent, null, "/program", new FdTable({}), ["/program"], env, false, "/"
    );

  test("Program should get the libraries in their order", async () => {
    await install("/usr/lib/ld-jswasi.so", EMPTY_MODULE);
    await spawnLinked({ LD_LIBRARY_PATH: "/nothing:/libraries" });
    const libraries = messages.find(([name]) => name === "start").pop();
    expect(libraries.map(({ name }: any) => name)).toEqual([
      "libtwo.so",
      "libone.so",
      "program",
    ]);
  });

  test("Missing libraries should be reported", async () => {
    const log = () =>
      new TextDecoder().decode((manager as any).log.read(1000));
    expect(await spawnLinked({})).toBe(constants.WASI_ENOENT);
    expect(log()).toMatch("/program: can not load shared library /usr/lib/ld-jswasi.so");
    await install("/usr/lib/ld-jswasi.so", EMPTY_MODULE);
    expect(await spawnLinked({})).toBe(constants.WASI_ENOENT);
    expect(log()).toMatch("/program: can not load shared library libtwo.so");
  });
});
