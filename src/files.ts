import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { idSchema } from "./contract.js";
import { filename, numSchema, type Request, type Spec, type Meta, MAX } from "./protocol.js";

export const hash = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
export class JobError extends Error {}
export function requireSafe(condition: unknown, message: string): asserts condition {
  if (!condition) throw new JobError(message);
}
export function message(e: unknown) {
  return e instanceof JobError
    ? e.message
    : "Ошибка доступа к данным задания. Проверьте место на диске и права.";
}
export function dir(p: string, create = false) {
  const full = path.resolve(p);
  if (create && !fs.existsSync(full)) fs.mkdirSync(full, { mode: 0o700 });
  const info = fs.lstatSync(full);
  requireSafe(
    info.isDirectory() && !info.isSymbolicLink() && fs.realpathSync.native(full) === full,
    "Задан непрямой путь к каталогу.",
  );
  return full;
}
export function allowedRoot(cwd: string, roots: string[]) {
  requireSafe(
    path.isAbsolute(cwd) && cwd === path.resolve(cwd),
    "Ожидается абсолютный путь к проекту.",
  );
  requireSafe(
    roots.some(
      (root) =>
        path.isAbsolute(root) &&
        path.resolve(root) !== path.parse(root).root &&
        (path.resolve(root) === cwd || cwd.startsWith(path.resolve(root) + path.sep)),
    ),
    "Проект вне разрешённых каталогов Compute.",
  );
  return dir(cwd);
}
export function regular(p: string, limit = MAX) {
  const st = fs.lstatSync(p);
  requireSafe(
    st.isFile() && st.nlink === 1 && st.size <= limit && !st.isSymbolicLink(),
    "Ожидался обычный файл допустимого размера.",
  );
  return st;
}
export function read(p: string, limit = MAX) {
  regular(p, limit);
  const fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const info = fs.fstatSync(fd);
    requireSafe(info.isFile() && info.nlink === 1 && info.size <= limit, "Входной файл изменился.");
    const contents = Buffer.alloc(info.size);
    requireSafe(fs.readSync(fd, contents, 0, info.size, 0) === info.size, "Чтение прервано.");
    return contents;
  } finally {
    fs.closeSync(fd);
  }
}
export function snapshot(root: string, r: Request): Spec {
  if (r.profile === "blender.orbit") {
    requireSafe(!r.input, "Профиль «Орбита» принимает только параметры.");
    return {
      profile: r.profile,
      color: r.color ?? "blue",
      moons: r.moons ?? 3,
      seconds: r.seconds ?? 3,
    };
  }
  requireSafe(
    r.moons === undefined && !r.seconds && !r.color,
    "Для статистики допустим только input.",
  );
  let values = [1, 2, 3, 4, 5];
  if (r.input) {
    requireSafe(
      /^compute-input\/[a-zA-Z0-9][\w-]{0,60}\.json$/.test(r.input),
      "Недопустимое имя входа.",
    );
    const input = dir(path.join(root, "compute-input"));
    const bytes = read(path.join(input, path.basename(r.input)), 128 * 1024);
    try {
      values = numSchema.parse(JSON.parse(bytes.toString("utf8")));
    } catch {
      throw new JobError("Ожидается JSON-массив из 1–16384 чисел в пределах ±10¹².");
    }
  }
  return { profile: r.profile, values };
}
export function summarize(values: number[]) {
  const n = values.length;
  const sum = values.reduce((s, v) => s + v, 0);
  const mean = sum / n;
  return {
    count: n,
    min: Math.min(...values),
    max: Math.max(...values),
    sum,
    mean,
    variance: values.reduce((s, v) => s + (v - mean) ** 2, 0) / n,
  };
}
export function destination(root: string, id: string, spec: Spec) {
  idSchema.parse(id);
  const folder = dir(
    path.join(dir(root), spec.profile === "blender.orbit" ? "renders" : "compute-results"),
    true,
  );
  const dest = dir(path.join(folder, id), true);
  const final = path.join(dest, filename(spec.profile));
  return { final, part: final + ".part", relative: path.relative(root, final) };
}
export function verify(buf: Buffer, meta: Meta, spec: Spec) {
  requireSafe(
    buf.length === meta.size && meta.sha256 === hash(buf),
    "Контрольная сумма результата не совпала.",
  );
  if (spec.profile === "data.summary") {
    requireSafe(
      buf.toString() === JSON.stringify(summarize(spec.values), null, 2) + "\n",
      "Статистика не соответствует входным данным.",
    );
  } else {
    // The fixed Blender preset produces a single AVC track in an ordinary
    // MP4 with 32-bit atom lengths. Do not search for signatures inside mdat.
    const atom = (b: Buffer, tag: string, min: number) => {
      let match: Buffer | undefined;
      for (let offset = 0; offset < b.length; ) {
        requireSafe(offset + 8 <= b.length, "Оборван заголовок MP4.");
        const len = b.readUInt32BE(offset);
        requireSafe(len >= 8 && offset + len <= b.length, "Повреждена структура MP4.");
        if (b.toString("ascii", offset + 4, offset + 8) === tag) {
          requireSafe(!match, "Повтор раздела MP4.");
          match = b.subarray(offset, offset + len);
        }
        offset += len;
      }
      requireSafe(match && match.length >= min, "Отсутствует раздел MP4.");
      return match;
    };
    const child = (b: Buffer, tag: string, min = 8) => atom(b.subarray(8), tag, min);
    atom(buf, "ftyp", 16);
    atom(buf, "mdat", 9);
    const movie = atom(buf, "moov", 8);
    const media = child(child(movie, "trak"), "mdia");
    const table = child(child(media, "minf"), "stbl");
    const descriptor = child(table, "stsd", 52);
    const count = child(table, "stsz", 20).readUInt32BE(16);
    const timing = child(media, "mdhd", 28);
    const timescale = timing.readUInt32BE(20);
    requireSafe(
      descriptor.readUInt32BE(12) === 1 &&
        descriptor.toString("ascii", 20, 24) === "avc1" &&
        descriptor.readUInt16BE(48) === 640 &&
        descriptor.readUInt16BE(50) === 360,
      "Неверный формат видео.",
    );
    requireSafe(
      count === spec.seconds * 20 &&
        timing[8] === 0 &&
        timescale > 0 &&
        timing.readUInt32BE(24) === timescale * spec.seconds,
      "Кадры или длительность видео не совпадают.",
    );
  }
}
