import type { PeerConnectionStatus, PeerTransportStats } from '../../types/meeting';

export interface StatsSnapshot {
  timestampMs: number;
  bytesReceived: number;
  bytesSent: number;
  packetsReceived: number;
  packetsLost: number;
}

export interface PeerStatsCollectionResult {
  telemetry: PeerTransportStats;
  snapshot: StatsSnapshot;
}

function normalizeConnectionState(state: RTCPeerConnectionState | string | undefined): PeerConnectionStatus {
  switch (state) {
    case 'new':
    case 'connecting':
    case 'connected':
    case 'disconnected':
    case 'failed':
    case 'closed':
      return state;
    default:
      return 'new';
  }
}

function computeQuality(
  connectionState: PeerConnectionStatus,
  rttMs: number | null,
  packetLossPct: number | null,
): 'good' | 'fair' | 'poor' | 'unknown' {
  if (connectionState !== 'connected') {
    return 'unknown';
  }
  if (rttMs === null && packetLossPct === null) {
    return 'unknown';
  }
  if ((rttMs !== null && rttMs > 300) || (packetLossPct !== null && packetLossPct > 5)) {
    return 'poor';
  }
  if ((rttMs !== null && rttMs > 150) || (packetLossPct !== null && packetLossPct > 2)) {
    return 'fair';
  }
  return 'good';
}

export async function collectPeerStats(
  peerId: string,
  pc: RTCPeerConnection,
  prevSnapshot?: StatsSnapshot,
): Promise<PeerStatsCollectionResult> {
  const connectionState = normalizeConnectionState(pc.connectionState);
  const nowMs = Date.now();

  let rttMs: number | null = null;
  let bytesReceived = 0;
  let bytesSent = 0;
  let packetsReceived = 0;
  let packetsSent = 0;
  let packetsLost = 0;

  try {
    const report = await pc.getStats();
    report.forEach((stat: Record<string, unknown>) => {
      const type = stat.type;
      if (type === 'candidate-pair') {
        const isNominatedOrSucceeded =
          stat.nominated === true || stat.state === 'succeeded';
        if (
          isNominatedOrSucceeded &&
          typeof stat.currentRoundTripTime === 'number' &&
          Number.isFinite(stat.currentRoundTripTime)
        ) {
          const candidateRttMs = Math.round(stat.currentRoundTripTime * 1000);
          if (rttMs === null || stat.nominated === true) {
            rttMs = candidateRttMs;
          }
        }
      } else if (type === 'inbound-rtp') {
        if (typeof stat.bytesReceived === 'number') {
          bytesReceived += stat.bytesReceived;
        }
        if (typeof stat.packetsReceived === 'number') {
          packetsReceived += stat.packetsReceived;
        }
        if (typeof stat.packetsLost === 'number') {
          packetsLost += Math.max(0, stat.packetsLost);
        }
      } else if (type === 'outbound-rtp') {
        if (typeof stat.bytesSent === 'number') {
          bytesSent += stat.bytesSent;
        }
        if (typeof stat.packetsSent === 'number') {
          packetsSent += stat.packetsSent;
        }
      }
    });
  } catch {
    // getStats may reject if peer connection closed mid-poll
  }

  let bitrateKbps: number | null = null;
  let packetLossPct: number | null = null;

  if (prevSnapshot && nowMs > prevSnapshot.timestampMs) {
    const elapsedSec = (nowMs - prevSnapshot.timestampMs) / 1000;
    const deltaBytes =
      Math.max(0, bytesReceived - prevSnapshot.bytesReceived) +
      Math.max(0, bytesSent - prevSnapshot.bytesSent);
    bitrateKbps = Math.round((deltaBytes * 8) / elapsedSec / 1000);

    const deltaRecv = Math.max(0, packetsReceived - prevSnapshot.packetsReceived);
    const deltaLost = Math.max(0, packetsLost - prevSnapshot.packetsLost);
    const totalPackets = deltaRecv + deltaLost;
    if (totalPackets > 0) {
      packetLossPct = Number(((deltaLost / totalPackets) * 100).toFixed(1));
    } else if (connectionState === 'connected') {
      packetLossPct = 0;
    }
  } else if (packetsReceived + packetsLost > 0) {
    packetLossPct = Number(
      ((packetsLost / (packetsReceived + packetsLost)) * 100).toFixed(1),
    );
  }

  const snapshot: StatsSnapshot = {
    timestampMs: nowMs,
    bytesReceived,
    bytesSent,
    packetsReceived,
    packetsLost,
  };

  return {
    telemetry: {
      peerId,
      connectionState,
      rttMs,
      packetLossPct,
      bitrateKbps,
      quality: computeQuality(connectionState, rttMs, packetLossPct),
      bytesSent,
      bytesReceived,
      packetsSent,
      packetsReceived,
    },
    snapshot,
  };
}
