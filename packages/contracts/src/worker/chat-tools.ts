import { z } from "zod";

/** A Worker capability that can be enabled for a chat or preselected as a workspace default. */
export const chatWorkerToolSchema = z.enum(["read", "edit", "create", "bash"]);

export type ChatWorkerTool = z.infer<typeof chatWorkerToolSchema>;
