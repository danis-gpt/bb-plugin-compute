import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract } from "./protocol.js";
import { Worker } from "./worker.js";
let instance: Worker | undefined;
function worker(ctx: {
  experimental_paths: { dataDir: string };
  lifecycle: { signal: AbortSignal };
}) {
  ctx.lifecycle.signal.throwIfAborted();
  if (!instance) {
    instance = new Worker(ctx.experimental_paths.dataDir);
    ctx.lifecycle.signal.addEventListener("abort", () => void instance?.close(), { once: true });
  }
  return instance;
}
export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    probe: (_, ctx) => worker(ctx).probe(),
    start: ({ id, spec }, ctx) =>
      worker(ctx).start(id, spec, () => ctx.experimental_retainWorker()),
    inspect: ({ id }, ctx) => worker(ctx).inspect(id),
    cancel: ({ id }, ctx) => worker(ctx).cancel(id),
    chunk: ({ id, index }, ctx) => worker(ctx).chunk(id, index),
    release: ({ id, sha256 }, ctx) => worker(ctx).release(id, sha256),
  },
  dispose: async () => {
    await instance?.close();
  },
});
