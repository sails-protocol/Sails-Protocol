import { readFileSync } from 'fs'
import { join } from 'path'

// Plain flex-wrap breaks the row before its fields shrink: at normal text size Spanish took two rows at 1024 px.
it('the Market filter row wraps only under a container limit in rem (enlarged text), never always', () => {
  const src = readFileSync(join(__dirname, '../src/pages/Marketplace.tsx'), 'utf8')
  expect(src).toMatch(/<div className="@container">\s*<div className="hidden md:flex @max-xl:flex-wrap lg:@max-\[54rem\]:flex-wrap mt-4 gap-2 items-center">/)
})
