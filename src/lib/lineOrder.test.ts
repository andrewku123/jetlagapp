import { describe, it, expect } from 'vitest'
import { sortAlongLine } from './lineOrder'
import { stationsData } from '../data/regions'
import type { Station } from '../types'

const STATIONS = stationsData as unknown as Station[]
const onLine = (line: string) => STATIONS.filter((s) => s.lines.includes(line))
const names = (line: string, list = onLine(line)) => sortAlongLine(line, list).map((s) => s.name)

describe('station route order', () => {
  it('lists a line in the order a train reaches its stations, from the first-named terminus', () => {
    const orange = names('BART Orange (Berryessa–Richmond)')
    expect(orange[0]).toBe('Berryessa / North San Jose')
    expect(orange[orange.length - 1]).toBe('Richmond')
    expect(orange.slice(orange.indexOf('Coliseum'), orange.indexOf('Coliseum') + 3)).toEqual([
      'Coliseum',
      'Fruitvale',
      'Lake Merritt',
    ])
  })

  it('keeps route order on a filtered subset', () => {
    const line = 'Caltrain Local'
    const subset = onLine(line).filter((s) => ['Tamien', 'Millbrae', 'San Francisco (4th & King)', 'Palo Alto'].includes(s.name))
    expect(names(line, subset)).toEqual(['San Francisco (4th & King)', 'Millbrae', 'Palo Alto', 'Tamien'])
  })
})
