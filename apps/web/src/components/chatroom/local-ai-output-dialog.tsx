import { useState } from "react";
import { CheckIcon, CopyIcon } from "lucide-react";

import { showCardNotification } from "@/components/notifications/notification-toast";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

/**
 * The engine's own output for one failed local-AI operation, as terminal text: the bounded,
 * redacted excerpt the Worker captured at the failure site (HTTP error body, Docker CLI
 * output, or container logs), shown verbatim as Machine text on the `--muted` terminal
 * surface beside the operation's fixed error code. Mounted only while open, like the other
 * local-AI pop-ups; closing unmounts it and drops the excerpt from the tree.
 */
export function LocalAiOutputDialog({
  title,
  code,
  detail,
  onOpenChange,
}: {
  /** What failed, in the surface's own words (operation kind, model, backend). */
  title: string;
  /** The fixed error code the excerpt accompanies. */
  code: string;
  /** The captured engine output lines, already bounded and redacted on the Worker. */
  detail: string[];
  onOpenChange: (open: boolean) => void;
}) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(detail.join("\n"));
      setCopied(true);
    } catch {
      showCardNotification({
        title: "Could not copy",
        body: "Could not copy the engine output.",
        tone: "error",
      });
    }
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Engine output</DialogTitle>
          <DialogDescription>
            {title} — what the engine itself printed on that Worker when it failed.
          </DialogDescription>
        </DialogHeader>
        <pre className="max-h-80 overflow-auto bg-muted p-3 font-mono text-[13px] leading-snug whitespace-pre">
          {detail.join("\n")}
        </pre>
        <DialogFooter>
          <span className="mr-auto font-mono text-[11px] text-subtle-foreground">{code}</span>
          <Button variant="outline" size="sm" onClick={() => void copy()}>
            {copied ? (
              <CheckIcon data-icon="inline-start" />
            ) : (
              <CopyIcon data-icon="inline-start" />
            )}
            {copied ? "Copied" : "Copy output"}
          </Button>
          <Button size="sm" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
