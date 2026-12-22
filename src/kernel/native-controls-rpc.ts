import { buildNativeCatalog } from './native-catalog.ts'
import { dispatchNativeCommand, nativeCommandError } from './native-command.ts'
import { isCallerStillAllowed } from './native-guards.ts'
import { type RpcHandler, resolveTaskScope, targetOf } from './rpc-helpers.ts'

export const nativeControlRoutes: Record<string, RpcHandler> = {
  // Reading capabilities is allowed on yourself; a live observation types into the PTY, so it is
  // limited to descendants like a command.
  'node.nativeCommands': async (ctx, body, { service }) => {
    const callerId = ctx.node?.id ?? null
    const node = service.resolveNode(resolveTaskScope(ctx, body), targetOf(body), callerId)
    const observe = body.observe === true
    try {
      service.assertInteractionTargetAccess(callerId, node, 'send keys to', { allowSelf: !observe })
    } catch (error) {
      throw nativeCommandError('permission', error instanceof Error ? error.message : String(error))
    }
    // `--refresh` may await before the palette probe: scope is rechecked right before typing.
    const isAuthorized = () => isCallerStillAllowed(service, node.id, callerId)
    return buildNativeCatalog(service, node, {
      refresh: body.refresh === true,
      observe,
      isAuthorized,
    })
  },
  'node.nativeCommand': (ctx, body, { service }) =>
    dispatchNativeCommand(
      service,
      {
        task_id: resolveTaskScope(ctx, body),
        target: targetOf(body),
        line: typeof body.line === 'string' ? body.line : '',
        allow_persistent: body.allow_persistent === true,
      },
      ctx.node?.id ?? null
    ),
}
