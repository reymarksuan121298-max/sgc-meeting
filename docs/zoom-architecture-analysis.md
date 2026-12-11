# Zoom Technical Architecture Analysis & Mapping to a Custom WebRTC + Supabase Alternative

## Executive Summary

Zoom’s global conferencing platform achieves sub-150 ms end-to-end media latency and scales from 1:1 calls to multi-thousand-participant meetings by strictly separating its **Control Plane** (account/meeting metadata, regional orchestration, signaling) from its **Data/Media Plane** (real-time audio, video, and screen sharing). Rather than transcoding media streams on servers—which is CPU-prohibitive and adds latency—Zoom relies on a globally distributed **Multimedia Router (MMR)** acting as a **Selective Forwarding Unit (SFU)** paired with **Simulcast / Scalable Video Coding (SVC)** and client-side adaptation.

This document analyzes Zoom’s architecture across three pillars—**Signaling & Session Control**, **Media Transport & Topology**, and **Meeting Session Mechanics & Security**—and maps those mechanisms concretely onto our custom **Vite + React + Browser WebRTC + Supabase** alternative.

---

## 1. Signaling & Session Control

### 1.1 Control Plane Hierarchy
Zoom partitions signaling across three logical tiers:

1. **Global Cloud Controller (Web & API Tier)**
   - Handles authentication, user/account policies, meeting creation (`meetingId`, passcode hashes, waiting-room defaults), and global routing.
   - Issues short-lived join tokens and directs the client to the optimal regional **Meeting Zone**.
2. **Meeting Zones & Zone Controllers (ZC)**
   - Zoom operates regional data-center clusters ("Meeting Zones"). When a meeting starts, a **Zone Controller** becomes the authoritative in-memory state coordinator for that live session: participant roster, roles (host, co-host, attendee), mute/lock policy flags, and waiting room queue.
   - The Zone Controller assigns one or more **Multimedia Routers (MMRs)** to host the meeting’s media forwarding plane and handles failover/re-homing if an MMR degrades.
3. **Multimedia Router (MMR) Control Endpoint**
   - Manages per-participant media subscription sets (which video layers/streams each endpoint receives), active-speaker routing updates, and bandwidth feedback.

### 1.2 Transport Handshake & Pre-Join Latency Probing
Before joining media:
1. **Pre-Join Latency Probing**: The client performs lightweight HTTP/UDP probes against candidate Meeting Zones to measure round-trip time (RTT) and packet loss, informing the Global Cloud Controller’s Zone/MMR assignment.
2. **HTTPS (TCP 443) Bootstrap**: The client fetches meeting configuration, security parameters, and session tokens over standard TLS/HTTPS.
3. **Persistent WSS (TCP 443) Control Channel**: Once admitted, the client maintains a persistent WebSocket-over-TLS connection to the Zone Controller for:
   - Participant join/leave roster diffs and presence states (muted, camera off, hand raised).
   - Host control directives (mute all, lock room, admit from lobby, end meeting).
   - In-meeting chat and session keepalive heartbeats.

---

## 2. Media Transport & Topology

### 2.1 Adaptive Topology: 2-Participant P2P Bypass to 3+ MMR SFU
Zoom dynamically chooses its media path based on participant count and session features:

- **2-Participant Direct P2P Bypass**: When exactly two participants are in a standard call (without cloud recording or PSTN bridges), Zoom attempts direct peer-to-peer media routing. Removing the intermediate server hop reduces end-to-end latency and cloud egress cost.
- **3+ Participant MMR (SFU) Topology**: As soon as a third participant joins (or cloud recording/dial-in is enabled), the Zone Controller seamlessly promotes the session to an **MMR Selective Forwarding Unit**. Every participant sends its encoded upstream media once to the MMR ($O(1)$ uplink per participant), and the MMR selectively forwards only the streams and quality layers each receiver needs.
- **Cascaded MMRs**: For geographically distributed or large meetings, MMRs form a server-to-server backbone across Meeting Zones so each client connects to its nearest edge MMR.

### 2.2 Transport Protocols & NAT Traversal
- **Primary UDP (e.g., ports 8801–8810)**: Audio and camera video use UDP to avoid TCP head-of-line blocking; late packets are dropped or concealed rather than stalling subsequent frames.
- **Reliable UDP (RUDP) for Screen Sharing**: Screen sharing demands crisp text/UI edges without partial-frame corruption. Zoom implements a custom application-layer Reliable UDP protocol (selective retransmission + Forward Error Correction) prioritizing frame fidelity over ultra-low latency.
- **TCP / TLS / HTTPS (Port 443) Fallback**: In restrictive enterprise networks where UDP is blocked, Zoom tunnels media over TCP/TLS on port 443, trading higher jitter sensitivity for guaranteed connectivity.

### 2.3 Web Client Media Engine (Wasm/SIMD, WebCodecs, Simulcast & SVC)
Zoom’s browser client bridges native performance gaps inside Chromium/Firefox/Safari:
- **Wasm + SIMD in Web Workers**: Audio/video pre-processing (noise suppression, echo cancellation, virtual background segmentation, packetization) runs in WebAssembly with SIMD instructions inside dedicated Web Workers, keeping React/DOM UI threads at 60 fps.
- **WebCodecs (`VideoEncoder` / `VideoDecoder`)**: Where supported, Zoom uses browser WebCodecs for hardware-accelerated H.264/VP9/AV1 encoding and decoding, bypassing slower software pipelines.
- **Simulcast & SVC Without Server Transcoding**:
  - **Simulcast**: A sender encodes multiple independent resolution/bitrate streams (e.g., 180p thumbnail, 360p gallery, 720p/1080p active speaker).
  - **SVC (Temporal/Spatial Layers)**: A single layered bitstream embeds base and enhancement layers.
  - The MMR inspects packet headers (unencrypted routing metadata) and drops or forwards layers per receiver based on each receiver’s viewport layout (e.g., 25-tile Gallery View vs pinned Speaker View) and estimated downlink bandwidth—**zero server-side decoding or re-encoding**.

---

## 3. Meeting Session Mechanics & Security

### 3.1 Session State & Host Governance
Zoom treats meeting governance as authoritative Zone Controller state synchronized over WSS:
- **Waiting Room / Lobby**: Unadmitted guests sit in a pre-media holding state until a host issues an admission token.
- **Host Controls**: Mute All (with optional "allow participants to unmute" policy), Lock Meeting (blocks new joins), Screen Share permissions (one sharer vs multiple, host-only toggle), and End Meeting for All (terminates room token validity and closes MMR forwarding).
- **Engagement & Layout Mechanics**:
  - **Active Speaker Detection**: Audio energy metadata drives automatic Speaker View switching and speaking-border highlights.
  - **Gallery vs. Speaker View + Pinning**: Client-local layout preferences interact with SFU layer subscriptions so hidden or small tiles consume minimal bandwidth.
  - **Chat, Reactions, Raise Hand**: Multiplexed over the WSS control channel (or dedicated data streams) with distinct ordering guarantees from real-time A/V.

### 3.2 Encryption Tiers: Standard vs. E2EE
Zoom distinguishes two security models:

| Dimension | Standard Encryption | End-to-End Encryption (E2EE) |
| :--- | :--- | :--- |
| **Media Encryption** | AES-256-GCM over SRTP/transport | AES-256-GCM using client-only Meeting Key ($MK$) |
| **Key Custodian** | Zoom Cloud / Zone Controller distributes keys | Host client generates $MK$; servers cannot decrypt media |
| **Key Exchange** | TLS/WSS control channel | Asymmetric ECDH over **Curve25519 (X25519)** per participant |
| **Per-Stream Keys** | Server-coordinated session keys | **HKDF** derivation from $MK$ + participant/stream context |
| **Identity Verification** | Account / TLS PKI | **Ed25519** identity keypairs + 40-digit security code |
| **Key Rotation** | Periodic / session-bound | Immediate $MK$ rotation on participant join or leave (forward secrecy) |
| **Feature Tradeoff** | Supports cloud recording, PSTN, basic web join | Disables cloud recording, PSTN dial-in, and unencrypted bridges |

---

## 4. Architecture Mapping to Our Custom Zoom Alternative

Our custom alternative uses **Vite + React + Browser WebRTC + Supabase** with **zero pre-built conferencing/WebRTC wrapper libraries**. Below is the exact mapping from Zoom’s production architecture to our design, including deliberate scope decisions and honest engineering tradeoffs.

### 4.1 Component Mapping Matrix

| Zoom Subsystem | Custom Alternative Equivalent | Exact Mechanism & Implementation |
| :--- | :--- | :--- |
| **Global Cloud Controller** | **Supabase Postgres** (`rooms`, `room_messages` + RLS) | Persists room metadata (`id`, `code`, `title`, `host_id`, `passcode_hash`, `is_locked`, `ended_at`) and durable chat history (with ephemeral fallback when unpersisted). |
| **Zone Controller & WSS Control Plane** | **Supabase Realtime** (`room:<normalizedCode>` channel) | Persistent Phoenix WebSocket over TLS carrying **Presence** (roster, role, mic/cam/share/hand-raised state) and **Broadcast** (`offer`, `answer`, `ice-candidate`, `host-action`, `chat`, `media-state`, `reaction`). |
| **2-Peer P2P + 3+ MMR (SFU)** | **Browser `RTCPeerConnection` Full Mesh** | Native WebRTC P2P connections between every pair of peers. Identical to Zoom’s 2-peer bypass for 1:1 calls; scales directly to small groups (2–6 peers) without deploying media servers. |
| **SDP Glare & Connection Handshake** | **Perfect Negotiation** (`polite = selfId < remoteId`) + ICE Queue | Deterministic tie-breaker resolves simultaneous offers cleanly; ICE candidates arriving before `setRemoteDescription` are buffered per peer. |
| **RUDP Screen Sharing** | `navigator.mediaDevices.getDisplayMedia` + `RTCRtpSender.replaceTrack` | Swaps the outgoing video `RTCRtpSender` track across all active peer connections without SDP renegotiation overhead, reverting automatically when the user stops sharing. |
| **Simulcast / Bandwidth Adaptation** | `RTCRtpSender.setParameters` + `RTCPeerConnection.getStats()` | Adjusts `maxBitrate` / `scaleResolutionDownBy` per peer based on layout/quality mode and surfaces real-time RTT, packet loss, and bitrate telemetry. |
| **Lightweight Telemetry & Reactions** | `RTCDataChannel` (`telemetry`) + Realtime Broadcast | Unordered/low-latency P2P `RTCDataChannel` for ephemeral emoji reactions & ping telemetry, backed by Supabase Broadcast if a channel isn’t open yet. |
| **Lobby, Host Controls, Layout** | React Session State + Host Broadcast Directives | Pre-join lobby with camera/mic preview & device selection; Gallery/Speaker toggle + tile pinning; Host Mute All, Lock Room, and End Meeting for All. |
| **Media Security** | **WebRTC Mandatory DTLS-SRTP** | All audio, video, and data channel payloads are encrypted endpoint-to-endpoint in browser DTLS-SRTP. Supabase only observes signaling/presence metadata, never media frames. |

### 4.2 Honest Architectural Tradeoffs
1. **Full Mesh vs. MMR SFU Scaling**:
   - In a pure browser + Supabase architecture (no dedicated SFU media server like an MMR), each participant maintains $N - 1$ peer connections and encodes/uploads $N - 1$ outbound streams ($O(N)$ uplink per client).
   - For **2 participants**, our full mesh is functionally equivalent to Zoom’s 2-participant P2P bypass.
   - For **3–6 participants**, full mesh works reliably on modern broadband, after which upstream CPU/bandwidth saturates—whereas Zoom’s MMR SFU keeps uplink at $O(1)$. Our `RTCRtpSender.setParameters` bitrate/resolution capping mitigates mesh uplink pressure in Gallery View.
2. **DTLS-SRTP vs. Multi-Party E2EE Key Rotation**:
   - Because our media flows directly peer-to-peer over browser WebRTC, **DTLS-SRTP already keeps media unreadable by Supabase** (which acts solely as the signaling/metadata plane).
   - If we later introduced a cloud SFU, we would layer Zoom-style client-managed $MK$ encryption (Curve25519 + HKDF + key rotation) onto WebRTC using **Encoded Transform (`RTCRtpScriptTransform`)** so the SFU forwards encrypted payloads without access to $MK$.
3. **Browser-Native Pipeline vs. Custom Wasm/RUDP**:
   - Browser `RTCPeerConnection` bundles ICE/STUN/TURN, DTLS-SRTP, Opus DTX/FEC, VP8/VP9/H.264 hardware acceleration, and congestion control (GCC) natively inside Chromium/Firefox/Safari—eliminating the need to ship custom Wasm packetizers while honoring the project constraint of using pure browser WebRTC APIs.
