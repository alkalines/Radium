import { useState } from "react";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";

/**
 * The confirmation every link in an assistant reply goes through before Radium leaves the page:
 * Markdown links (Streamdown's link safety) and Rich UI links and `@OpenUrl` actions. The target
 * opens in a new tab without a referrer or opener.
 */
export function ExternalLinkDialog({
  url,
  onClose,
  onConfirm = () => window.open(url ?? "", "_blank", "noopener,noreferrer"),
}: {
  url: string | null;
  onClose: () => void;
  onConfirm?: () => void;
}) {
  const [copied, setCopied] = useState(false);

  return (
    <AlertDialog
      open={url !== null}
      onOpenChange={(open) => {
        if (open) return;
        setCopied(false);
        onClose();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Open external link?</AlertDialogTitle>
          <AlertDialogDescription>
            You're about to visit an external website.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <p className="rounded-md bg-muted px-3 py-2 font-mono text-xs break-all">{url}</p>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <Button
            variant="outline"
            onClick={() => {
              if (!url) return;
              void navigator.clipboard?.writeText(url).then(() => setCopied(true));
            }}
          >
            {copied ? <CheckIcon /> : <CopyIcon />}
            {copied ? "Copied" : "Copy link"}
          </Button>
          <AlertDialogAction onClick={onConfirm}>
            <ExternalLinkIcon />
            Open link
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** An absolute http(s) URL a reply may ask to open, or `null`. */
export function externalUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const url = URL.parse(value.trim());
  return url && (url.protocol === "http:" || url.protocol === "https:") ? url.href : null;
}
