// Contrato painel <-> worker do plugin. src/panel.tsx e src/worker.ts leem este arquivo.
// Tudo é por bot: o painel sempre diz de qual bot (botId = id do bot no Orca) está falando.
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
  configured: boolean // já tem config salva (senão, mostra os padrões)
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
    /** Bots do Orca (`orca bot list`). */
    'http.bots': { output: { bots: OrcaBot[]; error: string | null } }
    /** O bot selecionado na barra lateral do Orca, se der para saber. */
    'http.focusedBot': { output: FocusedBot }
    'http.getBot': { input: { botId: string; name: string }; output: BotView }
    'http.saveConfig': { input: { botId: string; name: string; config: PanelBotConfig }; output: BotView }
    'http.setEnabled': { input: { botId: string; name: string; enabled: boolean }; output: BotView }
    /** Gera um link secreto. O link só volta aqui, uma vez; o worker guarda só o hash. */
    'http.addPerson': { input: { botId: string; name: string; personName: string }; output: { view: BotView; link: string } }
    'http.revokePerson': { input: { botId: string; name: string; userId: string }; output: BotView }
    /** '' apaga a chave. A chave fica nos secrets do plugin, nunca no disco do bridge. */
    'http.setAudioKey': { input: { botId: string; name: string; key: string }; output: BotView }
  }
  interface PluginPanelEvents {
    /** Algo mudou no bridge deste bot (outro painel, início/parada). */
    'http.changed': { botId: string }
  }
}
