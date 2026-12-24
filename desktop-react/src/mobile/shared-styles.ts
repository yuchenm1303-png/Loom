// The desktop sheets a phone can use, in renderer-styles.ts's order: the scale, the shared transcript and the marks.
// The rest dress the desktop's shell, composer and settings, which the phone never draws. Leaving them out keeps their
// rules off the phone's own elements and a third of the desktop's cascade out of its start.
// scripts/tests/mobile-styles.test.mjs fails if a sheet left out could match something here.
import "../motion-tokens.css";
import "../styles.css";
import "../shell-fix.css";
import "../components/inline-thinking.css";
import "../typography-scale.css";
import "../components/settings-icon-alignment.css";
import "../components/semantic-colors.css";
import "../components/renderer-crispness.css";
import "../theme.css";
import "../components/generation-motion.css";
import "../components/conversation-home.css";
import "../components/icon-motion.css";
import "../components/panel-language.css";
import "../motion/press.css";
import "../components/send-flight.css";
