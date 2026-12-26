import { createRoot } from "react-dom/client";
import { BootErrorBoundary } from "../components/BootErrorBoundary";
import { I18nProvider, bootstrapDocumentLanguage } from "../i18n";
import { bootstrapTheme } from "../theme";
import { rehypeHighlightOnce } from "../components/markdownHighlight";
import { buildOnlyAhead } from "../components/progressiveTurns";
import "./shared-styles";
import "./mobile.css";
import { MobileApp } from "./MobileApp";
import { installHaptics } from "./haptics";
import { installKeyboard } from "./keyboard";
import { installMobileBridge } from "./mobileBridge";
import { installTouchPress } from "./motion";
import { installRubberBand } from "./rubberBand";
import { installSwipeLog } from "./swipeLog";
import { installStillness, stillIn, whenStill } from "./still";

installMobileBridge();
installTouchPress();
installHaptics();
installKeyboard();
installStillness();
installRubberBand();
installSwipeLog();
buildOnlyAhead(6, stillIn);
// The code highlighter learns its languages once; better now, while nothing moves, than inside the first conversation.
whenStill(rehypeHighlightOnce, 1500);
// The shared transcript takes its language from here; the phone's own screens are Chinese.
try { if (!window.localStorage.getItem("loom.settings.language")) window.localStorage.setItem("loom.settings.language", "zh-CN"); } catch {}
bootstrapDocumentLanguage();
bootstrapTheme();

createRoot(document.getElementById("root")!).render(
  <BootErrorBoundary>
    <I18nProvider>
      <MobileApp />
    </I18nProvider>
  </BootErrorBoundary>,
);
