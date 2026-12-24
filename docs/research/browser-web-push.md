# Browser Web Push Mechanics for Cadence (Vite 7 + React Router v8 SSR)

> **Research Ticket:** `orinayo/cohort-005-project#3`
> **Target Stack:** Vite `7.1.7`, React Router `8.3.0` (`ssr: true`, `@react-router/serve`), React `19.2.7`, SQLite (`better-sqlite3` + Drizzle ORM), signed cookie sessions (`cadence_session`), `DevUI` user switcher.

---

## Executive Summary & Recommendations

1. **Keep the Service Worker push-only and serve it statically from `public/sw.js` (no `fetch` listener).**
   - Works identically in `npm run dev` (`react-router dev`) and `npm run start` (`react-router-serve`), with zero Vite plugin or SSR bundling conflicts.
   - Avoids intercepting SSR HTML or React Router `*.data` single-fetch loader requests.
   - Register from client code only (`useEffect`) with `{ scope: "/", updateViaCache: "none" }`. Because a push-only SW has no cached asset graph, `self.skipWaiting()` + `self.clients.claim()` is safe and ensures push handler fixes roll out immediately.
   - Inspection of Cadence's `@react-router/serve` (`v8.3.0`) confirms `build/client/*` (which receives `public/sw.js` during `react-router build`) is served with `max-age=0` + `ETag`, *before* the 1-hour `public/` fallback. If deploying behind a CDN/proxy, explicitly set `Cache-Control: no-cache, no-store, must-revalidate` for `/sw.js` (or serve `/sw.js` from a React Router resource route if strict headers are needed without migrating to `@react-router/express`).

2. **Standardise on Native Web Push (W3C Push API + VAPID / RFC 8292), not Firebase Cloud Messaging (FCM).**
   - All modern browsers — Chrome, Edge, Firefox, macOS Safari 16+, and iOS/iPadOS Safari 16.4+ (installed PWA) — support standard Web Push with VAPID directly, requiring **no Google/Firebase project and no Apple Developer certificate**.
   - **Impact on third-party provider selection:** Many notification orchestrators (e.g., Knock, Novu, Courier, Pusher Beams) either require **FCM registration tokens** (forcing a Firebase project, Google Cloud service account, `firebase/messaging` SDK, and `firebase-messaging-sw.js`) or lock subscriptions into a proprietary SDK/SW (e.g., OneSignal's `OneSignalSDKWorker.js`). Any provider evaluated for Cadence must either support **raw W3C `PushSubscription` + VAPID** or be weighed against the operational overhead of adopting Firebase just for web push. For a Node.js backend, the standard `web-push` package implements RFC 8030 / 8291 / 8292 directly in ~50 lines of adapter code.

3. **Follow strict browser permission & lifecycle rules.**
   - Call `Notification.requestPermission()` **synchronously inside a direct click/tap handler** after an in-app soft prompt (never on page load; no `await` before the call).
   - Treat **iOS Safari** as a conditional capability: Web Push only exists when Cadence has a valid web app manifest (`"display": "standalone"`) and the user opens the app from their Home Screen.
   - Do not rely solely on `pushsubscriptionchange` (Chromium does not reliably fire it); combine it with **passive client re-sync on authenticated load** and **server-side pruning on `410 Gone` / `404 Not Found`**.

4. **Prevent cross-user notification leaks on shared browsers and in `DevUI` with a `UNIQUE(endpoint)` 1-to-1 device lease.**
   - A browser's `PushSubscription.endpoint` belongs to the **browser profile + origin**, not the `cadence_session` cookie. Switching users in `app/components/dev-ui.tsx` via `POST /api/switch-user` leaves the Service Worker and endpoint intact, causing User A's pushes to appear while acting as User B unless explicitly detached or rebound.
   - Enforce `UNIQUE(endpoint)` in `push_subscriptions`, pass the cached `pushEndpoint` as a hidden field on logout (`api.logout.ts`) and DevUI switch (`api.switch-user.ts`) to detach the old user server-side, and reconcile ownership on mount in `app/routes/layout.app.tsx`.

---

## 1. Cadence Codebase Context

Relevant characteristics verified from the repository:

| Area | File(s) | Current Behaviour |
| --- | --- | --- |
| Build & SSR | `package.json`, `vite.config.ts`, `react-router.config.ts` | Vite `7.1.7`, React Router `8.3.0` (`ssr: true`, `future.unstable_optimizeDeps: true`), plugins: `tailwindcss()`, `reactRouter()`, `tsconfigPaths()`. No custom `entry.client.tsx` yet. |
| Production server | `package.json`, `@react-router/serve` (`dist/cli.js`) | Runs `react-router-serve ./build/server/index.js`. Mounts static middleware in order: (1) `/assets` from `build/client/assets` (`immutable`, `maxAge: "1y"`), (2) `/` from `build/client` (`maxAge: 0` default + `ETag`), (3) `/` from `public` (`maxAge: "1h"`), (4) React Router catch-all `/{*splat}`. |
| Public assets | `public/` | Contains `favicon.svg` and `images/`. No `manifest.webmanifest` or `sw.js` yet. |
| Auth & sessions | `app/lib/session.ts` | Signed `httpOnly`, `sameSite: "lax"`, `path: "/"` cookie (`cadence_session`) storing `{ userId, devCountry }`. |
| App shell & toasts | `app/root.tsx`, `app/routes/layout.app.tsx` | `layout.app.tsx` loads `currentUser` on every authenticated route and renders `<Sidebar>`, `<Outlet>`, `<DevUI>`, and Sonner `<Toaster>`. |
| User switching & logout | `app/components/dev-ui.tsx`, `app/routes/api.switch-user.ts`, `app/routes/api.logout.ts` | Both use standard React Router `<Form method="post">` actions that mutate/destroy the `httpOnly` cookie and `redirect` purely server-side without running client-side cleanup. |

---

## 2. Service Worker Mechanics in Vite 7 + React Router v8 SSR

### 2.1 Serving Strategy Comparison

| Strategy | How It Works | Dev (`react-router dev`) | Prod (`react-router build` + `start`) | Verdict for Cadence |
| --- | --- | --- | --- | --- |
| **A. Static `public/sw.js` (vanilla JS)** | Plain JS file in `public/sw.js`, copied verbatim to `build/client/sw.js`. | Served directly at `/sw.js` by Vite dev server. | Served from `build/client/sw.js` by `@react-router/serve` with `Cache-Control: public, max-age=0` + `ETag`. | **Recommended.** Push-only SW is ~60–90 lines; zero bundler risk, identical dev/prod URL and scope. |
| **B. React Router resource route (`app/routes/sw.ts`)** | `route("sw.js", "routes/sw.ts")` returns `new Response(swCode, { headers })` (with no `public/sw.js` file present). | Served via React Router dev loader at `/sw.js`. | Served via SSR handler with full control over `Cache-Control: no-cache, no-store, must-revalidate` and build version injection, without ejecting from `@react-router/serve`. | **Good fallback** if strict `no-store` headers or runtime config injection are needed before adopting a custom Express server or CDN rules. |
| **C. `vite-plugin-pwa` (`injectManifest`)** | Compiles `app/sw.ts` with Rollup + Workbox and injects precache manifest. | Requires `devOptions: { enabled: true }` virtual SW. | Adds Workbox + manifest pipeline; can conflict with React Router v8 multi-environment SSR builds. | **Overkill** unless Cadence later adds offline caching / full PWA precaching. |
| **D. Custom `build.rollupOptions.input`** | Secondary Rollup entry emitting `sw.js`. | **Broken out-of-the-box** (404s in `vite dev` without custom dev middleware). | Compiles TS cleanly for production. | **Avoid.** High maintenance for dev/prod parity. |

### 2.2 Critical SSR Rule: Keep the Push Service Worker Fetch-Free

Never attach a `fetch` event listener to a push-only Service Worker in a React Router SSR app:

- React Router v8 SSR uses dynamic HTML responses and `*.data` single-fetch loader requests tied to `cadence_session` cookies. Accidentally caching either produces stale user data, broken mutations, or cross-user cache leaks.
- Even a no-op `self.addEventListener("fetch", () => {})` forces the browser to spin up the Service Worker thread on every navigation (navigation preload / startup latency penalty).
- A Service Worker with only `install`, `activate`, `push`, `notificationclick`, and `pushsubscriptionchange` listeners adds **zero overhead** to page loads and never interferes with Vite HMR in development.

### 2.3 Registration, Scope, Caching, and Updates

- **Client-only registration:** Register inside a `useEffect` mounted in `app/routes/layout.app.tsx` (or a dedicated client hook), guarded by:
  ```ts
  if (
    typeof window === "undefined" ||
    !("serviceWorker" in navigator) ||
    !("PushManager" in window)
  ) {
    return;
  }

  const registration = await navigator.serviceWorker.register("/sw.js", {
    scope: "/",
    updateViaCache: "none",
  });
  ```
- **Root scope (`/sw.js` → scope `/`):** Placing the script at the origin root lets the Service Worker manage all Cadence routes (`/dashboard`, `/courses/*`, `/instructor/*`, `/admin/*`) when focusing or opening tabs on `notificationclick`. Never move it under `/assets/sw.js` unless you also emit a `Service-Worker-Allowed: /` HTTP response header.
- **HTTP caching & `updateViaCache: "none"`:**
  - Per the W3C Service Workers specification, browsers cap HTTP cache lifetimes for SW update checks at **24 hours** regardless of `Cache-Control: max-age`.
  - Setting `updateViaCache: "none"` instructs the browser to bypass the browser HTTP cache on every update check (for both `/sw.js` and any `importScripts()`).
  - In production behind a CDN or reverse proxy (Cloudflare, CloudFront, Nginx, Fly.io), also enforce `Cache-Control: no-cache, no-store, must-revalidate` on `/sw.js` so edge caches cannot serve stale worker bytes.
  - Note: `@react-router/serve` does not accept custom middleware options; if Cadence ever needs custom Express headers at the Node layer, either migrate to `@react-router/express` or serve `/sw.js` via a React Router resource route (Strategy B).
- **Versioning & activation lifecycle:**
  - **Never change the SW filename** (e.g., `/sw-v2.js`) to version it. Changing the URL registers a *separate* Service Worker and can orphan or disrupt the existing `PushSubscription` attached to the original registration.
  - Browsers detect updates via a **byte-for-byte comparison** of `/sw.js` on navigation, `registration.update()`, or functional events (`push`) if >24 hours have elapsed since the last check. Include a comment/constant (`const SW_VERSION = "1";`) if you need to force a 1-byte diff.
  - For a **push-only SW** (no precached JS/CSS chunks), calling `self.skipWaiting()` in `install` and `self.clients.claim()` in `activate` is safe and recommended so bug fixes to push payload rendering take effect immediately without waiting for every Cadence tab to close.

### 2.4 Production-Grade Push Service Worker Skeleton (`public/sw.js`)

```js
// public/sw.js — Push-only Service Worker (no fetch handler)
const SW_VERSION = "1";

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let payload = {
    title: "Cadence",
    body: "You have a new notification.",
    url: "/dashboard",
  };

  if (event.data) {
    try {
      payload = { ...payload, ...event.data.json() };
    } catch {
      payload.body = event.data.text();
    }
  }

  // Every push event MUST display a visible notification (strictly enforced by Safari/WebKit)
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: "/favicon.svg",
      badge: "/favicon.svg",
      tag: payload.tag,
      data: {
        url: typeof payload.url === "string" && payload.url.startsWith("/")
          ? payload.url
          : "/dashboard",
      },
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetPath = event.notification.data?.url || "/dashboard";
  const targetUrl = new URL(targetPath, self.location.origin).href;

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (client.url.startsWith(self.location.origin) && "focus" in client) {
          client.navigate(targetUrl);
          return client.focus();
        }
      }
      return self.clients.openWindow(targetUrl);
    })
  );
});
```

---

## 3. Push Protocols & Real-World Browser Matrix

### 3.1 The Open Web Push Protocol Stack (IETF + W3C)

Standard Browser Web Push is composed of three IETF RFCs plus two W3C browser APIs:

| Standard | Role | Key Technical Constraints |
| --- | --- | --- |
| **RFC 8030** (HTTP Push) | Server → Push Service HTTP delivery protocol. | Requires `TTL` header (seconds; `0` = drop if offline). Optional `Urgency` (`very-low`, `low`, `normal`, `high`) and `Topic` (≤ 32 URL-safe Base64 chars to collapse queued offline notifications). |
| **RFC 8291** (Message Encryption) | End-to-end `aes128gcm` payload encryption using subscriber's `p256dh` public key + `auth` secret. | Push vendor (Google/Mozilla/Apple) cannot read notification content. **Maximum encrypted payload is 4,096 bytes (4 KB)** — keep JSON plaintext ≤ ~3 KB to allow encryption overhead. |
| **RFC 8292** (VAPID) | Application server authentication via self-signed ES256 (P-256) JWT in `Authorization: vapid t=<jwt>, k=<pubkey>`. | JWT requires `aud` (push service origin), `exp` (≤ 24 hours), and `sub` (`mailto:` or `https:` operator contact). Binds subscription to your VAPID public key (`applicationServerKey`). |
| **W3C Push API & Notifications API** | Browser client subscription (`PushManager`) and OS banner rendering (`ServiceWorkerRegistration.showNotification`). | Always pass `{ userVisibleOnly: true }` to `pushManager.subscribe()`. |

### 3.2 Native Web Push (VAPID) vs. Firebase Cloud Messaging (FCM)

| Dimension | Native Web Push (VAPID) | Firebase Cloud Messaging (FCM for Web) |
| --- | --- | --- |
| **How it routes** | Cadence backend sends RFC 8030/8291/8292 HTTP POST directly to each browser's push service (`fcm.googleapis.com`, `updates.push.services.mozilla.com`, `web.push.apple.com`). | Cadence backend calls Google's FCM HTTP v1 API (`firebase-admin`); Google proxies/translates to browser endpoints. |
| **Credentials required** | One self-generated P-256 VAPID key pair (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`). Zero external accounts. | Google Cloud / Firebase project, Service Account JSON, Web Firebase config, **plus** a VAPID key pair generated in Firebase Console (still required for Safari/W3C). |
| **Frontend footprint** | Zero extra libraries — native browser `PushManager` API + tiny `public/sw.js`. | `firebase/app` + `firebase/messaging` client SDK + `public/firebase-messaging-sw.js` (usually loading `importScripts` compat bundles from `gstatic.com`). |
| **Server library (Node.js)** | `web-push` (mature, battle-tested Node library implementing RFC 8291/8292). | `firebase-admin`. |
| **Local dev friction** | Trivial: generate keys once with `npx web-push generate-vapid-keys`, add to `.env`. | Requires creating/sharing a Firebase project and service account credentials. |
| **Vendor lock-in** | None. Cadence owns every `PushSubscription` (`endpoint`, `p256dh`, `auth`) in SQLite. | Medium. Subscribers are keyed by opaque FCM registration tokens tied to a Firebase project. |
| **When to prefer** | **Web-only apps like Cadence.** | Only when shipping native iOS/Android mobile apps and wanting unified FCM topic/device fan-out. |

#### Critical Implications for Third-Party Notification Provider Selection

When evaluating notification platforms (e.g., Knock, Novu, Courier, OneSignal, Pusher Beams) for Cadence:

- **FCM-only web push providers add hidden Firebase lock-in:** Providers whose "Push" channel only accepts FCM device tokens (or APNs certs) force Cadence to create a Firebase project, bundle `firebase/messaging`, and maintain `firebase-messaging-sw.js` even though browsers support standard VAPID directly.
- **Proprietary Web Push SDKs take over your Service Worker:** Platforms like OneSignal inject their own `OneSignalSDKWorker.js` and store endpoints on their servers, complicating custom React Router navigation logic, DevUI user switching, and future migration.
- **What to look for if using an orchestrator:** Confirm whether the provider supports **native W3C Web Push (VAPID)** directly (storing `{ endpoint, keys: { p256dh, auth } }`), or expose a thin custom channel/webhook that calls Cadence's own `web-push` dispatcher so Cadence keeps ownership of `public/sw.js` and `push_subscriptions`.

### 3.3 Real-World Browser Support Matrix

| Browser / Platform | Push Service Endpoint | Native VAPID Support | Key Constraints & Caveats |
| --- | --- | --- | --- |
| **Chrome** (Desktop & Android) | `fcm.googleapis.com` | Full | Auto-enrolls low-opt-in sites into **Quieter Notification UI** (address-bar bell) since Chrome 80. **Incognito:** Push/notifications blocked (`Notification.permission` reports `"denied"` or subscribe rejects). |
| **Microsoft Edge** (Desktop & Mobile) | `fcm.googleapis.com` (Windows Action Center integration) | Full | Chromium-based; follows Chrome's push stack and quiet prompt heuristics. |
| **Firefox** (Desktop & Android) | `updates.push.services.mozilla.com` (Mozilla Autopush) | Full | Enforces strict user gesture for `Notification.requestPermission()` since Firefox 72. Best native `pushsubscriptionchange` support. **Private Browsing:** Service Workers / Push disabled. |
| **macOS Safari** (16+ / macOS Ventura+) | `web.push.apple.com` (APNs under the hood) | Full (no Apple Dev account needed) | Works in regular Safari tabs. Strict user gesture required. **No silent push:** every `push` event *must* call `showNotification()`, or WebKit automatically revokes push permission for the origin. |
| **iOS / iPadOS Safari** (16.4+) | `web.push.apple.com` | **Standalone PWA only** | **Requires "Add to Home Screen":** `PushManager` and `Notification` are `undefined` in normal Safari tabs and third-party iOS browsers/WebViews. Requires `<link rel="manifest" href="/manifest.webmanifest">` with `"display": "standalone"` (or `"fullscreen"`). **Isolated storage:** cookies/sessions in the Home Screen PWA are separate from Safari tabs — users must log in again inside the PWA. *(EU DMA note: Apple reversed its Feb 2024 beta removal in Mar 2024 before iOS 17.4 shipped; Home Screen Web Push remains supported globally including the EU.)* |
| **Brave** (Desktop & Mobile) | `fcm.googleapis.com` (opt-in) | Disabled by default | Brave disables Google push services by default; `pushManager.subscribe()` rejects with `DOMException: Registration failed - push service error`. Users must enable **"Use Google services for push messaging"** in `brave://settings/privacy`. Surface a clear UI hint on this error. |

---

## 4. Permission & Subscription Lifecycle

### 4.1 User-Gesture Enforcement & Soft-Prompt (Double Opt-In) Pattern

- **Hard browser constraint:** Firefox 72+, Safari 12.1+/16+, and iOS 16.4+ reject `Notification.requestPermission()` unless invoked directly inside a transient user activation (`click` / `tap`). Calling it on page load fails on Safari/Firefox and triggers Chrome's Quieter Notification UI penalty, collapsing opt-in rates.
- **Avoid async breaks before the prompt:** On Safari/WebKit, awaiting a `fetch()` or `navigator.serviceWorker.register()` *before* calling `Notification.requestPermission()` can expire the transient user gesture token. Register the Service Worker passively on page load, and invoke `Notification.requestPermission()` as the **first synchronous call** inside the button `onClick` handler:
  ```ts
  async function handleEnablePush() {
    // 1. Call synchronously inside click handler before any await
    const permission = await Notification.requestPermission();
    if (permission !== "granted") return;

    // 2. Now safe to await SW readiness and subscribe
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
    });

    await fetch("/api/push/subscriptions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(subscription.toJSON()),
    });
  }
  ```
- **Double opt-in / soft-prompt UX for Cadence:**
  1. Never trigger the native browser dialog on first visit.
  2. Offer an explicit **"Browser Notifications"** control in `/settings` (and optionally a dismissible contextual banner after a high-intent action such as enrolling in a course or asking an instructor a question).
  3. On iOS when `!isStandalone` (`!window.matchMedia("(display-mode: standalone)").matches` and `!(navigator as any).standalone`), display concise **"Add to Home Screen"** instructions (Share → Add to Home Screen → reopen Cadence) instead of a non-functional toggle.

### 4.2 Handling `denied` and Unsupported States

Detect and branch cleanly across five client capability states:

1. **Unsupported (`!("serviceWorker" in navigator) || !("PushManager" in window)`):** Hide or disable the toggle; if iOS non-standalone, show the PWA install hint.
2. **Default (`Notification.permission === "default"`):** Show the soft-prompt CTA ("Enable browser notifications").
3. **Granted & subscribed:** Show active state + "Disable on this device" button.
4. **Denied (`Notification.permission === "denied"`):** Browsers provide **no API to re-prompt** once denied. Show a non-intrusive notice ("Notifications are blocked in your browser") with brief instructions to reset via the address-bar site permissions icon (and OS notification settings on macOS/Windows if applicable). Never nag on every page load.
5. **Brave / Push service blocked (`AbortError` / `Push service error`):** Catch `subscribe()` errors and explain that the browser's push service may be disabled (e.g., Brave's *"Use Google services for push messaging"* setting or Private/Incognito mode).

### 4.3 Multi-Device Subscriptions per User

A single Cadence user may subscribe from multiple devices/browsers (e.g., laptop Chrome + work Firefox + iPhone Home Screen PWA).

- **Data model:** Store a `push_subscriptions` table with `1 user → N endpoints`, while enforcing **`UNIQUE(endpoint)`** so a single browser endpoint can belong to **at most one user** at any time (see Section 5.2):
  ```ts
  // Conceptual Drizzle SQLite schema
  export const pushSubscriptions = sqliteTable("push_subscriptions", {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull().unique(), // 1-to-1 active owner per browser
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    userAgent: text("user_agent"),
    createdAt: text("created_at").notNull(),
    lastSeenAt: text("last_seen_at").notNull(),
  });
  ```
- **Delivery fan-out:** Query all rows for `userId` and dispatch with `Promise.allSettled(...)` so one slow or dead endpoint never blocks delivery to the user's other devices.

### 4.4 Subscription Rotation (`pushsubscriptionchange`) & Passive Re-Sync

Push services can rotate endpoints/keys in the background.

- **Implement `pushsubscriptionchange` in `public/sw.js`** (supported reliably in Firefox, partial/inconsistent in Safari):
  ```js
  self.addEventListener("pushsubscriptionchange", (event) => {
    event.waitUntil(
      (async () => {
        const appServerKey = event.oldSubscription?.options?.applicationServerKey;
        if (!appServerKey) return;
        const newSub = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: appServerKey,
        });
        await fetch("/api/push/subscriptions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({
            oldEndpoint: event.oldSubscription?.endpoint ?? null,
            subscription: newSub.toJSON(),
          }),
        });
      })()
    );
  });
  ```
- **Chromium caveat:** Chrome and Edge **do not reliably fire `pushsubscriptionchange`**.
- **Required complement — passive re-sync on app load:** Whenever an authenticated user loads Cadence and `Notification.permission === "granted"`, check `registration.pushManager.getSubscription()`. If the user has opted in on this device and the endpoint/keys differ from the last synced value cached in `localStorage` (or `lastSeenAt` is stale), upsert the current subscription to `/api/push/subscriptions`.

### 4.5 Handling Push Service Errors & Pruning Expired Endpoints

| Push Service HTTP Status | Meaning | Required Server Action |
| --- | --- | --- |
| `200` / `201` / `202` | Accepted by push service. | Mark delivery succeeded. |
| **`410 Gone`** / **`404 Not Found`** | Subscription expired, revoked by user, cleared site data, or revoked by Safari for silent push. | **Delete the row from `push_subscriptions` immediately.** Never retry. |
| `401 Unauthorized` / `403 Forbidden` | Invalid VAPID JWT, clock skew, or VAPID public/private key mismatch. | Log high-severity config error. Do **not** blindly delete subscriptions unless intentionally rotating VAPID keys. |
| `413 Payload Too Large` | Encrypted payload > 4 KB. | Truncate/fix payload builder; do not delete subscription. |
| `429 Too Many Requests` / `5xx` | Rate limited or transient push vendor outage. | Retry with exponential backoff, respecting `Retry-After` header. |

### 4.6 Unsubscribe & Token Dissociation on Logout

Separate two distinct user intents:

1. **Explicit "Disable browser notifications on this device" (in `/settings`):**
   - Call `await subscription.unsubscribe()` in the browser **and** `DELETE /api/push/subscriptions` on the backend.
2. **Logout (`POST /api/logout`):**
   - **Detach/delete the `endpoint` row on the backend immediately** so the logged-out user never receives private notifications on a shared device.
   - Avoid relying on `subscription.unsubscribe()` alone (if the tab closes mid-logout or `unsubscribe()` fails, the backend would still hold the endpoint). Detaching server-side is authoritative and instantaneous, while keeping the browser permission intact if the same user logs back in later.

---

## 5. Local Development & Cadence's DevUI Multi-User Switching

### 5.1 `localhost` Secure Context Behavior (No HTTPS Required)

- Per the W3C Secure Contexts specification, `http://localhost:<port>`, `http://127.0.0.1:<port>`, and `http://[::1]:<port>` are **potentially trustworthy origins**.
- Chrome, Edge, Firefox, and macOS Safari 16+ allow **Service Workers, `Notification.requestPermission()`, and `PushManager.subscribe()` over plain HTTP `localhost`** with no self-signed TLS certificate required.
- Push notifications work end-to-end locally because the browser talks to the real vendor push service (`fcm.googleapis.com` / Mozilla Autopush / `web.push.apple.com`) and the local Cadence Node process posts encrypted payloads to that HTTPS endpoint.
- **Local dev caveats:**
  - **Outbound internet required:** Both browser and local Node server must reach the vendor push endpoints (offline/air-gapped environments cannot deliver real Web Push).
  - **Mobile / LAN testing requires HTTPS:** Accessing Vite via a LAN IP (`http://192.168.x.x:5173`) or custom domain (`http://cadence.local`) is **not** a secure context. Testing iOS Home Screen PWA push on a real iPhone requires an HTTPS tunnel (e.g., Cloudflare Tunnel, ngrok, Tailscale Funnel) or a trusted local CA (`mkcert`).
  - **macOS Safari HSTS trap:** If another local project previously served an HSTS header on `localhost`, Safari may force-redirect `http://localhost` to `https://` and reject the connection. Clearing `~/Library/Cookies/HSTS.plist` and restarting `nsurlstoraged` resolves it.

### 5.2 The Cadence-Specific Edge Case: DevUI User Switching

#### Why Cross-User Notification Leaks Happen

In Cadence, `app/components/dev-ui.tsx` lets developers switch instantaneously between seeded users (Student, Instructor, Admin) inside a **single browser tab/profile**:

```tsx
// app/components/dev-ui.tsx (lines 111–114)
<Form
  key={user.id}
  method="post"
  action={`/api/switch-user?redirectTo=${encodeURIComponent(location.pathname + location.search)}`}
>
```

`app/routes/api.switch-user.ts` overwrites `userId` in the `httpOnly` `cadence_session` cookie and redirects. However:

1. A `PushSubscription` (`endpoint`, `p256dh`, `auth`) is scoped to the **browser profile + origin (`http://localhost:5173`)**, completely independent of `cadence_session`.
2. When a developer enables push as **Alice (Student)** and then switches to **Bob (Instructor)** in `DevUI`, the browser keeps the exact same Service Worker and `endpoint`.
3. If the database still maps that `endpoint` to Alice (or worse, uses a composite `(userId, endpoint)` key that allows *both* Alice and Bob to hold the same endpoint), **Alice's notifications pop up while using Cadence as Bob** — or both accounts fire notifications into the same OS desktop tray. The exact same failure mode occurs in production when two people share a computer.

#### Production-Safe Defense-in-Depth Architecture

Apply four layers that solve both `DevUI` switching and shared production computers cleanly:

1. **Database invariant — `UNIQUE(endpoint)` (1-to-1 active owner):**
   - Never use `UNIQUE(user_id, endpoint)`. Make `endpoint` itself `UNIQUE`.
   - Upserting a subscription (`ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, last_seen_at = excluded.last_seen_at`) **atomically reassigns** the device to the new user and strips the previous user — making dual-user leaks structurally impossible.

2. **Pass the cached `pushEndpoint` on `DevUI` switch & Logout (`api.switch-user.ts`, `api.logout.ts`):**
   - Read `registration.pushManager.getSubscription()` once on mount in a small client hook and hold `endpoint` in React state (no async delay at submit time).
   - Include `<input type="hidden" name="pushEndpoint" value={pushEndpoint ?? ""} />` inside the `<Form>` in `app/components/dev-ui.tsx` and the logout form.
   - In `app/routes/api.logout.ts`: read `oldUserId = await getCurrentUserId(request)` and `pushEndpoint` from `formData`, and **delete** `push_subscriptions` where `endpoint = pushEndpoint AND user_id = oldUserId` before calling `destroySession(request)`.
   - In `app/routes/api.switch-user.ts`: read `oldUserId` and `pushEndpoint` before switching `userId` and **detach (delete)** `oldUserId`'s row for `pushEndpoint`.
   - *Important UX distinction:* Do **not** silently subscribe User B just because User A had browser permission (on a shared production device, User B did not consent). After detaching User A, User B simply sees "Enable browser notifications" (which takes 1 click with no OS prompt since permission is already `"granted"`). Optionally, `DevUI` itself (dev-only) can display which user currently owns this browser's push endpoint or provide a dev convenience checkbox *"Auto-rebind push on switch"*.

3. **Client reconciliation on mount/user change (`app/routes/layout.app.tsx`):**
   - Because sessions can also change via `/login`, cookie expiry, or another browser tab, run a `useEffect` keyed on `currentUser?.id` in `AppLayout`:
     - If `currentUser` is `null` and a local subscription exists, call `POST /api/push/detach` with `{ endpoint }` to ensure no lingering binding remains.
     - If `currentUser.id` differs from the user currently bound to `endpoint` (returned by `layout.app.tsx` loader or a lightweight sync endpoint), either prompt the user to bind push to their account or detach the stale previous owner immediately.

4. **Minimize sensitive PII in push payloads & guard click targets:**
   - Keep notification body text concise and non-sensitive (e.g., *"New reply in TypeScript Fundamentals"* rather than private account/payment details).
   - `notificationclick` navigates to a Cadence route protected by `getCurrentUserId(request)` and role/ownership checks on the server.

#### Local Dev Testing Pattern for Two Concurrent Users

Because one browser profile can only have one `PushSubscription` per origin, testing live user-to-user notification flows locally (e.g., **Student posts a question → Instructor receives Web Push**) works best with **two isolated browser profiles**:
- Chrome Profile A (logged in as Student) + Chrome Profile B or Firefox (logged in as Instructor), both pointed at `http://localhost:5173`.
- Each profile maintains its own `cadence_session` cookie, Service Worker instance, and distinct vendor push `endpoint`.

---

## 6. References & Specifications

- **IETF RFC 8030 — Generic Event Delivery Using HTTP Push:** https://datatracker.ietf.org/doc/html/rfc8030
- **IETF RFC 8291 — Message Encryption for Web Push:** https://datatracker.ietf.org/doc/html/rfc8291
- **IETF RFC 8292 — Voluntary Application Server Identification (VAPID) for Web Push:** https://datatracker.ietf.org/doc/html/rfc8292
- **W3C Push API Specification:** https://w3c.github.io/push-api/
- **W3C Service Workers Specification (`updateViaCache` & 24h cap):** https://w3c.github.io/ServiceWorker/
- **W3C Secure Contexts Specification (`localhost`):** https://w3c.github.io/webappsec-secure-contexts/
- **MDN — Push API:** https://developer.mozilla.org/en-US/docs/Web/API/Push_API
- **MDN — `ServiceWorkerContainer.register()` (`updateViaCache`):** https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerContainer/register
- **MDN — `Notification.requestPermission()`:** https://developer.mozilla.org/en-US/docs/Web/API/Notification/requestPermission_static
- **MDN — `pushsubscriptionchange` event:** https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerGlobalScope/pushsubscriptionchange_event
- **WebKit Blog — Meet Web Push (macOS Safari 16, VAPID, no silent push):** https://webkit.org/blog/12945/meet-web-push/
- **WebKit Blog — Web Push for Web Apps on iOS and iPadOS (Safari 16.4+ Home Screen PWA):** https://webkit.org/blog/13872/web-push-for-web-apps-on-ios-and-ipados/
- **Chromium Blog — Introducing Quieter Permission UI for Notifications:** https://blog.chromium.org/2020/01/introducing-quieter-permission-ui-for.html
- **Firebase Cloud Messaging — Set up a JavaScript Firebase Cloud Messaging client app:** https://firebase.google.com/docs/cloud-messaging/js/client
- **`web-push` Node.js library (RFC 8291/8292):** https://github.com/web-push-libs/web-push
