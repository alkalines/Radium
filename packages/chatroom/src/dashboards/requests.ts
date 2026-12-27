import {
  dashboardIdSchema,
  dashboardTitleSchema,
  MAX_DASHBOARD_PROGRAM_BYTES,
} from "contracts/chatroom/dashboards";
import { z } from "zod";

import { commandArguments, commandFlags } from "../tools/virtual-command";

const program = z
  .string()
  .min(1)
  .max(MAX_DASHBOARD_PROGRAM_BYTES)
  .describe("The complete openui-lang program.");
const id = dashboardIdSchema.describe(
  "The id of a saved dashboard (the last part of its /dashboards/ link) or of a draft.",
);

/** What the model may ask for, the same from Code Mode and from a virtual command. */
export const dashboardInputs = {
  guide: z.strictObject({}),
  list: z.strictObject({}),
  get: z.strictObject({ id }),
  create: z.strictObject({ title: dashboardTitleSchema, program }),
  edit: z.strictObject({
    id,
    patch: z
      .string()
      .min(1)
      .max(MAX_DASHBOARD_PROGRAM_BYTES)
      .describe("Only the changed openui-lang statements; name = null deletes one."),
    title: dashboardTitleSchema.optional().describe("A new title, when it should change."),
  }),
};

export type DashboardOperation = keyof typeof dashboardInputs;
export const dashboardOperations = Object.keys(dashboardInputs) as DashboardOperation[];

export type DashboardRequest = {
  [Operation in DashboardOperation]: {
    operation: Operation;
  } & z.output<(typeof dashboardInputs)[Operation]>;
}[DashboardOperation];

/** Validates one operation's input; every problem is named so the model can correct the call. */
export function dashboardRequest(operation: string | undefined, input: unknown): DashboardRequest {
  const known = dashboardOperations.find((name) => name === operation);
  if (!known) throw new Error(`Use radium dashboards ${dashboardOperations.join("|")}.`);
  const parsed = dashboardInputs[known].safeParse(input);
  if (!parsed.success) {
    throw new Error(`Invalid dashboards ${known} input:\n${z.prettifyError(parsed.error)}`);
  }
  return { operation: known, ...parsed.data } as DashboardRequest;
}

/** The request of a `radium dashboards` command, or `null` for any other command. */
export function parseDashboardCommand(command: string): DashboardRequest | null {
  const [name, group, operation, ...args] = commandArguments(command);
  if (name !== "radium" || group !== "dashboards") return null;
  const flags = commandFlags(args, ["--id", "--title", "--program", "--patch"]);
  return dashboardRequest(
    operation,
    Object.fromEntries([...flags].map(([flag, value]) => [flag.slice(2), value])),
  );
}
