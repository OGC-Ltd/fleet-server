/**
 * The email on the sign-in form is matched against a stored email that is always lower case with no
 * spaces around it. A phone that capitalises the first letter, or a pasted trailing space, must still
 * find the account instead of answering "Invalid credentials".
 */
import { describe, expect, it } from 'vitest'
import { loginSchema } from '../../src/modules/auth/auth.schema.js'

const parse = (email: string) => loginSchema.parse({ email, password: 'password123' }).email

describe('loginSchema email', () => {
  it('lower-cases and trims what is typed', () => {
    expect(parse('Op7@ogc-monitoring.com')).toBe('op7@ogc-monitoring.com')
    expect(parse('  OP7@OGC-Monitoring.com ')).toBe('op7@ogc-monitoring.com')
    expect(parse('op7@ogc-monitoring.com')).toBe('op7@ogc-monitoring.com')
  })

  it('still refuses something that is not an email', () => {
    expect(loginSchema.safeParse({ email: '  ', password: 'password123' }).success).toBe(false)
    expect(loginSchema.safeParse({ email: 'op7', password: 'password123' }).success).toBe(false)
  })
})
