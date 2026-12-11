import React, { useState } from 'react';
import type { LayoutMode, ParticipantRole } from '../types/meeting';
import {
  ChatIcon,
  HandIcon,
  LayoutGridIcon,
  LayoutSpeakerIcon,
  MicIcon,
  MicOffIcon,
  PhoneOffIcon,
  ScreenShareIcon,
  SmileIcon,
  UsersIcon,
  VideoIcon,
  VideoOffIcon,
} from './Icons';

const REACTION_EMOJIS = ['👍', '👏', '❤️', '😂', '🎉', '😮'] as const;

export interface ControlBarProps {
  audioEnabled: boolean;
  videoEnabled: boolean;
  screenSharing: boolean;
  handRaised: boolean;
  layoutMode: LayoutMode;
  role: ParticipantRole;
  participantCount: number;
  unreadChatCount: number;
  isParticipantsOpen: boolean;
  isChatOpen: boolean;
  onToggleMic: () => void;
  onToggleCamera: () => void;
  onToggleScreenShare: () => void;
  onToggleRaiseHand: () => void;
  onSendReaction: (emoji: string) => void;
  onToggleLayout: () => void;
  onToggleParticipants: () => void;
  onToggleChat: () => void;
  onLeave: () => void;
  onEndMeeting: () => void;
}

export const ControlBar: React.FC<ControlBarProps> = ({
  audioEnabled,
  videoEnabled,
  screenSharing,
  handRaised,
  layoutMode,
  role,
  participantCount,
  unreadChatCount,
  isParticipantsOpen,
  isChatOpen,
  onToggleMic,
  onToggleCamera,
  onToggleScreenShare,
  onToggleRaiseHand,
  onSendReaction,
  onToggleLayout,
  onToggleParticipants,
  onToggleChat,
  onLeave,
  onEndMeeting,
}) => {
  const [reactionsOpen, setReactionsOpen] = useState(false);

  return (
    <footer className="control-bar" aria-label="Meeting controls">
      <div className="control-group control-group-left">
        <button
          type="button"
          data-testid="control-mic"
          data-muted={!audioEnabled ? 'true' : 'false'}
          aria-pressed={audioEnabled}
          className={`control-btn ${audioEnabled ? '' : 'is-danger-muted'}`}
          onClick={onToggleMic}
        >
          {audioEnabled ? <MicIcon size={20} /> : <MicOffIcon size={20} />}
          <span>{audioEnabled ? 'Mute' : 'Unmute'}</span>
        </button>

        <button
          type="button"
          data-testid="control-camera"
          data-muted={!videoEnabled ? 'true' : 'false'}
          aria-pressed={videoEnabled}
          className={`control-btn ${videoEnabled ? '' : 'is-danger-muted'}`}
          onClick={onToggleCamera}
        >
          {videoEnabled ? <VideoIcon size={20} /> : <VideoOffIcon size={20} />}
          <span>{videoEnabled ? 'Stop Video' : 'Start Video'}</span>
        </button>
      </div>

      <div className="control-group control-group-center">
        <button
          type="button"
          data-testid="control-screen-share"
          aria-pressed={screenSharing}
          className={`control-btn ${screenSharing ? 'is-active-green' : ''}`}
          onClick={onToggleScreenShare}
        >
          <ScreenShareIcon size={20} />
          <span>{screenSharing ? 'Stop Share' : 'Share Screen'}</span>
        </button>

        <button
          type="button"
          data-testid="control-raise-hand"
          aria-pressed={handRaised}
          className={`control-btn ${handRaised ? 'is-active-amber' : ''}`}
          onClick={onToggleRaiseHand}
        >
          <HandIcon size={20} />
          <span>{handRaised ? 'Lower Hand' : 'Raise Hand'}</span>
        </button>

        <div className="reactions-anchor">
          {reactionsOpen && (
            <div className="reactions-popover" role="menu">
              {REACTION_EMOJIS.map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  data-testid={`reaction-btn-${emoji}`}
                  className="reaction-option-btn"
                  onClick={() => {
                    onSendReaction(emoji);
                    setReactionsOpen(false);
                  }}
                >
                  {emoji}
                </button>
              ))}
            </div>
          )}

          <button
            type="button"
            data-testid="control-reactions"
            aria-expanded={reactionsOpen}
            className={`control-btn ${reactionsOpen ? 'is-active-blue' : ''}`}
            onClick={() => setReactionsOpen((prev) => !prev)}
          >
            <SmileIcon size={20} />
            <span>React</span>
          </button>
        </div>

        <button
          type="button"
          data-testid="control-layout"
          className="control-btn"
          onClick={onToggleLayout}
        >
          {layoutMode === 'gallery' ? (
            <LayoutSpeakerIcon size={20} />
          ) : (
            <LayoutGridIcon size={20} />
          )}
          <span>{layoutMode === 'gallery' ? 'Speaker' : 'Gallery'}</span>
        </button>

        <button
          type="button"
          data-testid="control-participants"
          aria-pressed={isParticipantsOpen}
          className={`control-btn ${isParticipantsOpen ? 'is-active-blue' : ''}`}
          onClick={onToggleParticipants}
        >
          <div className="control-icon-wrap">
            <UsersIcon size={20} />
            <span className="control-badge">{participantCount}</span>
          </div>
          <span>Participants</span>
        </button>

        <button
          type="button"
          data-testid="control-chat"
          aria-pressed={isChatOpen}
          className={`control-btn ${isChatOpen ? 'is-active-blue' : ''}`}
          onClick={onToggleChat}
        >
          <div className="control-icon-wrap">
            <ChatIcon size={20} />
            {unreadChatCount > 0 && (
              <span className="control-badge control-badge-alert">
                {unreadChatCount > 9 ? '9+' : unreadChatCount}
              </span>
            )}
          </div>
          <span>Chat</span>
        </button>
      </div>

      <div className="control-group control-group-right">
        <button
          type="button"
          data-testid="control-leave"
          className="leave-btn"
          onClick={onLeave}
        >
          <PhoneOffIcon size={18} />
          <span>Leave</span>
        </button>

        {role === 'host' && (
          <button
            type="button"
            data-testid="control-end-meeting"
            className="end-meeting-btn"
            onClick={onEndMeeting}
          >
            End Meeting
          </button>
        )}
      </div>
    </footer>
  );
};
