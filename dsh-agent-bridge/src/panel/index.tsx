/** Plugin detail configuration; the existing Node /client API stays available through the node export condition. */
import type { Context } from '@deepseek-ai/cordis'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { Panel } from './panel.js'
import { styles } from './official-styles.js'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { 'agent-bridge': 'title' | 'language' }
}
export const inject = ['slots', 'locale']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register('agent-bridge', { zh: { title: 'Agent Bridge', language: 'zh' }, en: { title: 'Agent Bridge', language: 'en' } }), 'agent bridge labels')
  ctx.effect(() => {
    const style = document.createElement('style'); style.textContent = styles; document.head.append(style)
    return () => style.remove()
  }, 'agent bridge panel styles')
  ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({ name: 'plugins.bundle.config',
    key: '@agents-anywhere/dsh-agent-bridge', locale: 'agent-bridge' }, Section))
  function Section({ t }: PropsLocale<'agent-bridge'>) {
    return <Panel language={t('language')} />
  }
}
