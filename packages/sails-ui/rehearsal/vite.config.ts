// `vite build --config rehearsal/vite.config.ts`: the release build with one module swapped. `npm run build` never reads this.
import path from 'node:path'
import { defineConfig } from 'vite'
import base from '../vite.config'

const ui = path.resolve(__dirname, '..')

export default defineConfig({
  ...base,
  root: ui,
  resolve: {
    alias: [
      { find: /^\.\/releaseProfile$/, replacement: path.resolve(__dirname, 'releaseProfile.ts') },
      ...Object.entries(base.resolve!.alias as Record<string, string>).map(([find, replacement]) => ({ find, replacement })),
    ],
  },
  build: { outDir: 'dist-rehearsal' },
})
