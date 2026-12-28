# 🤖 Robot Runner

**El Centro de Comando Profesional para Automatización en Android — disponible en Escritorio, Web y Android Companion.**

> 🌐 **Úsalo al instante en tu navegador (sin instalación):** **[Abrir Robot Runner Web](https://lucasdeeiroz.github.io/robot_runner/)**  
> 💻 **Experiencia nativa completa:** **[Descargar Escritorio y Companion APK](https://github.com/lucasdeeiroz/robot_runner/releases/latest)**

Robot Runner es un ecosistema multiplataforma de QA de alto rendimiento diseñado para acortar la brecha entre la exploración manual y la automatización profesional.

---
Lea este README en otros idiomas:
- [English](README.md)
- [Português](README.pt-BR.md)
---

## 🌐 Robot Runner Web (Sin Instalación + Local Bridge)

Accede a Robot Runner directamente desde tu navegador en **[https://lucasdeeiroz.github.io/robot_runner/](https://lucasdeeiroz.github.io/robot_runner/)** — sin instalar nada — con una capa de transporte híbrida en 3 niveles:

*   **WebUSB ADB Directo (Sin Instalación)**: Conecta dispositivos Android físicos directamente desde Chrome, Edge o Brave por HTTPS. Incluye túnel directo al Companion sobre WebUSB, Inspector de UI, Logcat, Dmesg, Rendimiento, Checkup, Cronómetro, Shell, instalación/extracción de APKs, grabación de pantalla y **Espejado Web integrado**.
*   **UI Responsiva Móvil y Perfiles en la Nube**: Adaptada a escritorio y teléfonos, con inicio de sesión con Google (Firebase) para sincronizar perfiles.
*   **Local Bridge Opcional (`Bridge Web`)**: Empareja Robot Runner Web con una instancia local de Robot Runner Desktop (`127.0.0.1:17890`, token Bearer de 256 bits) mediante el botón **Bridge Web** o el parámetro `--bridge` para lograr paridad completa: emuladores Android, ADB Wi-Fi, `scrcpy` nativo, ejecución de pruebas (Robot/Appium/Maestro/Cypress/Selenium), Git y explorador de archivos local sin detener ADB.

---

## 🌟 La Ventaja QA: ¿Por qué Robot Runner?

En un flujo tradicional, un ingeniero de QA cambia constantemente de ventanas. **Robot Runner elimina este cambio de contexto.** Proporciona un entorno integrado donde los diagnósticos y el diseño de la automatización ocurren en paralelo.

---

## 🚀 Capacidades Principales

### 🎛️ Centro de Comando Unificado
*   **Descubrimiento Inteligente**: Detección instantánea de dispositivos USB y Wi-Fi.
*   **Libertad Inalámbrica**: Emparejamiento perfecto mediante TCP/IP.
*   **Alcance Global**: Túnel **ngrok** integrado para probar dispositivos remotos.
*   **Duplicación de Alta Fidelidad**: Duplicación de pantalla de latencia ultrabaja (Scrcpy).

### 🔍 Inspección de UI de Precisión
*   **Generación de Localizadores**: Genere al instante XPaths y métodos `UiSelector` optimizados.
*   **Selectores Inteligentes de IA**: Evalúe y extraiga automáticamente el localizador más resistente.

### 📊 Diagnósticos en Tiempo Real
*   **Logcat Inteligente**: Registros del sistema y aplicaciones con filtrado avanzado.
*   **Información de Rendimiento**: Rastree el uso de CPU, RAM y batería en tiempo real.

### 🧠 Diseño y Mapeo Guiados por IA
*   **Mapeo Autónomo**: Use el Mapeador para crear un gemelo digital de su aplicación.
*   **IA de Prompt a Código**: Convierta el lenguaje natural en scripts sólidos de BDD (Robot Framework).

### ⚡ Ejecución de Nivel Profesional
*   **Modos de Ejecución**: Soporte para archivos `.robot`, directorios y `.args`.
*   **Consola en Vivo**: Vea la ejecución estándar directamente dentro de la aplicación.
*   **Perfiles de Configuración**: Cambie al instante entre proyectos y claves de API.

---

## 📚 Documentación Completa

Explore nuestras guías detalladas de cada módulo:

### 📖 Guías Principales
- [Instalación y Configuración](docs/es/SETUP.md)
- [Guía del Usuario](docs/es/USAGE.md)
- [Arquitectura y Benchmarks del Companion](docs/es/CompanionIntegration.md)
- [Solución de Problemas](docs/es/TROUBLESHOOTING.md)

### 🏠 Módulos Principales
- [Inicio (Panel)](docs/es/HomeSubTab.md)
- [Conectar (Ngrok/Inalámbrico)](docs/es/ConnectSubTab.md)
- [Inspector (UI y Grabación)](docs/es/InspectorSubTab.md)
- [Pruebas (Motor de Ejecución)](docs/es/TestsSubTab.md)
- [Historial (Registros y Métricas)](docs/es/HistorySubTab.md)
- [Generador de IA](docs/es/AIGeneratorSubTab.md)
- [Mapeador (Exploración Autónoma)](docs/es/MapperSubTab.md)

### 🧰 Módulos Toolbox
- [Apps (Administrador de Paquetes)](docs/es/AppsSubTab.md)
- [Checkup (Diagnósticos)](docs/es/CheckupSubTab.md)
- [Comandos (ADB Personalizado)](docs/es/CommandsSubTab.md)
- [Dmesg (Registros del Kernel)](docs/es/DmesgSubTab.md)
- [Hardware (CPU/RAM)](docs/es/HardwareSubTab.md)
- [Logcat (Registros en Vivo)](docs/es/LogcatSubTab.md)
- [Rendimiento (Gráficos en Vivo)](docs/es/PerformanceSubTab.md)
- [Cronómetro (Benchmarking)](docs/es/StopwatchSubTab.md)

### ⚙️ Sistema
- [Consola de Ejecución](docs/es/RunConsole.md)
- [Página de Configuración](docs/es/SettingsPage.md)
- [Página Acerca De](docs/es/AboutPage.md)

---
## 📄 Licencia
Con licencia **No Comercial / Sin Reventa**.
