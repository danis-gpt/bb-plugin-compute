import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const idSchema = z.string().regex(/^job_[0-9a-f]{32}$/);
export const profileSchema = z.enum(["blender.orbit", "data.summary"]);
const fields = {
  id: idSchema,
  profile: profileSchema,
  hostId: z.string(),
  state: z.enum([
    "queued",
    "staging",
    "starting",
    "running",
    "collecting",
    "cancelling",
    "unknown",
    "completed",
    "cancelled",
    "failed",
  ]),
  progress: z.number().int().min(0).max(100),
  createdAt: z.number(),
  updatedAt: z.number(),
  result: z.string().nullable(),
  error: z.string().nullable(),
};
export const viewSchema = z.strictObject(fields);
export type JobView = z.infer<typeof viewSchema>;
const threadId = z.string().min(1).max(200);
export const rpcContract = defineRpcContract({
  list: {
    input: z.strictObject({ threadId }),
    output: z.strictObject({ jobs: z.array(viewSchema) }),
  },
  cancel: { input: z.strictObject({ threadId, jobId: idSchema }), output: viewSchema },
});
