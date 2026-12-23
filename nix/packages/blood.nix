{
  lib,
  stdenv,
  fetchurl,
  fetchFromGitHub,
  makeBinaryWrapper,
  patchelf,
  llvmPackages_21,
}: let
  version = "0.0.19";
  # nixpkgs builds Blood on Linux only, and Fleet also runs on macOS.
  releases = {
    x86_64-linux = {
      platform = "linux-x86_64";
      hash = "sha256-HtnBoi8mpd4EkBoM0qxOXchvx03BFRIx0wzAH4ihucg=";
    };
    aarch64-darwin = {
      platform = "macos-arm64";
      hash = "sha256-fLtV2uWdciTi0fscaiBKTTYBBcJY96ig5GNjfO2SISg=";
    };
  };
  release = releases.${stdenv.hostPlatform.system} or (throw "blood: no release for ${stdenv.hostPlatform.system}");
  source = fetchFromGitHub {
    owner = "anomalyco";
    repo = "blood";
    rev = "2d107f137191b2c89b36998034017627a48fbf34";
    hash = "sha256-fkkoHXXP4HP/PY4C1gzUXuVzPj5fdqMgUkXZyRf23iE=";
  };
in
  stdenv.mkDerivation {
    pname = "blood";
    inherit version;
    src = fetchurl {
      url = "https://github.com/anomalyco/blood/releases/download/v${version}/blood-${version}-${release.platform}.tar.gz";
      inherit (release) hash;
    };
    sourceRoot = ".";

    nativeBuildInputs = [makeBinaryWrapper llvmPackages_21.clang llvmPackages_21.lld] ++ lib.optionals stdenv.hostPlatform.isLinux [patchelf];
    dontConfigure = true;
    dontStrip = true;
    dontPatchELF = true;

    # The shipped std-store accepts only the exact compiler it came with, which patchelf changes.
    buildPhase = lib.optionalString stdenv.hostPlatform.isLinux ''
      runHook preBuild
      export HOME=$TMPDIR/home BLOOD_CC=${llvmPackages_21.clang}/bin/clang BLOOD_JOBS=$NIX_BUILD_CORES
      mkdir -p $HOME
      patchelf --set-interpreter "$(cat $NIX_CC/nix-support/dynamic-linker)" blood
      rm -r std-store
      cp -r ${source} checkout
      chmod -R u+w checkout
      (cd checkout && BLOOD_STD_STORE=0 ../blood build --std-store ../std-store)
      runHook postBuild
    '';

    installPhase = ''
      runHook preInstall
      mkdir -p $out/lib/blood $out/bin
      cp -r blood std-store share $out/lib/blood/
      makeWrapper $out/lib/blood/blood $out/bin/blood \
        --set-default BLOOD_CC ${llvmPackages_21.clang}/bin/clang \
        --suffix PATH : ${lib.makeBinPath [llvmPackages_21.clang llvmPackages_21.lld]}
      runHook postInstall
    '';

    passthru = {inherit source;};

    doInstallCheck = true;
    installCheckPhase = ''
      HOME=$TMPDIR $out/bin/blood --version | grep -F ${version}
    '';

    meta = {
      description = "Compiler for the Blood programming language";
      homepage = "https://github.com/anomalyco/blood";
      mainProgram = "blood";
      platforms = lib.attrNames releases;
      sourceProvenance = [lib.sourceTypes.binaryNativeCode];
    };
  }
