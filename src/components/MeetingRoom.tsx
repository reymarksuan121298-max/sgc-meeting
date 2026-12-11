import React, { useEffect, useState } from 'react';
import { formatRoomCode } from '../lib/utils/roomCode';
import type { MeetingState } from '../state/meetingReducer';
import type { LayoutMode } from '../types/meeting';
import { ChatDrawer } from './ChatDrawer';
import { ControlBar } from './ControlBar';
import { CheckIcon, CopyIcon, LockIcon, UsersIcon } from './Icons';
import { ParticipantsDrawer } from './ParticipantsDrawer';
import { ReactionsOverlay } from './ReactionsOverlay';
import { VideoGrid } from './VideoGrid';

export interface MeetingRoomProps {
  state: MeetingState;
  localStream: MediaStream | null;
  localScreenStream: MediaStream | null;
  remoteStreams: Record<string, MediaStream>;
  streamVersions: Record<string, number>;
  connectionStatus: string;
  onToggleMic: () => Promise<void>;
  onToggleCamera: () => Promise<void>;
  onToggleScreenShare: () => Promise<void>;
  onToggleRaiseHand: () => Promise<void>;
  onSendChatMessage: (content: string) => Promise<void>;
  onSendReaction: (emoji: string) => Promise<void>;
  onSetLayoutMode: (mode: LayoutMode) => void;
  onSetPinnedPeer: (peerId: string | null) => void;
  onMuteAll: () => Promise<void>;
  onToggleRoomLock: () => Promise<void>;
  onLeave: () => Promise<void>;
  onEndMeeting: () => Promise<void>;
  onClearError: () => void;
}

export const MeetingRoom: React.FC<MeetingRoomProps> = ({
  state,
  localStream,
  localScreenStream,
  remoteStreams,
  streamVersions,
  connectionStatus,
  onToggleMic,
  onToggleCamera,
  onToggleScreenShare,
  onToggleRaiseHand,
  onSendChatMessage,
  onSendReaction,
  onSetLayoutMode,
  onSetPinnedPeer,
  onMuteAll,
  onToggleRoomLock,
  onLeave,
  onEndMeeting,
  onClearError,
}) => {
  const [activeDrawer, setActiveDrawer] = useState<'none' | 'participants' | 'chat'>('none');
  const [copied, setCopied] = useState(false);
  const [seenMessageCount, setSeenMessageCount] = useState(state.chatMessages.length);

  useEffect(() => {
    if (activeDrawer === 'chat') {
      setSeenMessageCount(state.chatMessages.length);
    }
  }, [activeDrawer, state.chatMessages.length]);

  if (!state.room || !state.self) {
    return null;
  }

  const room = state.room;
  const self = state.self;
  const remoteParticipants = Object.values(state.participants).sort((a, b) => {
    if (a.joinedAt !== b.joinedAt) {
      return a.joinedAt - b.joinedAt;
    }
    return a.participantId.localeCompare(b.participantId);
  });
  const totalCount = 1 + remoteParticipants.length;
  const formattedCode = formatRoomCode(room.code);
  const unreadChatCount =
    activeDrawer === 'chat'
      ? 0
      : Math.max(0, state.chatMessages.length - seenMessageCount);

  const handleCopyInvite = async () => {
    if (typeof window === 'undefined') {
      return;
    }
    const url = `${window.location.origin}${window.location.pathname}?room=${encodeURIComponent(formattedCode)}`;
    try {
      await navigator.clipboard?.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleTogglePin = (participantId: string) => {
    onSetPinnedPeer(
      state.pinnedPeerId === participantId ? null : participantId,
    );
  };

  return (
    <div data-testid="meeting-room" className="meeting-room">
      <header className="meeting-header">
        <div className="meeting-header-left">
          <h1 className="meeting-title">{room.title}</h1>
          <div className="room-code-badge">
            <span data-testid="meeting-room-code">{formattedCode}</span>
            <button
              type="button"
              data-testid="copy-invite-btn"
              className="copy-invite-btn"
              onClick={() => void handleCopyInvite()}
              title="Copy invite link"
            >
              {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
              <span>{copied ? 'Copied' : 'Copy Invite'}</span>
            </button>
          </div>
          {room.isLocked && (
            <span className="room-locked-pill" title="Room is locked">
              <LockIcon size={13} />
              <span>Locked</span>
            </span>
          )}
        </div>

        <div className="meeting-header-right">
          <span
            className={`signal-status-pill ${
              connectionStatus === 'SUBSCRIBED' ? 'is-online' : ''
            }`}
          >
            <span className="status-dot" />
            <span>
              {connectionStatus === 'SUBSCRIBED'
                ? 'Live'
                : connectionStatus === 'LOCAL_ONLY'
                  ? 'Local Preview'
                  : connectionStatus}
            </span>
          </span>

          <div className="participant-count-pill">
            <UsersIcon size={15} />
            <span data-testid="participant-count">{totalCount}</span>
          </div>
        </div>
      </header>

      {state.error && (
        <div className="meeting-error-banner" role="alert">
          <span>{state.error}</span>
          <button type="button" onClick={onClearError}>
            Dismiss
          </button>
        </div>
      )}

      <main className="meeting-body">
        <div className="meeting-stage-wrap">
          <VideoGrid
            self={self}
            participants={remoteParticipants}
            localStream={localStream}
            localScreenStream={localScreenStream}
            remoteStreams={remoteStreams}
            streamVersions={streamVersions}
            layoutMode={state.layoutMode}
            pinnedPeerId={state.pinnedPeerId}
            activeSpeakerId={state.activeSpeakerId}
            telemetry={state.telemetry}
            onTogglePin={handleTogglePin}
          />
          <ReactionsOverlay reactions={state.reactions} />
        </div>

        {activeDrawer === 'participants' && (
          <ParticipantsDrawer
            self={self}
            participants={remoteParticipants}
            isRoomLocked={room.isLocked}
            telemetry={state.telemetry}
            onMuteAll={() => void onMuteAll()}
            onToggleLock={() => void onToggleRoomLock()}
            onClose={() => setActiveDrawer('none')}
          />
        )}

        {activeDrawer === 'chat' && (
          <ChatDrawer
            messages={state.chatMessages}
            selfId={self.participantId}
            onSendMessage={onSendChatMessage}
            onClose={() => setActiveDrawer('none')}
          />
        )}
      </main>

      <ControlBar
        audioEnabled={self.audioEnabled}
        videoEnabled={self.videoEnabled}
        screenSharing={self.screenSharing}
        handRaised={self.handRaised}
        layoutMode={state.layoutMode}
        role={self.role}
        participantCount={totalCount}
        unreadChatCount={unreadChatCount}
        isParticipantsOpen={activeDrawer === 'participants'}
        isChatOpen={activeDrawer === 'chat'}
        onToggleMic={() => void onToggleMic()}
        onToggleCamera={() => void onToggleCamera()}
        onToggleScreenShare={() => void onToggleScreenShare()}
        onToggleRaiseHand={() => void onToggleRaiseHand()}
        onSendReaction={(emoji) => void onSendReaction(emoji)}
        onToggleLayout={() =>
          onSetLayoutMode(state.layoutMode === 'gallery' ? 'speaker' : 'gallery')
        }
        onToggleParticipants={() =>
          setActiveDrawer((prev) =>
            prev === 'participants' ? 'none' : 'participants',
          )
        }
        onToggleChat={() =>
          setActiveDrawer((prev) => (prev === 'chat' ? 'none' : 'chat'))
        }
        onLeave={() => void onLeave()}
        onEndMeeting={() => void onEndMeeting()}
      />

      {state.isEnded && (
        <div className="meeting-ended-backdrop" role="dialog" aria-modal="true">
          <div className="meeting-ended-card">
            <h2>Meeting Ended</h2>
            <p>The host has ended this meeting for all participants.</p>
            <button
              type="button"
              className="primary-submit-btn"
              onClick={() => void onLeave()}
            >
              Return to Lobby
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
