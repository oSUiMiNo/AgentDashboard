import type { ProjectView } from '@/lib/protocol'
import { LOCAL_HOST } from '@/lib/routes'
import { agentName, type AgentInfo } from '@/stores/settings'

/** 同じパスの PJT が別の PC にもある時だけ、どの PC の物かを言う。名前の番号では分かれない */
export function pcLabel(
  host: string,
  path: string,
  projects: readonly ProjectView[],
  agents: AgentInfo[],
): string | null {
  if (!projects.some((one) => one.path === path && one.host !== host)) return null
  return agentName(agents, host === LOCAL_HOST ? null : host) ?? host
}
