import dagre from '@dagrejs/dagre'

export const NODE_W = 248
export const NODE_H = 132
export const GROUP_H = 96

/** Top → bottom positions (top-left corners) for the given nodes and parent → child edges. */
export function layoutTree(nodes: { id: string; height: number }[], edges: { source: string; target: string }[]): Map<string, { x: number; y: number }> {
  const g = new dagre.graphlib.Graph()
  g.setGraph({ rankdir: 'TB', nodesep: 28, ranksep: 72, marginx: 16, marginy: 16 })
  g.setDefaultEdgeLabel(() => ({}))
  for (const n of nodes) g.setNode(n.id, { width: NODE_W, height: n.height })
  for (const e of edges) g.setEdge(e.source, e.target)
  dagre.layout(g)
  const out = new Map<string, { x: number; y: number }>()
  for (const n of nodes) {
    const p = g.node(n.id)
    out.set(n.id, { x: p.x - NODE_W / 2, y: p.y - n.height / 2 })
  }
  return out
}
