# Tandem

A pixel editor that you and an agent paint in at the same time. Zero dependencies (Node 20+).

```sh
node server.js --size 32x32                # http://localhost:7480 (--port, --data)
open "http://localhost:7480/?size=64x48"   # the link's size applies to an empty canvas
bin/tandem help                            # CLI for agents and scripts
```

Browsers get live edits over Server-Sent Events; everyone writes through the same HTTP API.
Agent notes: `AGENTS.md` (also served at `/AGENTS.md`). The canvas is saved to `data/canvas.json`.
