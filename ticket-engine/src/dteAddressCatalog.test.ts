import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { describe, it, expect } from 'vitest'
import {
  DTE_ADDRESS_CATALOG_SOURCE,
  DTE_DEPARTAMENTOS,
  DTE_MUNICIPIOS,
  DTE_DISTRITOS,
  dteMunicipiosFor,
  dteDistritosFor,
  dteOptionLabel,
  dteOptionsWithCurrent,
} from './dteAddressCatalog.js'

// Vendored snapshot of the official MH workbook, produced by
// scripts/extractDteAddressCatalog.py (see the header of dteAddressCatalog.ts
// for the republish workflow).
const official = JSON.parse(
  readFileSync(new URL('./dteAddressCatalog.official.json', import.meta.url), 'utf8'),
) as {
  source: {
    publisher: string
    title: string
    version: string
    download: string
    workbookSha256: string
    workbookModifiedAt: string
    downloadedAt: string
  }
  departamentos: { codigo: string; nombre: string }[]
  municipios: { codigo: string; nombre: string; departamento: string }[]
  distritos: { codigo: string; nombre: string; departamento: string }[]
}

const TWO_DIGITS = /^\d{2}$/

describe('dteAddressCatalog (MH CAT-012/013/008)', () => {
  it('has the official counts: 15 departamentos, 45 municipios, 263 distritos', () => {
    expect(DTE_DEPARTAMENTOS).toHaveLength(15)
    expect(DTE_MUNICIPIOS).toHaveLength(45)
    expect(DTE_DISTRITOS).toHaveLength(263)
  })

  it('excludes nothing but the "00" foreigners entry when counting real localities', () => {
    const real = <T extends { codigo: string }>(list: T[]) =>
      list.filter((o) => o.codigo !== '00')
    expect(real(DTE_DEPARTAMENTOS)).toHaveLength(14)
    expect(real(DTE_MUNICIPIOS)).toHaveLength(44)
    expect(real(DTE_DISTRITOS)).toHaveLength(262)
  })

  it('uses zero-padded 2-digit string codes everywhere', () => {
    for (const o of [...DTE_DEPARTAMENTOS, ...DTE_MUNICIPIOS, ...DTE_DISTRITOS]) {
      expect(o.codigo).toMatch(TWO_DIGITS)
      expect(o.nombre.length).toBeGreaterThan(0)
    }
  })

  it('nests every municipio and distrito under an existing parent', () => {
    const deptCodes = new Set(DTE_DEPARTAMENTOS.map((d) => d.codigo))
    const muniKeys = new Set(DTE_MUNICIPIOS.map((m) => `${m.departamento}/${m.codigo}`))
    expect(muniKeys.size).toBe(DTE_MUNICIPIOS.length)

    for (const m of DTE_MUNICIPIOS) expect(deptCodes.has(m.departamento)).toBe(true)

    const distritoKeys = new Set(
      DTE_DISTRITOS.map((d) => `${d.departamento}/${d.municipio}/${d.codigo}`),
    )
    expect(distritoKeys.size).toBe(DTE_DISTRITOS.length)
    for (const d of DTE_DISTRITOS) expect(muniKeys.has(`${d.departamento}/${d.municipio}`)).toBe(true)
  })

  it('never has more than 99 children in one department (codes stay 2 digits)', () => {
    expect(Math.max(...DTE_DEPARTAMENTOS.map((d) => dteMunicipiosFor(d.codigo).length))).toBeLessThanOrEqual(10)
    expect(
      Math.max(...DTE_MUNICIPIOS.map((m) => dteDistritosFor(m.departamento, m.codigo).length)),
    ).toBeLessThan(100)
  })

  it('filters by departamento (codes repeat across departments)', () => {
    // dept 01 Ahuachapán: municipios 13/14/15
    expect(dteMunicipiosFor('01').map((m) => m.codigo)).toEqual(['13', '14', '15'])
    // dept 00 is the foreigners catch-all
    expect(dteMunicipiosFor('00').map((m) => m.codigo)).toEqual(['00'])
    expect(dteMunicipiosFor('99')).toEqual([])
    expect(dteDistritosFor('99', '99')).toEqual([])
  })

  it('filters distritos by (departamento, municipio)', () => {
    // the triple accepted by MH in a real transmission: 02 / 17 / 09
    expect(dteMunicipiosFor('02').map((m) => m.codigo)).toEqual(['14', '15', '16', '17'])
    const distritos = dteDistritosFor('02', '17')
    expect(distritos.map((d) => d.codigo)).toEqual(['01', '03', '05', '08', '09', '12'])
    expect(distritos.every((d) => d.departamento === '02' && d.municipio === '17')).toBe(true)
  })

  it('numbers municipios after the distritos of the same department', () => {
    const distritoCount = (departamento: string) =>
      DTE_DISTRITOS.filter((d) => d.departamento === departamento && d.codigo !== '00').length
    for (const { codigo } of DTE_DEPARTAMENTOS.filter((d) => d.codigo !== '00')) {
      const codes = dteMunicipiosFor(codigo)
        .map((m) => Number(m.codigo))
        .sort((a, b) => a - b)
      expect(codes[0]).toBe(distritoCount(codigo) + 1)
      expect(codes).toEqual(codes.map((_, i) => codes[0] + i))
    }
  })

  it('labels options as "codigo · nombre"', () => {
    expect(dteOptionLabel({ codigo: '06', nombre: 'San Salvador' })).toBe('06 · San Salvador')
  })

  it('keeps an unknown saved code as an option instead of blanking it', () => {
    const options = dteMunicipiosFor('01')
    expect(dteOptionsWithCurrent(options, '14')).toEqual(options)
    const withStale = dteOptionsWithCurrent(options, '99')
    expect(withStale[0]).toEqual({ codigo: '99', nombre: '99' })
    expect(withStale).toHaveLength(options.length + 1)
    expect(dteOptionsWithCurrent(options, '')).toEqual(options)
  })
})

describe('dteAddressCatalog freshness (official workbook snapshot)', () => {
  it('matches the vendored snapshot of the official workbook', () => {
    // Departamentos/distritos: exact {codigo, nombre} in official section order.
    expect(DTE_DEPARTAMENTOS).toEqual(official.departamentos)
    // Municipios carry the order-derived departamento; distritos also carry the
    // Omni-side municipio parent, which the workbook does not publish.
    expect(DTE_MUNICIPIOS).toEqual(official.municipios)
    expect(
      DTE_DISTRITOS.map(({ codigo, nombre, departamento }) => ({
        codigo,
        nombre,
        departamento,
      })),
    ).toEqual(official.distritos)
  })

  it('records the same source provenance as DTE_ADDRESS_CATALOG_SOURCE', () => {
    expect(DTE_ADDRESS_CATALOG_SOURCE.publisher).toBe(official.source.publisher)
    expect(DTE_ADDRESS_CATALOG_SOURCE.title).toBe(official.source.title)
    expect(DTE_ADDRESS_CATALOG_SOURCE.version).toBe(official.source.version)
    expect(DTE_ADDRESS_CATALOG_SOURCE.download).toBe(official.source.download)
    expect(official.source.workbookSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(official.source.downloadedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })
})

// Opt-in republish probe: re-download the official workbook and fail when its
// bytes changed. Run with DTE_CATALOG_LIVE=1 (network required); on failure,
// re-run scripts/extractDteAddressCatalog.py and review the fixture diff —
// see the header of dteAddressCatalog.ts for the workflow.
describe.runIf(process.env.DTE_CATALOG_LIVE === '1')(
  'dteAddressCatalog live freshness',
  () => {
    it('the published workbook still matches the vendored snapshot', async () => {
      const res = await fetch(official.source.download, { redirect: 'follow' })
      expect(res.ok, `download failed: HTTP ${res.status}`).toBe(true)
      const sha = createHash('sha256')
        .update(Buffer.from(await res.arrayBuffer()))
        .digest('hex')
      expect(
        sha,
        'the MH republished the address-catalog workbook (sha256 changed); ' +
          'run scripts/extractDteAddressCatalog.py on the new file, review the ' +
          'fixture diff, and update DTE_ADDRESS_CATALOG_SOURCE if the version changed',
      ).toBe(official.source.workbookSha256)
    })
  },
)
