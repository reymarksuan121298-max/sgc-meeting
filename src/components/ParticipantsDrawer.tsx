import React from 'react';
import type { ParticipantPresence, PeerTransportStats } from '../types/meeting';
import {
  CloseIcon,
  HandIcon,
  LockIcon,
  MicIcon,
  MicOffIcon,
  ScreenShareIcon,
  UnlockIcon,
  VideoIcon,
  VideoOffIcon,
} from './Icons';

export interface ParticipantsDrawerProps {
  self: ParticipantPresence;
  participants: ParticipantPresence[];
  isRoomLocked: boolean;
  telemetry: Record<string, PeerTransportStats>;
  onMuteAll: () => void;
  onToggleLock: () => void;
  onClose: () => void;
}

export const ParticipantsDrawer: React.FC<ParticipantsDrawerProps> = ({
  self,
  participants,
  isRoomLocked,
  telemetry,
  onMuteAll,
  onToggleLock,
  onClose,
}) => {
  const all = [self, ...participants];

  return (
    <aside
      data-testid="participants-drawer"
      className="side-drawer"
      aria-label="Participants"
    >
      <div className="drawer-header">
        <h2>Participants ({all.length})</h2>
        <button
          type="button"
          className="drawer-close-btn"
          onClick={onClose}
          aria-label="Close participants drawer"
        >
          <CloseIcon size={18} />
        </button>
      </div>

      {self.role === 'host' && (
        <div className="host-controls-bar">
          <button
            type="button"
            data-testid="host-mute-all"
            className="host-action-btn"
            onClick={onMuteAll}
          >
            <MicOffIcon size={15} />
            <span>Mute All</span>
          </button>

          <button
            type="button"
            data-testid="host-toggle-lock"
            className={`host-action-btn ${isRoomLocked ? 'is-locked' : ''}`}
            onClick={onToggleLock}
          >
            {isRoomLocked ? <UnlockIcon size={15} /> : <LockIcon size={15} />}
            <span>{isRoomLocked ? 'Unlock Room' : 'Lock Room'}</span>
          </button>
        </div>
      )}

      <ul className="participants-list">
        {all.map((participant) => {
          const isSelf = participant.participantId === self.participantId;
          const peerStat = telemetry[participant.participantId];
          return (
            <li key={participant.participantId} className="participant-row">
              <div className="participant-row-info">
                <div className="avatar-circle avatar-circle-sm">
                  {(participant.displayName.trim()[0] || '?').toUpperCase()}
                </div>
                <div className="participant-row-text">
                  <span className="participant-row-name">
                    {participant.displayName}
                    {isSelf ? ' (You)' : ''}
                  </span>
                  <span className="participant-row-meta">
                    {participant.role === 'host' ? 'Host' : 'Participant'}
                    {!isSelf && peerStat
                      ? ` • ${peerStat.connectionState}`
                      : ''}
                  </span>
                </div>
              </div>

              <div className="participant-row-icons">
                {participant.handRaised && (
                  <span className="status-icon-amber" title="Hand raised">
                    <HandIcon size={16} />
                  </span>
                )}
                {participant.screenSharing && (
                  <span className="status-icon-green" title="Sharing screen">
                    <ScreenShareIcon size={16} />
                  </span>
                )}
                <span
                  className={
                    participant.audioEnabled
                      ? 'status-icon-normal'
                      : 'status-icon-danger'
                  }
                  title={participant.audioEnabled ? 'Mic on' : 'Muted'}
                >
                  {participant.audioEnabled ? (
                    <MicIcon size={16} />
                  ) : (
                    <MicOffIcon size={16} />
                  )}
                </span>
                <span
                  className={
                    participant.videoEnabled
                      ? 'status-icon-normal'
                      : 'status-icon-danger'
                  }
                  title={participant.videoEnabled ? 'Camera on' : 'Camera off'}
                >
                  {participant.videoEnabled ? (
                    <VideoIcon size={16} />
                  ) : (
                    <VideoOffIcon size={16} />
                  )}
                </span>
              </div>
            </li>
          );
        })}
      </ul>
    </aside>
  );
};
