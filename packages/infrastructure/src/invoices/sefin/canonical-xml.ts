// Emits Canonical XML 1.0 directly, so the bytes digested for the signature are
// the bytes sent; a parse and reserialize round trip is where signatures break.

export type XmlNode = {
  name: string
  // A null or undefined value drops the attribute.
  attrs?: Record<string, string | null | undefined>
  text?: string | null
  // Null and undefined entries are dropped, so optional groups read inline.
  children?: (XmlNode | null | undefined)[]
  xmlns?: string
}

export type CanonicalOptions = {
  // Rendered on the apex: C14N declares every namespace in scope there.
  defaultNamespace?: string
}

const NAME_PATTERN = /^[A-Za-z_][\w.-]*$/

export function serializeCanonical(
  node: XmlNode,
  options: CanonicalOptions = {},
): string {
  return renderElement(node, options.defaultNamespace ?? null, true)
}

function renderElement(
  node: XmlNode,
  inheritedNamespace: string | null,
  isApex: boolean,
): string {
  if (!NAME_PATTERN.test(node.name)) {
    throw new Error(`Invalid XML element name: ${node.name}`)
  }
  const namespace = node.xmlns ?? inheritedNamespace
  const declares = isApex || namespace !== inheritedNamespace
  const children = (node.children ?? []).filter(
    (child): child is XmlNode => child != null,
  )
  const hasText = node.text != null && node.text !== ''
  if (hasText && children.length > 0) {
    throw new Error(
      `Mixed content is not supported: <${node.name}> has both text and children`,
    )
  }

  const parts: string[] = ['<', node.name]
  if (declares && namespace != null) {
    parts.push(' xmlns="', escapeAttribute(namespace), '"')
  }
  for (const [name, value] of sortedAttributes(node.attrs)) {
    parts.push(' ', name, '="', escapeAttribute(value), '"')
  }
  parts.push('>')
  if (hasText) parts.push(escapeText(String(node.text)))
  for (const child of children) {
    parts.push(renderElement(child, namespace, false))
  }
  // Never self-closing: `<x/>` and `<x></x>` digest differently.
  parts.push('</', node.name, '>')
  return parts.join('')
}

function sortedAttributes(
  attrs: Record<string, string | null | undefined> | undefined,
): [string, string][] {
  const entries = Object.entries(attrs ?? {}).filter(
    (entry): entry is [string, string] => entry[1] != null,
  )
  for (const [name] of entries) assertAttributeName(name)
  return entries.sort(([a], [b]) => (a < b ? -1 : 1))
}

function assertAttributeName(name: string): void {
  if (name === 'xmlns' || name.startsWith('xmlns:')) {
    throw new Error(
      `Namespace declarations belong in xmlns or CanonicalOptions, not attrs: ${name}`,
    )
  }
  if (!NAME_PATTERN.test(name)) {
    throw new Error(`Invalid XML attribute name: ${name}`)
  }
}

function escapeText(value: string): string {
  return normaliseLineEndings(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r/g, '&#xD;')
}

function escapeAttribute(value: string): string {
  return normaliseLineEndings(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/"/g, '&quot;')
    .replace(/\t/g, '&#x9;')
    .replace(/\n/g, '&#xA;')
    .replace(/\r/g, '&#xD;')
}

function normaliseLineEndings(value: string): string {
  return value.replace(/\r\n/g, '\n')
}
