import type { ComponentProps } from "react";
import ModelPickerOrderEditor from "./ModelPickerOrderEditor";
import AutoSpeedSetting from "./AutoSpeedSetting";
import FastRowsSetting from "./FastRowsSetting";

type Props = ComponentProps<typeof ModelPickerOrderEditor> & {
  showOrderEditor: boolean;
  onSaved: () => void;
};

/** Keep conditional picker ordering and always-visible Fast rows as sibling panels. */
export default function ModelCatalogSettingsPanels({ showOrderEditor, onSaved, ...picker }: Props) {
  return <>
    {showOrderEditor && <ModelPickerOrderEditor key={picker.apiBase} {...picker} />}
    {picker.active && <AutoSpeedSetting key={`speed:${picker.apiBase}`} apiBase={picker.apiBase} onSaved={onSaved} />}
    <FastRowsSetting apiBase={picker.apiBase} onSaved={onSaved} />
  </>;
}
