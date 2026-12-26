import { createRoot } from "react-dom/client";
import { BootErrorBoundary } from "../components/BootErrorBoundary";
import { I18nProvider, bootstrapDocumentLanguage } from "../i18n";
import { bootstrapTheme } from "../theme";
import { HotPage } from "./HotPage";
import { PageNotice } from "./PageNotice";
import { UpdateCard } from "./UpdateCard";
import { loadMarkdownPlugins } from "../components/markdownPlugins";
import { buildOnlyAhead } from "../components/progressiveTurns";
import "./shared-styles";
import "./mobile.css";
import { MobileApp } from "./MobileApp";
import { installHaptics } from "./haptics";
import { installKeyboard } from "./keyboard";
import { installMobileBridge } from "./mobileBridge";
import { installTouchPress } from "./motion";
import { installStillness, stillIn, whenStill } from "./still";

installMobileBridge();
// What goes wrong in the page is kept on the phone, so that "复制诊断信息" can tell it.
const note = (message: string) => { if (!/ResizeObserver loop/.test(message)) window.LoomShell?.recordError?.(message.slice(0, 500)); };
window.addEventListener("error", (event) => note(`${event.message} @ ${event.filename.split("/").pop()}:${event.lineno}`));
window.addEventListener("unhandledrejection", (event) => { if (!/^HOST_/.test(String(event.reason?.code))) note(String(event.reason?.stack || event.reason)); });
installTouchPress();
installHaptics();
installKeyboard();
installStillness();
buildOnlyAhead(6, stillIn);
// The code highlighter learns its languages once; better now, while nothing moves, than inside the first conversation.
whenStill(() => void loadMarkdownPlugins(), 1500);
// The shared transcript takes its language from here; the phone's own screens are Chinese.
try { if (!window.localStorage.getItem("loom.settings.language")) window.localStorage.setItem("loom.settings.language", "zh-CN"); } catch {}
bootstrapDocumentLanguage();
window.LoomShell?.setLightBars?.(bootstrapTheme() === "light");

createRoot(document.getElementById("root")!).render(
  <BootErrorBoundary>
    <I18nProvider>
      <MobileApp />
      <HotPage />
      <PageNotice />
      <UpdateCard />
    </I18nProvider>
  </BootErrorBoundary>,
);
