import { describe, test, expect, beforeEach } from "@jest/globals";
import { TopLevelFs } from "../../src/filesystem/top-level-fs";
import { createDeviceFilesystem } from "../../src/filesystem/virtual-filesystem/devices/device-filesystem";
import { DriverManager } from "../../src/filesystem/virtual-filesystem/devices/driver-manager";
import { fifoMode } from "../../src/filesystem/virtual-filesystem/devices/fifo";
import { VirtualFilesystem } from "../../src/filesystem/virtual-filesystem/virtual-filesystem";
import { Descriptor } from "../../src/filesystem/filesystem";
import * as constants from "../../src/constants";

const { WASI_ESUCCESS, WASI_EPIPE, WASI_EAGAIN } = constants;
const CAPACITY = 1 << 16;

describe("Test writes to fifos and pipes", () => {
  let reader: Descriptor;
  let writer: Descriptor;

  const makePipe = () => reader.ioctl(fifoMode.PIPE, Uint8Array.of(1));
  const write = async (size: number) => (await writer.write(new ArrayBuffer(size))).err;
  const read = async (size: number) => (await reader.read(size)).buffer.byteLength;
  const poll = () => writer.addPollSub(0n, constants.WASI_EVENTTYPE_FD_WRITE, 0);
  const isPending = async (promise: Promise<unknown>) => {
    const pending = Symbol();
    const timeout = new Promise((resolve) => setTimeout(() => resolve(pending), 5));
    return (await Promise.race([promise, timeout])) === pending;
  };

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

  test("Fifos should have no limit and accept data without readers", async () => {
    for (let i = 0; i < 4; i++) expect(await write(CAPACITY)).toBe(WASI_ESUCCESS);
    await reader.close();
    expect(await write(1)).toBe(WASI_ESUCCESS);
  });

  test("Writing to a pipe without readers should fail", async () => {
    await makePipe();
    await reader.close();
    expect(await write(1)).toBe(WASI_EPIPE);
  });

  test("Closing one of multiple readers should not break a pipe", async () => {
    await makePipe();
    reader.duplicateFd();
    await reader.close();
    expect(await write(1)).toBe(WASI_ESUCCESS);
  });

  test("Writing to a full pipe should block until data is read", async () => {
    await makePipe();
    expect(await write(CAPACITY)).toBe(WASI_ESUCCESS);

    const first = write(10);
    const second = write(20);
    expect(await isPending(first)).toBe(true);

    expect(await read(10)).toBe(10);
    expect(await first).toBe(WASI_ESUCCESS);
    expect(await isPending(second)).toBe(true);

    // the message of the first blocked write is already in the pipe
    expect(await read(CAPACITY)).toBe(CAPACITY);
    expect(await second).toBe(WASI_ESUCCESS);
    expect(await read(100)).toBe(20);
  });

  test("Reading from a pipe should join messages", async () => {
    const send = (...data: number[]) => writer.write(Uint8Array.of(...data).buffer as ArrayBuffer);
    const receive = async (size: number) => [...new Uint8Array((await reader.read(size)).buffer)];

    await makePipe();
    await send(1, 2, 3);
    await send(4, 5);
    await send(6, 7, 8);
    expect(await receive(1)).toEqual([1]);
    expect(await receive(5)).toEqual([2, 3, 4, 5, 6]);
    expect(await receive(1)).toEqual([7]);
    await send(9);
    expect(await receive(100)).toEqual([8, 9]);
    expect(await write(CAPACITY)).toBe(WASI_ESUCCESS);
  });

  test("Reading from a fifo should keep message boundaries", async () => {
    await write(10);
    await write(20);
    expect(await read(100)).toBe(10);
    expect(await read(100)).toBe(20);
  });

  test("Blocked write should fail when the last reader closes a pipe", async () => {
    await makePipe();
    await write(CAPACITY);
    const blocked = write(1);
    await reader.close();
    expect(await blocked).toBe(WASI_EPIPE);
  });

  test("Message larger than the capacity should fit in an empty pipe", async () => {
    await makePipe();
    expect(await write(3 * CAPACITY)).toBe(WASI_ESUCCESS);
    expect(await read(4 * CAPACITY)).toBe(3 * CAPACITY);
  });

  test("Blocked data should be readable after the writer is closed", async () => {
    await makePipe();
    await write(CAPACITY);
    write(5);
    await writer.close();
    expect(await read(CAPACITY)).toBe(CAPACITY);
    expect(await read(CAPACITY)).toBe(5);
    expect(await read(CAPACITY)).toBe(0);
  });

  test("Nonblocking write to a full pipe should return EAGAIN", async () => {
    await makePipe();
    await writer.setFdstatFlags(constants.WASI_FDFLAG_NONBLOCK);
    expect(await write(CAPACITY)).toBe(WASI_ESUCCESS);
    expect(await write(1)).toBe(WASI_EAGAIN);
    await reader.close();
    expect(await write(1)).toBe(WASI_EPIPE);
  });

  test("Polling for writing should wait for free space", async () => {
    expect((await poll()).error).toBe(WASI_ESUCCESS);
    await makePipe();
    await write(CAPACITY);
    const pending = poll();
    expect(await isPending(pending)).toBe(true);
    await read(1);
    expect((await pending).error).toBe(WASI_ESUCCESS);

    await write(1);
    const hangup = poll();
    expect(await isPending(hangup)).toBe(true);
    await reader.close();
    await hangup;
  });
});
