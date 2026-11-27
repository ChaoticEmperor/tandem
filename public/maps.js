// Tandem tile maps: the editing page for a map. Loaded after the sprite page, which hands over a few
// helpers as window.Tandem (icons, the status line, names, menus). A map open hides the sprite
// workspace and shows this one: tools on the rail, tiles and markers on the left, the map on the mat
// (pan and zoom), minimap, layers and activity on the right. Cells arrive by chunk for what is in
// view; edits go to /api/m/<id>/… and come back to everyone as live ops.
(() => {
  const T = window.Tandem;
  if (!T) return;
  const $ = id => document.getElementById(id);
  const store = T.store, EMPTY = -1;
  const KIND_COLOUR = { spawn: '#2fb55a', enemy: '#d83a31', pickup: '#f2c14e', door: '#3a6ea5', prop: '#7b4fa3', exit: '#e8618c', trigger: '#e08a4c', other: '#a0a0a0' };
  const KINDS = Object.keys(KIND_COLOUR);
  const ICONS = {
    ...T.ICONS,
    dice: ['.##########.', '#..........#', '#.##....##.#', '#.##....##.#', '#..........#', '#....##....#', '#....##....#', '#..........#', '#.##....##.#', '#.##....##.#', '#..........#', '.##########.'],
    marker: ['....####....', '...#....#...', '..#..##..#..', '..#.####.#..', '..#..##..#..', '...#....#...', '...#....#...', '....#..#....', '....#..#....', '.....##.....', '.....##.....', '............'],
    turnr: ['....####.#..', '..##....###.', '.#......####', '.#..........', '#...........', '#...........', '#...........', '#..........#', '.#........#.', '.#........#.', '..##....##..', '....####....'],
    turnl: ['..#.####....', '.###....##..', '####......#.', '..........#.', '...........#', '...........#', '...........#', '#..........#', '.#........#.', '.#........#.', '..##....##..', '....####....'],
    tiles: ['#####.######', '#...#.#....#', '#...#.#....#', '#####.######', '............', '#####.######', '#...#.#....#', '#...#.#....#', '#####.######', '............', '............', '............'],
  };
  const icon = name => T.iconSvg(ICONS[name]);

  // ---- state ----
  let active = false, map = null, es = null, mapsList = [];
  const client = 'c' + Math.random().toString(36).slice(2, 10);
  let chunks = new Map(), loading = new Map();  // "cx,cy" -> {v, layers: {lid: Int32Array}}; queued ops while a chunk loads
  let atlas = null;                               // {img, cols, tileW, tileH, count, src}
  let tool = store.get('tandem.map.tool') || 'paint';
  let brush = { type: 'tile', index: 0 };
  // A cell is tile | xf << 24: xf = 1 mirror left-right, 2 upside down, 4 swap x and y (lib/maps.js).
  // bxf is the brush's transform: what new tiles are painted with. Z turns it, X and Y flip it.
  let bxf = 0, renamingLayer = null;
  const TILE = v => (v === EMPTY ? EMPTY : v & 0xffffff), XF = v => (v === EMPTY ? 0 : (v >>> 24) & 7);
  const withXf = (t, xf) => (t === EMPTY || !xf ? t : t | (xf << 24));
  const xfSrc = (xf, x, y, w, h) => { const a = xf & 1 ? w - 1 - x : x, b = xf & 2 ? h - 1 - y : y; return xf & 4 ? [b, a] : [a, b]; };
  function xfThen(first, then) { // first, then `then` on top (as lib/maps.js works it out)
    const at = (xf, x, y) => xfSrc(xf, x, y, 3, 3);
    for (let c = 0; c < 8; c++) { let ok = true; for (let y = 0; y < 3 && ok; y++) for (let x = 0; x < 3 && ok; x++) { const [ax, ay] = at(then, x, y), w = at(first, ax, ay), g = at(c, x, y); ok = w[0] === g[0] && w[1] === g[1]; } if (ok) return c; }
    return 0;
  }
  const XF_R90 = 5, XF_R270 = 6, XF_H = 1, XF_V = 2;
  const xfWords = xf => ['', 'mirrored', 'upside down', 'turned 180°', 'flipped on its diagonal', 'turned 90° clockwise', 'turned 90° anticlockwise', 'turned 90° and mirrored'][xf];
  const squareTiles = () => !map || !map.tiles || map.tiles.tileW === map.tiles.tileH;
  let curLayer = null, vary = store.get('tandem.map.vary') === '1', grid = store.get('tandem.map.grid') !== '0';
  let view = { z: 1, ox: 0, oy: 0 };              // z: screen px per tile pixel; ox, oy: map pixels at the canvas's top left
  let hover = null, kcur = null, kanchor = null, drag = null, sel = null, people = [], minimapImg = null, spaceDown = false;
  let needDraw = false, viewTimer = null, miniTimer = null;

  // ---- network ----
  const base = () => `/api/m/${encodeURIComponent(map.id)}`;
  async function api(route, body) {
    try {
      const r = await fetch(`${base()}/${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author: T.me(), ...body }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { T.note(j.error || `That did not work (${r.status}).`, true); return null; }
      return j;
    } catch { T.note('Tandem is not answering. Is the server running?', true); return null; }
  }

  // ---- the workspace ----
  function build() {
    if ($('mapMain')) return;
    const css = document.createElement('style');
    css.textContent = `
      #mapMain .stage { --tl-h: 0px; }
      .map-mat { padding: 0 !important; display: block !important; overflow: hidden !important; }
      .map-mat canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; touch-action: none; cursor: crosshair; outline: none; }
      .map-mat canvas:focus-visible { box-shadow: inset 0 0 0 2px var(--tape); }
      .map-mat canvas.panning { cursor: grabbing; }
      .mtiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(34px, 1fr)); gap: 4px; max-height: 280px; overflow: auto; overscroll-behavior: contain; padding: 2px; }
      .mtile { aspect-ratio: 1; min-width: 0; padding: 0; border: 0; border-radius: 3px; position: relative; image-rendering: pixelated; background-repeat: no-repeat; background-color: #1f3d35;
        box-shadow: inset 0 0 0 1px rgba(0,0,0,.25); transition: transform .08s; }
      .mtile:hover { transform: scale(1.06); z-index: 1; }
      .mtile[aria-pressed="true"] { box-shadow: inset 0 0 0 1px rgba(0,0,0,.3), 0 0 0 2px var(--paper), 0 0 0 4px var(--ink); z-index: 2; }
      .mtile b { position: absolute; right: 1px; bottom: 0; font: 700 10px/1 ui-monospace, Menlo, monospace; color: #fff; text-shadow: 0 0 2px #000, 0 0 2px #000; pointer-events: none; }
      .mtile-sel { display: grid; grid-template-columns: 40px minmax(0, 1fr); gap: var(--s2); align-items: center; padding: 4px; border-radius: var(--r-m); background: var(--paper-2); font-size: var(--t-xs); }
      .mtile-sel .mtile { width: 40px; pointer-events: none; }
      .mtile-sel .nm { font-weight: 700; font-size: var(--t-s); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .mtile-sel .meta { color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .mform { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 6px 8px; align-items: center; font-size: var(--t-s); }
      .mform label { font-weight: 600; }
      .mform input, .mform select { min-width: 0; width: 100%; }
      .mform .full { grid-column: 1 / -1; }
      .mstamps { display: flex; flex-wrap: wrap; gap: 4px; }
      .mstamp { display: inline-flex; align-items: center; gap: 6px; min-height: 28px; padding: 2px 8px 2px 3px; border-radius: var(--r-s); border: 1px solid var(--btn-line); background: #fff; font-size: var(--t-xs); font-weight: 600; box-shadow: var(--raise); }
      .mstamp:hover { border-color: var(--ink); }
      .mstamp[aria-pressed="true"] { background: var(--ink); color: var(--paper); border-color: var(--ink); }
      .mchar { display: inline-grid; place-items: center; min-width: 20px; height: 20px; padding: 0 3px; border-radius: 3px; font: 700 12px/1 ui-monospace, Menlo, monospace; color: #111; box-shadow: inset 0 0 0 1px rgba(0,0,0,.35); }
      .mmarkers { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 2px; max-height: 220px; overflow: auto; overscroll-behavior: contain; }
      .mmarkers li { display: grid; grid-template-columns: 22px minmax(0, 1fr) auto 28px; gap: 6px; align-items: center; font-size: var(--t-xs); padding: 2px; border-radius: var(--r-s); }
      .mmarkers li:hover { background: var(--paper-2); }
      .mmarkers .go { border: 0; background: none; padding: 2px 0; text-align: left; font: inherit; font-weight: 600; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; border-radius: 2px; }
      .mmarkers .go:hover { text-decoration: underline; }
      .mmarkers .xy { color: var(--muted); font-variant-numeric: tabular-nums; }
      .mmarkers .empty { display: block; color: var(--muted); }
      .layer .kind { grid-column: 3; font-size: 10px; color: var(--muted); padding: 0 6px 2px; margin-top: -4px; }
      #mMini { display: block; width: 100%; image-rendering: pixelated; border-radius: var(--r-s); background: #1f3d35; cursor: pointer; touch-action: none; }
      .mturn { display: flex; align-items: center; gap: 2px; flex-wrap: wrap; margin: 6px 0 4px; }
      .mturn .icon-btn svg { width: 14px; height: 14px; shape-rendering: crispEdges; }
      .mturn .icon-btn:disabled { opacity: .35; }
      .mturn .st { flex: 1 1 auto; min-width: 0; font-size: var(--t-xs); color: var(--muted); padding-left: 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .mturn .chip:disabled { opacity: .45; }
      #mSelThumb { transition: transform .12s; }
      .mts-form { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 6px; align-items: center; margin-top: 8px; }
      .mts-form label { grid-column: 1 / -1; font-size: var(--t-s); font-weight: 600; }
      .mts-form select { min-width: 0; width: 100%; }
      .layer input.rn { grid-column: 3; min-width: 0; width: 100%; min-height: 26px; font: inherit; font-weight: 600; padding: 2px 6px; }
      .mapinfo { font-size: var(--t-xs); color: var(--muted); margin: 0; font-variant-numeric: tabular-nums; }
      #mapMain .opts .seg { gap: 6px; }
    `;
    document.head.appendChild(css);
    const toolBtn = (t, ic, label, key, tip) => `<button class="tool" data-mtool="${t}" aria-pressed="false" aria-label="${label}" aria-keyshortcuts="${key}" data-key="${key}">${icon(ic)}<span class="tip">${tip}</span></button>`;
    const html = `
<main id="mapMain" hidden>
  <nav class="rail" aria-label="Map tools">
    <div role="toolbar" aria-label="Map tools" aria-orientation="vertical" id="mTools" style="display:contents">
      ${toolBtn('paint', 'pencil', 'Paint tiles', 'B', 'Paint the chosen tile, or place the chosen marker; Alt-click picks')}
      ${toolBtn('rect', 'rect', 'Box of tiles', 'R', 'Box: drag a box of the chosen tile; Shift draws only its outline')}
      ${toolBtn('fill', 'fill', 'Fill', 'G', 'Fill touching cells of the same tile on this layer')}
      ${toolBtn('erase', 'eraser', 'Erase', 'E', 'Erase tiles and markers on this layer')}
      ${toolBtn('pick', 'picker', 'Pick a tile', 'I', 'Pick the tile or marker under the cursor')}
      ${toolBtn('select', 'select', 'Select and move', 'M', 'Select a block; drag inside it to move it, Alt-drag copies')}
    </div>
    <span class="sep" aria-hidden="true"></span>
    <button class="rail-btn" id="mVary" aria-pressed="false" aria-label="Auto-variation" aria-keyshortcuts="V" data-key="V">${icon('dice')}<span class="tip">Auto-variation: a random variant of the tile, never the same as its left or upper neighbour</span></button>
    <button class="rail-btn" id="mGrid" aria-pressed="true" aria-label="Grid lines" aria-keyshortcuts="#" data-key="#">${icon('grid')}<span class="tip">Grid lines</span></button>
    <span class="sep" aria-hidden="true"></span>
    <button class="rail-btn" id="mUndo" aria-label="Undo my last edit" aria-keyshortcuts="Meta+Z Control+Z" data-key="⌘Z">${icon('undo')}<span class="tip">Undo my last edit</span></button>
    <button class="rail-btn" id="mRedo" aria-label="Redo" aria-keyshortcuts="Shift+Meta+Z Shift+Control+Z" data-key="⇧⌘Z">${icon('redo')}<span class="tip">Redo</span></button>
  </nav>

  <aside class="panel left" aria-label="Tiles and markers">
    <details class="group" id="mTilesGroup" open>
      <summary>Tiles <span class="count" id="mTileCount"></span></summary>
      <div class="body">
        <div class="mtiles" id="mTiles" role="group" aria-label="Tiles: arrow keys move, Enter picks"></div>
        <div class="mturn" role="group" aria-label="Turn the tile">
          <button class="icon-btn" type="button" id="mTurnL" aria-keyshortcuts="Shift+Z" aria-label="Turn anticlockwise" title="Turn anticlockwise (Shift+Z). With a selection, turns its tiles">${icon('turnl')}</button>
          <button class="icon-btn" type="button" id="mTurnR" aria-keyshortcuts="Z" aria-label="Turn clockwise" title="Turn clockwise (Z). With a selection, turns its tiles">${icon('turnr')}</button>
          <button class="icon-btn" type="button" id="mFlipH" aria-keyshortcuts="X" aria-label="Mirror left and right" title="Mirror left and right (X). With a selection, mirrors its tiles">${icon('mirrorx')}</button>
          <button class="icon-btn" type="button" id="mFlipV" aria-keyshortcuts="Y" aria-label="Flip upside down" title="Flip upside down (Y). With a selection, flips its tiles">${icon('mirrory')}</button>
          <span class="st" id="mTurnState" aria-live="polite"></span>
          <button class="chip" type="button" id="mTurnReset" title="Paint new tiles as they are drawn">Reset</button>
        </div>
        <div class="mtile-sel" id="mTileSel" aria-live="polite"><span class="mtile" id="mSelThumb" aria-hidden="true"></span><div style="min-width:0"><div class="nm" id="mSelName"></div><div class="meta" id="mSelMeta"></div></div></div>
        <details class="sub" id="mTileEdit">
          <summary>What this tile is</summary>
          <form class="mform" id="mTileForm">
            <label for="mTName">Name</label><input type="text" id="mTName" maxlength="40" autocomplete="off" placeholder="wall">
            <label for="mTChar">Character</label><input type="text" id="mTChar" maxlength="2" autocomplete="off" spellcheck="false" placeholder="#" aria-describedby="mTCharHint" style="font-family:ui-monospace,Menlo,monospace">
            <label for="mTFlags">Flags</label><input type="text" id="mTFlags" autocomplete="off" spellcheck="false" placeholder="solid, door">
            <label for="mTGroup">Variants</label><input type="text" id="mTGroup" maxlength="30" autocomplete="off" spellcheck="false" placeholder="floor" aria-describedby="mTGroupHint">
            <button class="btn primary full" type="submit">Save tile</button>
            <p class="hint full" id="mTCharHint">The character is the tile's letter in the ASCII views and the REDLINE file.</p>
            <p class="hint full" id="mTGroupHint">Tiles with the same variant group are swapped at random by Auto-variation. Solid tiles collide and import onto the walls layer.</p>
          </form>
        </details>
      </div>
    </details>
    <details class="group" id="mMarkersGroup" open>
      <summary>Markers <span class="count" id="mMarkerCount"></span></summary>
      <div class="body">
        <div class="mstamps" id="mStamps" role="group" aria-label="Marker stamps: pick one, then paint places it"></div>
        <details class="sub" id="mStampAdd">
          <summary>Add a stamp</summary>
          <form class="mform" id="mStampForm">
            <label for="mSChar">Character</label><input type="text" id="mSChar" maxlength="2" required autocomplete="off" spellcheck="false" style="font-family:ui-monospace,Menlo,monospace">
            <label for="mSKind">Kind</label><select id="mSKind">${KINDS.map(k => `<option>${k}</option>`).join('')}</select>
            <label for="mSName">Name</label><input type="text" id="mSName" maxlength="40" autocomplete="off" placeholder="guard">
            <button class="btn full" type="submit">Add stamp</button>
          </form>
        </details>
        <ul class="mmarkers" id="mMarkerList" aria-label="Markers on the map"></ul>
      </div>
    </details>
    <details class="group" id="mMapGroup">
      <summary>Map</summary>
      <div class="body">
        <p class="mapinfo" id="mInfo"></p>
        <form class="mts-form" id="mTsForm">
          <label for="mTsPick">Tileset</label>
          <select id="mTsPick" aria-describedby="mTsHint"></select>
          <button class="btn" type="submit" id="mTsUse">Use</button>
          <p class="hint full" id="mTsHint" style="grid-column:1/-1">Another sprite with the same tile size. Cells keep their tile numbers, so tile 3 shows the new set's tile 3.</p>
        </form>
        <form class="mform" id="mSizeForm">
          <label for="mW">Width</label><input type="number" id="mW" min="1" max="1024" inputmode="numeric">
          <label for="mH">Height</label><input type="number" id="mH" min="1" max="1024" inputmode="numeric">
          <button class="btn full" type="submit">Resize</button>
        </form>
        <div class="exp-grid">
          <a class="btn" id="mExpPng" href="#" download>Map PNG</a>
          <a class="btn" id="mExpTxt" href="#" download title="The ASCII level file, exactly as REDLINE's level loader reads it">REDLINE .txt</a>
        </div>
        <details class="sub" id="mGodot">
          <summary>Godot 4</summary>
          <label class="exp-folder" for="mGodotRes"><span class="res">res://</span><input type="text" id="mGodotRes" value="levels" spellcheck="false" autocomplete="off" aria-label="The res:// folder the files go in"></label>
          <div class="exp-grid">
            <a class="btn" id="mGodotPng" href="#" download>Tiles PNG</a>
            <a class="btn" id="mGodotTres" href="#" download>TileSet .tres</a>
            <a class="btn" id="mGodotTscn" href="#" download>Scene .tscn</a>
          </div>
          <p class="hint">Save all three into that folder. The scene has a TileMapLayer per tiles layer and a Marker2D per marker; solid tiles collide. Texture filter Nearest, mipmaps off.</p>
        </details>
        <button class="btn" type="button" id="mImportInto" title="Paint an ASCII map file over this map from the top left: each character on its own layer">Import ASCII here…</button>
        <input type="file" id="mImportFile" accept=".txt,text/plain" hidden>
      </div>
    </details>
  </aside>

  <div class="stage">
    <div class="opts" id="mOpts" role="group" aria-label="Tool options">
      <span class="seg" id="mSelActs" hidden>
        <button class="chip" type="button" id="mSelTurn" aria-keyshortcuts="Z" title="Turn the tiles in the selection clockwise, on this layer (Z; Shift+Z the other way)">Turn</button>
        <button class="chip" type="button" id="mSelFlip" aria-keyshortcuts="X" title="Mirror the tiles in the selection left and right, on this layer (X; Y flips upside down)">Mirror</button>
        <button class="chip danger-quiet" type="button" id="mSelDel" aria-keyshortcuts="Delete" title="Empty every layer in the selection (Delete)">Delete</button>
        <span class="vsep" aria-hidden="true"></span>
        <button class="btn primary sel-done" type="button" id="mSelDone" aria-keyshortcuts="Escape" title="Drop the selection (Escape)">Done</button>
      </span>
      <span class="hint" id="mHint"></span>
    </div>
    <div class="mat map-mat" id="mMat">
      <canvas id="mCv" tabindex="0" role="application" aria-roledescription="tile map" aria-describedby="mHelp"></canvas>
      <p class="vh" id="mHelp">Arrow keys move the cell cursor, Shift with an arrow moves 8 cells. Space or Enter uses the current tool there; for Box and Select press Space at each corner. Escape cancels. Z turns the tile clockwise (Shift+Z the other way), X mirrors it, Y flips it upside down: the brush, or the tiles in a selection. Plus and minus zoom, 0 fits the map. Scroll or drag with Space held to pan.</p>
    </div>
    <div class="zoombox" role="group" aria-label="Zoom">
      <button id="mZoomOut" aria-label="Zoom out" aria-keyshortcuts="-" title="Zoom out (−, or ⌘ scroll)">−</button>
      <input type="range" id="mZoom" min="0" max="100" value="60" aria-label="Zoom level">
      <button id="mZoomIn" aria-label="Zoom in" aria-keyshortcuts="+" title="Zoom in (+, or ⌘ scroll)">+</button>
      <output class="txt zval" id="mZoomVal" for="mZoom" style="display:inline-grid;place-items:center;height:28px;font-size:12px;font-weight:700"></output>
      <span class="zsep" aria-hidden="true"></span>
      <button id="mZoomFit" class="txt" aria-keyshortcuts="0" title="Fit the map in the window (0)">Fit</button>
      <button id="mZoomOne" class="txt" aria-keyshortcuts="1" title="Real size: one screen pixel per tile pixel (1)">1:1</button>
    </div>
  </div>

  <aside class="panel right" aria-label="Minimap, layers and activity">
    <details class="group" id="mMiniGroup" open>
      <summary>Minimap</summary>
      <div class="body"><canvas id="mMini" role="img" aria-label="Minimap of the whole map. Click or drag on it to go there."></canvas></div>
    </details>
    <details class="group has-acts" id="mLayersGroup" open>
      <summary>Layers <span class="count" id="mLayerCount"></span></summary>
      <div class="hdr-acts" role="toolbar" aria-label="Layer actions">
        <button class="icon-btn" id="mAddLayer" aria-label="Add a layer" title="Add a layer" aria-haspopup="menu" aria-expanded="false" aria-controls="mAddMenu">${icon('plus')}</button>
        <div class="menu" id="mAddMenu" role="menu" aria-label="Add a layer" hidden>
          <button role="menuitem" id="mAddTiles">Tiles layer</button>
          <button role="menuitem" id="mAddObj">Objects layer, for markers</button>
        </div>
        <button class="icon-btn" id="mUpLayer" aria-label="Move this layer up" title="Move this layer up">${icon('up')}</button>
        <button class="icon-btn" id="mDownLayer" aria-label="Move this layer down" title="Move this layer down">${icon('down')}</button>
        <button class="icon-btn danger-quiet" id="mDelLayer" aria-label="Delete this layer" title="Delete this layer">${icon('trash')}</button>
      </div>
      <div class="body"><ul class="layers" id="mLayerList" aria-label="Layers, top first"></ul></div>
    </details>
    <details class="group" id="mFeedGroup" open>
      <summary id="mFeedHead">Activity</summary>
      <div class="body"><ul class="feed" id="mFeed" role="log" aria-labelledby="mFeedHead"><li class="empty">Edits to this map from you, other people and agents appear here.</li></ul></div>
    </details>
  </aside>
</main>
<dialog id="mapDialog" aria-labelledby="mapDialogHead">
  <form id="mapForm" method="dialog">
    <h2 id="mapDialogHead">New map</h2>
    <label class="field">Name <input type="text" id="mapName" required maxlength="60" autocomplete="off" placeholder="Club floor 1…"></label>
    <label class="field">Tileset <select id="mapTileset" aria-describedby="mapTsHint"></select></label>
    <p class="hint" id="mapTsHint"></p>
    <div class="row">
      <label class="field">Width <input type="number" id="mapW" min="1" max="1024" value="64" inputmode="numeric" style="width:90px"></label>
      <label class="field">Height <input type="number" id="mapH" min="1" max="1024" value="48" inputmode="numeric" style="width:90px"></label>
    </div>
    <p class="hint">In cells. Up to 1024 on each side; a big map loads only the part you look at.</p>
    <label class="toggle"><input type="checkbox" id="mapRedline"> REDLINE markers (P player, l b i g weapons)</label>
    <p class="err" id="mapErr" aria-live="polite"></p>
    <div class="row">
      <button class="btn primary" type="submit">Create map</button>
      <button class="btn" type="button" id="mapCancel">Cancel</button>
    </div>
  </form>
</dialog>
<dialog id="mapImportDialog" aria-labelledby="mapImportHead">
  <form id="mapImportForm" method="dialog">
    <h2 id="mapImportHead">Import ASCII map</h2>
    <p class="hint" id="mapImportWhat"></p>
    <label class="field">Name <input type="text" id="mapImportName" required maxlength="60" autocomplete="off"></label>
    <label class="field">Tileset <select id="mapImportTs"></select></label>
    <p class="hint">Tiles are matched by their character. With placeholder tiles, a tileset is made with a floor (.) and a wall (#) to paint over later.</p>
    <p class="err" id="mapImportErr" aria-live="polite"></p>
    <div class="row">
      <button class="btn primary" type="submit">Import</button>
      <button class="btn" type="button" id="mapImportCancel">Cancel</button>
    </div>
  </form>
</dialog>
<input type="file" id="mapImportNew" accept=".txt,text/plain" hidden>`;
    document.querySelector('body > main').insertAdjacentHTML('afterend', html);
    wire();
  }

  // ---- open and close ----
  function open(id) {
    build();
    if (es) es.close();
    active = true; chunks = new Map(); loading = new Map(); map = null; sel = null; drag = null; kcur = null; kanchor = null; atlas = null; minimapImg = null;
    document.querySelector('body > main:not(#mapMain)').hidden = true; $('mapMain').hidden = false;
    const u = new URL(location.href); u.searchParams.set('map', id); history.replaceState(null, '', u);
    store.set('tandem.map', id);
    $('cur').hidden = true; $('where').textContent = '';
    $('mFeed').innerHTML = '<li class="empty">Edits to this map from you, other people and agents appear here.</li>';
    es = new EventSource(`/api/m/${encodeURIComponent(id)}/events?client=${client}`);
    es.addEventListener('open', () => { $('conn').textContent = 'Live'; $('conn').classList.remove('off'); });
    es.addEventListener('error', () => { $('conn').textContent = 'Offline. Retrying…'; $('conn').classList.add('off'); });
    es.addEventListener('reset', e => onReset(JSON.parse(e.data)));
    es.addEventListener('op', e => onOp(JSON.parse(e.data)));
    es.addEventListener('changed', e => onChanged(JSON.parse(e.data)));
    es.addEventListener('markers', e => { const d = JSON.parse(e.data); if (map) { map.markers = d.markers; renderMarkers(); refreshMini(); draw(); } });
    es.addEventListener('tileset', e => { if (map) { map.tiles = JSON.parse(e.data); loadAtlas(true); renderTiles(); } });
    es.addEventListener('presence', e => { people = JSON.parse(e.data); draw(); });
    es.addEventListener('activity', e => { const a = JSON.parse(e.data); log(a.author, a.text, a.at); });
    es.addEventListener('history', e => { for (const a of JSON.parse(e.data)) log(a.author, a.text, a.at); });
    es.addEventListener('maps', e => setList(JSON.parse(e.data)));
    es.addEventListener('deleted', e => { const d = JSON.parse(e.data); T.note(`${d.author} deleted this map.`, true); close(); });
    setTool(tool);
    $('mCv').focus({ preventScroll: true });
  }
  function close() {
    if (!active) return;
    active = false; if (es) es.close(); es = null; map = null;
    $('mapMain').hidden = true; document.querySelector('body > main:not(#mapMain)').hidden = false;
    $('cur').hidden = false; $('coords').textContent = '';
    const u = new URL(location.href); u.searchParams.delete('map'); history.replaceState(null, '', u);
    store.set('tandem.map', '');
    T.restore();
  }
  function onReset(s) {
    const switched = !map || map.id !== s.id, resized = !map || map.width !== s.width || map.height !== s.height;
    const tsChanged = !map || map.tileset !== s.tileset || (map.tiles && s.tiles && map.tiles.version !== s.tiles.version);
    map = s;
    if (!map.layers.some(l => l.id === curLayer)) curLayer = (map.layers.find(l => l.kind === 'tiles' && /floor|ground/i.test(l.name)) || map.layers[0]).id;
    if (brush.type === 'tile' && map.tiles && brush.index >= map.tiles.count) brush = { type: 'tile', index: 0 };
    if (brush.type === 'stamp' && !map.stamps.some(st => st.char === brush.char)) brush = { type: 'tile', index: 0 };
    if (resized || s.refetch) { chunks = new Map(); loading = new Map(); } // refetch: the server renumbered cells (the tileset's frames moved)
    if (tsChanged) loadAtlas(true);
    if ((bxf & 4) && !squareTiles()) bxf = 0;
    renderAll();
    if (switched) { if (!restoreView()) fit(); }
    else if (resized) clampView();
    $('docLabel').textContent = `${map.name} (map ${map.width}×${map.height})`;
    $('docThumb').src = `${base()}/minimap.png?v=${map.version}`;
    document.title = `${map.name} · Tandem`;
    syncView(true); refreshMini(true);
  }
  // live cells: applied when newer than the chunk we hold; held back while that chunk is loading
  function onOp(op) {
    const key = op.chunk.join(','), q = loading.get(key);
    if (q) { q.push(op); return; }
    const c = chunks.get(key);
    if (!c) return; // not held: it is fetched when it comes into view
    applyOp(c, op);
    refreshMini(); draw();
  }
  function applyOp(c, op) {
    if (op.v <= c.v) return;
    c.v = op.v;
    for (const [lid, x, y, v] of op.cells) {
      let a = c.layers[lid];
      if (!a) a = c.layers[lid] = new Int32Array(1024).fill(EMPTY);
      a[(y % 32) * 32 + (x % 32)] = v;
    }
  }
  function onChanged(d) {
    if (d.chunk) { const key = d.chunk.join(','); const c = chunks.get(key); if (c && d.v > c.v) chunks.delete(key); }
    refreshMini();
  }

  // ---- chunks for what is in view ----
  function visibleCells() {
    const cv = $('mCv'), tw = map.tileW || 8, th = map.tileH || 8;
    const x0 = Math.max(0, Math.floor(view.ox / tw)), y0 = Math.max(0, Math.floor(view.oy / th));
    const x1 = Math.min(map.width, Math.ceil((view.ox + cv.clientWidth / view.z) / tw)), y1 = Math.min(map.height, Math.ceil((view.oy + cv.clientHeight / view.z) / th));
    return { x0, y0, x1, y1 };
  }
  const lod = () => (map.tileW || 8) * view.z < 6;  // under 6 screen px a tile, the minimap stands in for the cells
  function syncView(now) {
    clearTimeout(viewTimer);
    viewTimer = setTimeout(async () => {
      if (!map) return;
      const r = visibleCells();
      if (r.x1 <= r.x0 || r.y1 <= r.y0) return;
      await fetch(`${base()}/view`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client, x: r.x0, y: r.y0, w: r.x1 - r.x0, h: r.y1 - r.y0 }) }).catch(() => {});
      if (lod()) return;
      const cx0 = Math.floor(r.x0 / 32), cy0 = Math.floor(r.y0 / 32), cx1 = Math.floor((r.x1 - 1) / 32), cy1 = Math.floor((r.y1 - 1) / 32);
      // forget chunks well away from the view, so a long pan round a big map does not hold it all
      for (const k of chunks.keys()) { const [cx, cy] = k.split(',').map(Number); if (cx < cx0 - 3 || cx > cx1 + 3 || cy < cy0 - 3 || cy > cy1 + 3) chunks.delete(k); }
      const missing = [];
      for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) { const k = `${cx},${cy}`; if (!chunks.has(k) && !loading.has(k)) missing.push([cx, cy]); }
      if (!missing.length) return;
      const mx0 = Math.min(...missing.map(m => m[0])), my0 = Math.min(...missing.map(m => m[1])), mx1 = Math.max(...missing.map(m => m[0])), my1 = Math.max(...missing.map(m => m[1]));
      for (const [cx, cy] of missing) loading.set(`${cx},${cy}`, []);
      const id = map.id;
      try {
        const j = await fetch(`${base()}/chunks?x=${mx0 * 32}&y=${my0 * 32}&w=${(mx1 - mx0 + 1) * 32}&h=${(my1 - my0 + 1) * 32}`).then(r2 => r2.json());
        if (!map || map.id !== id) return;
        for (const c of j.chunks || []) {
          const k = `${c.cx},${c.cy}`, q = loading.get(k);
          const layers = {};
          for (const [lid, r2] of Object.entries(c.layers)) { const a = new Int32Array(1024).fill(EMPTY); let i = 0; for (let n = 0; n < r2.length; n += 2) for (let m = 0; m < r2[n + 1]; m++) a[i++] = r2[n]; layers[lid] = a; }
          const ch = { v: c.v, layers };
          for (const op of q || []) applyOp(ch, op);
          chunks.set(k, ch); loading.delete(k);
        }
      } catch {}
      for (const [cx, cy] of missing) loading.delete(`${cx},${cy}`);
      draw();
    }, now ? 0 : 120);
  }
  function cellAt(lid, x, y) {
    const c = chunks.get(`${Math.floor(x / 32)},${Math.floor(y / 32)}`), a = c && c.layers[lid];
    return a ? a[(y % 32) * 32 + (x % 32)] : c ? EMPTY : undefined;
  }
  function setLocal(lid, x, y, v) {
    const c = chunks.get(`${Math.floor(x / 32)},${Math.floor(y / 32)}`);
    if (!c) return;
    let a = c.layers[lid]; if (!a) a = c.layers[lid] = new Int32Array(1024).fill(EMPTY);
    a[(y % 32) * 32 + (x % 32)] = v;
  }

  // ---- tiles atlas ----
  function loadAtlas(force) {
    if (!map || !map.tileset || !map.tiles) { atlas = null; return; }
    const src = `${base()}/tiles.png?v=${encodeURIComponent(map.tileset)}-${map.tiles.version}-${map.tiles.count}`;
    if (!force && atlas && atlas.src === src) return;
    const img = new Image();
    img.onload = () => { atlas = { img, src, cols: Math.max(1, Math.min(map.tiles.count || 1, 16)), tileW: map.tiles.tileW, tileH: map.tiles.tileH }; renderTiles(); draw(); };
    img.src = src;
  }
  const tileOf = i => (map && map.tiles ? map.tiles.tiles[i] : null);
  // a tile of the atlas as a button's background, in percentages so it fits whatever size the button is
  function thumbStyle(el, i) {
    if (!map.tiles) return;
    const n = map.tiles.count || 1, cols = Math.max(1, Math.min(n, 16)), rows = Math.max(1, Math.ceil(n / cols)), src = `${base()}/tiles.png?v=${encodeURIComponent(map.tileset)}-${map.tiles.version}-${map.tiles.count}`;
    const col = i % cols, row = Math.floor(i / cols);
    el.style.backgroundImage = `url("${src}")`;
    el.style.backgroundSize = `${cols * 100}% ${rows * 100}%`;
    el.style.backgroundPosition = `${cols > 1 ? (col / (cols - 1)) * 100 : 0}% ${rows > 1 ? (row / (rows - 1)) * 100 : 0}%`;
  }

  // ---- panels ----
  function renderAll() { renderTiles(); renderStamps(); renderMarkers(); renderLayers(); renderInfo(); markTools(); renderTurn(); }
  function renderTiles() {
    const box = $('mTiles'); if (!box || !map) return;
    box.innerHTML = '';
    const ts = map.tiles;
    $('mTileCount').textContent = ts ? ts.count : '';
    if (!ts) { box.innerHTML = '<p class="hint" style="grid-column:1/-1">This map has no tileset yet.</p>'; renderSel(); return; }
    for (const t of ts.tiles) {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'mtile'; b.dataset.i = t.index;
      thumbStyle(b, t.index);
      const on = brush.type === 'tile' && brush.index === t.index;
      b.setAttribute('aria-pressed', on); b.tabIndex = on ? 0 : -1;
      b.setAttribute('aria-label', `Tile ${t.index}${t.name ? `, ${t.name}` : ''}${t.glyph ? `, character ${t.glyph}` : ''}${t.flags.length ? `, ${t.flags.join(', ')}` : ''}${t.group ? `, variant of ${t.group}` : ''}`);
      b.title = `${t.index}${t.name ? ' ' + t.name : ''}${t.flags.length ? ' [' + t.flags.join(', ') + ']' : ''}${t.group ? ' {' + t.group + '}' : ''}`;
      if (t.glyph) { const g = document.createElement('b'); g.textContent = t.glyph; b.appendChild(g); }
      b.onclick = () => setBrush({ type: 'tile', index: t.index });
      box.appendChild(b);
    }
    if (!box.querySelector('[tabindex="0"]') && box.firstChild) box.firstChild.tabIndex = 0;
    renderSel();
  }
  function renderSel() {
    if (!map) return;
    const th = $('mSelThumb');
    if (brush.type === 'stamp') {
      const st = map.stamps.find(s => s.char === brush.char);
      th.style.backgroundImage = 'none'; th.style.background = KIND_COLOUR[st?.kind] || '#999';
      $('mSelName').textContent = st ? `Marker ${st.char}: ${st.kind} ${st.name}` : 'Marker';
      $('mSelMeta').textContent = 'Paint places it on the objects layer';
      $('mTileEdit').hidden = true;
      return;
    }
    const t = tileOf(brush.index);
    th.style.background = ''; th.style.backgroundColor = '#1f3d35'; thumbStyle(th, brush.index);
    $('mTileEdit').hidden = !t;
    if (!t) { $('mSelName').textContent = 'No tile'; $('mSelMeta').textContent = ''; return; }
    $('mSelName').textContent = `${t.index}: ${t.name || 'unnamed tile'}`;
    $('mSelMeta').textContent = [t.char ? `character ${t.char}` : t.glyph ? `shown as ${t.glyph}` : '', t.flags.join(', '), t.group ? `variants: ${t.group}` : ''].filter(Boolean).join(' · ') || 'no meaning yet';
    if (document.activeElement?.closest?.('#mTileForm')) return; // do not overwrite what is being typed
    $('mTName').value = t.name || ''; $('mTChar').value = t.char || ''; $('mTFlags').value = t.flags.join(', '); $('mTGroup').value = t.group || '';
  }
  function renderStamps() {
    const box = $('mStamps'); if (!box || !map) return;
    box.innerHTML = '';
    for (const st of map.stamps) {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'mstamp';
      const ch = document.createElement('span'); ch.className = 'mchar'; ch.textContent = st.char; ch.style.background = KIND_COLOUR[st.kind] || '#ccc';
      b.append(ch, document.createTextNode(st.name || st.kind));
      b.title = `${st.kind} ${st.name} (character ${st.char})`; b.setAttribute('aria-label', `Marker stamp ${st.char}: ${st.kind} ${st.name}`);
      b.setAttribute('aria-pressed', brush.type === 'stamp' && brush.char === st.char);
      b.onclick = () => setBrush({ type: 'stamp', char: st.char });
      box.appendChild(b);
    }
  }
  function renderMarkers() {
    const ul = $('mMarkerList'); if (!ul || !map) return;
    ul.innerHTML = '';
    $('mMarkerCount').textContent = map.markers.length || '';
    if (!map.markers.length) { ul.innerHTML = '<li class="empty">No markers yet. Pick a stamp above, then click the map.</li>'; return; }
    const shown = [...map.markers].sort((a, b) => a.y - b.y || a.x - b.x).slice(0, 300);
    for (const m of shown) {
      const li = document.createElement('li');
      const ch = document.createElement('span'); ch.className = 'mchar'; ch.textContent = m.char || stampChar(m) || '?'; ch.style.background = KIND_COLOUR[m.kind] || '#ccc'; ch.setAttribute('aria-hidden', 'true');
      const go = document.createElement('button'); go.type = 'button'; go.className = 'go'; go.textContent = `${m.kind}${m.name ? ' ' + m.name : ''}`;
      go.setAttribute('aria-label', `Go to ${m.kind}${m.name ? ' ' + m.name : ''} at ${m.x}, ${m.y}`);
      go.onclick = () => { kcur = [m.x, m.y]; centreOn(m.x, m.y); $('mCv').focus(); };
      const xy = document.createElement('span'); xy.className = 'xy'; xy.textContent = `${m.x}, ${m.y}`;
      const del = document.createElement('button'); del.type = 'button'; del.className = 'icon-btn'; del.innerHTML = icon('x');
      del.setAttribute('aria-label', `Remove ${m.kind}${m.name ? ' ' + m.name : ''} at ${m.x}, ${m.y}`); del.title = 'Remove this marker';
      del.onclick = () => api('markers', { remove: m.id });
      li.append(ch, go, xy, del); ul.appendChild(li);
    }
    if (map.markers.length > shown.length) { const li = document.createElement('li'); li.className = 'empty'; li.textContent = `and ${map.markers.length - shown.length} more`; ul.appendChild(li); }
  }
  const stampChar = m => (map.stamps.find(s => s.kind === m.kind && s.name === m.name) || {}).char;
  function renderLayers() {
    const ul = $('mLayerList'); if (!ul || !map) return;
    // a rename in progress: a reset from someone else must not rebuild the row under the typing (nor
    // let the old field's blur save half a name). Its layer gone: drop the rename.
    if (renamingLayer && !map.layers.some(l => l.id === renamingLayer)) renamingLayer = null;
    else if (renamingLayer && ul.querySelector('input.rn')) return;
    ul.innerHTML = '';
    for (const l of [...map.layers].reverse()) {
      const li = document.createElement('li');
      li.className = 'layer' + (l.id === curLayer ? ' active' : '') + (l.visible === false ? ' hidden' : '');
      const ico = (rows, pressed, label, fn) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'ico'; b.innerHTML = T.iconSvg(rows); b.setAttribute('aria-pressed', pressed); b.setAttribute('aria-label', label); b.title = label; b.onclick = fn; return b; };
      li.append(
        ico(l.visible !== false ? T.EYE : T.EYE_OFF, l.visible !== false, `${l.visible !== false ? 'Hide' : 'Show'} layer ${l.name}`, () => api('layers', { set: { id: l.id, visible: l.visible === false } })),
        ico(l.locked ? T.LOCK : T.UNLOCK, !!l.locked, `${l.locked ? 'Unlock' : 'Lock'} layer ${l.name}`, () => api('layers', { set: { id: l.id, locked: !l.locked } })));
      if (renamingLayer === l.id) { // inline rename: Enter or leaving the field saves, Escape keeps the old name
        const inp = document.createElement('input'); inp.type = 'text'; inp.className = 'rn'; inp.value = l.name; inp.maxLength = 40; inp.spellcheck = false; inp.autocomplete = 'off';
        inp.setAttribute('aria-label', `New name for layer ${l.name}`);
        let done = false;
        const finish = async keep => {
          if (done) return; done = true; renamingLayer = null;
          const name = inp.value.trim();
          if (keep && name && name !== l.name) { const j = await api('layers', { set: { id: l.id, name } }); if (j) { l.name = name; T.note(`Layer renamed to “${name}”.`); } }
          renderLayers(); $('mLayerList').querySelector(`[data-lid="${l.id}"]`)?.focus();
        };
        inp.addEventListener('keydown', e => {
          if (e.key === 'Enter') { e.preventDefault(); finish(true); }
          else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
        });
        inp.addEventListener('blur', () => finish(true));
        li.appendChild(inp);
        setTimeout(() => { inp.focus(); inp.select(); });
      } else {
        const nm = document.createElement('button'); nm.type = 'button'; nm.className = 'nm'; nm.textContent = l.name; nm.dataset.lid = l.id;
        nm.setAttribute('aria-pressed', l.id === curLayer); nm.setAttribute('aria-label', `Paint on ${l.name} (${l.kind})`);
        nm.title = `${l.name}: double-click or F2 to rename`; nm.setAttribute('aria-keyshortcuts', 'F2');
        nm.onclick = () => { curLayer = l.id; renderLayers(); markTools(); draw(); };
        const rename = () => { renamingLayer = l.id; renderLayers(); };
        nm.ondblclick = rename; nm.onkeydown = e => { if (e.key === 'F2') { e.preventDefault(); rename(); } };
        li.appendChild(nm);
      }
      const k = document.createElement('span'); k.className = 'kind'; k.textContent = l.kind === 'objects' ? 'objects: tiles and markers' : 'tiles'; li.appendChild(k);
      ul.appendChild(li);
    }
    $('mLayerCount').textContent = map.layers.length;
    const idx = map.layers.findIndex(l => l.id === curLayer);
    $('mUpLayer').disabled = idx >= map.layers.length - 1; $('mDownLayer').disabled = idx <= 0; $('mDelLayer').disabled = map.layers.length <= 1;
  }
  function renderInfo() {
    if (!map) return;
    const ts = map.tiles;
    $('mInfo').textContent = `${map.width}×${map.height} cells${ts ? `, ${ts.tileW}×${ts.tileH} px tiles from “${ts.name}” (${ts.count})` : ', no tileset'} · ${(map.width * (map.tileW || 0))}×${(map.height * (map.tileH || 0))} px`;
    fillTsPick();
    if (document.activeElement !== $('mW')) $('mW').value = map.width;
    if (document.activeElement !== $('mH')) $('mH').value = map.height;
    $('mExpPng').href = `${base()}/map.png?download${map.width * (map.tileW || 8) > 4096 || map.height * (map.tileH || 8) > 4096 ? '&tile=4' : ''}`;
    $('mExpTxt').href = `${base()}/redline.txt?download`;
    godotLinks();
  }
  function fillTsPick() {
    const pickEl = $('mTsPick'); if (!pickEl || document.activeElement === pickEl) return;
    pickEl.innerHTML = '';
    const list = [...T.sprites()].sort((a, b) => a.name.localeCompare(b.name));
    if (!map.tileset) pickEl.add(new Option('None yet', ''));
    for (const d of list) pickEl.add(new Option(`${d.name} (${d.width}×${d.height}, ${d.frames} frame${d.frames === 1 ? '' : 's'})${d.id === map.tileset ? ', in use' : ''}`, d.id));
    pickEl.value = map.tileset || '';
    $('mTsUse').disabled = true;
  }
  function godotLinks() {
    const dir = `res://${($('mGodotRes').value || '').trim().replace(/^res:\/\//, '').replace(/^\/+|\/+$/g, '')}`.replace(/\/$/, ''), id = map.id;
    $('mGodotPng').href = `${base()}/tiles.png?download`;
    $('mGodotPng').download = `${id}-tiles.png`;
    $('mGodotTres').href = `${base()}/godot-tileset.tres?download&texture=${encodeURIComponent(`${dir}/${id}-tiles.png`)}`;
    $('mGodotTscn').href = `${base()}/godot.tscn?download&tileset=${encodeURIComponent(`${dir}/${id}-tileset.tres`)}`;
    store.set('tandem.map.godotRes', $('mGodotRes').value);
  }

  // ---- tools ----
  const HINTS = {
    paint: () => (brush.type === 'stamp' ? 'Click to place the marker. Alt-click picks.' : `Drag to paint${vary ? ' with variants' : ''}. Alt-click picks a tile.`),
    rect: () => 'Drag a box. Shift draws only the outline.',
    fill: () => 'Click to fill touching cells of the same tile on this layer.',
    erase: () => 'Drag to erase tiles and markers on this layer.',
    pick: () => 'Click a cell to pick its tile, or a marker to pick its stamp.',
    select: () => (sel ? `${sel.w}×${sel.h} selected. Drag inside to move it, Alt-drag copies; arrows move it.` : 'Drag to select a block of cells.'),
  };
  function setTool(t) {
    tool = t; store.set('tandem.map.tool', t);
    if (t !== 'select') sel = null;
    kanchor = null; markTools(); draw();
  }
  function markTools() {
    document.querySelectorAll('#mTools [data-mtool]').forEach(b => b.setAttribute('aria-pressed', b.dataset.mtool === tool));
    $('mVary').setAttribute('aria-pressed', vary); $('mGrid').setAttribute('aria-pressed', grid);
    $('mHint').textContent = map ? `${HINTS[tool]()} On ${layer()?.name || '—'}.` : '';
    $('mSelActs').hidden = !(tool === 'select' && sel);
  }
  function setBrush(b) {
    brush = b;
    if (tool !== 'paint' && tool !== 'rect' && tool !== 'fill') setTool('paint');
    if (b.type === 'stamp' && (tool === 'rect' || tool === 'fill')) setTool('paint');
    renderTiles(); renderStamps(); markTools(); renderTurn();
    const t = b.type === 'tile' ? tileOf(b.index) : null;
    T.note(b.type === 'tile' ? `Tile ${b.index}${t && t.name ? `, ${t.name}` : ''}.` : `Marker stamp ${b.char}.`);
  }
  const layer = () => map && map.layers.find(l => l.id === curLayer);
  const objectsLayer = () => (layer()?.kind === 'objects' ? layer() : [...map.layers].reverse().find(l => l.kind === 'objects'));
  function canPaint(l = layer()) {
    if (!l) return false;
    if (l.locked) { T.note(`“${l.name}” is locked. Unlock it in Layers, or pick another layer.`, true); return false; }
    if (l.visible === false) { T.note(`“${l.name}” is hidden. Show it in Layers to paint on it.`, true); return false; }
    return true;
  }
  function pick(x, y) {
    for (const l of [...map.layers].reverse()) {
      if (l.visible === false) continue;
      const m = map.markers.find(k => k.layer === l.id && k.x === x && k.y === y);
      if (m) { const ch = m.char && map.stamps.find(s => s.char === m.char) ? m.char : stampChar(m); if (ch) { setBrush({ type: 'stamp', char: ch }); return; } }
      const v = cellAt(l.id, x, y);
      if (v !== undefined && v !== EMPTY) { curLayer = l.id; renderLayers(); bxf = XF(v); setBrush({ type: 'tile', index: TILE(v) }); return; }
    }
    T.note('Nothing here to pick.');
  }
  const cellsLine = (a, b) => { // every cell on a line from a to b
    const out = []; let [x0, y0] = a; const [x1, y1] = b;
    const dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0), sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1; let err = dx + dy;
    for (;;) { out.push([x0, y0]); if (x0 === x1 && y0 === y1) break; const e2 = 2 * err; if (e2 >= dy) { err += dy; x0 += sx; } if (e2 <= dx) { err += dx; y0 += sy; } }
    return out;
  };
  const inMap = (x, y) => x >= 0 && y >= 0 && x < map.width && y < map.height;
  function strokeAdd(x, y) {
    if (!inMap(x, y) || drag.cells.has(`${x},${y}`)) return;
    drag.cells.set(`${x},${y}`, [x, y]);
    setLocal(curLayer, x, y, drag.erase ? EMPTY : withXf(brush.index, bxf));
    if (drag.erase) map.markers = map.markers.filter(m => !(m.layer === curLayer && m.x === x && m.y === y));
  }
  async function strokeEnd() {
    const d = drag; drag = null;
    if (!d.cells.size) return;
    if (d.erase) { // one rows call: '_' empties a cell (tile and marker), ' ' leaves it
      const cs = [...d.cells.values()], x0 = Math.min(...cs.map(c => c[0])), y0 = Math.min(...cs.map(c => c[1])), x1 = Math.max(...cs.map(c => c[0])), y1 = Math.max(...cs.map(c => c[1]));
      const rows = Array.from({ length: y1 - y0 + 1 }, () => Array(x1 - x0 + 1).fill(' '));
      for (const [x, y] of cs) rows[y - y0][x - x0] = '_';
      await api('rows', { layer: curLayer, x: x0, y: y0, rows: rows.map(r => r.join('')) });
    } else await api('cells', { layer: curLayer, cells: [...d.cells.values()].map(([x, y]) => [x, y, brush.index]), ...(bxf ? { transform: bxf } : {}), ...(vary ? { vary: true } : {}) });
  }
  function placeMarker(x, y) {
    const ol = objectsLayer();
    if (!ol) { T.note('Markers live on an objects layer. Add one in Layers first.', true); return; }
    if (!canPaint(ol)) return;
    api('markers', { add: { x, y, stamp: brush.char, layer: ol.id } });
  }
  function useAt(x, y, e = {}) { // a click (or Space) with the current tool
    if (!inMap(x, y)) return;
    if (tool === 'pick' || (e.altKey && tool === 'paint')) { pick(x, y); return; }
    if (tool === 'paint' && brush.type === 'stamp') { placeMarker(x, y); return; }
    if (!canPaint()) return;
    if (tool === 'fill') { if (brush.type !== 'tile') return; api('fill', { layer: curLayer, x, y, tile: brush.index, ...(bxf ? { transform: bxf } : {}), ...(vary ? { vary: true } : {}) }); return; }
    if (tool === 'paint' || tool === 'erase') { drag = { kind: 'stroke', erase: tool === 'erase', cells: new Map(), last: [x, y] }; strokeAdd(x, y); strokeEnd(); draw(); }
  }
  function commitRect(a, b, outline) {
    if (!canPaint() || brush.type !== 'tile') return;
    const x = Math.min(a[0], b[0]), y = Math.min(a[1], b[1]), w = Math.abs(a[0] - b[0]) + 1, h = Math.abs(a[1] - b[1]) + 1;
    api('rect', { layer: curLayer, x, y, w, h, tile: brush.index, ...(bxf ? { transform: bxf } : {}), ...(outline ? { outline: true } : {}), ...(vary ? { vary: true } : {}) });
  }
  function setSel(a, b) {
    const x = Math.max(0, Math.min(a[0], b[0])), y = Math.max(0, Math.min(a[1], b[1]));
    sel = { x, y, w: Math.min(map.width - 1, Math.max(a[0], b[0])) - x + 1, h: Math.min(map.height - 1, Math.max(a[1], b[1])) - y + 1 };
    markTools();
  }
  async function moveSel(dx, dy, copy) {
    if (!sel || (!dx && !dy)) return;
    const s = sel;
    const j = await api('move', { x: s.x, y: s.y, w: s.w, h: s.h, dx, dy, ...(copy ? { copy: true } : {}) });
    if (j) { sel = { ...s, x: s.x + dx, y: s.y + dy }; markTools(); draw(); T.note(`${copy ? 'Copied' : 'Moved'} ${s.w}×${s.h} by ${dx}, ${dy}.`); }
  }
  // Z / Shift+Z / X / Y: with a selection, turn the tiles placed in it (on this layer); else the brush.
  async function turn(xf, words) {
    if ((xf & 4) && !squareTiles()) { T.note(`These tiles are ${map.tiles.tileW}×${map.tiles.tileH}: only square tiles turn a quarter. X and Y still flip them.`, true); return; }
    if (tool === 'select' && sel) {
      const l = layer(); if (!l || l.kind !== 'tiles' && l.kind !== 'objects') return;
      if (!canPaint()) return;
      const j = await api('turn', { layer: curLayer, x: sel.x, y: sel.y, w: sel.w, h: sel.h, transform: xf });
      if (j) T.note(j.changed ? `${words} ${j.changed} tile${j.changed === 1 ? '' : 's'} on ${l.name}. One undo step.` : `No tiles on ${l.name} in the selection to turn.`);
      return;
    }
    bxf = xfThen(bxf, xf); renderTurn(); draw();
    T.note(bxf ? `New tiles are painted ${xfWords(bxf)}.` : 'New tiles are painted as they are.');
  }
  function renderTurn() {
    if (!$('mTurnState')) return;
    $('mTurnState').textContent = bxf ? xfWords(bxf) : 'as drawn';
    $('mTurnReset').disabled = !bxf;
    for (const id of ['mTurnL', 'mTurnR']) $(id).disabled = !squareTiles();
    const th = $('mSelThumb'); th.style.transform = cssXf(brush.type === 'tile' ? bxf : 0);
  }
  // the same transform on an element (for the chosen-tile thumbnail): flips after the swap, as drawTile
  const cssXf = xf => (xf ? `${xf & 1 ? 'scaleX(-1) ' : ''}${xf & 2 ? 'scaleY(-1) ' : ''}${xf & 4 ? 'matrix(0, 1, 1, 0, 0, 0)' : ''}`.trim() : '');
  function deleteSel() {
    if (!sel) return;
    api('rows', { layer: 'auto', x: sel.x, y: sel.y, rows: Array.from({ length: sel.h }, () => '_'.repeat(sel.w)) });
  }

  // ---- view: pan and zoom ----
  const Z_MIN = 1 / 32, Z_MAX = 8;
  const zToRange = z => Math.round((Math.log2(z) - Math.log2(Z_MIN)) / (Math.log2(Z_MAX) - Math.log2(Z_MIN)) * 100);
  const rangeToZ = v => 2 ** (Math.log2(Z_MIN) + (v / 100) * (Math.log2(Z_MAX) - Math.log2(Z_MIN)));
  function zoomAt(z, sx, sy) {
    const cv = $('mCv'); z = Math.max(Z_MIN, Math.min(Z_MAX, z));
    if (sx === undefined) { sx = cv.clientWidth / 2; sy = cv.clientHeight / 2; }
    const mx = view.ox + sx / view.z, my = view.oy + sy / view.z;
    view.z = z; view.ox = mx - sx / z; view.oy = my - sy / z;
    clampView(); viewChanged();
  }
  function clampView() {
    if (!map) return;
    const cv = $('mCv'), W = map.width * (map.tileW || 8), H = map.height * (map.tileH || 8), vw = cv.clientWidth / view.z, vh = cv.clientHeight / view.z;
    // the map may leave the view by up to half a window, never further
    view.ox = Math.max(-vw / 2, Math.min(W - vw / 2, view.ox)); view.oy = Math.max(-vh / 2, Math.min(H - vh / 2, view.oy));
  }
  function fit() {
    const cv = $('mCv'), W = map.width * (map.tileW || 8), H = map.height * (map.tileH || 8);
    const z = Math.max(Z_MIN, Math.min(Z_MAX, Math.min((cv.clientWidth - 32) / W, (cv.clientHeight - 32) / H)));
    view = { z, ox: W / 2 - cv.clientWidth / 2 / z, oy: H / 2 - cv.clientHeight / 2 / z };
    viewChanged();
  }
  function centreOn(x, y) {
    const cv = $('mCv'), tw = map.tileW || 8, th = map.tileH || 8;
    if (view.z * tw < 8) view.z = 8 / tw;
    view.ox = (x + 0.5) * tw - cv.clientWidth / 2 / view.z; view.oy = (y + 0.5) * th - cv.clientHeight / 2 / view.z;
    clampView(); viewChanged();
  }
  function keepInView(x, y) {
    const cv = $('mCv'), tw = map.tileW || 8, th = map.tileH || 8, m = 2;
    const vx0 = view.ox / tw, vy0 = view.oy / th, vx1 = (view.ox + cv.clientWidth / view.z) / tw, vy1 = (view.oy + cv.clientHeight / view.z) / th;
    if (x < vx0 + m || x > vx1 - m - 1 || y < vy0 + m || y > vy1 - m - 1) centreOn(x, y);
  }
  function viewChanged() {
    $('mZoom').value = zToRange(view.z);
    $('mZoomVal').textContent = view.z >= 0.995 ? `${Math.round(view.z * 10) / 10}×` : `${Math.max(1, Math.round(view.z * 100))}%`;
    try { if (map) store.set(`tandem.map.view.${map.id}`, JSON.stringify(view)); } catch {}
    syncView(); draw(); drawMini();
  }
  function restoreView() {
    try { const v = JSON.parse(store.get(`tandem.map.view.${map.id}`) || 'null'); if (v && v.z > 0) { view = v; clampView(); viewChanged(); return true; } } catch {}
    return false;
  }

  // ---- drawing ----
  // one tile of the atlas into a cell, turned by xf (see xfSrc: swap first, then the flips, in the cell)
  function drawTile(c, v, x, y, w, h) {
    const t = TILE(v), xf = XF(v), tw = atlas.tileW, th = atlas.tileH, sx = (t % atlas.cols) * tw, sy = Math.floor(t / atlas.cols) * th;
    if (!xf) { c.drawImage(atlas.img, sx, sy, tw, th, x, y, w, h); return; }
    c.save(); c.translate(x, y); c.scale(w, h);
    if (xf & 1) { c.translate(1, 0); c.scale(-1, 1); }
    if (xf & 2) { c.translate(0, 1); c.scale(1, -1); }
    if (xf & 4) c.transform(0, 1, 1, 0, 0, 0);
    c.drawImage(atlas.img, sx, sy, tw, th, 0, 0, 1, 1);
    c.restore();
  }
  function draw() { if (!needDraw) { needDraw = true; requestAnimationFrame(paint); } }
  function paint() {
    needDraw = false;
    const cv = $('mCv'); if (!cv || !map || !active) return;
    const dpr = devicePixelRatio || 1, W = Math.round(cv.clientWidth * dpr), H = Math.round(cv.clientHeight * dpr);
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
    const c = cv.getContext('2d');
    c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, W, H);
    c.setTransform(dpr, 0, 0, dpr, 0, 0); c.imageSmoothingEnabled = false;
    const tw = map.tileW || 8, th = map.tileH || 8, s = view.z, sw = tw * s, shh = th * s;
    const X = x => (x * tw - view.ox) * s, Y = y => (y * th - view.oy) * s;
    c.fillStyle = '#1f3d35'; c.fillRect(X(0), Y(0), map.width * sw, map.height * shh);
    const r = visibleCells();
    const layers = map.layers.filter(l => l.visible !== false);
    if (lod()) {
      if (minimapImg) { c.imageSmoothingEnabled = s * tw < 1; c.drawImage(minimapImg, X(0), Y(0), map.width * sw, map.height * shh); c.imageSmoothingEnabled = false; }
    } else {
      // chunk by chunk, layer by layer: one lookup per chunk, not per cell
      for (let cy = Math.floor(r.y0 / 32); cy * 32 < r.y1; cy++) for (let cx = Math.floor(r.x0 / 32); cx * 32 < r.x1; cx++) {
        const ch = chunks.get(`${cx},${cy}`);
        const xa = Math.max(r.x0, cx * 32), xb = Math.min(r.x1, cx * 32 + 32), ya = Math.max(r.y0, cy * 32), yb = Math.min(r.y1, cy * 32 + 32);
        if (!ch) { c.fillStyle = 'rgba(255,255,255,.05)'; c.fillRect(X(xa), Y(ya), (xb - xa) * sw, (yb - ya) * shh); continue; } // still loading
        for (const l of layers) {
          const a = ch.layers[l.id]; if (!a) continue;
          for (let y = ya; y < yb; y++) for (let x = xa; x < xb; x++) {
            const v = a[(y - cy * 32) * 32 + (x - cx * 32)];
            if (v === EMPTY) continue;
            if (atlas && TILE(v) < map.tiles.count) drawTile(c, v, X(x), Y(y), sw + 0.02, shh + 0.02);
            else { c.fillStyle = '#ff00ff'; c.fillRect(X(x), Y(y), sw, shh); }
          }
        }
      }
    }
    // markers: a square in the kind's colour with its character
    const lid = new Set(layers.map(l => l.id));
    for (const m of map.markers) {
      if (!lid.has(m.layer) || m.x < r.x0 - 1 || m.x > r.x1 || m.y < r.y0 - 1 || m.y > r.y1) continue;
      const k = Math.max(3, Math.min(sw, shh) * 0.62), mx = X(m.x) + (sw - k) / 2, my = Y(m.y) + (shh - k) / 2;
      c.fillStyle = '#000'; c.fillRect(mx - 1, my - 1, k + 2, k + 2);
      c.fillStyle = KIND_COLOUR[m.kind] || KIND_COLOUR.other; c.fillRect(mx, my, k, k);
      if (k >= 11) { c.fillStyle = '#111'; c.font = `700 ${Math.round(k * 0.7)}px ui-monospace, Menlo, monospace`; c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText(m.char || stampChar(m) || '?', mx + k / 2, my + k / 2 + 1); }
    }
    if (grid && sw >= 6) {
      c.beginPath();
      for (let x = r.x0; x <= r.x1; x++) { c.moveTo(Math.round(X(x)) + 0.5, Y(r.y0)); c.lineTo(Math.round(X(x)) + 0.5, Y(r.y1)); }
      for (let y = r.y0; y <= r.y1; y++) { c.moveTo(X(r.x0), Math.round(Y(y)) + 0.5); c.lineTo(X(r.x1), Math.round(Y(y)) + 0.5); }
      c.strokeStyle = 'rgba(255,255,255,.08)'; c.lineWidth = 1; c.stroke();
    }
    if (grid && sw * 32 >= 48) { // chunk lines every 32 cells, to find your way round a big map
      c.beginPath();
      for (let x = Math.ceil(r.x0 / 32) * 32; x <= r.x1; x += 32) { c.moveTo(Math.round(X(x)) + 0.5, Y(r.y0)); c.lineTo(Math.round(X(x)) + 0.5, Y(r.y1)); }
      for (let y = Math.ceil(r.y0 / 32) * 32; y <= r.y1; y += 32) { c.moveTo(X(r.x0), Math.round(Y(y)) + 0.5); c.lineTo(X(r.x1), Math.round(Y(y)) + 0.5); }
      c.strokeStyle = 'rgba(242,193,78,.25)'; c.stroke();
    }
    c.strokeStyle = 'rgba(0,0,0,.6)'; c.lineWidth = 2; c.strokeRect(X(0) - 1, Y(0) - 1, map.width * sw + 2, map.height * shh + 2);
    const ghost = (x, y) => { if (!inMap(x, y) || brush.type !== 'tile' || !atlas) return; c.globalAlpha = 0.55; drawTile(c, withXf(brush.index, bxf), X(x), Y(y), sw, shh); c.globalAlpha = 1; };
    const box = (x, y, w, h, colour, dash) => { c.save(); c.strokeStyle = colour; c.lineWidth = 2; if (dash) c.setLineDash([6, 4]); c.strokeRect(X(x) + 1, Y(y) + 1, w * sw - 2, h * shh - 2); c.restore(); };
    // a box being dragged
    const rectFrom = drag && drag.kind === 'rect' ? [drag.a, drag.b] : kanchor && tool === 'rect' && kcur ? [kanchor, kcur] : null;
    if (rectFrom) {
      const [a, b] = rectFrom, x0 = Math.min(a[0], b[0]), y0 = Math.min(a[1], b[1]), x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]);
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (!(drag && drag.outline) || x === x0 || y === y0 || x === x1 || y === y1) ghost(x, y);
      box(x0, y0, x1 - x0 + 1, y1 - y0 + 1, '#f2c14e');
    }
    const selFrom = drag && drag.kind === 'sel' ? [drag.a, drag.b] : kanchor && tool === 'select' && kcur ? [kanchor, kcur] : null;
    if (selFrom) { const [a, b] = selFrom; box(Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(a[0] - b[0]) + 1, Math.abs(a[1] - b[1]) + 1, '#f2c14e', true); }
    if (sel) {
      const dx = drag && drag.kind === 'move' ? drag.dx : 0, dy = drag && drag.kind === 'move' ? drag.dy : 0;
      if (dx || dy) { // the block, lifted, where it would land
        c.globalAlpha = 0.8;
        for (const l of layers) for (let y = sel.y; y < sel.y + sel.h; y++) for (let x = sel.x; x < sel.x + sel.w; x++) {
          const v = cellAt(l.id, x, y); if (v === undefined || v === EMPTY || !atlas) continue;
          drawTile(c, v, X(x + dx), Y(y + dy), sw, shh);
        }
        c.globalAlpha = 1;
      }
      box(sel.x + dx, sel.y + dy, sel.w, sel.h, '#f2c14e', true);
    }
    if (hover && !drag && (tool === 'paint' || tool === 'rect' || tool === 'fill') && brush.type === 'tile' && !spaceDown) ghost(hover[0], hover[1]);
    if (hover && inMap(hover[0], hover[1])) box(hover[0], hover[1], 1, 1, 'rgba(255,255,255,.85)');
    if (kcur && document.activeElement === cv) box(kcur[0], kcur[1], 1, 1, '#f2c14e');
    // other people
    for (const p of people) {
      if (p.author === T.me() || Date.now() - p.at > 120000 || !inMap(p.x, p.y)) continue;
      const col = T.tagOf(p.author);
      box(p.x, p.y, 1, 1, col);
      if (p.sel) box(p.sel.x, p.sel.y, p.sel.w, p.sel.h, col, true);
      c.font = '600 11px "Bricolage Grotesque", system-ui, sans-serif'; c.textAlign = 'left'; c.textBaseline = 'bottom';
      const w = c.measureText(p.author).width + 8;
      c.fillStyle = col; c.fillRect(X(p.x), Y(p.y) - 16, w, 15); c.fillStyle = '#fff'; c.fillText(p.author, X(p.x) + 4, Y(p.y) - 3);
    }
  }
  function refreshMini(now) {
    clearTimeout(miniTimer);
    miniTimer = setTimeout(() => {
      if (!map) return;
      const img = new Image(), id = map.id;
      img.onload = () => { if (map && map.id === id) { minimapImg = img; drawMini(); if (lod()) draw(); } };
      img.src = `${base()}/minimap.png?v=${map.version}-${Date.now()}`;
    }, now ? 0 : 1200);
  }
  function drawMini() {
    const cv = $('mMini'); if (!cv || !map) return;
    const wpx = cv.clientWidth || 208, k = Math.min(wpx / map.width, 220 / map.height), W = Math.max(1, Math.round(map.width * k)), H = Math.max(1, Math.round(map.height * k));
    const dpr = devicePixelRatio || 1;
    cv.style.height = H + 'px'; cv.width = Math.round(wpx * dpr); cv.height = Math.round(H * dpr);
    const c = cv.getContext('2d'); c.setTransform(dpr, 0, 0, dpr, 0, 0);
    const ox = (wpx - W) / 2;
    c.fillStyle = '#16221e'; c.fillRect(0, 0, wpx, H);
    if (minimapImg) { c.imageSmoothingEnabled = k < 1; c.drawImage(minimapImg, ox, 0, W, H); }
    const main = $('mCv'), tw = map.tileW || 8, th = map.tileH || 8;
    const vx = ox + (view.ox / tw) * k, vy = (view.oy / th) * k, vw = (main.clientWidth / view.z / tw) * k, vh = (main.clientHeight / view.z / th) * k;
    c.strokeStyle = '#f2c14e'; c.lineWidth = 2; c.strokeRect(vx, vy, vw, vh);
    cv.dataset.k = k; cv.dataset.ox = ox;
  }

  // ---- input ----
  function cellFromEvent(e) {
    const r = $('mCv').getBoundingClientRect(), tw = map.tileW || 8, th = map.tileH || 8;
    const sx = e.clientX - r.left, sy = e.clientY - r.top;
    return [Math.floor((view.ox + sx / view.z) / tw), Math.floor((view.oy + sy / view.z) / th), sx, sy];
  }
  let lastPresence = 0;
  function presence(x, y, force) {
    const now = Date.now(); if (!force && now - lastPresence < 120) return; lastPresence = now;
    fetch(`${base()}/presence`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author: T.me(), x, y, sel }) }).catch(() => {});
  }
  function wire() {
    const cv = $('mCv');
    document.querySelectorAll('#mTools [data-mtool]').forEach(b => { b.onclick = () => setTool(b.dataset.mtool); });
    // the toolbar is one tab stop; arrows move along it (the sprite rail does the same)
    $('mTools').addEventListener('keydown', e => {
      if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return;
      const bs = [...document.querySelectorAll('#mTools [data-mtool]')], i = bs.indexOf(document.activeElement);
      if (i < 0) return; e.preventDefault();
      bs[(i + (e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : -1) + bs.length) % bs.length].focus();
    });
    $('mVary').onclick = () => { vary = !vary; store.set('tandem.map.vary', vary ? '1' : '0'); markTools(); T.note(vary ? 'Auto-variation on: tiles with variants are mixed, never the same as the left or upper neighbour.' : 'Auto-variation off.'); };
    $('mGrid').onclick = () => { grid = !grid; store.set('tandem.map.grid', grid ? '1' : '0'); markTools(); draw(); };
    $('mUndo').onclick = () => undoRedo('undo');
    $('mRedo').onclick = () => undoRedo('redo');
    $('mZoomIn').onclick = () => zoomAt(view.z * 1.5);
    $('mZoomOut').onclick = () => zoomAt(view.z / 1.5);
    $('mZoom').oninput = () => zoomAt(rangeToZ(Number($('mZoom').value)));
    $('mZoomFit').onclick = fit;
    $('mZoomOne').onclick = () => zoomAt(1);
    $('mSelDone').onclick = () => { sel = null; markTools(); draw(); };
    $('mSelDel').onclick = deleteSel;
    $('mSelTurn').onclick = () => turn(XF_R90, 'Turned');
    $('mSelFlip').onclick = () => turn(XF_H, 'Mirrored');
    $('mTurnR').onclick = () => turn(XF_R90, 'Turned');
    $('mTurnL').onclick = () => turn(XF_R270, 'Turned');
    $('mFlipH').onclick = () => turn(XF_H, 'Mirrored');
    $('mFlipV').onclick = () => turn(XF_V, 'Flipped');
    $('mTurnReset').onclick = () => { bxf = 0; renderTurn(); draw(); T.note('New tiles are painted as they are.'); };
    $('mTsPick').onchange = () => { $('mTsUse').disabled = !$('mTsPick').value || $('mTsPick').value === map.tileset; };
    $('mTsForm').onsubmit = async e => {
      e.preventDefault();
      const id = $('mTsPick').value; if (!id || id === map.tileset) return;
      const j = await api('settings', { tileset: id });
      if (j) { T.note(`This map now uses the tiles of “${T.sprites().find(d => d.id === id)?.name || id}”.`); $('mTsPick').blur(); }
      else fillTsPick();
    };
    // tiles: roving focus, arrows move, Enter or Space picks
    $('mTiles').addEventListener('keydown', e => {
      const bs = [...$('mTiles').querySelectorAll('.mtile')], i = bs.indexOf(document.activeElement); if (i < 0) return;
      const cols = Math.max(1, Math.round($('mTiles').clientWidth / (bs[0].offsetWidth + 4)));
      const to = { ArrowRight: i + 1, ArrowLeft: i - 1, ArrowDown: i + cols, ArrowUp: i - cols, Home: 0, End: bs.length - 1 }[e.key];
      if (to === undefined) return; e.preventDefault();
      const j = Math.max(0, Math.min(bs.length - 1, to)); bs.forEach(b => { b.tabIndex = -1; }); bs[j].tabIndex = 0; bs[j].focus();
    });
    $('mTileForm').onsubmit = async e => {
      e.preventDefault(); if (brush.type !== 'tile') return;
      const j = await api('tiles', { set: { tile: brush.index, name: $('mTName').value, char: $('mTChar').value, flags: $('mTFlags').value, group: $('mTGroup').value } });
      if (j) { map.tiles = j; renderTiles(); T.note(`Tile ${brush.index} saved.`); }
    };
    $('mStampForm').onsubmit = async e => {
      e.preventDefault();
      const j = await api('stamps', { add: { char: $('mSChar').value, kind: $('mSKind').value, name: $('mSName').value || $('mSKind').value } });
      if (j) { $('mSChar').value = ''; $('mSName').value = ''; T.note('Stamp added.'); }
    };
    $('mGodotRes').value = store.get('tandem.map.godotRes') || 'levels';
    $('mGodotRes').oninput = () => { if (map) godotLinks(); };
    $('mSizeForm').onsubmit = e => { e.preventDefault(); api('settings', { width: Number($('mW').value), height: Number($('mH').value) }); };
    $('mImportInto').onclick = () => $('mImportFile').click();
    $('mImportFile').onchange = async e => {
      const f = e.target.files[0]; e.target.value = ''; if (!f) return;
      const j = await api('import', { ascii: await f.text(), x: 0, y: 0 });
      if (j) T.note(`Imported ${f.name}: ${j.changed} cells, ${j.markers} markers. One undo step.`);
    };
    T.menu($('mAddLayer'), $('mAddMenu'));
    $('mAddTiles').onclick = async () => { const j = await api('layers', { add: { name: '', kind: 'tiles', above: curLayer } }); if (j && j.layer) curLayer = j.layer; };
    $('mAddObj').onclick = async () => { const j = await api('layers', { add: { name: 'Objects', kind: 'objects', above: curLayer } }); if (j && j.layer) curLayer = j.layer; };
    $('mUpLayer').onclick = () => api('layers', { move: { id: curLayer, to: map.layers.findIndex(l => l.id === curLayer) + 1 } });
    $('mDownLayer').onclick = () => api('layers', { move: { id: curLayer, to: map.layers.findIndex(l => l.id === curLayer) - 1 } });
    T.armed($('mDelLayer'), () => `Delete “${layer()?.name}”?`, () => api('layers', { remove: curLayer }));

    // the map: paint with the pointer, pan with Space-drag, the middle button or scrolling; ⌘-scroll zooms
    cv.addEventListener('pointerdown', e => {
      if (!map) return;
      cv.focus({ preventScroll: true });
      const [x, y, sx, sy] = cellFromEvent(e);
      if (e.button === 1 || spaceDown) { drag = { kind: 'pan', sx, sy, ox: view.ox, oy: view.oy }; cv.classList.add('panning'); cv.setPointerCapture(e.pointerId); return; }
      if (e.button !== 0) return;
      cv.setPointerCapture(e.pointerId);
      kcur = null;
      if (tool === 'pick' || (e.altKey && tool === 'paint')) { pick(x, y); return; }
      if (tool === 'paint' && brush.type === 'stamp') { if (inMap(x, y)) placeMarker(x, y); return; }
      if (tool === 'select') {
        if (sel && x >= sel.x && y >= sel.y && x < sel.x + sel.w && y < sel.y + sel.h) drag = { kind: 'move', from: [x, y], dx: 0, dy: 0, copy: e.altKey };
        else drag = { kind: 'sel', a: [x, y], b: [x, y] };
        draw(); return;
      }
      if (!inMap(x, y) || !canPaint()) return;
      if (tool === 'fill') { useAt(x, y, e); return; }
      if (tool === 'rect') { if (brush.type === 'tile') drag = { kind: 'rect', a: [x, y], b: [x, y], outline: e.shiftKey }; draw(); return; }
      if (tool === 'paint' || tool === 'erase') { drag = { kind: 'stroke', erase: tool === 'erase', cells: new Map(), last: [x, y] }; strokeAdd(x, y); draw(); }
    });
    cv.addEventListener('pointermove', e => {
      if (!map) return;
      const [x, y, sx, sy] = cellFromEvent(e);
      if (drag && drag.kind === 'pan') { view.ox = drag.ox - (sx - drag.sx) / view.z; view.oy = drag.oy - (sy - drag.sy) / view.z; clampView(); viewChanged(); return; }
      const moved = !hover || hover[0] !== x || hover[1] !== y;
      hover = [x, y];
      if (moved) {
        const t = inMap(x, y) ? topTile(x, y) : null;
        $('coords').textContent = inMap(x, y) ? `${x}, ${y}` : '';
        $('where').textContent = t || (inMap(x, y) ? 'empty' : '');
        if (inMap(x, y)) presence(x, y);
      }
      if (drag && drag.kind === 'stroke') { for (const [cx, cy] of cellsLine(drag.last, [x, y])) strokeAdd(cx, cy); drag.last = [x, y]; }
      else if (drag && (drag.kind === 'rect' || drag.kind === 'sel')) { drag.b = [Math.max(0, Math.min(map.width - 1, x)), Math.max(0, Math.min(map.height - 1, y))]; drag.outline = drag.kind === 'rect' ? e.shiftKey : false; }
      else if (drag && drag.kind === 'move') { drag.dx = x - drag.from[0]; drag.dy = y - drag.from[1]; drag.copy = e.altKey; }
      if (moved || drag) draw();
    });
    const up = () => {
      if (!drag) return;
      const d = drag;
      if (d.kind === 'pan') { drag = null; cv.classList.remove('panning'); return; }
      if (d.kind === 'stroke') { strokeEnd(); draw(); return; }
      drag = null;
      if (d.kind === 'rect') commitRect(d.a, d.b, d.outline);
      if (d.kind === 'sel') { if (d.a[0] === d.b[0] && d.a[1] === d.b[1] && sel) { sel = null; markTools(); } else setSel(d.a, d.b); presence(d.b[0], d.b[1], true); }
      if (d.kind === 'move') moveSel(d.dx, d.dy, d.copy);
      draw();
    };
    cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
    cv.addEventListener('pointerleave', () => { hover = null; $('coords').textContent = ''; $('where').textContent = `On ${layer()?.name || ''}`; draw(); });
    cv.addEventListener('wheel', e => {
      if (!map) return; e.preventDefault();
      const [, , sx, sy] = cellFromEvent(e);
      if (e.ctrlKey || e.metaKey) zoomAt(view.z * Math.pow(1.0018, -e.deltaY * (e.deltaMode === 1 ? 16 : 1)), sx, sy);
      else { view.ox += (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) / view.z; view.oy += (e.shiftKey && !e.deltaX ? 0 : e.deltaY) / view.z; clampView(); viewChanged(); }
    }, { passive: false });
    cv.addEventListener('focus', () => { if (!kcur && map && cv.matches(':focus-visible')) { const r = visibleCells(); kcur = [Math.floor((r.x0 + r.x1) / 2), Math.floor((r.y0 + r.y1) / 2)]; } draw(); });
    cv.addEventListener('blur', draw);
    // keyboard on the map: arrows move the cell cursor, Space/Enter use the tool
    cv.addEventListener('keydown', e => {
      if (!map) return;
      const arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (arrows && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        const n = e.shiftKey ? 8 : 1;
        if (tool === 'select' && sel && !kanchor && !e.altKey) { moveSel(arrows[0] * n, arrows[1] * n, false); return; }
        if (!kcur) kcur = hover && inMap(hover[0], hover[1]) ? hover.slice() : [0, 0];
        kcur = [Math.max(0, Math.min(map.width - 1, kcur[0] + arrows[0] * n)), Math.max(0, Math.min(map.height - 1, kcur[1] + arrows[1] * n))];
        keepInView(kcur[0], kcur[1]); presence(kcur[0], kcur[1]);
        const t = topTile(kcur[0], kcur[1]);
        $('coords').textContent = `${kcur[0]}, ${kcur[1]}`; T.note(`${kcur[0]}, ${kcur[1]}${t ? `: ${t}` : ': empty'}`);
        draw(); return;
      }
      // Space with the mouse (no keyboard cursor) holds the hand: drag to pan
      if (e.key === ' ' && !kcur) { e.preventDefault(); spaceDown = true; cv.classList.add('panning'); return; }
      if ((e.key === ' ' || e.key === 'Enter') && kcur) {
        e.preventDefault();
        const [x, y] = kcur;
        if (tool === 'rect' || tool === 'select') {
          if (!kanchor) { kanchor = [x, y]; T.note(`Corner set at ${x}, ${y}. Move, then press Space again.`); }
          else { if (tool === 'rect') commitRect(kanchor, kcur, e.shiftKey); else setSel(kanchor, kcur); kanchor = null; }
          draw(); return;
        }
        useAt(x, y, e); return;
      }
      if (e.key === 'Escape' && (kanchor || sel)) { e.preventDefault(); kanchor = null; sel = null; markTools(); T.note('Cancelled.'); draw(); }
    });
    // the minimap: click or drag to go there
    const mini = $('mMini');
    const goMini = e => {
      if (!map) return;
      const r = mini.getBoundingClientRect(), k = Number(mini.dataset.k) || 1, ox = Number(mini.dataset.ox) || 0;
      centreOnFree((e.clientX - r.left - ox) / k, (e.clientY - r.top) / k);
    };
    mini.addEventListener('pointerdown', e => { mini.setPointerCapture(e.pointerId); goMini(e); mini.onpointermove = goMini; });
    mini.addEventListener('pointerup', () => { mini.onpointermove = null; });
    addEventListener('resize', () => { if (active) { clampView(); renderTiles(); draw(); drawMini(); syncView(); } });
    addEventListener('keyup', e => { if (e.key === ' ') { spaceDown = false; cv.classList.remove('panning'); } });
    addEventListener('keydown', onKey);
    // new map and ASCII import dialogs
    $('mapCancel').onclick = () => $('mapDialog').close();
    $('mapTileset').onchange = tilesetHint;
    $('mapForm').onsubmit = async e => {
      e.preventDefault();
      const body = { name: $('mapName').value.trim() || 'Untitled map', width: Number($('mapW').value), height: Number($('mapH').value), tileset: $('mapTileset').value || undefined, ...($('mapRedline').checked ? { stamps: 'redline' } : {}), ...(T.project && T.project() ? { project: T.project() } : {}) };
      const r = await fetch('/api/maps', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author: T.me(), ...body }) });
      const j = await r.json();
      if (!r.ok) { $('mapErr').textContent = j.error; return; }
      $('mapDialog').close(); open(j.id);
    };
    $('mapImportCancel').onclick = () => $('mapImportDialog').close();
    $('mapImportNew').onchange = async e => {
      const f = e.target.files[0]; e.target.value = ''; if (!f) return;
      importText = await f.text();
      const lines = importText.replace(/\n$/, '').split('\n');
      $('mapImportWhat').textContent = `${f.name}: ${Math.max(...lines.map(l => l.trimEnd().length))}×${lines.length} cells.`;
      $('mapImportName').value = f.name.replace(/\.\w+$/, '').replace(/[_-]+/g, ' ').slice(0, 60);
      fillTilesets($('mapImportTs'), true);
      $('mapImportErr').textContent = ''; $('mapImportDialog').showModal(); $('mapImportName').select();
    };
    $('mapImportForm').onsubmit = async e => {
      e.preventDefault();
      const qs = new URLSearchParams({ name: $('mapImportName').value.trim() || 'Imported map', author: T.me(), ...($('mapImportTs').value ? { tileset: $('mapImportTs').value } : {}), ...(T.project && T.project() ? { project: T.project() } : {}) });
      const r = await fetch('/api/maps/import?' + qs, { method: 'POST', body: importText });
      const j = await r.json();
      if (!r.ok) { $('mapImportErr').textContent = j.error; return; }
      $('mapImportDialog').close(); open(j.id);
      T.note(`Imported: ${j.width}×${j.height}, ${j.markers} markers.`);
    };
  }
  let importText = '';
  function centreOnFree(x, y) { // centre on a (fractional) cell, at the current zoom
    const cv = $('mCv'), tw = map.tileW || 8, th = map.tileH || 8;
    view.ox = x * tw - cv.clientWidth / 2 / view.z; view.oy = y * th - cv.clientHeight / 2 / view.z; clampView(); viewChanged();
  }
  function topTile(x, y) {
    for (const l of [...map.layers].reverse()) {
      if (l.visible === false) continue;
      const m = map.markers.find(k => k.layer === l.id && k.x === x && k.y === y);
      if (m) return `${m.kind}${m.name ? ' ' + m.name : ''} (${l.name})`;
      const v = cellAt(l.id, x, y);
      if (v !== undefined && v !== EMPTY) { const t = tileOf(TILE(v)); return `tile ${TILE(v)}${t && t.name ? ' ' + t.name : ''}${XF(v) ? `, ${xfWords(XF(v))}` : ''} (${l.name})`; }
    }
    return '';
  }
  async function undoRedo(which) {
    const j = await api(which, {});
    if (j) T.note(j[which === 'undo' ? 'undid' : 'redid'] ? `${which === 'undo' ? 'Undid' : 'Redid'} ${j.changed} cell${j.changed === 1 ? '' : 's'}${j.markers ? ` and ${j.markers} marker${j.markers === 1 ? '' : 's'}` : ''}.` : `Nothing of yours to ${which}.`);
  }
  function onKey(e) {
    if (!active) return;
    if (e.target.matches('input, select, textarea') || document.querySelector('dialog[open]')) return;
    const k = e.key.toLowerCase(), mod = e.metaKey || e.ctrlKey;
    if (mod && k === 'z') { e.preventDefault(); undoRedo(e.shiftKey ? 'redo' : 'undo'); return; }
    if (mod && k === 'y') { e.preventDefault(); undoRedo('redo'); return; }
    if (mod && k === 'a' && tool === 'select') { e.preventDefault(); sel = { x: 0, y: 0, w: map.width, h: map.height }; markTools(); draw(); return; }
    if (mod || e.altKey) return;
    if ((e.key === 'Delete' || e.key === 'Backspace') && sel) { e.preventDefault(); deleteSel(); return; }
    if (e.key === 'Escape' && sel) { sel = null; markTools(); draw(); return; }
    const t = { b: 'paint', r: 'rect', g: 'fill', e: 'erase', i: 'pick', m: 'select' }[k];
    if (t && !e.shiftKey) { setTool(t); return; }
    if (k === 'v') $('mVary').click();
    if (k === 'z') { e.preventDefault(); turn(e.shiftKey ? XF_R270 : XF_R90, 'Turned'); return; }
    if (k === 'x' && !e.shiftKey) { e.preventDefault(); turn(XF_H, 'Mirrored'); return; }
    if (k === 'y' && !e.shiftKey) { e.preventDefault(); turn(XF_V, 'Flipped'); return; }
    if (e.key === '#') $('mGrid').click();
    if (e.key === '+' || e.key === '=') zoomAt(view.z * 1.5);
    if (e.key === '-') zoomAt(view.z / 1.5);
    if (e.key === '0') fit();
    if (e.key === '1') zoomAt(1);
    if ((e.key === '[' || e.key === ']') && map.tiles && map.tiles.count) { e.preventDefault(); const i = brush.type === 'tile' ? brush.index : 0; setBrush({ type: 'tile', index: (i + (e.key === ']' ? 1 : -1) + map.tiles.count) % map.tiles.count }); }
  }

  // ---- activity ----
  const relTime = t => { const s = (Date.now() - t) / 1000; return s < 45 ? 'now' : s < 3600 ? `${Math.round(s / 60)} min` : s < 86400 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} d`; };
  function log(author, text, at) {
    const feed = $('mFeed'); feed.querySelector('.empty')?.remove();
    const li = document.createElement('li');
    const dot = document.createElement('i'); dot.style.background = T.tagOf(author);
    const what = document.createElement('span'); what.textContent = `${author === T.me() ? 'You' : author} ${text}`;
    const tm = document.createElement('time'); tm.dateTime = new Date(at).toISOString(); tm.textContent = relTime(at); tm.title = new Date(at).toLocaleString();
    li.append(dot, what, tm); feed.prepend(li);
    while (feed.children.length > 40) feed.lastChild.remove();
  }

  // ---- new map / import, called from the sprite page's menus and the picker ----
  async function fillTilesets(sel0, withPlaceholder) {
    sel0.innerHTML = '';
    if (withPlaceholder) sel0.add(new Option('Placeholder tiles (. floor, # wall)', ''));
    else sel0.add(new Option('None yet', ''));
    for (const d of [...T.sprites()].sort((a, b) => a.name.localeCompare(b.name))) sel0.add(new Option(`${d.name} (${d.width}×${d.height}, ${d.frames} frame${d.frames === 1 ? '' : 's'})`, d.id));
    const last = store.get('tandem.map.tileset');
    if (last && [...sel0.options].some(o => o.value === last)) sel0.value = last;
  }
  async function tilesetHint() {
    const id = $('mapTileset').value; store.set('tandem.map.tileset', id);
    if (!id) { $('mapTsHint').textContent = 'Pick a sprite: its frames, or the cells of its tile grid, are the tiles.'; return; }
    const t = await fetch(`/api/tilesets/${encodeURIComponent(id)}`).then(r => r.json()).catch(() => null);
    $('mapTsHint').textContent = t && t.count ? `${t.count} tile${t.count === 1 ? '' : 's'} of ${t.tileW}×${t.tileH} px (${t.sheet ? 'cells of its tile grid' : 'its frames'}).` : '';
  }
  function newMap() {
    build();
    $('mapName').value = ''; $('mapErr').textContent = '';
    fillTilesets($('mapTileset'), false); tilesetHint();
    $('mapDialog').showModal(); $('mapName').focus();
  }
  function importAscii() { build(); $('mapImportNew').click(); }
  function setList(list) { mapsList = list; T.mapsChanged(); }
  fetch('/api/maps').then(r => r.json()).then(setList).catch(() => {});
  $('newMapItem')?.addEventListener('click', newMap);
  $('importMapItem')?.addEventListener('click', importAscii);

  // cell(layer name, x, y): the tile this page holds there (undefined while its chunk is not loaded), for checks
  const cell = (name, x, y) => { const l = map && map.layers.find(z => z.name === name); return l ? cellAt(l.id, x, y) : undefined; };
  window.TandemMaps = { open, close, newMap, importAscii, setList, cell, list: () => mapsList, get active() { return active; }, get id() { return map ? map.id : null; }, get loadedChunks() { return chunks.size; } };
})();
