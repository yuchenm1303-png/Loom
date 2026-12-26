// Everything the settings surface is made of, in one chunk that loads after the first paint (App.tsx).
import type { ComponentProps } from "react";
import { LanguageSettingsDock } from "./LanguageSettingsDock";
import { SettingsComputerLogExport } from "./SettingsComputerLogExport";
import { SettingsPage } from "./SettingsPage";

export function SettingsSurface(props: ComponentProps<typeof SettingsPage>) {
  return (
    <>
      <SettingsPage {...props} />
      <SettingsComputerLogExport />
      <LanguageSettingsDock />
    </>
  );
}
