# Cardano DevX Hackathon 2026 — Reglamento y requerimientos técnicos

- **Reglamento oficial:** [Cardano DevX Hackathon Official Rules](https://alwaystrue.io/terms-hackathon)
- **Última actualización del reglamento:** 8 de diciembre de 2026.
- **Fecha de consulta:** 10 de diciembre de 2026.
- **Fuente complementaria:** diapositivas del kickoff, `Cardano_DevX_Hackathon_2026_Kickoff.md`.
- **Idioma:** español; se conservan los términos técnicos originales.
- **Alcance:** síntesis de los 16 apartados oficiales y checklist operativa. No constituye una reproducción íntegra ni una traducción literal del reglamento. Ante discrepancias, prevalece el texto oficial.

## 1. Patrocinador y operador

IOG Singapore Pte. Ltd. patrocina; Always True Unipessoal Lda. organiza.

## 2. Descripción

Competición de habilidades, gratuita, sujeta a decisiones vinculantes del patrocinador.

## 3. Elegibilidad

Mayores de 18 años. Excluidos: personas o wallets vinculadas a jurisdicciones sancionadas según el reglamento, ciudadanos y residentes de Singapur, afiliados, participantes privilegiados y anteriores ganadores de premios en hackathons de Cardano.

## 4. Inscripción y entrega

Registro individual obligatorio. Una candidatura por participante o equipo. Véanse cronograma y checklist final.

## 5. Condiciones

Originalidad, legalidad y respeto a terceros. Identificar componentes preexistentes. Prohibidos ataques, malware, contenido ofensivo y manipulación de evaluadores humanos o automatizados; esta última implica descalificación.

## 6. Evaluación

Jurado de 1–3 integrantes; decisiones definitivas. Puede no adjudicar todos los premios.

## 7. Premios

Moneda elegida por patrocinador (probablemente ADA o stablecoin de Cardano). Sin alternativa en efectivo.

## 8. Verificación

Identidad, documentación fiscal, wallet compatible, pago de prueba y declaraciones solicitadas. Incumplir implica perder el premio.

## 9. Impuestos y comisiones

A cargo del ganador.

## 10. Propiedad intelectual

Titularidad conservada; licencia promocional mundial, gratuita, irrevocable, no exclusiva.

## 11. Publicidad

Consentimiento promocional perpetuo, salvo prohibición legal.

## 12. Privacidad

Aplica la [política de IOG](https://www.iog.io/privacy-policy).

## 13. Monedas digitales

Riesgos financieros, técnicos y regulatorios asumidos por participante.

## 14. Responsabilidad

Exoneraciones; posible suspensión, modificación o cancelación.

## 15. Disposiciones generales

Ley de Nueva York; arbitraje individual JAMS, sin acciones colectivas.

## 16. Ganadores

Solicitud a contact@alwaystrue.io.

---

## Cronograma operativo

Fuente: kickoff, diapositivas 7–9 y 18; reglamento, apartados 2, 4 y 8. Horarios de Argentina calculados restando tres horas a UTC.

| Hito | Fecha (2026) | UTC | Argentina (UTC−3) |
|---|---|---|---|
| Apertura del hackathon | 10/12 | 12:00 | 09:00 |
| Cierre del formulario inicial | 10/12 | 23:59 | 20:59 |
| Cierre del desarrollo y entrega | 13/12 | 18:00 | 15:00 |
| Preparación del pitch y preselección | 14/12 | Sin especificar | Sin especificar |
| Presentaciones de preseleccionados | 15/12 | Sin especificar | Sin especificar |
| Cierre de entrega del pitch PDF para no convocados | 15/12 | 18:00 | 15:00 |
| Notificación de ganadores, a más tardar | 20/12 | 18:00 | 15:00 |
| Cierre de verificación y reclamación | 28/12 | 12:00 | 09:00 |

**Ventana oficial de desarrollo:** 78 horas.

## Premios principales

Fuente: kickoff, diapositiva 12; reglamento, apartado 7.

| Posición | USD |
|---|---:|
| Primera | 10.000 |
| Segunda | 6.000 |
| Tercera | 4.000 |
| **Total** | **20.000** |

## Criterios de evaluación

Fuente: kickoff, diapositiva 15; reglamento, apartado 6.

| Criterio | Alcance |
|---|---|
| Ejecución técnica | Arquitectura, ingeniería y calidad del código. |
| Innovación | Originalidad y aplicabilidad real. |
| Completitud | Grado de finalización del proyecto. |
| Seguridad | Seguridad del protocolo. |
| Herramientas | Uso correcto de `cardano-init` y `ContractsLibrary`. |

No se publican ponderaciones numéricas en estas fuentes. No asumir pesos iguales. Solo se juzga la funcionalidad nueva desarrollada durante el evento.

## Consideraciones para el desarrollo con agentes de IA

**Interpretación operativa, no norma adicional:** no se encontró una prohibición expresa del uso de IA para programar en el reglamento consultado. Esto no equivale a una autorización explícita de agentes autónomos. Consultar a la organización ante dudas. Mantener las instrucciones internas de coordinación separadas del material de evaluación y evitar cualquier intento de influir indebidamente en revisores. El código y la documentación entregados deben poder ser examinados por personas.

## Enlaces de trabajo

- [Portal del hackathon y formularios](https://alwaystrue.io/hackathon)
- [Reglamento oficial](https://alwaystrue.io/terms-hackathon)
- [cardano-init](https://github.com/input-output-hk/cardano-init)
- [ContractsLibrary](https://github.com/input-output-hk/contracts-library)
- [Cardano Developer Portal](https://developers.cardano.org)

---

## Requerimientos técnicos obligatorios

Checklist de cumplimiento elaborada a partir del apartado 4 del reglamento oficial y las diapositivas 6, 8, 9, 10, 15, 16 y 18 del kickoff. Los identificadores y las evidencias sugeridas son convenciones de trabajo añadidas para facilitar la trazabilidad; no son exigencias adicionales del organizador.

| ID | Requerimiento | Evidencia de cumplimiento |
|---|---|---|
| RT-01 | Iniciar un proyecto nuevo después de la apertura del hackathon. | Historial de desarrollo posterior al 10/12, 12:00 UTC. |
| RT-02 | Crear un repositorio GitHub público después de la apertura y mantenerlo público desde su creación. | URL pública e historial del repositorio. |
| RT-03 | Generar el primer commit mediante `cardano-init`. | Primer commit con el scaffold generado. |
| RT-04 | Utilizar `ContractsLibrary` para construir el proyecto. | Integración identificable en el código y documentación. |
| RT-05 | Ejecutar satisfactoriamente `just build`. | Resultado exitoso del comando. |
| RT-06 | Ejecutar satisfactoriamente `just test`, incluyendo pruebas end-to-end en devnet. | Resultados de pruebas unitarias y E2E aplicables. |
| RT-07 | Incluir pruebas desarrolladas por el equipo para sus propios validadores. | Código de pruebas y resultados. |
| RT-08 | Desplegar los validadores en Cardano preprod. | Evidencias de despliegue en preprod. |
| RT-09 | Documentar las direcciones de los scripts y los policy IDs desplegados en el README. | README con identificadores correspondientes. |
| RT-10 | Proporcionar un frontend funcional conectado a preprod. | Ejecución de operaciones del protocolo en preprod. |
| RT-11 | Documentar un único comando de arranque del frontend, por ejemplo `just frontend`. | Instrucciones reproducibles en README. |
| RT-12 | Incluir `.env.example`. | Archivo de ejemplo en el repositorio. |
| RT-13 | Admitir una clave de proveedor preprod suministrada externamente. | Configuración funcional sin publicar credenciales privadas. |
| RT-14 | Incluir integrantes y descripción general del proyecto en README. | README completo. |
| RT-15 | Identificar claramente los componentes preexistentes y de código abierto incorporados. | Referencias y atribuciones correspondientes. |
| RT-16 | Entregar URL del repositorio y SHA del commit final mediante el formulario oficial. | Confirmación de envío antes del cierre. |
| RT-17 | Presentar un pitch que demuestre la rentabilidad potencial del proyecto. | Pitch y presentación o PDF según corresponda. |

### Precisiones de entrega

- El alojamiento público del frontend es opcional; el frontend funcional no lo es.
- El commit declarado es la versión evaluada. Si se continúa en la fase de negocios, la incorporación posterior del pitch PDF es la excepción prevista a la congelación del código.
- Si se finaliza la participación el 13 de diciembre, incluir el pitch PDF en el commit final, según las diapositivas 7–9.
- El formulario inicial requiere nombre del equipo, nombre y correo de cada integrante y URL pública del repositorio.
- El kickoff pide demostrar un cliente real, un modelo de ingresos y una brecha de mercado identificada. Estos elementos orientan el pitch; no se presentan aquí como requisitos técnicos de implementación independientes.

### Checklist de verificación

- [ ] RT-01
- [ ] RT-02
- [ ] RT-03
- [ ] RT-04
- [ ] RT-05
- [ ] RT-06
- [ ] RT-07
- [ ] RT-08
- [ ] RT-09
- [ ] RT-10
- [ ] RT-11
- [ ] RT-12
- [ ] RT-13
- [ ] RT-14
- [ ] RT-15
- [ ] RT-16
- [ ] RT-17
