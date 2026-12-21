import { randomUUID } from 'node:crypto'
import type { StatementSync } from 'node:sqlite'
import type { CreateProjectInput, Project, UpdateProjectInput } from '../shared/types.ts'

interface ProjectStatements {
  prepare(sql: string): StatementSync
}

export const insertProject = (db: ProjectStatements, input: CreateProjectInput): Project => {
  const now = Date.now()
  const directories = input.directories ?? (input.root_dir ? [input.root_dir] : [])
  const project: Project = {
    id: randomUUID(),
    name: input.name.trim(),
    directories,
    root_dir: directories[0] ?? '',
    emoji: input.emoji ?? null,
    created_at: now,
    updated_at: now,
  }
  db.prepare(
    'INSERT INTO projects (id, name, root_dir, directories, emoji, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(
    project.id,
    project.name,
    project.root_dir,
    JSON.stringify(directories),
    project.emoji,
    now,
    now
  )
  return project
}

export const updateProjectRecord = (
  db: ProjectStatements,
  current: Project,
  input: UpdateProjectInput
): Project => {
  const directories = input.directories ?? current.directories
  const project = {
    ...current,
    name: input.name?.trim() ?? current.name,
    directories,
    root_dir: directories[0] ?? '',
    emoji: input.emoji === undefined ? current.emoji : input.emoji,
    updated_at: Date.now(),
  }
  db.prepare(
    'UPDATE projects SET name = ?, root_dir = ?, directories = ?, emoji = ?, updated_at = ? WHERE id = ?'
  ).run(
    project.name,
    project.root_dir,
    JSON.stringify(directories),
    project.emoji,
    project.updated_at,
    project.id
  )
  return project
}
