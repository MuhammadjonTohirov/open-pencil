import type { Ref } from 'vue'

import {
  aiModelSettings,
  isDesignModelProfile,
  modelConnection,
  modelProfile,
  setModelRoleAssignment,
  type AIModelProfile,
  type AIModelRole
} from '@/app/ai/models'

import { useAgentImageInput } from './onboarding/images'
import type { AgentModelSource } from './profile-editor/agent'

/**
 * A model added while the Design agent's own cannot run, such as the placeholder that still needs
 * a key, takes over the Design agent when it can run itself, so the chat works without a second
 * trip to the assignments; one that cannot run either leaves the assignment as it was. `runs`
 * says whether the Design agent's model, as assigned now, can run; it may need to look up the
 * credential of the connection just assigned.
 */
export async function takeOverDesignAgent(
  profile: AIModelProfile,
  runs: () => Promise<boolean>
): Promise<void> {
  if (!isDesignModelProfile(profile) || (await runs())) return
  const { design, vision } = aiModelSettings.value.assignments
  setModelRoleAssignment('design', profile.id)
  if (!(await runs())) {
    // Put back only the assignment this made: the person may have chosen another meanwhile.
    if (aiModelSettings.value.assignments.design === profile.id)
      setModelRoleAssignment('design', design)
    return
  }
  // Images go to the new model too, as when it is first assigned in setup.
  if (vision === null && profile.capabilities.includes('vision'))
    setModelRoleAssignment('vision', 'design')
}

export function useModelRoleAssignments(
  ai: Readonly<Ref<{ modelRoleUseDesign: string; noModel: string }>>,
  source?: AgentModelSource
) {
  const SAME_AS_DESIGN = '__design__'
  const NO_MODEL = '__none__'

  const images = useAgentImageInput(
    () => aiModelSettings.value.connections.map((connection) => connection.providerID),
    source
  )

  // Older profiles can predate the agent's image offer. Only enable it on explicit assignment.
  function acceptsImages(profile: AIModelProfile): boolean {
    if (profile.capabilities.includes('vision')) return true
    const connection = modelConnection(profile.connectionId)
    return !!connection && images.value[connection.providerID] === true
  }

  function assignmentValue(role: AIModelRole): string {
    const assignment = aiModelSettings.value.assignments[role]
    if (assignment === null) return NO_MODEL
    return assignment === 'design' ? SAME_AS_DESIGN : assignment
  }

  function optionsForRole(role: AIModelRole) {
    const profiles = aiModelSettings.value.models
      .filter((profile) => {
        if (role === 'design') return profile.capabilities.includes('tools')
        if (role === 'vision') return acceptsImages(profile)
        return true
      })
      .map((profile) => ({ value: profile.id, label: profile.name }))
    if (role === 'design') return profiles

    const design = modelProfile(aiModelSettings.value.assignments.design)
    const canInherit = role !== 'vision' || (design && acceptsImages(design))
    return [
      ...(canInherit ? [{ value: SAME_AS_DESIGN, label: ai.value.modelRoleUseDesign }] : []),
      { value: NO_MODEL, label: ai.value.noModel },
      ...profiles
    ]
  }

  function updateAssignment(role: AIModelRole, value: string): void {
    if (role === 'design') {
      const profile = modelProfile(value)
      if (profile) setModelRoleAssignment('design', profile.id)
      return
    }
    if (value === NO_MODEL) {
      setModelRoleAssignment(role, null)
      return
    }
    if (role === 'vision') {
      const profile = modelProfile(
        value === SAME_AS_DESIGN ? aiModelSettings.value.assignments.design : value
      )
      if (!profile || !acceptsImages(profile)) return
      if (!profile.capabilities.includes('vision')) profile.capabilities.push('vision')
    }
    if (value === SAME_AS_DESIGN) {
      setModelRoleAssignment(role, 'design')
      return
    }
    const profile = modelProfile(value)
    if (profile) setModelRoleAssignment(role, profile.id)
  }

  return { assignmentValue, optionsForRole, updateAssignment }
}
