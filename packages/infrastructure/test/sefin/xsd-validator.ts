import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { validateXML } from 'xmllint-wasm'

const XSD_DIR = fileURLToPath(new URL('../xsd/', import.meta.url))

const PRELOAD = [
  'tiposComplexos_v1.01.xsd',
  'tiposSimples_v1.01.xsd',
  'xmldsig-core-schema.xsd',
]

function load(fileName: string) {
  return { fileName, contents: readFileSync(XSD_DIR + fileName, 'utf8') }
}

export async function validateDpsAgainstXsd(xml: string): Promise<string[]> {
  const result = await validateXML({
    xml: [{ fileName: 'dps.xml', contents: xml }],
    schema: [load('DPS_v1.01.xsd')],
    preload: PRELOAD.map(load),
  })
  return result.errors.map(error => error.message)
}
