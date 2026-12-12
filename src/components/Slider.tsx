import form from "./Form.module.css";

type Props = Omit<React.ComponentProps<"input">, "type" | "className" | "style"> & { min: number; max: number; value: number };

/** A range input whose track is filled up to the value, which browsers do not all do themselves. */
export default function Slider(props: Props) {
  const { min, max, value } = props;
  const filled = max > min ? Math.min(1, Math.max(0, (value - min) / (max - min))) : 0;
  return <input {...props} type="range" className={form.range} style={{ "--filled": filled } as React.CSSProperties} />;
}
