import type { ComponentProps } from "react";
import { ReplyLabelSetting } from "../components/route-board/ReplyLabelSetting";
import Combos from "./Combos";

type Props = ComponentProps<typeof Combos> & { targetKey?: string };

/** The reply label switch is hub-wide, so it sits beside the combo workspace rather than inside it. */
export default function CombosTab({ targetKey, ...props }: Props) {
  return (
    <>
      {props.active !== false && <ReplyLabelSetting apiBase={props.apiBase} targetKey={targetKey} />}
      <Combos {...props} />
    </>
  );
}
