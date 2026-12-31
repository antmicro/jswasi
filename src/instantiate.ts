// Waiting times after failures, about 4 seconds in total
const MAX_DELAY = 2048;

// Instantiate a program. Browsers do not release the memory of terminated
// workers immediately, so it may be temporarily impossible to get memory for
// a new one after many processes were started in a short time. Wait for it.
export async function instantiate(
  module: WebAssembly.Module,
  imports: WebAssembly.Imports
): Promise<WebAssembly.Instance> {
  for (let delay = 1; ; delay *= 2) {
    try {
      return await WebAssembly.instantiate(module, imports);
    } catch (error) {
      if (!(error instanceof RangeError) || delay > MAX_DELAY) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}
