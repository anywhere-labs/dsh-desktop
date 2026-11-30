/** Whether a raw adapter credential is present. Only the bundle's plain process.env references
 * are inspected here. Evaluation of other operator expressions belongs to the Loader. */
export function hasImCredential(value: unknown): boolean {
  if (typeof value === 'string') return !!value.trim()
  if (!value || typeof value !== 'object' || !('__jsExpr' in value) || typeof value.__jsExpr !== 'string') return false
  const env = /^process\.env\.([A-Za-z_][A-Za-z0-9_]*)$/u.exec(value.__jsExpr.trim())
  return env ? !!process.env[env[1]!]?.trim() : true
}
