// Panel <-> worker contract for the plugin. src/panel.tsx and src/worker.ts both read this file.
// Everything is per bot: the panel always says which bot it means (botId = the bot's id in Orca).
export {}

export type OrcaBot = { id: string; name: string }

export type PanelBotConfig = {
  host: string
  port: number
  publicUrl: string
  displayName: string
  welcome: string
  timeoutSec: number
  limits: { maxMessageChars: number; messagesPerMinute: number; maxConversationsPerUser: number }
  conversations: { archiveAfterDays: number; autoTitle: boolean }
  audio: { enabled: boolean; maxSeconds: number; maxBytes: number; provider: 'openrouter' | 'openai'; model: string; endpoint: string }
  attachments: {
    images: { enabled: boolean; maxBytes: number; types: string[] }
    files: { enabled: boolean; maxBytes: number; types: string[] }
    maxPerMessage: number
  }
}

export type Person = { id: string; name: string; createdAt: string; revoked: boolean; revokedAt?: string }

export type BotView = {
  botId: string
  name: string
  configured: boolean // has a saved config (otherwise the defaults are shown)
  enabled: boolean
  status: 'stopped' | 'running' | 'error'
  error: string | null
  localUrl: string
  config: PanelBotConfig
  people: Person[]
  audioKeySet: boolean
  dataDir: string
}

export type FocusedBot = { kind: 'bot'; bot: OrcaBot } | { kind: 'none' } | { kind: 'unknown'; reason: string }

declare module 'orca' {
  interface PluginRequests {
    /** Orca bots (`orca bot list`). */
    'http.bots': { output: { bots: OrcaBot[]; error: string | null } }
    /** The bot selected in the Orca sidebar, if it can be detected. */
    'http.focusedBot': { output: FocusedBot }
    'http.getBot': { input: { botId: string; name: string }; output: BotView }
    'http.saveConfig': { input: { botId: string; name: string; config: PanelBotConfig }; output: BotView }
    'http.setEnabled': { input: { botId: string; name: string; enabled: boolean }; output: BotView }
    /** Generates a secret link. The link is returned only here, once; the worker stores only its hash. */
    'http.addPerson': { input: { botId: string; name: string; personName: string }; output: { view: BotView; link: string } }
    'http.revokePerson': { input: { botId: string; name: string; userId: string }; output: BotView }
    /** '' deletes the key. The key lives in the plugin secrets, never on the bridge's disk. */
    'http.setAudioKey': { input: { botId: string; name: string; key: string }; output: BotView }
  }
  interface PluginPanelEvents {
    /** Something changed in this bot's bridge (another panel, start/stop). */
    'http.changed': { botId: string }
  }
}
