import { type ComponentType, createContext, type ReactNode, useContext, useMemo } from "react";
import {
  type ComponentRenderProps,
  type DataSources,
  defineComponent,
  useDataSources,
  useRendererQuery,
} from "@openuidev/react-lang";
import { TriangleAlertIcon } from "lucide-react";

import { intelligentLibrary } from "@/components/session/openui-intelligent";

/** What a component that reads a failed query shows. */
type Failure = {
  messages: string[];
  /** It also holds components of its own, which still show. */
  hasChildren: boolean;
};

const Failures = createContext<ReadonlyMap<string, Failure>>(new Map());

/**
 * The components that read a failed query themselves, by component id. One that only contains such
 * a component is not among them, so an error replaces as little as possible.
 */
export function failedComponents(
  components: DataSources["components"],
  errors: readonly { statementId?: string; message: string }[],
): Map<string, Failure> {
  const failures = new Map<string, Failure>();
  if (errors.length === 0) return failures;
  for (const [id, { props }] of Object.entries(components)) {
    const sources = Object.values(props);
    const messages = errors.flatMap(({ statementId, message }) =>
      statementId && sources.some((prop) => prop.queries.includes(statementId)) ? [message] : [],
    );
    if (messages.length === 0) continue;
    failures.set(id, { messages, hasChildren: sources.some((prop) => prop.components.length > 0) });
  }
  return failures;
}

/** Tells the components below which of their queries failed. Must sit inside `Renderer.Root`. */
export function QueryFailures({ children }: { children: ReactNode }) {
  const sources = useDataSources();
  const { errors } = useRendererQuery();
  const failures = useMemo(
    () => failedComponents(sources?.components ?? {}, errors),
    [errors, sources],
  );
  return <Failures.Provider value={failures}>{children}</Failures.Provider>;
}

type Rendered = ComponentRenderProps<Record<string, unknown>>;

function withQueryError(Component: ComponentType<Rendered>) {
  return function DashboardComponent(rendered: Rendered) {
    const id = rendered.bindSource?.()["data-openui-source"];
    const failure = useContext(Failures).get(id ?? "");
    if (!failure) return <Component {...rendered} />;
    return (
      <>
        <div
          role="alert"
          className="flex min-w-0 flex-1 items-start gap-2 rounded-2xl border bg-card px-4 py-3 text-xs text-muted-foreground"
        >
          <TriangleAlertIcon className="size-4 shrink-0 text-destructive" />
          <div className="min-w-0">
            {failure.messages.map((message) => (
              <p key={message}>{message}</p>
            ))}
          </div>
        </div>
        {failure.hasChildren ? <Component {...rendered} /> : null}
      </>
    );
  };
}

/** The Rich UI library, with an error in place of each component whose query failed. */
export const dashboardLibrary = intelligentLibrary.extend({
  components: {
    override: Object.values(intelligentLibrary.components).map((component) =>
      defineComponent({ ...component, component: withQueryError(component.component) }),
    ),
  },
});
