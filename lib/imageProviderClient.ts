/**
 * Choix du moteur de génération d'image côté navigateur, mémorisé onglet par onglet.
 * L'onglet affiché fixe le moteur « courant » (et la qualité ChatGPT) ; l'intercepteur fetch
 * de app/studio/layout.tsx les envoie en en-têtes sur chaque appel /api/studio/* et
 * remonte le coût réel renvoyé par le serveur (en-tête x-image-cost).
 */
export type ImageProvider = 'gemini' | 'openai'
export type OpenAIQuality = 'auto' | 'low' | 'medium' | 'high' | 'xhigh'

/** Modèle Gemini, pour les onglets qui laissent le choix (GEMINI_CHOICE_TABS) ; ailleurs toujours 'pro'. */
export type GeminiModel = 'pro' | 'nb3'
/** Les trois moteurs possibles : ChatGPT, Nano Banana 3, Gemini Pro. */
export type ImageEngine = 'openai' | 'nb3' | 'pro'
export const ENGINE_LABELS: Record<ImageEngine, { name: string; model: string }> = {
  openai: { name: 'ChatGPT',     model: 'GPT Image 2.5 Sunburst' },
  nb3:    { name: 'Gemini 3',    model: 'Nano Banana 3' },
  pro:    { name: 'Gemini Pro',  model: 'Nano Banana Pro' },
}
export const GEMINI_CHOICE_TABS = new Set(['loreal'])
export const engineOf = (p: ImageProvider, g: GeminiModel): ImageEngine => (p === 'openai' ? 'openai' : g)

export const PROVIDER_LABELS: Record<ImageProvider, { name: string; model: string }> = {
  gemini: { name: 'Gemini', model: 'Nano Banana Pro · gemini-3-pro-image-preview' },
  openai: { name: 'ChatGPT', model: 'GPT Image 2.5 Sunburst' },
}

export const OPENAI_QUALITIES: { id: OpenAIQuality; label: string; hint: string }[] = [
  { id: 'auto',   label: 'Auto',   hint: '1K → medium, 2K/4K → high' },
  { id: 'low',    label: 'Low',    hint: 'brouillon, très bon marché' },
  { id: 'medium', label: 'Medium', hint: '≈ 4× moins cher que high' },
  { id: 'high',   label: 'High',   hint: 'qualité finale' },
  { id: 'xhigh',  label: 'X-High', hint: '≈ 2× le prix de high' },
]

/* ----------- État courant (onglet affiché) ----------- */
let current: { tab: string; provider: ImageProvider; quality: OpenAIQuality; gemini: GeminiModel } = { tab: '', provider: 'gemini', quality: 'auto', gemini: 'pro' }
export const getCurrentTab = () => current.tab
export const getCurrentProvider = () => current.provider
export const getCurrentQuality = () => current.quality
export const getCurrentEngine = (): ImageEngine => engineOf(current.provider, current.gemini)
const currentListeners = new Set<() => void>()
export const setCurrent = (tab: string, provider: ImageProvider, quality: OpenAIQuality, gemini: GeminiModel = 'pro') => {
  const before = getCurrentEngine()
  current = { tab, provider, quality, gemini }
  if (before !== getCurrentEngine()) currentListeners.forEach(l => l())
}
/** Pour useSyncExternalStore : un onglet peut réagir au moteur choisi dans le bandeau. */
export function subscribeCurrentEngine(l: () => void) { currentListeners.add(l); return () => { currentListeners.delete(l) } }

/* ----------- Préférences par onglet ----------- */
const read = (k: string) => { try { return localStorage.getItem(k) } catch { return null } }
const write = (k: string, v: string) => { try { localStorage.setItem(k, v) } catch { /* stockage indisponible */ } }

export const loadTabProvider = (tab: string): ImageProvider => read(`image-provider:${tab}`) === 'openai' ? 'openai' : 'gemini'
export const saveTabProvider = (tab: string, p: ImageProvider) => write(`image-provider:${tab}`, p)
export const loadTabQuality = (tab: string): OpenAIQuality => (OPENAI_QUALITIES.find(q => q.id === read(`openai-quality:${tab}`))?.id ?? 'auto')
export const saveTabQuality = (tab: string, q: OpenAIQuality) => write(`openai-quality:${tab}`, q)

export const loadTabGemini = (tab: string): GeminiModel => (GEMINI_CHOICE_TABS.has(tab) && read(`gemini-model:${tab}`) === 'nb3' ? 'nb3' : 'pro')
export const saveTabGemini = (tab: string, g: GeminiModel) => write(`gemini-model:${tab}`, g)

/* ----------- Coûts réels, par onglet et par moteur (session) ----------- */
export type CostStats = { last?: { usd: number; engine: ImageEngine; calls: number }; total: Record<ImageEngine, { usd: number; requests: number }> }
const costs = new Map<string, CostStats>()
const listeners = new Set<() => void>()
const empty = (): CostStats => ({ total: { openai: { usd: 0, requests: 0 }, nb3: { usd: 0, requests: 0 }, pro: { usd: 0, requests: 0 } } })

/** tab et engine = ceux du lancement (le choix a pu changer pendant la génération). */
export function recordCost(usd: number, calls: number, tab: string, engine: ImageEngine) {
  if (!tab || !Number.isFinite(usd)) return
  const prev = costs.get(tab) ?? empty()
  const t = prev.total[engine]
  costs.set(tab, {
    last: { usd, engine, calls },
    total: { ...prev.total, [engine]: { usd: t.usd + usd, requests: t.requests + 1 } },
  })
  listeners.forEach(l => l())
}
export const getCosts = (tab: string): CostStats => costs.get(tab) ?? EMPTY
const EMPTY = empty()
export function subscribeCosts(l: () => void) { listeners.add(l); return () => { listeners.delete(l) } }
export function resetCosts(tab: string) { costs.delete(tab); listeners.forEach(l => l()) }
