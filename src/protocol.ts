import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { idSchema, profileSchema } from "./contract.js";

export const MAX = 64 * 1024 * 1024;
export const BLOCK = 256 * 1024;
export const RUNTIME = 15 * 60_000;
export const QUEUE_TTL = 30 * 60_000;
export const RETAIN = 24 * 60 * 60_000;
export const numSchema = z.array(z.number().min(-1e12).max(1e12)).min(1).max(16384);
export const colors = z.enum(["blue", "red", "green", "purple"]);
export const startSchema = z.strictObject({
  profile: profileSchema,
  key: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  color: colors.optional(),
  moons: z.number().int().min(0).max(6).optional(),
  seconds: z.number().int().min(1).max(10).optional(),
  input: z
    .string()
    .regex(/^compute-input\/[a-zA-Z0-9][\w-]{0,60}\.json$/)
    .optional(),
});
export type Request = z.infer<typeof startSchema>;
export const specSchema = z.discriminatedUnion("profile", [
  z.strictObject({
    profile: z.literal("blender.orbit"),
    color: colors,
    moons: z.number().int().min(0).max(6),
    seconds: z.number().int().min(1).max(10),
  }),
  z.strictObject({ profile: z.literal("data.summary"), values: numSchema }),
]);
export type Spec = z.infer<typeof specSchema>;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const metaSchema = z.strictObject({
  size: z.number().int().min(1).max(MAX),
  sha256: digest,
});
export type Meta = z.infer<typeof metaSchema>;
const report = z.strictObject({
  state: z.enum(["missing", "running", "done", "failed", "cancelled", "unknown", "busy"]),
  progress: z.number().int().min(0).max(100),
  error: z.string().max(220).nullable(),
  meta: metaSchema.nullable(),
});
export type Report = z.infer<typeof report>;
export const capabilities = z.strictObject({
  platform: z.string(),
  cores: z.number(),
  blender: z.boolean(),
  summary: z.boolean(),
});
const id = z.strictObject({ id: idSchema });
export const hostContract = defineRpcContract({
  probe: { input: z.null(), output: capabilities },
  start: { input: id.extend({ spec: specSchema }), output: report },
  inspect: { input: id, output: report },
  cancel: { input: id, output: report },
  chunk: {
    input: id.extend({
      index: z
        .number()
        .int()
        .min(0)
        .max(MAX / BLOCK - 1),
    }),
    output: z.strictObject({ data: z.string().max(350000), sha256: digest }),
  },
  release: { input: id.extend({ sha256: digest }), output: z.boolean() },
});
export type Transport = {
  probe: () => Promise<z.infer<typeof capabilities>>;
  start: (id: string, spec: Spec) => Promise<Report>;
  inspect: (id: string) => Promise<Report>;
  cancel: (id: string) => Promise<Report>;
  chunk: (id: string, index: number) => Promise<{ data: string; sha256: string }>;
  release: (id: string, sha256: string) => Promise<boolean>;
};
export const filename = (p: Spec["profile"]) =>
  p === "blender.orbit" ? "orbit.mp4" : "summary.json";
