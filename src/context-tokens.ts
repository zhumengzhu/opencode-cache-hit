export function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

/**
 * Valid explicit context window occupancy (tokens).
 * Zero, negative, and non-finite values are rejected (`undefined`) so they
 * never suppress the token-sum fallback or shadow an earlier turn.
 */
export function validContextTokens(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
}

function nonNegativeOrZero(value: unknown): number | undefined {
  if (value === undefined) return 0
  return isFiniteNonNegative(value) ? value : undefined
}

/**
 * Single-step context window occupancy from `input + cacheRead + cacheWrite`.
 * Returns `undefined` when zero, non-finite, or when any present field is
 * negative or non-finite.
 */
export function tokenContextOccupancy(
  input?: number,
  cacheRead?: number,
  cacheWrite?: number,
): number | undefined {
  const safeInput = nonNegativeOrZero(input)
  const safeRead = nonNegativeOrZero(cacheRead)
  const safeWrite = nonNegativeOrZero(cacheWrite)
  if (safeInput === undefined || safeRead === undefined || safeWrite === undefined) return undefined
  const sum = safeInput + safeRead + safeWrite
  return Number.isFinite(sum) && sum > 0 ? sum : undefined
}

/**
 * Resolve effective single-step context occupancy for `>200k` tier selection:
 * prefers a valid positive explicit `contextTokens` (ACP multi-step turns)
 * over `input + cacheRead + cacheWrite`. Explicit `0`, negative, or
 * non-finite values do not override the fallback.
 */
export function resolveContextTokens(
  input?: number,
  cacheRead?: number,
  cacheWrite?: number,
  explicit?: unknown,
): number | undefined {
  return validContextTokens(explicit) ?? tokenContextOccupancy(input, cacheRead, cacheWrite)
}
