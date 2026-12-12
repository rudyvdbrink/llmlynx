import styles from "./Agents.module.css";
import form from "@/components/Form.module.css";

/**
 * A checkbox as a line: an icon, what it turns on, and at the end `detail`, or
 * `reason`, which says why it cannot be turned on. `help` shows on hover.
 */
export default function CheckRow({
  label,
  mono,
  icon,
  help,
  detail,
  reason,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  mono?: boolean;
  icon?: React.ReactNode;
  help?: string;
  detail?: string;
  reason?: string | null;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled: boolean;
}) {
  return (
    <label className={`${styles.checkRow} ${reason ? styles.checkRowOff : ""}`} title={help}>
      <input
        type="checkbox"
        className={form.checkbox}
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        // One that cannot be used can still be turned off
        disabled={disabled || (!!reason && !checked)}
      />
      {icon}
      <span className={`${styles.checkRowLabel} ${mono ? form.mono : ""}`}>{label}</span>
      {(reason || detail) && <span className={reason ? styles.checkRowReason : styles.checkRowDetail}>{reason || detail}</span>}
    </label>
  );
}
