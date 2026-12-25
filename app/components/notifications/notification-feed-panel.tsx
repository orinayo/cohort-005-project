"use client";

import { useMemo, useState } from "react";
import { Link } from "react-router";
import {
  AlertCircle,
  BellOff,
  CheckCheck,
  RefreshCw,
  Settings,
  SlidersHorizontal,
} from "lucide-react";
import { cn } from "~/lib/utils";
import { Button } from "~/components/ui/button";
import { Badge } from "~/components/ui/badge";
import { Skeleton } from "~/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "~/components/ui/tabs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import {
  NOTIFICATION_CATEGORY_LIST,
  type NotificationCategory,
} from "~/lib/notifications.types";
import {
  extractNotificationContent,
  useCadenceNotifications,
} from "./notification-provider";
import { NotificationItem } from "./notification-item";

interface NotificationFeedPanelProps {
  variant: "popover" | "drawer" | "page";
  onNavigate?: () => void;
}

export function NotificationFeedPanel({
  variant,
  onNavigate,
}: NotificationFeedPanelProps) {
  const {
    knockConfig,
    items,
    metadata,
    loading,
    hasMore,
    error,
    markAsRead,
    markAsUnread,
    markAllAsRead,
    markAsArchived,
    refresh,
    fetchNextPage,
    stateOverride,
  } = useCadenceNotifications();

  const [readFilter, setReadFilter] = useState<"all" | "unread" | "archived">(
    "all"
  );
  const [categoryFilter, setCategoryFilter] = useState<
    "all" | NotificationCategory
  >("all");
  const [markingAll, setMarkingAll] = useState(false);

  const isCompact = variant === "popover";
  const showCategoryFilter = variant !== "popover";
  const showArchivedTab = variant === "page";

  function handleTabChange(next: string) {
    const nextTab = next as "all" | "unread" | "archived";
    const wasArchived = readFilter === "archived";
    const isArchived = nextTab === "archived";
    setReadFilter(nextTab);
    if (wasArchived !== isArchived) {
      void refresh({ archived: isArchived ? "only" : "exclude" });
    }
  }

  const filteredItems = useMemo(() => {
    return items.filter((item) => {
      if (readFilter === "unread" && item.read_at) return false;
      if (readFilter === "archived" && !item.archived_at) return false;
      if (readFilter !== "archived" && item.archived_at) return false;
      if (showCategoryFilter && categoryFilter !== "all") {
        const content = extractNotificationContent(item);
        if (content.category !== categoryFilter) return false;
      }
      return true;
    });
  }, [items, readFilter, showCategoryFilter, categoryFilter]);

  const effectiveLoading =
    stateOverride === "loading" || (stateOverride === "live" && loading && items.length === 0);
  const effectiveError =
    stateOverride === "error"
      ? "Could not reach Knock (simulated network/auth failure). Enhanced Security returns HTTP 400 when user tokens expire or are missing."
      : stateOverride === "live"
        ? error
        : null;
  const effectiveEmpty =
    stateOverride === "empty" ||
    (!effectiveLoading && !effectiveError && filteredItems.length === 0);

  async function handleMarkAllRead() {
    setMarkingAll(true);
    try {
      await markAllAsRead();
    } finally {
      setMarkingAll(false);
    }
  }

  return (
    <div
      className={cn(
        "flex flex-col",
        variant === "popover" && "max-h-[32rem]",
        variant === "drawer" && "h-full",
        variant === "page" && "rounded-lg border bg-card text-card-foreground shadow-xs"
      )}
    >
      {/* Header */}
      <div
        className={cn(
          "flex items-center justify-between gap-2 border-b border-border",
          isCompact ? "px-3.5 py-2.5" : "px-4 py-3.5",
          variant === "drawer" && "pr-11"
        )}
      >
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold tracking-tight">Notifications</h2>
          {metadata.unread_count > 0 && stateOverride === "live" && (
            <Badge variant="info" className="px-1.5 py-0 text-[11px]">
              {metadata.unread_count} unread
            </Badge>
          )}
        </div>

        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={
              !knockConfig ||
              metadata.unread_count === 0 ||
              markingAll ||
              stateOverride !== "live"
            }
            onClick={handleMarkAllRead}
            className="text-xs text-muted-foreground hover:text-foreground"
          >
            <CheckCheck className="size-3.5" />
            Mark all read
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            title="Refresh feed"
            aria-label="Refresh notifications"
            disabled={!knockConfig}
            onClick={() => void refresh()}
          >
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
          </Button>
        </div>
      </div>

      {/* Filter Bar */}
      <div
        className={cn(
          "flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-muted/30",
          isCompact ? "px-3.5 py-2" : "px-4 py-2.5"
        )}
      >
        <Tabs value={readFilter} onValueChange={handleTabChange}>
          <TabsList className="h-7 p-0.5">
            <TabsTrigger value="all" className="h-6 px-2.5 text-xs">
              All
            </TabsTrigger>
            <TabsTrigger value="unread" className="h-6 px-2.5 text-xs">
              Unread
              {metadata.unread_count > 0 && stateOverride === "live" && (
                <span className="ml-1 rounded-full bg-primary/10 px-1.5 text-[10px] font-semibold">
                  {metadata.unread_count}
                </span>
              )}
            </TabsTrigger>
            {showArchivedTab && (
              <TabsTrigger value="archived" className="h-6 px-2.5 text-xs">
                Archived
              </TabsTrigger>
            )}
          </TabsList>
        </Tabs>

        {showCategoryFilter && (
          <Select
            value={categoryFilter}
            onValueChange={(v) =>
              setCategoryFilter(v as "all" | NotificationCategory)
            }
          >
            <SelectTrigger
              size="sm"
              aria-label="Filter by notification category"
              className="h-7 gap-1.5 px-2 text-xs"
            >
              <SlidersHorizontal className="size-3 opacity-60" />
              <SelectValue placeholder="All categories" />
            </SelectTrigger>
            <SelectContent position="popper" align="end">
              <SelectItem value="all">All categories</SelectItem>
              {NOTIFICATION_CATEGORY_LIST.map((cat) => (
                <SelectItem key={cat.key} value={cat.key}>
                  {cat.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>

      {/* Body */}
      <div
        className={cn(
          "flex-1 overflow-y-auto",
          variant === "popover" && "min-h-[14rem] max-h-[21rem]"
        )}
      >
        {!knockConfig ? (
          <div className="flex flex-col items-center justify-center px-6 py-10 text-center">
            <BellOff className="size-8 text-muted-foreground/50" />
            <p className="mt-3 text-sm font-medium">
              Select a user to view notifications
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              Choose a user in the DevUI panel (and confirm Knock credentials in
              .env) to connect to the live feed.
            </p>
          </div>
        ) : effectiveLoading ? (
          <div
            className="divide-y divide-border/70"
            aria-busy="true"
            aria-label="Loading notifications"
          >
            {[0, 1, 2].map((idx) => (
              <div key={idx} className="flex items-start gap-3 px-4 py-3.5">
                <Skeleton className="size-8 shrink-0 rounded-full" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-3.5 w-2/5" />
                  <Skeleton className="h-3 w-11/12" />
                  <Skeleton className="h-3 w-1/3" />
                </div>
              </div>
            ))}
          </div>
        ) : effectiveError ? (
          <div
            role="alert"
            className="flex flex-col items-center justify-center px-6 py-10 text-center"
          >
            <div className="flex size-10 items-center justify-center rounded-full bg-destructive/10 text-destructive">
              <AlertCircle className="size-5" />
            </div>
            <p className="mt-3 text-sm font-medium">
              Couldn&apos;t load notifications
            </p>
            <p className="mt-1 max-w-xs text-xs text-muted-foreground">
              {effectiveError}
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="mt-4"
              onClick={() => void refresh()}
            >
              Try again
            </Button>
          </div>
        ) : effectiveEmpty ? (
          <div className="flex flex-col items-center justify-center px-6 py-10 text-center">
            <div className="flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
              <BellOff className="size-5" />
            </div>
            <p className="mt-3 text-sm font-medium">
              {readFilter === "archived"
                ? "No archived notifications"
                : readFilter === "unread"
                  ? "No unread notifications"
                  : showCategoryFilter && categoryFilter !== "all"
                    ? "No notifications in this category"
                    : "You're all caught up"}
            </p>
            <p className="mt-1 max-w-xs text-xs text-muted-foreground">
              {readFilter === "unread" || categoryFilter !== "all"
                ? "Switch filters or use DevUI → Notifications Prototype to trigger a live Knock event."
                : "Use DevUI → Notifications Prototype to fire a live event across any Cadence category."}
            </p>
          </div>
        ) : (
          <>
            <ul role="list" aria-label="Notification list">
              {filteredItems.map((item) => (
                <NotificationItem
                  key={item.id}
                  item={item}
                  compact={isCompact}
                  onMarkAsRead={markAsRead}
                  onMarkAsUnread={markAsUnread}
                  onArchive={markAsArchived}
                  onNavigate={onNavigate}
                />
              ))}
            </ul>
            {hasMore && (
              <div className="border-t border-border/70 p-2.5 text-center">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => void fetchNextPage()}
                >
                  Load older notifications
                </Button>
              </div>
            )}
          </>
        )}
      </div>

      {/* Footer for Popover / Drawer */}
      {variant !== "page" && (
        <div className="flex items-center justify-between border-t border-border bg-muted/20 px-3.5 py-2 text-xs">
          <Link
            to="/notifications"
            onClick={onNavigate}
            className="font-medium text-primary hover:underline"
          >
            View all notifications
          </Link>
          <Link
            to="/settings"
            onClick={onNavigate}
            className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
          >
            <Settings className="size-3.5" />
            Preferences
          </Link>
        </div>
      )}
    </div>
  );
}
