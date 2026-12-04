fn main() {
    println!("cargo:rerun-if-changed=../../package.json");
    let package: serde_json::Value =
        serde_json::from_str(include_str!("../../package.json")).expect("root package.json");
    println!("cargo:rustc-env=C2C_CLI_VERSION={}", package["version"].as_str().expect("CLI version"));
    println!("cargo:rerun-if-changed=icons/icon.ico");
    println!("cargo:rerun-if-changed=icons/icon.png");
    tauri_build::build()
}
