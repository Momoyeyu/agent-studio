import type { SessionCaptureInput } from './types.ts'

export const readCaptureOutput = (
  input: SessionCaptureInput,
  charOffset: number,
  totalLength: number | undefined
): string => {
  if (totalLength === undefined) return input.getOutput()
  if (input.getOutputSince) return input.getOutputSince(charOffset)
  const raw = input.getOutput()
  return raw.slice(Math.max(0, charOffset - Math.max(0, totalLength - raw.length)))
}
