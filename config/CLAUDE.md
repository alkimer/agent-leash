# Config — Manifiestos Públicos por Red (`C00` / `C10`)

> Hereda las reglas de [`AGENTS.md`](../AGENTS.md). Contiene únicamente configuración pública por red (`devnet.json`, `preprod.json`).

## Contenido esperado
- `protocolVersion`, `scriptHash`, `policyId`, `scriptAddress`, `blueprintHash`, `networkIdentity`.
- Direcciones públicas de demo (owner/sponsor/seller cuando aplique) y cotas operativas aceptadas.

## Regla estricta
- **Cero secretos:** Nunca guardar API keys de Demeter, tokens bearer, mnemonics ni llaves privadas en `config/`.
