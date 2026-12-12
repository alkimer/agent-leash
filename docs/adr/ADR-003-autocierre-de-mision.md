# ADR-003 — Autocierre de misión por el agente

**Fecha:** 12/12/2026
**Estado:** Aceptado.
**Enmienda:** [`ADR-002`](ADR-002-tokens-por-mision.md) §2.1 y §2.4.
**Origen:** aclaración de intención de diseño del equipo, a raíz del hallazgo AL-04 de la auditoría integral del 12/12/2026.

---

## 1. Contexto

ADR-002 §2.1 reservó el cierre de misiones al `TOKEN_CLIENTE` y limitó las escrituras del `TOKEN_MISSION` a `pay`, `delegate` y `purchase`. §2.4 no incluyó `close_mission` en el conjunto de herramientas MCP del `TOKEN_MISSION`.

La implementación, en cambio, permite que el token de una misión solicite el cierre de esa misión. La auditoría integral registró esa diferencia como el hallazgo **AL-04**, clasificado P0, y propuso restringir el cierre al cliente y al administrador.

Esa propuesta parte de una lectura incorrecta de la intención. El equipo confirma que **el autocierre es una decisión de diseño deliberada**: un agente autónomo debe poder finalizar su propia misión cuando cumple su objetivo, o cuando determina que no puede continuar, liberando el remanente **sin intervención humana**. Obligar a que una persona cierre cada misión contradice la propuesta de valor del producto, que es delegar autoridad financiera acotada a agentes que operan solos.

Lo que ADR-002 describe no es, por lo tanto, la política deseada. La divergencia es **documental**.

## 2. Decisiones

### 2.1. El `TOKEN_MISSION` puede cerrar su propia misión

Se agrega `close` a las capacidades del `TOKEN_MISSION` de ADR-002 §2.1, y `close_mission` al conjunto de herramientas MCP del `TOKEN_MISSION` de ADR-002 §2.4.

Principales autorizados para cerrar la misión `M`:

| Principal | Puede cerrar `M` |
|---|---|
| Administrador autenticado | Sí |
| `TOKEN_CLIENTE` de la organización de `M` | Sí |
| `TOKEN_MISSION` de `M` | **Sí** (autocierre) |
| `TOKEN_MISSION` de cualquier otra misión | No |
| Token de agente legado | Solo si `M` le está explícitamente asignada |
| Anónimo | No |

### 2.2. El alcance de un cierre es exactamente una misión

Un cierre afecta **una sola** misión. No recorre descendientes. Cerrar una misión raíz **no** cierra sus hijas: conservan estado `ACTIVE`, saldo, token y credencial, y siguen siendo cerrables individualmente.

Esto es coherente con el contrato: `on-chain/lib/mission/accounting.ak` admite un solo input de misión por transición, de modo que un cierre de rama nunca sería una operación atómica sino una serie de transacciones, susceptible de quedar a medias. El cierre en cascada implícito que existía en `api/app.ts` y `api/real-engine.ts` se retira.

**Implicación que debe quedar visible al usuario:** si un agente cierra su misión, las submisiones que haya delegado siguen vivas con su presupuesto. El cliente las recupera cerrándolas individualmente. La API y la ayuda de MCP deben decirlo explícitamente.

El autocierre de árbol y el cierre masivo quedan como decisiones futuras separadas. No se implementan.

### 2.3. El agente no controla el destino de los fondos

El remanente de un cierre vuelve al beneficiario que define el protocolo: `owner_return_address` del datum, es decir la Treasury del cliente (ADR-002 §2.6).

Ningún principal con `TOKEN_MISSION` puede alterar ese destino, el monto devuelto ni la cuenta que lo recibe. Si una ruta de cierre acepta algún parámetro que influya en el destino, el `TOKEN_MISSION` no puede usarlo.

**Esta es la garantía que vuelve seguro al autocierre.** Un agente puede decidir *cuándo* termina su misión; no puede decidir *a dónde* va el dinero.

#### Verificado on-chain (12/12/2026)

La garantía **no depende de la API**: la impone el validador, y resiste a quien evada la API y arme la transacción a mano.

- `on-chain/lib/mission/accounting.ak:367–381` exige que exista exactamente un output cuya dirección sea el `owner_return_address` **leído del datum del input autenticado**, con `lovelace >= in_lovelace`. La transacción **no tiene ningún parámetro de destino**. El único otro output admitido es un cambio ADA-only al `fee_sponsor_address` (`accounting.ak:102–112`), dirección que `policy.ak:85–87` fija a la clave del owner al crear y `policy.ak:113` hereda sin cambios en cada hija.
- `accounting.ak:40–62` exige que el UTxO de misión lleve exactamente un token cuyo nombre sea el `mission_id` de su propio datum, y `accounting.ak:89` admite un solo input de misión por transición. Por eso el token de una misión **no puede** gastar el UTxO de otra.
- `Close` exige **cero** outputs de misión (`accounting.ak:378`), de modo que padre e hija nunca pueden entrar en la misma transacción. `parent_id` y `root_id` son etiquetas inertes que ninguna regla del validador lee: cerrar la raíz **no puede** afectar a las hijas ni siquiera intencionalmente.

Pruebas que lo fijan: `close_fails_when_remainder_is_redirected`, `close_fails_when_remainder_is_split_with_a_third_party`, `close_fails_with_parent_and_child_in_one_transaction`.

#### Precisión necesaria sobre la firma

`on-chain/validators/mission.ak:143–146` exige para `Close` **únicamente la firma de `owner_pkh`**. La clave de la misión **no puede cerrar en cadena por sí sola** (prueba: `close_by_agent_key_alone_is_rejected_on_chain`).

Por lo tanto el autocierre de §2.1 es una **capacidad de la API**: cuando el token de misión pide el cierre, el servicio custodio firma con la Treasury del cliente. Los tres principales autorizados firman en cadena con la misma clave de owner. Esto no debilita la garantía — el destino sigue siendo inmutable — pero hay que decirlo con precisión: **la autonomía del agente para cerrar es una concesión del custodio, no una facultad on-chain**. En un modelo futuro no custodial, el autocierre requeriría un diseño distinto (por ejemplo, una condición de cierre verificable por el validador).

La firma del Sponsor **no** se exige en `Close` (prueba: `close_succeeds_without_sponsor_signature`). Es una decisión registrada, no una omisión: en las rutas de gasto el rol del Sponsor es económico, y exigir su firma le daría veto sobre cada pago del agente.

### 2.4. Revocación posterior al cierre

Al confirmarse el cierre se revocan el token y los permisos **de esa misión, y solo de esa misión**, conforme a ADR-002 §2.5.

La revocación exige **evidencia** del cierre: la quema del token de misión y el retorno de los fondos. La ausencia de información del indexador (`MISSION_NOT_FOUND`, `MISSION_NOT_ACTIVE`, un 404 aislado) **no** es prueba de cierre y no habilita marcar `CLOSED` ni revocar.

## 3. Reclasificación de AL-04

| Componente del hallazgo | Clasificación revisada |
|---|---|
| ADR-002 §2.1 y §2.4 contradicen la implementación del autocierre | Inconsistencia documental · P2 · resuelta por este ADR |
| Las pruebas sostienen expectativas opuestas entre sí (`src/api/orgs.test.ts` exige 403, `tests/integration/mcp.test.ts` exige el autocierre) | Defecto de la suite · P1 · se alinea con este ADR |
| El alcance del cierre recorre descendientes de forma no atómica y marca `CLOSED` sin evidencia | Defecto de fiabilidad · P1 · AL-10, se corrige |
| ¿Puede un `TOKEN_MISSION` cerrar una misión ajena? | Riesgo de autorización · **P0 si no está verificado** · exige prueba adversarial |
| ¿Puede un `TOKEN_MISSION` desviar el remanente? | Riesgo financiero · **P0 si no está verificado** · exige prueba adversarial y la garantía de §2.3 |

El autocierre **en sí mismo no es una vulnerabilidad**. Lo que debe demostrarse con pruebas, y no asumirse, es el aislamiento entre misiones y la inmutabilidad del destino de los fondos.

## 4. Verificación exigida

Pruebas adversariales obligatorias, además de la prueba positiva de autocierre:

1. El `TOKEN_MISSION` de `M` intenta cerrar otra misión de la misma organización → denegado.
2. Intenta cerrar su misión padre → denegado.
3. Intenta cerrar una de sus hijas → denegado.
4. Intenta cerrar una misión de otra organización → denegado.
5. Intenta cerrar `M` indicando otro destino para el remanente → el destino del protocolo prevalece, o la solicitud se rechaza.
6. Tras el cierre confirmado, el token revocado de `M` intenta pagar → denegado.
7. Autocierre de `M` con hijas delegadas → las hijas quedan `ACTIVE` con su saldo intacto.

Ninguna solicitud denegada debe alcanzar un signer.

## 5. Consecuencias

- Se preserva la autonomía del agente, que es el diferencial del producto ante el jurado.
- Hay que mantener coherencia simultánea entre contrato, API REST, servidor MCP, frontend, pruebas y esta documentación.
- El cliente conserva el control efectivo: el destino de los fondos es inmutable para el agente, y el cliente puede revocar o rotar el `TOKEN_MISSION` en cualquier momento (ADR-002 §2.5).
- Queda pendiente para una decisión futura si el cierre de una misión debe bloquear nuevas delegaciones desde ella mientras está en curso.
