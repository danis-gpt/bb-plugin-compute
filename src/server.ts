import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import path from "node:path";
import { rpcContract, idSchema } from "./contract.js";
import { hostContract, startSchema, type Transport } from "./protocol.js";
import { Queue, type Route } from "./queue.js";
import { allowedRoot, JobError, requireSafe } from "./files.js";

export function routes(config: string) {
  return config
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [root, hostId, projectId, extra] = line.split("|").map((s) => s.trim());
      requireSafe(
        path.isAbsolute(root) &&
          path.normalize(root) === root &&
          root !== "/" &&
          Boolean(hostId?.match(/^host_[\w-]{1,128}$/)) &&
          extra === undefined,
        "Проверьте правила BB Compute.",
      );
      return { root, hostId, projectId };
    })
    .sort((a, b) => b.root.length - a.root.length);
}
type Context = { threadId?: string; projectId?: string; cwd?: string; signal?: AbortSignal };
function errorText(e: unknown) {
  if (e instanceof JobError) return e.message;
  if (e instanceof z.ZodError) return "Проверьте параметры команды. Используйте bb compute help.";
  return "Не удалось выполнить запрос. Проверьте доступ к машине и папке проекта.";
}
function parse(args: string[]) {
  const out: Record<string, unknown> = { profile: args[0], key: randomUUID() };
  for (let i = 1; i < args.length; i += 2) {
    const field = args[i].slice(2);
    requireSafe(
      ["--seconds", "--moons", "--key", "--color", "--input"].includes(args[i]) &&
        args[i + 1] !== undefined,
      "Неизвестный параметр.",
    );
    out[field] = ["seconds", "moons"].includes(field) ? Number(args[i + 1]) : args[i + 1];
  }
  return startSchema.parse(out);
}
const help = [
  "bb compute hosts | probe | list | status JOB | cancel JOB",
  "bb compute start blender.orbit [--color blue|red|green|purple] [--moons 0..6] [--seconds 1..10] [--key KEY]",
  "bb compute start data.summary [--input compute-input/numbers.json] [--key KEY]",
  "Results are saved automatically in the current VPS workspace. Use a fresh key for a new task.",
].join("\n");

export default async function compute(bb: BbPluginApi) {
  const options = bb.settings.define({
    routes: {
      type: "string",
      label: "Папки VPS и машины BB",
      default: "",
      experimental_multiline: true,
      description:
        "Одна строка на точную папку. Формат /path/to/project | host_ID | project_ID. Последнее поле необязательно. Пусто — запуск запрещён.",
    },
  });
  const client = bb.hosts.experimental_client({ contract: hostContract });
  let stopping: AbortSignal | undefined;
  function transport(hostId: string, signal = stopping): Transport {
    const target = { hostId, signal, timeoutMs: 12000 };
    return {
      probe: () => client.call("probe", null, target),
      start: (id, spec) => client.call("start", { id, spec }, target),
      inspect: (id) => client.call("inspect", { id }, target),
      chunk: (id, index) => client.call("chunk", { id, index }, target),
      cancel: (id) => client.call("cancel", { id }, target),
      release: (id, sha256) => client.call("release", { id, sha256 }, target),
    };
  }
  async function resolve(ctx: Context): Promise<Route> {
    const rules = routes((await options.get()).routes);
    requireSafe(rules.length, "Настройте папку VPS и ID машины в BB Compute.");
    let root = ctx.cwd;
    let projectId = ctx.projectId ?? null;
    if (ctx.threadId) {
      const thread = await bb.sdk.threads.get({ threadId: ctx.threadId, signal: ctx.signal });
      requireSafe(thread.environmentId && !thread.deletedAt, "У треда нет активного окружения.");
      requireSafe(
        !projectId || thread.projectId === projectId,
        "Тред относится к другому проекту.",
      );
      const env = await bb.sdk.environments.get({
        environmentId: thread.environmentId,
        signal: ctx.signal,
      });
      requireSafe(
        env.hostId === (await bb.sdk.system.config()).primaryHostId &&
          env.projectId === thread.projectId &&
          env.path &&
          env.status === "ready",
        "Откройте тред в папке сервера BB.",
      );
      projectId = thread.projectId;
      root = env.path;
    }
    requireSafe(root, "Нужна папка проекта на VPS.");
    const actual = allowedRoot(
      path.resolve(root),
      rules.map((r) => r.root),
    );
    const route = rules.find((r) => actual === r.root);
    requireSafe(
      route && (!route.projectId || route.projectId === projectId),
      "Проект не разрешён.",
    );
    return { root: actual, threadId: ctx.threadId ?? null, projectId, hostId: route.hostId };
  }
  const queue = new Queue(bb.storage.database(), {
    transport,
    change: () => bb.rpc.experimental_invalidateAll(),
    check: async (j) => {
      try {
        const route = await resolve({
          cwd: j.root,
          threadId: j.threadId ?? undefined,
          projectId: j.projectId ?? undefined,
          signal: stopping,
        });
        if (route.hostId !== j.hostId || route.root !== j.root || route.projectId !== j.projectId)
          return false;
        const hosts = await bb.sdk.hosts.list();
        return hosts.some((h) => h.id === j.hostId);
      } catch (e) {
        if (e instanceof JobError) return false;
        throw e;
      }
    },
  });
  const tools = ["compute_start", "compute_status", "compute_cancel", "compute_probe"];
  const safe = async (fn: () => Promise<unknown>) => {
    try {
      return JSON.stringify(await fn());
    } catch (e) {
      return { isError: true as const, content: [{ type: "text" as const, text: errorText(e) }] };
    }
  };
  bb.agents.registerTool({
    name: "compute_start",
    description:
      "Queue a background job on the project's configured execution machine. blender.orbit makes an MP4 with 0–6 moons, 1–10 seconds, blue/red/green/purple. data.summary uses a numeric JSON array in compute-input/name.json, or [1,2,3,4,5]. Supply a unique request key, reuse only when retrying. Results return automatically.",
    parameters: startSchema,
    execute: (request, ctx) => safe(async () => queue.enqueue(await resolve(ctx), request)),
  });
  bb.agents.registerTool({
    name: "compute_status",
    description:
      "List this thread's remote jobs or get the state and project-relative output path for one.",
    parameters: z.strictObject({ jobId: idSchema.optional() }),
    execute: ({ jobId }, ctx) =>
      safe(async () => {
        const route = await resolve(ctx);
        return jobId ? queue.status(route, jobId) : queue.list(route);
      }),
  });
  bb.agents.registerTool({
    name: "compute_cancel",
    description: "Request cancellation of a specific job in the current thread.",
    parameters: z.strictObject({ jobId: idSchema }),
    execute: ({ jobId }, ctx) => safe(async () => queue.cancel(await resolve(ctx), jobId)),
  });
  bb.agents.registerTool({
    name: "compute_probe",
    description:
      "Read the configured execution machine's OS, CPU capacity and installed render profile without starting a job.",
    parameters: z.strictObject({}),
    execute: (_, ctx) =>
      safe(async () => {
        const { hostId } = await resolve(ctx);
        return { hostId, ...(await transport(hostId, ctx.signal).probe()) };
      }),
  });
  let policy = (await options.get()).routes;
  options.onChange((next) => {
    policy = next.routes;
  });
  bb.agents.configure((ctx) => {
    const cwd = ctx.environment?.path;
    const none = { tools: [], skills: [] };
    if (ctx.provider.id !== "codex" || !cwd) return none;
    let route;
    try {
      route = routes(policy).find((r) => cwd === r.root);
    } catch {
      return none;
    }
    if (!route || (route.projectId && route.projectId !== ctx.project.id)) return none;
    return {
      tools,
      skills: [],
      instructions:
        "When the user asks to run a supported task on the connected computer, use compute_probe then compute_start. No direct shell or Codex on the laptop is needed. Return the job id immediately. BB transfers results automatically. Use compute_status on request. Do not start another job on timeout.",
    };
  });
  bb.rpc.register(rpcContract, {
    list: async ({ threadId }, ctx) => {
      if (ctx.experimental_caller.kind !== "client") return { jobs: [] };
      try {
        return { jobs: queue.list(await resolve({ threadId, signal: ctx.experimental_signal })) };
      } catch {
        return { jobs: [] };
      }
    },
    cancel: async ({ threadId, jobId }, ctx) => {
      requireSafe(ctx.experimental_caller.kind === "client", "Недоступно.");
      return queue.cancel(await resolve({ threadId, signal: ctx.experimental_signal }), jobId);
    },
  });
  bb.cli.register({
    name: "compute",
    summary: "Run approved workloads on an enrolled machine",
    commands: [
      {
        name: "start",
        summary: "Start a background job",
        usage: "bb compute start <profile> [options]",
      },
    ],
    async run(argv, ctx) {
      try {
        const [cmd, ...args] = argv.filter((a) => a !== "--json");
        if (!cmd || cmd === "help" || cmd === "--help") return { exitCode: 0, stdout: help };
        let result: unknown;
        if (cmd === "hosts") {
          result = (await bb.sdk.hosts.list()).map((h) => ({
            id: h.id,
            status: h.status,
            os: h.os?.family,
          }));
        } else {
          const r = await resolve(ctx);
          if (cmd === "start") result = queue.enqueue(r, parse(args));
          else if (cmd === "list") result = queue.list(r);
          else if (cmd === "probe")
            result = { hostId: r.hostId, ...(await transport(r.hostId, ctx.signal).probe()) };
          else if (cmd === "status") result = queue.status(r, idSchema.parse(args[0]));
          else if (cmd === "cancel") result = queue.cancel(r, idSchema.parse(args[0]));
          else return { exitCode: 2, stderr: help };
        }
        return { exitCode: 0, stdout: JSON.stringify(result, null, 2) };
      } catch (e) {
        return { exitCode: 1, stderr: errorText(e) };
      }
    },
  });
  bb.background.service("compute-queue", {
    async start(signal) {
      stopping = signal;
      while (!signal.aborted) {
        try {
          await queue.tick(signal);
        } catch {
          if (!signal.aborted)
            bb.log.error(
              "Compute scheduler interrupted. Inspect the plugin database and host status.",
            );
        }
        await sleep(300, undefined, { signal }).catch(() => {});
      }
    },
  });
}
