# 🤖 Robot Runner

**O Centro de Comando Profissional para Automação Android — disponível no Desktop, na Web e no Android Companion.**

> 🌐 **Use agora direto no navegador (sem instalação):** **[Abrir Robot Runner Web](https://lucasdeeiroz.github.io/robot_runner/)**  
> 💻 **Experiência nativa completa:** **[Baixar Desktop e Companion APK](https://github.com/lucasdeeiroz/robot_runner/releases/latest)**

O Robot Runner é um ecossistema multiplataforma de QA de alto desempenho projetado para preencher a lacuna entre a exploração manual e a automação profissional. Desenvolvido para **Analistas de Qualidade (QA)**, **SDETs** e **Arquitetos de Sistema**.

---
Leia este README em outros idiomas:
- [English](README.md)
- [Español](README.es.md)
---

## 🌐 Robot Runner Web (Sem Instalação + Local Bridge)

Acesse o Robot Runner direto pelo navegador em **[https://lucasdeeiroz.github.io/robot_runner/](https://lucasdeeiroz.github.io/robot_runner/)** — sem precisar instalar nada — com arquitetura de transporte híbrida em 3 níveis:

*   **WebUSB ADB Direto (Zero Install)**: Conecte dispositivos Android físicos diretamente pelo Chrome, Edge ou Brave via HTTPS. Inclui túnel direto para o Companion sobre WebUSB, Inspetor de UI, Logcat, Dmesg, Performance, Checkup, Cronômetro, Shell, instalação/extração de APKs, gravação de tela e **Espelhamento Web embutido**.
*   **UI Responsiva para Mobile e Perfis na Nuvem**: Interface adaptada para desktop e celulares, com login Google (Firebase) para sincronização de perfis.
*   **Local Bridge Opcional (`Bridge Web`)**: Conecte o Robot Runner Web a uma instância local do Robot Runner Desktop (`127.0.0.1:17890`, autenticado por token Bearer 256-bit) pelo botão **Bridge Web** ou flag `--bridge` para paridade total — liberando emuladores Android, ADB Wi-Fi, `scrcpy` nativo, execução de testes (Robot/Appium/Maestro/Cypress/Selenium), Git e explorador de arquivos local sem parar o ADB.

---

## 🌟 A Vantagem de QA: Por que o Robot Runner?

Em um fluxo de trabalho tradicional, um engenheiro de QA alterna entre Appium Inspector, terminais para ADB/Logcat, e ferramentas de monitoramento. **O Robot Runner elimina essa troca de contexto.** Ele fornece um ambiente integrado onde diagnósticos e design de automação ocorrem paralelamente.

---

## 🚀 Capacidades Principais

### 🎛️ Centro de Comando de Dispositivos Unificado
*   **Descoberta Inteligente**: Detecção instantânea de dispositivos USB e Wi-Fi.
*   **Liberdade sem Fio**: Pareamento contínuo via TCP/IP e códigos Android 11+.
*   **Alcance Global**: Tunelamento **ngrok** integrado para testes em dispositivos remotos.
*   **Espelhamento de Alta Fidelidade**: Espelhamento de tela de baixíssima latência (Scrcpy).

### 🔍 Inspeção de UI de Precisão e Estratégia de Localizadores
*   **Geração Dinâmica de Localizadores**: Crie instantaneamente XPaths otimizados e `UiSelector`.
*   **Seleção Visual**: Selecione elementos diretamente do espelhamento de tela.
*   **Seletores Inteligentes de IA**: Avalie e extraia automaticamente o localizador mais resiliente usando IA.

### 📊 Diagnósticos em Tempo Real e Monitoramento de Performance
*   **Logcat Inteligente**: Logs do sistema e de aplicativos com filtragem avançada por pacote.
*   **Insights de Performance**: Acompanhe o uso de CPU, RAM e integridade da bateria em tempo real.

### 🧠 Mapeamento e Design Guiados por IA
*   **Mapeamento Autônomo**: Use o Mapper (DFS) para criar um gêmeo digital do seu aplicativo automaticamente.
*   **IA de Prompt para Código**: Traduza linguagem natural ou ações gravadas em scripts BDD (Robot Framework).
*   **Motor Multi-Modelo**: Conecte-se com Gemini, Claude e OpenAI para geração de código.

### ⚡ Execução Profissional
*   **Modos de Execução**: Suporte a arquivos `.robot`, diretórios inteiros e configurações `.args`.
*   **Console ao Vivo**: Assista à execução do stdout nativamente dentro do aplicativo.
*   **Perfis de Configuração**: Alterne instantaneamente entre setups de projetos e variáveis de ambiente.

---

## 📚 Documentação Abrangente

Explore nossos guias detalhados para obter o máximo do Robot Runner:

### 📖 Guias Principais
- [Instalação e Configuração](docs/pt-BR/SETUP.md)
- [Guia do Usuário](docs/pt-BR/USAGE.md)
- [Arquitetura e Benchmarks do Companion](docs/pt-BR/CompanionIntegration.md)
- [Solução de Problemas](docs/pt-BR/TROUBLESHOOTING.md)

### 🏠 Módulos Principais
- [Início (Dashboard)](docs/pt-BR/HomeSubTab.md)
- [Conectar (Ngrok/Wi-Fi)](docs/pt-BR/ConnectSubTab.md)
- [Inspetor (UI & Gravação)](docs/pt-BR/InspectorSubTab.md)
- [Testes (Motor de Execução)](docs/pt-BR/TestsSubTab.md)
- [Histórico (Logs & Métricas)](docs/pt-BR/HistorySubTab.md)
- [Gerador de IA](docs/pt-BR/AIGeneratorSubTab.md)
- [Mapeador (Exploração Autônoma)](docs/pt-BR/MapperSubTab.md)

### 🧰 Módulos Toolbox
- [Apps (Gerenciador de Pacotes)](docs/pt-BR/AppsSubTab.md)
- [Checkup (Diagnósticos)](docs/pt-BR/CheckupSubTab.md)
- [Comandos (ADB Customizado)](docs/pt-BR/CommandsSubTab.md)
- [Dmesg (Logs de Kernel)](docs/pt-BR/DmesgSubTab.md)
- [Hardware (CPU/RAM Specs)](docs/pt-BR/HardwareSubTab.md)
- [Logcat (Logs em Tempo Real)](docs/pt-BR/LogcatSubTab.md)
- [Performance (Gráficos ao Vivo)](docs/pt-BR/PerformanceSubTab.md)
- [Cronômetro (Benchmarking)](docs/pt-BR/StopwatchSubTab.md)

### ⚙️ Sistema
- [Console de Execução](docs/pt-BR/RunConsole.md)
- [Página de Configurações](docs/pt-BR/SettingsPage.md)
- [Página Sobre](docs/pt-BR/AboutPage.md)

---
## 📄 Licença
Licenciado sob **Licença Não-Comercial / Sem-Revenda**.
