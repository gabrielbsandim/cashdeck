import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { validateXML } from 'xmllint-wasm'

const XSD_DIR = fileURLToPath(new URL('../xsd/', import.meta.url))

const PRELOAD = [
  'tiposComplexos_v1.02.xsd',
  'tiposSimples_v1.02.xsd',
  'tiposEventos_v1.02.xsd',
  'xmldsig-core-schema.xsd',
]

function load(fileName: string) {
  return { fileName, contents: readFileSync(XSD_DIR + fileName, 'utf8') }
}

async function validate(
  fileName: string,
  schema: string,
  xml: string,
): Promise<string[]> {
  const result = await validateXML({
    xml: [{ fileName, contents: xml }],
    schema: [load(schema)],
    preload: PRELOAD.map(load),
  })
  return result.errors.map(error => error.message)
}

export function validateDpsAgainstXsd(xml: string): Promise<string[]> {
  return validate('dps.xml', 'DPS_v1.02.xsd', xml)
}

export function validateEventAgainstXsd(xml: string): Promise<string[]> {
  return validate('evento.xml', 'pedRegEvento_v1.02.xsd', xml)
}
