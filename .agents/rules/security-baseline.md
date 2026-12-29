---
trigger: always_on
description: Baseline transversal de segurança, higiene de segredos e fronteiras Tauri/Rust/Companion.
---

# Security & Hygiene Baseline (Always On)

1. **Zero segredos versionados**: Nunca commitar `.env*` (exceto `.env.example`), `keystore.properties`, `*.jks`, `*.keystore`, `*.p12`, `*.pem` ou tokens hardcoded.
2. **Criptografia e OAuth reais**: Nunca derivar chaves AES a partir de strings estáticas/username (usar DPAPI/Keyring); validar estritamente `port` (`1024..65535`) e `state` anti-CSRF no callback OAuth; nunca imprimir bearer tokens em logs/stdout.
3. **Fronteiras de disco, shell e rede**: Validar todo caminho em `files.rs` (sem `..`, sem UNC/NTLM, com limite de tamanho), restringir executáveis/argumentos ADB, bloquear SSRF em webhooks de telemetria e exigir `Origin` + comparação em tempo constante na bridge.
4. **Android Companion seguro**: Manter bind exclusivo em `127.0.0.1`, permissão `android.permission.DUMP` para provisionar `AUTH_TOKEN`, `MessageDigest.isEqual`, e proteção contra R8 horizontal merging em FGS.
5. **Gate obrigatório antes de commit**: Rodar `python3 scripts/check_security_baseline.py` e revisar o diff com o checklist `.claude/agents/revisor-seguranca.md`.
