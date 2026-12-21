import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const page = readFileSync(new URL('../../how-to-play/index.html', import.meta.url), 'utf8')
const captions = readFileSync(new URL('../../public/tutorial/captions-en.vtt', import.meta.url), 'utf8')
const normalize = (text) => text.replace(/\s+/g, ' ').trim()

describe('the public tutorial', () => {
  it('provides the full narration in both the captions and the transcript', () => {
    const transcript = [...page.matchAll(/<section(?: id="[^"]+")?>\s*<h3>.*?<\/h3>\s*<p>(.*?)<\/p>/g)]
    const cues = captions.trim().split(/\n\n+/).slice(1)
    expect(transcript).toHaveLength(10)
    expect(cues.length).toBeGreaterThan(10)
    expect(normalize(cues.map((cue) => cue.split('\n').slice(1).join(' ')).join(' ')))
      .toBe(normalize(transcript.map((scene) => scene[1]).join(' ')))
  })

  it.each([
    ['game', 0, '0:00'],
    ['app', 85, '1:25'],
  ])('links the %s chapter to the matching transcript and video start', (chapter, seconds, time) => {
    expect(page).toContain(`href="#${chapter}" data-start="${seconds}"`)
    expect(page).toContain(`id="${chapter}">\n            <h3><span>${time}</span>`)
    expect(captions).toContain(`00:0${time}.220 -->`)
  })
})
