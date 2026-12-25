"use client";

import { useNavigate } from "react-router";
import type { FeedItem } from "@knocklabs/client";
import {
  Archive,
  Check,
  CircleDot,
  GraduationCap,
  HelpCircle,
  MessageSquare,
  RotateCcw,
  ShieldAlert,
  UserCheck,
  UsersRound,
} from "lucide-react";
import { cn } from "~/lib/utils";
import { UserAvatar } from "~/components/user-avatar";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import type {
  CadenceNotificationData,
  NotificationCategory,
} from "~/lib/notifications.types";
import { extractNotificationContent } from "./notification-provider";

function getCategoryIcon(category: NotificationCategory | null) {
  switch (category) {
    case "lesson_discussions":
      return <MessageSquare className="size-3.5" />;
    case "refunds":
      return <RotateCcw className="size-3.5" />;
    case "account_course_status":
      return <UserCheck className="size-3.5" />;
    case "team_licence_activity":
      return <UsersRound className="size-3.5" />;
    case "student_questions":
      return <HelpCircle className="size-3.5" />;
    case "course_enrolments":
      return <GraduationCap className="size-3.5" />;
    case "admin_operations":
      return <ShieldAlert className="size-3.5" />;
    default:
      return <MessageSquare className="size-3.5" />;
  }
}

export function formatRelativeTime(isoDate: string): string {
  const timestamp = Date.parse(isoDate);
  if (Number.isNaN(timestamp)) return "";
  const diffSeconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSeconds < 45) return "Just now";
  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) return `${diffMinutes}m ago`;
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  return new Date(timestamp).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}

interface NotificationItemProps {
  item: FeedItem<CadenceNotificationData>;
  compact?: boolean;
  onMarkAsRead: (item: FeedItem) => Promise<void>;
  onMarkAsUnread: (item: FeedItem) => Promise<void>;
  onArchive: (item: FeedItem) => Promise<void>;
  onNavigate?: () => void;
}

export function NotificationItem({
  item,
  compact = false,
  onMarkAsRead,
  onMarkAsUnread,
  onArchive,
  onNavigate,
}: NotificationItemProps) {
  const navigate = useNavigate();
  const isUnread = !item.read_at;
  const content = extractNotificationContent(item);
  const isCritical = content.severity === "critical";
  const timeAgo = formatRelativeTime(item.inserted_at);

  function handleActivate() {
    if (isUnread) {
      void onMarkAsRead(item);
    }
    onNavigate?.();
    if (content.actionUrl) {
      navigate(content.actionUrl);
    }
  }

  return (
    <li
      className={cn(
        "group relative flex items-start gap-3 border-b border-border/70 transition-colors last:border-b-0",
        compact ? "px-3.5 py-3" : "px-4 py-4",
        isUnread
          ? "bg-primary/[0.03] hover:bg-accent/70 dark:bg-primary/[0.06] dark:hover:bg-accent/50"
          : "bg-transparent hover:bg-accent/40",
        isCritical && isUnread && "border-l-2 border-l-amber-500 dark:border-l-amber-400"
      )}
    >
      {/* Left: Actor Avatar or System Category Icon */}
      <div className="relative mt-0.5 shrink-0">
        {content.actorName && content.actorRole !== "System" ? (
          <UserAvatar
            name={content.actorName}
            avatarUrl={content.actorAvatar}
            className="size-8"
          />
        ) : (
          <div
            className={cn(
              "flex size-8 items-center justify-center rounded-full border",
              isCritical
                ? "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-800/70 dark:bg-amber-950/60 dark:text-amber-300"
                : "border-border bg-muted text-muted-foreground"
            )}
          >
            {getCategoryIcon(content.category)}
          </div>
        )}

        {content.actorName && content.actorRole !== "System" && (
          <span
            aria-hidden="true"
            className={cn(
              "absolute -right-1 -bottom-1 flex size-4 items-center justify-center rounded-full border border-background shadow-xs",
              isCritical
                ? "bg-amber-500 text-white"
                : "bg-muted text-muted-foreground"
            )}
          >
            <span className="scale-75">{getCategoryIcon(content.category)}</span>
          </span>
        )}
      </div>

      {/* Center: Clickable Notification Content */}
      <button
        type="button"
        onClick={handleActivate}
        className="min-w-0 flex-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
      >
        <div className="flex flex-wrap items-center gap-1.5">
          {isUnread && (
            <span
              className="size-2 shrink-0 rounded-full bg-blue-600 dark:bg-blue-400"
              aria-label="Unread"
            />
          )}
          <span
            className={cn(
              "text-sm leading-snug",
              isUnread
                ? "font-semibold text-foreground"
                : "font-medium text-foreground/80"
            )}
          >
            {content.title}
          </span>
          {content.batchCount && content.batchCount > 1 && (
            <Badge variant="info" className="px-1.5 py-0 text-[10px]">
              {content.batchCount} grouped
            </Badge>
          )}
        </div>

        <p
          className={cn(
            "mt-1 text-xs leading-relaxed text-muted-foreground",
            compact && "line-clamp-2"
          )}
        >
          {content.body}
        </p>

        <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground/80">
          {content.categoryMeta && (
            <Badge
              variant={isCritical ? "warning" : "secondary"}
              className="px-1.5 py-0 text-[10px]"
            >
              {content.categoryMeta.shortLabel}
            </Badge>
          )}
          {content.contextLabel && (
            <span className="truncate max-w-[160px]">{content.contextLabel}</span>
          )}
          {timeAgo && (
            <>
              <span aria-hidden="true">·</span>
              <time dateTime={item.inserted_at}>{timeAgo}</time>
            </>
          )}
        </div>
      </button>

      {/* Right: Keyboard-accessible Quick Actions */}
      <div className="flex shrink-0 items-center gap-0.5 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 transition-opacity">
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          title={isUnread ? "Mark as read" : "Mark as unread"}
          aria-label={isUnread ? "Mark as read" : "Mark as unread"}
          onClick={(e) => {
            e.stopPropagation();
            if (isUnread) {
              void onMarkAsRead(item);
            } else {
              void onMarkAsUnread(item);
            }
          }}
        >
          {isUnread ? (
            <Check className="size-3.5" />
          ) : (
            <CircleDot className="size-3.5" />
          )}
        </Button>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          title="Archive notification"
          aria-label="Archive notification"
          onClick={(e) => {
            e.stopPropagation();
            void onArchive(item);
          }}
        >
          <Archive className="size-3.5" />
        </Button>
      </div>
    </li>
  );
}
