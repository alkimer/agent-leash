# C00 — Contratos de interfaz y tipos compartidos

> Hereda las reglas de [`AGENTS.md`](../../../AGENTS.md). Este módulo define el contrato único off-chain que consumen C02–C09.

## Responsabilidad y alcance (P0)
- **Propiedad:** `off-chain/src/shared/` (esquemas Zod, tipos TypeScript, codecs compartidos, catálogo de errores, interfaces de puertos como `ChainPort`), manifiestos públicos en `config/` (`devnet.json`, `preprod.json`) y documentación de contratos en `docs/abi/` y `docs/design/`.
- **Prioridad:** Congelar la forma JSON de `Policy`, `RootRequest`, `DelegateRequest`, `PayRequest`, `PurchaseRequest`, `MissionView`, `Operation`, `ApiError` y `Result<T>` en G0/G1 antes de que C03–C08 implementen sobre ellos.

## Convenciones obligatorias
- `Lovelace`: string decimal canónico sin signo; operar siempre con `BigInt` (nunca `Number`).
- `MissionId` / `TxHash`: hex lowercase de 32 bytes (64 chars); `KeyHash`: hex de 28 bytes; `Address`: bech32 normalizada.
- `Network`: `'devnet' | 'preprod'` (mainnet bloqueada en MVP).
- `operationId`: UUID v4 (RFC 9562) para idempotencia.
- Nunca exponer claves privadas, mnemonics, tokens API ni CBOR arbitrario de agentes en tipos de entrada/salida.

## Fronteras (trabajo en paralelo)
- Sin dependencias de Express, SQLite, React ni SDK de red concretos.
- Consumir el blueprint generado en `blueprint/plutus.json` sin duplicar definiciones manuales de datum/redeemer.
