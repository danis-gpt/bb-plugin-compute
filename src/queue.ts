import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { JobView } from "./contract.js";
import {
  BLOCK,
  MAX,
  QUEUE_TTL,
  RETAIN,
  RUNTIME,
  type Meta,
  type Report,
  type Request,
  type Spec,
  type Transport,
} from "./protocol.js";
import {
  destination,
  hash,
  JobError,
  message,
  read,
  regular,
  requireSafe,
  snapshot,
  verify,
} from "./files.js";

export type Scope = { threadId: string | null; projectId: string | null; root: string };
export type Route = Scope & { hostId: string };
export type Job = JobView &
  Scope & {
    spec: Spec;
    requestHash: string;
    meta?: Meta;
    failures: number;
    needRelease?: boolean;
    next: number;
    started?: number;
    received?: number;
    blocks?: string[];
  };
type DB = {
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(...args: any[]): unknown;
    get(...args: any[]): unknown;
    all(...args: any[]): unknown[];
  };
};
type Deps = {
  check: (job: Job) => Promise<boolean>;
  transport: (host: string) => Transport;
  change: () => void;
};
const ended = new Set(["completed", "cancelled", "failed"]);
const scopeKey = ({ root, projectId, threadId }: Scope) =>
  hash(JSON.stringify([root, projectId, threadId]));
export function view(j: Job): JobView {
  const { id, profile, hostId, state, progress, createdAt, updatedAt, result, error } = j;
  return { id, profile, hostId, state, progress, createdAt, updatedAt, result, error };
}
const unpack = (row: any): Job | undefined => (row ? JSON.parse(row.body) : undefined);
const failure = (text: string) => new JobError(text);
export class Queue {
  private busy = false;
  constructor(
    private db: DB,
    private hooks: Deps,
  ) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, scope TEXT NOT NULL, request TEXT UNIQUE NOT NULL, host TEXT NOT NULL, state TEXT NOT NULL, created INTEGER NOT NULL, next INTEGER NOT NULL, body TEXT NOT NULL);CREATE INDEX IF NOT EXISTS jobs_scope ON jobs(scope,created);CREATE INDEX IF NOT EXISTS jobs_next ON jobs(next,created);",
    );
  }
  private get(id: string) {
    return unpack(this.db.prepare("SELECT body FROM jobs WHERE id=?").get(id));
  }
  private save(j: Job, delay = 0) {
    j.next = Date.now() + delay;
    const old = this.get(j.id);
    const changed =
      !old ||
      j.state !== old.state ||
      j.progress !== old.progress ||
      j.result !== old.result ||
      j.error !== old.error;
    if (changed) j.updatedAt = Date.now();
    if (ended.has(j.state)) {
      if (j.spec.profile === "data.summary") j.spec = { profile: "data.summary", values: [] };
      delete j.blocks;
      if (!j.needRelease) j.next = Number.MAX_SAFE_INTEGER;
    }
    this.db
      .prepare("UPDATE jobs SET state=?,next=?,body=? WHERE id=?")
      .run(j.state, j.next, JSON.stringify(j), j.id);
    if (changed) this.hooks.change();
  }
  enqueue(route: Route, request: Request) {
    const scope = scopeKey(route);
    const key = hash(JSON.stringify([scope, request.key]));
    const fingerprint = hash(
      JSON.stringify([
        route.hostId,
        request.profile,
        request.seconds ?? 3,
        request.color ?? "blue",
        request.moons ?? 3,
        request.input ?? "",
      ]),
    );
    const existing = unpack(this.db.prepare("SELECT body FROM jobs WHERE request=?").get(key));
    if (existing) {
      requireSafe(existing.requestHash === fingerprint, "Этот ключ уже занят другим запросом.");
      return view(existing);
    }
    const count = this.db
      .prepare(
        "SELECT count(*) AS n FROM jobs WHERE state NOT IN ('completed','failed','cancelled')",
      )
      .get() as { n: number };
    requireSafe(count.n < 20, "Очередь заполнена.");
    const spec = snapshot(route.root, request);
    const now = Date.now();
    const job: Job = {
      ...route,
      id: "job_" + randomUUID().replaceAll("-", ""),
      requestHash: fingerprint,
      profile: spec.profile,
      spec,
      state: "queued",
      progress: 0,
      createdAt: now,
      updatedAt: now,
      next: now,
      error: null,
      result: null,
      failures: 0,
    };
    this.db
      .prepare("INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?)")
      .run(job.id, scope, key, job.hostId, job.state, now, now, JSON.stringify(job));
    this.hooks.change();
    return view(job);
  }
  list(scope: Scope) {
    return this.db
      .prepare("SELECT body FROM jobs WHERE scope=? ORDER BY created DESC,rowid DESC LIMIT 40")
      .all(scopeKey(scope))
      .map((r) => view(unpack(r)!));
  }
  private authorized(scope: Scope, id: string) {
    const j = this.get(id);
    requireSafe(j && scopeKey(j) === scopeKey(scope), "Задание не найдено в этом контексте.");
    return j;
  }
  status(scope: Scope, id: string) {
    return view(this.authorized(scope, id));
  }
  cancel(scope: Scope, id: string) {
    const j = this.authorized(scope, id);
    if (!ended.has(j.state)) {
      j.state = j.started ? "cancelling" : "cancelled";
      j.error = null;
      this.save(j);
    }
    return view(j);
  }
  private blocked(j: Job) {
    return !!this.db
      .prepare(
        "SELECT 1 FROM jobs WHERE host=? AND id<>? AND state IN ('staging','starting','running','unknown','cancelling') LIMIT 1",
      )
      .get(j.hostId, j.id);
  }
  private current(j: Job, signal: AbortSignal) {
    const now = this.get(j.id);
    return !signal.aborted && now?.state === j.state;
  }
  private accept(j: Job, r: Report) {
    if (r.state === "missing" || r.state === "unknown" || r.state === "busy") {
      j.state = "unknown";
      j.error = r.error ?? "Нет подтверждения запуска. Повтор не отправлен.";
      this.save(j, 5000);
      return;
    }
    j.failures = 0;
    j.error = r.error;
    if (r.state === "failed" || r.state === "cancelled") j.state = r.state;
    if (r.state === "running") {
      j.state = "running";
      j.progress = Math.round(r.progress * 0.9);
    }
    if (r.state === "done") {
      requireSafe(r.meta, "Не получен размер результата.");
      j.state = "collecting";
      j.meta = r.meta;
      j.progress = 90;
      j.received = 0;
      j.blocks = [];
    }
    this.save(j, j.state === "running" ? 1000 : 0);
  }
  private async advance(j: Job, signal: AbortSignal) {
    const api = this.hooks.transport(j.hostId);
    if (j.needRelease && j.meta) {
      try {
        if (Date.now() - j.updatedAt > RETAIN || (await api.release(j.id, j.meta.sha256)))
          j.needRelease = false;
      } finally {
        if (!signal.aborted) this.save(j, 60000);
      }
      return;
    }
    if (ended.has(j.state)) return;
    if (!j.started && Date.now() - j.createdAt >= QUEUE_TTL)
      throw failure("Истёк срок ожидания машины.");
    if (j.state === "queued" && this.blocked(j)) {
      this.save(j, 1200);
      return;
    }
    if (j.state === "cancelling") {
      const response = await api.cancel(j.id);
      if (!this.current(j, signal)) return;
      if (
        response.state === "unknown" ||
        response.state === "running" ||
        response.state === "missing"
      ) {
        j.error = "Остановка не подтверждена.";
        this.save(j, 5000);
      } else {
        if (response.state === "failed") j.error = response.error;
        j.state = response.state === "failed" ? "failed" : "cancelled";
        this.removePart(j);
        this.save(j);
      }
      return;
    }
    if (!j.started || j.state === "collecting") {
      const ok = await this.hooks.check(j);
      if (!this.current(j, signal)) return;
      if (!ok) throw failure("Контекст или доступ к машине изменился.");
    }
    if (j.state === "queued" || j.state === "staging") {
      const ready = await api.probe();
      if (!this.current(j, signal)) return;
      if (j.profile === "blender.orbit" && !ready.blender)
        throw failure("Blender 5.3 не найден на выбранной машине.");
      requireSafe(ready.summary || j.profile !== "data.summary", "Расчёт статистики недоступен.");
      const dst = destination(j.root, j.id, j.spec);
      const space = fs.statfsSync(path.dirname(dst.final));
      requireSafe(space.bavail * space.bsize > MAX, "На сервере недостаточно места.");
      // Commit intent before the only mutating dispatch. A lost reply goes to inspect().
      j.state = "starting";
      j.started = Date.now();
      j.error = null;
      j.failures = 0;
      this.save(j);
      const r = await api.start(j.id, j.spec);
      if (!this.current(j, signal)) return;
      if (r.state === "busy") {
        // A definite refusal means no work was reserved.
        j.state = "queued";
        delete j.started;
        this.save(j, 2000);
        return;
      }
      this.accept(j, r);
      return;
    }
    if (j.state === "collecting") {
      requireSafe(Date.now() - j.updatedAt < RETAIN, "Истёк срок получения результата.");
      await this.collect(j, api, signal);
      return;
    }
    const r = await api.inspect(j.id);
    if (!this.current(j, signal)) return;
    if (r.state === "running" && j.started && Date.now() - j.started > RUNTIME + 10000) {
      j.state = "cancelling";
      j.error = "Превышен лимит выполнения.";
      this.save(j);
      return;
    }
    this.accept(j, r);
  }
  private removePart(j: Job) {
    if (!j.received) return;
    try {
      const { part } = destination(j.root, j.id, j.spec);
      regular(part);
      fs.unlinkSync(part);
    } catch {
      /* never follow an unexpected link during cancellation */
    }
  }
  private async collect(j: Job, api: Transport, signal: AbortSignal) {
    const meta = j.meta!;
    const { part, final, relative } = destination(j.root, j.id, j.spec);
    if (fs.existsSync(final)) {
      if (fs.existsSync(part)) {
        const a = fs.lstatSync(final),
          b = fs.lstatSync(part);
        if (a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino) fs.unlinkSync(part);
      }
      verify(read(final), meta, j.spec);
    } else {
      if (!fs.existsSync(part)) {
        fs.writeFileSync(part, "", { flag: "wx", mode: 0o600 });
        j.received = 0;
        j.blocks = [];
      }
      let size = regular(part).size;
      if (size !== (j.received ?? 0)) {
        // Uncommitted tail or truncated partial. Never append past a verified offset.
        const cut = Math.floor(Math.min(size, j.received ?? 0) / BLOCK) * BLOCK;
        fs.truncateSync(part, cut);
        j.received = cut;
        j.blocks = j.blocks?.slice(0, cut / BLOCK) ?? [];
      }
      let offset = j.received ?? 0;
      if (offset < meta.size) {
        const chunk = await api.chunk(j.id, Math.floor(offset / BLOCK));
        if (!this.current(j, signal)) return;
        const data = Buffer.from(chunk.data, "base64");
        if (data.length !== Math.min(BLOCK, meta.size - offset) || hash(data) !== chunk.sha256) {
          if (j.failures >= 2) throw failure("Повторное повреждение блока.");
          throw Error("Invalid chunk");
        }
        destination(j.root, j.id, j.spec);
        requireSafe(regular(part).size === offset, "Изменён промежуточный файл.");
        const fd = fs.openSync(
          part,
          fs.constants.O_WRONLY | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0),
        );
        try {
          requireSafe(fs.writeSync(fd, data) === data.length, "Неполная запись блока.");
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        j.blocks!.push(chunk.sha256);
        offset += data.length;
        j.received = offset;
        j.failures = 0;
        j.error = null;
        j.progress = Math.min(99, 90 + Math.floor((10 * offset) / meta.size));
        this.save(j);
        if (offset < meta.size) return;
      }
      const bytes = read(part);
      verify(bytes, meta, j.spec);
      // Atomic no-clobber publication in the same directory. Reconcile a crash
      // between link and unlink by comparing inode numbers on the next tick.
      fs.linkSync(part, final);
      fs.unlinkSync(part);
    }
    j.result = relative;
    j.progress = 100;
    j.state = "completed";
    j.error = null;
    j.needRelease = true;
    this.save(j);
  }
  async tick(signal: AbortSignal) {
    if (this.busy || signal.aborted) return;
    this.busy = true;
    try {
      const row = this.db
        .prepare("SELECT body FROM jobs WHERE next<=? ORDER BY next,created,rowid LIMIT 1")
        .get(Date.now());
      const j = unpack(row);
      if (!j) return;
      try {
        if (j.state === "queued" && !this.blocked(j)) {
          j.state = "staging";
          this.save(j);
        }
        await this.advance(j, signal);
      } catch (e) {
        if (signal.aborted || !this.current(j, signal) || ended.has(j.state)) return;
        if (e instanceof JobError) {
          j.state = "failed";
          j.error = message(e);
          this.removePart(j);
          this.save(j);
          return;
        }
        j.failures++;
        if (j.state === "starting" || j.state === "running") j.state = "unknown";
        if (j.state === "staging") j.state = "queued";
        if (j.state === "collecting" && j.failures > 10) {
          const r = await this.hooks
            .transport(j.hostId)
            .inspect(j.id)
            .catch(() => null);
          if (!this.current(j, signal)) return;
          if (r?.state === "failed" || r?.state === "missing") {
            j.state = "failed";
            j.error = r.error ?? "Результат утрачен.";
            this.removePart(j);
            this.save(j);
            return;
          }
        }
        j.error =
          j.state === "unknown"
            ? "Проверяем состояние. Повторный запуск исключён."
            : j.state === "collecting"
              ? "Ожидание продолжения передачи."
              : "Ожидание ответа машины.";
        this.save(j, Math.min(15000, 1000 * 2 ** Math.min(j.failures, 4)));
      }
    } finally {
      this.busy = false;
    }
  }
}
