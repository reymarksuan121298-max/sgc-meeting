import React from 'react';
import type { ReactionEvent } from '../types/meeting';

export interface ReactionsOverlayProps {
  reactions: ReactionEvent[];
}

export const ReactionsOverlay: React.FC<ReactionsOverlayProps> = ({
  reactions,
}) => {
  if (reactions.length === 0) {
    return null;
  }

  return (
    <div className="reactions-overlay" aria-live="polite">
      {reactions.map((reaction, index) => {
        const laneOffset = (index % 5) * 14 + 8;
        return (
          <div
            key={reaction.id}
            className="reaction-toast"
            style={{ left: `${laneOffset}%` }}
          >
            <span className="reaction-emoji">{reaction.emoji}</span>
            <span className="reaction-sender">{reaction.senderName}</span>
          </div>
        );
      })}
    </div>
  );
};
