// Eigene Szenenbilder, die sich nicht laden ließen (Datei gelöscht oder kaputt) – dort zeigt VibeDesk den Zeichenregen.
import { create } from 'zustand'

export const useBrokenImages = create<{ urls: string[] }>(() => ({ urls: [] }))

export const markBrokenImage = (url: string): void => useBrokenImages.setState((s) => (s.urls.includes(url) ? s : { urls: [...s.urls, url] }))
