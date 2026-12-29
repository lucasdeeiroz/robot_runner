# Página de Configuración

El centro de configuración global para Robot Runner, que administra todo, desde rutas de binarios hasta credenciales de IA.

### Características Clave

- **Administración de Perfiles:** Cree configuraciones aisladas (por ejemplo, 'Entorno Local') y cambie entre ellas al instante. Importe/Exporte configuraciones. La importación **agrega** perfiles y nunca reemplaza los existentes. En la Web, el archivo exportado tiene todos los perfiles, sin claves de API ni tokens.
- **Configuraciones de Rutas:** Defina dónde se almacenan su Directorio Raíz y Capturas de Pantalla.
- **Integraciones:** Configure conexiones a herramientas externas como Jira y Azure DevOps.
- **Proveedores de IA:** Inyecte claves API para Gemini, Claude u OpenAI.
- **Apariencia:** Cambie entre el modo Oscuro/Claro y configure Host/Puerto de Appium.

### Cómo Usar
Accesible a través del icono de engranaje en la barra lateral. Cualquier cambio en las Rutas debe verificarse.

### Sincronización de la Cuenta

Inicia sesión con Google para usar los mismos perfiles en **Desktop** y **Web**.

1. Inicia sesión con la misma cuenta de Google en cada dispositivo.
2. Abre **Configuración > Perfiles** y revisa la tarjeta **Sincronización de la cuenta**. Los cambios se envían automáticamente tras unos segundos.
3. Usa el interruptor de la tarjeta para desactivar la sincronización solo en ese dispositivo. El historial de pruebas también deja de enviarse desde él.

- **Qué se sincroniza:** perfiles, sus configuraciones y logos (hasta unos 220 KB por imagen), comandos ADB guardados, configuración de exploración y filtros de Checkup. El perfil activo se elige en cada dispositivo.
- **Qué permanece en el dispositivo:** claves de API, tokens, URLs y encabezados de webhooks, rutas de carpetas y zoom. Completa estos campos una vez por dispositivo.
- **No pongas contraseñas en argumentos de herramientas ni en comandos guardados**, porque esos campos se sincronizan.
- **Los comandos ADB guardados** de todos los dispositivos se reúnen en una sola lista.
- **Primera sincronización:** si un perfil ya estaba personalizado en ambos lados (más allá de idioma, apariencia y modo de uso), se conserva la versión de la cuenta y la local pasa a ser una copia terminada en **(local)**.
- **Cambio de cuenta:** la sincronización se pausa hasta que elijas **Agregarlos a esta cuenta** o **Usar los datos de esta cuenta**.

### Límites de Seguridad

- **Webhook de telemetría:** usa una dirección **HTTPS** pública. Las direcciones HTTP, `localhost`, las IP privadas y los nombres `.local` o `.internal` se rechazan y el evento no se envía.
- **Rutas:** usa carpetas en un disco local o en una unidad asignada (p. ej. `Z:\`). No se aceptan rutas de red como `\\servidor\carpeta`.
- **ADB personalizado:** apunta al archivo `adb` (`adb.exe` en Windows) o a la carpeta que lo contiene. Se rechazan otros ejecutables.
- **Tamaño de archivos:** la lectura llega hasta 32 MB para textos y 64 MB para imágenes.
