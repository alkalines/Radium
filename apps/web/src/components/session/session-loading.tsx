import { Skeleton } from "@/components/ui/skeleton";

/**
 * Placeholder conversation in the `SessionThread` column while a chat's history is on its way. Its
 * bars use the foreground color: `bg-muted` all but disappears on the dark Panel.
 */
export function SessionLoading() {
  return (
    <div
      role="status"
      aria-label="Loading chat"
      className="mx-auto flex min-h-0 w-full max-w-190 flex-1 flex-col gap-6 overflow-hidden px-4 py-8 **:data-[slot=skeleton]:bg-foreground/10"
    >
      <Skeleton className="h-10 w-2/5 shrink-0 self-end" />
      <div className="flex flex-col gap-3">
        <Skeleton className="h-4 w-11/12" />
        <Skeleton className="h-4 w-4/5" />
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-4 w-3/5" />
      </div>
      <Skeleton className="h-10 w-1/4 shrink-0 self-end" />
      <div className="flex flex-col gap-3">
        <Skeleton className="h-4 w-5/6" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    </div>
  );
}
