import React from 'react';
import { LobbyScreen } from './components/LobbyScreen';
import { MeetingRoom } from './components/MeetingRoom';
import { useMediaStream } from './hooks/useMediaStream';
import { useMeetingSession } from './hooks/useMeetingSession';

export const App: React.FC = () => {
  const media = useMediaStream();
  const session = useMeetingSession(media);

  if (session.state.room && session.state.self) {
    return (
      <MeetingRoom
        state={session.state}
        localStream={media.stream}
        localScreenStream={session.localScreenStream}
        remoteStreams={session.remoteStreams}
        streamVersions={session.streamVersions}
        connectionStatus={session.connectionStatus}
        onToggleMic={session.toggleMic}
        onToggleCamera={session.toggleCamera}
        onToggleScreenShare={session.toggleScreenShare}
        onToggleRaiseHand={session.toggleRaiseHand}
        onSendChatMessage={session.sendChatMessage}
        onSendReaction={session.sendReaction}
        onSetLayoutMode={session.setLayoutMode}
        onSetPinnedPeer={session.setPinnedPeer}
        onMuteAll={session.muteAll}
        onToggleRoomLock={session.toggleRoomLock}
        onLeave={session.leave}
        onEndMeeting={session.endMeeting}
        onClearError={session.clearError}
      />
    );
  }

  return (
    <LobbyScreen
      media={media}
      isJoining={session.isJoining}
      sessionError={session.state.error}
      onCreateMeeting={session.createMeeting}
      onJoinMeeting={session.joinMeeting}
      onClearError={session.clearError}
    />
  );
};

export default App;
