export interface NodeFileListResult {
  files: string[]
  dirs: string[]
  truncated: boolean
  source: 'git' | 'walk'
}
