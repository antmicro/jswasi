import { describe, test, expect, beforeEach } from "@jest/globals";
import { TopLevelFs } from "../../src/filesystem/top-level-fs";
import { VirtualFilesystem } from "../../src/filesystem/virtual-filesystem/virtual-filesystem";
import * as constants from "../../src/constants";

const { WASI_O_DIRECTORY, WASI_LOOKUPFLAGS_SYMLINK_FOLLOW: FOLLOW } = constants;

describe("Test symlinks to directories", () => {
  let tfs: TopLevelFs;
  const open = async (path: string, dirflags: number = FOLLOW) =>
    (await tfs.open(path, dirflags, WASI_O_DIRECTORY)).err;

  beforeEach(async () => {
    tfs = new TopLevelFs();
    await tfs.addMountFs("/", new VirtualFilesystem());
    for (const path of ["/usr", "/usr/bin"]) await tfs.createDir(path);
    const links = { relative: "usr/bin", absolute: "/usr", twice: "relative", file: "data" };
    for (const [name, target] of Object.entries(links)) await tfs.addSymlink(target, `/${name}`);
    await tfs.open("/data", 0, constants.WASI_O_CREAT);
  });

  test("Symlink to a directory should open as a directory", async () => {
    for (const path of ["/relative", "/absolute", "/absolute/bin", "/twice"])
      expect(await open(path)).toBe(constants.WASI_ESUCCESS);
  });

  test("Other symlinks should not open as a directory", async () => {
    expect(await open("/file")).toBe(constants.WASI_ENOTDIR);
    expect(await open("/relative", 0)).toBe(constants.WASI_ENOTDIR);
  });
});
