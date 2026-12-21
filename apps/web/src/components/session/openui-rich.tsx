import { createLibrary, defineComponent } from "@openuidev/react-lang";
import { openuiLibrary } from "@openuidev/react-ui/genui-lib";
import { z } from "zod";

// New upstream components need a review for URL, Markdown and action sinks before admission.
const supported = new Set([
  "Stack",
  "Card",
  "CardHeader",
  "TextCallout",
  "Separator",
  "TagBlock",
  "Tabs",
  "TabItem",
  "Accordion",
  "AccordionItem",
  "Carousel",
  "Table",
  "Col",
  "BarChart",
  "LineChart",
  "AreaChart",
  "RadarChart",
  "HorizontalBarChart",
  "Series",
  "PieChart",
  "RadialChart",
  "SingleStackedBarChart",
  "ScatterChart",
  "ScatterSeries",
  "Point",
  "Buttons",
  "Button",
  "Form",
  "FormControl",
  "Label",
  "Input",
  "TextArea",
  "Select",
  "SelectItem",
  "Slider",
  "DatePicker",
  "RadioGroup",
  "RadioItem",
  "CheckBoxGroup",
  "CheckBoxItem",
  "SwitchGroup",
  "SwitchItem",
]);

const text = defineComponent({
  name: "TextContent",
  description: "Plain text. Keep Markdown outside the UI.",
  props: z.object({
    text: z.string(),
    size: z.enum(["small", "default", "large", "small-heavy", "large-heavy"]).optional(),
  }),
  component: ({ props }) => (
    <p className={`whitespace-pre-wrap ${textStyles[props.size ?? "default"]}`}>{props.text}</p>
  ),
});

const textStyles = {
  small: "text-xs text-muted-foreground",
  default: "text-sm",
  large: "text-base",
  "small-heavy": "text-xs font-semibold",
  "large-heavy": "text-base font-semibold",
};

export const richLibrary = createLibrary({
  root: "Stack",
  components: [
    ...Object.values(openuiLibrary.components).filter((component) => supported.has(component.name)),
    text,
  ],
});
