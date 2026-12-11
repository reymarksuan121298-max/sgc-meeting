---
name: verify-zoom-alt
description: >-
  Use this skill when verifying the ZoomAlt application in Windows PowerShell 5.1.
  Runs TypeScript typechecking, Vite production build, Vitest unit and dependency audit tests,
  and the two-participant Playwright WebRTC end-to-end suite against the local Supabase-compatible server.
---

# Verify ZoomAlt

Follow these steps in Windows PowerShell 5.1 (`c:\Users\ByteForge\Desktop\zoom`) to verify the build, unit/integration suite, and 2-peer WebRTC end-to-end behavior.

## Prerequisites

- Node.js and npm installed (`npm install` already run).
- Playwright Chromium installed (`npx playwright install chromium` if not already present).
- Do not use POSIX `&&` chaining or inline `VAR=val` syntax in PowerShell 5.1.

## Steps

1. **Run TypeScript Typecheck and Production Build**:
   ```powershell
   npm run typecheck
   npm run build
   ```
   Confirm exit code `0` and that `dist/` is generated without TypeScript or Vite errors.

2. **Run Unit, Protocol, and Dependency Audit Tests**:
   ```powershell
   npm test
   ```
   Confirm all Vitest suites pass (`perfectNegotiation`, `meetingReducer`, `signalingProtocol`, and `dependencyAudit` verifying zero forbidden WebRTC/conferencing dependencies).

3. **Run 2-Participant End-to-End WebRTC Verification**:
   ```powershell
   npm run test:e2e
   ```
   Playwright starts the local zero-dependency Supabase-compatible mock server (`tests/e2e/supabase-mock-server.mjs`) and Vite dev server with fake media stream flags (`--use-fake-ui-for-media-stream`, `--use-fake-device-for-media-stream`), verifies two Chromium contexts joining the same room, reaching `RTCPeerConnection.connectionState === 'connected'` with active remote media and positive `getStats()` bytes, exchanging chat/mute state, and leaving cleanly with zero console or page errors.

4. **Check Output & Artifacts**:
   - Ensure zero uncaught errors in test output.
   - Ensure no stray temporary files remain in the workspace.
