"use client";

import { useState } from "react";
import { NavLink } from "react-router";
import { Bell } from "lucide-react";
import { cn } from "~/lib/utils";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/components/ui/popover";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
  SheetTrigger,
} from "~/components/ui/sheet";
import { useCadenceNotifications } from "./notification-provider";
import { NotificationFeedPanel } from "./notification-feed-panel";

function formatBadge(count: number): string {
  if (count > 99) return "99+";
  return String(count);
}

/**
 * Mode A: Bell icon button inside the Sidebar's Cadence brand header,
 * opening a custom shadcn/ui Popover anchored cleanly beside the sidebar.
 */
export function SidebarHeaderBell() {
  const { metadata, markAllAsSeen, shellMode, stateOverride } =
    useCadenceNotifications();
  const [open, setOpen] = useState(false);

  if (shellMode !== "header-bell") return null;

  const unreadCount = stateOverride === "live" ? metadata.unread_count : 0;

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen);
    if (nextOpen) {
      void markAllAsSeen();
    }
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={
            unreadCount > 0
              ? `Notifications (${unreadCount} unread)`
              : "Notifications"
          }
          className={cn(
            "relative flex size-8 items-center justify-center rounded-md text-sidebar-foreground/70 transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring",
            open && "bg-sidebar-accent text-sidebar-accent-foreground"
          )}
        >
          <Bell className="size-4" />
          {unreadCount > 0 && (
            <span
              aria-hidden="true"
              className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-blue-600 px-1 text-[10px] font-semibold leading-none text-white dark:bg-blue-500"
            >
              {formatBadge(unreadCount)}
            </span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="right"
        align="start"
        sideOffset={12}
        className="w-[24rem] overflow-hidden p-0"
      >
        <NotificationFeedPanel
          variant="popover"
          onNavigate={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  );
}

/**
 * Mode B & C: Dedicated "Notifications" item inside the Sidebar navigation list.
 * - "nav-drawer": opens a slide-over Sheet drawer
 * - "nav-page": navigates directly to /notifications
 */
export function SidebarNotificationsNavItem() {
  const { metadata, markAllAsSeen, shellMode, stateOverride } =
    useCadenceNotifications();
  const [drawerOpen, setDrawerOpen] = useState(false);

  if (shellMode === "header-bell") return null;

  const unreadCount = stateOverride === "live" ? metadata.unread_count : 0;

  const badge =
    unreadCount > 0 ? (
      <span className="ml-auto inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-blue-600 px-1.5 text-[11px] font-semibold leading-none text-white dark:bg-blue-500">
        {formatBadge(unreadCount)}
      </span>
    ) : null;

  if (shellMode === "nav-page") {
    return (
      <NavLink
        to="/notifications"
        className={({ isActive }) =>
          cn(
            "flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors",
            isActive
              ? "bg-sidebar-accent text-sidebar-accent-foreground"
              : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
          )
        }
      >
        <Bell className="size-4 shrink-0" />
        <span>Notifications</span>
        {badge}
      </NavLink>
    );
  }

  function handleOpenChange(nextOpen: boolean) {
    setDrawerOpen(nextOpen);
    if (nextOpen) {
      void markAllAsSeen();
    }
  }

  return (
    <Sheet open={drawerOpen} onOpenChange={handleOpenChange}>
      <SheetTrigger asChild>
        <button
          type="button"
          className={cn(
            "flex w-full items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring",
            drawerOpen
              ? "bg-sidebar-accent text-sidebar-accent-foreground"
              : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
          )}
        >
          <Bell className="size-4 shrink-0" />
          <span>Notifications</span>
          {badge}
        </button>
      </SheetTrigger>
      <SheetContent side="right" className="p-0">
        <SheetTitle className="sr-only">Notifications</SheetTitle>
        <SheetDescription className="sr-only">
          Your recent Cadence in-app notifications
        </SheetDescription>
        <NotificationFeedPanel
          variant="drawer"
          onNavigate={() => setDrawerOpen(false)}
        />
      </SheetContent>
    </Sheet>
  );
}
