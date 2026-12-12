import { Fragment, useId } from "react";
import { XIcon } from "@/components/icons";
import form from "@/components/Form.module.css";
import styles from "./Agents.module.css";

/** What a part of the agents page is about, in a dialog that its Help button opens with `dialogRef`. */
export default function HelpDialog({
  dialogRef,
  title,
  children,
}: {
  dialogRef: React.RefObject<HTMLDialogElement | null>;
  title: string;
  children: React.ReactNode;
}) {
  const titleId = useId();
  return (
    <dialog
      ref={dialogRef}
      className={styles.helpDialog}
      aria-labelledby={titleId}
      // A click beside it closes it: the dialog itself is only hit on its backdrop
      onClick={(e) => e.target === e.currentTarget && e.currentTarget.close()}
    >
      <div className={styles.helpBody}>
        <div className={styles.helpHeader}>
          <h3 id={titleId}>{title}</h3>
          <button
            type="button"
            className={`${form.button} ${form.quiet} ${form.icon}`}
            onClick={() => dialogRef.current?.close()}
            aria-label="Close"
          >
            <XIcon />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}

/** Terms with what each means. */
export function HelpList({ items }: { items: { term: string; text: string }[] }) {
  return (
    <dl className={styles.helpList}>
      {items.map(({ term, text }) => (
        <Fragment key={term}>
          <dt>{term}</dt>
          <dd>{text}</dd>
        </Fragment>
      ))}
    </dl>
  );
}
