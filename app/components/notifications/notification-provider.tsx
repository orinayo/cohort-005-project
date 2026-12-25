"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import {
  KnockFeedProvider,
  KnockProvider,
  useKnockFeed,
} from "@knocklabs/react-core";
import type { FeedItem, FeedMetadata } from "@knocklabs/client";
import {
  isNotificationCategory,
  NOTIFICATION_CATEGORIES,
  type CadenceNotificationData,
  type KnockClientConfig,
  type PrototypeFeedStateOverride,
  type PrototypeShellMode,
  type PrototypeToastMode,
  type PrototypeToastPosition,
} from "~/lib/notifications.types";

const EMPTY_METADATA: FeedMetadata = {
  total_count: 0,
  unread_count: 0,
  unseen_count: 0,
};

interface PrototypeSettings {
  shellMode: PrototypeShellMode;
  toastMode: PrototypeToastMode;
  toastPosition: PrototypeToastPosition;
  stateOverride: PrototypeFeedStateOverride;
}

interface CadenceNotificationsContextValue {
  knockConfig: KnockClientConfig | null;
  isConnected: boolean;
  items: FeedItem<CadenceNotificationData>[];
  metadata: FeedMetadata;
  loading: boolean;
  hasMore: boolean;
  error: string | null;
  markAsRead: (item: FeedItem) => Promise<void>;
  markAsUnread: (item: FeedItem) => Promise<void>;
  markAllAsRead: () => Promise<void>;
  markAllAsSeen: () => Promise<void>;
  markAsArchived: (item: FeedItem) => Promise<void>;
  markAsUnarchived: (item: FeedItem) => Promise<void>;
  markAllAsArchived: () => Promise<void>;
  refresh: (options?: { archived?: "exclude" | "only" | "include" }) => Promise<void>;
  fetchNextPage: () => Promise<void>;
  // Prototype comparison controls
  shellMode: PrototypeShellMode;
  setShellMode: (mode: PrototypeShellMode) => void;
  toastMode: PrototypeToastMode;
  setToastMode: (mode: PrototypeToastMode) => void;
  toastPosition: PrototypeToastPosition;
  setToastPosition: (pos: PrototypeToastPosition) => void;
  stateOverride: PrototypeFeedStateOverride;
  setStateOverride: (override: PrototypeFeedStateOverride) => void;
}

const CadenceNotificationsContext =
  createContext<CadenceNotificationsContextValue | null>(null);

const STORAGE_KEY = "cadence-notifications-prototype-settings";

function loadStoredSettings(): PrototypeSettings {
  const defaults: PrototypeSettings = {
    shellMode: "header-bell",
    toastMode: "critical",
    toastPosition: "top-right",
    stateOverride: "live",
  };
  if (typeof window === "undefined") return defaults;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<PrototypeSettings>;
    return {
      shellMode:
        parsed.shellMode === "header-bell" ||
        parsed.shellMode === "nav-drawer" ||
        parsed.shellMode === "nav-page"
          ? parsed.shellMode
          : defaults.shellMode,
      toastMode:
        parsed.toastMode === "all" ||
        parsed.toastMode === "critical" ||
        parsed.toastMode === "off"
          ? parsed.toastMode
          : defaults.toastMode,
      toastPosition:
        parsed.toastPosition === "top-right" ||
        parsed.toastPosition === "bottom-left" ||
        parsed.toastPosition === "bottom-right"
          ? parsed.toastPosition
          : defaults.toastPosition,
      stateOverride: "live",
    };
  } catch {
    return defaults;
  }
}

export function extractNotificationContent(
  item: FeedItem<CadenceNotificationData>
) {
  const itemData = (item.data ?? {}) as CadenceNotificationData;
  const category = isNotificationCategory(itemData.category)
    ? itemData.category
    : null;
  const categoryMeta = category ? NOTIFICATION_CATEGORIES[category] : null;

  const blockText = item.blocks
    ?.map((block) => {
      if (block.type === "markdown" || block.type === "text") {
        return block.content || block.rendered;
      }
      return "";
    })
    .filter(Boolean)
    .join(" ")
    .trim();

  const title = itemData.title || categoryMeta?.label || "Notification";
  const body = itemData.body || blockText || "You have a new notification.";
  const severity =
    itemData.severity ?? categoryMeta?.severity ?? "normal";
  const actionUrl =
    typeof itemData.action_url === "string" &&
    itemData.action_url.startsWith("/")
      ? itemData.action_url
      : null;

  return {
    title,
    body,
    category,
    categoryMeta,
    severity,
    actionUrl,
    actorName: itemData.actor_name ?? null,
    actorRole: itemData.actor_role ?? null,
    actorAvatar: itemData.actor_avatar ?? null,
    batchCount:
      typeof itemData.batch_count === "number" ? itemData.batch_count : null,
    contextLabel: itemData.context_label ?? null,
  };
}

function KnockFeedBridge({
  knockConfig,
  settings,
  setSettings,
  children,
}: {
  knockConfig: KnockClientConfig;
  settings: PrototypeSettings;
  setSettings: React.Dispatch<React.SetStateAction<PrototypeSettings>>;
  children: ReactNode;
}) {
  const { feedClient, useFeedStore } = useKnockFeed();
  const navigate = useNavigate();

  const items = useFeedStore((s) => s.items) as FeedItem<CadenceNotificationData>[];
  const metadata = useFeedStore((s) => s.metadata);
  const loading = useFeedStore((s) => s.loading);
  const pageInfo = useFeedStore((s) => s.pageInfo);

  const [error, setError] = useState<string | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");
  const toastModeRef = useRef(settings.toastMode);
  toastModeRef.current = settings.toastMode;

  const refresh = useCallback(
    async (options?: { archived?: "exclude" | "only" | "include" }) => {
      setError(null);
      try {
        const result = await feedClient.fetch(
          options?.archived ? { archived: options.archived } : undefined
        );
        if (result?.status === "error") {
          const message =
            typeof result.data?.message === "string"
              ? result.data.message
              : "Failed to load notifications from Knock.";
          setError(message);
        }
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : "Unable to connect to Knock feed."
        );
      }
    },
    [feedClient]
  );

  useEffect(() => {
    void refresh();
    feedClient.listenForUpdates();
  }, [feedClient, refresh]);

  useEffect(() => {
    const handleRealtime = ({ items: incoming }: { items: FeedItem[] }) => {
      if (!incoming || incoming.length === 0) return;

      const typed = incoming as FeedItem<CadenceNotificationData>[];
      const latest = typed[0];
      if (!latest) return;

      const parsed = extractNotificationContent(latest);
      setLiveAnnouncement(
        `New notification: ${parsed.title}. ${parsed.body}`
      );

      const mode = toastModeRef.current;
      if (mode === "off") return;
      if (mode === "critical" && parsed.severity !== "critical") return;

      const toastFn = parsed.severity === "critical" ? toast.warning : toast.info;
      toastFn(parsed.title, {
        description: parsed.body,
        action: parsed.actionUrl
          ? {
              label: "View",
              onClick: () => {
                void feedClient.markAsRead(latest);
                navigate(parsed.actionUrl!);
              },
            }
          : undefined,
      });
    };

    feedClient.on("items.received.realtime", handleRealtime);
    return () => {
      feedClient.off("items.received.realtime", handleRealtime);
    };
  }, [feedClient, navigate]);

  const markAsRead = useCallback(
    async (item: FeedItem) => {
      await feedClient.markAsRead(item);
    },
    [feedClient]
  );

  const markAsUnread = useCallback(
    async (item: FeedItem) => {
      await feedClient.markAsUnread(item);
    },
    [feedClient]
  );

  const markAllAsRead = useCallback(async () => {
    await feedClient.markAllAsRead();
  }, [feedClient]);

  const markAllAsSeen = useCallback(async () => {
    if (metadata.unseen_count > 0) {
      await feedClient.markAllAsSeen();
    }
  }, [feedClient, metadata.unseen_count]);

  const markAsArchived = useCallback(
    async (item: FeedItem) => {
      await feedClient.markAsArchived(item);
    },
    [feedClient]
  );

  const markAsUnarchived = useCallback(
    async (item: FeedItem) => {
      await feedClient.markAsUnarchived(item);
    },
    [feedClient]
  );

  const markAllAsArchived = useCallback(async () => {
    await feedClient.markAllAsArchived();
  }, [feedClient]);

  const fetchNextPage = useCallback(async () => {
    await feedClient.fetchNextPage();
  }, [feedClient]);

  const value = useMemo<CadenceNotificationsContextValue>(
    () => ({
      knockConfig,
      isConnected: true,
      items,
      metadata,
      loading,
      hasMore: Boolean(pageInfo?.after),
      error,
      markAsRead,
      markAsUnread,
      markAllAsRead,
      markAllAsSeen,
      markAsArchived,
      markAsUnarchived,
      markAllAsArchived,
      refresh,
      fetchNextPage,
      shellMode: settings.shellMode,
      setShellMode: (shellMode) =>
        setSettings((prev) => ({ ...prev, shellMode })),
      toastMode: settings.toastMode,
      setToastMode: (toastMode) =>
        setSettings((prev) => ({ ...prev, toastMode })),
      toastPosition: settings.toastPosition,
      setToastPosition: (toastPosition) =>
        setSettings((prev) => ({ ...prev, toastPosition })),
      stateOverride: settings.stateOverride,
      setStateOverride: (stateOverride) =>
        setSettings((prev) => ({ ...prev, stateOverride })),
    }),
    [
      knockConfig,
      items,
      metadata,
      loading,
      pageInfo?.after,
      error,
      markAsRead,
      markAsUnread,
      markAllAsRead,
      markAllAsSeen,
      markAsArchived,
      markAsUnarchived,
      markAllAsArchived,
      refresh,
      fetchNextPage,
      settings,
      setSettings,
    ]
  );

  return (
    <CadenceNotificationsContext.Provider value={value}>
      {children}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        {liveAnnouncement}
      </div>
    </CadenceNotificationsContext.Provider>
  );
}

export function CadenceNotificationsProvider({
  knockConfig,
  children,
}: {
  knockConfig: KnockClientConfig | null;
  children: ReactNode;
}) {
  const [isHydrated, setIsHydrated] = useState(false);
  const [settings, setSettings] = useState<PrototypeSettings>({
    shellMode: "header-bell",
    toastMode: "critical",
    toastPosition: "top-right",
    stateOverride: "live",
  });

  useEffect(() => {
    setIsHydrated(true);
    setSettings(loadStoredSettings());
  }, []);

  useEffect(() => {
    if (!isHydrated) return;
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          shellMode: settings.shellMode,
          toastMode: settings.toastMode,
          toastPosition: settings.toastPosition,
        })
      );
    } catch {}
  }, [
    isHydrated,
    settings.shellMode,
    settings.toastMode,
    settings.toastPosition,
  ]);

  const fallbackValue = useMemo<CadenceNotificationsContextValue>(
    () => ({
      knockConfig,
      isConnected: false,
      items: [],
      metadata: EMPTY_METADATA,
      loading: false,
      hasMore: false,
      error: null,
      markAsRead: async () => {},
      markAsUnread: async () => {},
      markAllAsRead: async () => {},
      markAllAsSeen: async () => {},
      markAsArchived: async () => {},
      markAsUnarchived: async () => {},
      markAllAsArchived: async () => {},
      refresh: async () => {},
      fetchNextPage: async () => {},
      shellMode: settings.shellMode,
      setShellMode: (shellMode) =>
        setSettings((prev) => ({ ...prev, shellMode })),
      toastMode: settings.toastMode,
      setToastMode: (toastMode) =>
        setSettings((prev) => ({ ...prev, toastMode })),
      toastPosition: settings.toastPosition,
      setToastPosition: (toastPosition) =>
        setSettings((prev) => ({ ...prev, toastPosition })),
      stateOverride: settings.stateOverride,
      setStateOverride: (stateOverride) =>
        setSettings((prev) => ({ ...prev, stateOverride })),
    }),
    [knockConfig, settings]
  );

  if (!isHydrated || !knockConfig) {
    return (
      <CadenceNotificationsContext.Provider value={fallbackValue}>
        {children}
      </CadenceNotificationsContext.Provider>
    );
  }

  return (
    <KnockProvider
      key={knockConfig.userId}
      apiKey={knockConfig.publicApiKey}
      host={knockConfig.apiUrl}
      user={{ id: knockConfig.userId, name: knockConfig.userName }}
      userToken={knockConfig.userToken}
      enabled={true}
    >
      <KnockFeedProvider
        feedId={knockConfig.feedChannelId}
        defaultFeedOptions={{
          page_size: 20,
          archived: "exclude",
        }}
      >
        <KnockFeedBridge
          knockConfig={knockConfig}
          settings={settings}
          setSettings={setSettings}
        >
          {children}
        </KnockFeedBridge>
      </KnockFeedProvider>
    </KnockProvider>
  );
}

export function useCadenceNotifications(): CadenceNotificationsContextValue {
  const ctx = useContext(CadenceNotificationsContext);
  if (!ctx) {
    throw new Error(
      "useCadenceNotifications must be used inside CadenceNotificationsProvider"
    );
  }
  return ctx;
}
