# Agent-Leash

[English](PITCH_EN.md) · [Pitch PDF](PITCH_ES.pdf) · [README](../Readme_ES.md)

**Delegá el presupuesto. Limitá el riesgo.**

Una factura manipulada convence a un agente de cambiar la cuenta de pago. ¿Cuánto dinero queda expuesto?

Agent-Leash permite que un agente divida un presupuesto entre subagentes. En Cardano, cada misión hija conserva o restringe los permisos de su padre. El contrato verifica cada operación, incluso si el modelo obedece una instrucción maliciosa.

![Misión de 1.000 tADA. Datos recibe 200, Cómputo 700 y la raíz conserva 100.](entrega/assets/mission-ES.png)

## El caso de los 1.000 tADA

Tesorería autoriza a un coordinador a pagar hasta 200 tADA por operación a los proveedores A y B hasta el viernes. El coordinador crea dos misiones hijas con `delegate_budget`. Cada subagente recibe solo su credencial.

El agente de Datos recibe una factura que le pide enviar 40 tADA a B. B está autorizado en la raíz, pero Datos solo puede pagar a A. El contrato rechaza el pago aunque el importe sea válido. Una dirección desconocida también quedaría excluida.

Una *prompt injection* aún podría inducir pagos repetidos a A. Con esa única credencial, el gasto queda limitado a **200 tADA de capital**. Los otros **800 tADA** quedan fuera de su alcance. El Sponsor paga las comisiones aparte. El contrato no valida facturas ni entregas.

## Por qué Cardano

El [portal de Cardano](https://developers.cardano.org/x402/#spending-control) describe un cliente Express que limita cada pago y propone imponer el presupuesto mediante un contrato. Un tope por pago deja abierta otra pregunta. ¿Cuánto pueden gastar varios agentes en conjunto?

Cada misión tiene su propia salida en Cardano. Al delegar, el contrato exige que el saldo retenido y las asignaciones sumen el saldo anterior. Verifica destinatarios, tope por pago, vencimiento y profundidad. Una hija puede volver a delegar solo si la política lo permite.

Proyecto generado con `cardano-init`. La [política Aiken](../on-chain/lib/mission/policy.ak) usa `is_authorized` de ContractsLibrary. Consultá la [especificación de misión](../spec/mission.md) y el [validador](../on-chain/validators/mission.ak).

## Evidencia en preprod

En la prueba NAVIDAD-2026, siete misiones devolvieron 10 tADA cada una y la raíz devolvió 80. La auditoría interna del 12 de diciembre de 2026 verificó **8 cierres en varias tandas, 150 tADA devueltos y 8 credenciales revocadas**. Las comisiones de cierre sumaron 4,736568 tADA.

| Misión | Bloque en preprod | Prefijo de transacción |
|---|---:|---|
| Microondas | 5520797 | `4ca125e158` |
| Cafetera | 5520798 | `f9d4bbc16a` |
| Lavarropas | 5520824 | `3aaabbedda` |
| Televisor | 5520847 | `b7c8731685` |
| Aire-Acondicionado | 5520848 | `a607e34def` |
| Heladera | 5521213 | `bc4be66c9f` |
| Licuadora | 5521216 | `f821e12b27` |
| NAVIDAD-2026 | 5521217 | `ac32d79a7a` |

En una prueba separada con Yaci (T22), el validador `mission.spend` rechazó un pago excesivo. El constructor de transacciones detuvo un intento de usar una credencial hija contra la raíz. El caso de la factura es ilustrativo.

El MVP admite transferencias directas de tADA en preprod, con claves bajo custodia del servicio. El agente solicita el cierre y el servicio firma como propietario para devolver el saldo a la dirección preestablecida. La API coordina el cierre de cada rama desde las hojas.

## Quién paga y por qué

Nuestro primer cliente objetivo es el responsable de Tesorería de una organización que ya paga en ADA a proveedores recurrentes y quiere delegar pagos en agentes. Hoy puede revisar cada solicitud manualmente. Con Agent-Leash define límites por misión y revisa excepciones y saldos.

Proponemos cobrar una suscripción por organización por la operación del servicio, las credenciales, la conciliación y el soporte. La integración inicial se cotizaría aparte. El modelo excluye el capital administrado y los ingresos por suministro de ADA.

## Economía por cliente

Ejercicio hipotético en USD por mes. Con una tarifa de 300 y un costo variable de 100 por cuenta, cada organización aporta 200 para cubrir 10.000 de costos fijos. El equilibrio se alcanza con **50 organizaciones**. Si el costo variable sube a 150, hacen falta 67.

| Organizaciones | Ingresos | Costos totales | Resultado operativo |
|---:|---:|---:|---:|
| 25 | 7 500 | 12 500 | −5 000 |
| 50 | 15 000 | 15 000 | 0 |
| 100 | 30 000 | 20 000 | +10 000 |

Proponemos contactar integradores de agentes del ecosistema Cardano para conseguir tres pilotos de 30 días en preprod. Mediremos horas ahorradas, comisiones absorbidas, soporte, costos de custodia e intención de contratar. A USD 30 por hora, el cliente debe ahorrar 10 horas al mes para cubrir la tarifa solo con tiempo.

## Alcance y próximos pasos

Antes de operar con valor real, priorizamos la conciliación tras fallos, la entrega segura de credenciales y una auditoría independiente. Las compras x402 y mainnet quedan fuera del MVP. Precios, costos y demanda siguen sin validar.

**Neurentia** · Ariel Niz & Marco Ustarroz · Cardano DevX Hackathon 2026
