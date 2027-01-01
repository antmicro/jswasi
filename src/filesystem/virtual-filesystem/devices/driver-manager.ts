import * as constants from "../../../constants.js";

import { MemoryDeviceDriver } from "./mem-devices.js";
import { HtermDeviceDriver } from "../terminals/hterm-terminal.js";
import { PtyDriver } from "../terminals/pty.js";
import { WgetDeviceDriver } from "./wget-device.js";
import { FramebufferDeviceDriver } from "./framebuffer.js";
import { InputDeviceDriver } from "./input.js";
import { WebsocketDeviceDriver } from "./websocket-device.js";
import { Descriptor, Fdflags, Rights } from "../../filesystem.js";
import ProcessManager from "../../../process-manager.js";

// @ts-ignore
import * as vfs from "../../third_party/vfs.js";
import { DeviceFilesystem } from "./device-filesystem.js";

export const enum major {
  MAJ_MEMORY = 0,
  MAJ_HTERM = 1,
  MAJ_WGET = 2,
  MAJ_WEBSOCKET = 3,
  // The terminal of the process that opens the device, it has no driver
  MAJ_TTY = 4,
  MAJ_PTY = 5,
  MAJ_FRAMEBUFFER = 6,
  // Keyboard, mouse and the console
  MAJ_INPUT = 7,
}

export class DriverManager {
  private drivers: { [key in major]?: DeviceDriver };

  constructor() {
    this.drivers = {};
  }

  public async initialize(processManager: ProcessManager, devfs: DeviceFilesystem): Promise<number> {
    const __memDriver = new MemoryDeviceDriver();

    let err = await __memDriver.initDriver();
    if (err !== constants.WASI_ESUCCESS) {
      return err;
    }

    const __htermDriver = new HtermDeviceDriver();

    err = await __htermDriver.initDriver({ processManager });
    if (err !== constants.WASI_ESUCCESS) {
      return err;
    }

    const __wgetDriver = new WgetDeviceDriver();
    err = await __wgetDriver.initDriver({ devfs });
    if (err !== constants.WASI_ESUCCESS)
      return err;

    const __websocketDriver = new WebsocketDeviceDriver();
    err = await __websocketDriver.initDriver({ devfs });
    if (err != constants.WASI_ESUCCESS)
      return err;

    const __ptyDriver = new PtyDriver();
    err = await __ptyDriver.initDriver({ processManager, devfs });
    if (err !== constants.WASI_ESUCCESS)
      return err;

    const __framebufferDriver = new FramebufferDeviceDriver();
    err = await __framebufferDriver.initDriver({ devfs });
    if (err !== constants.WASI_ESUCCESS)
      return err;

    const __inputDriver = new InputDeviceDriver();
    err = await __inputDriver.initDriver({
      processManager,
      devfs,
      framebufferDriver: __framebufferDriver,
    });
    if (err !== constants.WASI_ESUCCESS)
      return err;

    this.drivers[major.MAJ_MEMORY] = __memDriver;
    this.drivers[major.MAJ_HTERM] = __htermDriver;
    this.drivers[major.MAJ_WGET] = __wgetDriver;
    this.drivers[major.MAJ_WEBSOCKET] = __websocketDriver;
    this.drivers[major.MAJ_PTY] = __ptyDriver;
    this.drivers[major.MAJ_FRAMEBUFFER] = __framebufferDriver;
    this.drivers[major.MAJ_INPUT] = __inputDriver;

    return constants.WASI_ESUCCESS;
  }

  public attachDevice(device: Object, major: major): Promise<number> {
    return this.drivers[major].initDevice(device);
  }

  public getDriver(maj: major): DeviceDriver {
    return this.drivers[maj];
  }
}

export interface DeviceDriver {
  initDriver(args: Object): Promise<number>;
  initDevice(args: Object): Promise<number>;
  teardownDevice(min: number, args: Object): Promise<number>;
  teardownDriver(args: Object): Promise<number>;

  getDesc(
    min: number,
    fs_flags: Fdflags,
    fs_rights_base: Rights,
    fs_rights_inheriting: Rights,
    ino: vfs.CharacterDev
  ): Promise<{ desc?: Descriptor; err: number }>;
}
