{
  lib,
  stdenv,
  runCommand,
  cacert,
  installShellFiles,
  makeWrapper,
  blood,
  openssh,
  tmux,
  lsof,
  procps,
  fish,
  git,
}: let
  root = ../..;
  version = lib.head (builtins.match ''.*version: "([^"]+)".*'' (builtins.readFile (root + "/cli/package.blood")));
  binPath = lib.makeBinPath (
    [
      openssh
      tmux
      lsof
    ]
    ++ lib.optionals stdenv.hostPlatform.isLinux [procps]
  );

  # After changing package.lock or the Blood version, set the hash to lib.fakeHash and rebuild.
  dependencies =
    runCommand "fleet-blood-packages" {
      nativeBuildInputs = [blood git cacert];
      outputHashMode = "recursive";
      outputHashAlgo = "sha256";
      outputHash = "sha256-5tu3TjNnQKVM8HQ8eV7Exo3SK4SOGVBhtHsJ55Dw9co=";
    } ''
      export HOME=$TMPDIR/home XDG_CACHE_HOME=$TMPDIR/cache
      mkdir -p $HOME workspace/cli workspace/tunnel-runner
      cd workspace
      cp ${root + "/workspace.blood"} workspace.blood
      cp ${root + "/package.lock"} package.lock
      cp ${root + "/cli/package.blood"} cli/package.blood
      cp ${root + "/tunnel-runner/package.blood"} tunnel-runner/package.blood
      blood pkg fetch
      rm -rf $XDG_CACHE_HOME/blood/pkgs/git $XDG_CACHE_HOME/blood/pkgs/ffi-symbols
      cp -r $XDG_CACHE_HOME/blood/pkgs $out
    '';
in
  stdenv.mkDerivation {
    pname = "fleet";
    inherit version;
    # Only the Blood workspace, so app and doc edits do not rebuild the CLI.
    src = lib.fileset.toSource {
      inherit root;
      fileset = lib.fileset.unions [
        (root + "/workspace.blood")
        (root + "/package.lock")
        (root + "/cli")
        (root + "/tunnel-runner")
      ];
    };

    nativeBuildInputs = [
      blood
      installShellFiles
      makeWrapper
    ];

    configurePhase = ''
      runHook preConfigure
      export HOME=$TMPDIR/home XDG_CACHE_HOME=$TMPDIR/cache XDG_STATE_HOME=$TMPDIR/state
      export BLOOD_JOBS=$NIX_BUILD_CORES
      mkdir -p $HOME $XDG_CACHE_HOME/blood
      cp -r ${dependencies} $XDG_CACHE_HOME/blood/pkgs
      chmod -R u+w $XDG_CACHE_HOME/blood/pkgs
      runHook postConfigure
    '';

    buildPhase = ''
      runHook preBuild
      blood build fleet.main -o fleet
      blood build fleet_tunnel_runner.main -o fleet-tunnel-runner
      runHook postBuild
    '';

    doCheck = true;
    nativeCheckInputs = [fish git lsof] ++ lib.optionals stdenv.hostPlatform.isLinux [procps];
    checkPhase = ''
      runHook preCheck
      FLEET_BIN=$PWD/fleet blood test cli tunnel-runner
      runHook postCheck
    '';

    installPhase = ''
      runHook preInstall
      install -Dm755 -t $out/bin fleet fleet-tunnel-runner
      unset FLEET_CONFIG XDG_CONFIG_HOME

      installShellCompletion --cmd fleet \
        --bash <("$out/bin/fleet" completions bash) \
        --fish <("$out/bin/fleet" completions fish) \
        --zsh <("$out/bin/fleet" completions zsh)

      wrapProgram "$out/bin/fleet" --prefix PATH : ${lib.escapeShellArg binPath}
      wrapProgram "$out/bin/fleet-tunnel-runner" --prefix PATH : ${lib.escapeShellArg binPath}
      runHook postInstall
    '';

    meta = {
      description = "SSH, tmux, and file-copy CLI for a small development fleet";
      homepage = "https://github.com/maximilianpw/fleet";
      mainProgram = "fleet";
      platforms = [
        "x86_64-linux"
        "aarch64-darwin"
      ];
    };
  }
