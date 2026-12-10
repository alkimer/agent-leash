# C01 — Mission Validator y Mission Token Policy (Aiken)

> Hereda las reglas de [`AGENTS.md`](../AGENTS.md). No editar `blueprint/plutus.json` manualmente: se genera con `just build` desde `on-chain/`.

## Responsabilidad y alcance (P0)
- **Propiedad:** `on-chain/validators/mission.ak`, `on-chain/lib/mission/{types,identity,policy,accounting}.ak` y tests Aiken (`aiken check`).
- **Salida contractual:** `blueprint/plutus.json` (CIP-57) + golden vectors y documentación ABI en `docs/abi/` (constructor IDs, `MissionDatum`, redeemers `Spend` y `Mint`).
- **Reutilización:** Integrar `contracts_library/authorization` (ContractsLibrary) para autorización por clave, verificando firma y compatibilidad de stdlib en G0.

## Contratos clave
- Script único multipropósito (`mint` + `spend`); cualquier otro propósito falla.
- `MissionDatum` (15 campos en orden fijo): `version`, `mission_id`, `root_id`, `parent_id`, `owner_pkh`, `owner_return_address`, `fee_sponsor_address`, `agent_pkh`, `asset`, `max_payment`, `recipients`, `expiry_ms`, `may_delegate`, `depth`, `max_depth`.
- Spending redeemers: `Pay { recipient, amount }`, `Delegate { child_count }`, `Close`.
- Mint redeemers: `CreateRoot { seed }`, `MintChildren { parent, child_count }`, `BurnMission { mission }`.
- Invariantes: un solo input de misión por tx (`INV-01..06`), conservación exacta de ADA, identidad única por token bajo la policy fija, `Close` solo por `owner` con retorno a `owner_return_address` y burn del token.

## Fronteras (trabajo en paralelo)
- No modificar archivos en `off-chain/` ni `devnet/`.
- Congelar el ABI antes de G1; cualquier cambio posterior requiere ADR y regenerar `blueprint/plutus.json`.
