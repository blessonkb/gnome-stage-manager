# Offline tests

Run `make test` with Node.js. The custom checks exercise thumbnail proportions, size limits, opacity and the order of cards after switching windows.

Use `make test-upstream` to check compatibility with the inherited 2.1.1 suite. This comparison has known failures on the custom build. It assumes different card geometry, layout controls and window handling. To run that suite against its matching version, use a separate checkout of [7bb5942](https://github.com/blessonkb/gnome-stage-manager/tree/7bb5942e207df4553e5b9b740e3505d713ec9182) and run `make test` there.

For a visual check in GNOME Shell, open a maximized window and a small window. In All Windows mode, select the small window and check that it keeps its position and size. The previous window should appear last in its workspace section. Move the pointer across the cards and check that icons stay upright and magnification follows the pointer.
