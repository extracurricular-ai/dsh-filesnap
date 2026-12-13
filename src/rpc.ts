/** Independent authenticated UI transport; never dispatches chat commands or appends events. */
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import type { FilesnapRewind } from './service.ts'
import { redoResult, refusalResult, rewindResult } from './commands.ts'
import type { RewindResult } from './types.ts'
import { selectPoint } from './points.ts'
import { mountUiChannel } from './route.ts'
import type {} from './migrations.ts'
import type { UiReply } from './wire.ts'

const requestSchema = z.object({
  sessionId: z.string().min(1).max(200),
  point: z.string().min(1).max(300).optional(),
  token: z.string().uuid().optional(),
  child: z.string().min(1).max(200).optional(),
}).strict()

export async function uiRequest(
  ctx: Context, service: FilesnapRewind, endpoint: string, payload: unknown, signal: AbortSignal,
): Promise<UiReply> {
  const input = requestSchema.parse(payload)
  const agent = ctx.agents.get(SessionId(input.sessionId))
  if (agent === undefined) return { ok: false, error: 'Open this conversation before using FileSnap.' }
  const unwrap = <T>(result: RewindResult<T>): T => {
    if (!result.ok) throw new Error(refusalResult(result.refusal).text)
    return result.value
  }
  switch (endpoint) {
    case 'points': return { ok: true, points: unwrap(await service.points(agent, signal)) }
    case 'preview': {
      if (input.point === undefined) throw new Error('A rewind point is required.')
      return { ok: true, preview: unwrap(await service.preview(agent, input.point, signal)) }
    }
    case 'rewind': {
      if (input.point === undefined || input.token === undefined || input.child === undefined) throw new Error('Preview and confirmation are required.')
      const child = ctx.get('sessions')?.get(SessionId(input.child))
      // DSH 0.3 records `parentSession` only for an `origin: "side"` fork, so an
      // ordinary fork — the one this dialog creates — carries no parent at all and
      // requiring one refused every rewind. The inherited-prefix check below still
      // proves the lineage, so a missing parent is accepted while a recorded,
      // different parent is not; each refusal now names the condition that failed.
      if (child === undefined) {
        throw new Error('The destination fork is not open in this window. Reopen it and preview the rewind again.')
      }
      if (child.header.cwd !== agent.session.header.cwd) {
        throw new Error('The destination must be a live fork of this conversation in the same workspace.')
      }
      if (child.header.parentSession !== undefined && child.header.parentSession !== agent.session.id) {
        throw new Error('The destination must be a live fork of this conversation in the same workspace.')
      }
      const point = selectPoint(unwrap(await service.points(agent, signal)), input.point)
      const inherited = child.snapshotEvents().slice(0, child.inheritedEventCount)
      const lastTurn = inherited.findLast(event => event.type === 'turn/start')
      if (point === undefined || lastTurn?.type !== 'turn/start' || lastTurn.data.turn !== point.turn - 1
        || child.snapshotEvents().slice(child.inheritedEventCount).some(event => event.type === 'turn/start')) {
        throw new Error('The destination branch no longer matches the previewed turn. Preview again.')
      }
      const result = unwrap(await service.rewind(agent, input.point, { kind: 'into', session: child.id }, signal, input.token))
      return { ok: true, child: result.child, promptText: result.promptText, message: result.failures.length === 0 ? undefined : rewindResult(result).text }
    }
    case 'redo-preview': {
      const result = await service.previewRedo(agent, signal)
      if (!result.ok && result.refusal.kind === 'no-restore') return { ok: false, errorCode: 'no-restore' }
      return { ok: true, redoPreview: unwrap(result) }
    }
    case 'redo': {
      if (input.token === undefined) throw new Error('Preview redo and confirm first.')
      const outcome = await service.redo(agent, signal, input.token)
      if (!outcome.ok && outcome.refusal.kind === 'no-restore') return { ok: false, errorCode: 'no-restore' }
      const result = unwrap(outcome)
      return { ok: true, child: result.returnedTo, archived: result.archived, message: redoResult(result).text }
    }
    case 'status': return { ok: true, status: unwrap(await service.status(agent, signal)) }
    case 'cleanup-preview': return { ok: true, cleanup: unwrap(await service.previewCleanup(agent, signal)) }
    case 'cleanup': {
      if (input.token === undefined) throw new Error('Cleanup confirmation is required.')
      return { ok: true, cleaned: unwrap(await service.cleanup(agent, input.token, signal)) }
    }
    default: throw new Error('Unknown FileSnap operation.')
  }
}

export function registerRpc(ctx: Context): void {
  ctx.inject(['connection', 'filesnap'], (rpcCtx) => {
    const migrations = () => {
      const manager = rpcCtx.get('filesnapMigrations')
      if (manager === undefined) throw new Error('Session migration service is not ready.')
      return manager
    }
    mountUiChannel(rpcCtx, async (endpoint, payload, signal) => {
      try {
        if (endpoint === 'recovery-list') { z.object({}).strict().parse(payload); return { ok: true, value: await rpcCtx.filesnap.recovery.list() } }
        if (endpoint === 'recovery-preview') {
          const input = z.object({ id: z.string().uuid(), mode: z.enum(['apply', 'rollback']) }).strict().parse(payload)
          return { ok: true, value: await rpcCtx.filesnap.recoveryPreview(input.id, input.mode, signal) }
        }
        if (endpoint === 'recovery-apply') {
          const input = z.object({ token: z.string().uuid() }).strict().parse(payload)
          return { ok: true, value: await rpcCtx.filesnap.recover(input.token, signal) }
        }
        if (endpoint === 'migration-auto-status') { z.object({}).strict().parse(payload); return { ok: true, value: migrations().automaticStatus() } }
        if (endpoint === 'migration-list') { z.object({}).strict().parse(payload); return { ok: true, value: migrations().catalogue() } }
        if (endpoint === 'migration-scan') { const input = z.object({ task: z.string() }).strict().parse(payload); return { ok: true, value: await migrations().scan(input.task, signal) } }
        if (endpoint === 'migration-apply') { const input = z.object({ token: z.string().uuid() }).strict().parse(payload); return { ok: true, value: await migrations().execute(input.token, signal) } }
        return { ok: true, value: await uiRequest(rpcCtx, rpcCtx.filesnap, endpoint, payload, signal) }
      }
      catch (error) { return { ok: true, value: { ok: false, error: String(error instanceof Error ? error.message : error) } satisfies UiReply } }
    })
  })
}
