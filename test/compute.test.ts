import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Worker } from "../src/worker.js";
import { allowedRoot, hash, snapshot, summarize } from "../src/files.js";
import { Queue, type Job, type Route } from "../src/queue.js";
import {
  type Report,
  type Request,
  type Transport,
  BLOCK,
  startSchema,
  hostContract,
} from "../src/protocol.js";
import server from "../src/server.js";

const noop = () => ({ dispose: async () => {} });
const request: Request = { profile: "data.summary", key: "test" };
const signal = new AbortController().signal;
const id = "job_" + "1".repeat(32);
function fixture(t: TestContext) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "compute-test-"));
  const root = path.join(base, "project");
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(root, "compute-input"));
  const driver = new Worker(base);
  const transport: Transport = {
    probe: async () => driver.probe(),
    start: async (id, spec) => driver.start(id, spec, noop),
    inspect: async (id) => driver.inspect(id),
    cancel: (id) => driver.cancel(id),
    chunk: async (id, n) => driver.chunk(id, n),
    release: async (id, sum) => driver.release(id, sum),
  };
  const db = new DatabaseSync(":memory:");
  const route: Route = { root, threadId: "thread_A", projectId: "project_A", hostId: "host_A" };
  let permit = true;
  const make = () =>
    new Queue(db, { transport: () => transport, change() {}, check: async () => permit });
  t.after(async () => {
    await driver.close();
    db.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  return {
    base,
    root,
    db,
    route,
    transport,
    driver,
    make,
    queue: make(),
    revoke() {
      permit = false;
    },
    due: () =>
      db.exec("UPDATE jobs SET next=0 WHERE state NOT IN ('failed','cancelled','completed')"),
  };
}
test("input snapshot, one request, atomic result, cleanup, persisted after reload", async (t) => {
  const f = fixture(t);
  const p = path.join(f.root, "compute-input/a.json");
  fs.writeFileSync(p, "[0,10,20]");
  const r = { ...request, input: "compute-input/a.json" };
  const j = f.queue.enqueue(f.route, r);
  fs.writeFileSync(p, "[1,2]");
  assert.equal(f.queue.enqueue(f.route, r).id, j.id);
  assert.throws(() => f.queue.enqueue(f.route, { ...r, profile: "blender.orbit" }));
  await f.queue.tick(signal);
  const q = f.make();
  assert.equal(q.status(f.route, j.id).state, "collecting");
  await q.tick(signal);
  const state = q.status(f.route, j.id);
  assert.equal(state.state, "completed");
  assert.equal(state.progress, 100);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(f.root, state.result!), "utf8")),
    summarize([0, 10, 20]),
  );
  assert.equal(f.queue.list(f.route).length, 1);
  await q.tick(signal);
  assert.throws(() => f.driver.chunk(j.id, 0));
  assert.equal(f.driver.inspect(j.id).state, "done");
  assert.equal(fs.existsSync(path.join(f.root, state.result! + ".part")), false);
});
test("no raw paths, scripts or unvalidated input", (t) => {
  const { root, base } = fixture(t);
  for (const input of [
    "a.json",
    "compute-input/../.env",
    "compute-input/.git/config",
    "C:\\tmp\\x.json",
    "compute-input/x.py",
  ]) {
    assert.throws(() => startSchema.parse({ ...request, input }));
  }
  assert.throws(() => startSchema.parse({ ...request, command: "cmd" }));
  assert.throws(() =>
    hostContract.start.input.parse({ id, spec: { profile: "data.summary", values: ["bad"] } }),
  );
  assert.throws(() => startSchema.parse({ profile: "blender.orbit", moons: 7, key: "x" }));
  assert.throws(() => allowedRoot(base, [root]));
  const p = path.join(root, "compute-input/x.json");
  fs.writeFileSync(p, '{"key":"not numbers"}');
  assert.throws(() => snapshot(root, { ...request, input: "compute-input/x.json" }));
  fs.writeFileSync(p, " ".repeat(131073));
  assert.throws(() => snapshot(root, { ...request, input: "compute-input/x.json" }));
  fs.unlinkSync(p);
  fs.symlinkSync(path.join(base, "outside"), p);
  assert.throws(() => snapshot(root, { ...request, input: "compute-input/x.json" }));
});
test("scope checks bind thread, project and root; pending cancellation prevents dispatch", async (t) => {
  const { root, queue, route, driver } = fixture(t);
  const j = queue.enqueue(route, request);
  for (const change of [
    { threadId: "thread_B" },
    { projectId: "project_B" },
    { root: root + "/other" },
  ]) {
    const other = { ...route, ...change };
    assert.throws(() => queue.cancel(other, j.id));
    assert.throws(() => queue.status(other, j.id));
    assert.deepEqual(queue.list(other), []);
  }
  assert.equal(queue.cancel(route, j.id).state, "cancelled");
  await queue.tick(signal);
  assert.equal(driver.inspect(j.id).state, "missing");
});
test("delivery denies revoked project and does not clobber existing files or follow links", async (t) => {
  for (const mode of ["withdraw", "conflict", "symlink"]) {
    const f = fixture(t);
    const j = f.queue.enqueue(f.route, request);
    const p = path.join(f.root, "compute-results", j.id, "summary.json");
    if (mode === "symlink") fs.symlinkSync(f.base, path.join(f.root, "compute-results"));
    await f.queue.tick(signal);
    if (mode === "withdraw") f.revoke();
    if (mode === "conflict") fs.writeFileSync(p, "untouched");
    await f.queue.tick(signal);
    assert.equal(f.queue.status(f.route, j.id).state, "failed", mode);
    if (mode === "conflict") assert.equal(fs.readFileSync(p, "utf8"), "untouched");
    else assert.ok(!fs.existsSync(p));
  }
});
test("lost start response and server restart reconcile without a second start", async (t) => {
  const f = fixture(t);
  let starts = 0;
  const start = f.transport.start;
  f.transport.start = async (...args) => {
    starts++;
    await start(...args);
    throw Error("lost");
  };
  const j = f.queue.enqueue(f.route, request);
  await f.queue.tick(signal);
  assert.equal(f.queue.status(f.route, j.id).state, "unknown");
  const q = f.make();
  f.due();
  await q.tick(signal);
  await q.tick(signal);
  assert.equal(q.status(f.route, j.id).state, "completed");
  assert.equal(starts, 1);
});
test("unknown state stays blocked; cancellation while start is in flight is honoured", async (t) => {
  const f = fixture(t);
  let starts = 0;
  f.transport.start = async () => {
    starts++;
    throw Error("unconfirmed");
  };
  const j = f.queue.enqueue(f.route, request);
  await f.queue.tick(signal);
  f.queue.enqueue(f.route, { ...request, key: "second" });
  await f.queue.tick(signal);
  assert.equal(starts, 1);
  f.queue.cancel(f.route, j.id);
  await f.queue.tick(signal);
  assert.equal(f.queue.status(f.route, j.id).state, "cancelled");
  const spec = { profile: "data.summary" as const, values: [1] };
  assert.equal(f.driver.start(j.id, spec, noop).state, "cancelled");
  const g = fixture(t);
  const j2 = g.queue.enqueue(g.route, request);
  const old = g.transport.start;
  g.transport.start = async (id, spec) => {
    g.queue.cancel(g.route, id);
    return old(id, spec);
  };
  await g.queue.tick(signal);
  assert.equal(g.queue.status(g.route, j2.id).state, "cancelling");
  await g.queue.tick(signal);
  assert.equal(g.queue.status(g.route, j2.id).state, "cancelled");
});
test("corruption rejected; no second execution; truncated final output never published", async (t) => {
  const f = fixture(t);
  const j = f.queue.enqueue(f.route, request);
  await f.queue.tick(signal);
  f.transport.chunk = async () => ({ data: "YWJj", sha256: hash("abc") });
  for (let i = 0; i < 3; i++) {
    f.due();
    await f.queue.tick(signal);
  }
  assert.equal(f.queue.status(f.route, j.id).state, "failed");
  assert.equal(f.queue.status(f.route, j.id).result, null);
});
test("offline before dispatch and deadline", async (t) => {
  const f = fixture(t);
  const j = f.queue.enqueue(f.route, request);
  f.transport.probe = async () => {
    throw Error("offline");
  };
  await f.queue.tick(signal);
  assert.equal(f.queue.status(f.route, j.id).state, "queued");
  f.db.exec("UPDATE jobs SET body=json_set(body,'$.createdAt',1), next=0");
  await f.queue.tick(signal);
  assert.equal(f.queue.status(f.route, j.id).state, "failed");
});
test("real child process cancellation and worker shutdown release the lease", async (t) => {
  const f = fixture(t);
  const fake = path.join(f.base, "fake-render");
  fs.writeFileSync(fake, "#!/bin/sh\nexec sleep 10\n", { mode: 0o700 });
  const worker = new Worker(f.base, () => fake);
  let leases = 0;
  const retain = () => {
    leases++;
    return {
      dispose: async () => {
        leases--;
      },
    };
  };
  const spec = { profile: "blender.orbit" as const, moons: 2, color: "blue" as const, seconds: 1 };
  assert.equal(worker.start(id, spec, retain).state, "running");
  assert.equal(worker.start(id, spec, retain).state, "running");
  assert.equal(leases, 1);
  const second = "job_" + "2".repeat(32);
  assert.equal(worker.start(second, spec, retain).state, "busy");
  assert.equal((await worker.cancel(id)).state, "cancelled");
  assert.equal(leases, 0);
  assert.equal(worker.start(second, spec, retain).state, "running");
  await worker.close();
  assert.equal(leases, 0);
  assert.equal(worker.inspect(second).state, "failed");
});
test("native agent and thread RPC share the same receipt, without sending messages", async (t) => {
  const f = fixture(t);
  const tools = new Map();
  let rpc: any, configure: any;
  const agentCtx = { threadId: "thread_A", projectId: "project_A", signal };
  const ctx = {
    experimental_caller: { kind: "client" },
    experimental_user: { id: "owner" },
    experimental_signal: signal,
  };
  const fake = {
    settings: {
      define: () => ({
        get: async () => ({ routes: f.root + " | host_A | project_A" }),
        onChange() {},
      }),
    },
    storage: { database: () => f.db },
    sdk: {
      threads: { get: async () => ({ environmentId: "env", projectId: "project_A" }) },
      environments: {
        get: async () => ({
          hostId: "primary",
          projectId: "project_A",
          path: f.root,
          status: "ready",
        }),
      },
      system: { config: async () => ({ primaryHostId: "primary" }) },
    },
    hosts: { experimental_client: () => ({}) },
    agents: {
      registerTool: (tool: any) => tools.set(tool.name, tool),
      configure: (cb: any) => {
        configure = cb;
      },
    },
    cli: { register() {} },
    rpc: {
      register: (_: unknown, r: any) => {
        rpc = r;
      },
      experimental_invalidateAll() {},
    },
    background: { service() {} },
  };
  await server(fake as any);
  const selection = {
    environment: { path: f.root },
    project: { id: "project_A" },
    provider: { id: "codex" },
  };
  assert.equal(configure(selection).tools.length, 4);
  assert.equal(configure({ ...selection, project: { id: "project_B" } }).tools.length, 0);
  const r = JSON.parse(await tools.get("compute_start").execute(request, agentCtx));
  assert.equal((await rpc.list({ threadId: "thread_A" }, ctx)).jobs[0].id, r.id);
  assert.equal((await rpc.list({ threadId: "thread_Z" }, ctx)).jobs.length, 0);
  assert.equal((await rpc.cancel({ threadId: "thread_A", jobId: r.id }, ctx)).state, "cancelled");
  assert.equal(
    (await tools.get("compute_start").execute(request, { ...agentCtx, projectId: "other" }))
      .isError,
    true,
  );
});

function testMovie() {
  const word = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const box = (tag: string, ...frames: Buffer[]) => {
    const payload = Buffer.concat(frames);
    return Buffer.concat([word(payload.length + 8), Buffer.from(tag), payload]);
  };
  const stsd = box(
    "stsd",
    word(0),
    word(1),
    word(36),
    Buffer.from("avc1"),
    Buffer.alloc(24),
    word(640 * 65536 + 360),
  );
  const stsz = box("stsz", word(0), word(0), word(60));
  const mdhd = box("mdhd", Buffer.alloc(12), word(1000), word(3000));
  return Buffer.concat([
    box("ftyp", Buffer.from("isom0000")),
    box("mdat", Buffer.alloc(BLOCK * 2, 1)),
    box("moov", box("trak", box("mdia", mdhd, box("minf", box("stbl", stsd, stsz))))),
  ]);
}
test("resume from the verified block after a lost chunk and incomplete write, never re-render", async (t) => {
  const f = fixture(t);
  const movie = testMovie();
  let starts = 0;
  const order: number[] = [];
  f.transport.probe = async () => ({ ...f.driver.probe(), blender: true });
  f.transport.start = async () => {
    starts++;
    return {
      state: "done",
      progress: 100,
      error: null,
      meta: { sha256: hash(movie), size: movie.length },
    };
  };
  f.transport.chunk = async (_, i) => {
    order.push(i);
    if (order.length === 2) throw Error("offline");
    const data = movie.subarray(i * BLOCK, (i + 1) * BLOCK);
    return { data: data.toString("base64"), sha256: hash(data) };
  };
  const job = f.queue.enqueue(f.route, { key: "clip", profile: "blender.orbit" });
  await f.queue.tick(signal);
  await f.queue.tick(signal);
  const p = path.join(f.root, "renders", job.id, "orbit.mp4");
  assert.equal(fs.statSync(p + ".part").size, BLOCK);
  fs.appendFileSync(p + ".part", "uncommitted");
  const q = f.make();
  await q.tick(signal);
  assert.ok(!fs.existsSync(p));
  f.due();
  await q.tick(signal);
  await q.tick(signal);
  assert.equal(q.status(f.route, job.id).state, "completed");
  assert.deepEqual(fs.readFileSync(p), movie);
  assert.deepEqual(order, [0, 1, 1, 2]);
  assert.equal(starts, 1);
});
test("out-of-scope machine cannot run a revoked pending task", async (t) => {
  const f = fixture(t);
  const job = f.queue.enqueue(f.route, request);
  f.revoke();
  await f.queue.tick(signal);
  assert.equal(f.queue.status(f.route, job.id).state, "failed");
  assert.equal(f.driver.inspect(job.id).state, "missing");
});
