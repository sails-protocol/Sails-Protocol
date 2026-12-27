import { readFileSync } from 'fs'
import { join } from 'path'

const src = (p: string) => readFileSync(join(__dirname, '../src', p), 'utf8')

describe('the Sails Agent title with enlarged text', () => {
  it('lets "Sails Agent" take two lines instead of running under its arrow', () => {
    expect(src('components/agent/AgentIntentionPanel.tsx')).toMatch(/<span className="md:shrink-0 [^"]*">Sails Agent<\/span>/)
  })
})
