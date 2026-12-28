const CONTROL = /[\x00-\x1f\x7f]/
const FIRST_NAME = /^\p{L}[\p{L}\p{M}'’-]{0,39}$/u

/** Profile names are user-controlled and may hold an email, phone or link; only a plain first name is used. */
export function toFirstName(name: string | null | undefined): string | undefined {
  if (!name || CONTROL.test(name)) return undefined
  const first = name.trim().split(/\s+/)[0]
  return FIRST_NAME.test(first) ? first : undefined
}
