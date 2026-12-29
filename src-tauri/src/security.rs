use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use once_cell::sync::OnceCell;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

const V2_PREFIX: &str = "v2:";
const KEY_FILE_NAME: &str = "secret.key";

#[cfg(windows)]
const DPAPI_ENTROPY: &[u8] = b"robot-runner/secrets/v2";

static MASTER_KEY: OnceCell<[u8; 32]> = OnceCell::new();

fn legacy_v1_cipher() -> Result<Aes256Gcm, String> {
    let username = std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_else(|_| "default_user".to_string());

    let combined = format!("{}{}", username, "ROBOT_RUNNER_SECRET_SALT_2026");

    let mut hasher = Sha256::new();
    hasher.update(combined.as_bytes());
    let key_bytes = hasher.finalize();

    Aes256Gcm::new_from_slice(&key_bytes).map_err(|e| e.to_string())
}

fn default_key_dir() -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let trimmed = local_app_data.trim();
            if !trimmed.is_empty() {
                return Ok(PathBuf::from(trimmed).join("RobotRunner"));
            }
        }
        if let Ok(app_data) = std::env::var("APPDATA") {
            let trimmed = app_data.trim();
            if !trimmed.is_empty() {
                return Ok(PathBuf::from(trimmed).join("RobotRunner"));
            }
        }
    }

    #[cfg(not(windows))]
    {
        if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
            let trimmed = xdg.trim();
            if !trimmed.is_empty() {
                return Ok(PathBuf::from(trimmed).join("robot_runner"));
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            let trimmed = home.trim();
            if !trimmed.is_empty() {
                return Ok(PathBuf::from(trimmed).join(".config").join("robot_runner"));
            }
        }
    }

    Ok(std::env::temp_dir().join("robot_runner_keys"))
}

#[cfg(windows)]
fn dpapi_transform(data: &[u8], protect: bool) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(data.len()).map_err(|_| "Secret blob too large".to_string())?,
        pbData: data.as_ptr() as *mut u8,
    };
    let entropy = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(DPAPI_ENTROPY.len()).map_err(|_| "Entropy too large".to_string())?,
        pbData: DPAPI_ENTROPY.as_ptr() as *mut u8,
    };
    let mut out = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };

    // SAFETY: input and entropy point to live slices for the duration of the Win32 call.
    // On success, Windows allocates `out.pbData` with LocalAlloc, which we copy and free.
    unsafe {
        let ok = if protect {
            CryptProtectData(
                &input,
                std::ptr::null(),
                &entropy,
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        } else {
            CryptUnprotectData(
                &input,
                std::ptr::null_mut(),
                &entropy,
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        };
        if ok == 0 || out.pbData.is_null() {
            return Err("Windows DPAPI operation failed".to_string());
        }
        let bytes = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        LocalFree(out.pbData.cast());
        Ok(bytes)
    }
}

fn protect_key_material(raw_key: &[u8; 32]) -> Result<Vec<u8>, String> {
    #[cfg(windows)]
    {
        dpapi_transform(raw_key, true)
    }
    #[cfg(not(windows))]
    {
        Ok(raw_key.to_vec())
    }
}

fn unprotect_key_material(blob: &[u8]) -> Result<[u8; 32], String> {
    #[cfg(windows)]
    let raw = dpapi_transform(blob, false)?;
    #[cfg(not(windows))]
    let raw = blob.to_vec();

    if raw.len() != 32 {
        return Err("Stored master key has unexpected length".to_string());
    }
    let mut key = [0u8; 32];
    key.copy_from_slice(&raw);
    Ok(key)
}

fn write_key_file_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Failed to create key directory: {}", e))?;
    }
    let tmp = path.with_extension(format!("tmp.{}", rand::random::<u32>()));

    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|e| format!("Failed to create key temp file: {}", e))?;
        f.write_all(bytes)
            .map_err(|e| format!("Failed to write key temp file: {}", e))?;
        f.sync_all().ok();
    }

    #[cfg(not(unix))]
    {
        std::fs::write(&tmp, bytes).map_err(|e| format!("Failed to write key temp file: {}", e))?;
    }

    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Failed to persist key file: {}", e)
    })
}

fn load_or_create_master_key_in(dir: &Path) -> Result<[u8; 32], String> {
    let key_path = dir.join(KEY_FILE_NAME);
    if key_path.is_file() {
        let blob = std::fs::read(&key_path).map_err(|e| format!("Failed to read key file: {}", e))?;
        return unprotect_key_material(&blob);
    }

    let mut raw_key = [0u8; 32];
    rand::fill(&mut raw_key);
    let protected = protect_key_material(&raw_key)?;
    write_key_file_atomic(&key_path, &protected)?;
    Ok(raw_key)
}

fn get_v2_master_key() -> Result<&'static [u8; 32], String> {
    MASTER_KEY.get_or_try_init(|| {
        let dir = default_key_dir()?;
        load_or_create_master_key_in(&dir)
    })
}

fn encrypt_with_cipher(cipher: &Aes256Gcm, plain_text: &str) -> Result<String, String> {
    let mut nonce_bytes = [0u8; 12];
    rand::fill(&mut nonce_bytes);
    let nonce = Nonce::from(nonce_bytes);

    let ciphertext = cipher
        .encrypt(&nonce, plain_text.as_bytes())
        .map_err(|e| e.to_string())?;

    let mut payload = Vec::with_capacity(12 + ciphertext.len());
    payload.extend_from_slice(&nonce_bytes);
    payload.extend_from_slice(&ciphertext);

    Ok(STANDARD.encode(&payload))
}

fn decrypt_with_cipher(cipher: &Aes256Gcm, b64_payload: &str) -> Result<String, String> {
    let decoded = STANDARD.decode(b64_payload).map_err(|e| e.to_string())?;
    if decoded.len() < 12 {
        return Err("Invalid ciphertext length".to_string());
    }

    let (nonce_bytes, ciphertext) = decoded.split_at(12);
    let nonce = Nonce::try_from(nonce_bytes).map_err(|_| "Invalid nonce length".to_string())?;

    let decrypted = cipher
        .decrypt(&nonce, ciphertext)
        .map_err(|e| e.to_string())?;

    String::from_utf8(decrypted).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn encrypt_secret(plain_text: String) -> Result<String, String> {
    if plain_text.is_empty() {
        return Ok(String::new());
    }
    let key_bytes = get_v2_master_key()?;
    let cipher = Aes256Gcm::new_from_slice(key_bytes).map_err(|e| e.to_string())?;
    let encoded = encrypt_with_cipher(&cipher, &plain_text)?;
    Ok(format!("{}{}", V2_PREFIX, encoded))
}

#[tauri::command]
pub async fn decrypt_secret(encrypted_text: String) -> Result<String, String> {
    if encrypted_text.is_empty() {
        return Ok(String::new());
    }

    if let Some(v2_payload) = encrypted_text.strip_prefix(V2_PREFIX) {
        let key_bytes = get_v2_master_key()?;
        let cipher = Aes256Gcm::new_from_slice(key_bytes).map_err(|e| e.to_string())?;
        return decrypt_with_cipher(&cipher, v2_payload);
    }

    // Transparent migration fallback for legacy v1 ciphertexts created before DPAPI/CSPRNG storage.
    let legacy_cipher = legacy_v1_cipher()?;
    decrypt_with_cipher(&legacy_cipher, &encrypted_text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn v2_master_key_persists_and_round_trips() {
        let dir = tempfile::tempdir().unwrap();
        let k1 = load_or_create_master_key_in(dir.path()).unwrap();
        let k2 = load_or_create_master_key_in(dir.path()).unwrap();
        assert_eq!(k1, k2);

        let cipher = Aes256Gcm::new_from_slice(&k1).unwrap();
        let enc = encrypt_with_cipher(&cipher, "sk-test-secret-value").unwrap();
        assert_ne!(enc, "sk-test-secret-value");
        let dec = decrypt_with_cipher(&cipher, &enc).unwrap();
        assert_eq!(dec, "sk-test-secret-value");

        // Tampered ciphertext must fail authentication
        let mut tampered = STANDARD.decode(&enc).unwrap();
        let last = tampered.len() - 1;
        tampered[last] ^= 0xFF;
        assert!(decrypt_with_cipher(&cipher, &STANDARD.encode(&tampered)).is_err());
    }

    #[tokio::test]
    async fn decrypt_secret_supports_legacy_v1_payloads() {
        let legacy = legacy_v1_cipher().unwrap();
        let legacy_ct = encrypt_with_cipher(&legacy, "legacy-api-key-123").unwrap();
        assert!(!legacy_ct.starts_with(V2_PREFIX));
        let plain = decrypt_secret(legacy_ct).await.unwrap();
        assert_eq!(plain, "legacy-api-key-123");
    }
}
