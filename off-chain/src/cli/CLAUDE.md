# C09 — CLI, Security Playground, Benchmark y Harness

> Hereda las reglas de [`AGENTS.md`](../../../AGENTS.md). Herramientas reproducibles de prueba, demostración y evidencia.

## Responsabilidad y alcance (P0)
- **Propiedad:** `off-chain/src/cli/` (escenario demo reproducible, mutadores de seguridad para tests negativos, harness de concurrencia y benchmark).
- **Funciones clave:**
  - Escenario reproducible completo: raíz -> delegación 3 ramas -> pagos -> consulta de exposición -> cierre.
  - Evidencia de seguridad (`MVP-06`, `INV-01..06`): generar casos inválidos (firma ausente/errónea, monto > cap, destinatario fuera de whitelist, expiración vencida, mint/delegación inválida) para verificar rechazo real en Aiken/DevNet.
  - Benchmark de concurrencia (`MVP-07`): 3 pagos válidos en paralelo sobre inputs disjuntos + prueba de conflicto sobre mismo UTxO en DevNet.

## Fronteras (trabajo en paralelo)
- No esperar a `C07` (UI) para probar contratos; usar fixtures de `C00` y API de `C04` / puerto `C02`.
- No ejecutar tests destructivos/inválidos deliberados contra `preprod`.
