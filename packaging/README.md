# Linux packaging

Files in this directory are used by `install.sh` and can also be installed by hand.

| File | Purpose |
|---|---|
| `imvt.service` | systemd unit template. `install.sh --service` fills in the paths and listen address. |
| `imvt.desktop` | Desktop launcher that opens the web UI at http://127.0.0.1:8080/ with `xdg-open`. |

`install.sh` also installs the SUMO microsimulator by default (apt, dnf or pacman, with sudo when not root). Pass `--no-sumo` to skip it.

## systemd service

```sh
sudo ./install.sh --service                      # system unit, runs as a dynamic user
./install.sh --service --listen 127.0.0.1:8080   # user unit (no root needed)
```

The system unit runs as a transient `DynamicUser` with `ProtectSystem=strict`, `PrivateTmp`,
`NoNewPrivileges` and a restricted syscall filter. Its state lives in `/var/lib/imvt` and the OpenStreetMap response cache in `/var/cache/imvt`
(`~/.cache/imvt` for the user unit).
The user unit is started with `systemctl --user`; to keep it running after logout,
run `loginctl enable-linger "$USER"`.

By default the service listens on `127.0.0.1:8080`. Pass `--listen 0.0.0.0:8080` only if
you have put the service behind something that handles authentication.

## Desktop launcher

```sh
sudo ./install.sh --desktop   # system-wide: /usr/share/applications and /usr/share/icons/hicolor
./install.sh --desktop        # per user: ~/.local/share/applications and ~/.local/share/icons/hicolor
```

`--desktop` installs `imvt.desktop` plus the icons `imvt/web/img/icon-512.png` (512x512 apps)
and `imvt/web/img/icon.svg` (scalable apps), and refreshes the icon and desktop caches when the
tools are present. `--uninstall` removes them again.

To install by hand instead, copy `packaging/imvt.desktop` to `~/.local/share/applications/` and
the icons into `~/.local/share/icons/hicolor/512x512/apps/imvt.png` and
`~/.local/share/icons/hicolor/scalable/apps/imvt.svg`.

## Uninstall

```sh
sudo ./install.sh --uninstall     # system install
./install.sh --uninstall          # user install
```
