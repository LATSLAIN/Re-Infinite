# NOTES — decisions and discovered quirks

All client references below are to the read-only dump
`/Extra/ReZero_Work/Infinity_Lua_Full_TW/` (TW client 2.1.8). Beat ids are given
as evidence for every quirk.

## Parser decisions (tools/extract_story.py)

- Real recursive-descent parser for the Lua subset present in the dump
  (tables, quoted strings with `\n`/`\"`/decimal escapes, long strings, ints,
  floats, `nil` holes). No `[[...]]`, comments, single-quoted strings, hex or
  negative numbers occur in the story dumps (grep-verified), but the parser
  handles them anyway.
- **Duplicate table keys → last wins**, matching Lua constructor semantics.
  `data_story2.lua` repeats ids `101711034/35/36` (e.g. line 7015 then 7455);
  the later entry (with `lihui`) is what a real Lua load would keep. Total
  distinct beat ids: 24115 (file entries: 8482 + 10831 + 4805 = 24118).
- **Bare identifiers in value position** are kept verbatim as strings.
  Two beats carry an unquoted `voice` (a nil global in real Lua):
  `63010354` (`voice = voice_remyounian_uni2`) and `63130055`
  (`voice = voice_rikoris_uni1`). Both are preserved, tracked as quirks, and
  appear in assets.json/quirk lists so Phase 2 can check the assets.
- **Positional `nil` holes preserved** (`lihui = {nil,"story_crusch_csa",nil}` →
  JSON `[null, "story_crusch_csa", null]`), which is what keeps portrait slot
  staging faithful.
- `beats.json` keeps every field verbatim (the PROMPT.md field table omits
  fields that exist in the data: `speek`, `sound`, `choices`, `layer`,
  `lihui_effect`, `lihui_shake`, `lihui_move`, `dialog_shake`, plus a
  `_source` provenance tag).

## Beat semantics from the client (game/ui/story/uistory.lua)

- **`dialog` → textbox style** (`dialogs = {"sence","chat","aside"}`, line 4):
  `1`=sence, `2`=chat, `3`=aside. `dialog = 0` keeps the current style but hides
  the box (`tb[...] = story.dialog ~= 0`, line 1000; onNext line 57) — cinematic
  staging. Missing `dialog` → "chat" (line 682-686).
- **`content` as a number = timed pause** (line 977-998): hides the textbox AND
  all three portrait slots (`Canvas_2/img_character0* = false`) and the top
  buttons, waits `content` seconds, auto-advances. Phase 3 player must dim
  portraits during wait beats, not just hide text.
- **`content` lines are joined with `""`** (`array_join` default in
  `util/define.lua` line 859-874: `if not ct then ct = ""`). The `\n` inside
  content strings is the only line break.
- **Typewriter** (`doText`, line 185-292): per-line `speed`; `speed < 1` means
  `1/speed` characters per 1/60 s frame (line 213-218). Rich-text tags
  `<c`/`<s`/`<i`/`<b`/`</` are tracked so closing tags can be emitted mid-line
  (line 224-249) — the player needs the same to render colored/bold spans.
- **`speek` = which portraits are "speaking"/highlighted** (LIHUI_HILIGHT,
  line 1055-1059): `1/2/3` → that slot; `4`→slots 1+2, `5`→1+3, `6`→2+3,
  `7`→all three; `0` → none. With `speek > 3` a `3` argument is appended to the
  slot's setUI (speaking indicator, line 1103-1114).
- **`name`**: `0`, `""` or absent → narration. Note `0` is *truthy in Lua*, so
  the nameplate shows the raw value in the main box (line 1006 passes `story.name
  or <aside label>`); the log substitutes the "aside" label only when name is
  `0`/`""` (line 421-425). Treat 0/""/nil as narration in the player.
- **`lihui`**: present → replaces the full 3-slot stage (nil slot = hide that
  slot, line 1060-1068); absent → previous portraits persist (line 1096-1101).
  Sprites load as `<name> .. "#0"` slices (line 1064) — `#0` is a sprite-atlas
  slice suffix, not part of the file name.
- **`lihui_effect`** per-slot `{kind, time, delay}` (line 1133-1212): kinds 0
  (crossfade via the `_2` slot image, reads `GetStoryById(id-1).lihui[i]` —
  assumes id-1 adjacency, line 1143), 1-6 slide/pan in-out, 7-8 vertical,
  9-10 fades, 11-13 move between slots, 14 uses `lihui_move` {start,end},
  15-17 zoom in/out. Export/Phase 3 must implement; kind 0 needs the previous
  beat's portrait.
- **`scene_effect` ids → `data_ui_effect.lua`**: `effect_name` numeric `0..12`
  = builtin background transitions (0 instant, 1/2 slide-in L/R, 3/4 slide-out,
  5/6 crossfade, 7 glitch `_Distance`, 8/9 pan, 10/11 zoom, 12 shake);
  string `effect_name` = named particle prefab played through UIEffectManager.
  `type = 1` effects are mutually exclusive; `dialog` field = duration (line
  736-938). Effects persist until replaced (`this.lastEffect`, line 700-728).
  `type = 3` effects run `screenNoise` and *return early* from showNext (line
  857-859).
- **`sound`** (line 636-649): `"*"` = stop channel, `"@name"` = play
  sound.data name, `"#name"` = fade-in, bare `"#"` = fade-out, plain name =
  playSound. 398 beats carry `sound`.
- **`dialog_shake`** `{len, freq, time, delay}` shakes the textbox (line
  1016-1035); **`scene_shake`** the background (line 652-671); **`lihui_shake`**
  per-slot `{len, freq, time, delay, direction}` (direction 1/2/3 = vertical,
  horizontal, both, line 1249-1280); **`layer`** sets slot z-order (line
  1129-1132).
- **`choices`**: 240 beats (e.g. 44, 101, 117) show up to 4 buttons and
  `next` is an array of beat ids — branching (line 105-117, `onChoice` line
  387-392). NOT in the PROMPT.md schema; chains are DAGs with branch edges
  (382 branch edges total).
- **Choice loops are by design** (2): beat 888 (`dialog = 0` staging beat,
  `next = {621, 625}` — branch 621 flows 621→622→623→624→888, re-presenting the
  choice; branch 625 escapes) and beat 2092 (`next = {2093, 2096}` — 2093→2094→
  2095→2092 loops, 2096 escapes). The client simply re-shows the choice UI, so
  these are not client hangs. Phase 3: on loopback, keep the choice beat on
  screen; the extractor classifies them (`choice_loop`) vs structural cycles.
  Beat 248 is a **single-option** choice (`choices = {"幫幫她吧！"}`,
  `next = {249}`) — one button, one target; valid in the client
  (`i <= #story.choices`, line 109-110).
- **Auto-advance**: per-beat `isAuto = 1` → wait 0.8 s then advance (line
  284-288); global auto waits `voiceTime + 1.5` when a voice plays (line
  267-282).
- **`delays`** (line 198-199) is an unassigned global in this client version —
  always nil, so per-line delays are dead code. Documented, ignored.
- **Backlog** (onLog, line 409-442) shows only beats with `content[1] ~= ""`
  and `dialog ~= 0`; nameplate falls back to the aside label for 0/"".
- `PLAYER_NAME_STORY_ID` name-entry flow (line 131-138) and server/collection
  hooks (`cs_book_story_report` etc.) are out of scope (progression/server).

## Structure quirks (chapters/sections/beat tables)

- **`next_id` chains cross chapters**: e.g. section `52000123` (chapter
  51000001) has `next_id = 52000201`, which has `chapter_id = 51000002`. So
  chapter membership comes from the `chapter_id` field only; section order
  inside a chapter is `(part_id, id)` (chapter 1 also owns the parallel part
  52010101-52010115, `part_id = 100102`).
- **751 sections have a `chapter_id` with no `data_chapter` entry** (legacy ids
  100-102 and the 522xxxxx event range) — reported as `orphan_sections`, kept
  in chapters.json.
- **90 beats are reachable from more than one section** (e.g. beat 98021 is
  reached from section-chain 98101's neighbourhood) — listed as `shared_beats`.
- **10156 beats are outside the section tree**: 10347 beats come from 165
  `data_role_intimacy_section` flows and 85 from 4 `data_detec_interactive`
  flows (10,121 orphans explained). Remaining 35 are the name-input tutorial
  (ids 1..96 range incl. 98001-98006; 98015 has no `next` — chain end).
  All flows are resolved in `chapters.json → extra_stories`.
- Chains: 244 sections carry story chains (`story_id`, and `story_id2` for
  post-battle stories on hosted-battle sections). 0 dangling `next` targets,
  0 structural cycles. The only cycles are the 2 by-design choice loops above
  (choice-branch *diamonds*, e.g. 118/123 converging on 124, are not cycles).
- `GetStoryById` (`util/define.lua` line 609-620) checks story, story2, story3
  in order — first match wins. No id collides across the three tables, so
  extraction order is only a safety net.

## Coverage reasoning (data/coverage.md)

Story media lives *inside* Unity bundles, so filename-level presence is limited:
- `exact` — a bundle/file carries the asset's own basename.
- `container` — a family bundle whose name carries the asset token (24 effect
  prefab names matched, e.g. `ui_monvyanwu` in
  `effects-ui-effect_monvyanwu-..._prefab.bundle`).
- `builtin` — numeric scene-effect kinds (12 of 46) are code transitions, no
  asset.
- `family` — the kind's bundle family exists (scene-*, roles-*, sounds-*) but
  sprites/clips are only named *inside* the package: per-asset existence is
  Phase 2's UnityPy scan.
- `missing` — no family at all.
Indexed trees: `/Extra/ReZero_Port_Assets/Assets` (2645 bundles — also holds
`sounds-bgm*`, `scene-story_unity.bundle`, `roles-*`),
`UnityProjects/Infinity/.../StreamingAssets` (effects/roles), `build_assets`
StreamingAssets. The original OBB `main.12.*.obb` keeps hash-named
`assets/bin/Data/<md5>` bundles — not name-indexable; `BUNDLE_NAMES.jsonl` in
ReZero_Work indexes base UI bundles only and contains no story media.