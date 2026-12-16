{
  description = "nanojs development environment";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";

  outputs = { nixpkgs, ... }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
    in
    {
      devShells = forAllSystems (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          inherit (pkgs) lib stdenv;
          shell = extraPackages: pkgs.mkShell {
            LIBCLANG_PATH = "${pkgs.llvmPackages.libclang.lib}/lib";
            packages = with pkgs; [
              # Rust toolchain
              cargo
              rustc
              rustfmt
              clippy
              clang-tools
              prettier

              # Nix/JS tooling used by tests and bundling
              esbuild
              git
              curl
              nodejs
              direnv

              # Native build support for rquickjs and Rust TLS backends.
              stdenv.cc
              pkg-config
              openssl
              cmake
              perl
              gnumake
              # `rusqlite`'s session feature regenerates SQLite bindings at
              # build time, which requires libclang.
              llvmPackages.libclang
            ] ++ extraPackages ++ lib.optionals stdenv.isDarwin [
              # Nixpkgs' Darwin stdenv links crates against libiconv.
              libiconv
            ];
          };
        in
        {
          default = shell [ pkgs.icu78 ];
          icu4x = shell [ ];
        });
    };
}
