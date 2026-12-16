self:
{
  config,
  pkgs,
  lib,
  ...
}:
let
  cfg = config.programs.pi-extensions;
  packages = self.packages.${pkgs.stdenv.hostPlatform.system};
  root =
    if cfg.developmentDirectory == null then
      packages.default
    else
      config.lib.file.mkOutOfStoreSymlink cfg.developmentDirectory;
  entries = builtins.attrNames (builtins.readDir ../config/extensions);
in
{
  options.programs.pi-extensions = {
    enable = lib.mkEnableOption "Pi extensions";
    extensions = lib.mkOption {
      type = lib.types.listOf (lib.types.enum (lib.remove "lib" entries));
      default = lib.remove "lib" entries;
      description = "Extension file or directory names to install.";
    };
    chromium = lib.mkOption {
      type = lib.types.nullOr lib.types.package;
      default = pkgs.chromium;
      description = "Chromium package, or null to use a browser already on PATH.";
    };
    developmentDirectory = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Absolute local checkout path for live edits. The default uses the locked package.";
    };
  };
  config = lib.mkIf cfg.enable {
    home.file = lib.listToAttrs (
      map (
        name:
        lib.nameValuePair ".pi/agent/extensions/${name}" {
          source = "${root}/config/extensions/${name}";
        }
      ) ([ "lib" ] ++ cfg.extensions)
    );
    home.packages =
      lib.optionals (builtins.elem "playwright-mcp.ts" cfg.extensions) (
        [ packages.playwright-mcp ] ++ lib.optional (cfg.chromium != null) cfg.chromium
      )
      ++ lib.optional (builtins.elem "rust-analyzer.ts" cfg.extensions) pkgs.rust-analyzer
      ++ lib.optional (builtins.elem "notifications" cfg.extensions) pkgs.libnotify;
  };
}
