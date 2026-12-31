import { Switch } from "./ui";
import { rowVisibilityLabel, type VisibilityRow } from "./model-visibility-rows";

export function ModelVisibilitySwitch({ row, on, disabled, onToggle }: {
  row: VisibilityRow;
  on: boolean;
  disabled: boolean;
  /** Receives the requested next state. */
  onToggle: (enable: boolean) => void;
}) {
  return <Switch on={on} disabled={disabled} label={rowVisibilityLabel(row)} onClick={() => onToggle(!on)} />;
}

