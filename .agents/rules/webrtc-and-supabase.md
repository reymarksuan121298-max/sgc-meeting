---
description: Enforces zero-library native WebRTC, Perfect Negotiation invariants, Supabase Realtime signaling discipline, and clean peer teardown in the ZoomAlt workspace.
---

# WebRTC & Supabase Engineering Rules

1. **Zero Pre-Built WebRTC / Conferencing Libraries**:
   - Runtime `dependencies` in `package.json` must contain **only** `react`, `react-dom`, and `@supabase/supabase-js`.
   - Never import `simple-peer`, `peerjs`, `livekit-client`, `mediasoup`, `daily-co`, `socket.io`, `twilio-video`, `agora-rtc-sdk-ng`, or third-party UI/icon libraries in `src/`. Use native browser WebRTC APIs, pure CSS, and inline SVGs.

2. **Perfect Negotiation & Trackless Peer Invariants**:
   - Use deterministic lexicographical tie-breaking (`isPolitePeer = selfId < remoteId`) and serialize all `setLocalDescription`, `setRemoteDescription`, and teardown operations through the per-peer promise queue.
   - Pre-create bidirectional `sendrecv` audio/video transceivers and negotiated DataChannel (`telemetry`, `id: 0`) on `RTCPeerConnection` setup so trackless peers and `replaceTrack` screen-share swaps avoid SDP glare.
   - Buffer incoming ICE candidates until `remoteDescription` is set (bounded queue) and isolate `addIceCandidate` errors when `ignoreOffer` is true.

3. **Supabase Realtime Signaling & Host Governance**:
   - Always settle local media acquisition (or graceful trackless fallback) **before** subscribing to `SignalingChannel` and calling `channel.track(presence)`.
   - Use the canonical channel name `room:${normalizeRoomCode(code)}` everywhere and gate `room_messages` persistence strictly on `room.isPersistent === true`.
   - Validate `envelope.from === room.hostId` before applying `'mute-all'`, `'lock-room'`, `'unlock-room'`, or `'end-meeting'`.

4. **Clean Teardown & Windows PowerShell 5.1 Compatibility**:
   - Stop all media tracks, destroy `PeerManager`, disconnect `SignalingChannel`, and clear `window.__ZOOM_ALT_DEBUG__` on `leave`, `end-meeting`, `beforeunload`, and `pagehide`.
   - Keep all npm scripts, Vitest configs, and Playwright `webServer` configs cross-platform for Windows PowerShell 5.1 without POSIX-only `VAR=val` syntax or `&&` chaining.
