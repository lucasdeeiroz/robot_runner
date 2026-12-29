# Página de Configurações

O hub de configuração global do Robot Runner, gerenciando desde caminhos de binários até credenciais de IA.

### Principais Funcionalidades

- **Gerenciamento de Perfis:** Crie configurações isoladas (ex: 'Ambiente Local', 'Ambiente CI') e alterne instantaneamente. Importe/Exporte para compartilhar com a equipe. A importação **adiciona** perfis e nunca substitui os existentes. Na Web, o arquivo exportado tem todos os perfis, sem chaves de API e tokens.
- **Configurações de Caminhos:** Defina onde ficam seu `Automation Root`, `Binário do Appium`, e `Screenshots`.
- **Integrações:** Configure conexões para ferramentas externas como Jira e Azure DevOps.
- **Provedores de IA:** Insira chaves de API para Gemini, Claude ou OpenAI. Selecione modelos.
- **Aparência e Rede:** Alterne Dark Mode e configure Host/Port do Appium.

### Como Usar
Acessível via o ícone de engrenagem na barra lateral. Qualquer mudança nos Caminhos é validada em tempo real com ícones de verificação.

### Sincronização da Conta

Entre com o Google para usar os mesmos perfis no **Desktop** e na **Web**.

1. Entre com a mesma conta Google em cada dispositivo.
2. Abra **Configurações > Perfis** e confira o cartão **Sincronização da conta**. As alterações são enviadas automaticamente após alguns segundos.
3. Use a chave do cartão para desligar a sincronização somente naquele dispositivo. O histórico de testes também deixa de ser enviado por ele.

- **O que sincroniza:** perfis, suas configurações e logos (até cerca de 220 KB por imagem), comandos ADB salvos, configurações de exploração e filtros do Checkup. O perfil ativo é escolhido em cada dispositivo.
- **O que fica no dispositivo:** chaves de API, tokens, URLs e cabeçalhos de webhooks, caminhos de pastas e zoom. Preencha esses campos uma vez por dispositivo.
- **Não coloque senhas em argumentos de ferramentas ou comandos salvos**, pois esses campos são sincronizados.
- **Comandos ADB salvos** de todos os dispositivos são reunidos em uma só lista.
- **Primeira sincronização:** se um perfil já estava personalizado dos dois lados (além de idioma, aparência e modo de uso), a versão da conta é mantida e a local vira uma cópia terminada em **(local)**.
- **Troca de conta:** a sincronização pausa até você escolher **Adicionar a esta conta** ou **Usar os dados desta conta**.

### Limites de Segurança

- **Webhook de Telemetria:** use um endereço **HTTPS** público. Endereços HTTP, `localhost`, IPs privados e nomes `.local` ou `.internal` são recusados e o evento não é enviado.
- **Caminhos:** use pastas em um disco local ou em uma unidade mapeada (ex: `Z:\`). Caminhos de rede como `\\servidor\pasta` não são aceitos.
- **ADB personalizado:** aponte para o arquivo `adb` (`adb.exe` no Windows) ou para a pasta que o contém. Outros executáveis são recusados.
- **Tamanho de arquivos:** a leitura vai até 32 MB para textos e 64 MB para imagens.
