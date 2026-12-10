# The app shell and the sector module contract (v1)

One PWA at `/`. Plain ES modules, no build step, no framework. The shell (`core/shell.js`) owns
the router, the sidebar (700 px and up), the phone tab bar (under 700 px), the Talk button, the
conversation sheet, toasts, sheets, the update pill and live events. Each sector is one module,
`public/sectors/<id>.js`, plus an optional `public/sectors/<id>.css`.

Sectors, in sidebar and tab order: `secretary`, `study`, `builder`, `drop`, `settings`
(`SECTOR_IDS` in `shell.js`). A sector turned off in Settings (`/api/settings/app` › `sectors`)
disappears from the sidebar and tab bar; its routes go to Today.

## Routes

`#/<sector>/<path…>[?query]`, e.g. `#/secretary/today`, `#/secretary/calendar/week?date=2026-12-10`,
`#/study/plan`, `#/study/course/EM`, `#/builder/recipes`, `#/builder/recipes/UI`, `#/drop`,
`#/settings/layout`. Notification links use the same hashes (put them in the push's `url`, e.g.
`/#/secretary/briefs/12`). The service worker keeps the hash when a notification is tapped.

Older notification links are mapped on arrival:
`/?open=mail/<id>` → `#/secretary/mail/<id>`, `/?open=brief/<id>` → `#/secretary/briefs/<id>`,
`/?view=calendar&event=<id>` → `#/secretary/calendar/event/<id>`,
`/?view=calendar&ask=<id>` → `#/secretary/calendar/ask/<id>`.

## A sector module

```js
// public/sectors/study.js
export default {
  id: 'study',
  title: 'Study',                       // the sidebar section header (default: the sector's name from settings)
  section: true,                        // false: no folding section, just its nav rows (Drop, Settings)
  css: true,                            // optional; the shell links /sectors/<id>.css if the file exists anyway
  nav: ctx => [                         // sidebar rows; may return a Promise (fetch courses, projects…)
    { path: 'study', label: 'Overview', icon: 'book' },
    { path: 'study/plan', label: 'Study plan', icon: 'clock' },
    { path: 'study/course/EM', label: 'Early Modernity', mono: 'EM' },   // rounded-square monogram
    { path: 'builder/recipes', label: 'recipes', dot: 'working', sub: true }, // status dot, indented row
    { path: 'study/sector', label: 'Study sector', icon: 'people', badge: 2 }, // badge: a count (blue)
  ],
  tab: { path: 'study', label: 'Study', icon: 'book' },   // phone tab bar entry, if any
  render(el, path, ctx) {               // path: array of decoded segments after #/<id>/, e.g. ['course','EM']
    el.append(ctx.h('h1', { class: 'large' }, 'Study'));
    return () => { /* cleanup: timers, players… (ctx.on subscriptions end by themselves) */ };
  },
  talk: path => ({ thread: 'study', name: 'Tutor', chip: 'TU', lead: true, sector: 'study' }),
};
```

- `icon` is a name from `core/icons.js` (`I`), or a trusted `<svg …>` string.
- The sidebar marks the row whose `path` is the longest prefix of the current route.
- Call `ctx.refreshNav('study')` when the list behind `nav` changes (new course, new project).
- `render` is called on every route change inside the sector, into a fresh element. Read the
  query with `ctx.route.query` (a `URLSearchParams`).
- `talk(path)` says who the Talk button talks to on that screen; return `null` to keep whoever
  The owner last talked to (Drop, Settings, Projects list). The target:
  `{ thread, name, chip?, hue?, lead?, sector?, persona?, context?, ask? }`
  - `thread`: the hub thread id (`secretary`, `study`, `builder:<project>`, `builder:<project>:<agent>`)
  - `name`: shown as "Talking to <name>" (use "recipes › Coordinator" style labels)
  - `chip`: the two letters; `lead: true` gives the neutral lead chip, else `hue: 1..6` (`--agent-N`)
  - `persona`, `context()`: what the voice agent is told (see `convo.js`); `context` is called each turn
  - `ask`: text put in the composer when the sheet opens

### Screens with their own composer
Call `ctx.hideTalk(true)` in `render` (project chat, agent thread, Study session): the floating
Talk button hides on that screen only, as the conversation-sheet spec says.

## ctx

| | |
|---|---|
| `api(path, {method, body})` | JSON from the hub; `path` like `/api/tasks` (or `tasks`). Throws `ApiError` (`.status`, `.error`) on non-2xx. A body means POST unless `method` says otherwise. |
| `soft(path, fallback, opts)` | Like `api`, but a missing route (404/405/501), a down service (502/503) or no connection returns `fallback`. Use it for empty states while a route doesn't exist yet. |
| `on(kind, fn)` | Live changes from `GET /api/events` (`fn({type, id})`). Kinds: `tasks threads board tiles briefs mail calendar settings study builder drop sectors`, `'*'` for all, `'reconnect'` after the stream comes back. Returns the unsubscribe; subscriptions made in `render` end with the screen. |
| `go(hash, {replace})` | Navigate: `'#/study/plan'` or `'study/plan'`. |
| `back(fallbackHash)` | Back inside the app, else to `fallbackHash`. |
| `toast(text, {undo, action: {label, run}, ms})` | The bottom toast; `undo` adds an Undo button. |
| `sheet({title, body, actions, left, wide, closeLabel, onClose})` | A modal sheet (phone: bottom sheet; wide: centered card). `body` is a Node. `actions`: `[{label, kind: 'fill'|'tint'|'gray'|'danger', icon, run(close), keep}]`. Returns `{el, body, close}`. |
| `actionSheet(title, [{label, danger, run}])` | An iOS action sheet. |
| `talk(target)` | Opens the conversation sheet on `target` (see `talk` above). `talk()` uses the current screen's target. |
| `tiles(el, place)` | Draws the tile slot for `place` (`'today'`, `'course:<code>'`, `'project:<id>'`, `'sector:<id>'`) from `/api/tiles`, live. Hides itself when empty. |
| `board(el, sector)` | Draws the board items to or from `sector` from `/api/board`, live; tapping one opens it with comments. |
| `esc(s)` | HTML-escapes a string (for the rare template string). |
| `h(tag, attrs, ...kids)` | The safe element builder: strings become text nodes. `attrs`: `class` (string or array), `text`, `style` (object; set through the CSSOM because the CSP forbids style attributes), `data`, `on: {click: fn}`, others as attributes. `raw(html)` marks trusted markup (icons only). |
| `ic(name, size, width, cls)` | An icon element. `iconHtml` gives the markup. |
| `mark(engine, {verb, glyphOnly})` | The local-first marker: `mark('nuc', {verb: 'Replanned'})` → "Replanned on <box name>"; `mark('claude')` → "Claude". |
| `fmt` | Dates in the hub's time zone: `today()`, `dateOf(ms)`, `addDays(d, n)`, `minOf(ms)`, `time(ms)` "4:30 PM", `t12(min)`, `rng(a, b)` "4:00–5:15 PM", `dur(min)`, `dayLabel(d)` "Today"/"Thu"/"Dec 18", `long(d)`, `short(d)`, `wd(d)`, `dayOrd(d)` "Fri 19th", `ago(ms)`, `until(ms)`, `mmss(s)`. |
| `store.get(key, default)`, `store.set(key, value)` | localStorage, namespaced `hub.`, JSON. |
| `settings` | `/api/settings/app`: `user_name`, `box_name`, `sectors` [{id, name, enabled}], `claude_paused`, `claude_daily_runs`, `plan_daily_cap_min`. |
| `boxName`, `userName`, `sectorName(id)` | From settings. Never hard-wire a box name or a person's name in UI text. |
| `setBadge(sectorId, n, isNew)` | A badge on that sector's tab. |
| `refreshNav(id?)`, `hideTalk(on)`, `isWide()`, `route` | See above. |

## Rules (V1-CONTRACT.md)
- Untrusted text (mail, calendar feeds, file names, agent output) only goes in through `h()` / text nodes
  or `esc()`. No inline scripts, no `onclick=` attributes, no `style=` attributes: the CSP is
  `script-src 'self' 'wasm-unsafe-eval'; style-src 'self'`.
- Colors and type only from `tokens.css` and `app.css`. Sector CSS goes in `sectors/<id>.css`.
- Audio never autoplays. Spoken replies in a conversation the owner started are fine.
- Words: "Secretary sector", never "the Secretary agent"; local work is marked with the box name.

## Shared pieces you can import directly
`/core/dom.js` (`h`, `esc`, `raw`, `fill`, `store`, `marked`), `/core/icons.js` (`I`, `icon`,
`iconHtml`), `/core/fmt.js`, `/core/api.js`, `/core/ui.js` (`toast`, `sheet`, `actionSheet`),
`/core/tiles.js` (`tileEl`, `KINDS`), `/core/board.js` (`openBoardItem`, `statusEl`),
`/core/convo.js` (`open(target)`).

## The paperclip
If `public/sectors/drop.js` exports `async function upload(files, dest)`, the conversation
sheet's paperclip calls it with the picked `FileList` and a destination
`{ kind: 'secretary'|'study'|'builder'|'inbox', id?, label }`, and shows the file card. Without
that export the paperclip is hidden.
