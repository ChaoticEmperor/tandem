# Tandem: notes for agents

Tandem is a shared pixel editor. A person paints in the browser while you paint through this
API, and each sees the other's strokes live. A project holds several **sprites**, each with its
own size, **palette** and pixels.

- Coordinates: `x` right, `y` down, from `0,0` at the top left.
- A colour is `#rgb`, `#rrggbb`, `#rrggbbaa`, a **palette slot number**, or `null` (clear).
- Pixels store a palette slot. A new hex colour joins the palette, unless the palette is locked,
  in which case it snaps to the nearest palette colour.
- Send your name as `"author"` in every POST body (or the `x-tandem-author` header), so the
  person sees who painted what, and so `undo` only undoes your own edits.

## Sprites

| Call | What it does |
|---|---|
| `GET /api/docs` | List sprites: `id`, `name`, `width`, `height`, `colours` |
| `POST /api/docs` | `{"name", "width", "height", "palette"?}` makes one; returns its `id` |
| `POST /api/docs/rename` | `{"id", "name"}` |
| `POST /api/docs/delete` | `{"id"}`: moves it to the trash folder. Ask the person first |

Every route below is per sprite: `/api/d/<id>/<route>`. The short form `/api/<route>` (or
`/api/<route>?doc=<id>`) reaches the default sprite, `main`.

## Look

| GET | Returns |
|---|---|
| `canvas.txt` | **Start here.** The palette as `letter=#hex` lines, then the pixels as rows of those letters, with column and row rulers. `?rulers=0` gives bare rows. Each palette slot keeps its letter (slot 0 is `a`, 1 is `b` …) |
| `canvas.png?scale=8&grid` | A PNG to look at |
| `canvas` | JSON: `width`, `height`, `version`, `palette`, `locked`, `pixels` (slot numbers, -1 empty), `rows` (colours) |
| `presence` | Who is active and where |
| `events` | Server-Sent Events: `reset`, `op`, `palette`, `presence`, `docs`, `refs` |
| `/api/refs` | Reference images the person loaded: `[{name, url}]`. Fetch `url` to look at one |

## Paint (POST, JSON body)

| Route | Body |
|---|---|
| `rows` | `{"x", "y", "rows": ["..ab..", ".abba."]}`: **without a legend the letters are the palette letters from `canvas.txt`**, so you can read, edit and send rows straight back. `.` and space leave a pixel alone, `_` clears it. With `"legend": {"k": "#222", "o": 3}` your own letters map to colours or slots. Unknown letters are refused and nothing is painted |
| `pixels` | `{"pixels": [[x, y, colour], ...]}` |
| `rect` | `{"x", "y", "w", "h", "color", "outline": false}` |
| `line` | `{"x0", "y0", "x1", "y1", "color"}` |
| `fill` | `{"x", "y", "color"}` flood fill of the touching same-colour area |
| `undo` | `{}` undoes your last edit (pixels painted over since are left alone) |
| `palette` | `{"add": "#hex"}`, `{"set": {"index", "color"}}` (recolours every pixel in that slot), `{"remove": n, "into"?: m}`, `{"locked": true}`, `{"lospec": "endesga-32"}` or `{"colors": [...]}` (replace; pixels snap to the nearest new colour; `"mode": "append"` adds instead) |
| `canvas` | `{"width", "height", "keep": true}` resizes. Without `keep` it clears the sprite for everyone: ask first |
| `presence` | `{"x", "y"}` shows your cursor without painting |

Every paint returns `{"ok": true, "changed": <pixels>, "version": <n>}`; an error returns
`{"error": "…"}` saying what to change.

## The CLI

`bin/tandem` wraps all of this (`TANDEM_URL`, `TANDEM_AUTHOR`, `TANDEM_DOC` or `--doc`).
`bin/tandem help` lists it.

```sh
export TANDEM_AUTHOR=claude TANDEM_DOC=courier-walk
bin/tandem ascii                 # read
bin/tandem palette lospec endesga-32
bin/tandem paint 4 4 - <<'EOF'   # palette letters, no legend needed
..aaaa..
.abbbba.
EOF
```

## Manners

- Plan the palette first: a few ramps (3 to 5 shades per material) beat many one-off colours.
  Lock it (`{"locked": true}`) once it is settled, so stray colours snap into it.
- Read `canvas.txt` before you paint, and again before a big edit: the person may have moved on.
- Don't paint over their pixels unless asked. Use `rows` with `.` for gaps to keep what is underneath.
- After painting, read it back (text and PNG at scale 1 and 8) and fix stray pixels.
- References are for proportions, palette and outline weight. Paint original work; never copy a
  reference pixel for pixel.
- Never clear or delete a sprite unless the person asked for it.
