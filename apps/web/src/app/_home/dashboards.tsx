import { createFileRoute } from "@tanstack/react-router";

/** Home with its Dashboards section selected. */
export const Route = createFileRoute("/_home/dashboards")({
  staticData: {
    pageTitle: "Dashboards",
  },
  component: () => null,
});
