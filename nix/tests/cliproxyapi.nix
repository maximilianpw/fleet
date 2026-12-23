# Disposable backend + Nginx, with no internet or real secrets.
{
  pkgs,
  module,
  quotaModule,
}:
pkgs.testers.runNixOSTest {
  name = "cliproxyapi";
  nodes.machine = {
    config,
    lib,
    ...
  }: {
    imports = [module quotaModule];
    users.users.alice.isNormalUser = true;
    services.cliproxyapi = {
      enable = true;
      user = "alice";
      workingDirectory = "/home/alice";
      credentialDirectory = "/home/alice/.cli-proxy-api";
      configFile = "/run/proxy/config.yaml";
      environmentFile = "/run/proxy/backend.env";
      extraArgs = ["--local-model"];
    };
    # Start only after the test prepares the pre-existing runtime files.
    systemd.services.cliproxyapi.wantedBy = lib.mkForce [];
    services.cliproxyapi-quota = {
      enable = true;
      user = "alice";
      credentialDirectory = "/home/alice/.cli-proxy-api";
    };
    services.nginx = {
      enable = true;
      virtualHosts.localhost = {
        listen = [
          {
            addr = "127.0.0.1";
            port = 8320;
          }
        ];
        locations."= /management.html".alias = "${config.services.cliproxyapi.uiPackage}/share/cliproxy-ui/management.html";
        locations."/v8/management/".proxyPass = "http://127.0.0.1:8317";
      };
    };
    environment.systemPackages = [pkgs.curl pkgs.jq];
  };

  testScript = ''
    import json
    import shlex

    machine.start()
    machine.wait_for_unit("multi-user.target")

    def write(path, text):
        machine.succeed(f"printf %s {shlex.quote(text)} > {shlex.quote(path)}")

    base = "http://127.0.0.1:8320/v8/management"
    auth = "-H 'Authorization: Bearer fixture-management'"

    def api(path):
        return json.loads(machine.succeed(f"curl -fsS {auth} '{base}{path}'"))

    machine.succeed("install -d -m 700 /run/proxy", "install -d -m 700 -o alice /home/alice/.cli-proxy-api")
    config_text = """config-version: 8
    server: {host: 127.0.0.1, port: 8317}
    management: {allow-remote: true, disable-auto-update-panel: true}
    oauth: {auth-dir: /home/alice/.cli-proxy-api}
    access: {api-keys: [fixture-api]}
    """
    write("/run/proxy/config.yaml", config_text)
    write("/run/proxy/backend.env", "MANAGEMENT_PASSWORD=fixture-management\n")
    write("/home/alice/.cli-proxy-api/codex.json", json.dumps({"type": "codex", "access_token": "fixture-token", "refresh_token": "fixture-refresh", "custom_metadata": "preserve-me", "disabled": True}))
    machine.succeed("chown alice /run/proxy /run/proxy/config.yaml /home/alice/.cli-proxy-api/codex.json", "chmod 400 /run/proxy/*")
    machine.succeed("chmod 600 /home/alice/.cli-proxy-api/codex.json")
    original = json.loads(machine.succeed("cat /home/alice/.cli-proxy-api/codex.json"))

    with subtest("startup leaves the credentials in place"):
        machine.succeed("systemctl start cliproxyapi")
        machine.wait_for_open_port(8317)
        machine.wait_until_succeeds(f"curl -fsS {auth} '{base}/credentials'")
        credentials = api("/credentials")["files"]
        assert len(credentials) == 1, credentials
        account = credentials[0]["auth_index"]
        assert credentials[0]["name"] == "codex.json", credentials
        for prop, want in [
            ("CapabilityBoundingSet", ""),
            ("PrivateDevices", "yes"),
            ("ProtectKernelTunables", "yes"),
            ("RestrictNamespaces", "yes"),
        ]:
            got = machine.succeed(f"systemctl show -P {prop} cliproxyapi").strip()
            assert got == want, f"{prop}: {got!r}"
        # The backend atomically canonicalizes Codex JSON and tightens its mode;
        # preserve every data field and the path, not formatting or the inode.
        assert json.loads(machine.succeed("cat /home/alice/.cli-proxy-api/codex.json")) == original
        ownership = machine.succeed("stat -c '%U %a' /home/alice/.cli-proxy-api/codex.json").strip()
        assert ownership == "alice 600", ownership
        machine.succeed("curl -fsS http://127.0.0.1:8320/management.html > /tmp/ui.html", "cmp /tmp/ui.html " + machine.succeed("systemctl show -P Environment cliproxyapi | tr ' ' '\n' | sed -n 's/^MANAGEMENT_STATIC_PATH=//p'").strip() + "/management.html")

    with subtest("management needs its key and only loopback listens"):
        assert machine.succeed(f"curl -s -o /dev/null -w '%{{http_code}}' '{base}/credentials'").strip() == "401"
        listeners = machine.succeed("ss -Htln '( sport = :8317 )' | awk '{print $4}'").split()
        assert listeners == ["127.0.0.1:8317"], listeners

    with subtest("auth directory remains writable through the management API"):
        payload = json.dumps({"type": "claude", "access_token": "fixture-second", "disabled": True})
        machine.succeed(f"curl -fsS {auth} -H 'Content-Type: application/json' --data {shlex.quote(payload)} '{base}/credentials?name=second.json'")
        machine.succeed("test -f /home/alice/.cli-proxy-api/second.json")
        assert len(api("/credentials")["files"]) == 2

    with subtest("restart preserves identities and original auth data"):
        machine.succeed("systemctl restart cliproxyapi")
        machine.wait_until_succeeds(f"curl -fsS {auth} '{base}/credentials'")
        files = api("/credentials")["files"]
        assert len(files) == 2 and any(c["auth_index"] == account for c in files), files
        assert json.loads(machine.succeed("cat /home/alice/.cli-proxy-api/codex.json")) == original
        machine.wait_for_unit("cliproxyapi-quota.service")
        assert machine.succeed("curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8318/quota/v1/xai").strip() == "404"

    with subtest("a mismatched auth path fails closed without creating a replacement"):
        machine.succeed("systemctl stop cliproxyapi", "chmod 600 /run/proxy/config.yaml")
        write("/run/proxy/config.yaml", config_text.replace("/home/alice/.cli-proxy-api", "/home/alice/wrong-auth"))
        machine.fail("systemctl start cliproxyapi")
        machine.succeed("test ! -e /home/alice/wrong-auth", "systemctl stop cliproxyapi")
  '';
}
