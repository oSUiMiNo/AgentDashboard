import { createContext, useContext } from 'react'
import type { NodeId } from '@/lib/protocol'

export type OpenSubagent = (nodeId: NodeId) => void

export const SubagentSheetContext = createContext<OpenSubagent | null>(null)

export function useOpenSubagent(): OpenSubagent | null {
  return useContext(SubagentSheetContext)
}
