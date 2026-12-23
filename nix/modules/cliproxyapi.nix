{
  config,
  lib,
  pkgs,
  ...
}: let
  cfg = config.services.cliproxyapi;
  inherit (lib) mkEnableOption mkIf mkOption types;
in {
  # NixOS 26.11 has a module with the same option names.
  disabledModules = ["services/misc/cliproxyapi.nix"];

  imports = [
    (lib.mkRemovedOptionModule ["services" "cliproxyapi" "localClickHouse"]
      "Set services.cliproxyapi-quota.history to serve quota history from Prometheus.")
  ];

  options.services.cliproxyapi = {
    enable = mkEnableOption "the pinned CLIProxyAPI backend";
    package = mkOption {
      type = types.package;
      description = "CLIProxyAPI package.";
    };
    uiPackage = mkOption {
      type = types.package;
      description = "Fleet management UI package; also usable by an existing Nginx alias.";
    };
    user = mkOption {
      type = types.str;
      example = "alice";
      description = "Existing proxy service user. No user or credential store is created.";
    };
    configFile = mkOption {
      type = types.strMatching "/.+";
      example = "/run/secrets/rendered/cliproxyapi.conf";
      description = "Existing runtime YAML config, for example a SOPS template path (not a Nix path literal). Never copied to the store or rewritten.";
    };
    credentialDirectory = mkOption {
      type = types.strMatching "/.+";
      example = "/home/alice/.cli-proxy-api";
      description = "Existing auth-files directory. Must match the config's absolute oauth.auth-dir (or legacy auth-dir). Tokens stay here and remain writable for refresh.";
    };
    workingDirectory = mkOption {
      type = types.strMatching "/.+";
      example = "/home/alice";
      description = "Existing proxy working directory; preserve it when adopting the module.";
    };
    environmentFile = mkOption {
      type = types.nullOr (types.strMatching "/.+");
      default = null;
      description = "Runtime systemd EnvironmentFile, usually rendered by SOPS/agenix. Keep secrets here, never in Nix values.";
    };
    extraArgs = mkOption {
      type = types.listOf types.str;
      default = [];
      description = "Additional server arguments, for example --local-model for offline startup.";
    };
  };

  config = mkIf cfg.enable {
    systemd.services.cliproxyapi = {
      description = "CLIProxyAPI";
      wantedBy = ["multi-user.target"];
      wants = ["network-online.target"];
      after = ["network-online.target"];
      environment = {
        MANAGEMENT_STATIC_PATH = "${cfg.uiPackage}/share/cliproxy-ui";
        WRITABLE_PATH = "/var/lib/cliproxyapi";
      };
      # Fail closed rather than silently starting with a new/empty auth store.
      preStart = ''
        test -d ${lib.escapeShellArg cfg.credentialDirectory}
        actual=$(${lib.getExe pkgs.yq-go} -r '.oauth.auth-dir // .auth-dir' ${lib.escapeShellArg cfg.configFile})
        if [ "$actual" != ${lib.escapeShellArg cfg.credentialDirectory} ]; then
          echo "CLIProxyAPI auth-dir does not match credentialDirectory" >&2
          exit 1
        fi
      '';
      unitConfig = {
        StartLimitIntervalSec = 300;
        StartLimitBurst = 5;
      };
      serviceConfig = {
        User = cfg.user;
        WorkingDirectory = cfg.workingDirectory;
        ExecStart = lib.escapeShellArgs ([(lib.getExe cfg.package) "--config" cfg.configFile] ++ cfg.extraArgs);
        EnvironmentFile = lib.optional (cfg.environmentFile != null) cfg.environmentFile;
        StateDirectory = "cliproxyapi";
        StateDirectoryMode = "0700";
        Restart = "always";
        RestartSec = 5;
        UMask = "0077";
        CapabilityBoundingSet = "";
        LockPersonality = true;
        NoNewPrivileges = true;
        PrivateDevices = true;
        PrivateTmp = true;
        ProtectClock = true;
        ProtectControlGroups = true;
        ProtectHome = "read-only";
        ProtectHostname = true;
        ProtectKernelLogs = true;
        ProtectKernelModules = true;
        ProtectKernelTunables = true;
        ProtectProc = "invisible";
        ProtectSystem = "strict";
        ReadWritePaths = [cfg.credentialDirectory];
        RestrictAddressFamilies = ["AF_INET" "AF_INET6" "AF_UNIX"];
        RestrictNamespaces = true;
        RestrictRealtime = true;
        RestrictSUIDSGID = true;
        SystemCallArchitectures = "native";
      };
    };
  };
}
