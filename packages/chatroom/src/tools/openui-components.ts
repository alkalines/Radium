import { action, markReactive } from "@openuidev/lang-core";
import { z } from "zod";

const value = z.string().optional();
markReactive(value);
const field = {
  name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/),
  label: z.string().min(1),
};
const chart = {
  points: z
    .array(z.object({ label: z.string(), value: z.number() }))
    .min(1)
    .max(256),
};
const children = z.array(z.unknown()).min(1);

/** Shared by the prompt, validator and renderer. Stored calls are positional: append optional props only. */
export const openUiComponents = {
  Card: {
    description: "Group display components or a form in a vertical stack.",
    props: z.object({ children }),
    example: 'Card([Heading("Report"), Text("Ready")])',
  },
  Text: {
    description: "Plain text.",
    props: z.object({ text: z.string() }),
    example: 'Text("Ready")',
  },
  Heading: {
    description: "Section heading.",
    props: z.object({ text: z.string() }),
    example: 'Heading("Report")',
  },
  Badge: {
    description: "Short status label.",
    props: z.object({ text: z.string() }),
    example: 'Badge("Complete")',
  },
  Divider: {
    description: "Separate adjacent sections.",
    props: z.object({}),
    example: "Divider()",
  },
  List: {
    description: "Bulleted text items.",
    props: z.object({ items: z.array(z.string()).min(1) }),
    example: 'List(["First", "Second"])',
  },
  Table: {
    description: "Column headings and rows of text or numbers.",
    props: z.object({
      columns: z.array(z.string()).min(1),
      rows: z.array(z.array(z.union([z.string(), z.number()]))),
    }),
    example: 'Table(["Team", "Wins"], [["Red", 3]])',
  },
  BarChart: {
    description: "Compare named numeric values.",
    // OpenUI keys component names by schema identity, even for identical shapes.
    props: z.object(chart),
    example: 'BarChart([{label: "Red", value: 3}, {label: "Blue", value: 5}])',
  },
  LineChart: {
    description: "Show a numeric series in input order.",
    props: z.object(chart),
    example: 'LineChart([{label: "Mon", value: 2}, {label: "Tue", value: 4}])',
  },
  Form: {
    description: "Bind fields to local variables and include the values in the submit action.",
    props: z.object({ children, submitLabel: z.string().min(1), onSubmit: action() }),
    example: 'Form([TextInput("note", "Note", $note)], "Submit", @ToAssistant("Note: " + $note))',
  },
  Button: {
    description: "Run an action on click.",
    props: z.object({ label: z.string().min(1), onClick: action() }),
    example: 'Button("Explain", @ToAssistant("Explain this chart"))',
  },
  TextInput: {
    description: "Named text field with an optional $variable binding.",
    props: z.object({ ...field, value }),
    example: 'TextInput("note", "Note")',
  },
  Select: {
    description: "Choose one listed string, optionally bound to a $variable.",
    props: z.object({ ...field, options: z.array(z.string().min(1)).min(1).max(64), value }),
    example: 'Select("team", "Team", ["Red", "Blue"])',
  },
};
