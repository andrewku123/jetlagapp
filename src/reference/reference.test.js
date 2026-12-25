import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const page = readFileSync(new URL('../../reference/index.html', import.meta.url), 'utf8')
const sheetDir = new URL('../../public/reference/', import.meta.url)
const linked = [...page.matchAll(/href="%BASE_URL%reference\/([^"]+\.pdf)"/g)].map(([, file]) => file)

describe('the public reference sheets page', () => {
  it('links every generated sheet exactly once', () => {
    const files = readdirSync(sheetDir).filter((file) => file.endsWith('.pdf'))
    expect([...linked].sort()).toEqual([...files].sort())
  })

  it('links only sheets that exist', () => {
    for (const file of linked) expect(existsSync(new URL(file, sheetDir))).toBe(true)
  })
})
