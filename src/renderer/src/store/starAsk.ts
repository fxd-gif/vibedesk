// Einmal im Leben einer Installation leise um einen GitHub-Stern bitten – erst nach 10 fertigen Claude-Runden, und nur in einem ruhigen Moment (Takt in hintStore.ts).
import { t } from '../../../shared/i18n'
import { api } from '../api'
import { markAsk } from './askGate'
import { inform, retract } from './notifyStore'
import { useSettings } from './settingsStore'
import { STAR_AFTER_DONE, starAskDue } from '../../../shared/starAsk'

const REPO = 'https://github.com/fxd-gif/vibedesk'
const KEY = 'star-ask'

/** Eine Claude-Runde ist fertig geworden – nur zählen, gezeigt wird im Takt der Tipps */
export function noteDone(): void {
  const st = useSettings.getState()
  const s = st.s
  // nach der Bitte und ab der zehnten Runde wird nicht mehr gezählt – kein Schreiben bei jeder Runde
  if (!s || s.starAsked || (s.doneCount ?? 0) >= STAR_AFTER_DONE) return
  st.set({ doneCount: (s.doneCount ?? 0) + 1 })
}

/** Stern-Bitte zeigen und als gesehen merken. Ob der Moment passt, prüft vorher shouldAskStar. true = Karte ist da. */
export function askStar(): boolean {
  const st = useSettings.getState()
  const s = st.s
  if (!s || !starAskDue(s.doneCount ?? 0, !!s.starAsked)) return false
  st.set({ starAsked: true })
  markAsk()
  inform(
    t('Gefällt dir VibeDesk?'),
    t('VibeDesk ist kostenlos und wird von einer Person gebaut. Ein Stern auf GitHub hilft anderen, es zu finden. Diese Frage kommt nur dieses eine Mal.'),
    [
      {
        label: t('★ Stern geben'),
        primary: true,
        run: () => {
          api.openExternal(REPO)
          retract(KEY)
        }
      },
      { label: t('Nein danke'), run: () => retract(KEY) }
    ],
    KEY,
    true
  )
  return true
}
