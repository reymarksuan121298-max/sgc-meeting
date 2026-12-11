import React, { useEffect, useRef } from 'react';
import type { ParticipantPresence, PeerTransportStats } from '../types/meeting';
import { HandIcon, MicOffIcon, PinIcon, ScreenShareIcon } from './Icons';

export interface VideoTileProps {
  participant: ParticipantPresence;
  stream: MediaStream | null;
  streamVersion?: number;
  isSelf: boolean;
  isSpeaking: boolean;
  isPinned: boolean;
  isStage?: boolean;
  telemetry?: PeerTransportStats;
  onTogglePin: (participantId: string) => void;
}

export const VideoTile: React.FC<VideoTileProps> = ({
  participant,
  stream,
  streamVersion = 0,
  isSelf,
  isSpeaking,
  isPinned,
  isStage = false,
  telemetry,
  onTogglePin,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const hasLiveVideoTrack = Boolean(
    stream &&
      stream.getVideoTracks().some((track) => track.readyState !== 'ended'),
  );
  const showVideo =
    (participant.videoEnabled || participant.screenSharing) &&
    hasLiveVideoTrack;

  useEffect(() => {
    const el = videoRef.current;
    if (!el) {
      return;
    }
    if (stream) {
      if (el.srcObject !== stream) {
        el.srcObject = stream;
      }
      void el.play().catch(() => undefined);
    } else {
      el.srcObject = null;
    }
  }, [stream, streamVersion, showVideo]);

  const initial = (participant.displayName.trim()[0] || '?').toUpperCase();
  const quality = telemetry?.quality ?? 'unknown';
  const qualityLabel =
    telemetry && telemetry.rttMs !== null
      ? `${telemetry.rttMs}ms`
      : quality !== 'unknown'
        ? quality
        : null;

  return (
    <div
      data-testid="video-tile"
      data-participant-id={participant.participantId}
      data-is-self={isSelf ? 'true' : 'false'}
      data-audio-enabled={participant.audioEnabled ? 'true' : 'false'}
      className={[
        'video-tile',
        isSpeaking ? 'is-speaking' : '',
        isPinned ? 'is-pinned' : '',
        isStage ? 'is-stage' : '',
        participant.screenSharing ? 'is-screen-sharing' : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {stream && (
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted={isSelf}
          className={[
            'tile-video',
            !showVideo ? 'tile-video-hidden' : '',
            isSelf && !participant.screenSharing ? 'tile-video-mirrored' : '',
            participant.screenSharing ? 'tile-video-contain' : '',
          ]
            .filter(Boolean)
            .join(' ')}
        />
      )}

      {!showVideo && (
        <div className="tile-avatar-fallback">
          <div className="avatar-circle avatar-circle-lg">{initial}</div>
        </div>
      )}

      <div className="tile-top-bar">
        <div className="tile-badges-left">
          {participant.handRaised && (
            <span className="tile-badge badge-hand" title="Hand raised">
              <HandIcon size={14} />
              <span>Raised</span>
            </span>
          )}
          {participant.screenSharing && (
            <span className="tile-badge badge-screen" title="Sharing screen">
              <ScreenShareIcon size={14} />
              <span>Screen</span>
            </span>
          )}
        </div>

        <div className="tile-badges-right">
          {!isSelf && telemetry && (
            <span
              className={`quality-pill quality-${quality}`}
              title={`Connection: ${telemetry.connectionState}${
                telemetry.rttMs !== null ? ` • RTT ${telemetry.rttMs}ms` : ''
              }`}
            >
              <span className="quality-dot" />
              {qualityLabel && <span>{qualityLabel}</span>}
            </span>
          )}

          <button
            type="button"
            className={`tile-pin-btn ${isPinned ? 'is-active' : ''}`}
            onClick={() => onTogglePin(participant.participantId)}
            title={isPinned ? 'Unpin participant' : 'Pin participant'}
            aria-label={isPinned ? 'Unpin participant' : 'Pin participant'}
          >
            <PinIcon size={14} />
          </button>
        </div>
      </div>

      <div className="tile-bottom-bar">
        <span className="tile-name">
          {!participant.audioEnabled && (
            <>
              <MicOffIcon size={14} className="tile-muted-icon" />
              <span className="sr-only">Muted</span>
            </>
          )}
          <span className="tile-name-text">
            {participant.displayName}
            {isSelf ? ' (You)' : ''}
          </span>
          {participant.role === 'host' && (
            <span className="tile-role-tag">Host</span>
          )}
        </span>
      </div>
    </div>
  );
};
