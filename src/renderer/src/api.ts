import type { ReportsBridge } from './reports-types.ts'

const bridge = window.agentStudio as unknown as Window['agentStudio'] & Partial<ReportsBridge>

export const api = {
  ...bridge,
  listReports: async (taskId: string) => {
    if (!bridge.listReports) return { items: [], lastReadAt: null }
    return bridge.listReports(taskId)
  },
  deleteReport: async (reportId: string) => {
    await bridge.deleteReport?.(reportId)
  },
  markReportsRead: async (taskId: string) => {
    await bridge.markReportsRead?.(taskId)
  },
}
