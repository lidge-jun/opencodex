//! Keep the capture server small on macOS. The library's HTTPS client links system frameworks
//! that this program never calls, and loading them would more than double its memory use.

fn main() {
    println!("cargo::rerun-if-changed=build.rs");
    if std::env::var("CARGO_CFG_TARGET_VENDOR").as_deref() == Ok("apple") {
        println!("cargo::rustc-link-arg-bin=ocx-acp-capture-mcp=-Wl,-dead_strip_dylibs");
    }
}
