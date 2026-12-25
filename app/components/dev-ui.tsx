import { useState } from "react";
import { Form, useFetcher, useLocation } from "react-router";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import type { UserRole } from "~/db/schema";
import {
  Bell,
  ChevronDown,
  ChevronUp,
  Globe,
  Send,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useCadenceNotifications } from "~/components/notifications/notification-provider";
import {
  NOTIFICATION_CATEGORY_LIST,
  type NotificationCategory,
  type PrototypeFeedStateOverride,
  type PrototypeShellMode,
  type PrototypeToastMode,
  type PrototypeToastPosition,
} from "~/lib/notifications.types";

interface DevUser {
  id: number;
  name: string;
  role: UserRole;
}

interface DevUIProps {
  users: DevUser[];
  currentUser: DevUser | null;
  devCountry: string | null;
  countryTierInfo: { tier: number; discount: number; label: string };
  countries: { code: string; name: string }[];
}

const roleBadgeColors: Record<string, string> = {
  admin: "bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300",
  instructor:
    "bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-300",
  student:
    "bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300",
};

function RoleBadge({ role }: { role: string }) {
  return (
    <span
      className={cn(
        "inline-block rounded-full px-2 py-0.5 text-xs font-medium capitalize",
        roleBadgeColors[role] ?? "bg-muted text-muted-foreground"
      )}
    >
      {role}
    </span>
  );
}

export function DevUI({ users, currentUser, devCountry, countryTierInfo, countries }: DevUIProps) {
  const [minimized, setMinimized] = useState(false);
  const [open, setOpen] = useState(false);
  const [notifPanelOpen, setNotifPanelOpen] = useState(true);
  const [selectedCategory, setSelectedCategory] =
    useState<NotificationCategory>("lesson_discussions");
  const location = useLocation();
  const triggerFetcher = useFetcher<{
    ok: boolean;
    error?: string;
    hint?: string;
    workflowRunId?: string;
    count?: number;
  }>();
  const {
    knockConfig,
    isConnected,
    metadata,
    shellMode,
    setShellMode,
    toastMode,
    setToastMode,
    toastPosition,
    setToastPosition,
    stateOverride,
    setStateOverride,
    markAllAsArchived,
  } = useCadenceNotifications();
  const isSending = triggerFetcher.state !== "idle";
  if (minimized) {
    return (
      <div className="fixed bottom-4 right-4 z-50">
        <Button
          size="sm"
          variant="outline"
          onClick={() => setMinimized(false)}
          className="bg-background/80 backdrop-blur-sm border-dashed shadow-lg"
        >
          DevUI
          <ChevronUp className="size-3" />
        </Button>
      </div>
    );
  }

  return (
    <div className="fixed bottom-4 right-4 z-50 w-72 rounded-lg border border-dashed bg-background/90 shadow-lg backdrop-blur-sm">
      <div className="flex items-center justify-between border-b border-dashed px-3 py-2">
        <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          DevUI
        </span>
        <div className="flex gap-1">
          <Button
            size="icon-xs"
            variant="ghost"
            onClick={() => setMinimized(true)}
          >
            <ChevronDown className="size-3" />
          </Button>
        </div>
      </div>

      <div className="max-h-[80vh] overflow-y-auto p-3">
        <div className="mb-2 text-xs text-muted-foreground">Current user</div>
        {currentUser ? (
          <div className="mb-3 flex items-center gap-2">
            <span className="text-sm font-medium">{currentUser.name}</span>
            <RoleBadge role={currentUser.role} />
          </div>
        ) : (
          <div className="mb-3 text-sm text-muted-foreground italic">
            No user selected
          </div>
        )}

        <div className="relative">
          <Button
            size="sm"
            variant="outline"
            className="w-full justify-between"
            onClick={() => setOpen(!open)}
          >
            Switch user
            <ChevronDown
              className={cn(
                "size-3 transition-transform",
                open && "rotate-180"
              )}
            />
          </Button>

          {open && (
            <div className="absolute bottom-full mb-1 max-h-64 w-full overflow-y-auto rounded-md border bg-popover shadow-md">
              {users.map((user) => (
                <Form
                  key={user.id}
                  method="post"
                  action={`/api/switch-user?redirectTo=${encodeURIComponent(location.pathname + location.search)}`}
                >
                  <input type="hidden" name="userId" value={user.id} />
                  <button
                    type="submit"
                    className={cn(
                      "flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-accent",
                      currentUser?.id === user.id && "bg-accent"
                    )}
                  >
                    <span className="flex-1 truncate">{user.name}</span>
                    <RoleBadge role={user.role} />
                  </button>
                </Form>
              ))}
            </div>
          )}
        </div>

        {/* Country Override (PPP) */}
        <div className="mt-3 border-t border-dashed pt-3">
          <div className="mb-2 flex items-center gap-1.5 text-xs text-muted-foreground">
            <Globe className="size-3" />
            PPP Country
          </div>
          <Form
            method="post"
            action={`/api/set-dev-country?redirectTo=${encodeURIComponent(location.pathname + location.search)}`}
          >
            <select
              name="country"
              defaultValue={devCountry ?? ""}
              onChange={(e) => e.target.form?.requestSubmit()}
              className="w-full rounded-md border bg-background px-2 py-1.5 text-sm"
            >
              <option value="">Auto-detect</option>
              {countries.map((c) => (
                <option key={c.code} value={c.code}>
                  {c.name} ({c.code})
                </option>
              ))}
            </select>
          </Form>
          {devCountry && (
            <div className="mt-1.5 text-xs text-muted-foreground">
              Tier {countryTierInfo.tier} — {countryTierInfo.label}
              {countryTierInfo.discount > 0 && (
                <span className="ml-1 font-medium text-green-600">
                  ({Math.round(countryTierInfo.discount * 100)}% discount)
                </span>
              )}
            </div>
          )}
        </div>

        {/* Notifications Prototype Controls */}
        <div className="mt-3 border-t border-dashed pt-3">
          <button
            type="button"
            onClick={() => setNotifPanelOpen(!notifPanelOpen)}
            className="flex w-full items-center justify-between text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            <span className="flex items-center gap-1.5">
              <Bell className="size-3" />
              Notifications Prototype
            </span>
            <ChevronDown
              className={cn(
                "size-3 transition-transform",
                notifPanelOpen && "rotate-180"
              )}
            />
          </button>

          {notifPanelOpen && (
            <div className="mt-2.5 space-y-2.5">
              <div className="flex items-center justify-between rounded-md bg-muted/60 px-2 py-1 text-[11px]">
                <span className="flex items-center gap-1.5 truncate">
                  <span
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      isConnected ? "bg-emerald-500" : "bg-amber-500"
                    )}
                  />
                  {isConnected
                    ? `Knock EU (${knockConfig?.userId})`
                    : "Knock idle"}
                </span>
                <span className="shrink-0 font-mono text-muted-foreground">
                  {metadata.unread_count}u
                </span>
              </div>

              <div>
                <label
                  htmlFor="proto-shell-mode"
                  className="mb-1 block text-[11px] text-muted-foreground"
                >
                  Shell Placement
                </label>
                <select
                  id="proto-shell-mode"
                  value={shellMode}
                  onChange={(e) =>
                    setShellMode(e.target.value as PrototypeShellMode)
                  }
                  className="w-full rounded-md border bg-background px-2 py-1 text-xs"
                >
                  <option value="header-bell">Header Bell + Popover</option>
                  <option value="nav-drawer">Sidebar Nav + Slide Drawer</option>
                  <option value="nav-page">Sidebar Nav → /notifications</option>
                </select>
              </div>

              <div className="grid grid-cols-2 gap-1.5">
                <div>
                  <label
                    htmlFor="proto-toast-mode"
                    className="mb-1 block text-[11px] text-muted-foreground"
                  >
                    Live Toasts
                  </label>
                  <select
                    id="proto-toast-mode"
                    value={toastMode}
                    onChange={(e) =>
                      setToastMode(e.target.value as PrototypeToastMode)
                    }
                    className="w-full rounded-md border bg-background px-1.5 py-1 text-xs"
                  >
                    <option value="all">All</option>
                    <option value="critical">Critical only</option>
                    <option value="off">Off</option>
                  </select>
                </div>
                <div>
                  <label
                    htmlFor="proto-toast-pos"
                    className="mb-1 block text-[11px] text-muted-foreground"
                  >
                    Toast Corner
                  </label>
                  <select
                    id="proto-toast-pos"
                    value={toastPosition}
                    onChange={(e) =>
                      setToastPosition(e.target.value as PrototypeToastPosition)
                    }
                    className="w-full rounded-md border bg-background px-1.5 py-1 text-xs"
                  >
                    <option value="top-right">Top-Right</option>
                    <option value="bottom-left">Bottom-Left</option>
                    <option value="bottom-right">Bottom-Right</option>
                  </select>
                </div>
              </div>

              <div>
                <label
                  htmlFor="proto-state-override"
                  className="mb-1 block text-[11px] text-muted-foreground"
                >
                  Inspect UI State
                </label>
                <select
                  id="proto-state-override"
                  value={stateOverride}
                  onChange={(e) =>
                    setStateOverride(
                      e.target.value as PrototypeFeedStateOverride
                    )
                  }
                  className="w-full rounded-md border bg-background px-2 py-1 text-xs"
                >
                  <option value="live">Live Knock Feed</option>
                  <option value="loading">Simulated Loading</option>
                  <option value="empty">Simulated Empty</option>
                  <option value="error">Simulated Error</option>
                </select>
              </div>

              <div className="border-t border-dashed pt-2">
                <label
                  htmlFor="proto-event-category"
                  className="mb-1 block text-[11px] text-muted-foreground"
                >
                  Trigger Live Knock Event
                </label>
                <select
                  id="proto-event-category"
                  value={selectedCategory}
                  onChange={(e) =>
                    setSelectedCategory(e.target.value as NotificationCategory)
                  }
                  className="mb-1.5 w-full rounded-md border bg-background px-2 py-1 text-xs"
                >
                  {NOTIFICATION_CATEGORY_LIST.map((cat) => (
                    <option key={cat.key} value={cat.key}>
                      {cat.label}
                      {cat.severity === "critical" ? " (Critical)" : ""}
                    </option>
                  ))}
                </select>

                <div className="flex gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    className="flex-1"
                    disabled={!currentUser || isSending}
                    onClick={() =>
                      triggerFetcher.submit(
                        { intent: "trigger", category: selectedCategory },
                        {
                          method: "post",
                          action: "/api/notifications/prototype",
                        }
                      )
                    }
                  >
                    <Send className="size-3" />
                    {isSending ? "Sending…" : "Send"}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={!currentUser || isSending}
                    onClick={() =>
                      triggerFetcher.submit(
                        { intent: "trigger-burst" },
                        {
                          method: "post",
                          action: "/api/notifications/prototype",
                        }
                      )
                    }
                    title="Trigger 3 notifications in sequence"
                  >
                    <Sparkles className="size-3" />
                    Burst
                  </Button>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    disabled={!isConnected}
                    onClick={() => void markAllAsArchived()}
                    title="Archive all feed items"
                    aria-label="Archive all feed items"
                  >
                    <Trash2 className="size-3" />
                  </Button>
                </div>

                {triggerFetcher.data && !triggerFetcher.data.ok && (
                  <div className="mt-2 rounded-md border border-destructive/40 bg-destructive/10 p-2 text-[11px] text-destructive">
                    <p className="font-medium">{triggerFetcher.data.error}</p>
                    {triggerFetcher.data.hint && (
                      <p className="mt-1 text-muted-foreground">
                        {triggerFetcher.data.hint}
                      </p>
                    )}
                  </div>
                )}

                {triggerFetcher.data?.ok && (
                  <p className="mt-1.5 text-[11px] text-emerald-600 dark:text-emerald-400">
                    {triggerFetcher.data.count
                      ? `Triggered ${triggerFetcher.data.count} Knock workflows.`
                      : "Triggered Knock workflow — arriving via WebSocket."}
                  </p>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
