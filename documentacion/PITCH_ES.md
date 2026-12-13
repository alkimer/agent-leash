# Agent-Leash · ¿Cuánto puede costar una instrucción maliciosa?

[English](PITCH_EN.md) · [Presentación PDF](PITCH_ES.pdf) · [Guía técnica](../Readme_ES.md) · [Demo](https://agentleash.neurentia.tech/)

## 1 · La factura que pasa el primer control

Imaginá que dirigís Tesorería. Autorizaste a un agente a gastar 1.000 tADA y a trabajar con dos proveedores. Una factura le pide al subagente de Datos que envíe 40 al proveedor B.

El monto está dentro del límite. B es un proveedor aprobado por tu empresa. ¿Autorizarías la transferencia?

Falta un dato. **Datos solo tiene permiso para pagarle a A.** Con Agent-Leash, el contrato de Cardano rechaza el pago a B aunque la IA haya decidido obedecer.

## 2 · Cuánto queda expuesto

![El coordinador conserva 100 tADA, delega 200 a Datos y 700 a Cómputo.](entrega/assets/mission-ES.png)

Ahora cambiemos la factura. Esta vez pide pagarle a A. El contrato no sabe si el servicio se prestó. El agente podría repetir pagos permitidos de hasta 50 tADA.

Ahí importa cómo repartimos el dinero. Con la credencial de Datos, el riesgo sobre el capital queda acotado a su asignación de 200 tADA. **Los otros 800 quedan fuera de su alcance.** El Sponsor cubre las comisiones por separado.

El [portal de Cardano](https://developers.cardano.org/x402/#spending-control) propone hacer cumplir el presupuesto en cadena. Extendimos esa idea a equipos de agentes. Cada delegación reparte fondos existentes y solo puede mantener o reducir los permisos.

## 3 · Lo que ya comprobamos

La factura es un ejemplo. En una prueba real de cierre en Cardano preprod, Tesorería recuperó **150 tADA en ocho cierres** realizados en varias tandas. El servicio revocó las ocho credenciales. En otra prueba, sobre Yaci, el validador rechazó un pago superior al máximo.

En la [evidencia técnica](../Readme_ES.md#evidencia-en-preprod) se pueden consultar los bloques, las comisiones y el alcance de cada prueba. El MVP opera con fondos de prueba y el servicio custodia las claves.

## 4 · Por qué pagaría una empresa

Nuestro primer comprador sería un responsable de Tesorería que ya paga en ADA a proveedores habituales. Queremos medir cuánto tiempo dedica a revisar pagos que cumplen las mismas reglas todas las semanas.

Proponemos cobrar por organización para operar el servicio, administrar credenciales, conciliar movimientos y dar soporte. Buscaríamos tres pilotos de 30 días a través de integradores de agentes en Cardano. A USD 30 por hora, ahorrar diez horas al mes justificaría una cuota de USD 300 solo por tiempo ahorrado.

## 5 · La prueba comercial

Si cada cuenta cuesta USD 100 al mes y se factura a USD 300, quedan USD 200 para cubrir costos fijos. Con USD 10.000 mensuales de estructura, necesitamos 50 organizaciones para alcanzar el equilibrio. Si atender cada cuenta cuesta USD 150, necesitamos 67.

Son supuestos por validar. Los pilotos deben medir ahorro, costos y disposición a pagar. Antes de operar con dinero real necesitamos reforzar la recuperación ante fallos, la entrega de credenciales y la seguridad de la custodia, y realizar una auditoría independiente.

**La IA puede equivocarse. Tesorería decide de antemano cuánto capital pone en juego.**

Ariel Niz y Marco Ustarroz · Neurentia
