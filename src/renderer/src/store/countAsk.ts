// Einmal leise fragen, ob VibeDesk anonym mitzählen darf – höchstens zweimal, nie beim Start, nie ohne Antwortknöpfe,
// nie über einer anderen offenen Frage oder Karte, nie im Stream oder in einer Fokus-Runde (dann etwas später).
import { t } from '../../../shared/i18n'
import { busyNow, markAsk } from './askGate'
import { countAskStep } from './hintRules'
import { inform, retract, stayingOpen } from './notifyStore'
import { useSettings } from './settingsStore'

const ASK_AFTER_MS = 3 * 60_000
/** so oft schauen, ob der Moment inzwischen passt */
const RETRY_MS = 20_000
const KEY = 'count-me'

function tryAsk(): void {
  const st = useSettings.getState()
  const s = st.s
  if (!s) return
  const step = countAskStep({ settings: s, busy: busyNow(), staying: stayingOpen() })
  if (step === 'later') {
    setTimeout(tryAsk, RETRY_MS)
    return
  }
  if (step === 'never') return
  st.set({ countMeAsked: (s.countMeAsked ?? 0) + 1 })
  markAsk()
  const answer = (countMe: boolean) => () => {
    useSettings.getState().set({ countMe })
    retract(KEY)
  }
  inform(
    t('Darf VibeDesk anonym mitzählen?'),
    t('Dann sieht der Entwickler, wie viele VibeDesk gerade nutzen – das motiviert enorm. Geschickt wird nur eine zufällige Kennung, die jeden Tag neu verschlüsselt wird, und die Versionsnummer. Kein Name, keine Projekte, keine Pfade. Änderbar unter Einstellungen → Updates.'),
    [
      { label: t('Ja, gern'), primary: true, run: answer(true) },
      { label: t('Nein danke'), run: answer(false) }
    ],
    KEY,
    true
  )
}

export function wireCountAsk(): void {
  setTimeout(tryAsk, ASK_AFTER_MS)
}
