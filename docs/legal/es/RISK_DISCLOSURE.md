# Divulgación de Riesgos — Interfaces operadas por Sails

**Candidato a revisión v0.7 — no vigente.** Se aplica únicamente a los servicios efectivamente ofrecidos por el Operador identificado. Complementa, sin sustituir, los Términos de Uso, la Política de Privacidad ni las protecciones legales obligatorias.

## Antes de negociar
Compruebe el activo, red, importe, destino, instrucciones de pago, comisiones, modelo de liquidación, firmas exigidas y procedimiento de disputa. No continúe si la interfaz no puede establecer estos hechos. Nunca envíe fondos reales a un entorno de prueba.

## Riesgos materiales
- **Contraparte y pago:** el fraude, suplantación de identidad, retrasos, pruebas falsificadas, reversiones y contracargos pueden causar pérdidas. Una atestación o indicador de reputación no garantiza una contraparte ni acredita todos los pagos.
- **Claves y recuperación:** la pérdida o compromiso de credenciales puede impedir la recuperación o permitir acciones no autorizadas. Nunca comparta claves privadas o frases de recuperación con soporte. La recuperación depende de la billetera y modelo de liquidación efectivos.
- **Escrow y arbitraje:** los umbrales de firma y titulares de claves varían por proveedor. Una resolución es distinta de una liquidación confirmada. Disputas, firmas faltantes o participantes no disponibles pueden retrasar o impedir la liquidación. No se garantiza reembolso ni plazo de resolución.
- **Red y software:** la congestión, comisiones, reorganizaciones de blockchain, destinos incorrectos, defectos de software y fallos de infraestructura pueden retrasar o impedir transacciones. Las transferencias pueden ser irreversibles.
- **Activo y liquidez:** la volatilidad, pérdida de paridad de stablecoins, restricciones del emisor y liquidez insuficiente pueden causar pérdidas o impedir la ejecución.
- **Privacidad:** los registros públicos de blockchain y los identificadores seudónimos pueden correlacionarse; los metadatos y pruebas de disputas pueden exponer información personal. No todos los tipos de mensajes están necesariamente cifrados. Consulte la Política de Privacidad para información específica del despliegue.
- **Legislación y servicios externos:** las restricciones, términos de proveedores, requisitos de verificación y leyes varían según la jurisdicción. El código abierto y las denominaciones técnicas de no custodia no establecen una exención regulatoria.

## Entender la incertidumbre de liquidación

```mermaid
flowchart TD
    A["Compromiso de la operación"] --> B["Verificación de fondos"]
    B --> C["Pago y pruebas"]
    C --> D{"¿Disputa?"}
    D -->|"No"| E["Autorización de liquidación exigida"]
    D -->|"Sí"| F["Resolución de disputa"]
    F --> E
    E --> G{"¿Liquidación confirmada?"}
    G -->|"Sí"| H["Resultado confirmado"]
    G -->|"No o desconocido"| I["Pendiente / recuperación / no resuelto"]
    I -. "Conciliar pruebas antes de actuar nuevamente" .-> G
```

**Alternativa textual:** Primero, las partes asumen el compromiso de la operación, verifican los fondos y prosiguen con el pago y las pruebas. Si surge una disputa, obtenga la resolución aplicable; de lo contrario, continúe con la autorización de liquidación exigida. En ambos casos, compruebe si la liquidación está confirmada. Si está confirmada, el resultado queda confirmado. Si no está confirmada o se desconoce, el resultado permanece pendiente, en recuperación o sin resolver; concilie las pruebas disponibles antes de actuar nuevamente.

Diagrama conceptual ilustrativo, no la máquina de estados normativa ni una promesa de que todos los métodos admitan todas las vías. No deduzca una transferencia confirmada de una resolución registrada o un envío pendiente.

## Sus derechos y asistencia
Si una operación sigue sin resolverse, siga las instrucciones aplicables de disputa y recuperación y conserve las pruebas pertinentes. No repita una transferencia solo porque su estado sea incierto. Utilice el canal de soporte verificado del Operador para reclamaciones. Esta divulgación no elimina derechos legales ni excluye responsabilidades que legalmente no puedan excluirse.

Contacto del Operador y fecha de vigencia: [confirmación pendiente].
