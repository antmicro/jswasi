import { describe, test, expect, beforeEach, afterEach } from "@jest/globals";
import { TopLevelFs } from "../../src/filesystem/top-level-fs";
import { VirtualFilesystem } from "../../src/filesystem/virtual-filesystem/virtual-filesystem";
import { socketCall } from "../../src/filesystem/virtual-filesystem/devices/socket";
import { FdTable } from "../../src/process-manager";
import { SocketArgs } from "../../src/types";
import * as constants from "../../src/constants";

const { WASI_ESUCCESS, WASI_EAGAIN, WASI_EPIPE } = constants;

let fds: FdTable;
let manager: any;

const call = async (op: SocketArgs["op"], args: Partial<SocketArgs> = {}) => {
  const sharedBuffer = new SharedArrayBuffer(4 + 4 * 4);
  return await socketCall(manager, 0, { op, fd: -1, sharedBuffer, ...args });
};
const create = async () => (await call("socket")).result[0];
const encode = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
const write = async (fd: number, text: string) => (await fds.getDesc(fd).write(encode(text), 0)).err;
const read = async (fd: number) =>
  new TextDecoder().decode((await fds.getDesc(fd).read(100, 0)).buffer);

beforeEach(async () => {
  const tfs = new TopLevelFs();
  const vfs = new VirtualFilesystem();
  await vfs.initialize({});
  await tfs.addMountFs("/", vfs);
  fds = new FdTable({});
  manager = {
    filesystem: tfs,
    processInfos: { 0: { fds } },
    interruptible: (_pid: number, operation: () => Promise<any>) => operation(),
  };
});

afterEach(() => fds.tearDown());

describe("Test Unix sockets", () => {
  const path = "/socket";

  test("Pair should be connected in both directions", async () => {
    const [a, b] = (await call("pair")).result;
    await write(a, "abc");
    expect(await read(b)).toBe("abc");
    const pending = read(a);
    await write(b, "def");
    expect(await pending).toBe("def");

    await fds.getDesc(b).setFdstatFlags(constants.WASI_FDFLAG_NONBLOCK);
    expect((await fds.getDesc(b).read(1, 0)).err).toBe(WASI_EAGAIN);
    await write(a, "last");
    await fds.getDesc(a).close();
    expect(await read(b)).toBe("last");
    expect(await read(b)).toBe("");
    expect(await write(b, "x")).toBe(WASI_EPIPE);
  });

  test("Packets should keep their boundaries", async () => {
    const [a, b] = (await call("packet_pair")).result;
    await write(a, "first");
    await write(a, "second");
    await fds.getDesc(b).setFdstatFlags(constants.WASI_FDFLAG_NONBLOCK);
    const { buffer } = await fds.getDesc(b).read(2, 0);
    expect(new TextDecoder().decode(buffer)).toBe("fi");
    expect(await read(b)).toBe("second");
    expect((await fds.getDesc(b).read(1, 0)).err).toBe(WASI_EAGAIN);

    const pending = read(a);
    await write(b, "x".repeat(150));
    expect((await pending).length).toBe(100);
    await fds.getDesc(b).close();
    expect(await read(a)).toBe("");
  });

  test("Sockets of different types should not connect", async () => {
    const server = (await call("packet_socket")).result[0];
    await call("bind", { fd: server, path });
    await call("listen", { fd: server });
    expect((await call("connect", { fd: await create(), path })).err).toBe(constants.WASI_EPROTOTYPE);
  });

  test("Named socket should accept connections", async () => {
    const [server, client, other] = [await create(), await create(), await create()];
    expect((await call("connect", { fd: client, path })).err).toBe(constants.WASI_ENOENT);
    expect((await call("bind", { fd: server, path })).err).toBe(WASI_ESUCCESS);
    expect((await call("bind", { fd: other, path })).err).toBe(constants.WASI_EADDRINUSE);
    expect((await call("connect", { fd: client, path })).err).toBe(constants.WASI_ECONNREFUSED);
    expect((await call("listen", { fd: server })).err).toBe(WASI_ESUCCESS);

    const poll = fds.getDesc(server).addPollSub(1n, constants.WASI_EVENTTYPE_FD_READ, 0);
    expect((await call("connect", { fd: client, path })).err).toBe(WASI_ESUCCESS);
    expect((await poll).nbytes).toBe(1n);
    await write(client, "hello");
    const accepted = (await call("accept", { fd: server })).result[0];
    expect(await read(accepted)).toBe("hello");

    const waiting = call("accept", { fd: server });
    expect((await call("connect", { fd: other, path })).err).toBe(WASI_ESUCCESS);
    expect((await waiting).err).toBe(WASI_ESUCCESS);

    await fds.getDesc(server).setFdstatFlags(constants.WASI_FDFLAG_NONBLOCK);
    expect((await call("accept", { fd: server })).err).toBe(WASI_EAGAIN);
    await fds.getDesc(server).close();
    expect((await call("connect", { fd: await create(), path })).err).toBe(
      constants.WASI_ECONNREFUSED
    );
  });

  test("Descriptors should arrive with the data", async () => {
    const [a, b] = (await call("pair")).result;
    const [c, d] = (await call("pair")).result;
    await write(a, "1");
    expect((await call("pass_fds", { fd: a, fds: [d] })).err).toBe(WASI_ESUCCESS);
    await fds.getDesc(d).close();
    expect(await read(b)).toBe("1");
    expect((await call("take_fds", { fd: b })).result).toEqual([0]);
    await write(a, "2");
    expect(await read(b)).toBe("2");
    const [count, passed] = (await call("take_fds", { fd: b })).result;
    expect(count).toBe(1);
    await write(passed, "still open");
    expect(await read(c)).toBe("still open");
    expect((await call("pass_fds", { fd: a, fds: [99] })).err).toBe(constants.WASI_EBADF);
  });

  test("Shutdown should close one direction", async () => {
    const [a, b] = (await call("pair")).result;
    expect((await call("shutdown", { fd: a, how: 2 })).err).toBe(WASI_ESUCCESS);
    expect(await read(b)).toBe("");
    await write(b, "reply");
    expect(await read(a)).toBe("reply");
  });

  test("Other descriptors should be refused", async () => {
    const fd = fds.addFile((await manager.filesystem.open("/")).desc);
    expect((await call("listen", { fd })).err).toBe(constants.WASI_ENOTSOCK);
    expect((await call("listen", { fd: 99 })).err).toBe(constants.WASI_EBADF);
  });
});
