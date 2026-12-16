{ pkgs, nixpkgs, piPackage }:
let
  seed = pkgs.closureInfo { rootPaths = [ pkgs.hello ]; };
  models = pkgs.writeText "fixture-models.json" (builtins.toJSON {
    providers.local-fixture = {
      baseUrl = "http://127.0.0.1:18181/v1";
      api = "openai-completions";
      apiKey = "unused-offline-placeholder";
      models = [{ id = "fixture"; name = "Offline receipt fixture"; }];
    };
  });
  registry = pkgs.writeText "worker-registry.json" (builtins.toJSON {
    version = 2;
    flakes = [{ from = { type = "indirect"; id = "nixpkgs"; }; to = { type = "path"; path = "${nixpkgs.outPath}"; }; }];
  });
  files = pkgs.runCommand "worker-files" { } ''
    mkdir -p $out/etc/nix
    printf '%s\n' 'root:x:0:0:root:/root:/bin/sh' 'agent:x:1000:1000:worker:/home/agent:/bin/sh' > $out/etc/passwd
    printf '%s\n' 'root:x:0:' 'agent:x:1000:' > $out/etc/group
    printf '%s\n' 'experimental-features = nix-command flakes' 'build-users-group =' 'sandbox = false' 'flake-registry =' > $out/etc/nix/nix.conf
    ln -s ${registry} $out/etc/nix/registry.json
  '';
  boot = pkgs.writeShellScriptBin "worker-boot" ''
    set -eu
    umask 077
    cd /workspace
    mkdir -p "$HOME/.pi/agent" "$HOME/nix-store"
    ln -sfn ${models} "$HOME/.pi/agent/models.json"
    if ! nix-store --check-validity ${pkgs.hello} >/dev/null 2>&1; then
      mkdir -p "$HOME/nix-store/nix/store"
      while read -r path; do
        cp -a --no-preserve=ownership "$path" "$HOME/nix-store/nix/store/"
      done < ${seed}/store-paths
      nix-store --load-db < ${seed}/registration
    fi
    exec ${pkgs.nodejs}/bin/node ${./fixture.mjs}
  '';
  bin = pkgs.buildEnv {
    name = "worker-tools";
    pathsToLink = [ "/bin" ];
    paths = with pkgs; [ bashInteractive coreutils findutils gnugrep gitMinimal ripgrep nix piPackage boot ];
  };
in pkgs.dockerTools.buildLayeredImage {
  name = "pi-worker-offline";
  tag = "fixture";
  contents = [ bin files ];
  includeNixDB = true;
  fakeRootCommands = ''
    mkdir -p ./home/agent ./workspace ./tmp
    chown 1000:1000 ./home/agent ./workspace
    chown -R 1000:1000 ./nix/var
    chmod 1777 ./tmp
  '';
  config = {
    User = "1000:1000";
    WorkingDir = "/workspace";
    Cmd = [ "/bin/worker-boot" ];
    Env = [ "HOME=/home/agent" "USER=agent" "PATH=/bin" "SHELL=/bin/bash" "LANG=C.UTF-8" "PI_OFFLINE=1" "PI_TELEMETRY=0" "NIX_REMOTE=local?root=/home/agent/nix-store" "SSL_CERT_FILE=${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt" ];
  };
}
