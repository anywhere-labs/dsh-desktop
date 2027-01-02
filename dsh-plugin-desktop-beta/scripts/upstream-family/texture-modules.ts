import { fileURLToPath } from 'node:url'

const upstream = (file: string) => fileURLToPath(new URL(`../../../deepseek-harness/apps/${file}`, import.meta.url))
export const textureModules = {
  '#desktop-textures/main': upstream('desktop/src/shared-texture/main.ts'),
  '#desktop-textures/preload': upstream('desktop/src/shared-texture/preload.ts'),
  '#desktop-textures/host': upstream('desktop-host/src/shared-texture.ts'),
}
