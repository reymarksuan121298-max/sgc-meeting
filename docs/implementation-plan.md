# Implementation Plan — Custom Zoom Alternative (Vite + React + WebRTC + Supabase)

## 1. Objective & Scope
Build a custom Zoom alternative using **Vite**, **React**, **TypeScript**, **native Browser WebRTC APIs**, and **Supabase** (`@supabase/supabase-js`)—informed by our technical analysis in [`docs/zoom-architecture-analysis.md`](./zoom-architecture-analysis.md).

### Hard Constraints
- **Zero Pre-Built WebRTC / Conferencing Libraries**: Runtime `dependencies` in `package.json` will contain **only** `react`, `react-dom`, and `@supabase/supabase-js`. All peer connections, SDP negotiation, ICE buffering, screen-sharing track replacement, data channels, network telemetry, and UI icons (pure CSS + inline SVGs) will be implemented directly.
- **Windows PowerShell 5.1 Compatibility**: All setup, build, unit test, and Playwright E2E commands are verified in Windows PowerShell.
- **Approval Gate (R3)**: No application code (`package.json`, `src/`, `tests/`, `supabase/`, `.agents/`) will be created until this plan is explicitly approved.

---

## 2. Architecture & Design Decisions

### 2.1 Multi-Participant Topology: Full Mesh P2P
- **Design**: Browser-native `RTCPeerConnection` full mesh between joined participants ($N \times (N - 1)/2$ peer links).
- **Rationale**: Matches Zoom’s 2-participant P2P bypass for 1:1 calls and supports small group meetings (2–6 peers) directly in browser + Supabase with zero custom SFU media servers.
- **Mitigation**: `RTCRtpSender.setParameters` dynamically scales bitrate/resolution down in multi-tile Gallery View vs. Speaker View.

### 2.2 Signaling & Persistence: Supabase Realtime + Postgres
- **Postgres Schema (`supabase/migrations/001_initial_schema.sql`)**:
  - `rooms`: `id`, `code` (unique normalized room code), `title`, `host_id`, `passcode_hash`, `is_locked`, `ended_at`, `created_at`.
  - `room_messages`: `id`, `room_id` (FK to `rooms`), `sender_id`, `sender_name`, `content`, `created_at`.
  - Row Level Security (RLS) enabled with clear policies for demo use and production hardening notes.
- **Realtime Channel (`room:<normalizedRoomCode>`)**:
  - **Presence**: Tracks `participantId`, `displayName`, `role` (`host` | `guest`), `joinedAt`, `audioEnabled`, `videoEnabled`, `screenSharing`, and `handRaised`.
  - **Broadcast (`signal` event)**: Delivers `offer`, `answer`, `ice-candidate`, `host-action` (`mute-all`, `lock-room`, `unlock-room`, `end-meeting`), `chat`, `media-state`, and `reaction` envelopes tagged with `from`, optional `to`, `epoch`, and `seq`.
  - **Graceful Chat Fallback**: Chat messages persist to `room_messages` when `room.isPersistent === true` and Postgres REST is available, and broadcast live over Realtime so chat remains responsive even in ephemeral/offline-mock scenarios.

### 2.3 Core WebRTC Engine
- **Perfect Negotiation**: Deterministic tie-breaker (`polite = selfId < remoteId`) prevents SDP offer collisions ("glare") when two peers join or renegotiate simultaneously.
- **ICE Candidate Buffering**: Per-peer `pendingIceCandidates` queue (bounded) buffers early ICE candidates until `setRemoteDescription` completes.
- **Screen Sharing**: Uses `navigator.mediaDevices.getDisplayMedia` + `RTCRtpSender.replaceTrack` across all peers without full renegotiation, automatically reverting to camera (or null) when browser sharing ends.
- **DataChannel & Network Telemetry**: Negotiated `RTCDataChannel` (`telemetry`, `id: 0`) for fast P2P reactions/ping with Realtime `'reaction'` broadcast fallback, plus periodic `RTCPeerConnection.getStats()` polling for RTT, packet loss, and bitrate quality badges.
- **Clean Teardown**: Stops all local tracks, closes all `RTCDataChannel`s and `RTCPeerConnection`s, and unsubscribes from Supabase Realtime on Leave, End Meeting, or `beforeunload`/`pagehide`.

### 2.4 Zoom-Inspired User Experience
- **Pre-Join Lobby**: Create new meeting (auto-generated room code, title, optional passcode) or join via code; live camera/mic preview, audio/video device selection, and initial mute/camera toggles.
- **Meeting Room**:
  - **Header**: Room title, formatted room code, Copy Invite Link, connection count, and host lock badge.
  - **Video Stage**: Gallery View / Speaker View toggle, pin-to-stage tile control, local self-view, speaking/muted/hand-raised/screen-sharing indicators, and per-peer network quality badge.
  - **Bottom Control Bar**: Mic Mute, Camera Toggle, Screen Share, Raise Hand, Emoji Reactions, Chat Drawer toggle, Participants Drawer toggle (with Host Mute All, Lock/Unlock Room), and Leave / End Meeting for All.

### 2.5 Antigravity Workspace Customizations (`.agents/`)
- `.agents/rules/webrtc-and-supabase.md`: Enforces the zero-library WebRTC constraint, Perfect Negotiation invariants, and clean peer teardown.
- `.agents/skills/verify-zoom-alt/SKILL.md`: Step-by-step runbook for building, auditing dependencies, running Vitest unit tests, and running the 2-peer Playwright E2E suite in Windows PowerShell.

---

## 3. Planned Deliverables & File Structure

1. **Project Config & Schema**:
   - `package.json`, `tsconfig.json`, `tsconfig.node.json`, `vite.config.ts`, `index.html`, `.env.example`, `.gitignore`
   - `supabase/migrations/001_initial_schema.sql`
2. **Core Engine (`src/`)**:
   - `src/types/meeting.ts`, `src/lib/utils/roomCode.ts`
   - `src/lib/supabase/client.ts`, `src/lib/supabase/roomService.ts`, `src/lib/supabase/signalingChannel.ts`
   - `src/lib/webrtc/perfectNegotiation.ts`, `src/lib/webrtc/mediaDevices.ts`, `src/lib/webrtc/statsMonitor.ts`, `src/lib/webrtc/peerManager.ts`
   - `src/state/meetingReducer.ts`
3. **Hooks & UI (`src/`)**:
   - `src/hooks/useMediaStream.ts`, `src/hooks/useMeetingSession.ts`
   - `src/components/Icons.tsx`, `src/components/LobbyScreen.tsx`, `src/components/VideoTile.tsx`, `src/components/VideoGrid.tsx`, `src/components/ControlBar.tsx`, `src/components/ParticipantsDrawer.tsx`, `src/components/ChatDrawer.tsx`, `src/components/ReactionsOverlay.tsx`, `src/components/MeetingRoom.tsx`
   - `src/App.tsx`, `src/main.tsx`, `src/styles/app.css`
4. **Antigravity Customizations & Tests**:
   - `.agents/rules/webrtc-and-supabase.md`, `.agents/skills/verify-zoom-alt/SKILL.md`
   - `vitest.config.ts`, `tests/unit/perfectNegotiation.test.ts`, `tests/unit/meetingReducer.test.ts`, `tests/unit/signalingProtocol.test.ts`, `tests/unit/dependencyAudit.test.ts`
   - `playwright.config.ts`, `tests/e2e/supabase-mock-server.mjs` (zero-dependency Node `http` + RFC-6455 Phoenix WebSocket + PostgREST harness so real `@supabase/supabase-js` and real Chromium `RTCPeerConnection` run end-to-end without cloud keys), `tests/e2e/meeting.spec.ts`
5. **Post-Implementation Documentation**:
   - `docs/walkthrough.md`

---

## 4. Verification Plan (Executed After Approval & Implementation)

1. **Dependency & Build Check**:
   - `npm install`
   - `npm run build` (`tsc --noEmit && vite build`) -> must pass with zero TypeScript or Vite bundling errors.
2. **Unit & Integration Tests (`npm test`)**:
   - Verifies Perfect Negotiation glare resolution (polite vs. impolite), ICE candidate buffering & flush, meeting reducer state transitions, signaling envelope filtering/deduplication, and automated `package.json` + `src/` import audit confirming no forbidden libraries.
3. **End-to-End 2-Participant WebRTC Verification (`npm run test:e2e`)**:
   - Starts the local zero-dependency Supabase-compatible Phoenix/PostgREST server and Vite app.
   - Launches two isolated Chromium browser contexts with synthetic camera/mic streams (`--use-fake-ui-for-media-stream`, `--use-fake-device-for-media-stream`).
   - Host creates a meeting room; Guest joins via room code.
   - Verifies Presence roster sync, Supabase-backed signaling handshake, real WebRTC `RTCPeerConnection` reaching `connected` state with active remote video/audio track and positive media bytes/packets via `getStats()`, live chat & mute state sync, and clean departure with zero console or uncaught page errors.
