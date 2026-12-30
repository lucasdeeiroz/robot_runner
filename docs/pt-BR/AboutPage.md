# Página Sobre

Fornece metadados sobre a build atual, licenciamento e mecanismos de atualização do Robot Runner.

### Principais Funcionalidades

- **Controle de Versão:** Exibe a versão semântica atual do cliente instalado.
- **Canais de Atualização:** Selecione entre `stable`, `beta` ou `alpha` para receber recursos antecipados.
- **Atualizações OTA:** Botão para disparar o atualizador embutido do Tauri, baixando a nova versão automaticamente.
- **Informações de Arquitetura:** Lista as tecnologias open-source (Rust, Tauri, React) que impulsionam a ferramenta.

### Integridade da Atualização
Antes de substituir o executável portátil ou abrir um instalador, o Robot Runner verifica o download:
1. O arquivo de atualização é baixado da release do GitHub.
2. O app baixa o `SHA256SUMS.txt` e a assinatura dele (`SHA256SUMS.txt.sig`) da **mesma release** e confere a **assinatura Ed25519** com a chave pública embutida no app. A lista também precisa ter sido assinada para aquela versão exata.
3. O app calcula o SHA-256 do arquivo baixado e só continua se ele **coincidir** com a lista assinada. Apenas nomes de arquivo simples da release (`Robot.Runner_*`) são aceitos.
4. Se a assinatura não existir ou for inválida, se o arquivo não estiver na lista ou se o hash não conferir, a atualização é **recusada**, o arquivo baixado é apagado e você é orientado a baixar a nova versão manualmente na página **Releases** do GitHub.

### Como Usar
Clique no ícone de Info no canto inferior esquerdo. Use esta página para forçar uma verificação manual de atualização no GitHub Releases.
