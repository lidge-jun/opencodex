//! Keep the capture server small on macOS. The library's HTTPS client links system frameworks
//! that this program never calls, and loading them would more than double its memory use.

mod config {
    #[expect(
        clippy::disallowed_methods,
        reason = "Cargo supplies target configuration to build scripts"
    )]
    pub fn apple_target() -> bool {
        std::env::var("CARGO_CFG_TARGET_VENDOR").as_deref() == Ok("apple")
    }
}

fn main() {
    println!("cargo::rerun-if-changed=build.rs");
    if config::apple_target() {
        println!("cargo::rustc-link-arg-bin=ocx-acp-capture-mcp=-Wl,-dead_strip_dylibs");
    }
}
