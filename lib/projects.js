// Projects group sprites and tile maps. The list (id, name, order) lives in data/projects.json; each
// sprite or map names its project in its own file (`project`, absent = Unsorted), so moving one never
// touches the others, and deleting a project only clears that field: no sprite is ever deleted with it.
const fs = require('fs');
const path = require('path');

const RESERVED = new Set(['all', 'unsorted', 'none']);
const MAX_PROJECTS = 200;

function create({ DATA, httpError }) {
  const FILE = path.join(DATA, 'projects.json');
  let list = []; // [{ id, name, order }], kept sorted by order

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      const arr = Array.isArray(raw) ? raw : Array.isArray(raw.projects) ? raw.projects : [];
      list = arr.filter(p => p && typeof p.id === 'string' && p.id && !RESERVED.has(p.id))
        .map((p, i) => ({ id: p.id, name: String(p.name || p.id).slice(0, 60), order: Number.isFinite(p.order) ? p.order : i }));
      renumber();
    } catch (e) { if (e.code !== 'ENOENT') console.error(`could not read ${FILE}: ${e.message}`); list = []; }
  }
  function renumber() { list.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name)); list.forEach((p, i) => { p.order = i; }); }
  function save() { // small and rare: written at once, atomically
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(FILE + '.tmp', JSON.stringify({ projects: list }, null, 1));
    fs.renameSync(FILE + '.tmp', FILE);
  }
  const has = id => typeof id === 'string' && list.some(p => p.id === id);
  function get(id) {
    const p = list.find(q => q.id === id);
    if (!p) throw httpError(404, `No project called "${id}". GET /api/projects lists them.`);
    return p;
  }
  // A project named by id or by name (any case). null, '', "unsorted" and "none" mean no project.
  function resolve(ref) {
    if (ref === undefined || ref === null || ref === '' || ref === false) return null;
    const s = String(ref).trim();
    if (!s || s.toLowerCase() === 'unsorted' || s.toLowerCase() === 'none') return null;
    const p = list.find(q => q.id === s) || list.find(q => q.name.toLowerCase() === s.toLowerCase());
    if (!p) throw httpError(404, `No project called "${s}". GET /api/projects lists them, or make it with POST /api/projects.`);
    return p.id;
  }
  function slug(name) {
    const base = String(name || 'project').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'project';
    let id = RESERVED.has(base) ? `${base}-project` : base, n = 2;
    const root = id;
    while (has(id)) id = `${root}-${n++}`;
    return id;
  }
  const cleanName = n => String(n ?? '').trim().replace(/\s+/g, ' ').slice(0, 60);
  function add(name, id) {
    const nm = cleanName(name);
    if (!nm) throw httpError(400, 'A project needs a name.');
    if (list.length >= MAX_PROJECTS) throw httpError(400, `There are already ${MAX_PROJECTS} projects.`);
    if (list.some(p => p.name.toLowerCase() === nm.toLowerCase())) throw httpError(409, `There is already a project called "${nm}".`);
    const p = { id: slug(id || nm), name: nm, order: list.length };
    list.push(p); save();
    return p;
  }
  function rename(id, name) {
    const p = get(id), nm = cleanName(name);
    if (!nm) throw httpError(400, 'A project needs a name.');
    if (list.some(q => q !== p && q.name.toLowerCase() === nm.toLowerCase())) throw httpError(409, `There is already a project called "${nm}".`);
    p.name = nm; save();
    return p;
  }
  // {ids: [every project id, in the new order]} or {id, to: index}
  function reorder(b) {
    if (Array.isArray(b.ids)) {
      const ids = b.ids.map(String);
      if (ids.length !== list.length || new Set(ids).size !== ids.length || !ids.every(has))
        throw httpError(400, 'reorder needs ids: every project id once, in the new order (or {id, to}).');
      ids.forEach((id, i) => { get(id).order = i; });
    } else {
      const p = get(b.id), to = Number(b.to);
      if (!Number.isInteger(to)) throw httpError(400, 'reorder needs ids: [...] or {id, to: index}.');
      const rest = list.filter(q => q !== p);
      rest.splice(Math.max(0, Math.min(rest.length, to)), 0, p);
      rest.forEach((q, i) => { q.order = i; });
    }
    renumber(); save();
    return list;
  }
  function remove(id) {
    const p = get(id);
    list = list.filter(q => q !== p); renumber(); save();
    return p;
  }
  const all = () => list.map(p => ({ ...p }));

  return { load, has, get, resolve, add, rename, reorder, remove, all, FILE };
}

module.exports = { create, RESERVED };
