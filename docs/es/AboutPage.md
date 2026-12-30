# Página Acerca De

Proporciona metadatos sobre la compilación actual, licencias y mecanismos de actualización de Robot Runner.

### Características Clave

- **Control de Versiones:** Muestra la versión semántica actual del cliente instalado.
- **Canales de Actualización:** Seleccione entre los canales de actualización `stable`, `beta` o `alpha`.
- **Actualizaciones OTA:** Haga clic en el botón de buscar actualizaciones para activar el actualizador incorporado de Tauri.
- **Información de Arquitectura:** Enumera las tecnologías subyacentes que impulsan la herramienta.

### Integridad de la Actualización
Antes de reemplazar el ejecutable portable o abrir un instalador, Robot Runner verifica la descarga:
1. El archivo de actualización se descarga de la release de GitHub.
2. La aplicación descarga `SHA256SUMS.txt` y su firma (`SHA256SUMS.txt.sig`) de la **misma release** y comprueba la **firma Ed25519** con la clave pública incluida en la aplicación. La lista también debe haber sido firmada para esa versión exacta.
3. La aplicación calcula el SHA-256 del archivo descargado y solo continúa si **coincide** con la lista firmada. Solo se aceptan nombres de archivo simples de la release (`Robot.Runner_*`).
4. Si la firma no existe o no es válida, si el archivo no está en la lista o si el hash no coincide, la actualización se **rechaza**, el archivo descargado se elimina y se le indica que descargue la nueva versión manualmente desde la página **Releases** de GitHub.

### Cómo Usar
Haga clic en el icono de Información en la esquina inferior izquierda. Use esta página para forzar una verificación manual de actualización.
