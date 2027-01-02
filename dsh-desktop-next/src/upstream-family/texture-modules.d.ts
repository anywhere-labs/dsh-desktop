/** The surfaces Desktop consumes from the pinned upstream implementations bundled by tsdown. */
declare module '#desktop-textures/main' {
  import type { ChildProcess } from 'node:child_process'
  import type { BrowserWindow } from 'electron'
  export interface DesktopSharedTextures {
    channel: { attach(child: ChildProcess, host: { fail(error: Error): void; stopping(): boolean }): (message: unknown) => boolean }
    reset(options?: { gpuProcessGone: boolean }): Promise<void>
    dispose(): Promise<void>
    rendererImported(id: number, result: unknown): void
    rendererReleased(id: number): void
  }
  export function createDesktopSharedTextures(root: string, window: () => BrowserWindow | undefined): DesktopSharedTextures
}

declare module '#desktop-textures/preload' {
  import type { IpcRenderer } from 'electron'
  import type { SharedTextureClientExport } from '@deepseek-ai/dsh-shared-texture/types'
  export function createSharedTextureClientExport(ipc: IpcRenderer): SharedTextureClientExport
}

declare module '#desktop-textures/host' {
  import type { Context } from '@deepseek-ai/cordis'
  export const name: string
  export function apply(ctx: Context): void
}
