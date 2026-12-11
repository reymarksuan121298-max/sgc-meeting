import React, { useEffect, useRef, useState } from 'react';
import type { ChatMessage } from '../types/meeting';
import { CloseIcon, SendIcon } from './Icons';

export interface ChatDrawerProps {
  messages: ChatMessage[];
  selfId: string;
  onSendMessage: (content: string) => Promise<void>;
  onClose: () => void;
}

function formatMessageTime(iso: string): string {
  try {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) {
      return '';
    }
    return date.toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

export const ChatDrawer: React.FC<ChatDrawerProps> = ({
  messages,
  selfId,
  onSendMessage,
  onClose,
}) => {
  const [draft, setDraft] = useState('');
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed) {
      return;
    }
    setDraft('');
    await onSendMessage(trimmed);
  };

  return (
    <aside
      data-testid="chat-drawer"
      className="side-drawer"
      aria-label="Meeting chat"
    >
      <div className="drawer-header">
        <h2>In-Call Chat</h2>
        <button
          type="button"
          className="drawer-close-btn"
          onClick={onClose}
          aria-label="Close chat drawer"
        >
          <CloseIcon size={18} />
        </button>
      </div>

      <div data-testid="chat-messages" className="chat-messages-list">
        {messages.length === 0 ? (
          <p className="chat-empty-state">
            No messages yet. Say hello to everyone in the room.
          </p>
        ) : (
          messages.map((msg) => {
            const isSelf = msg.senderId === selfId;
            return (
              <div
                key={msg.id}
                data-testid="chat-message"
                className={`chat-message-item ${isSelf ? 'is-self' : ''}`}
              >
                <div className="chat-message-meta">
                  <span className="chat-sender">
                    {isSelf ? 'You' : msg.senderName}
                  </span>
                  <span className="chat-time">
                    {formatMessageTime(msg.createdAt)}
                  </span>
                </div>
                <div className="chat-bubble">{msg.content}</div>
              </div>
            );
          })
        )}
        <div ref={endRef} />
      </div>

      <form className="chat-input-form" onSubmit={(e) => void handleSubmit(e)}>
        <input
          type="text"
          data-testid="chat-input"
          placeholder="Type a message..."
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          maxLength={1000}
        />
        <button
          type="submit"
          data-testid="chat-send"
          className="chat-send-btn"
          disabled={draft.trim().length === 0}
          aria-label="Send message"
        >
          <SendIcon size={16} />
        </button>
      </form>
    </aside>
  );
};
