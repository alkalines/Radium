import { useState, type ComponentType, type ReactNode, type SVGProps } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  ArrowLeftIcon,
  BoxesIcon,
  DatabaseIcon,
  ListChecksIcon,
  ScrollTextIcon,
  ServerIcon,
  ShieldCheckIcon,
  UserRoundIcon,
} from "lucide-react";

import {
  SideColumnItem,
  SideColumnLayout,
  SideColumnSearch,
  SideColumnSection,
} from "@/components/harness/side-column";
import { useTRPC } from "@/lib/use-trpc";
import { useSignedIn } from "@/lib/use-signed-in";

type NavItem = {
  label: string;
  href: string;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
};

/** Instance sections in sidebar order; each is its own `/admin/*` route (see `app/admin/`). */
const adminItems: NavItem[] = [
  { label: "Overview", href: "/admin", icon: ServerIcon },
  { label: "Users", href: "/admin/users", icon: UserRoundIcon },
  { label: "Workspaces", href: "/admin/workspaces", icon: BoxesIcon },
  { label: "Permissions", href: "/admin/permissions", icon: ShieldCheckIcon },
  { label: "Jobs", href: "/admin/jobs", icon: ListChecksIcon },
  { label: "Storage", href: "/admin/storage", icon: DatabaseIcon },
  { label: "Audit Logs", href: "/admin/audit-logs", icon: ScrollTextIcon },
];

/**
 * Admin screen (instance-admin spec + interface-design Admin requirement): the Settings layout
 * anatomy — 240px sidebar, `Back to app`, a small search over page names, then one Admin
 * section — without the workspace switcher or workspace subgroups, because every Admin page is
 * instance-scoped. The section renders only for instance admins (the own-status read answers
 * `false` for everyone else, and every `admin.*` procedure refuses server-side regardless);
 * a non-admin who opens an Admin URL directly sees just `Back to app` and the page's
 * restricted-access notice. Route components render only their page content as `children`.
 *
 * @param backHref - URL of the previously focused Tab or Home, owned by the Window.
 */
export function AdminLayout({ children, backHref }: { children: ReactNode; backHref: string }) {
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const [query, setQuery] = useState("");
  const normalizedQuery = query.trim().toLowerCase();

  const trpc = useTRPC();
  const { isAuthenticated } = useSignedIn();
  const { data: me } = useQuery(
    trpc.admin.me.queryOptions(undefined, { enabled: isAuthenticated }),
  );
  const isInstanceAdmin = me?.isInstanceAdmin === true;

  const visibleItems = isInstanceAdmin
    ? adminItems.filter((item) => item.label.toLowerCase().includes(normalizedQuery))
    : [];

  return (
    <SideColumnLayout
      sideLabel="Admin"
      contentClassName="max-w-190"
      side={
        <>
          {/* `backHref` carries the search string (`/chat/<id>?model=…`), so it navigates by
              href rather than a typed route. */}
          <SideColumnItem onClick={() => void navigate({ href: backHref })}>
            <ArrowLeftIcon />
            Back to app
          </SideColumnItem>

          <SideColumnSearch
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search"
            aria-label="Search admin pages"
          />

          {visibleItems.length > 0 ? (
            <SideColumnSection title="Admin">
              <div className="flex flex-col gap-0.5">
                {visibleItems.map((item) => (
                  <SideColumnItem key={item.href} asChild isActive={pathname === item.href}>
                    <Link to={item.href}>
                      <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
                        <item.icon />
                      </span>
                      <span className="truncate">{item.label}</span>
                    </Link>
                  </SideColumnItem>
                ))}
              </div>
            </SideColumnSection>
          ) : null}
        </>
      }
    >
      {children}
    </SideColumnLayout>
  );
}
