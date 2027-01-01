import * as constants from "../../../constants.js";
import {
  AbstractDeviceDescriptor,
  Descriptor,
  Filestat,
} from "../../filesystem.js";
import { EventType, PollEvent, SocketArgs, UserData } from "../../../types.js";
import ProcessManager, { FdTable, DescriptorEntry } from "../../../process-manager.js";
import { FIONREAD, fifoMode, fifoPeerState } from "./fifo.js";
// @ts-ignore
import * as vfs from "../../../third_party/vfs.js";

const { WASI_ESUCCESS, WASI_EAGAIN, WASI_EINTR } = constants;

// One direction of a connection
class Channel {
  private fifo: vfs.Fifo;
  private written: number = 0;
  private consumed: number = 0;
  // Descriptors that arrive with the byte at `position`
  private passed: { position: number; desc: Descriptor }[] = [];

  // Packets keep their boundaries, one read returns (a part of) one packet
  constructor(private hasPackets: boolean) {
    this.fifo = new vfs.Fifo({ ino: 0, mode: vfs.DEFAULT_FILE_PERM, uid: 0, gid: 0 });
    this.fifo.setMode(fifoMode.PIPE, true);
    this.fifo.reader = 1;
    this.fifo.writer = 1;
  }

  async read(len: number, pid?: number): Promise<ArrayBuffer | null> {
    const size = this.hasPackets ? this.nextPacket || Infinity : len;
    const buffer = await this.fifo.read(size, pid);
    this.consumed += buffer?.byteLength ?? 0;
    return buffer?.byteLength > len ? buffer.slice(0, len) : buffer;
  }

  async write(buffer: ArrayBuffer, pid?: number): Promise<boolean | null> {
    this.written += buffer.byteLength;
    const result = await this.fifo.write(buffer, pid);
    if (!result) this.written -= buffer.byteLength;
    return result;
  }

  // The descriptors arrive with the next written byte
  pass(descs: Descriptor[]) {
    for (const desc of descs) this.passed.push({ position: this.written, desc });
  }

  // Descriptors that arrived with the bytes that were read
  takePassed(max: number): Descriptor[] {
    const count = this.passed.filter(({ position }) => position < this.consumed).length;
    return this.passed.splice(0, Math.min(count, max)).map(({ desc }) => desc);
  }

  // Size of the first packet, or 0
  private get nextPacket(): number {
    return this.fifo.messages[0]?.byteLength ?? 0;
  }

  get available(): number {
    return this.hasPackets ? this.nextPacket : this.fifo.buffered;
  }

  get isReadable(): boolean {
    return this.fifo.buffered > 0 || this.fifo.writer === fifoPeerState.CLOSED;
  }

  get freeSpace(): number {
    return this.fifo.reader === fifoPeerState.CLOSED || this.fifo.buffered === 0
      ? Infinity
      : this.fifo.freeSpace();
  }

  whenReadable(pid: number): Promise<number> {
    return this.fifo.addPollSub(pid);
  }

  whenWritable(): Promise<void> {
    return this.fifo.waitForSpace();
  }

  interrupt(pid: number) {
    this.fifo.interrupt(pid);
  }

  closeReader() {
    if (this.fifo.reader === fifoPeerState.CLOSED) return;
    this.fifo.reader = fifoPeerState.CLOSED;
    this.fifo.sendHangup();
    this.passed.splice(0).forEach(({ desc }) => desc.close());
  }

  closeWriter() {
    if (this.fifo.writer === fifoPeerState.CLOSED) return;
    this.fifo.writer = fifoPeerState.CLOSED;
    this.fifo.sendEof();
  }
}

type Connection = { input: Channel; output: Channel };

function createConnection(hasPackets: boolean): [Connection, Connection] {
  const a = new Channel(hasPackets);
  const b = new Channel(hasPackets);
  return [{ input: a, output: b }, { input: b, output: a }];
}

type Accepted = { err: number; desc?: SocketDescriptor };

// Unix domain socket of type SOCK_STREAM or SOCK_SEQPACKET. Sockets with names are files, but
// the filesystem does not know that they are sockets.
export class SocketDescriptor extends AbstractDeviceDescriptor {
  private static names: Record<string, SocketDescriptor> = {};

  private references: number = 1;
  private name: string | null = null;
  private connection: Connection | null = null;
  // Connections that wait for accept(), null if the socket does not listen
  private backlog: Connection[] | null = null;
  private acceptQueue: { pid: number; resolve: (result: Accepted) => void }[] = [];
  private pollQueue: { pid: number; resolve: () => void }[] = [];

  constructor(private hasPackets: boolean = false) {
    super(0, constants.WASI_RIGHTS_ALL, constants.WASI_RIGHTS_ALL);
    // There is no file type for SOCK_SEQPACKET
    this.fdstat.fs_filetype = hasPackets
      ? constants.WASI_FILETYPE_SOCKET_DGRAM
      : constants.WASI_FILETYPE_SOCKET_STREAM;
  }

  static pair(hasPackets: boolean): [SocketDescriptor, SocketDescriptor] {
    const sockets: [SocketDescriptor, SocketDescriptor] = [
      new SocketDescriptor(hasPackets), new SocketDescriptor(hasPackets),
    ];
    [sockets[0].connection, sockets[1].connection] = createConnection(hasPackets);
    return sockets;
  }

  private get isNonblocking(): boolean {
    return (this.fdstat.fs_flags & constants.WASI_FDFLAG_NONBLOCK) !== 0;
  }

  // `path` is a file that was created for this socket
  bind(path: string): number {
    if (this.name !== null || this.connection !== null) return constants.WASI_EINVAL;
    this.name = path;
    SocketDescriptor.names[path] = this;
    return WASI_ESUCCESS;
  }

  listen(): number {
    if (this.name === null || this.connection !== null) return constants.WASI_EINVAL;
    this.backlog ??= [];
    return WASI_ESUCCESS;
  }

  connect(path: string): number {
    if (this.connection !== null) return constants.WASI_EISCONN;
    const listener = SocketDescriptor.names[path];
    if (!listener?.backlog) return constants.WASI_ECONNREFUSED;
    if (listener.hasPackets !== this.hasPackets) return constants.WASI_EPROTOTYPE;

    const [connection, peer] = createConnection(this.hasPackets);
    this.connection = connection;
    const waiting = listener.acceptQueue.shift();
    if (waiting !== undefined) waiting.resolve(listener.createAccepted(peer));
    else {
      listener.backlog.push(peer);
      listener.pollQueue.splice(0).forEach(({ resolve }) => resolve());
    }
    return WASI_ESUCCESS;
  }

  private createAccepted(connection: Connection): Accepted {
    const desc = new SocketDescriptor(this.hasPackets);
    desc.connection = connection;
    return { err: WASI_ESUCCESS, desc };
  }

  async accept(pid: number): Promise<Accepted> {
    if (this.backlog === null) return { err: constants.WASI_EINVAL };
    const connection = this.backlog.shift();
    if (connection !== undefined) return this.createAccepted(connection);
    if (this.isNonblocking) return { err: WASI_EAGAIN };
    return new Promise((resolve) => this.acceptQueue.push({ pid, resolve }));
  }

  shutdown(read: boolean, write: boolean): number {
    if (this.connection === null) return constants.WASI_ENOTCONN;
    if (read) this.connection.input.closeReader();
    if (write) this.connection.output.closeWriter();
    return WASI_ESUCCESS;
  }

  // The socket becomes the owner of the descriptors
  passDescriptors(descs: Descriptor[]): number {
    if (this.connection === null) return constants.WASI_ENOTCONN;
    this.connection.output.pass(descs);
    return WASI_ESUCCESS;
  }

  takeDescriptors(max: number): Descriptor[] {
    return this.connection?.input.takePassed(max) ?? [];
  }

  isatty(): boolean {
    return false;
  }

  override async getFilestat(): Promise<{ err: number; filestat: Filestat }> {
    return {
      err: WASI_ESUCCESS,
      filestat: {
        dev: 0n, ino: 0n, nlink: 1n, size: 0n, atim: 0n, mtim: 0n, ctim: 0n,
        filetype: this.fdstat.fs_filetype,
      },
    };
  }

  override async read(
    len: number,
    workerId?: number
  ): Promise<{ err: number; buffer: ArrayBuffer }> {
    const empty = new ArrayBuffer(0);
    if (this.connection === null) return { err: constants.WASI_ENOTCONN, buffer: empty };
    const { input } = this.connection;
    if (this.isNonblocking && !input.isReadable) return { err: WASI_EAGAIN, buffer: empty };

    const buffer = await input.read(len, workerId);
    return buffer === null
      ? { err: WASI_EINTR, buffer: empty }
      : { err: WASI_ESUCCESS, buffer };
  }

  override async write(
    buffer: ArrayBuffer,
    workerId?: number
  ): Promise<{ err: number; written: bigint }> {
    if (this.connection === null) return { err: constants.WASI_ENOTCONN, written: 0n };
    const { output } = this.connection;
    if (this.isNonblocking && output.freeSpace < buffer.byteLength) {
      if (output.freeSpace === 0 || this.hasPackets) return { err: WASI_EAGAIN, written: 0n };
      buffer = buffer.slice(0, output.freeSpace);
    }

    const result = await output.write(buffer, workerId);
    if (result === null) return { err: WASI_EINTR, written: 0n };
    if (!result) return { err: constants.WASI_EPIPE, written: 0n };
    return { err: WASI_ESUCCESS, written: BigInt(buffer.byteLength) };
  }

  override interrupt(workerId: number): void {
    this.connection?.input.interrupt(workerId);
    this.connection?.output.interrupt(workerId);
    const interrupted = this.acceptQueue.filter(({ pid }) => pid === workerId);
    this.acceptQueue = this.acceptQueue.filter(({ pid }) => pid !== workerId);
    interrupted.forEach(({ resolve }) => resolve({ err: WASI_EINTR }));
  }

  override async addPollSub(
    userdata: UserData,
    eventType: EventType,
    workerId: number
  ): Promise<PollEvent> {
    let nbytes = 0;
    if (this.backlog !== null) {
      if (this.backlog.length === 0 || eventType === constants.WASI_EVENTTYPE_FD_WRITE)
        await new Promise<void>((resolve) => {
          this.pollQueue = this.pollQueue.filter(({ pid }) => pid !== workerId);
          this.pollQueue.push({ pid: workerId, resolve });
        });
      nbytes = 1;
    } else if (this.connection !== null) {
      if (eventType === constants.WASI_EVENTTYPE_FD_WRITE)
        await this.connection.output.whenWritable();
      else nbytes = await this.connection.input.whenReadable(workerId);
    }
    return { userdata, error: WASI_ESUCCESS, eventType, nbytes: BigInt(nbytes) };
  }

  override async ioctl(request: number, buf: Uint8Array): Promise<number> {
    if (request !== FIONREAD || buf.byteLength < 4) return constants.WASI_ENOTTY;
    new DataView(buf.buffer, buf.byteOffset, 4).setInt32(
      0, this.connection?.input.available ?? 0, true
    );
    return WASI_ESUCCESS;
  }

  override duplicateFd() {
    this.references++;
  }

  override async close(): Promise<number> {
    if (--this.references > 0) return WASI_ESUCCESS;

    this.connection?.input.closeReader();
    this.connection?.output.closeWriter();
    this.backlog?.splice(0).forEach(({ input, output }) => {
      input.closeReader();
      output.closeWriter();
    });
    if (this.name !== null && SocketDescriptor.names[this.name] === this)
      delete SocketDescriptor.names[this.name];
    return WASI_ESUCCESS;
  }
}

const isSocket = (desc: Descriptor | undefined): desc is SocketDescriptor =>
  desc instanceof SocketDescriptor;

export async function socketCall(
  processManager: ProcessManager,
  pid: number,
  args: SocketArgs
): Promise<{ err: number; result?: number[] }> {
  const fds: FdTable = processManager.processInfos[pid].fds;

  const hasPackets = args.op === "packet_socket" || args.op === "packet_pair";
  if (args.op === "socket" || args.op === "packet_socket")
    return { err: WASI_ESUCCESS, result: [fds.addFile(new SocketDescriptor(hasPackets))] };
  if (args.op === "pair" || args.op === "packet_pair")
    return {
      err: WASI_ESUCCESS,
      result: SocketDescriptor.pair(hasPackets).map((desc) => fds.addFile(desc)),
    };

  const desc = fds.getDesc(args.fd);
  if (desc === undefined) return { err: constants.WASI_EBADF };
  if (!isSocket(desc)) return { err: constants.WASI_ENOTSOCK };

  switch (args.op) {
    case "bind": {
      const { err, desc: file } = await processManager.filesystem.open(
        args.path,
        constants.WASI_LOOKUPFLAGS_SYMLINK_FOLLOW,
        constants.WASI_O_CREAT | constants.WASI_O_EXCL
      );
      if (err !== WASI_ESUCCESS)
        return { err: err === constants.WASI_EEXIST ? constants.WASI_EADDRINUSE : err };
      await file.close();
      return { err: desc.bind(args.path) };
    }
    case "listen":
      return { err: desc.listen() };
    case "connect": {
      const { err } = await processManager.filesystem.open(
        args.path,
        constants.WASI_LOOKUPFLAGS_SYMLINK_FOLLOW,
        0,
        0,
        0n,
        0n
      );
      return { err: err === WASI_ESUCCESS ? desc.connect(args.path) : err };
    }
    case "accept": {
      const { err, desc: accepted } = await processManager.interruptible(
        pid,
        () => desc.accept(pid),
        () => desc.interrupt(pid)
      );
      return { err, result: accepted === undefined ? [] : [fds.addFile(accepted)] };
    }
    case "shutdown":
      return { err: desc.shutdown((args.how & 1) !== 0, (args.how & 2) !== 0) };
    case "pass_fds": {
      const entries: DescriptorEntry[] = args.fds.map((fd) => fds.getFdEntry(fd));
      if (entries.includes(undefined)) return { err: constants.WASI_EBADF };
      const err = desc.passDescriptors(entries.map((entry) => entry.desc));
      if (err === WASI_ESUCCESS) entries.forEach((entry) => entry.desc.duplicateFd());
      return { err };
    }
    case "take_fds": {
      const max = args.sharedBuffer.byteLength / 4 - 2;
      const taken = desc.takeDescriptors(max).map((passed) => fds.addFile(passed));
      return { err: WASI_ESUCCESS, result: [taken.length, ...taken] };
    }
    default:
      return { err: constants.WASI_EINVAL };
  }
}
