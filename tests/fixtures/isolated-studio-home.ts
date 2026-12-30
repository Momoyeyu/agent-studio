import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach } from 'vitest'

const fixtureDir = realpathSync(mkdtempSync(join(tmpdir(), 'studio-vitest-')))
const keys = ['AGENT_STUDIO_HOME', 'AGENT_STUDIO_SKILL_HOME', 'AGENT_STUDIO_DB', 'ZDOTDIR'] as const
const inherited = new Map(keys.map((key) => [key, process.env[key]]))
const isolatedHome = join(fixtureDir, 'home')
const isolatedSkills = join(fixtureDir, 'skills')

process.env.AGENT_STUDIO_HOME = isolatedHome
process.env.AGENT_STUDIO_SKILL_HOME = isolatedSkills
if (process.env.PROBE_REAL_CLIS !== '1') process.env.ZDOTDIR = fixtureDir
delete process.env.AGENT_STUDIO_DB

beforeEach(() => {
  process.env.AGENT_STUDIO_HOME ||= isolatedHome
  process.env.AGENT_STUDIO_SKILL_HOME ||= isolatedSkills
})

afterAll(() => {
  rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 3 })
  for (const [key, value] of inherited) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})
