# ZoomAlt Implementation & Verification Walkthrough

This walkthrough summarizes the completed **ZoomAlt** custom Zoom alternative built with **Vite**, **React**, **TypeScript**, **native Browser WebRTC APIs**, and **Supabase** (`@supabase/supabase-js`), following the approved plan in [`docs/implementation-plan.md`](./implementation-plan.md).

---

## 1. Zoom Architecture Analysis (R1)

[`docs/zoom-architecture-analysis.md`](./zoom-architecture-analysis.md) documents Zoom’s architecture and maps each subsystem onto our custom implementation:

- **Signaling & Session Control**: Separates the Global Cloud Controller, regional Zone Controllers, and persistent WSS control channel (join/leave diffs, presence, host controls, chat) -> mapped onto **Supabase Postgres** (`rooms`, `room_messages` with RLS) and **Supabase Realtime** (`room:<normalizedCode>` Presence + Broadcast).
- **Media Transport & Topology**: Analyzes Zoom’s 2-participant direct P2P bypass, 3+ Multimedia Router (MMR) SFU, UDP/RUDP/TCP-443 transport, Wasm/SIMD Web Workers, WebCodecs, and Simulcast/SVC layer adaptation -> mapped onto a **native Browser `RTCPeerConnection` full mesh**, `RTCRtpSender.replaceTrack` screen sharing, `RTCRtpSender.setParameters` adaptive bitrate/resolution scaling, and `RTCPeerConnection.getStats()` network quality monitoring.
- **Session Mechanics & Security**: Covers Lobby/Waiting Room, host governance, active-speaker detection, and Standard (DTLS/SRTP) vs. E2EE (Curve25519 + HKDF + Ed25519 + Meeting Key rotation) -> mapped onto browser-mandatory **DTLS-SRTP** endpoint-to-endpoint encryption (with Supabase observing signaling metadata only), host-validated `host-action` broadcasts, and SHA-256 room passcode verification.

---

## 2. Custom Zoom Alternative Deliverables (R2)

### 2.1 Zero-Library Dependency Discipline
`package.json` runtime `dependencies` contain **only**:
- `react`
- `react-dom`
- `@supabase/supabase-js`

All WebRTC peer management, SDP negotiation, ICE buffering, screen sharing, DataChannel telemetry, UI icons (inline SVGs in `src/components/Icons.tsx`), and dark-mode styling (`src/styles/app.css`) are implemented directly without pre-built conferencing or UI frameworks.

### 2.2 Core Signaling, Persistence & WebRTC Engine
- **Supabase Schema (`supabase/migrations/001_initial_schema.sql`)**: Defines `public.rooms` and `public.room_messages` with Row Level Security (RLS) enabled and production-hardening guidance.
- **Room & Signaling Services (`src/lib/supabase/client.ts`, `roomService.ts`, `signalingChannel.ts`)**:
  - Canonical Realtime channel name `room:${normalizeRoomCode(code)}` across both persistent and ephemeral rooms.
  - Client-side Web Crypto SHA-256 passcode hashing (`hashPasscode`), `isPersistent` gating on `room_messages` reads/writes, per-join `participantId` + `epoch` + monotonic `seq`, and $O(1)$ envelope deduplication (`shouldAcceptEnvelope`).
- **Perfect Negotiation & Peer Engine (`src/lib/webrtc/perfectNegotiation.ts`, `peerManager.ts`, `mediaDevices.ts`, `statsMonitor.ts`)**:
  - Deterministic tie-breaker (`isPolitePeer = selfId < remoteId`), per-peer async operation serialization queue (`enqueuePeerOperation`), bounded `pendingIceCandidates` queue (`MAX_PENDING_ICE_CANDIDATES = 200`), and `ignoreOffer` error isolation.
  - Upfront bidirectional `sendrecv` audio/video transceivers and pre-created negotiated DataChannel (`telemetry`, `id: 0`) so trackless peers and `replaceTrack` screen-sharing swaps avoid SDP glare.
  - `RTCDataChannel` reaction delivery with automatic Supabase Realtime `'reaction'` broadcast fallback.
  - `collectPeerStats()` polling (`getStats()`) extracting RTT, packet loss, and bitrate deltas for per-peer quality pills (`good` / `fair` / `poor`).
- **Deterministic Session State (`src/state/meetingReducer.ts`)**: Pure reducer managing room/self/participants, chat history deduplication, reaction pruning, layout mode, pinned peer, active speaker, and telemetry.

### 2.3 React Hooks & Zoom-Inspired UI
- **Hooks (`src/hooks/useMediaStream.ts`, `useMeetingSession.ts`)**:
  - Settles local media acquisition (or graceful trackless fallback) before subscribing to `SignalingChannel` and calling `track(presence)`.
  - Enforces host governance validation (`envelope.from === room.hostId`) before applying `'mute-all'`, `'lock-room'`, `'unlock-room'`, or `'end-meeting'`.
  - Runs Web Audio `AudioContext` active-speaker sampling (with graceful fallback), adaptive `applyVideoQuality` scaling, `window.__ZOOM_ALT_DEBUG__` telemetry updates, and idempotent cleanup across `leave()`, `endMeeting()`, `beforeunload`, and `pagehide`.
- **UI Components (`src/components/`)**:
  - `LobbyScreen.tsx`: Create/Join tabs, `?room=CODE` URL query parameter pre-fill, live camera preview, mic/camera toggles, device selectors, and passcode support.
  - `MeetingRoom.tsx`, `VideoGrid.tsx`, `VideoTile.tsx`: Room code badge, Copy Invite link, Gallery/Speaker View toggle, tile pinning, screen-share stage spotlight, raised-hand/muted indicators, and network quality pills.
  - `ControlBar.tsx`, `ReactionsOverlay.tsx`, `ParticipantsDrawer.tsx`, `ChatDrawer.tsx`: Mic, camera, screen share, raise hand, emoji reactions, layout switch, participants roster with Host Mute All / Lock Room, live in-call chat, Leave, and Host End Meeting.

---

## 3. Antigravity Customizations & Verification Results (R3)

### 3.1 Workspace Customizations (`.agents/`)
- `.agents/rules/webrtc-and-supabase.md`: Enforces zero-library WebRTC constraints, Perfect Negotiation invariants, Supabase signaling discipline, clean teardown, and Windows PowerShell 5.1 compatibility.
- `.agents/skills/verify-zoom-alt/SKILL.md`: Step-by-step verification runbook (`name: verify-zoom-alt`) for Windows PowerShell 5.1.

### 3.2 Verified Gate 1 Results (Windows PowerShell 5.1)
All verification gates passed with zero errors:

| Check | Command | Outcome |
| :--- | :--- | :--- |
| TypeScript Typecheck | `npm run typecheck` | Exit `0` — zero diagnostics |
| Production Build | `npm run build` | Exit `0` — `92 modules transformed`, `dist/` bundle emitted in `1.04s` |
| Unit & Audit Tests | `npm test` | Exit `0` — `5 test files passed, 35 tests passed` in `1.66s` (includes `dependencyAudit.test.ts` and `adversarialProbes.test.ts`) |
| 2-Peer WebRTC E2E | `npm run test:e2e` | Exit `0` — `1 passed` in `5.0s` / `7.3s` total (repeated consecutively: `4.0s` / `6.5s` total) |

During `npm run test:e2e`, Playwright launched the zero-dependency local Supabase-compatible server (`tests/e2e/supabase-mock-server.mjs` on port `54321`) and Vite dev server (`127.0.0.1:5174`), verifying two isolated Chromium contexts joining the same room, syncing Presence, establishing a connected `RTCPeerConnection` with active remote audio/video tracks and positive `getStats()` `bytesSent` / `bytesReceived`, exchanging live chat and mute state, and leaving cleanly with zero `console.error` or `pageerror` events.

---

## 4. How to Run Locally or With Hosted Supabase

### Local Development — Default Ephemeral Mode
1. Install dependencies:
   ```powershell
   npm install
   ```
2. Start the Vite dev server:
   ```powershell
   npm run dev
   ```
3. Open `http://127.0.0.1:5173/` or `http://localhost:5173/` in your browser. Without a configured Supabase backend, ZoomAlt runs in local ephemeral room mode.
4. Run unit tests or the full 2-peer E2E suite:
   ```powershell
   npm test
   npm run test:e2e
   ```

### Local Development — Mock Supabase Mode (Two PowerShell Terminals)
1. Terminal 1 — start the local Supabase-compatible HTTP/WebSocket mock server on `http://127.0.0.1:54321`:
   ```powershell
   npm run mock:supabase
   ```
2. Configure `.env` at the project root to point at IPv4 loopback (do **not** use `localhost` or `[::1]` in `VITE_SUPABASE_URL`, and do **not** set `MOCK_SUPABASE_HOST=localhost` on Windows because Windows resolves `localhost` to `::1` first, leaving `127.0.0.1` unbound):
   ```env
   VITE_SUPABASE_URL=http://127.0.0.1:54321
   VITE_SUPABASE_ANON_KEY=local-mock-anon-key
   ```
3. Terminal 2 — start the Vite dev server on `http://127.0.0.1:5173`:
   ```powershell
   npm run dev
   ```

### Windows Troubleshooting Notes
- **IPv4 Loopback Binding (`127.0.0.1` vs `localhost` / `::1`)**: `vite.config.ts` binds `server` (`5173`) and `preview` (`4173`) explicitly to `127.0.0.1` with `strictPort: true`. This prevents Windows from binding Vite only to IPv6 `::1`, which otherwise causes `localhost` vs `127.0.0.1` HMR WebSocket mismatches (`ws://127.0.0.1:5173` `ERR_CONNECTION_REFUSED`) or silent port drift onto `5174`. Both `http://127.0.0.1:5173/` and `http://localhost:5173/` connect cleanly, whereas connecting directly to `http://[::1]:5173/` will fail with `ERR_CONNECTION_REFUSED`.
- **Stopping Stale Dev Servers on `::1:5173`**: Windows allows separate processes to listen simultaneously on `::1:5173` and `127.0.0.1:5173`, and browsers resolve `localhost` to `::1` first. Before starting the updated dev server, check and stop any older `node`/`vite` process holding port `5173`:
  ```powershell
  Get-NetTCPConnection -LocalPort 5173 -ErrorAction SilentlyContinue | Select-Object LocalAddress, LocalPort, State, OwningProcess
  ```
- **Stale Service Worker Safeguard**: ZoomAlt does not register a Service Worker, but `index.html` includes a loopback-scoped (`localhost`, `127.0.0.1`, `[::1]`) inline cleanup script and `public/sw.js` provides a self-unregistering cleanup stub so any stale `/sw.js` left on `localhost:5173` from another project clears its caches and unregisters itself. If deploying behind a strict Content Security Policy (`script-src` without `'unsafe-inline'`), allow the `index.html` inline script via its SHA-256 hash or a server-injected `nonce` (on non-loopback production origins, the script is a fast no-op).

### Connecting a Hosted Supabase Project
1. Apply `supabase/migrations/001_initial_schema.sql` in your Supabase project SQL editor to create `public.rooms` and `public.room_messages` with RLS enabled.
2. Configure `.env` at the project root:
   ```env
   VITE_SUPABASE_URL=https://<your-project-ref>.supabase.co
   VITE_SUPABASE_ANON_KEY=<your-anon-public-key>
   VITE_ICE_SERVERS=[{"urls":"stun:stun.l.google.com:19302"}]
   ```
3. Run `npm run build` (or `npm run dev`) to connect to your hosted Supabase Postgres + Realtime backend.
