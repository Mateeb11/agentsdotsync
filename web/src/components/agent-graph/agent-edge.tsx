import { BaseEdge, EdgeLabelRenderer, getSmoothStepPath, type Edge, type EdgeProps } from '@xyflow/react'
import { memo } from 'react'

export type SentEdge = Edge<{ label?: string }, 'sent'>

/** Smoothstep edge whose "≈ N sent back" label sits just above the child, so siblings' labels don't pile up on the shared trunk. */
export const SentBackEdge = memo(function SentBackEdge(props: EdgeProps<SentEdge>) {
  const { sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, style, markerEnd, data } = props
  const [path] = getSmoothStepPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, borderRadius: 10 })
  return (
    <>
      <BaseEdge path={path} style={style} markerEnd={markerEnd} />
      {data?.label && (
        <EdgeLabelRenderer>
          <div
            className="nodrag nopan pointer-events-none absolute rounded bg-card px-1 text-[10px] leading-4 whitespace-nowrap text-muted-foreground tabular-nums"
            style={{ transform: `translate(-50%, -100%) translate(${targetX}px, ${targetY - 6}px)` }}
          >
            {data.label}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  )
})

export const edgeTypes = { sent: SentBackEdge }
