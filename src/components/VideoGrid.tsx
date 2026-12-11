import React from 'react';
import type {
  LayoutMode,
  ParticipantPresence,
  PeerTransportStats,
} from '../types/meeting';
import { VideoTile } from './VideoTile';

export interface VideoGridProps {
  self: ParticipantPresence;
  participants: ParticipantPresence[];
  localStream: MediaStream | null;
  localScreenStream: MediaStream | null;
  remoteStreams: Record<string, MediaStream>;
  streamVersions: Record<string, number>;
  layoutMode: LayoutMode;
  pinnedPeerId: string | null;
  activeSpeakerId: string | null;
  telemetry: Record<string, PeerTransportStats>;
  onTogglePin: (participantId: string) => void;
}

function getGalleryCountClass(count: number): string {
  if (count <= 1) return 'grid-count-1';
  if (count === 2) return 'grid-count-2';
  if (count <= 4) return 'grid-count-3-4';
  if (count <= 6) return 'grid-count-5-6';
  return 'grid-count-many';
}

export const VideoGrid: React.FC<VideoGridProps> = ({
  self,
  participants,
  localStream,
  localScreenStream,
  remoteStreams,
  streamVersions,
  layoutMode,
  pinnedPeerId,
  activeSpeakerId,
  telemetry,
  onTogglePin,
}) => {
  const allParticipants: ParticipantPresence[] = [self, ...participants];

  const resolveStream = (participant: ParticipantPresence): MediaStream | null => {
    if (participant.participantId === self.participantId) {
      return participant.screenSharing && localScreenStream
        ? localScreenStream
        : localStream;
    }
    return remoteStreams[participant.participantId] ?? null;
  };

  const screenSharer = allParticipants.find((p) => p.screenSharing) ?? null;
  const pinnedParticipant =
    pinnedPeerId !== null
      ? allParticipants.find((p) => p.participantId === pinnedPeerId) ?? null
      : null;

  const useSpeakerLayout =
    layoutMode === 'speaker' || screenSharer !== null || pinnedParticipant !== null;

  if (useSpeakerLayout && allParticipants.length > 0) {
    const stageParticipant =
      pinnedParticipant ??
      screenSharer ??
      allParticipants.find((p) => p.participantId === activeSpeakerId) ??
      participants[0] ??
      self;

    const filmstripParticipants = allParticipants.filter(
      (p) => p.participantId !== stageParticipant.participantId,
    );

    return (
      <div
        data-testid="video-grid"
        data-layout="speaker"
        className="video-grid speaker-stage-layout"
      >
        <div className="speaker-main-stage">
          <VideoTile
            key={stageParticipant.participantId}
            participant={stageParticipant}
            stream={resolveStream(stageParticipant)}
            streamVersion={streamVersions[stageParticipant.participantId] ?? 0}
            isSelf={stageParticipant.participantId === self.participantId}
            isSpeaking={stageParticipant.participantId === activeSpeakerId}
            isPinned={stageParticipant.participantId === pinnedPeerId}
            isStage
            telemetry={telemetry[stageParticipant.participantId]}
            onTogglePin={onTogglePin}
          />
        </div>

        {filmstripParticipants.length > 0 && (
          <div className="speaker-filmstrip">
            {filmstripParticipants.map((participant) => {
              const isSelf = participant.participantId === self.participantId;
              return (
                <VideoTile
                  key={participant.participantId}
                  participant={participant}
                  stream={resolveStream(participant)}
                  streamVersion={streamVersions[participant.participantId] ?? 0}
                  isSelf={isSelf}
                  isSpeaking={participant.participantId === activeSpeakerId}
                  isPinned={participant.participantId === pinnedPeerId}
                  telemetry={telemetry[participant.participantId]}
                  onTogglePin={onTogglePin}
                />
              );
            })}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      data-testid="video-grid"
      data-layout="gallery"
      className={`video-grid gallery-grid ${getGalleryCountClass(
        allParticipants.length,
      )}`}
    >
      {allParticipants.map((participant) => {
        const isSelf = participant.participantId === self.participantId;
        return (
          <VideoTile
            key={participant.participantId}
            participant={participant}
            stream={resolveStream(participant)}
            streamVersion={streamVersions[participant.participantId] ?? 0}
            isSelf={isSelf}
            isSpeaking={participant.participantId === activeSpeakerId}
            isPinned={participant.participantId === pinnedPeerId}
            telemetry={telemetry[participant.participantId]}
            onTogglePin={onTogglePin}
          />
        );
      })}
    </div>
  );
};
