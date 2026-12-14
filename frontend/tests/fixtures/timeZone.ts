import type { TestContext } from 'node:test'

export function setTestTimeZone(t: TestContext, timeZone: string) {
  const previous = process.env.TZ
  process.env.TZ = timeZone
  t.after(() => {
    if (previous === undefined) delete process.env.TZ
    else process.env.TZ = previous
  })
}
