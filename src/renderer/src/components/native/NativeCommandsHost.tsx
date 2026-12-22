import type { AgentNode, CommandPreset } from '../../../../shared/types.ts'
import type { WorkspaceDialogsState } from '../../hooks/useWorkspaceDialogs.ts'
import { NativeCommandsDialog } from './NativeCommandsDialog.tsx'

/** Opens the native-command panel for the live node; settings and terminal replace the panel. */
export const NativeCommandsHost = ({
  presets,
  allNodes,
  dialogs,
  onOpenTerminal,
}: {
  presets: CommandPreset[]
  allNodes: AgentNode[]
  dialogs: WorkspaceDialogsState
  onOpenTerminal: (node: AgentNode) => void
}) => {
  const { nativeNode, setNativeNode, setNodeSettingsNode } = dialogs
  const node = nativeNode ? (allNodes.find(({ id }) => id === nativeNode.id) ?? nativeNode) : null
  if (!node) return null
  return (
    <NativeCommandsDialog
      key={node.id}
      node={node}
      presets={presets}
      onClose={() => setNativeNode(null)}
      onOpenSettings={(target) => {
        setNativeNode(null)
        setNodeSettingsNode(target)
      }}
      onOpenTerminal={(target) => {
        setNativeNode(null)
        onOpenTerminal(target)
      }}
    />
  )
}
