import { strict as assert } from "node:assert";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import fs from "node:fs";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
assert.equal(process.cwd(), "/lab");
const cwd = "/lab/project",
  local = "http://127.0.0.1:46547";
const env = { ...process.env, BB_DATA_DIR: "/lab/bb", BB_SERVER_URL: local };
const cli = async (...args) =>
  (await promisify(execFile)("bb", args, { cwd, env, timeout: 85000 })).stdout.trim();
const json = async (...args) => JSON.parse(await cli(...args, "--json"));
const compute = (...args) => json("compute", ...args);
let last = "",
  stage = "";
const check = (title) => {
  stage = title;
  console.log("CHECK", stage);
};
async function main() {
  for (const port of [46547, 46548]) {
    const probe = net.createServer().listen(port, "127.0.0.1");
    await once(probe, "listening");
    await new Promise((resolve) => probe.close(resolve));
  }
  const version = await cli("--version");
  assert.ok(["0.52.0", "0.52.1"].includes(version), "Unsupported BB test version");
  const app = spawn(
    "bb-app",
    [
      "--no-in-app-updates",
      "--server-port",
      "46547",
      "--host-daemon-port",
      "46548",
      "--data-dir",
      env.BB_DATA_DIR,
    ],
    { env: process.env },
  );
  const watch = (b) => {
    last = (last + b).slice(-1200);
  };
  app.stdout.on("data", watch);
  app.stderr.on("data", watch);
  check("boot isolated BB");
  for (let i = 0; ; i++) {
    if (app.exitCode !== null || i > 100) throw Error("BB failed to start");
    if (
      await fetch(local + "/health").then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
    await delay(300);
  }
  let host;
  for (let n = 0; n < 28 && !host; n++) {
    host = (await json("settings", "show")).primaryHostId;
    if (!host) await delay(400);
  }
  assert.ok(host);
  const ref = process.env.BB_TEST_GIT_REF;
  if (ref) assert.match(ref, /^(?:v\d+\.\d+\.\d+|[a-f0-9]{40})$/);
  const source = ref
    ? `git:https://github.com/danis-gpt/bb-plugin-compute.git@${ref}`
    : "/lab/plugin";
  check("install plugin from " + source);
  await cli("plugin", "install", source, "--yes", "--json");
  const installed = (await json("plugin", "list")).plugins.find((p) => p.id === "compute");
  assert.equal(installed?.status, "running", installed?.statusDetail);
  if (ref) {
    const details = JSON.stringify(await json("plugin", "source", "compute"));
    assert.ok(details.includes("danis-gpt/bb-plugin-compute"));
    assert.ok(details.includes(ref));
    console.log("Source revisions", [...new Set(details.match(/[a-f0-9]{40}\b/g))]);
  }
  check("deny by default");
  await assert.rejects(() => compute("start", "data.summary"));
  check("configure one workspace");
  await cli("plugin", "config", "compute", "set", "routes", cwd + " | " + host);
  check("host RPC");
  assert.ok((await compute("hosts")).some((h) => h.id === host));
  const probe = await compute("probe");
  assert.equal(probe.hostId, host);
  assert.equal(probe.summary, true);
  check("queue, verify and collect");
  fs.writeFileSync(cwd + "/compute-input/test.json", "[2,5,8]");
  const args = [
    "start",
    "data.summary",
    "--input",
    "compute-input/test.json",
    "--key",
    "integration",
  ];
  const job = await compute(...args);
  assert.equal((await compute(...args)).id, job.id);
  let status;
  for (let i = 0; i < 20; i++) {
    status = await compute("status", job.id);
    if (["completed", "failed"].includes(status.state)) break;
    await delay(300);
  }
  assert.equal(status.state, "completed", JSON.stringify(status));
  assert.equal(JSON.parse(fs.readFileSync(cwd + "/" + status.result)).mean, 5);
  check("persistence and idempotency after plugin reload");
  await cli("plugin", "reload", "compute");
  assert.equal((await compute(...args)).id, job.id);
  assert.equal((await compute("list")).length, 1);
  await assert.rejects(() => compute("start", "data.summary", "--input", "../bad.json"));
  check("synthetic scheduled thread, no provider turn or credentials");
  const project = await json(
    "project",
    "create",
    "--name",
    "Test Compute",
    "--root",
    cwd,
    "--machine",
    host,
  );
  const projectId = project.id ?? project.project.id;
  const environment = await json(
    "environment",
    "create",
    "--project",
    projectId,
    "--machine",
    host,
    "--provider",
    "project-checkout",
    "--inputs",
    JSON.stringify({ path: cwd }),
  );
  const thread = await json(
    "thread",
    "spawn",
    "--project",
    projectId,
    "--environment",
    environment.id,
    "--provider",
    "codex",
    "--send-at",
    "7d",
    "--prompt",
    "Offline fixture",
  );
  assert.ok(thread.id);
  console.log(
    "fixture",
    thread.id,
    thread.environmentId,
    thread.projectId === projectId,
    environment.id,
    environment.status,
  );
  if (!thread.environmentId) {
    const actual = await json("thread", "show", thread.id);
    console.log("env", actual.environmentId, actual.thread?.environmentId);
  }
  env.BB_THREAD_ID = thread.id;
  env.BB_PROJECT_ID = projectId;
  const scoped = await compute("start", "data.summary", "--key", "thread-fixture");
  const read = async () =>
    await (
      await fetch(local + "/api/v1/plugins/compute/rpc/list", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ threadId: thread.id }),
      })
    ).json();
  for (let i = 0; i < 20; i++) {
    if ((await read()).result?.jobs?.[0]?.state === "completed") break;
    await delay(400);
  }
  const history = await read();
  assert.equal(history.result?.jobs?.[0]?.id, scoped.id, JSON.stringify(history));
  assert.equal(history.result?.jobs?.[0]?.state, "completed");
  assert.equal(history.result?.jobs?.length, 1);
  assert.notEqual(job.id, scoped.id);
  console.log("PASS thread RPC", thread.id);
  if (process.env.BB_TEST_BROWSER === "1") await delay(120000);
  delete env.BB_THREAD_ID;
  delete env.BB_PROJECT_ID;
  await cli("plugin", "disable", "compute");
  assert.ok((await fetch(local + "/health")).ok);
  console.log("PASS BB", version);
}
main().then(
  () => process.exit(0),
  (e) => {
    const safe = (s) =>
      String(s ?? "")
        .replace(/[a-zA-Z0-9_-]{38,}/g, "[omitted]")
        .slice(-900);
    console.error("FAIL", stage, safe(e.message), safe(e.stdout), safe(e.stderr), safe(last));
    process.exit(1);
  },
);
