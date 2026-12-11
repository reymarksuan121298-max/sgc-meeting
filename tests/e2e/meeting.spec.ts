import { expect, test, type BrowserContext, type Page } from '@playwright/test';

interface DebugPeerEntry {
  peerId?: string;
  connectionState?: string;
  hasRemoteVideo?: boolean;
  bytesSent?: number;
  bytesReceived?: number;
  telemetry?: {
    bytesSent?: number;
    bytesReceived?: number;
  };
}

interface ZoomAltDebugSnapshot {
  peers?: DebugPeerEntry[] | Record<string, DebugPeerEntry>;
}

function attachErrorCollectors(page: Page, label: string, errors: string[]) {
  page.on('pageerror', (err) => {
    errors.push(`[${label} pageerror] ${err.message}`);
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      errors.push(`[${label} console.error] ${msg.text()}`);
    }
  });
}

async function getConnectedPeerSummary(page: Page) {
  return page.evaluate(() => {
    const dbg = (window as unknown as { __ZOOM_ALT_DEBUG__?: ZoomAltDebugSnapshot })
      .__ZOOM_ALT_DEBUG__;
    if (!dbg || !dbg.peers) {
      return { peerCount: 0, peers: [], activeRemoteVideos: 0 };
    }

    const peerList = Array.isArray(dbg.peers)
      ? dbg.peers
      : Object.values(dbg.peers);

    const normalizedPeers = peerList.map((p) => ({
      peerId: p.peerId ?? '',
      connectionState: p.connectionState ?? 'new',
      hasRemoteVideo: Boolean(p.hasRemoteVideo),
      bytesSent: p.bytesSent ?? p.telemetry?.bytesSent ?? 0,
      bytesReceived: p.bytesReceived ?? p.telemetry?.bytesReceived ?? 0,
    }));

    const videos = Array.from(document.querySelectorAll('video'));
    const activeRemoteVideos = videos.filter(
      (v) => v.srcObject !== null && v.readyState >= 2,
    ).length;

    return {
      peerCount: normalizedPeers.length,
      peers: normalizedPeers,
      activeRemoteVideos,
    };
  });
}

test.describe('2-Peer Meeting E2E (Supabase Realtime + WebRTC)', () => {
  test('host and guest join same room, establish WebRTC media transport, exchange chat/mic state, and leave cleanly', async ({
    browser,
  }) => {
    const runtimeErrors: string[] = [];

    const hostContext: BrowserContext = await browser.newContext({
      permissions: ['camera', 'microphone'],
    });
    const guestContext: BrowserContext = await browser.newContext({
      permissions: ['camera', 'microphone'],
    });

    const hostPage = await hostContext.newPage();
    const guestPage = await guestContext.newPage();

    attachErrorCollectors(hostPage, 'Host', runtimeErrors);
    attachErrorCollectors(guestPage, 'Guest', runtimeErrors);

    try {
      // 1. Host creates a meeting room
      await hostPage.goto('/');
      await expect(hostPage.getByTestId('lobby-display-name')).toBeVisible();

      await hostPage.getByTestId('lobby-mode-create').click();
      await hostPage.getByTestId('lobby-display-name').fill('Alice Host');
      await hostPage.getByTestId('lobby-room-title').fill('Architecture Sync');
      await hostPage.getByTestId('lobby-submit').click();

      await expect(hostPage.getByTestId('meeting-room')).toBeVisible();
      const rawRoomCode = (
        await hostPage.getByTestId('meeting-room-code').innerText()
      ).trim();
      expect(rawRoomCode.length).toBeGreaterThanOrEqual(6);

      // 2. Guest joins the same room code
      await guestPage.goto('/');
      await expect(guestPage.getByTestId('lobby-display-name')).toBeVisible();

      await guestPage.getByTestId('lobby-mode-join').click();
      await guestPage.getByTestId('lobby-display-name').fill('Bob Guest');
      await guestPage.getByTestId('lobby-room-code').fill(rawRoomCode);
      await guestPage.getByTestId('lobby-submit').click();

      await expect(guestPage.getByTestId('meeting-room')).toBeVisible();

      // 3. Presence roster shows 2 participants and 2 video tiles on both sides
      await expect(hostPage.getByTestId('participant-count')).toContainText('2');
      await expect(guestPage.getByTestId('participant-count')).toContainText('2');
      await expect(hostPage.getByTestId('video-tile')).toHaveCount(2);
      await expect(guestPage.getByTestId('video-tile')).toHaveCount(2);

      // 4. WebRTC PeerConnection reaches 'connected' with active remote video and flowing RTP bytes
      await expect
        .poll(
          async () => {
            const summary = await getConnectedPeerSummary(hostPage);
            const p = summary.peers[0];
            return Boolean(
              p &&
                p.connectionState === 'connected' &&
                (p.hasRemoteVideo || summary.activeRemoteVideos >= 2) &&
                p.bytesSent > 0 &&
                p.bytesReceived > 0,
            );
          },
          { timeout: 25_000, intervals: [500] },
        )
        .toBe(true);

      await expect
        .poll(
          async () => {
            const summary = await getConnectedPeerSummary(guestPage);
            const p = summary.peers[0];
            return Boolean(
              p &&
                p.connectionState === 'connected' &&
                (p.hasRemoteVideo || summary.activeRemoteVideos >= 2) &&
                p.bytesSent > 0 &&
                p.bytesReceived > 0,
            );
          },
          { timeout: 25_000, intervals: [500] },
        )
        .toBe(true);

      // 5. Host sends live chat message and Guest receives it in chat-drawer
      await hostPage.getByTestId('control-chat').click();
      await expect(hostPage.getByTestId('chat-drawer')).toBeVisible();
      await hostPage.getByTestId('chat-input').fill('Hello from Host over Supabase!');
      await hostPage.getByTestId('chat-send').click();

      await guestPage.getByTestId('control-chat').click();
      await expect(guestPage.getByTestId('chat-drawer')).toBeVisible();
      await expect(guestPage.getByTestId('chat-message').last()).toContainText(
        'Hello from Host over Supabase!',
      );

      // 6. Guest toggles mic and Host observes updated participant mute state
      await guestPage.getByTestId('control-mic').click();
      await expect(guestPage.getByTestId('control-mic')).toHaveAttribute(
        'aria-pressed',
        'false',
      );
      const guestTileOnHost = hostPage.locator('[data-testid="video-tile"]', {
        hasText: 'Bob Guest',
      });
      await expect(guestTileOnHost).toHaveAttribute(
        'data-audio-enabled',
        'false',
      );
      await expect(guestTileOnHost).toContainText('Muted');

      // 7. Guest leaves cleanly -> Host returns to 1 participant & 0 peers
      await guestPage.getByTestId('control-leave').click();
      await expect(guestPage.getByTestId('lobby-display-name')).toBeVisible();

      await expect(hostPage.getByTestId('participant-count')).toContainText('1');
      await expect(hostPage.getByTestId('video-tile')).toHaveCount(1);
      await expect
        .poll(async () => (await getConnectedPeerSummary(hostPage)).peerCount, {
          timeout: 10_000,
        })
        .toBe(0);

      // 8. Host leaves cleanly
      await hostPage.getByTestId('control-leave').click();
      await expect(hostPage.getByTestId('lobby-display-name')).toBeVisible();

      expect(runtimeErrors).toEqual([]);
    } finally {
      await hostContext.close();
      await guestContext.close();
    }
  });
});
