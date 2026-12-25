import { readFileSync } from 'fs'
import { join } from 'path'

const read = (path: string) => readFileSync(join(__dirname, '../src', path), 'utf8')

// A page that fails to download or to render must not take the menu with it (React unmounts the whole app otherwise).
describe('page boundary', () => {
  it('wraps the routed page inside the shell, so the navigation stays', () => {
    const layout = read('components/layout/Layout.tsx')
    expect(layout).toMatch(/<PageBoundary>\s*<Outlet [\s\S]*?<\/PageBoundary>\s*<\/main>/)
  })

  it('does not reload while the browser says it is offline', () => {
    expect(read('components/layout/PageBoundary.tsx')).toMatch(/navigator\.onLine === false\) this\.setState\(\{ stillOffline: true \}\)\s*else window\.location\.reload\(\)/)
  })
})
