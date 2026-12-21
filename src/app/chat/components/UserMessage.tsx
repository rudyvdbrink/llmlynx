import { memo } from "react";
import type { DisplayMessage } from "@/lib/types";
import styles from "../Messages.module.css";
import FileCards from "./FileCards";
import MarkdownMessage from "./MarkdownMessage";

/** The same bubble for a standalone message and a message inside a reply. */
function UserMessage({ content, files, commands }: Pick<DisplayMessage, "content" | "files" | "commands">) {
  return (
    <div className={`${styles.messageRow} ${styles.user} ${files?.length ? styles.withFiles : ""}`}>
      {!!files?.length && <FileCards files={files} />}
      {(!!content || !files?.length) && (
        <div className={styles.bubble}>
          <MarkdownMessage content={content} commands={commands} />
        </div>
      )}
    </div>
  );
}

export default memo(UserMessage);
