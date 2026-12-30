import { describe, test, expect, beforeEach } from "@jest/globals";
import { TopLevelFs } from "../../src/filesystem/top-level-fs";
import { createDeviceFilesystem } from "../../src/filesystem/virtual-filesystem/devices/device-filesystem";
import { DriverManager } from "../../src/filesystem/virtual-filesystem/devices/driver-manager";
import { VirtualFilesystem } from "../../src/filesystem/virtual-filesystem/virtual-filesystem";
import { Descriptor } from "../../src/filesystem/filesystem";
import * as constants from "../../src/constants";

describe("Test fifo reads and polls", () => {
  const encode = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;

  let reader: Descriptor;
  let writer: Descriptor;

  const read = async (len: number) => new TextDecoder().decode((await reader.read(len)).buffer);
  const poll = () => reader.addPollSub(0n, constants.WASI_EVENTTYPE_FD_READ, 0);

  beforeEach(async () => {
    const tfs = new TopLevelFs();
    const vfs = new VirtualFilesystem();
    await vfs.initialize({});
    await tfs.addMountFs("/", vfs);
    await tfs.createDir("/dev");
    await tfs.addMountFs("/dev", await createDeviceFilesystem(new DriverManager(), undefined));
    await tfs.mknodat(undefined, "/dev/fifo", -1, -1);

    const open = async (rights: bigint) =>
      (await tfs.open("/dev/fifo", 0, 0, 0, rights, rights)).desc;
    reader = await open(constants.WASI_EXT_RIGHTS_STDIN);
    writer = await open(constants.WASI_EXT_RIGHTS_STDOUT);
  });

  test("A pending read should not get more than it requested", async () => {
    const pending = read(2);
    await writer.write(encode("abcde"));

    expect(await pending).toBe("ab");
    expect(await read(16)).toBe("cde");
  });

  test("One write should satisfy multiple pending reads in order", async () => {
    const pending = [read(2), read(2), read(2)];
    await writer.write(encode("abcde"));

    expect(await Promise.all(pending)).toEqual(["ab", "cd", "e"]);
  });

  test("Empty read should return immediately and not consume data", async () => {
    expect(await read(0)).toBe("");
    await writer.write(encode("a"));
    expect(await read(0)).toBe("");
    expect(await read(1)).toBe("a");
  });

  test("Empty write should not be visible as end of file", async () => {
    const pending = read(16);
    await writer.write(encode(""));
    await writer.write(encode("a"));
    expect(await pending).toBe("a");
  });

  test("Polling should return after the last writer is closed", async () => {
    await writer.write(encode("a"));
    await writer.close();

    expect((await poll()).nbytes).toBe(1n);
    expect(await read(16)).toBe("a");
    expect((await poll()).nbytes).toBe(0n);
    expect(await read(16)).toBe("");
  });

  test("Polling should report the number of remaining bytes", async () => {
    const pending = poll();
    await writer.write(encode("abc"));
    expect((await pending).nbytes).toBe(3n);
    expect(await read(1)).toBe("a");
    expect((await poll()).nbytes).toBe(2n);
  });
});
