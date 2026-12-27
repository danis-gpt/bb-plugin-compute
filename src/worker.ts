import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import { idSchema } from "./contract.js";
import { dir, hash, read, regular, requireSafe, summarize, verify } from "./files.js";
import { BLOCK, MAX, RETAIN, RUNTIME, filename, type Spec, type Report } from "./protocol.js";
import { ORBIT } from "./orbit.js";

type RecordFile = Report & {
  saved: number;
  profile: Spec["profile"];
  pid?: number;
  released?: boolean;
};
type Lease = { dispose: () => Promise<void> };
type Active = {
  id: string;
  progress: number;
  child: ChildProcess;
  reason?: "cancelled" | "timeout" | "disposed";
  finished: Promise<void>;
};
const report = (state: Report["state"], error: string | null = null, progress = 0): Report => ({
  state,
  error,
  progress,
  meta: null,
});
const files = ["scene.py", "params.json", "orbit.mp4", "summary.json"];
function blenderPath() {
  const candidates =
    process.platform === "win32"
      ? [
          path.join(
            process.env.ProgramFiles || "C:\\Program Files",
            "Blender Foundation",
            "Blender 5.3",
            "blender.exe",
          ),
        ]
      : process.platform === "darwin"
        ? ["/Applications/Blender.app/Contents/MacOS/Blender"]
        : ["/usr/bin/blender", "/opt/blender/blender"];
  return candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
}
export class Worker {
  private active?: Active;
  private closed = false;
  private lastSweep = 0;
  readonly root: string;
  constructor(
    root: string,
    private readonly findBlender = blenderPath,
  ) {
    this.root = dir(path.join(dir(root), "compute-v1"), true);
  }
  probe() {
    return {
      platform: process.platform,
      cores: os.availableParallelism(),
      blender: !!this.findBlender(),
      summary: true,
    };
  }
  private location(id: string) {
    return path.join(this.root, idSchema.parse(id));
  }
  private record(id: string): RecordFile | undefined {
    const loc = this.location(id);
    if (!fs.existsSync(loc)) return;
    const file = path.join(dir(loc), "job.json");
    if (!fs.existsSync(file))
      return {
        ...report("unknown", "Не найден журнал запуска."),
        profile: "blender.orbit",
        saved: 0,
      };
    return JSON.parse(read(file, 4096).toString("utf8"));
  }
  private save(
    id: string,
    record: Report,
    profile: Spec["profile"],
    pid?: number,
    released = false,
  ) {
    const folder = dir(this.location(id));
    const tmp = path.join(folder, "job.tmp");
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    fs.writeFileSync(
      tmp,
      JSON.stringify({ ...record, profile, pid, released, saved: Date.now() }),
      { flag: "wx", mode: 0o600, flush: true },
    );
    fs.renameSync(tmp, path.join(folder, "job.json"));
  }
  private purge(id: string) {
    const folder = dir(this.location(id));
    for (const name of files) {
      try {
        fs.unlinkSync(path.join(folder, name));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
  }
  private sweep() {
    if (Date.now() - this.lastSweep < 60000) return;
    this.lastSweep = Date.now();
    for (const id of fs.readdirSync(this.root)) {
      if (!idSchema.safeParse(id).success || this.active?.id === id) continue;
      const rec = this.record(id);
      if (
        !rec ||
        rec.released ||
        rec.state === "unknown" ||
        rec.state === "running" ||
        Date.now() - rec.saved < RETAIN
      )
        continue;
      this.purge(id);
      this.save(
        id,
        report("failed", "Срок хранения файла на машине истёк."),
        rec.profile,
        undefined,
        true,
      );
    }
  }
  inspect(id: string): Report {
    const rec = this.record(id);
    if (!rec) return report("missing");
    const { state, error, progress, meta } = rec;
    if (state === "running") {
      if (this.active?.id !== id)
        return report("unknown", "После прерывания состояние процесса неизвестно.");
      return report("running", null, this.active.progress);
    }
    return { state, error, progress, meta };
  }
  start(id: string, spec: Spec, retain: () => Lease): Report {
    if (this.closed) throw Error("Worker disposed");
    if (this.record(id)) return this.inspect(id);
    if (this.active) return report("busy", "Машина занята.");
    this.sweep();
    const folder = this.location(id);
    fs.mkdirSync(folder, { mode: 0o700 });
    this.save(id, report("running"), spec.profile);
    const output = path.join(folder, filename(spec.profile));
    const finish = (bad?: Report) => {
      let result = bad;
      if (!result) {
        try {
          const data = read(output);
          const meta = { size: data.length, sha256: hash(data) };
          verify(data, meta, spec);
          result = { ...report("done", null, 100), meta };
        } catch {
          result = report("failed", "Файл не прошёл проверку, отсутствует или больше 64 МиБ.");
        }
      }
      this.save(id, result, spec.profile);
      if (result.state !== "done") {
        try {
          this.purge(id);
        } catch {
          /* retry on sweep */
        }
      }
      return result;
    };
    let lease: Lease | undefined;
    try {
      if (spec.profile === "data.summary") {
        fs.writeFileSync(output, JSON.stringify(summarize(spec.values), null, 2) + "\n", {
          flag: "wx",
          mode: 0o600,
        });
        return finish();
      }
      const executable = this.findBlender();
      if (!executable) return finish(report("failed", "Blender 5.3 не найден."));
      const space = fs.statfsSync(folder);
      if (space.bavail * space.bsize < MAX * 2)
        return finish(report("failed", "На машине мало свободного места."));
      fs.writeFileSync(path.join(folder, "scene.py"), ORBIT, { flag: "wx", mode: 0o600 });
      fs.writeFileSync(path.join(folder, "params.json"), JSON.stringify(spec), {
        flag: "wx",
        mode: 0o600,
      });
      lease = retain();
      // Only the bundled Blender program can run. No user code, shell or external .blend.
      const child = spawn(
        executable,
        [
          "--background",
          "--factory-startup",
          "--disable-autoexec",
          "-t",
          "2",
          "--python-exit-code",
          "1",
          "--python",
          "scene.py",
        ],
        { cwd: folder, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
      );
      let resolve!: () => void;
      const finished = new Promise<void>((done) => {
        resolve = done;
      });
      const active: Active = { id, child, progress: 0, finished };
      this.active = active;
      let tail = "";
      const log = (chunk: Buffer) => {
        tail = (tail + chunk.toString()).slice(-2048);
        for (const match of tail.matchAll(/Video append frame (\d+)/g)) {
          active.progress = Math.min(
            99,
            Math.max(active.progress, Math.floor((Number(match[1]) * 100) / (spec.seconds * 20))),
          );
        }
      };
      child.stdout.on("data", log);
      child.stderr.on("data", log);
      child.on("error", () => {
        /* close follows a failed spawn */
      });
      const timeout = setTimeout(() => this.stop(active, "timeout"), RUNTIME);
      child.once("close", (code) => {
        clearTimeout(timeout);
        try {
          const bad =
            active.reason === "cancelled"
              ? report("cancelled")
              : active.reason === "timeout"
                ? report("failed", "Истёк лимит рендера.")
                : active.reason === "disposed"
                  ? report("failed", "Служба машины остановлена.")
                  : code !== 0
                    ? report(
                        "failed",
                        "Blender завершился с ошибкой. Проверьте версию 5.3 и свободное место.",
                      )
                    : undefined;
          finish(bad);
        } catch {
          /* a missing durable receipt must not cause a second launch */
        } finally {
          this.active = undefined;
          resolve();
          void lease?.dispose().catch(() => {});
        }
      });
      try {
        this.save(id, report("running"), spec.profile, child.pid);
      } catch {
        this.stop(active, "disposed");
      }
      return report("running");
    } catch {
      void lease?.dispose().catch(() => {});
      return finish(report("failed", "Не удалось подготовить процесс на машине."));
    }
  }
  private stop(a: Active, why: Active["reason"]) {
    if (this.active !== a || a.reason) return;
    a.reason = why;
    // This fixed profile starts a single process; its encoder is in-process.
    a.child.kill("SIGTERM");
    setTimeout(() => {
      if (this.active === a) a.child.kill("SIGKILL");
    }, 1500).unref();
  }
  async cancel(id: string) {
    const active = this.active;
    if (active?.id === id) {
      this.stop(active, "cancelled");
      await active.finished;
    }
    const r = this.inspect(id);
    if (r.state === "unknown") return r;
    if (r.state === "missing") fs.mkdirSync(this.location(id), { mode: 0o700 });
    if (r.state === "done" || r.state === "missing") {
      this.save(id, report("cancelled"), this.record(id)?.profile ?? "blender.orbit");
      this.purge(id);
    }
    return this.inspect(id);
  }
  chunk(id: string, index: number) {
    const rec = this.record(id);
    const offset = BLOCK * index;
    requireSafe(
      rec?.state === "done" &&
        !rec.released &&
        rec.meta &&
        index >= 0 &&
        Number.isInteger(index) &&
        offset < rec.meta.size,
      "Нет такого блока.",
    );
    const target = path.join(dir(this.location(id)), filename(rec.profile));
    requireSafe(regular(target).size === rec.meta.size, "Размер изменился.");
    const data = Buffer.alloc(Math.min(BLOCK, rec.meta.size - offset));
    const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      requireSafe(
        fs.readSync(fd, data, 0, data.length, offset) === data.length,
        "Ошибка чтения блока.",
      );
    } finally {
      fs.closeSync(fd);
    }
    return { data: data.toString("base64"), sha256: hash(data) };
  }
  release(id: string, sha256: string) {
    const r = this.record(id);
    if (r?.state !== "done" || r.meta?.sha256 !== sha256) return false;
    if (!r.released) {
      this.purge(id);
      this.save(id, this.inspect(id), r.profile, undefined, true);
    }
    return true;
  }
  async close() {
    this.closed = true;
    const a = this.active;
    if (a) {
      this.stop(a, "disposed");
      await a.finished;
    }
  }
}
