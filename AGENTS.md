# Tandem: notes for agents

Tandem is a shared pixel canvas. A person paints in the browser while you paint through
this API, and each sees the other's strokes live. Coordinates are `x` right, `y` down,
from `0,0` at the top left. A colour is `#rgb`, `#rrggbb`, `#rrggbbaa`, or `null` (clear).

Send your name as `"author"` in every POST body (or the `x-tandem-author` header), so the
person sees who painted what, and so `undo` only undoes your own edits.

## Look

| GET | Returns |
|---|---|
| `/api/canvas.txt` | Text rows plus a colour legend: the cheapest way to read the canvas |
| `/api/canvas.png?scale=8&grid` | A PNG (open it to see the picture) |
| `/api/canvas` | JSON: `width`, `height`, `version`, `rows` (a list of rows of colours) |
| `/api/presence` | Who is active and where their cursor or last edit was |
| `/api/events` | Server-Sent Events: `reset`, `op`, `presence`, `refs` |
| `/api/refs` | Reference images the person loaded: `[{name, url, bytes}]`. Fetch `url` to look at one. References are for study and tracing proportions: paint original work, never copy a reference pixel for pixel |

## Paint (POST, JSON body)

| Route | Body |
|---|---|
| `/api/pixels` | `{"pixels": [[x, y, "#f00"], ...]}` |
| `/api/rect` | `{"x", "y", "w", "h", "color", "outline": false}` |
| `/api/line` | `{"x0", "y0", "x1", "y1", "color"}` |
| `/api/fill` | `{"x", "y", "color"}` flood fill of the touching same-colour area |
| `/api/rows` | `{"x", "y", "rows": ["..aa..", ".abba."], "legend": {"a": "#222", "b": "#f80"}}`: characters not in the legend are skipped |
| `/api/undo` | `{}` undoes your last edit (pixels painted over since are left alone) |
| `/api/canvas` | `{"width", "height", "fill", "keep": false}` new canvas, max 256 a side. This clears the person's work unless `keep`: ask first |
| `/api/presence` | `{"x", "y"}` shows your cursor without painting |

Every paint returns `{"ok": true, "changed": <pixels>, "version": <n>}`.

## The CLI

`bin/tandem` wraps all of this (`TANDEM_URL`, `TANDEM_AUTHOR`). `bin/tandem help` lists it.

```sh
TANDEM_AUTHOR=claude bin/tandem ascii
TANDEM_AUTHOR=claude bin/tandem paint 4 4 - <<'EOF'
k=#1b1b2f
o=#f2a541

..kkkk..
.koooook
kooookok
EOF
```

## Manners

- Read the canvas before you paint, and again before a big edit: the person may have moved on.
- Don't paint over their pixels unless asked. Use `rows` with `.` for gaps to keep what is underneath.
- Never call `/api/canvas` without `keep` unless the person asked for a new canvas.
