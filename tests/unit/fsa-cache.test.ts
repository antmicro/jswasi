import { jest, describe, test, expect, beforeEach } from "@jest/globals";
import { FsaFilesystem } from "../../src/filesystem/fsa-filesystem/fsa-filesystem";
import { FsaFile } from "../../src/filesystem/fsa-filesystem/fsa-file";
import * as utils from "../../src/filesystem/fsa-filesystem/utils";
import * as metadata from "../../src/filesystem/fsa-filesystem/metadata";
import { TopLevelFs } from "../../src/filesystem/top-level-fs";
import { Descriptor } from "../../src/filesystem/filesystem";
import * as constants from "../../src/constants";
import { MockDirectory, MockFile } from "./mock-fsa";

jest.mock("../../src/filesystem/fsa-filesystem/metadata");

const { WASI_ESUCCESS, WASI_O_CREAT, WASI_O_TRUNC } = constants;
const encode = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
const decode = (data: ArrayBuffer | Uint8Array) => new TextDecoder().decode(data);

describe("Test contents of files", () => {
  let disk: MockFile;
  let file: FsaFile;

  beforeEach(() => {
    disk = new MockFile();
    disk.data = new Uint8Array(200000).map((_, i) => i % 251);
    file = new FsaFile("/file", async () => disk as any);
  });

  test("Random operations should give the same result as on an array", async () => {
    let expected = disk.data.slice();
    let seed = 1;
    const random = (max: number) => (seed = (seed * 48271) % 0x7fffffff) % max;
    for (let i = 0; i < 400; i++) {
      const position = random(300000);
      const operation = random(10);
      if (operation < 4) {
        const data = new Uint8Array(random(3) ? random(300) : random(150000)).fill(random(256));
        await file.write(data.buffer, position);
        if (data.length > 0 && position + data.length > expected.length) {
          const longer = new Uint8Array(position + data.length);
          longer.set(expected);
          expected = longer;
        }
        expected.set(data, position);
      } else if (operation < 5) {
        await file.truncate(position);
        const result = new Uint8Array(position);
        result.set(expected.subarray(0, position));
        expected = result;
      } else if (operation < 6) {
        await file.flush();
        expect(Buffer.compare(disk.data, expected)).toBe(0);
      } else {
        const len = random(2) ? random(5000) : random(200000);
        const data = new Uint8Array(await file.read(position, len));
        expect(Buffer.compare(data, expected.subarray(position, position + len))).toBe(0);
      }
      expect(file.size).toBe(expected.length);
    }
  });

  test("Changes should be saved if the file stays open", async () => {
    jest.useFakeTimers();
    try {
      await file.write(encode("new"), 0);
      expect(decode(disk.data.subarray(0, 3))).not.toBe("new");
      jest.advanceTimersByTime(2000);
      // Wait for the save that the timer started
      await file.load();
      expect(decode(disk.data.subarray(0, 3))).toBe("new");
    } finally {
      jest.useRealTimers();
    }
  });

  test("Small writes should be stored together", async () => {
    await Promise.all([1, 2, 3].map((n) => file.write(encode(`${n}`))));
    expect(disk.writes).toBe(0);
    await file.flush();
    await file.flush();
    expect(disk.writes).toBe(1);
    expect(decode(disk.data.subarray(200000))).toBe("123");
  });

  test("Deleted file should still have its contents", async () => {
    await file.write(encode("abc"), 0);
    await file.detach();
    disk.data = new Uint8Array(0);
    await file.write(encode("d"), 3);
    await file.flush();
    expect(decode(await file.read(0, 4))).toBe("abcd");
    expect((await file.read(199999, 4)).byteLength).toBe(1);
    expect(disk.writes).toBe(0);
  });
});

describe("Test filesystem with metadata", () => {
  let root: MockDirectory;
  let tfs: TopLevelFs;

  const mount = async () => {
    const fs = new FsaFilesystem();
    expect(await fs.initialize({ name: "test", keepMetadata: "true" })).toBe(WASI_ESUCCESS);
    tfs = new TopLevelFs();
    await tfs.addMountFs("/", fs);
  };
  const open = async (path: string, flags = 0): Promise<Descriptor> => {
    const { err, desc } = await tfs.open(path, constants.WASI_LOOKUPFLAGS_SYMLINK_FOLLOW, flags);
    expect(err).toBe(WASI_ESUCCESS);
    return desc;
  };
  const write = async (path: string, text: string) => {
    const desc = await open(path, WASI_O_CREAT | WASI_O_TRUNC);
    await desc.write(encode(text));
    await desc.close();
  };
  const read = async (path: string) => (await (await open(path)).read_str()).content;

  beforeEach(async () => {
    const stored = new Map<string, any>();
    root = new MockDirectory();
    jest.spyOn(utils, "getTopLevelHandle").mockImplementation(async () => root as any);
    jest.mocked(metadata.listStoredData).mockImplementation(async () => [...stored] as any);
    jest.mocked(metadata.updateStoredData).mockImplementation(async (changed, deleted) => {
      changed.forEach(([key, value]) => stored.set(key, value));
      deleted.forEach((key) => stored.delete(key));
    });
    await mount();
  });

  test("Existing files should be found without the browser", async () => {
    await tfs.createDir("/dir");
    await write("/dir/file", "text");
    await tfs.addSymlink("dir", "/link");
    const { searches } = root;
    const { filestat } = await (await open("/link/file")).getFilestat();
    expect(filestat).toMatchObject({ size: 4n, filetype: constants.WASI_FILETYPE_REGULAR_FILE });
    expect((await tfs.open("/dir/missing")).err).toBe(constants.WASI_ENOENT);
    expect((await tfs.open("/missing/file")).err).toBe(constants.WASI_ENOENT);
    expect((await tfs.open("/dir/file/x")).err).toBe(constants.WASI_ENOTDIR);
    const { dirents } = await (await open("/")).readdir(true);
    expect(dirents.map(({ name }) => name)).toEqual(["dir", "link"]);
    expect(root.searches).toBe(searches);
  });

  test("Data should exist after the filesystem is mounted again", async () => {
    await tfs.createDir("/dir");
    await write("/dir/file", "text");
    await tfs.addSymlink("dir/file", "/link");
    await write("/removed", "");
    await tfs.removeEntry("/removed", false);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await mount();
    expect(await read("/link")).toBe("text");
    expect((await tfs.open("/removed")).err).toBe(constants.WASI_ENOENT);
  });

  test("Descriptors of a file should see changes of each other", async () => {
    const first = await open("/file", WASI_O_CREAT);
    const second = await open("/file");
    await first.write(encode("hello"));
    expect(decode((await second.read(9)).buffer)).toBe("hello");
    await first.pwrite(encode("J"), 0n);
    expect(decode((await first.pread(9, 0n)).buffer)).toBe("Jello");
    expect((await second.getFilestat()).filestat.size).toBe(5n);
    expect((await second.seek(0n, constants.WASI_WHENCE_END)).offset).toBe(5n);
  });

  test("Appending should always write at the end", async () => {
    const flags = constants.WASI_FDFLAG_APPEND;
    const [a, b] = [
      (await tfs.open("/log", 0, WASI_O_CREAT, flags)).desc,
      (await tfs.open("/log", 0, 0, flags)).desc,
    ];
    for (const [desc, text] of [[a, "1"], [b, "2"], [a, "3"]] as [Descriptor, string][])
      await desc.write(encode(text));
    expect(await read("/log")).toBe("123");
  });

  test("Renamed file should replace the target", async () => {
    await write("/a", "new");
    await write("/b", "old contents");
    const [a, b] = [await open("/a"), await open("/b")];
    expect(await tfs.move(undefined, "/a", undefined, "/b")).toBe(WASI_ESUCCESS);
    expect(await read("/b")).toBe("new");
    expect((await tfs.open("/a")).err).toBe(constants.WASI_ENOENT);
    expect(decode((await b.read(99)).buffer)).toBe("old contents");
    await a.write(encode("NEW"));
    await a.close();
    expect(await read("/b")).toBe("NEW");
    expect([...root.files.keys()]).toEqual(["b"]);
  });

  test("Open file should not change the new file with its old name", async () => {
    await write("/log", "old");
    const old = await open("/log");
    expect(await tfs.move(undefined, "/log", undefined, "/log.1")).toBe(WASI_ESUCCESS);
    await write("/log", "new file");
    await old.seek(0n, constants.WASI_WHENCE_END);
    await old.write(encode("+"));
    await old.close();
    const size = async (path: string) => (await (await open(path)).getFilestat()).filestat.size;
    expect(await size("/log")).toBe(8n);
    expect(await size("/log.1")).toBe(4n);
    expect(await read("/log.1")).toBe("old+");
  });

  test("File should be copied if the browser can not move it", async () => {
    root.canMove = false;
    await write("/a", "contents");
    await (await open("/a")).setFilestatTimes(5n, 7n);
    const desc = await open("/a");
    expect(await tfs.move(undefined, "/a", undefined, "/b")).toBe(WASI_ESUCCESS);
    expect([...root.files.keys()]).toEqual(["b"]);
    expect(await read("/b")).toBe("contents");
    expect(decode((await desc.read(99)).buffer)).toBe("contents");
    expect((await (await open("/b")).getFilestat()).filestat.mtim).toBe(7n);
  });

  test("Deleted open file should not change the new file with its name", async () => {
    await write("/a", "old");
    const old = await open("/a");
    expect(await tfs.removeEntry("/a", false)).toBe(WASI_ESUCCESS);
    await write("/a", "new file");
    await old.setFilestatTimes(1n, 1n);
    await old.seek(0n, constants.WASI_WHENCE_END);
    await old.write(encode("+"));
    expect((await old.getFilestat()).filestat).toMatchObject({ size: 4n, nlink: 0n });
    await old.close();
    expect(await read("/a")).toBe("new file");
    const { filestat } = await (await open("/a")).getFilestat();
    expect(filestat.size).toBe(8n);
    expect(filestat.mtim).not.toBe(1n);
  });

  test("Removing should check the type and the contents", async () => {
    await tfs.createDir("/dir");
    await write("/dir/file", "text");
    const desc = await open("/dir/file");
    expect(await tfs.removeEntry("/dir", false)).toBe(constants.WASI_EISDIR);
    expect(await tfs.removeEntry("/dir", true)).toBe(constants.WASI_ENOTEMPTY);
    expect(await tfs.removeEntry("/dir/file", true)).toBe(constants.WASI_ENOTDIR);
    expect(await tfs.removeEntry("/dir/file", false)).toBe(WASI_ESUCCESS);
    expect(decode((await desc.read(9)).buffer)).toBe("text");
    expect(await tfs.removeEntry("/dir", true)).toBe(WASI_ESUCCESS);
    expect(await tfs.createDir("/dir")).toBe(WASI_ESUCCESS);
  });

  test("The root directory should always exist", async () => {
    for (const path of ["/", "/.", "/dir/.."])
      expect(await tfs.createDir(path)).toBe(constants.WASI_EEXIST);
  });
});
