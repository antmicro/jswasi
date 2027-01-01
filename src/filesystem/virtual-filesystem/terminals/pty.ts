import {
  AbstractTermiosTerminal,
  TerminalDriver,
  Winsize,
  ioctlRequests,
} from "./terminal.js";
import { TerminalDescriptor } from "./terminal-descriptor.js";
import * as termios from "./termios.js";
import { fifoMode, fifoPeerState } from "../devices/fifo.js";
import { major } from "../devices/driver-manager.js";
import { DeviceFilesystem } from "../devices/device-filesystem.js";
import { Descriptor, Fdflags, Rights } from "../../filesystem.js";
import { EventType, PollEvent, UserData } from "../../../types.js";
import ProcessManager from "../../../process-manager.js";
import * as constants from "../../../constants.js";
// @ts-ignore
import * as vfs from "../../../third_party/vfs.js";

const { WASI_ESUCCESS, WASI_EAGAIN, WASI_EINTR, WASI_EIO } = constants;
const LF = 0x0a;
const CR = 0x0d;

const canReadOrWrite = (rights: Rights) =>
  (rights & (constants.WASI_RIGHT_FD_READ | constants.WASI_RIGHT_FD_WRITE)) !== 0n;

// Pseudo-terminal. Opening /dev/ptmx creates a new one and returns its master,
// /dev/pts/<number> is the slave: the terminal of the programs.
class Pty extends AbstractTermiosTerminal {
  // Data for the master
  output: vfs.Fifo;
  masters: number = 1;
  slaves: number = 0;
  size: Winsize = { cellsWidth: 0, cellsHeight: 0, pxWidth: 0, pxHeight: 0 };
  // The master can write a part of a character
  private decoder = new TextDecoder();

  constructor(min: number) {
    super({
      iFlag: termios.ICRNL | termios.IXON,
      oFlag: termios.OPOST | termios.ONLCR,
      cFlag: termios.CS8 | termios.CREAD,
      lFlag:
        termios.ECHOK |
        termios.ECHOE |
        termios.ECHO |
        termios.IEXTEN |
        termios.ICANON |
        termios.ISIG,
      cc: termios.defaultControlChars(),
    });
    this.tty = { maj: major.MAJ_PTY, min };
    this.foregroundPid = null;
    this.output = new vfs.Fifo({ ino: 0, mode: vfs.DEFAULT_FILE_PERM, uid: 0, gid: 0 });
    this.output.setMode(fifoMode.PIPE, true);
    this.output.reader = 1;
  }

  // Echo does not wait for free space
  protected override printTerminal(data: string): void {
    if (this.masters > 0 && data.length > 0)
      this.output.push(new TextEncoder().encode(data).buffer);
  }

  getScreenSize(): Winsize {
    return this.size;
  }

  input(processManager: ProcessManager, data: ArrayBuffer) {
    this.processTerminalInput(processManager, this.decoder.decode(data, { stream: true }));
  }

  // Does not decode the data, because it can have a part of a character
  processOutput(data: ArrayBuffer): ArrayBuffer {
    const { oFlag } = this.termios;
    const bytes = new Uint8Array(data);
    if ((oFlag & termios.OPOST) === 0 || (oFlag & termios.ONLCR) === 0 || !bytes.includes(LF))
      return data;

    const result = new Uint8Array(
      bytes.length + bytes.reduce((count, byte) => count + Number(byte === LF), 0)
    );
    let i = 0;
    for (const byte of bytes) {
      if (byte === LF) result[i++] = CR;
      result[i++] = byte;
    }
    return result.buffer;
  }

  get isHungUp(): boolean {
    return this.masters === 0 || this.output.writer === fifoPeerState.CLOSED;
  }

  openSlave() {
    this.slaves++;
    if (this.masters > 0) this.output.writer = this.slaves;
  }

  closeSlave() {
    if (--this.slaves > 0) return;
    this.output.writer = fifoPeerState.CLOSED;
    this.output.sendEof();
  }

  // Programs can not use the terminal after this
  hangUp(processManager: ProcessManager) {
    for (const pid of processManager.foregroundProcesses(this)) {
      processManager.sendSignal(pid, constants.WASI_SIGHUP);
      processManager.sendSignal(pid, constants.WASI_SIGCONT);
    }
    this.output.writer = fifoPeerState.CLOSED;
    this.output.sendEof();
    this.bufRequestQueue
      .splice(0)
      .forEach(({ resolve }) => resolve({ err: WASI_ESUCCESS, buffer: new ArrayBuffer(0) }));
    this.subs.splice(0).forEach(({ userdata, tag, resolve }) =>
      resolve({ userdata, error: WASI_ESUCCESS, nbytes: 0n, eventType: tag })
    );
  }

  override sessionEnded(processManager: ProcessManager): void {
    this.hangUp(processManager);
  }

  setSize(processManager: ProcessManager, size: Winsize) {
    const changed = (Object.keys(size) as (keyof Winsize)[]).some(
      (key) => size[key] !== this.size[key]
    );
    this.size = size;
    if (!changed) return;
    for (const pid of processManager.foregroundProcesses(this))
      processManager.publishEvent(constants.WASI_EXT_EVENT_WINCH, pid);
  }
}

abstract class PtyDescriptor extends TerminalDescriptor {
  constructor(
    fs_flags: Fdflags,
    fs_rights_base: Rights,
    fs_rights_inheriting: Rights,
    ino: vfs.CharacterDev,
    protected pty: Pty,
    processManager: ProcessManager
  ) {
    super(fs_flags, fs_rights_base, fs_rights_inheriting, ino, pty, processManager);
  }

  protected get isNonblocking(): boolean {
    return (this.fdstat.fs_flags & constants.WASI_FDFLAG_NONBLOCK) !== 0;
  }

  override async ioctl(
    request: number,
    buf: Uint8Array,
    workerId?: number,
    type?: number
  ): Promise<number> {
    if (request !== ioctlRequests.TIOCSWINSZ)
      return super.ioctl(request, buf, workerId, type);
    if (buf.byteLength < 8) return constants.WASI_ENOBUFS;

    const [cellsHeight, cellsWidth, pxWidth, pxHeight] = new Uint16Array(
      buf.buffer, buf.byteOffset, 4
    );
    this.pty.setSize(this.processManager, { cellsHeight, cellsWidth, pxWidth, pxHeight });
    return WASI_ESUCCESS;
  }
}

class PtySlaveDescriptor extends PtyDescriptor {
  // Descriptors for `stat` do not open the terminal
  private isOpen: boolean;

  constructor(
    fs_flags: Fdflags,
    fs_rights_base: Rights,
    fs_rights_inheriting: Rights,
    ino: vfs.CharacterDev,
    pty: Pty,
    processManager: ProcessManager
  ) {
    super(fs_flags, fs_rights_base, fs_rights_inheriting, ino, pty, processManager);
    this.isOpen = canReadOrWrite(fs_rights_base);
    if (this.isOpen) pty.openSlave();
  }

  override async read(
    len: number,
    workerId: number
  ): Promise<{ err: number; buffer: ArrayBuffer }> {
    if (this.pty.isHungUp && this.pty.dataForUser() === 0)
      return { err: WASI_ESUCCESS, buffer: new ArrayBuffer(0) };
    return super.read(len, workerId);
  }

  override async write(
    buffer: ArrayBuffer,
    workerId?: number
  ): Promise<{ err: number; written: bigint }> {
    const { output } = this.pty;
    if (this.pty.isHungUp) return { err: WASI_EIO, written: 0n };

    const data = this.pty.processOutput(buffer);
    if (this.isNonblocking && !output.hasSpace(data.byteLength))
      return { err: WASI_EAGAIN, written: 0n };

    const result = await output.write(data, workerId);
    if (result === null) return { err: WASI_EINTR, written: 0n };
    if (!result) return { err: WASI_EIO, written: 0n };
    return { err: WASI_ESUCCESS, written: BigInt(buffer.byteLength) };
  }

  override interrupt(workerId: number): void {
    super.interrupt(workerId);
    this.pty.output.interrupt(workerId);
  }

  override async addPollSub(
    userdata: UserData,
    eventType: EventType,
    workerId: number
  ): Promise<PollEvent> {
    if (eventType === constants.WASI_EVENTTYPE_FD_WRITE)
      await this.pty.output.waitForSpace();
    else if (this.pty.isHungUp && this.pty.dataForUser() === 0)
      return { userdata, error: WASI_ESUCCESS, eventType, nbytes: 0n };
    return super.addPollSub(userdata, eventType, workerId);
  }

  override async close(): Promise<number> {
    if (this.isOpen) this.pty.closeSlave();
    return WASI_ESUCCESS;
  }

  override duplicateFd() {
    if (this.isOpen) this.pty.slaves++;
  }
}

class PtyMasterDescriptor extends PtyDescriptor {
  constructor(
    fs_flags: Fdflags,
    fs_rights_base: Rights,
    fs_rights_inheriting: Rights,
    ino: vfs.CharacterDev,
    pty: Pty,
    processManager: ProcessManager,
    private remover: () => void
  ) {
    super(fs_flags, fs_rights_base, fs_rights_inheriting, ino, pty, processManager);
  }

  override async read(
    len: number,
    workerId?: number
  ): Promise<{ err: number; buffer: ArrayBuffer }> {
    const { output } = this.pty;
    if (this.isNonblocking && output.buffered === 0 && output.writer !== fifoPeerState.CLOSED)
      return { err: WASI_EAGAIN, buffer: new ArrayBuffer(0) };

    const buffer = await output.read(len, workerId);
    if (buffer === null) return { err: WASI_EINTR, buffer: new ArrayBuffer(0) };
    // All slaves are closed
    if (buffer.byteLength === 0 && len > 0) return { err: WASI_EIO, buffer };
    return { err: WASI_ESUCCESS, buffer };
  }

  override async write(buffer: ArrayBuffer): Promise<{ err: number; written: bigint }> {
    this.pty.input(this.processManager, buffer);
    return { err: WASI_ESUCCESS, written: BigInt(buffer.byteLength) };
  }

  override interrupt(workerId: number): void {
    this.pty.output.interrupt(workerId);
  }

  override async addPollSub(
    userdata: UserData,
    eventType: EventType,
    workerId: number
  ): Promise<PollEvent> {
    const nbytes =
      eventType === constants.WASI_EVENTTYPE_FD_WRITE
        ? 0n
        : BigInt(await this.pty.output.addPollSub(workerId));
    return { userdata, error: WASI_ESUCCESS, eventType, nbytes };
  }

  override async ioctl(
    request: number,
    buf: Uint8Array,
    workerId?: number,
    type?: number
  ): Promise<number> {
    switch (request) {
      case ioctlRequests.TIOCGPTN & 0xff:
      case ioctlRequests.FIONREAD: {
        if (buf.byteLength < 4) return constants.WASI_ENOBUFS;
        new DataView(buf.buffer, buf.byteOffset, 4).setInt32(
          0,
          request === ioctlRequests.FIONREAD ? this.pty.output.buffered : this.pty.tty.min,
          true
        );
        return WASI_ESUCCESS;
      }
      // The slave is never locked
      case ioctlRequests.TIOCSPTLCK & 0xff:
        return WASI_ESUCCESS;
      default:
        return super.ioctl(request, buf, workerId, type);
    }
  }

  override async close(): Promise<number> {
    if (this.pty.masters === 0 || --this.pty.masters > 0) return WASI_ESUCCESS;
    this.pty.hangUp(this.processManager);
    this.pty.output.reader = fifoPeerState.CLOSED;
    this.pty.output.sendHangup();
    this.remover();
    return WASI_ESUCCESS;
  }

  override duplicateFd() {
    this.pty.masters++;
  }
}

export class PtyDriver implements TerminalDriver {
  terminals: Record<number, Pty> = {};
  private processManager: ProcessManager;
  private devfs: DeviceFilesystem;

  async initDriver(args: Object): Promise<number> {
    const { processManager, devfs } = args as {
      processManager: ProcessManager;
      devfs: DeviceFilesystem;
    };
    this.processManager = processManager;
    this.devfs = devfs;
    return WASI_ESUCCESS;
  }

  async initDevice(): Promise<number> {
    return WASI_ESUCCESS;
  }

  async teardownDevice(): Promise<number> {
    return WASI_ESUCCESS;
  }

  async teardownDriver(): Promise<number> {
    return WASI_ESUCCESS;
  }

  async getDesc(
    min: number,
    fs_flags: Fdflags,
    fs_rights_base: Rights,
    fs_rights_inheriting: Rights,
    ino: vfs.CharacterDev
  ): Promise<{ desc?: Descriptor; err: number }> {
    if (min !== PTMX_MINOR) {
      const pty = this.terminals[min];
      if (pty === undefined) return { err: WASI_EIO };
      return {
        err: WASI_ESUCCESS,
        desc: new PtySlaveDescriptor(
          fs_flags, fs_rights_base, fs_rights_inheriting, ino, pty, this.processManager
        ),
      };
    }

    // Only the attributes of /dev/ptmx
    if (!canReadOrWrite(fs_rights_base))
      return {
        err: WASI_ESUCCESS,
        desc: new PtySlaveDescriptor(
          fs_flags, fs_rights_base, fs_rights_inheriting, ino, new Pty(min), this.processManager
        ),
      };

    let number = 0;
    while (this.terminals[number] !== undefined) number++;
    const pty = new Pty(number);
    this.terminals[number] = pty;
    const path = `pts/${number}`;
    await this.devfs.mknodat(undefined, path, vfs.mkDev(major.MAJ_PTY, number));
    const remover = () => {
      delete this.terminals[number];
      this.devfs.unlinkat(undefined, path, false);
    };
    return {
      err: WASI_ESUCCESS,
      desc: new PtyMasterDescriptor(
        fs_flags, fs_rights_base, fs_rights_inheriting, ino, pty, this.processManager, remover
      ),
    };
  }
}

export const PTMX_MINOR = 0xff;
