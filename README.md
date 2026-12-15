# Stage Manager Custom

A GNOME Shell extension for switching windows from a strip of live previews along the left, right or bottom edge of your desktop.

This is an independent fork of [GNOME Stage Manager](https://github.com/itsDigvijaysing/gnome-stage-manager) by [@itsDigvijaysing](https://github.com/itsDigvijaysing) and contributors. Thank you for building the window grouping, preview and sidebar features this fork builds on.

## What changed

- **Window previews** keep the proportions of each window. In the vertical sidebar, maximized windows set the upper size limit. App icons stay upright and overlap the lower corner.
- **Hover magnification** follows the pointer across cards and workspace headings. Nearby cards move with it, and the thumbnail straightens as you hover.
- **Window switching** in All Windows mode keeps the other cards in order. The window you leave returns to the bottom of its workspace section. Selecting a small window restores it at its existing size and position.
- **Appearance controls** let you adjust card size, magnification, opacity and perspective. This version focuses on the Stack layout and leaves Arc out of Preferences.

## Install from source

You need GNOME Shell, Git, Make and `glib-compile-schemas`. On Ubuntu the schema compiler is in `libglib2.0-bin`. Disable the original Stage Manager extension first to avoid running two sidebars.

```sh
git clone https://github.com/blessonkb/gnome-stage-manager.git
cd gnome-stage-manager
make install
```

Sign out and back in. Then enable the extension and open its preferences.

```sh
gnome-extensions enable stage-manager-custom@local
gnome-extensions prefs stage-manager-custom@local
```

Choose **Behavior → Card Grouping → All Windows** for individual window cards across workspaces. Open **Appearance** to tune **Card Size** and **Magnification**.

## Build and test

- `make pack` creates `dist/stage-manager-custom@local.shell-extension.zip`.
- `make test` runs the [offline checks](tests/README.md) with Node.js. Rendering and animation still need a GNOME Shell session.

## Version and license

[@blessonkb](https://github.com/blessonkb) adapted [version 2.0.4](https://github.com/itsDigvijaysing/gnome-stage-manager/tree/0715cfd6fc1dc437b16897543ef2c76d1d3b73ef) on 15 December 2026. The custom build is `2.0.4.custom.3`. The fork also retains upstream 2.1.1 in its Git history.

Released under the GNU General Public License, version 3 or later. See the [copyright notice](LICENSE) and [full license](COPYING).
