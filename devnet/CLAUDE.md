# C10 — DevNet Yaci, Infraestructura, CI y Release

> Hereda las reglas de [`AGENTS.md`](../AGENTS.md). Mantiene el scaffold `cardano-init`, recetas `Justfile` y configuración reproducible.

## Responsabilidad y alcance (P0)
- **Propiedad:** `devnet/` (Yaci DevKit local), `.github/workflows/ci.yml`, `Justfile` top-level (extendiendo sin romper recetas del scaffold), `.env.example` y docs de toolchain/evidencias (`docs/toolchain/`, `docs/evidence/`).
- **Contrato `.env`:** `devnet/` escribe las variables locales (`INDEXER_URL`, `OGMIOS_URL`, etc.) en `.env` al ejecutar `dev`; no hardcodear URLs entre componentes.
- **Preprod (`Demeter`):** Documentar la configuración de `preprod` vía Demeter (`demeter.run`: Blockfrost API / Ogmios / Kupo / UTxO RPC) y mantener credenciales reales fuera de Git.

## Fronteras (trabajo en paralelo)
- No agregar un target `dev` agregado en el `Justfile` raíz.
- No incluir secretos, archivos `.env` reales, llaves privadas ni `.sqlite` en commits o artefactos de CI.
