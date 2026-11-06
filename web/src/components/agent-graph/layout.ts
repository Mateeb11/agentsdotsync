import dagre from '@dagrejs/dagre'

export const NODE_W = 248
export const NODE_H = 132
export const GROUP_H = 96
/** Sub-agent cards are small: model + tokens only (the main agent keeps the full card). */
export const SUB_W = 176
export const SUB_H = 56

export type NodeKind = 'root' | 'agent' | 'group'
export const sizeOf = (k: NodeKind) => (k === 'root' ? { w: NODE_W, h: NODE_H } : k === 'group' ? { w: NODE_W, h: GROUP_H } : { w: SUB_W, h: SUB_H })

/** Top → bottom positions (top-left corners) for the given nodes and parent → child edges. */
export function layoutTree(nodes: { id: string; width: number; height: number }[], edges: { source: string; target: string }[]): Map<string, { x: number; y: number }> {
  const g = new dagre.graphlib.Graph()
  g.setGraph({ rankdir: 'TB', nodesep: 28, ranksep: 72, marginx: 16, marginy: 16 })
  g.setDefaultEdgeLabel(() => ({}))
  for (const n of nodes) g.setNode(n.id, { width: n.width, height: n.height })
  for (const e of edges) g.setEdge(e.source, e.target)
  dagre.layout(g)
  const out = new Map<string, { x: number; y: number }>()
  for (const n of nodes) {
    const p = g.node(n.id)
    out.set(n.id, { x: p.x - n.width / 2, y: p.y - n.height / 2 })
  }
  return out
}
