/**
 * Protocol limits mirrored in the dashboard.
 *
 * Keep these aligned with their authoritative definitions; the form must never
 * accept a value the server or the validator will reject:
 *  - `on-chain/lib/mission/policy.ak` → `max_allowed_depth = 4`
 *  - `off-chain/src/shared/schemas.ts` → `maxDepth: z.number().int().min(0).max(4)`
 *  - `off-chain/src/chain/builder.ts`  → `MAX_DEPTH_LIMIT = 4`
 */
export const MAX_MISSION_DEPTH = 4;
