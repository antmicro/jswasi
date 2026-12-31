import { describe, test, expect, jest, beforeEach, afterEach } from "@jest/globals";
import { instantiate } from "../../src/instantiate";

const MODULE = new WebAssembly.Module(Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0));

describe("Test instantiation of programs", () => {
  let mock: any;

  beforeEach(() => {
    jest.useFakeTimers();
    mock = jest.spyOn(WebAssembly, "instantiate");
  });

  afterEach(() => {
    mock.mockRestore();
    jest.useRealTimers();
  });

  test("Program should wait for memory", async () => {
    mock.mockRejectedValueOnce(new RangeError("Out of memory"));
    mock.mockRejectedValueOnce(new RangeError("Out of memory"));
    const instance = instantiate(MODULE, {});
    await jest.advanceTimersByTimeAsync(10);
    expect(await instance).toBeInstanceOf(WebAssembly.Instance);
    expect(mock).toHaveBeenCalledTimes(3);
  });

  test("Program should not wait forever", async () => {
    mock.mockRejectedValue(new RangeError("Out of memory"));
    const instance = expect(instantiate(MODULE, {})).rejects.toThrow(RangeError);
    await jest.advanceTimersByTimeAsync(10_000);
    await instance;
  });

  test("Other errors should be reported immediately", async () => {
    mock.mockRejectedValue(new WebAssembly.LinkError("Unknown import"));
    await expect(instantiate(MODULE, {})).rejects.toThrow("Unknown import");
    expect(mock).toHaveBeenCalledTimes(1);
  });
});
