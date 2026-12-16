{
  description = "Offline interactive Pi workers for Linux KVM";
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/e713fda5ec9fad59317d86214b1ee646a11896ea";
    pi.url = "github:earendil-works/pi/stable";
    smolvm-src = {
      url = "github:smol-machines/smolvm/f781582a609eefc10cc6c9364d89c173c3700ca6";
      flake = false;
    };
  };
  outputs = { nixpkgs, pi, smolvm-src, ... }:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs { inherit system; };
      smolvm = pkgs.callPackage "${smolvm-src}/nix/smolvm.nix" { };
      piPackage = pi.packages.${system}.default;
      image = import ./image.nix { inherit pkgs nixpkgs piPackage; };
      desktopImage = import ./handover/image.nix { inherit pkgs; };
      handover = pkgs.writeShellScriptBin "pi-handover" ''
        export PI_HANDOVER_CLI="$0"
        export PI_WORKER_SMOLVM=${smolvm}/bin/smolvm
        export PI_HANDOVER_IMAGE=${desktopImage}
        export PI_HANDOVER_VIEWER=${pkgs.tigervnc}/bin/vncviewer
        exec ${pkgs.python3}/bin/python3 -I -c 'import sys; sys.path.insert(0, "${./.}"); from handover.desktop import main; main()' "$@"
      '';
      launcher = pkgs.writeShellScriptBin "pi-worker" ''
        export PI_WORKER_SMOLVM=${smolvm}/bin/smolvm
        export PI_WORKER_IMAGE=${image}
        export PI_WORKER_ZELLIJ_CONFIG=${./zellij.kdl}
        export PATH="${pkgs.zellij}/bin:$PATH"
        exec ${pkgs.python3}/bin/python3 -I ${./manager.py} "$@"
      '';
      handoverTest = pkgs.writeShellScriptBin "rehearse-handover" ''
        exec ${pkgs.python3}/bin/python3 -I -c 'import sys; sys.path.insert(0, "${./.}"); from handover.rehearse import main; main(sys.argv[1])' ${handover}/bin/pi-handover
      '';
      rehearse = pkgs.writeShellScriptBin "rehearse" ''
        exec ${pkgs.python3}/bin/python3 -I ${./rehearse.py} ${launcher}/bin/pi-worker ${smolvm}/bin/smolvm ${piPackage}/bin/pi ${pkgs.zellij}/bin/zellij
      '';
    in {
      packages.${system} = {
        inherit smolvm image launcher;
        default = launcher;
        handover-image = desktopImage;
        inherit handover;
        handover-viewer = pkgs.tigervnc;
      };
      apps.${system} = {
        default = { type = "app"; program = "${launcher}/bin/pi-worker"; meta.description = "Manage offline interactive Pi guests"; };
        handover = { type = "app"; program = "${handover}/bin/pi-handover"; meta.description = "Hand over an offline dummy form in a guest"; };
        rehearse-handover = { type = "app"; program = "${handoverTest}/bin/rehearse-handover"; meta.description = "Check a guest viewer handover and return of control"; };
        rehearse = { type = "app"; program = "${rehearse}/bin/rehearse"; meta.description = "Test two guest conversations and recover both results"; };
      };
    };
}
