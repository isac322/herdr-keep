{
  description = "herdr-keepd daemon, schema-versioned WebSocket SDK, and Herdr Keep workspace skin for Herdr";

  inputs = {
    nixpkgs.url = "git+https://github.com/NixOS/nixpkgs.git?ref=nixpkgs-unstable&shallow=1";
  };

  outputs =
    { self, nixpkgs }:
    let
      supportedSystems = [
        "aarch64-darwin"
        "x86_64-darwin"
        "aarch64-linux"
        "x86_64-linux"
      ];
      forAllSystems = nixpkgs.lib.genAttrs supportedSystems;
      schemaInfo = builtins.fromJSON (builtins.readFile ./protocol/schema_version.json);
      daemonVersion = schemaInfo.server.release_version;
      clientVersion = schemaInfo.client.release_version;

      mkHerdrKeepd =
        pkgs:
        let
          inherit (pkgs) lib;
        in
        pkgs.rustPlatform.buildRustPackage {
          pname = "herdr-keepd";
          version = daemonVersion;

          src = lib.fileset.toSource {
            root = ./.;
            fileset = lib.fileset.unions [
              ./LICENSE
              ./protocol/agents.json
              ./protocol/schema_version.json
              ./protocol/session_semantics.json
              ./protocol/session_transitions.golden.json
              ./server/Cargo.toml
              ./server/Cargo.lock
              ./server/build.rs
              ./server/src
            ];
          };

          cargoRoot = "server";
          buildAndTestSubdir = "server";
          cargoLock.lockFile = ./server/Cargo.lock;

          nativeBuildInputs = [ pkgs.pkg-config ];

          buildInputs = [
            pkgs.sqlite
          ] ++ lib.optionals pkgs.stdenv.hostPlatform.isDarwin [
            pkgs.libiconv
          ];

          nativeCheckInputs = [ pkgs.git ];

          preCheck = ''
            export HOME="$(mktemp -d)"
          '';
          doCheck = true;
          doInstallCheck = pkgs.stdenv.buildPlatform.canExecute pkgs.stdenv.hostPlatform;
          installCheckPhase = ''
            runHook preInstallCheck
            "$out/bin/herdr-keepd" version --json | grep -qF '"schema_range"'
            runHook postInstallCheck
          '';

          meta = {
            description = "Stateful sidecar daemon, SQLite store, background workers, and SSH hub for herdr-keep";
            license = lib.licenses.mit;
            mainProgram = "herdr-keepd";
            platforms = supportedSystems;
          };
        };

      mkClientBundle =
        pkgs: herdr-keepd:
        let
          inherit (pkgs) lib;
        in
        pkgs.stdenvNoCC.mkDerivation {
          pname = "herdr-keep-client";
          version = clientVersion;

          src = lib.fileset.toSource {
            root = ./.;
            fileset = lib.fileset.unions [
              ./LICENSE
              ./README.md
              ./RECIPE.md
              ./package.json
              ./tsconfig.json
              ./manifest.json
              ./protocol
              ./layouts
              ./themes
              ./types
              ./mods
              ./src
              ./config
              ./agent-hooks
              ./bin
              ./scripts
            ];
          };

          nativeBuildInputs = [
            pkgs.makeWrapper
            pkgs.bun
          ];

          buildPhase = ''
            runHook preBuild
            HOME="$TMPDIR" bun scripts/build.ts
            runHook postBuild
          '';

          installPhase = ''
            runHook preInstall
            mkdir -p "$out/share/herdr-keep/src" "$out/share/herdr-keep/mods" "$out/bin"
            cp -R manifest.json protocol layouts themes config agent-hooks bin scripts README.md RECIPE.md LICENSE "$out/share/herdr-keep/"
            cp dist/src/*.js "$out/share/herdr-keep/src/"
            rm -f "$out/share/herdr-keep/src/keep_ui_bridge.js"
            cp -R src/icons "$out/share/herdr-keep/src/"
            for m in dist/mods/*; do
              name=$(basename "$m")
              mkdir -p "$out/share/herdr-keep/mods/$name"
              cp "$m"/*.js "$out/share/herdr-keep/mods/$name/"
            done
            rm -f "$out/share/herdr-keep/scripts/build.ts"

            cat > "$out/bin/herdr-keep-install" <<EOF
            #!/bin/sh
            set -eu
            use_prebuilt=1
            for arg in "\$@"; do
              case "\$arg" in
                --use-path-daemon|--prebuilt-bin|--prebuilt-bin=*) use_prebuilt=0 ;;
              esac
            done
            if [ "\$use_prebuilt" -eq 1 ]; then
              exec ${pkgs.python3}/bin/python3 "$out/share/herdr-keep/scripts/install.py" --prebuilt-bin "${herdr-keepd}/bin/herdr-keepd" "\$@"
            else
              exec ${pkgs.python3}/bin/python3 "$out/share/herdr-keep/scripts/install.py" "\$@"
            fi
            EOF
            sed -i 's/^            //' "$out/bin/herdr-keep-install"
            chmod 0755 "$out/bin/herdr-keep-install"
            wrapProgram "$out/bin/herdr-keep-install" \
              --prefix PATH : ${lib.makeBinPath [ pkgs.python3 pkgs.coreutils ]}

            cat > "$out/bin/herdr-keep-uninstall" <<EOF
            #!/bin/sh
            set -eu
            exec ${pkgs.python3}/bin/python3 "$out/share/herdr-keep/scripts/uninstall.py" "\$@"
            EOF
            sed -i 's/^            //' "$out/bin/herdr-keep-uninstall"
            chmod 0755 "$out/bin/herdr-keep-uninstall"
            wrapProgram "$out/bin/herdr-keep-uninstall" \
              --prefix PATH : ${lib.makeBinPath [ pkgs.python3 ]}
            runHook postInstall
          '';

          meta = {
            description = "Herdr Keep workspace mods, themes, layouts, and installer";
            license = lib.licenses.mit;
            mainProgram = "herdr-keep-install";
            platforms = supportedSystems;
          };
        };
    in
    {
      overlays.default = final: _prev: rec {
        herdr-keepd = mkHerdrKeepd final;
        herdr-keep-client = mkClientBundle final herdr-keepd;
      };

      packages = forAllSystems (
        system:
        let
          pkgs = import nixpkgs { inherit system; };
          herdr-keepd = mkHerdrKeepd pkgs;
          herdr-keep-client = mkClientBundle pkgs herdr-keepd;
        in
        {
          default = herdr-keepd;
          inherit herdr-keepd herdr-keep-client;
        }
      );

      apps = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          outPkgs = self.packages.${system};
        in
        {
          default = {
            type = "app";
            program = pkgs.lib.getExe outPkgs.herdr-keepd;
          };
          herdr-keepd = {
            type = "app";
            program = pkgs.lib.getExe outPkgs.herdr-keepd;
          };
          install-client = {
            type = "app";
            program = "${outPkgs.herdr-keep-client}/bin/herdr-keep-install";
          };
          uninstall-client = {
            type = "app";
            program = "${outPkgs.herdr-keep-client}/bin/herdr-keep-uninstall";
          };
        }
      );

      homeManagerModules.herdr-keepd =
        {
          config,
          lib,
          pkgs,
          ...
        }:
        let
          cfg = config.services.herdr-keepd;
          systemPkg = self.packages.${pkgs.stdenv.hostPlatform.system}.herdr-keepd;
          exePath = lib.getExe cfg.package;
          serviceEnvPath = lib.concatStringsSep ":" [
            "/etc/profiles/per-user/${config.home.username}/bin"
            "${config.home.homeDirectory}/.nix-profile/bin"
            "/run/current-system/sw/bin"
            "/opt/homebrew/bin"
            "/usr/bin"
            "/bin"
            "/usr/sbin"
            "/sbin"
          ];
        in
        {
          options.services.herdr-keepd = {
            enable = lib.mkEnableOption "herdr-keepd background daemon for herdr-keep";

            package = lib.mkOption {
              type = lib.types.package;
              default = systemPkg;
              description = "The herdr-keepd package to install and run.";
            };

            session = lib.mkOption {
              type = lib.types.str;
              default = "default";
              description = "herdr-keepd session name passed to --session.";
            };
          };

          config = lib.mkIf cfg.enable {
            home.packages = [ cfg.package ];

            launchd.agents.herdr-keepd = lib.mkIf pkgs.stdenv.hostPlatform.isDarwin {
              enable = true;
              config = {
                ProgramArguments = [
                  exePath
                  "serve"
                  "--session"
                  cfg.session
                ];
                EnvironmentVariables = {
                  PATH = serviceEnvPath;
                };
                KeepAlive = true;
                RunAtLoad = true;
                ProcessType = "Interactive";
                StandardOutPath = "${config.home.homeDirectory}/Library/Logs/herdr-keepd.log";
                StandardErrorPath = "${config.home.homeDirectory}/Library/Logs/herdr-keepd.log";
              };
            };

            systemd.user.services.herdr-keepd = lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
              Unit = {
                Description = "herdr-keepd daemon for herdr-keep";
                After = [ "network.target" ];
              };
              Service = {
                ExecStart = "${exePath} serve --session ${cfg.session}";
                Restart = "on-failure";
                RestartSec = 2;
                Environment = [ "PATH=${serviceEnvPath}" ];
              };
              Install = {
                WantedBy = [ "default.target" ];
              };
            };
          };
        };

      devShells = forAllSystems (
        system:
        let
          pkgs = import nixpkgs { inherit system; };
        in
        {
          default = pkgs.mkShell {
            packages = [
              pkgs.cargo
              pkgs.rustc
              pkgs.bun
              pkgs.biome
              pkgs.python3
            ]
            ++ pkgs.lib.optionals pkgs.stdenv.hostPlatform.isDarwin [ pkgs.libiconv ];
          };
        }
      );
    };
}
