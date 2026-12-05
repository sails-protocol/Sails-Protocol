# Política de Privacidad — Interfaces operadas por Sails

**Candidato a revisión v0.8 — no vigente.** Responsable del tratamiento: [razón social, domicilio, jurisdicción y contacto de privacidad pendientes]. Fecha de vigencia: [pendiente]. Este aviso debe conciliarse con el despliegue efectivo antes de su publicación.

## 1. Alcance y responsabilidad
Este aviso describe la información personal tratada en relación con los servicios operados por el responsable identificado. Las billeteras, nodos, árbitros y proveedores de pago independientes pueden tener sus propias responsabilidades y avisos según sus actividades reales. Este aviso no rige todas las implementaciones del software Sails de código abierto ni todos los registros blockchain mantenidos independientemente.

## 2. Información y fuentes
Según los servicios habilitados, la información puede incluir:
- Información que usted proporciona: datos públicos de identidad, ofertas, instrucciones de pago, comunicaciones, solicitudes de soporte y pruebas de disputas.
- Información generada durante el uso: identificadores de participantes y pares, registros de autenticación y seguridad, estados de negociación y escrow, firmas, hashes de cuentas de pago, marcas temporales e indicadores de reputación o atestación.
- Información de contrapartes, proveedores y redes públicas: información de pago o liquidación, direcciones públicas, identificadores de transacciones y registros públicos de blockchain.

La proyección pública de identidad de la implementación de referencia incluye ID del participante, clave pública, nombre visible, Peer ID y estado de verificación. La proyección de cuenta de pago puede incluir un hash determinista, método, estado y fechas de atestación, operaciones completadas, contracargos y límite calculado de negociación. Tales identificadores y hashes pueden vincularse a personas y no son necesariamente anónimos. Confirme los endpoints habilitados y los campos obligatorios y opcionales antes de la vigencia.

## 3. Finalidades y bases jurídicas
La información se utiliza según sea necesario para prestar y proteger los servicios aplicables, coordinar transacciones, autenticar participantes, facilitar la resolución de disputas, responder solicitudes y cumplir obligaciones legales. Cuando la ley lo exija, el tratamiento debe contar con una base jurídica adecuada, como necesidad contractual, obligación legal, interés legítimo sujeto a ponderación o consentimiento válido para finalidades específicas. El responsable debe confirmar la base de cada finalidad efectiva; aceptar este aviso no constituye consentimiento general.

## 4. Comunicaciones y pruebas de disputas
Los mensajes de negociación pueden almacenarse y retransmitirse junto con información del remitente, operación, tipo y hora. En la interfaz de referencia examinada, el cifrado de texto es opcional y está desactivado de forma predeterminada; cifrar el contenido no oculta todos los metadatos. No presuponga que todos los mensajes o archivos adjuntos tienen cifrado de extremo a extremo. El endpoint de historial examinado verifica la participación en la operación, mientras que el endpoint de detalles de disputa permite acceso a las partes y al árbitro asignado. Estos controles no garantizan confidencialidad universal. Presente solo pruebas pertinentes y evite información sensible o de terceros innecesaria.

## 5. Almacenamiento en el dispositivo y autenticación
La interfaz de navegador de referencia protege las claves de identidad persistidas localmente mediante cifrado derivado de una contraseña; las claves desbloqueadas están disponibles en memoria. Los dispositivos comprometidos o scripts maliciosos aún pueden exponer información. El SDK de referencia conserva credenciales de sesión en memoria; otras integraciones pueden diferir. Nunca comparta frases de recuperación ni claves privadas con soporte. El aviso definitivo debe identificar las cookies, almacenamiento local, seguimiento, duración de sesiones y controles opcionales efectivos. Las funciones de demostración no acreditan servicios de identidad, copia de seguridad o recuperación desplegados.

## 6. Destinatarios y registros públicos
La información puede divulgarse a contrapartes, árbitros asignados, proveedores de infraestructura y servicios o autoridades competentes cuando sea necesario y lícito. Los registros públicos de descubrimiento y blockchain pueden ser visibles a terceros y replicarse independientemente. Las instrucciones de pago y pruebas de disputas requieren restricciones de acceso adecuadas. Los proveedores y responsables independientes deben identificarse según sus funciones reales. El responsable debe confirmar las prácticas de publicidad, venta y divulgación antes de formular promesas categóricas.

## 7. Conservación y supresión
El responsable debe conservar la información únicamente durante el período necesario para la finalidad pertinente, las obligaciones legales aplicables y las necesidades legítimas de disputas o seguridad. Los períodos o criterios efectivos por categoría, incluidas copias de seguridad, registros y pruebas, deben confirmarse antes de la vigencia. Suprimir datos controlados por el Operador no elimina necesariamente registros públicos de blockchain ni copias mantenidas independientemente.

## 8. Tratamiento internacional y salvaguardias
Deben confirmarse y divulgarse las regiones de alojamiento, destinatarios, transferencias internacionales y salvaguardias aplicables. El responsable debe utilizar protecciones organizativas y técnicas adecuadas; los controles de registros de referencia ocultan determinados campos de credenciales, pero no garantizan la exclusión de toda información sensible. Ninguna medida de seguridad elimina todos los riesgos.

## 9. Sus derechos
Según la legislación aplicable, puede solicitar acceso, rectificación, supresión, portabilidad, limitación, oposición, retirada del consentimiento o exclusión de determinados tratamientos, y presentar una reclamación ante una autoridad competente. Las solicitudes pueden requerir una verificación de identidad proporcional y están sujetas a excepciones legales. El responsable debe publicar un canal funcional de solicitudes y procedimientos aplicables de respuesta y recurso. Los registros públicos o controlados independientemente pueden quedar fuera de su autoridad de supresión.

## 10. Menores y cambios
Los requisitos de elegibilidad y privacidad de menores deben confirmarse para los mercados efectivamente atendidos. No se recopilará deliberadamente información de menores en contra de la legislación aplicable. Los cambios sustanciales se comunicarán según corresponda; se conservarán las versiones anteriores y fechas de vigencia.

## 11. Contacto
Responsable, contacto para solicitudes de privacidad y fecha de vigencia: [confirmación pendiente]. Consulte los Términos de Uso y la Divulgación de Riesgos.

## 12. Transparencia adicional — revisión v0.8 (05/12/2026)

La implementación de referencia utiliza identidad por clave pública en lugar de exigir registro tradicional por correo. Esto no impide aportar datos personales en instrucciones de pago, chat o pruebas. El campo libre de pago puede contener una clave PIX (incluido identificador fiscal, teléfono o correo). Operadores autorizados con acceso a la base pueden leer mensajes no cifrados y otros campos legibles. El cifrado es opcional y está desactivado por defecto en el cliente inspeccionado; activarlo no protege mensajes anteriores. El navegador de referencia también cifra localmente su clave privada de escrow; otras carteras pueden diferir.

Los criterios de conservación deben separarse: identidad y reputación para participación e integridad referencial; ofertas y operaciones para ejecución, conciliación y auditoría lícita; chat ordinario para comunicación y disputas pertinentes; pruebas para disputas abiertas, recursos y conservación legal; registros de seguridad para investigar abusos; sesiones y límites para ventanas operativas; copias de seguridad para recuperación. El código inspeccionado no acredita eliminación automática de cuenta ni purga general. Eventos encadenados por hash pueden conservar copias de mensajes y limitar su eliminación. Plazos, bases legales y descarte siguen pendientes; blockchain pública y copias independientes pueden persistir. Las IP pueden tratarse en registros, contadores y alertas de seguridad; confirmar conservación en el alojamiento efectivo.

Las fuentes externas del cliente de referencia pueden revelar IP y datos técnicos del navegador a Google; declararlo hasta verificar su retirada. Imágenes externas, servicios de red/RPC, almacenamiento de pruebas e IA local opcional dependen de configuración. Si se habilita, la IA local puede tratar contenido legible; verificar alcance, conservación, revisión e impugnación. No identificar una empresa en constitución como responsable: confirmar operadores, fines, destinatarios y contacto de privacidad probado. Las solicitudes manuales de derechos no implican eliminación automática o integral. No se solicita aceptación; revisión no vigente.
