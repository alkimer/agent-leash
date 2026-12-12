# C02 — Transaction Engine, Chain Adapter y Signer Local

> Hereda las reglas de [`AGENTS.md`](../../../AGENTS.md). Consume `blueprint/plutus.json`, `.env` y contratos de `off-chain/src/shared/`.

## Responsabilidad y alcance (P0)
- **Propiedad:** `off-chain/src/chain/` (`provider.ts`, `codec.ts`, `discovery.ts`, `builder.ts`, `mesh-codec.ts`, `mesh-builder.ts`, `mesh-wallet.ts`, `custody.ts`, `cip20.ts`, `signer.ts`, `sponsor-hd.ts`, `settlement.ts`).
- **Proveedores de red (`ChainPort`):**
  - `devnet`: Yaci DevKit local (variables pobladas en `.env` por `devnet/`).
  - `preprod`: **Demeter** (`demeter.run` — Blockfrost API / Ogmios / Kupo / UTxO RPC, patrocinador del hackathon).
- **Motor de transacciones:** Construcción explícita de `CreateRoot`, `Pay`, `Delegate` (1–4 hijos) y `Close` con MeshJS, inline datum V3, evaluación de ex-units, coin selection restringida y sponsor separado para fees/collateral.

## Reglas de seguridad y firmas
- **Modelo custodio (ADR-001):** Treasury (owner), Sponsor, agentes y Distributor firman con claves HD reales de `CustodialKeyring` (`custody.ts`), cuatro raíces separadas. Las claves privadas nunca salen de ese módulo.
- ⚠️ Mejora pendiente crucial: hoy las raíces llegan desde SQLite (`key_roots`) en texto plano; deben pasar a KMS/HSM. `custody.ts` recibe las raíces inyectadas (`KeyRootSource`), no lee SQLite.
- Los archivos mnemónicos (`data/private/preprod/*.mnemonic`) quedan solo para el smoke y la recuperación legacy.
- Verificar body hash idéntico tras combinar testigos; no reconstruir otra tx automáticamente ante timeout ambiguo (`UNKNOWN` + reconciliación).
- En flujo x402: devolver bytes firmados al gateway (`C05`) **sin enviar a la cadena a la vez**.

## Fronteras (trabajo en paralelo)
- Sin UI, sin rutas HTTP de negocio ni acceso directo a SQLite (`C03`).
- Degradar limpiamente si `blueprint/plutus.json` aún no existe.
