import { z } from 'zod'

/**
 * The body of a plan create or update. Only the outer shape is checked here;
 * the name, Environments, objects, rules, and options are validated by the
 * service, so a bad value is its `invalid_*` code with the rule broken.
 */
export const PlanBody = z.object({
  name: z.string(),
  sourceEnvId: z.string(),
  targetEnvId: z.string(),
  objects: z.array(z.unknown()).optional(),
  options: z.record(z.string(), z.unknown()).optional(),
})
