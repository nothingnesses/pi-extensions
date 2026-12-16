{ pkgs }:
let
  # This demo attaches to its own Chromium. Use the locked npm dependencies without the Playwright browser bundle.
  mcp = pkgs.playwright-mcp.overrideAttrs (_: { postInstall = ""; });
  fonts = pkgs.makeFontsConf { fontDirectories = [ pkgs.dejavu_fonts ]; };
  files = pkgs.runCommand "handover-files" {} ''
    mkdir -p $out/etc $out/bin
    printf '%s\n' 'root:x:0:0:root:/root:/bin/sh' 'agent:x:1000:1000:worker:/home/agent:/bin/sh' > $out/etc/passwd
    printf '%s\n' 'root:x:0:' 'agent:x:1000:' > $out/etc/group
    ln -s ${pkgs.bash}/bin/bash $out/bin/sh
    ln -s ${pkgs.coreutils}/bin/env $out/bin/env
    ln -s ${pkgs.nodejs}/bin/node $out/bin/node
    ln -s ${mcp}/bin/playwright-mcp $out/bin/playwright-mcp
    ln -s ${./phase.mjs} $out/bin/handover-phase.mjs
  '';
  start = pkgs.writeShellScriptBin "handover-desktop" ''
    set -eu
    umask 077
    export DISPLAY=:51
    export XDG_RUNTIME_DIR="$HOME/runtime"
    mkdir -m 700 -p "$XDG_RUNTIME_DIR" "$HOME/profile"
    ${pkgs.tigervnc}/bin/Xvnc "$DISPLAY" -geometry 1024x720 -depth 24 -desktop 'SmolVM handover rehearsal' \
      -noreset -nolisten tcp -rfbport -1 -rfbunixpath /workspace/viewer.sock -rfbunixmode 0600 \
      -SecurityTypes None -AcceptCutText=0 -SendCutText=0 -AcceptSetDesktopSize=0 \
      -fp ${pkgs.font-misc-misc}/share/fonts/X11/misc > /workspace/xserver.log 2>&1 &
    xp=$!
    for i in $(seq 1 50); do
      kill -0 "$xp" || exit 1
      if ${pkgs.xdpyinfo}/bin/xdpyinfo >/dev/null 2>&1; then break; fi
      sleep .2
    done
    ${pkgs.xdpyinfo}/bin/xdpyinfo >/dev/null
    ${pkgs.nodejs}/bin/node ${./page.mjs} ${./form.html} > /workspace/page.log 2>&1 &
    ${pkgs.nodejs}/bin/node --input-type=module -e '
      for (let i = 0; i < 50; i++) {
        if (await fetch("http://127.0.0.1:18180/").then(r => r.ok, () => false)) process.exit(0);
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      process.exit(1);
    '
    ${pkgs.openbox}/bin/openbox --sm-disable > /workspace/wm.log 2>&1 &
    exec ${pkgs.chromium}/bin/chromium --ozone-platform=x11 --user-data-dir="$HOME/profile" \
      --no-first-run --disable-sync --disable-background-networking --disable-extensions --disable-dev-shm-usage \
      --disable-gpu --no-default-browser-check --noerrdialogs --password-store=basic \
      --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 \
      --window-position=0,0 --window-size=1000,690 --app=http://127.0.0.1:18180/ > /workspace/chromium.log 2>&1
  '';
in pkgs.dockerTools.buildLayeredImage {
  name = "pi-handover-rehearsal";
  tag = "dummy-only";
  contents = [ files start ];
  fakeRootCommands = ''
    mkdir -p ./home/agent ./workspace ./tmp/.X11-unix
    chown 1000:1000 ./home/agent ./workspace
    chmod 1777 ./tmp ./tmp/.X11-unix
  '';
  config = {
    User = "1000:1000";
    WorkingDir = "/workspace";
    Cmd = [ "${pkgs.coreutils}/bin/timeout" "2h" "/bin/handover-desktop" ];
    Env = [ "HOME=/home/agent" "USER=agent" "LANG=C.UTF-8" "PATH=/bin:${pkgs.coreutils}/bin:${pkgs.bash}/bin:${pkgs.xkbcomp}/bin" "FONTCONFIG_FILE=${fonts}" "XKB_CONFIG_ROOT=${pkgs.xkeyboard-config}/share/X11/xkb" ];
  };
}
