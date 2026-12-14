fn main() {
    println!(
        "cargo:rustc-env=NJX_TARGET={}",
        std::env::var("TARGET").unwrap()
    );
}
