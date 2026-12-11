export type ParticipantRole = 'host' | 'guest';

export interface ParticipantPresence {
  participantId: string;
  displayName: string;
  role: ParticipantRole;
  joinedAt: number;
  audioEnabled: boolean;
  videoEnabled: boolean;
  screenSharing: boolean;
  handRaised: boolean;
}

export type SignalType =
  | 'offer'
  | 'answer'
  | 'ice-candidate'
  | 'host-action'
  | 'chat'
  | 'media-state'
  | 'reaction';

export type HostActionKind =
  | 'mute-all'
  | 'lock-room'
  | 'unlock-room'
  | 'end-meeting';

export interface HostActionPayload {
  action: HostActionKind;
  targetId?: string;
}

export interface MediaStatePayload {
  audioEnabled: boolean;
  videoEnabled: boolean;
  screenSharing: boolean;
  handRaised: boolean;
}

export interface ReactionPayload {
  id: string;
  emoji: string;
  timestamp: number;
}

export interface SignalEnvelope<T = unknown> {
  type: SignalType;
  from: string;
  to?: string;
  epoch: number;
  seq: number;
  payload: T;
}

export interface RoomRecord {
  id: string;
  code: string;
  title: string;
  hostId: string;
  hasPasscode: boolean;
  isLocked: boolean;
  isPersistent: boolean;
  endedAt: string | null;
  createdAt: string;
}

export interface ChatMessage {
  id: string;
  roomId: string;
  senderId: string;
  senderName: string;
  content: string;
  createdAt: string;
}

export interface ReactionEvent {
  id: string;
  senderId: string;
  senderName: string;
  emoji: string;
  timestamp: number;
}

export type PeerConnectionStatus =
  | 'new'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'failed'
  | 'closed';

export interface PeerTelemetry {
  peerId: string;
  connectionState: PeerConnectionStatus;
  rttMs: number | null;
  packetLossPct: number | null;
  bitrateKbps: number | null;
  quality: 'good' | 'fair' | 'poor' | 'unknown';
}

export interface PeerTransportStats extends PeerTelemetry {
  bytesSent: number;
  bytesReceived: number;
  packetsSent: number;
  packetsReceived: number;
}

export type LayoutMode = 'gallery' | 'speaker';

export type VideoQualityMode = 'high' | 'medium' | 'low' | 'ultra-low';

export interface ChatSignalPayload {
  id: string;
  senderName: string;
  content: string;
  createdAt: string;
}

export interface SdpSignalPayload {
  type: RTCSdpType;
  sdp?: string;
}

export interface IceCandidateSignalPayload {
  candidate: RTCIceCandidateInit;
}
