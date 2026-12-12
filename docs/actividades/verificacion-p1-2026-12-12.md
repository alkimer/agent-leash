# Verificación de la integración de main y correcciones P1 · 12/12/2026

## Alcance

Se integraron los historiales de `1be49e6` y `997da0d` mediante `5cd0148`. Se conservan el portal, el ejecutor de producción, los casos de consumo del proveedor, los recorridos reales de Yaci y las pruebas T14, T18 y T19. El conflicto de tipos se resolvió conservando la intención de operación y el progreso de la cascada.

Los cambios funcionales están en `6bf6b3b` y `0f6a22d`. `f2a52fe` añade las pruebas de acceso y consulta lenta. No se modificaron los validadores, el VPS, el proxy alojado ni los datos de preprod. Los hallazgos P0 y P2 permanecen fuera de esta intervención.

## Cambios y evidencia

| Referencia | Comprobación |
|---|---|
| R02 | El paquete contiene el SHA, el coordinador, el blueprint y el ejecutor de producción. Se inició la API en memoria y MCP HTTP de forma local con `npm ci --omit=dev`. En un ensayo separado, con servicios simulados, la caída de MCP revirtió el enlace a la release previa exacta, incluso con otro directorio más reciente. |
| R03 | Funcionó `just frontend` sin archivo de entorno y después de copiar el ejemplo literal. El lanzador rechazó red contradictoria y preprod sin clave externa. La prueba del navegador simulado pasa del 401 a una organización autorizada sin grabar la credencial en almacenamiento web. |
| R04 | Los casos de creación, pago y delegación usan datum CBOR real y respuestas simuladas. Una salida faltante mantiene la reserva. Tras completar el detalle se persisten las misiones, se asienta una sola comisión y se libera la reserva. La segunda conciliación conserva el resultado. |
| R05 | El caso de tres nodos preserva el primero confirmado, termina el segundo fallido y descarta la reserva pendiente del tercero. Al reabrir el almacenamiento se corrige también el estado histórico y otro UUID puede planificar los dos faltantes. |
| R06 | Una recarga ya enviada atraviesa una lectura ausente y otra confirmada sin retransmisión. Una lectura atrasada del mismo hash no revierte una recarga confirmada. Un cambio de hash y el retorno a `CREATED` se rechazan. La consolidación de Tesorería usa un registro persistente por organización y red. En la prueba de recuperación de `56b5df3`, la transacción confirmada sin comisión disponible mantiene el estado incierto. Al recibir la comisión, dos consultas dejan un solo asiento y cero reenvíos. El proveedor se simuló sin transferir fondos reales. |
| R07 | Al cambiar de cliente se desmonta el contexto anterior. Con la segunda lectura retenida desaparecen las tarjetas del primero. La nueva intención tiene el texto vacío y el consentimiento desmarcado. |
| R08 | Panel y portal recuperan la intención por organización, red y objetivo. Se prueba respuesta perdida, restauración de sesión, consulta previa y reutilización de UUID y vencimiento. La herramienta MCP exige `expiryMs` absoluto cuando se suministra `operationId` para crear una raíz. |
| R09 | Una lectura de progreso de tres segundos evita la superposición de refrescos. Si una cascada empieza con el pago abierto, el envío queda bloqueado incluso al disparar el evento del formulario. |
| R10 y R11 | Se actualizaron README, ADR, especificaciones, guías y pitch. Se distinguen pruebas de preprod, pruebas de integración y proyecciones comerciales. |

## Comandos para reproducir

Desde un clon descartable con los requisitos instalados, usar la raíz del repositorio.

~~~bash
(cd off-chain && npm ci)
(cd off-chain/frontend && npm ci)
just build
(cd off-chain && npm run typecheck)
(cd off-chain/frontend && npm run build)
CHAIN_MODE=memory INDEXER_URL= just test
./deploy-vps.sh package --ref HEAD
~~~

La suite de Yaci escribe el manifiesto local en `devnet/.mission-yaci-run.json`. Verificar `skipped=false` y el número de nodos antes de acreditar la integración.

## Resultados

El clon de `0f6a22d` pasó `just build`, typecheck, build web y `just test`. Aiken completó 83 controles. Backend en memoria completó 217 pruebas con tres omitidas. Yaci completó 219, sin omisiones, y la web pasó 41. T22 del 12/12 a las 20:15:57 UTC registró HTTP 202, dos nodos confirmados y 6.112.620 lovelace de comisiones en el recorrido completo. La prueba de exceso de pago falló en el validador y la del token de la hija contra la raíz se rechazó al construir.

### Última ejecución completa

El clon limpio de `56b5df3e0f5ecef83aaf8b116742322b7c4fb02c` pasó las instalaciones, ambas compilaciones, el control de tipos y `just test`. El manifiesto T22 del 12/12 a las 20:22:10 UTC registró `skipped=false`, HTTP 202 y 2 de 2 nodos cerrados en la operación `f776fe08-9237-40f4-9b8e-6a9594451524`. El recorrido completo consumió 6.113.297 lovelace. Los dos rechazos se reprodujeron en las mismas capas. Mesh usó sus modelos de costo por defecto durante la prueba de Yaci.

| Componente | Resultado |
|---|---|
| Aiken | 83 controles, cero errores y advertencias |
| Backend en memoria | 218 aprobadas, 3 omitidas |
| Backend con Yaci | 220 aprobadas, ninguna omitida |
| Dashboard | 43 aprobadas en cada fase |

## Límites de entrega

El equipo debe completar su identificación pública en el README y confirmar la entrega del SHA definitivo por el canal del evento. La verificación de producción fue local y la reversión se ensayó con sustitutos de systemd y HTTP. El estado del proxy alojado requiere su propia intervención antes de compartir la consola. El chequeo TypeScript ampliado a los tests de backend con las bibliotecas ES2022 y DOM mantiene los 51 diagnósticos previos del hallazgo P2 R17.
