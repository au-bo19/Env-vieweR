# Env vieweR

Env vieweR brings RStudio's Environment pane and data viewer to VS Code, for Python and Julia.

If you have used RStudio, you know the two parts that inspired it. The **Environment** pane always shows what your session holds. The **data viewer** that `View()` opens lets you scroll, sort and filter a data frame. Env vieweR does the same for the Python and Julia sessions you run in VS Code: terminal REPLs, the Native REPL, notebooks and the Interactive Window.

Your data stays in your session. The viewer reads only the rows on screen, so a table with tens of millions of rows opens as quickly as a small one.

**[Read the user guide](docs/USER-GUIDE.md)** to get started.

How it works: [design](docs/DESIGN.md) · [development](docs/DEVELOPMENT.md) · [security](docs/SECURITY.md) · [wire protocol](protocol/README.md) · [changelog](CHANGELOG.md)
