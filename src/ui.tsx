import { useEffect, useRef, useState } from "react";
import {
  experimental_copyToClipboard as copyToClipboard,
  experimental_FileLink as FileLink,
  experimental_showErrorToast as showErrorToast,
  experimental_useRpcMutation as useRpcMutation,
  experimental_useRpcQuery as useRpcQuery,
  useRealtimeConnectionState,
  type ExperimentalThreadHeaderRowProps,
} from "@get-bb/plugin-sdk/app";
import { rpcContract } from "./contract.js";
import type { JobView } from "./contract.js";

const terminal = new Set(["completed", "failed", "cancelled"]);
const labels: Record<string, string> = {
  queued: "В очереди",
  staging: "Подготовка",
  starting: "Запуск",
  running: "Выполнение",
  collecting: "Получение результата",
  cancelling: "Отмена запрошена",
  unknown: "Требуется сверка",
  completed: "Готово",
  failed: "Ошибка",
  cancelled: "Отменено",
};
const button =
  "inline-flex shrink-0 items-center justify-center rounded-md border border-border px-2 py-1 text-xs font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";
const clock = new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit" });
const fullDate = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "medium" });

function date(value: number, full = false) {
  return Number.isFinite(value) && Number.isFinite(new Date(value).getTime())
    ? (full ? fullDate : clock).format(value)
    : "—";
}

function duration(job: JobView, now: number) {
  const end = terminal.has(job.state) ? job.updatedAt : now;
  if (!Number.isFinite(end) || !Number.isFinite(job.createdAt)) return "—";
  const minutes = Math.floor(Math.max(0, end - job.createdAt) / 60_000);
  return minutes < 1
    ? "меньше минуты"
    : minutes < 60
      ? `${minutes} мин`
      : `${Math.floor(minutes / 60)} ч ${minutes % 60} мин`;
}

// Result paths are project-relative. Never manufacture a host path using the
// worker's hostId: the collected result belongs to the server-side workspace.
function safeRelativePath(path: string) {
  return (
    path.length > 0 &&
    !/[\\\u0000-\u001f\u007f:]/.test(path) &&
    !path.startsWith("/") &&
    path.split("/").every((part) => part !== ".." && part !== "." && part !== "")
  );
}

function Result({ path, environmentId }: { path: string; environmentId?: string }) {
  const [feedback, setFeedback] = useState("");
  const [copying, setCopying] = useState(false);
  const copyLock = useRef(false);
  return (
    <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2">
      <span className="text-xs text-muted-foreground">Результат</span>
      {environmentId && safeRelativePath(path) ? (
        <FileLink
          target={{ kind: "workspace", environmentId, path }}
          className="min-w-0 flex-1 break-all font-mono text-xs text-foreground underline decoration-border underline-offset-4 hover:decoration-current focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          title="Открыть результат в BB"
        >
          {path}
        </FileLink>
      ) : (
        <code className="min-w-0 flex-1 break-all text-xs">{path}</code>
      )}
      <button
        type="button"
        className={button}
        disabled={copying}
        aria-label={`Скопировать путь ${path}`}
        onClick={async () => {
          if (copyLock.current) return;
          copyLock.current = true;
          setCopying(true);
          const ok = await copyToClipboard({ text: path });
          setFeedback(ok ? "Путь скопирован" : "Не удалось скопировать. Выделите путь вручную.");
          copyLock.current = false;
          setCopying(false);
        }}
      >
        Копировать путь
      </button>
      {feedback && (
        <span className="w-full text-xs text-muted-foreground" role="status">
          {feedback}
        </span>
      )}
    </div>
  );
}

function Job({
  job,
  threadId,
  environmentId,
  now,
}: {
  job: JobView;
  threadId: string;
  environmentId?: string;
  now: number;
}) {
  const cancel = useRpcMutation({ contract: rpcContract, method: "cancel" });
  const lock = useRef(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [cancelError, setCancelError] = useState(false);
  // Do not optimistically claim that a process stopped. Invalidation supplies
  // the confirmed state; the acknowledgement only disables repeated clicks.
  const isTerminal = terminal.has(job.state);
  const cancellationRequested = job.state === "cancelling" || (acknowledged && !isTerminal);
  const known = Object.hasOwn(labels, job.state);
  const uncertain = job.state === "unknown" || !known;
  const percent = Number.isFinite(job.progress)
    ? Math.round(Math.max(0, Math.min(100, job.progress)))
    : 0;
  const showProgress = !isTerminal && !uncertain && !cancellationRequested;
  const label = cancellationRequested ? labels.cancelling : (labels[job.state] ?? labels.unknown);

  return (
    <article className="min-w-0 px-3 py-3" aria-label={`${job.profile}, ${label}`}>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span
            aria-hidden="true"
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${job.state === "failed" ? "bg-destructive" : isTerminal ? "bg-muted-foreground" : "bg-primary"}`}
          />
          <span className="min-w-0 truncate text-sm font-medium" title={job.profile}>
            {job.profile === "blender.orbit"
              ? "Blender · Орбита"
              : job.profile === "data.summary"
                ? "Сводка данных"
                : job.profile}
          </span>
          <span
            role="status"
            className={`shrink-0 text-xs ${job.state === "failed" ? "text-destructive" : "text-muted-foreground"}`}
          >
            {label}
          </span>
        </div>
        {!isTerminal && (
          <button
            type="button"
            className={button}
            disabled={cancel.isPending || cancellationRequested || !known}
            aria-label={`Отменить задание ${job.id}`}
            onClick={async () => {
              if (lock.current || acknowledged) return;
              lock.current = true;
              setCancelError(false);
              try {
                await cancel.mutate({ threadId, jobId: job.id });
                setAcknowledged(true);
              } catch (error) {
                setCancelError(true);
                showErrorToast({ error, fallbackMessage: "Не удалось запросить отмену" });
              } finally {
                lock.current = false;
              }
            }}
          >
            {cancel.isPending
              ? "Отправка…"
              : cancellationRequested
                ? "Ожидаем остановки"
                : "Отменить"}
          </button>
        )}
      </div>
      {showProgress && (
        <div className="mt-2 flex items-center gap-2">
          <div
            role="progressbar"
            aria-label={`Прогресс: ${label}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-valuetext={`${label}, ${percent}%`}
            className="h-1 flex-1 overflow-hidden rounded-full bg-muted"
          >
            <div className="h-full rounded-full bg-primary" style={{ width: `${percent}%` }} />
          </div>
          <span className="w-9 text-right text-xs tabular-nums text-muted-foreground">
            {percent}%
          </span>
        </div>
      )}
      <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <time
          dateTime={
            Number.isFinite(job.createdAt) && Number.isFinite(new Date(job.createdAt).getTime())
              ? new Date(job.createdAt).toISOString()
              : undefined
          }
          title={date(job.createdAt, true)}
        >
          {date(job.createdAt)} · {duration(job, now)}
        </time>
        <span className="max-w-full truncate font-mono" title={`Задание: ${job.id}`}>
          #{job.id}
        </span>
        <span className="max-w-full truncate" title={`Машина: ${job.hostId}`}>
          Машина: {job.hostId}
        </span>
      </div>
      {(uncertain || cancellationRequested) && (
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
          {uncertain
            ? "Состояние процесса не подтверждено. Это не означает, что он остановлен."
            : "Запрос принят. Отмена завершится после подтверждения остановки на машине."}
        </p>
      )}
      {cancelError && !isTerminal && !cancellationRequested && (
        <p className="mt-2 text-xs text-destructive" role="alert">
          Отмена не подтверждена. Обновите состояние перед повторной попыткой.
        </p>
      )}
      {job.error && (
        <p className="mt-2 max-h-24 overflow-y-auto whitespace-pre-wrap break-words text-xs leading-relaxed text-destructive">
          {job.error}
        </p>
      )}
      {job.state === "completed" && job.result && (
        <Result key={job.result} path={job.result} environmentId={environmentId} />
      )}
      {job.state === "completed" && !job.result && (
        <p className="mt-2 text-xs text-muted-foreground">
          Задача завершена, путь результата пока не получен.
        </p>
      )}
      <span className="sr-only">Обновлено {date(job.updatedAt, true)}</span>
    </article>
  );
}

export function ComputeThread({ threadId, environment }: ExperimentalThreadHeaderRowProps) {
  const query = useRpcQuery({ contract: rpcContract, method: "list", input: { threadId } });
  const connection = useRealtimeConnectionState();
  const [showAll, setShowAll] = useState(false);
  const [now, setNow] = useState(Date.now);
  const jobs: JobView[] = query.data?.jobs ?? [];
  const active = jobs.filter((job) => !terminal.has(job.state));
  const hasActive = active.length > 0;
  useEffect(() => {
    if (!hasActive) return;
    setNow(Date.now());
    // Local elapsed-time display only. Server invalidations refresh the list.
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [hasActive]);

  // No skeleton/banner in ordinary threads without compute jobs.
  if (jobs.length === 0 && !query.error) return null;
  const current = active[0] ?? jobs[0];
  const history = jobs.filter((job) => job.id !== current?.id);
  const visible = showAll ? history : history.slice(0, 5);
  return (
    <section
      className="mx-3 my-2 min-w-0 overflow-hidden rounded-lg border border-border bg-card text-card-foreground"
      aria-label="BB Compute"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        <h2 className="text-xs font-semibold tracking-wide">
          Вычисления{" "}
          <span className="ml-1 font-normal text-muted-foreground">
            {hasActive ? `· активных: ${active.length}` : "· BB Compute"}
          </span>
        </h2>
        <button
          type="button"
          className={`${button} border-transparent py-0.5`}
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          {query.isFetching ? "Обновление…" : "Обновить"}
        </button>
      </div>
      {(query.error || connection !== "connected") && (
        <p className="px-3 pt-2 text-xs leading-relaxed text-muted-foreground" role="status">
          {query.error ? "Не удалось обновить задания." : "Связь с BB восстанавливается."}
          {jobs.length > 0
            ? " Показано последнее полученное состояние."
            : " Попробуйте обновить список."}
        </p>
      )}
      {current && (
        <Job
          key={current.id}
          job={current}
          threadId={threadId}
          environmentId={environment?.id}
          now={now}
        />
      )}
      {history.length > 0 && (
        <details className="border-t border-border">
          <summary className="cursor-pointer px-3 py-2 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
            Все задания треда · {jobs.length}
          </summary>
          <div className="max-h-80 overflow-y-auto overscroll-contain">
            <ul className="m-0 list-none divide-y divide-border p-0">
              {visible.map((job) => (
                <li key={job.id}>
                  <Job job={job} threadId={threadId} environmentId={environment?.id} now={now} />
                </li>
              ))}
            </ul>
            {history.length > 5 && (
              <button
                type="button"
                className={`${button} m-3`}
                onClick={() => setShowAll((value) => !value)}
              >
                {showAll ? "Свернуть историю" : `Показать ещё · ${history.length - 5}`}
              </button>
            )}
          </div>
        </details>
      )}
    </section>
  );
}
