import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach } from 'vitest'

const fixtureDir = realpathSync(mkdtempSync(join(tmpdir(), 'studio-vitest-')))
const keys = ['AGENT_STUDIO_HOME', 'AGENT_STUDIO_SKILL_HOME', 'AGENT_STUDIO_DB'] as const
const inherited = new Map(keys.map((key) => [key, process.env[key]]))
const isolatedHome = join(fixtureDir, 'home')
const isolatedSkills = join(fixtureDir, 'skills')

// Test-specific overrides are still available in beforeAll/beforeEach or in the test itself.
process.env.AGENT_STUDIO_HOME = isolatedHome
process.env.AGENT_STUDIO_SKILL_HOME = isolatedSkills
delete process.env.AGENT_STUDIO_DB

beforeEach(() => {
  process.env.AGENT_STUDIO_HOME ||= isolatedHome
  process.env.AGENT_STUDIO_SKILL_HOME ||= isolatedSkills
})

afterAll(() => {
  // This setup hook is registered before the file's hooks, so its teardown runs last.
  rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 3 })
  for (const [key, value] of inherited) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})
