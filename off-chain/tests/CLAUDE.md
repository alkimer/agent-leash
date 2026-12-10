# Suites de Pruebas (`off-chain/tests/`)

> Hereda las reglas de [`AGENTS.md`](../../AGENTS.md). Organiza la verificación por capa sin mezclar mocks con evidencia E2E real.

## Estructura
- `unit/`: lógica pura TS, BigInt, validaciones Zod, cálculos de exposición (`just test-fast`).
- `contract/`: verificación de codecs contra `blueprint/plutus.json`, golden vectors y contratos de interfaz.
- `integration/`: REST (`C04`), SQLite (`C03`), cliente stdio MCP real (`C06`) y middleware `C08` con doubles.
- `devnet/`: pruebas E2E reales sobre Yaci DevKit (`just test` / `just e2e`).
- `security/`: casos negativos y propiedades (`INV-01..06`).
- `e2e/`: Playwright sobre `C07` con API real en DevNet.
- `preprod/`: smoke tests opt-in (`just smoke-preprod`) sobre Demeter `preprod`, nunca en CI de PR público.

## Reglas
- No depender de LLM, faucet público ni reloj de red externa en `unit/`, `contract/`, `integration/` o `devnet/`.
- No usar fixtures deterministas de DevNet en `preprod`.
