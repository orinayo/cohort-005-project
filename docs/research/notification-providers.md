# Managed SaaS Notification Providers for Cadence

**Issue:** `orinayo/cohort-005-project#2`  
**Status:** Research complete — feeds downstream provider selection decision  
**Scope:** Equal-footing evaluation of **Knock**, **Novu Cloud**, **MagicBell**, **Courier**, **SuprSend**, and **OneSignal** for a production-grade notification system in Cadence.

---

## 1. Executive Summary & Shortlist

No single managed provider wins on every axis without trade-offs. The core architectural tension for Cadence is **React 19 + Preferences + pricing ramp** versus **native VAPID Web Push without Firebase**:

- **Best overall fit (shortlist #1): Novu Cloud** — Official React 19 support (`@novu/react`), both drop-in `<Inbox />` and headless hooks (`useNotifications`, `usePreferences`), native per-category/channel preferences with critical-workflow locks on the Free tier, and the smoothest pricing ramp (**$0 → $30/mo Pro**, plus an open-source self-host escape hatch). Main trade-offs: no first-party VAPID Web Push (uses FCM, Pushpad, or a custom Push Webhook), and the Free tier caps at 5 workflows and 1-day activity logs.
- **Best developer ergonomics & enterprise observability (shortlist #2): Knock** — Official React 19 support (`@knocklabs/react >= 0.6.0`), cleanest SSR gating (`enabled` prop) and headless hooks, richest Preferences API (categories, workflows, and dynamic runtime conditions) on the Free tier, 30-day log retention and unlimited workflows/environments even on Free, and documented retry guarantees (8 retries over 30 minutes with exponential backoff + jitter). Main trade-offs: steep **$0 → $250/mo** pricing cliff above 10k messages/mo, per-channel message billing, and no first-party VAPID Web Push (requires FCM).
- **Best single-vendor native VAPID Web Push (shortlist #3a): MagicBell** — Native VAPID Web Push (`@magicbell/webpush`, `sw.js`, no Firebase required), managed or BYO email, in-app inbox, and per-category/channel preferences included on Free. Main trade-offs: tiny Free quota (**1,000 deliveries/mo** and **1 project**, leaving no separate staging/dev environment on Free) and a steep **$0 → $249/mo** jump.
- **Best usage-based pricing without a $250 floor (shortlist #3b): Courier** — 10k free sends/mo where one multi-channel trigger to one user counts as **one send**, followed by pure pay-as-you-go at **$0.005/send** with no monthly minimum. Main trade-offs: React 19 peer dependency friction, client-only dynamic import required for SSR, and web push relies on downstream FCM/OneSignal/VAPID setup.
- **Not recommended for Cadence:**
  - **SuprSend** — Strong native VAPID Web Push and modular React SDKs, **but User Preferences are gated behind the $250/mo Business plan** (absent from both Free and $100/mo Essentials), blocking Cadence's `/settings` preference center on free/dev tiers.
  - **OneSignal** — Strongest free Web Push & bundled email quotas, **but has no web In-App Notification Feed/Inbox** (In-App Messages are mobile-only; web requires building a DIY feed via Event Streams webhooks + SQLite) and lacks a native per-category/per-channel preference schema (requires manual User Tags workarounds).

---

## 2. Cadence Stack & Constraints

Evaluation criteria are anchored to Cadence's verified codebase:

| Dimension | Cadence Reality (Verified in Repo) | Implication for Provider Choice |
| --- | --- | --- |
| **Frontend runtime** | React `19.2.7`, `react-dom` `19.2.7`, React Router `8.3.0`, Vite `7.1.7`, `npm` (`package-lock.json`) | Strict `npm` peer dependency resolution makes official React 19 `peerDependencies` support high value (avoiding `--legacy-peer-deps`). |
| **SSR mode** | `ssr: true` in `react-router.config.ts` with `future.unstable_optimizeDeps: true` | Client SDKs using `window`, WebSockets, or Service Workers must be SSR-safe or cleanly gated to client mount without hydration mismatches. |
| **UI & Dark Mode** | Tailwind CSS v4 (`@tailwindcss/vite`), `shadcn/ui` (`radix-ui`), `sonner` toasts (`app/routes/layout.app.tsx`), `.dark` class on `<html>` stored in `localStorage["cadence-theme"]` (`app/root.tsx`, `app/components/sidebar.tsx`) | Headless hooks allow native `shadcn/ui` (`Popover`, `Switch`, `Card`) rendering that automatically inherits `.dark` mode and accessibility without fighting third-party CSS. |
| **Backend & DB** | Node 22 (`@types/node ^22`), Drizzle ORM + `better-sqlite3`, cookie session (`cadence_session` with integer `userId` in `app/lib/session.ts`) | Server loaders/actions can compute HMAC hashes or mint signed user JWTs cleanly on every request. |
| **Current notifications** | `logEmail()` in `app/lib/refunds.server.ts` writes refund emails to `console.log` | Clean seam to introduce a `app/lib/notifications.server.ts` port wrapping the SaaS SDK and replacing `logEmail()` with real workflows. |
| **DevUI user switcher** | Floating `DevUI` panel (`app/components/dev-ui.tsx`) switches users dynamically via `POST /api/switch-user` | Frontend notification provider must re-initialize cleanly when `currentUser.id` changes (e.g., keyed React provider) without leaking state or WebSocket feeds across users. |
| **Preferences UI** | `/settings` (`app/routes/settings.tsx`) already uses `loader`/`action` + `useFetcher` + shadcn `Card`s | Provider must expose a clean per-category and per-channel Preferences API readable/writable from `/settings`. |
| **Testing** | Vitest `5.0.5` (`vitest.config.ts`), `npm run test` | Backend notification adapter must be trivially mockable in Vitest with zero live network calls. |

---

## 3. Master Comparison Matrix

### 3.1 Channels & Delivery Architecture

| Provider | In-App Feed (Real-Time) | Browser Web Push | Email Delivery Model |
| --- | --- | --- | --- |
| **Knock** | Yes — real-time WebSocket feed, unread counts, seen/read/archive, persistent `FeedItem` history | **Requires FCM (or OneSignal)** — no first-party VAPID Web Push channel | **BYO only** — Resend, Postmark, SendGrid, SES, Mailgun, SMTP |
| **Novu Cloud** | Yes — real-time WebSocket `<Inbox />` & headless hooks, read/archive/snooze | **Requires FCM, Pushpad, OneSignal, or Push Webhook** — no first-party VAPID channel | **BYO only** — Resend, Postmark, SendGrid, SES, Mailgun, Brevo, SMTP |
| **MagicBell** | Yes — real-time inbox with unread count, read/archive | **Native VAPID / Service Worker** (`@magicbell/webpush`, `PUT /v2/integrations/web_push`, no Firebase) | **Managed built-in OR BYO** (SendGrid, Mailgun, SES, Postmark, SMTP) |
| **Courier** | Yes — real-time `<CourierInbox />` + `<CourierToast />` | **Via FCM / OneSignal / VAPID-backed push connectors** (orchestration layer) | **BYO only** — Resend, Postmark, SendGrid, SES, Mailgun, SMTP |
| **SuprSend** | Yes — real-time inbox feed & headless store | **Native VAPID / Service Worker** (`@suprsend/web-sdk`, `vapidKey`, `serviceworker.min.js`, no Firebase) | **BYO only** — Resend, Postmark, SendGrid, SES, Mailgun, SMTP + auto vendor failover |
| **OneSignal** | **No web feed/inbox** — In-App Messages are mobile-only; web requires DIY webhooks + DB | **Native managed Web Push** (VAPID abstracted, `OneSignalSDKWorker.js`, Chrome/Firefox/Edge/Safari) | **Built-in OneSignal Email** (10k/mo free) OR BYO (SendGrid, Mailgun, Mailchimp Transactional) |

### 3.2 React 19, SSR, UI/Headless, Dark Mode & Preferences

| Provider | Official React 19 Support | Drop-in UI vs. Headless Hooks | React Router SSR Ergonomics | Dark Mode & a11y | Native Per-Category & Per-Channel Preferences API |
| --- | --- | --- | --- | --- | --- |
| **Knock** | **Yes** (`@knocklabs/react >= 0.6.0` supports React 16–19) | Both: `<NotificationFeedPopover />` + headless `useNotifications` / `useFeed` / `usePreferences` | Strong: `<KnockProvider enabled={...}>` defers client init cleanly | CSS variables + ARIA/keyboard focus management; headless matches shadcn `.dark` | **Yes (Free tier)** — category, workflow, channel, and runtime `conditions` |
| **Novu Cloud** | **Yes** (`@novu/react` explicitly declares React `^18` & `^19`) | Both: `<Inbox />` + headless `NovuProvider` with `useNotifications`, `usePreferences`, `useNovu` | Good: client-guarded mount + server-computed `subscriberHash` from loader | `appearance` prop + `@novu/react/themes` dark preset; headless matches shadcn `.dark` | **Yes (Free tier)** — global, workflow, grouped categories (tags), plus non-opt-out "critical" workflows |
| **MagicBell** | Verify latest minor (`@magicbell/react`); may need peer dep check/override on `npm` | Both: `<FloatingInbox />`, `<WebPushButton />`, `<Preferences />` + headless JS/REST client | Moderate: client-only mount guard required (`window` / Service Worker) | Theme object customization; headless/API option for shadcn `.dark` | **Yes (Free tier)** — `GET/PATCH /v2/channels/user_preferences` + `<Preferences />` |
| **Courier** | Targets React 18+ (`@trycourier/courier-react`); may need `--legacy-peer-deps` or overrides on React 19 | Both: `<CourierInbox />`, `<CourierPreferences />`, `<CourierToast />` + `useCourier()` | Moderate: requires dynamic client-only import (`ssr: false` / lazy client wrapper) | Theme prop / CSS wrapper overrides | **Yes (Free tier)** — topic/category & per-channel Preferences API + UI |
| **SuprSend** | `@suprsend/react` & `@suprsend/react-core`; check React 19 peer deps on install | Both: `@suprsend/react-core` (headless) + `@suprsend/react` (`<Inbox />`, `<Preferences />`) | Moderate: client-only mount guard for WebSocket & Service Worker | Theme object customization; `@suprsend/react-core` supports custom shadcn UI | **Gated to $250/mo Business plan** (not in Free or $100/mo Essentials) |
| **OneSignal** | `react-onesignal` wrapper; check React 19 peer deps | No web inbox UI; browser push prompt/slidedown only | Fragile: touches `window`/`navigator`; must guard strictly inside `useEffect` | N/A for inbox (must build custom feed UI) | **No native schema** — DIY via User Tags + subscription opt-in + Web Push Category Prompts |

### 3.3 Production Readiness, Security, Observability & Pricing

| Provider | Client Auth Security | Idempotency / Dedup | Retries & Rate Limits | Logs & Retention | Compliance & Residency | Pricing: Free → Production |
| --- | --- | --- | --- | --- | --- | --- |
| **Knock** | **Signed JWT** (Enhanced Security mode; off by default in dev, required for prod) | `Idempotency-Key` header on workflow triggers + cancellation keys | **8 retries over 30 min** (exp. backoff + jitter); tiered per-endpoint rate limits (1–1,000 req/s, HTTP 429) | Message delivery logs API + webhooks + Datadog/Segment; **30 days** (Free/Starter), **90 days** (Ent.); `FeedItem` persists | SOC 2 Type II, GDPR, HIPAA, CCPA; **US & EU (`eu.knock.app`)** | **Free:** 10k msgs/mo (branding, unlimited workflows/envs). **Starter:** **$250/mo** (50k msgs, $0.005/msg overage). |
| **Novu Cloud** | **HMAC-SHA256** (`subscriberHash`) or backend token endpoint | `Idempotency-Key` header (`POST`/`PATCH`) + `transactionId` for tracing/cancellation | Managed queue retries; token-bucket rate limits (Events/Config/Global) with `RateLimit-*` & `Retry-After` headers | Activity feed + execution traces; **Activity logs:** 1d Free / 7d Pro / 90d Team; **Inbox:** 30d Free / 90d Pro+ | SOC 2 Type II, ISO 27001, GDPR, HIPAA (BAA); **US, EU, UK, SG, AU, JP, KR** | **Free:** 10k workflow runs/mo (5 workflows, 2 envs). **Pro:** **$30/mo** (30k runs, ~$1.20/1k extra, 20 workflows). **Team:** $250/mo. Open-source self-host option. |
| **MagicBell** | **HMAC-SHA256** (`userKey` / `X-MAGICBELL-USER-HMAC`) or signed JWT | `Idempotency-Key` header (UUID) | Automated transient retries; REST API **500 req/min/IP** (60s block on 429) | Real-time per-channel delivery status & logs | GDPR (DPA, erasure), AES-256, SOC-aligned security | **Builder (Free):** **1,000 deliveries/mo**, **1 project**. **Startup:** **$249/mo** (50k deliveries, 5 projects, $0.0025/extra). |
| **Courier** | **Backend-issued JWT** (`POST /auth/issue-token` scoped to `user_id`) | `Idempotency-Key` header on `POST /send` | Exponential backoff retries + **configurable per-provider send rate limits** (queueing spikes instead of dropping) | Per-message delivery timeline & provider responses; retention tiered | SOC 2 Type II, GDPR (token purge on `signOut`) | **Developer (Free):** 10k sends/mo (multi-channel = **1 send**). **Business:** **PAYG $0.005/send** (no monthly minimum). |
| **SuprSend** | **ES256 JWT** (`userToken`) + Public API key | `idempotency_key` payload field (**24-hour** dedup window) | Automated retries + **automatic email/channel vendor failover**; HTTP 429 rate limits | Full lifecycle logs (30–90d by tier); Enterprise streams to S3/Datadog/OTLP | SOC 2 Type II, ISO 27001, GDPR (EU residency), HIPAA (Ent.) | **Free:** 10k/mo (**no Prefs**). **Essentials:** $100/mo (50k/mo, **no Prefs**). **Business:** **$250/mo** (50k/mo, Prefs unlocked). |
| **OneSignal** | **JWT Identity Verification** (Web SDK v16+ `OneSignal.login(id, jwt)`) | `idempotency_key` on messages & custom events (not Journeys) | Automated push/email delivery retries; strict API limits (1,000 req/s/app, **1 req/s per user**, 1 req/s lookup, HTTP 429 + `Retry-After`) | Delivery dashboards + Event Streams webhooks; 1-yr retention on Professional | SOC 2 Type II, ISO 27001/27701, GDPR (no EU IP collection by default) | **Free:** Unlimited web push subs (10k/send), 10k emails/mo, 1k mobile MAU. **Growth:** **$19/mo + usage** ($0.004/web sub). **Pro:** $999+/mo. |

---

## 4. Deep-Dive Evaluation by Provider

### 4.1 Knock (`knock.app`)
**Positioning:** Developer-first notification orchestration platform with a Git-like workflow/environment model and polished React SDKs.

- **Channels:** Best-in-class real-time In-App Feed (WebSockets, unread/unseen badges, archive, batching/digests). Email is BYO (Resend, Postmark, SES, SendGrid, Mailgun). **Key limitation:** Knock has **no first-party VAPID Web Push channel**; browser web push must be routed through Firebase Cloud Messaging (FCM) or OneSignal ([Knock Push Docs](https://docs.knock.app/integrations/push/overview)).
- **React 19 & SSR:** `@knocklabs/react >= 0.6.0` explicitly supports React 16–19 ([Knock React 19 Changelog](https://knock.app/changelog)). Supports both prebuilt popovers and headless hooks (`useNotifications`, `useFeed`, `usePreferences`). `<KnockProvider enabled={Boolean(userId && isClient)}>` prevents SSR hydration mismatches cleanly in React Router v8.
- **Preferences API:** Industry benchmark. Supports per-channel, per-category, per-workflow, and dynamic conditional rules (`conditions`), callable from both `/settings` server actions (`sk_*`) and client hooks (`pk_*` + signed user JWT) — all included on the Free tier ([Knock Preferences Docs](https://docs.knock.app/preferences/overview)).
- **Production & Pricing:** Enhanced Security mode uses server-signed JWTs (`userToken`). Explicit retry guarantees (up to 8 retries over 30 minutes with exponential backoff + jitter), `Idempotency-Key` on triggers, 30-day log retention on Free/Starter (90 days Enterprise), SOC 2 Type II, GDPR, and dedicated EU residency (`eu.knock.app`). **Pricing caveat:** Free tier is generous for prototyping (10k messages/mo, unlimited workflows and environments, 30-day logs), but crossing 10k messages triggers an abrupt jump to **$250/mo Starter** (50k messages, $0.005/msg overage), and sending both In-App + Email for one event counts as 2 messages.
- **Local dev & Cadence DevUI:** Separate `development` / `staging` / `production` environments with `sk_test_*` keys and Knock CLI. Keying `<KnockProvider key={currentUser.id}>` with a server-signed JWT from `layout.app.tsx` makes DevUI user switching clean and leak-free.

### 4.2 Novu Cloud (`novu.co`)
**Positioning:** Open-source-backed notification infrastructure available as a managed cloud (Novu Cloud) or self-hosted via Docker, with both visual dashboard workflows and code-first TypeScript workflows (`@novu/framework`).

- **Channels:** Real-time WebSocket `<Inbox />` feed with unread counts, read/archive, and snooze. Email is BYO (Resend, Postmark, SendGrid, SES, Mailgun, Brevo, SMTP). **Web Push nuance:** Novu does not ship a native first-party VAPID Web Push sender; its Integration Store supports **FCM**, **Pushpad** (dedicated web push), **OneSignal**, **Pusher Beams**, and **Push Webhook** ([Novu Push Providers](https://docs.novu.co/platform/integrations/push/overview)). Notably, **Push Webhook** gives Cadence a clean escape hatch if it wants to avoid Firebase by invoking an internal Node `web-push` (VAPID) route while keeping orchestration, preferences, and logs inside Novu.
- **React 19 & SSR:** `@novu/react` explicitly supports React `^18.0.0` and `^19.0.0` ([Novu React Docs](https://docs.novu.co/platform/inbox/react/get-started)). Offers both drop-in `<Inbox />` (with `appearance` API and `@novu/react/themes` dark preset) and a first-class headless layer (`NovuProvider`, `useNotifications`, `usePreferences`, `useNovu`) that pairs naturally with Cadence's `shadcn/ui` + Tailwind v4 `.dark` mode.
- **Preferences API:** Native global, workflow-level, and grouped category preferences (via workflow tags), plus **critical workflows** that prevent users from opting out of mandatory transactional/legal notices (e.g., refund approvals). Available on the Free tier and accessible from both React Router loaders/actions and `usePreferences`.
- **Production & Pricing:** HMAC-SHA256 `subscriberHash` (trivial to compute with Node `crypto.createHmac` in `layout.app.tsx`) prevents spoofing; `Idempotency-Key` header prevents duplicate workflow runs; `transactionId` supports event correlation and cancellation. SOC 2 Type II, ISO 27001, GDPR, HIPAA (BAA), and multi-region residency (US, EU Frankfurt, UK, Singapore, Australia, Japan, South Korea). **Best pricing ramp in the cohort:** Free ($0, 10k workflow runs/mo) → **Pro $30/mo** (30k runs/mo, ~$1.20/1k overage, removes branding, bumps workflows from 5 → 20, activity logs from 1d → 7d, inbox retention from 30d → 90d) → Team $250/mo (100 workflows, 90-day logs). And one multi-channel workflow run counts as **1 run** regardless of how many channels fire.
- **Local dev & Cadence DevUI:** Two isolated environments (Development + Production) on Free/Pro. Keying `<NovuProvider key={currentUser.id} subscriberId={String(currentUser.id)} subscriberHash={hash}>` handles DevUI user switching cleanly. Bonus: `@novu/framework` lets workflows live in TypeScript with Zod schemas right alongside Cadence's codebase.

### 4.3 MagicBell (`magicbell.com`)
**Positioning:** Turnkey multi-channel notification inbox with standout native Web Push support.

- **Channels:** Real-time In-App Inbox, **native VAPID Web Push** (generates/stores VAPID keys via dashboard or `PUT /v2/integrations/web_push`, registers `PushManager` subscriptions via `public/sw.js` importing `https://assets.magicbell.com/wps.js`, zero Firebase dependency), and **managed built-in OR BYO email** (SendGrid, Mailgun, SES, Postmark, SMTP) ([MagicBell Web Push Docs](https://www.magicbell.com/docs/web-push)).
- **React 19 & SSR:** `@magicbell/react` provides `<FloatingInbox />`, `<WebPushButton />`, and `<Preferences />`, plus headless JS/API access. Must be client-guarded in React Router SSR; verify React 19 `peerDependencies` on the target version before installing with `npm`.
- **Preferences API:** Native per-category and per-channel user preferences (`GET/PATCH /v2/channels/user_preferences`) included on Free.
- **Production & Pricing:** HMAC-SHA256 (`userKey` / `X-MAGICBELL-USER-HMAC`) or signed JWT; `Idempotency-Key` header; automated retries; REST API rate limit of 500 req/min/IP; GDPR compliant with DPA and erasure. **Major caveats:** Builder Free plan allows only **1,000 deliveries/month** and **1 project** (meaning you cannot isolate dev and prod environments on Free), followed by a steep jump to **$249/mo Startup** (50k deliveries, 5 projects, $0.0025 overage).
- **Local dev & Cadence DevUI:** Single-project limit on Free forces sharing one workspace between local dev and staging unless upgraded. Keying MagicBell's `<Provider key={currentUser.id}>` with a server-computed HMAC handles DevUI user switching for in-app feeds, while browser Web Push subscription remains bound per browser profile.

### 4.4 Courier (`courier.com`)
**Positioning:** Channel-agnostic notification routing engine with developer-friendly pay-as-you-go pricing.

- **Channels:** Real-time `<CourierInbox />` and `<CourierToast />`. Email is BYO (Resend, Postmark, SES, SendGrid, Mailgun, SMTP). Push routes through FCM, APNs, Expo, OneSignal, Airship, SNS, Pusher Beams, and VAPID-backed setups (orchestration layer rather than a zero-config first-party Web Push service).
- **React 19 & SSR:** `@trycourier/courier-react` provides prebuilt UI (`<CourierInbox />`, `<CourierPreferences />`, `<CourierToast />`) and `useCourier()`. Targets React 18+ (may trigger `npm` peer dependency friction on React 19) and requires client-only dynamic loading under SSR to avoid `window`/`localStorage` errors.
- **Preferences API:** Native topic/category and per-channel Preferences API + `<CourierPreferences />` component, available on Free.
- **Production & Pricing:** Backend-issued JWTs scoped per `user_id`; `Idempotency-Key` header on `POST /send`; exponential backoff retries plus **configurable per-provider send rate limits** that smoothly queue spikes instead of failing; SOC 2 Type II and GDPR (`signOut` purges stored device tokens). **Standout pricing model:** Free Developer tier gives **10,000 sends/mo** where delivering across Email + Push + In-App for one user counts as **1 send**, followed by pure pay-as-you-go at **$0.005/send** with **no $250 monthly floor** ([Courier Pricing](https://www.courier.com/pricing/)).
- **Local dev & Cadence DevUI:** Test/Production environment separation; switching DevUI users requires issuing a fresh JWT from `layout.app.tsx` loader and calling `signOut()`/`signIn()` cleanly (or keying the provider).

### 4.5 SuprSend (`suprsend.com`)
**Positioning:** Multi-channel notification infrastructure with native VAPID Web Push, multi-tenant B2B features, and vendor failover.

- **Channels:** Real-time In-App Inbox, **native VAPID Web Push** (`@suprsend/web-sdk` + `vapidKey` + `serviceworker.min.js`, no Firebase required), and BYO Email (Resend, Postmark, SendGrid, SES, Mailgun, SMTP) with **automatic vendor failover** if a primary email provider goes down ([SuprSend WebPush Docs](https://docs.suprsend.com/docs/webpush-overview)).
- **React 19 & SSR:** Clean split between `@suprsend/react-core` (headless `SuprSendProvider` + hooks) and `@suprsend/react` (prebuilt `<Inbox />`, `<Preferences />`). Verify React 19 peer dependency compatibility on install; client-only mount guard required for SSR.
- **Preferences API — Disqualifying Pricing Gate:** Technically strong (categories, channels, frequencies, multi-tenant), **but User Preferences are NOT included on the Free ($0) or Essentials ($100/mo) plans** — they require the **$250/month Business plan** ($3,000/yr) ([SuprSend Pricing](https://www.suprsend.com/pricing)).
- **Production & Local Dev:** ES256 JWT user auth (`userToken`), 24-hour `idempotency_key` deduplication, SOC 2 Type II, ISO 27001, GDPR with EU residency, separate workspaces + "Test Mode" for safe staging, and CLI-based workflow promotion.

### 4.6 OneSignal (`onesignal.com`)
**Positioning:** High-scale customer engagement & marketing messaging platform specializing in Web/Mobile Push and Email.

- **Channels:** **Best-in-class managed Web Push** (unlimited subscribers on Free, up to 10k recipients/send, Safari/Chrome/Firefox/Edge handled seamlessly) and **built-in OneSignal Email** (10k free/mo, or BYO SendGrid/Mailgun/Mailchimp Transactional — note no native Resend/Postmark integration). **Disqualifying gap:** OneSignal's In-App Messages are **mobile-only (unsupported on web browsers)**, and it has **no prebuilt web notification bell/feed inbox** ([OneSignal In-App Docs](https://documentation.onesignal.com/docs/in-app-messages)). Building a web notification feed requires subscribing to Event Streams webhooks, persisting notifications in Cadence's SQLite DB, and building the real-time feed layer ourselves.
- **React 19 & SSR:** `react-onesignal` wraps browser globals (`window.OneSignal`); must be guarded inside `useEffect` (`typeof window !== "undefined"`), and React 19 peer deps need checking.
- **Preferences API:** No structured per-category/per-channel preference schema; must be hand-rolled via User Tags, subscription status flags, and Web Push Category Prompts.
- **Production & Local Dev:** Web SDK v16+ supports JWT Identity Verification (`OneSignal.login(externalId, jwt)`), `idempotency_key` on messages/events, SOC 2 Type II, ISO 27001/27701, GDPR (EU IP anonymization by default), and affordable scaling (Growth from **$19/mo + usage**). Rate limits include a notable **1 req/s per individual user** ceiling on profile updates. For Cadence's `DevUI`, switching users requires explicit `OneSignal.logout()` → `OneSignal.login()` lifecycle choreography to prevent cross-user subscription aliasing.

---

## 5. Local Dev, DevUI Switching & Vitest Testing Strategy

Regardless of which shortlisted provider Cadence chooses, three local-development patterns will keep development fast and tests deterministic:

1. **Internal Port Boundary (`app/lib/notifications.server.ts`)**
   - Mirror `app/lib/refunds.server.ts` (which already injects `database: AppDb = db` and isolates `logEmail()`).
   - Define a thin provider-agnostic interface (`triggerNotification`, `getUserPreferences`, `updateUserPreferences`, `generateClientAuthToken`, `registerPushSubscription`).
   - In `NODE_ENV === "test"` (Vitest `5.0.5`), default to an in-memory fake/spy adapter so `npm run test` never makes outbound HTTP calls and can assert exact workflow IDs, recipients, idempotency keys, and payloads cleanly.
   - In local dev without SaaS credentials configured, degrade gracefully to console logging (preserving Cadence's zero-config `npm run dev` onboarding experience).

2. **DevUI User Switcher Hygiene (`app/routes/layout.app.tsx` + `app/components/dev-ui.tsx`)**
   - Compute the client auth token/hash (`subscriberHash` for Novu, `userToken` JWT for Knock/Courier, `userKey` HMAC for MagicBell) inside `layout.app.tsx`'s `loader` whenever `currentUser` is present.
   - Mount the client-side notification provider **keyed by `currentUser.id`** (`<NotificationProvider key={currentUser.id} ...>`) and gated to client render (`useHydrated()` / `useEffect`) so React Router v8 SSR never executes WebSocket/browser code and switching DevUI users immediately tears down the previous user's WebSocket connection and unread state.
   - **Web Push on `localhost` caveat:** All browsers tie a `PushSubscription` to the browser profile + origin (`http://localhost:5173`), not to Cadence's `cadence_session` cookie. Switching DevUI users in the same tab either rebinds that browser's push token to the newly selected user or leaves it bound to the prior user. When testing multi-user Web Push locally, use separate browser profiles or explicitly unlink/rebind push tokens on `/api/switch-user` in dev mode.

3. **Email Verification in Dev**
   - For BYO-email providers (**Novu**, **Knock**, **Courier**), point the provider's Development environment at a Resend/Postmark sandbox or local SMTP trap (e.g., Mailpit/Ethereal) so dev tests never email real addresses while still exercising real templates and delivery logs.

---

## 6. Recommendation & Questions for the Downstream Grilling Ticket

### Recommended Shortlist for Provider Selection

| Rank | Provider | Why It Makes the Shortlist | Primary Risk / Trade-off to Grill |
| --- | --- | --- | --- |
| **1** | **Novu Cloud** | Official React 19 SDK (`@novu/react`), headless + drop-in `<Inbox />`, native preferences + critical workflows on Free, **smooth $0 → $30/mo Pro ramp**, multi-region GDPR, self-host escape hatch. | No native first-party VAPID Web Push (needs FCM, Pushpad, or Push Webhook → Node `web-push`); Free tier limited to 5 workflows & 1-day activity logs. |
| **2** | **Knock** | Official React 19 SDK (`>= 0.6.0`), cleanest SSR `enabled` gating & headless hooks, richest Preferences API (dynamic conditions) + 30-day logs & unlimited workflows on Free, explicit retry SLAs. | Steep **$0 → $250/mo** jump after 10k messages/mo; per-channel billing; no native first-party VAPID Web Push (requires FCM). |
| **3a** | **MagicBell** | Only contender combining **native VAPID Web Push (no Firebase)** + In-App Inbox + Preferences + built-in/BYO email on the Free tier. | Tiny Free cap (**1,000 deliveries/mo, 1 project** — no dev/prod isolation on Free) and steep **$0 → $249/mo** jump; verify React 19 peer deps. |
| **3b** | **Courier** | Best **pure PAYG** economics ($0 for 10k multi-channel sends/mo → $0.005/send, no $250 floor), strong Preferences & provider rate-limit queueing. | React 19 peer dep friction + dynamic client-only SSR loading; web push requires FCM/OneSignal/VAPID setup. |

### Open Decisions to Resolve During Grilling
1. **Firebase/FCM tolerance for Web Push:** Are we willing to connect a free Firebase project (FCM) for Browser Web Push — or use Novu's Push Webhook with Node `web-push` — to unlock **Novu Cloud** or **Knock**? Or is zero-Firebase native VAPID inside the SaaS a hard requirement (pushing toward **MagicBell**)?
2. **UI approach:** Do we want headless hooks rendering custom `shadcn/ui` components (favoring **Novu** or **Knock** for native React 19 + Tailwind v4 `.dark` parity), or a drop-in prebuilt widget?
3. **Production pricing curve:** If Cadence grows past 10k notifications/mo, do we require a sub-$50/mo stepping stone (**Novu Pro $30/mo** or **Courier PAYG**), or is **$250/mo** (**Knock Starter** / **MagicBell Startup**) acceptable?
4. **Email ownership:** Do we want BYO transactional email (e.g., Resend/Postmark — clean replacement for `logEmail()` in `app/lib/refunds.server.ts`) or bundled email delivery?

---

## 7. Sources & References

- **Knock:** [Pricing](https://knock.app/pricing) · [Push Channels Overview](https://docs.knock.app/integrations/push/overview) · [Preferences API](https://docs.knock.app/preferences/overview) · [Enhanced Security (JWT)](https://docs.knock.app/in-app-ui/security-and-authentication) · [Idempotency & Retries](https://docs.knock.app/api-reference/overview/idempotency) · [Data Retention & EU Residency](https://docs.knock.app/manage-your-account/data-retention) · [React 19 Support Changelog](https://knock.app/changelog)
- **Novu Cloud:** [Pricing & Limits](https://docs.novu.co/platform/billing/limits) · [React SDK (`@novu/react`)](https://docs.novu.co/platform/inbox/react/get-started) · [Headless Hooks (`NovuProvider`, `useNotifications`, `usePreferences`)](https://docs.novu.co/platform/inbox/react/hooks/overview) · [Push Integrations (FCM, Pushpad, Push Webhook)](https://docs.novu.co/platform/integrations/push/overview) · [HMAC Encryption](https://docs.novu.co/platform/inbox/prepare-for-production#hmac-encryption) · [Idempotency](https://docs.novu.co/api-reference/idempotency) · [Security & GDPR Data Residency](https://docs.novu.co/platform/security)
- **MagicBell:** [Pricing](https://www.magicbell.com/pricing) · [Web Push & VAPID](https://www.magicbell.com/docs/web-push) · [React SDK (`@magicbell/react`)](https://www.magicbell.com/docs/react) · [HMAC Authentication](https://www.magicbell.com/docs/hmac-authentication) · [REST API Rate Limits & Idempotency](https://www.magicbell.com/docs/rest-api/overview) · [GDPR & Security](https://www.magicbell.com/security)
- **Courier:** [Pricing](https://www.courier.com/pricing/) · [Push Providers](https://www.courier.com/docs/platform/channels/push/) · [React SDK (`@trycourier/courier-react`)](https://www.courier.com/docs/sdk-libraries/courier-react/) · [JWT Authentication](https://www.courier.com/docs/platform/channels/inbox/authentication/) · [Provider Rate Limits](https://www.courier.com/docs/platform/sending/rate-limiting/)
- **SuprSend:** [Pricing (Preferences tier gating)](https://www.suprsend.com/pricing) · [WebPush & VAPID](https://docs.suprsend.com/docs/webpush-overview) · [React SDK (`@suprsend/react` & `@suprsend/react-core`)](https://docs.suprsend.com/docs/react-sdk) · [JWT Auth](https://docs.suprsend.com/docs/client-authentication) · [Idempotency](https://docs.suprsend.com/docs/idempotency) · [Security & Compliance](https://www.suprsend.com/security)
- **OneSignal:** [Pricing](https://onesignal.com/pricing) · [In-App Messages (Mobile-only)](https://documentation.onesignal.com/docs/in-app-messages) · [Event Streams (DIY Web Feed)](https://documentation.onesignal.com/docs/event-streams) · [Web Push & React SDK](https://documentation.onesignal.com/docs/web-push-quickstart) · [Email Setup](https://documentation.onesignal.com/docs/email-quickstart) · [Identity Verification (JWT)](https://documentation.onesignal.com/docs/identity-verification) · [API Rate Limits & Idempotency](https://documentation.onesignal.com/docs/rate-limits)
