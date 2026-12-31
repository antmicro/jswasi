import { describe, test, expect, beforeEach } from "@jest/globals";
import { TopLevelFs } from "../../src/filesystem/top-level-fs";
import { VirtualFilesystem } from "../../src/filesystem/virtual-filesystem/virtual-filesystem";
import { Descriptor } from "../../src/filesystem/filesystem";
import * as constants from "../../src/constants";

const { WASI_ESUCCESS, WASI_EEXIST, WASI_ENOENT, WASI_ENOTDIR, WASI_EPIPE } = constants;
const READ = constants.WASI_EXT_RIGHTS_STDIN;
const WRITE = constants.WASI_EXT_RIGHTS_STDOUT;

let tfs: TopLevelFs;

beforeEach(async () => {
  tfs = new TopLevelFs();
  const vfs = new VirtualFilesystem();
  await vfs.initialize({});
  await tfs.addMountFs("/", vfs);
});

describe("Test fifos outside of the device filesystem", () => {
  const PATH = "/tmp/fifo";
  const mkfifo = () => tfs.mknodat(undefined, PATH, -1, -1);
  const open = async (rights: bigint, oflags = 0) =>
    await tfs.open(PATH, constants.WASI_LOOKUPFLAGS_SYMLINK_FOLLOW, oflags, 0, rights, rights);
  const write = async (desc: Descriptor, text: string) =>
    (await desc.write(new TextEncoder().encode(text).buffer as ArrayBuffer)).err;
  const read = async (desc: Descriptor) =>
    new TextDecoder().decode((await desc.read(100)).buffer);

  beforeEach(async () => {
    await tfs.createDir("/tmp");
    expect(await mkfifo()).toBe(WASI_ESUCCESS);
  });

  test("Fifo should have an unknown type and be removable", async () => {
    const { desc } = await open(0n);
    expect((await desc.getFilestat()).filestat.filetype).toBe(constants.WASI_FILETYPE_UNKNOWN);
    expect(await mkfifo()).toBe(WASI_EEXIST);
    expect((await open(WRITE, constants.WASI_O_CREAT | constants.WASI_O_EXCL)).err).toBe(WASI_EEXIST);
    expect((await open(READ, constants.WASI_O_DIRECTORY)).err).toBe(WASI_ENOTDIR);
    expect(await tfs.removeEntry(PATH, false)).toBe(WASI_ESUCCESS);
    expect((await open(READ)).err).toBe(WASI_ENOENT);
  });

  test("Fifo should be usable many times", async () => {
    for (const text of ["first", "second"]) {
      const reader = (await open(READ)).desc;
      const pending = read(reader);
      const writer = (await open(WRITE, constants.WASI_O_CREAT | constants.WASI_O_TRUNC)).desc;
      expect(await write(writer, text)).toBe(WASI_ESUCCESS);
      expect(await pending).toBe(text);
      await writer.close();
      expect(await read(reader)).toBe("");
      await reader.close();
    }
  });

  test("Data should wait for a reader", async () => {
    const writer = (await open(WRITE)).desc;
    await write(writer, "abc");
    await writer.close();
    const reader = (await open(READ)).desc;
    expect(await read(reader)).toBe("abc");
    expect(await read(reader)).toBe("");
  });

  test("Writing after the last reader closes should fail", async () => {
    const writer = (await open(WRITE)).desc;
    await (await open(READ)).desc.close();
    expect(await write(writer, "abc")).toBe(WASI_EPIPE);
  });

  test("Descriptor for reading and writing should count as both", async () => {
    const both = (await open(READ | WRITE)).desc;
    const writer = (await open(WRITE)).desc;
    await write(writer, "abc");
    await writer.close();
    expect(await read(both)).toBe("abc");
    const pending = read(both);
    await write(both, "def");
    expect(await pending).toBe("def");
  });

  test("Non-blocking descriptors should not wait", async () => {
    const { WASI_EAGAIN, WASI_FDFLAG_NONBLOCK } = constants;
    const [reader, writer] = [(await open(READ)).desc, (await open(WRITE)).desc];
    await reader.setFdstatFlags(WASI_FDFLAG_NONBLOCK);
    await writer.setFdstatFlags(WASI_FDFLAG_NONBLOCK);
    expect((await reader.read(1)).err).toBe(WASI_EAGAIN);
    expect((await writer.write(new ArrayBuffer(60000))).written).toBe(60000n);
    expect((await writer.write(new ArrayBuffer(10000))).written).toBe(5536n);
    expect((await writer.write(new ArrayBuffer(1))).err).toBe(WASI_EAGAIN);
    const size = new Uint8Array(4);
    expect(await reader.ioctl(0x1b, size)).toBe(WASI_ESUCCESS);
    expect(new Uint32Array(size.buffer)[0]).toBe(65536);
  });

  test("Moved fifo should have no hidden readers or writers", async () => {
    expect(await tfs.move(undefined, PATH, undefined, "/tmp/moved")).toBe(WASI_ESUCCESS);
    expect(await tfs.move(undefined, "/tmp/moved", undefined, PATH)).toBe(WASI_ESUCCESS);
    const writer = (await open(WRITE)).desc;
    const reader = (await open(READ)).desc;
    await writer.close();
    expect(await read(reader)).toBe("");
  });

  test("Devices should not be created", async () => {
    expect(await tfs.mknodat(undefined, "/tmp/null", 0, -1)).toBe(constants.WASI_EINVAL);
  });
});
