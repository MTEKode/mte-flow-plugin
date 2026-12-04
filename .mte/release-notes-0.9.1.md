# MTE Flow 0.9.1

## Models of another machine for a New workspace

With **New workspace** and a repo on a paired Orca server, the model selectors showed only the built-in list (`fable`, `opus`, `sonnet`, `haiku`). The panel gave Orca no place on that machine to open the terminal that runs `mte models`.

- **Now:** the panel points at the picked repo's own checkout there (`path:<repo>`), so that machine's `~/.mte/models.json` ids are listed.
- **Needs:** mte >= 0.9.0 on that machine.
- **Not verified:** this path was checked on one machine only (Orca accepts the `path:` selector and the terminal returns the ids). It has not been run from a second machine against a paired server.

Engine unchanged from 0.9.0. Version sites are aligned at **0.9.1**.
