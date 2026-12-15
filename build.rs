fn main() {
    println!(
        "cargo:rustc-env=DEXTOP_TARGET={}",
        std::env::var("TARGET").unwrap()
    );
}
