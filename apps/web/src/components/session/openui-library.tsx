import {
  createLibrary,
  defineComponent,
  FormNameContext,
  useStateField,
  useTriggerAction,
} from "@openuidev/react-lang";
import { Bar, BarChart, Line, LineChart, ResponsiveContainer, XAxis, YAxis } from "recharts";
import { openUiComponents as spec } from "chatroom/tools/openui-components";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

/** Count repeated labels per value so unrelated insertions keep their keys. */
function keyed<T>(items: T[]) {
  const counts = new Map<string, number>();
  return items.map((item) => {
    const value = JSON.stringify(item);
    const occurrence = counts.get(value) ?? 0;
    counts.set(value, occurrence + 1);
    return { item, key: `${value}:${occurrence}` };
  });
}

function Chart({ points, line }: { points: { label: string; value: number }[]; line: boolean }) {
  const Plot = line ? LineChart : BarChart;
  return (
    <figure className="min-w-0 text-xs">
      <ResponsiveContainer width="100%" height={180}>
        <Plot data={points}>
          <XAxis dataKey="label" tickLine={false} />
          <YAxis width={48} tickLine={false} axisLine={false} />
          {line ? (
            <Line dataKey="value" stroke="var(--brand)" isAnimationActive={false} />
          ) : (
            <Bar dataKey="value" fill="var(--brand)" isAnimationActive={false} />
          )}
        </Plot>
      </ResponsiveContainer>
      <figcaption className="flex flex-wrap gap-x-3 text-muted-foreground tabular-nums">
        {keyed(points).map(({ item: { label, value }, key }) => (
          <span key={key}>
            {label}: {value}
          </span>
        ))}
      </figcaption>
    </figure>
  );
}

function Field({
  name,
  label,
  value,
  options,
}: {
  name: string;
  label: string;
  value?: string;
  options?: string[];
}) {
  const field = useStateField(name, value);
  return (
    <label className="flex min-w-0 flex-col gap-1 text-sm">
      {label}
      {options ? (
        <select
          className="h-8 rounded-md border border-input bg-background px-2"
          name={name}
          value={field.value ?? options[0]}
          onChange={(event) => field.setValue(event.target.value)}
        >
          {keyed(options).map(({ item: option, key }) => (
            <option key={key} value={option}>
              {option}
            </option>
          ))}
        </select>
      ) : (
        <Input
          name={name}
          maxLength={2048}
          value={field.value ?? ""}
          onChange={(event) => field.setValue(event.target.value)}
        />
      )}
    </label>
  );
}

/** Model strings are text, never DOM attributes for navigation, styles or HTML. */
export const library = createLibrary({
  components: [
    defineComponent({
      name: "Card",
      ...spec.Card,
      component: ({ props, renderNode }) => (
        <div className="grid min-w-0 gap-3 rounded-2xl border bg-card p-4">
          {renderNode(props.children)}
        </div>
      ),
    }),
    defineComponent({
      name: "Heading",
      ...spec.Heading,
      component: ({ props }) => <h3 className="text-sm font-medium">{props.text}</h3>,
    }),
    defineComponent({
      name: "Text",
      ...spec.Text,
      component: ({ props }) => <p className="whitespace-pre-wrap">{props.text}</p>,
    }),
    defineComponent({
      name: "Badge",
      ...spec.Badge,
      component: ({ props }) => <Badge variant="secondary">{props.text}</Badge>,
    }),
    defineComponent({ name: "Divider", ...spec.Divider, component: () => <hr /> }),
    defineComponent({
      name: "List",
      ...spec.List,
      component: ({ props }) => (
        <ul className="list-disc pl-5">
          {keyed(props.items).map(({ item, key }) => (
            <li key={key}>{item}</li>
          ))}
        </ul>
      ),
    }),
    defineComponent({
      name: "Table",
      ...spec.Table,
      component: ({ props }) => (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm tabular-nums">
            <thead>
              <tr>
                {keyed(props.columns).map(({ item: column, key }) => (
                  <th key={key} className="px-2 py-1 font-medium">
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {keyed(props.rows).map(({ item: row, key }) => (
                <tr key={key} className="border-t">
                  {keyed(row).map(({ item: cell, key: cellKey }) => (
                    <td key={cellKey} className="px-2 py-1">
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ),
    }),
    defineComponent({
      name: "BarChart",
      ...spec.BarChart,
      component: ({ props }) => <Chart points={props.points} line={false} />,
    }),
    defineComponent({
      name: "LineChart",
      ...spec.LineChart,
      component: ({ props }) => <Chart points={props.points} line />,
    }),
    defineComponent({
      name: "TextInput",
      ...spec.TextInput,
      component: ({ props }) => <Field {...props} />,
    }),
    defineComponent({
      name: "Select",
      ...spec.Select,
      component: ({ props }) => <Field {...props} />,
    }),
    defineComponent({
      name: "Button",
      ...spec.Button,
      component: function ActionButton({ props }) {
        const trigger = useTriggerAction();
        return (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!props.onClick}
            onClick={() => trigger(props.label, undefined, props.onClick)}
          >
            {props.label}
          </Button>
        );
      },
    }),
    defineComponent({
      name: "Form",
      ...spec.Form,
      component: function Form({ props, renderNode, statementId }) {
        const trigger = useTriggerAction();
        const name = statementId ?? "form";
        return (
          <FormNameContext.Provider value={name}>
            <form
              className="grid gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                event.stopPropagation();
                if (props.onSubmit) void trigger(props.submitLabel, name, props.onSubmit);
              }}
            >
              {renderNode(props.children)}
              <Button
                className="justify-self-end"
                size="sm"
                type="submit"
                disabled={!props.onSubmit}
              >
                {props.submitLabel}
              </Button>
            </form>
          </FormNameContext.Provider>
        );
      },
    }),
  ],
});
