fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        // Ensure WaitOnAddress/WakeByAddressAll resolve to Windows Synchronization.lib, never vertdll.dll.
        println!("cargo:rustc-link-lib=synchronization");
    }
    tauri_build::build()
}
