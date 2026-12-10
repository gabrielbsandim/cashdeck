import type { XmlNode } from '@/invoices/sefin/canonical-xml'

export function findNode(node: XmlNode, name: string): XmlNode | null {
  if (node.name === name) return node
  for (const child of node.children ?? []) {
    if (!child) continue
    const found = findNode(child, name)
    if (found) return found
  }
  return null
}

export function textOf(node: XmlNode, name: string): string | null {
  return findNode(node, name)?.text ?? null
}

export function childNames(node: XmlNode): string[] {
  const names: string[] = []
  for (const child of node.children ?? []) {
    if (child) names.push(child.name)
  }
  return names
}

export function xmlText(xml: string, tag: string): string | null {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`).exec(xml)
  return match ? (match[1] ?? null) : null
}
