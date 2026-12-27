/**
 * Renders a REAL component of the Market in a jsdom built by hand. Its files are compiled here one by one because some read
 * import.meta.env (Vite), which Jest's CommonJS cannot; `replace` swaps only the modules (a file under src, or a package) that
 * talk to the node, to the session or to the router.
 * The intervals are captured, so a test fires them itself.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import ts from 'typescript'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { JSDOM } = require('jsdom')
const SRC = join(__dirname, '../../src')

export interface Screen {
  win: Window & typeof globalThis
  timers: Array<{ fn: () => void; ms: number }>
  load: (file: string) => Record<string, unknown>
  act: (fn: () => Promise<void> | void) => Promise<void>
  render: (component: unknown, props: Record<string, unknown>) => Promise<void>
  unmount: () => Promise<void>
  text: () => string
  button: (label: string) => HTMLButtonElement | undefined
}

export function openScreen(replace: Record<string, Record<string, unknown>>): Screen {
  const loaded = new Map<string, { exports: Record<string, unknown> }>(Object.entries(replace).map(([file, exports]) => [join(SRC, file), { exports }]))
  const loadFile = (file: string): Record<string, unknown> => {
    const known = loaded.get(file)
    if (known) return known.exports
    const module = { exports: {} as Record<string, unknown> }
    loaded.set(file, module)
    const source = readFileSync(file, 'utf8').replace(/import\.meta\.env/g, '({} as Record<string, string | undefined>)')
    const code = ts.transpileModule(source, { fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText
    const from = (id: string): unknown => {
      if (!/^(\.|@\/)/.test(id)) return replace[id] ?? require(id) // eslint-disable-line @typescript-eslint/no-require-imports
      const base = id.startsWith('@/') ? join(SRC, id.slice(2)) : join(dirname(file), id)
      const path = [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), base].find((p) => /\.tsx?$/.test(p) && existsSync(p))
      if (!path) throw new Error(`not found: ${id} from ${file}`)
      return path.startsWith(SRC) ? loadFile(path) : require(path) // eslint-disable-line @typescript-eslint/no-require-imports
    }
    new Function('require', 'module', 'exports', code)(from, module, module.exports)
    return module.exports
  }
  const win = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true }).window as Window & typeof globalThis
  const g = globalThis as unknown as Record<string, unknown>
  for (const k of ['document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLFormElement', 'Element', 'Node', 'Event', 'MouseEvent', 'CustomEvent', 'MutationObserver', 'getComputedStyle', 'localStorage', 'sessionStorage', 'location']) {
    Object.defineProperty(g, k, { value: (win as unknown as Record<string, unknown>)[k], configurable: true, writable: true })
  }
  g.window = win
  g.IS_REACT_ACT_ENVIRONMENT = true
  win.HTMLElement.prototype.scrollIntoView = () => undefined
  win.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof win.matchMedia
  g.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } // eslint-disable-line @typescript-eslint/no-empty-function
  const timers: Screen['timers'] = []
  win.setInterval = ((fn: () => void, ms: number) => { timers.push({ fn, ms }); return timers.length }) as unknown as typeof win.setInterval
  /* eslint-disable @typescript-eslint/no-require-imports */
  const React = require('react') as typeof import('react')
  const { createRoot } = require('react-dom/client') as typeof import('react-dom/client')
  const act = (React as unknown as { act: Screen['act'] }).act
  /* eslint-enable @typescript-eslint/no-require-imports */
  let root: ReturnType<typeof createRoot> | null = null
  return {
    win, timers, load: (file) => loadFile(join(SRC, file)), act,
    render: async (component, props) => {
      root ??= createRoot(win.document.body.appendChild(win.document.createElement('div')))
      await act(async () => { root!.render(React.createElement(component as React.ComponentType<Record<string, unknown>>, props)) })
    },
    unmount: async () => { await act(async () => { root?.unmount() }); root = null; win.document.body.innerHTML = ''; timers.length = 0 },
    text: () => win.document.body.textContent ?? '',
    button: (label) => [...win.document.querySelectorAll('button')].find((b) => b.textContent === label),
  }
}

export interface Late<T> { promise: Promise<T>; answer: (v: T) => void; fail: (e?: unknown) => void }
/** An answer that arrives when the test says so. */
export function late<T>(): Late<T> {
  let answer!: (v: T) => void
  let fail!: (e?: unknown) => void
  const promise = new Promise<T>((ok, no) => { answer = ok; fail = (e) => no(e ?? new Error('unreachable')) })
  return { promise, answer, fail }
}
