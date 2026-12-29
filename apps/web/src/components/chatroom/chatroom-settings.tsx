import {
  BookOpenIcon,
  BotIcon,
  CpuIcon,
  LayoutDashboardIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  WrenchIcon,
} from "lucide-react";
import { AcpMark } from "@/components/icons/acp-mark";

/**
 * Chatroom settings pages served by `/chatroom/$section`. Drives route validation and the
 * Settings sidebar entries (labels and icons); each section renders its own panel.
 */
export const chatroomSections = [
  { value: "workers", label: "Workers", icon: BotIcon },
  { value: "local-ai", label: "Local AI", icon: CpuIcon },
  { value: "acp", label: "ACP", icon: AcpMark },
  { value: "preferences", label: "Chat defaults", icon: SlidersHorizontalIcon },
  { value: "permissions", label: "Permission policy", icon: ShieldCheckIcon },
  { value: "tools", label: "Tools", icon: WrenchIcon },
  { value: "skills", label: "Skills", icon: BookOpenIcon },
  { value: "dashboards", label: "Dashboards", icon: LayoutDashboardIcon },
] as const;

export type ChatroomSection = (typeof chatroomSections)[number]["value"];
