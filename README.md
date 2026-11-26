# Tandem

A pixel editor that you and your agents paint in at the same time. Zero dependencies (Node 20+).

```sh
npm start                                  # http://localhost:7480 (--port, --data, --host 0.0.0.0 to share on the LAN)
npm test                                   # API tests on a throwaway server
bin/tandem help                            # CLI for agents and scripts
```

- A project is a folder of **sprites** (`data/docs/<id>.json`), each with its own size and palette.
- Pixels store a **palette slot**, so changing a colour recolours everywhere it is used. Palettes load from Lospec.
- **References** (`data/refs/`) show beside the canvas or trace on top of it, and move.
- Browsers get live edits over Server-Sent Events; people and agents write through the same HTTP API.
- The canvas works from the keyboard: arrows move, Space paints.

Agent notes: `AGENTS.md` (also served at `/AGENTS.md`). The roadmap: `TASKS.md`.
