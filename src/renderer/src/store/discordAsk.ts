// Einmal fragen, ob Freunde auf Discord sehen dürfen, dass man vibecodet – nur wenn Discord wirklich läuft.
import { t } from '../../../shared/i18n'
import { api } from '../api'
import { markAsk } from './askGate'
import { inform } from './notifyStore'
import { useSettings } from './settingsStore'
import { DISCORD_ASK, discordAskBlocked, discordAskPatch } from './hintRules'

/** Läuft Discord, Frage zeigen und als gesehen merken. true = Karte ist da. */
export async function askDiscord(): Promise<boolean> {
  const running = await api.discord.running().catch(() => false)
  const s = useSettings.getState().s
  // Einstellungen können sich während der Prüfung geändert haben – dieselben Ausschlussgründe wie die Regel
  if (!running || !s || discordAskBlocked(s)) return false
  useSettings.getState().set({ hintsSeen: [...(s.hintsSeen ?? []), DISCORD_ASK] })
  markAsk()
  inform(
    t('Auf Discord zeigen, dass du vibecodest?'),
    t('Freunde sehen „Vibecodet an einem geheimen Projekt“ und einen Knopf zu VibeDesk. Abschalten geht jederzeit im Discord-Fenster.'),
    [
      {
        label: t('Ja, zeigen'),
        primary: true,
        run: () => {
          const cur = useSettings.getState().s
          if (cur) useSettings.getState().set(discordAskPatch(cur))
        }
      },
      { label: t('Nein danke'), run: () => {} }
    ],
    DISCORD_ASK,
    // die Frage kommt nur einmal – sie darf nicht nach 10 s unbemerkt verschwinden
    true
  )
  return true
}

// für die E2E-Prüfung der Karte (wie __vdTermText)
;(window as unknown as { __vdDiscordAsk?: typeof askDiscord }).__vdDiscordAsk = askDiscord
