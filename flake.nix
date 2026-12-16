{
  description = "Pi extensions and a locked Playwright MCP server";
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/e713fda5ec9fad59317d86214b1ee646a11896ea";
    pi.url = "github:earendil-works/pi/stable";
  };
  outputs =
    {
      self,
      nixpkgs,
      pi,
      ...
    }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
      modules =
        npmRoot:
        pkgs.importNpmLock.buildNodeModules {
          inherit npmRoot;
          nodejs = pkgs.nodejs;
          derivationArgs.npmFlags = [ "--ignore-scripts" ];
        };
      runtime = modules ./nix/playwright;
      server = pkgs.writeShellScriptBin "playwright-mcp" ''
        exec ${pkgs.nodejs}/bin/node ${runtime}/node_modules/@playwright/mcp/cli.js "$@"
      '';
      extensions = pkgs.runCommand "pi-extensions" { } ''
        mkdir -p $out/config
        cp -r ${./config/extensions} $out/config/extensions
        cp ${./package.json} $out/package.json
        cp ${./LICENSE.md} $out/LICENSE.md
        ln -s ${modules ./.}/node_modules $out/node_modules
      '';
    in
    {
      packages.${system} = {
        default = extensions;
        playwright-mcp = server;
        test-pi = pi.packages.${system}.default;
        test-node = pkgs.nodejs;
        test-chromium = pkgs.chromium;
      };
      checks.${system} = {
        inherit extensions;
        server = pkgs.runCommand "playwright-version" { } ''
          ${server}/bin/playwright-mcp --version | grep -F '${
            (builtins.fromJSON (builtins.readFile ./nix/playwright/package.json)).dependencies."@playwright/mcp"
          }'
          touch $out
        '';
      };
      homeManagerModules.default = import ./nix/home-manager.nix self;
    };
}
