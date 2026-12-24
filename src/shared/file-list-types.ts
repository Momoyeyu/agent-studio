export interface NodeFileListResult {
  files: string[]
  truncated: boolean
  source: 'git' | 'walk'
}
