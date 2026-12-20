"use client";

import { memo } from "react";
import styles from "../Messages.module.css";
import chatStyles from "../Chat.module.css";
import composerStyles from "../Composer.module.css";
import timelineStyles from "../Timeline.module.css";
import MarkdownMessage from "./MarkdownMessage";
import FileCards from "./FileCards";
import Reply from "./Reply";
import CheckpointMarker, { FailureNote } from "./CheckpointMarker";
import { TypeIcon } from "./FileCards";
import { useAutoScroll } from "../hooks/useAutoScroll";
import type { ShownQueueItem } from "../hooks/useChat";
import { formatSize } from "@/lib/files";
import type { DisplayMessage, ReplyStatus } from "@/lib/types";

/**
 * A message that waits for the reply to end (see server/chat/runtime/queue.ts): a
 * user message with a quiet note below its text, and a quiet "Cancel send",
 * which puts it back in the composer. A message that could not be sent when
 * its turn came says why in place of the note.
 */
function QueuedMessage({
  item,
  skillCommands,
  onCancel,
}: {
  item: ShownQueueItem;
  skillCommands: string[];
  onCancel: (item: ShownQueueItem) => void;
}) {
  return (
    <div className={`${styles.messageRow} ${styles.user}`}>
      <div className={styles.bubble}>
        {!!item.content && <MarkdownMessage content={item.content} commands={skillCommands} />}
        {!!item.files?.length && (
          <div className={styles.queuedFiles}>
            {item.files.map((file) => (
              <span key={file.id} className={styles.queuedFile} title={file.name}>
                <TypeIcon name={file.name} className={composerStyles.attachedIcon} />
                <span className={composerStyles.attachedName}>{file.name}</span>
                <span className={composerStyles.attachedSize}>{formatSize(file.size)}</span>
              </span>
            ))}
          </div>
        )}
        <div className={`${styles.queuedNote} ${item.error ? styles.queuedError : ""}`}>
          <span role={item.error ? "alert" : undefined}>{item.error ?? "Reply cued"}</span>
          <button type="button" className={styles.queuedCancel} onClick={() => onCancel(item)}>
            Cancel send
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * The messages of the conversation, or, while one is being opened
 * (`opening`), a note that says so in their place, which only shows when
 * opening takes a moment.
 */
function MessageList({
  messages,
  queue,
  skillCommands,
  onCancelQueued,
  isStreaming,
  replyStatus,
  opening,
  onUndoCompact,
}: {
  messages: DisplayMessage[];
  queue: ShownQueueItem[]; // the messages that wait for the reply, after it
  skillCommands: string[]; // the slash commands of the user's skills, which show as chips in messages that are not stored yet
  onCancelQueued: (item: ShownQueueItem) => void;
  isStreaming: boolean;
  replyStatus: ReplyStatus | null;
  opening: boolean;
  onUndoCompact: () => void; // takes the user's last compaction back
}) {
  const endRef = useAutoScroll(messages, isStreaming);

  if (opening) {
    return (
      <section className={styles.messages} aria-label="Chat messages">
        <div className={`${styles.messageRow} ${styles.bot} ${timelineStyles.opening}`}>
          <div className={timelineStyles.thinking}>
            <div className={timelineStyles.thinkingStatus} role="status">
              <span className={chatStyles.spinner} aria-hidden="true" />
              Opening the chat…
            </div>
          </div>
        </div>
        <div ref={endRef} />
      </section>
    );
  }

  return (
    <section className={styles.messages} aria-live="polite" aria-label="Chat messages">
      {messages.map((msg, idx) => {
        // Not a message: where the user had the conversation summarised for the model, or why that failed
        if (msg.role === "system") {
          return (
            <div key={idx} className={`${styles.messageRow} ${styles.bot}`}>
              <div className={timelineStyles.thinking}>
                {msg.checkpoint ? (
                  <CheckpointMarker checkpoint={msg.checkpoint} onUndo={isStreaming ? undefined : onUndoCompact} />
                ) : (
                  <FailureNote message={msg.error ?? ""} />
                )}
              </div>
            </div>
          );
        }
        if (msg.role === "assistant") {
          // The reply that is still streaming
          const live = isStreaming && idx === messages.length - 1;
          return <Reply key={idx} msg={msg} live={live} status={live ? replyStatus : null} />;
        }
        return (
          <div key={idx} className={`${styles.messageRow} ${styles.user} ${msg.files?.length ? styles.withFiles : ""}`}>
            {!!msg.files?.length && <FileCards files={msg.files} />}
            {/* A message of only files has no bubble */}
            {(!!msg.content || !msg.files?.length) && (
              <div className={styles.bubble}>
                <MarkdownMessage content={msg.content} commands={msg.commands ?? skillCommands} />
              </div>
            )}
          </div>
        );
      })}
      {queue.map((item) => (
        <QueuedMessage key={item.id} item={item} skillCommands={skillCommands} onCancel={onCancelQueued} />
      ))}
      <div ref={endRef} />
    </section>
  );
}

export default memo(MessageList);
