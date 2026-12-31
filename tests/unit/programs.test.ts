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
