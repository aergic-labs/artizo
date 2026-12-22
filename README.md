# Artizo Dev Containers

<!-- BEGIN:intro -->
Open any folder inside a Docker container with a full development environment
powered by [devcontainer.json](https://containers.dev).

Reduces friction when developing for linux-centric targets on Windows or macOS.
<!-- END:intro -->

## Supported editors

- Running [Kiro](https://kiro.dev)? Install [Artizo for Kiro](https://open-vsx.org/extension/aergic/artizo-kiro).
- Anything else? Install [Artizo for VSCodium](https://open-vsx.org/extension/aergic/artizo-vscodium).
  Supports: VSCodium, code-oss / VSCode-OSS, Trae, Devin, Antigravity, Qoder, IBM Bob, and other VS Code forks.

## Features

<!-- BEGIN:features-head -->
- **SSH remotes** - open folders on a remote SSH host and run
devcontainers from there. Artizo installs itself onto the remote
on first connect.
- **Container provisioning** - image, Dockerfile, or Docker Compose
- **WSL Containers (wslc)** - on Windows, run devcontainers under WSL
  without Docker Desktop
- **Server download** - auto-detects the correct REH server tarball
  URL per fork from `product.json`, with checksum verification
  (sidecar or manifest, sha256/md5) before installation. A
  configuration wizard (`Artizo: Configure Server Download`) lets you
  override with a custom template, pick a fork preset, test the URL,
  and configure checksum sources.
<!-- END:features-head -->
- **AI-assisted setup** - create, update, or repair devcontainer.json
<!-- BEGIN:features-tail -->
- **JSON repair** - auto-fix syntax errors in broken config files
- **Sidebar panel** - toggle GPU, privileged mode, mounts, ports, extensions
- **Container lifecycle** - start, stop, rebuild, remove
- **Port forwarding** - auto-detect and forward container ports
- **Extension install** - install extensions from devcontainer.json
config into the container
- **Extension mirroring** - copy locally-installed extensions onto SSH
remotes during setup
- **SSH agent forwarding** - use host SSH keys inside the container
- **Git config copy** - mirror host `.gitconfig` into the container
- **Zygos integration** - when [Zygos](https://github.com/aergic-labs/zygos)
  is installed as the remote-ssh plugin, Artizo uses its ExecServer API to
  connect to devcontainers without a second SSH authentication or
  password prompt
<!-- END:features-tail -->

## Why

Microsoft's Dev Containers extension is terrific, but closed-source and locked to
the official VS Code IDE.

Artizo Dev Containers does the same for Kiro and VSCodium (plus other VS Code
forks via the VSCodium build), using the open-source `@devcontainers/cli` and
reimplementing the IDE integration layer from scratch.

## Requirements

<!-- BEGIN:requirements-tail -->
- Docker CLI client (`docker`)
  - Alternatives like Podman or Rancher work too, provided their
    optional Docker CLI compatibility packages are installed and working.
  - On Windows, [wslc](https://learn.microsoft.com/en-us/windows/wsl/wsl-container)
    (WSL Containers CLI) runs devcontainers without Docker Desktop.
    Must be installed and working. Enable **Use Wslc If Installed** in
    settings to use it.

Everything else is bundled with the extension.
<!-- END:requirements-tail -->

<!-- BEGIN:configuration -->
## Configuration

| Setting | Default | Description |
|---------|---------|-------------|
| `artizo.dockerPath` | `docker` | Path to the Docker executable on the local machine. |
| `artizo.dockerRemotePath` | `docker` | Path to the Docker executable on the remote SSH host. Used when Artizo drives Docker on the remote through the ExecServer. |
| `artizo.wslcPath` | `wslc` | Path to the wslc (WSL Containers CLI) executable. Probed on Windows when **Use Wslc If Installed** is on. |
| `artizo.useWslcIfInstalled` | `false` | On Windows, prefer wslc over Docker for devcontainer provisioning. wslc has no Compose runtime and cannot bind-mount WSL host paths; uncheck for those projects. |
| `artizo.useLegacyBuilder` | `false` | Build devcontainers with the legacy Docker builder instead of BuildKit. Slower, and BuildKit build contexts are not used. |
| `artizo.copyGitConfig` | `true` | Copy host `.gitconfig` into dev containers. |
| `artizo.dotfiles.repository` | `""` | Dotfiles repository URL to clone into containers. |
| `artizo.dotfiles.installCommand` | `""` | Command to run after cloning dotfiles. |
| `artizo.dotfiles.targetPath` | `~/dotfiles` | Target path for dotfiles inside the container. |
| `artizo.logLevel` | `info` | Output channel log level: `info`, `debug`, `trace`. |
| `artizo.fileLog` | `false` | Append logs to one file in the platform state directory so logs survive an SSH window close. |
| `artizo.remote.ssh.mirrorExtensions` | `false` | Copy locally-installed extensions to the SSH remote host during setup. |
| `artizo.serverDownload` | `{}` | Server download config. Use the wizard (**Artizo: Configure Server Download**) instead of editing directly. |
<!-- END:configuration -->

## License

<!-- BEGIN:license -->
GNU Affero General Public License v3.0 (AGPL-3.0). See [LICENSE](LICENSE) for
the full text.

Commercial licensing: contact@aergic.com

© 2026 Aergic Labs, LLC | [aergic.com](https://aergic.com)
<!-- END:license -->
