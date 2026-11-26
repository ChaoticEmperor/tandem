# Tandem bench

Four original briefs (`briefs.json`) and a grader, for checking how well an agent paints in
Tandem and whether a change to Tandem helped.

1. Make a sprite of the brief's size, for example `tandem sprite "bench prop" 24x24`.
2. Give the agent the brief text, and let it paint through the `tandem` MCP tools or the CLI.
3. Grade: `node bench/grade.js prop bench-prop`. It prints pass or FAIL per check and a score;
   `--json` gives the same as data.

The grader is mechanical: size, colours, outline, strays, holes, doubled corners, frames, motion
between frames, seams. It cannot judge taste, so pair it with a person's look at 1x and 2x, and with
`compare` against an approved reference where there is one. Record runs in `results.md` (date,
agent and model, brief, score, and one line on what a person thought).
