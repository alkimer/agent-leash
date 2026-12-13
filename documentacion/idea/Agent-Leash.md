# TaskVault — Presupuestos Programables y Delegables para Agentes de IA

> **Nota del 12/12 sobre el cierre.** Las reglas históricas de cierre de este diseño quedan sustituidas por [ADR-003](../../agent-leash/docs/adr/ADR-003-autocierre-de-mision.md). El agente puede pedir su propio cierre. El servicio debe cerrar toda la rama, con una transacción por misión. Restauración pendiente en `94a9a9b` (AL-10).

> **Give agents missions, not wallets.**

---

## 1. Speech corto (Pitch de 30 segundos)

> *"Hoy, darle una wallet a un agente de IA es darle acceso a toda la tesorería: si el agente alucina o sufre un ataque de prompt injection, puede vaciar los fondos. Mientras otras soluciones crean wallets permanentes para un solo agente, **TaskVault administra el presupuesto temporal de un trabajo completo**. Desde una tesorería, una empresa crea misiones con monto máximo, vencimiento y destinatarios permitidos en Cardano, y el agente coordinador puede sub-delegar parte de ese presupuesto a agentes especialistas sin poder ampliar nunca los límites ni el plazo. Todo validado 100% on-chain gracias al modelo eUTXO de Cardano."*

---

## 2. Qué ofrecemos (Propuesta de valor)

**TaskVault** es una infraestructura financiera on-chain sobre Cardano para gestionar **autoridad financiera acotada por tarea** en flujos multiagente.

1. **Presupuestos efímeros por misión:** cada trabajo recibe su propio UTxO aislado con saldo máximo, límite por operación, lista blanca estricta de destinatarios y fecha de vencimiento (`expiry`).
2. **Delegación jerárquica segura:** un agente coordinador puede dividir su presupuesto y asignar sub-misiones a otros agentes (ej. investigación, diseño, edición), garantizando por contrato que el hijo nunca tenga más fondos, más plazo ni más permisos que el padre.
3. **Recuperación total de sobrantes:** al finalizar o vencer una misión, el dueño de la tesorería recupera el saldo no utilizado con una transacción de cierre.
4. **Arquitectura *Stablecoin-ready*:** el contrato parametriza el activo (`policy_id` y `asset_name`), operando con ADA hoy y listo para stablecoins nativas (como USDM) sin modificar el validador.

---

## 3. Qué nos diferencia de los competidores

| Característica | **Beni** (Cardano) | **Exchain** (Cardano / Multi) | **Masumi** (Cardano) | **TaskVault** |
|---|---|---|---|---|
| **Unidad de control** | Wallet permanente por agente | Cuenta con políticas | Escrow por servicio | **Presupuesto efímero por misión** |
| **Validación de reglas** | 100% on-chain (Aiken) | Híbrida (requiere co-firmante TEE externo) | Escrow on-chain | **100% on-chain (Aiken / eUTXO)** |
| **Delegación entre agentes** | No | No | No | **Sí (sub-presupuestos con herencia estricta)** |
| **Vencimiento por tarea** | Ventana móvil de 24h | Límites por tiempo | Por entrega | **Fecha de expiración nativa por misión** |
| **Rol en el ecosistema** | Protección de wallet individual | Pasarela enterprise con fee | Identidad y contratación | **Gestión financiera de workflows multiagente** |

**En resumen:**
* Frente a **Beni**: pasamos de proteger la wallet fija de un agente a gobernar presupuestos temporales y delegables para equipos de agentes.
* Frente a **Exchain**: no dependemos de co-firmantes externos ni cobramos comisiones porcentuales; las reglas financieras se cumplen determinísticamente en el validador.
* Frente a **Masumi / x402**: somos el complemento natural; ellos resuelven el pago al proveedor externo, nosotros controlamos cuánto y a quién puede gastar cada agente dentro del flujo.

---

## 4. Alcance y limitaciones explícitas para la hackatón

Para garantizar un producto funcional, seguro y demostrable en vivo en `preprod` durante la hackatón, definimos las siguientes decisiones de alcance:

### Qué SÍ entra en el MVP de hoy
* **Operación sobre tADA (arquitectura *Asset-agnostic*):** para evitar fricción con la emisión y distribución de tokens de prueba, la demo corre sobre **tADA**, pero el `Datum` ya recibe `asset_policy` y `asset_name` genéricos (usando `#""` para ADA), dejando el contrato listo para USDM.
* **Core en Aiken + Thread Token:** creación de misión, pago válido con validación de límite y *whitelist*, delegación de **un nivel** (Misión Padre → Sub-misión Hija) y cierre/recuperación de fondos por el propietario.
* **Demo de seguridad en vivo:** prueba de rechazo on-chain ante una factura maliciosa (*prompt injection* intentando pagar de más o a un atacante) y rechazo ante un intento de delegación fuera de límites.
* **Dashboard operativo:** vista de Tesorería → Misiones activas → Sub-misiones delegadas y recuperación de saldo.

### Limitaciones conocidas (Fuera del MVP de hoy)
* **Sin stablecoins desplegadas en la demo:** se utiliza tADA por simplicidad operativa y matemática de UTxO en el tiempo de la hackatón.
* **Delegación a 1 nivel y sin revocación en cascada automática:** el coordinador puede delegar a agentes ejecutores, pero no se implementan árboles multinivel profundos ni revocación en cascada en una sola transacción (el dueño de la tesorería mantiene autoridad directa para cerrar cada UTxO individualmente).
* **Recuperación manual tras vencimiento:** el vencimiento bloquea nuevos gastos del agente on-chain, pero requiere ejecutar la transacción de cierre para devolver el saldo a la tesorería.
* **Integración MCP / x402 simulada o como paso siguiente:** se prioriza la solidez del validador Aiken y la delegación jerárquica antes que integraciones con facilitators externos.
* **Protección financiera, no cognitiva:** TaskVault no evita que un LLM sea engañado por *prompt injection*, pero garantiza en el ledger que el daño financiero máximo quede acotado al presupuesto y destinatarios de esa misión.