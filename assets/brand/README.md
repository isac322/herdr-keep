# herdr-keep Brand Kit

SVG-first brand assets for `herdr-keep`, built deterministically from one constants file ([`brand.json`](brand.json)) and one generator ([`build.py`](build.py)) with both **Light (Warm Ivory)** and **Dark (Obsidian)** themes.

## Concept

Origin concept **`R20-07`**: a clockwise tapered spiral horn referencing Herdr's ram silhouette, encircling an inner circular track with three agent-state beads (**cyan** working, **amber** awaiting/snoozed, **emerald** done) and exiting through a sharp emerald directional arrowhead. All typography is outlined to `<path>` elements via `usvg` so committed SVGs require no installed fonts.

## Files

| Folder | Files | Purpose | Ground |
|---|---|---|---|
| `mark/` | `mark-color-{light,dark}.svg` | Full mark (≥32 px) | Light / Dark |
| `mark/` | `mark-small-{light,dark}.svg` | Simplified mark (16–24 px, thicker strokes, no inner coil) | Light / Dark |
| `mark/` | `mark-mono-{black,white,currentcolor}.svg` | Single-color & inline UI chrome marks | Any |
| `logo/` | `logo-horizontal-{light,dark,mono}.svg` | Horizontal lockup (mark + outlined wordmark) | Light / Dark / Any |
| `logo/` | `logo-stacked-{light,dark}.svg` | Stacked square lockup | Light / Dark |
| `logo/` | `wordmark-{light,dark}.svg` | Outlined wordmark only | Light / Dark |
| `icon/` | `icon-app{,-light,-dark}.svg` | Full-bleed square app icon masters | Light / Dark |
| `icon/` | `icon-1024{,-light,-dark}.png`, `icon-512-{light,dark}.png` | Desktop/mobile app icon rasters | Light / Dark |
| `icon/` | `avatar-github{,-dark}.png` | Circle-crop-safe 512×512 avatars | Light / Dark |
| `favicon/` | `favicon.svg` | Adaptive SVG favicon (`prefers-color-scheme: dark`) | Light / Dark |
| `favicon/` | `favicon.ico` | Multi-frame 16/32/48 px ICO | Light |
| `favicon/` | `apple-touch-icon{,-dark}.png` | 180×180 iOS touch icons (opaque) | Light / Dark |
| `favicon/` | `icon-192.png`, `icon-512{,-dark}.png` | Web manifest icons (`purpose: any`) | Light / Dark |
| `favicon/` | `icon-maskable-512{,-dark}.png` | Android/PWA adaptive icons (80% safe circle) | Light / Dark |
| `favicon/` | `site.webmanifest` | Web app manifest | Any |
| `social/` | `social-github{,-light}.{svg,png}` | 1280×640 GitHub social preview cards (< 1 MB) | Dark / Light |
| `social/` | `og{,-light}.{svg,png}` | 1200×630 Open Graph cards | Dark / Light |
| `social/` | `readme-banner-{dark,light}.svg` | 1280×320 README header banners (`<picture>`) | Dark / Light |
| `palette/` | `tokens.json`, `palette.css`, `palette.svg` | Role tokens, CSS vars, and WCAG contrast sheet | Both |
| `layouts/keep.svg` | Synchronized Herdr Settings → Layouts preview | Embedded dark mini-mark on Option B wireframe | Dark |

## Palette (Contrast vs Theme Ground)

| Role | Light | Ratio vs `#F5F2EA` | Dark | Ratio vs `#0B0D12` | Usage |
|---|---|---:|---|---:|---|
| `ground` | `#F5F2EA` | 1.00:1 | `#0B0D12` | 1.00:1 | Canvas background |
| `surface` | `#FFFFFF` | 1.12:1 | `#12161F` | 1.07:1 | Pills, cards |
| `border` | `#D9D2C5` | 1.34:1 | `#242B38` | 1.37:1 | Hairlines, frames |
| `ink` | `#272C35` | 12.53:1 | `#F4F1E9` | 17.22:1 | Horn, wordmark, body text |
| `muted` | `#59606D` | 5.66:1 | `#9CA6B8` | 7.92:1 | Subtitles, metadata |
| `track` | `#D5BF9B` | 1.60:1 | `#384457` | 1.97:1 | Graphics only (inner ring) |
| `cyan` | `#1E9AD6` | 2.82:1 | `#38BDF8` | 9.07:1 | Graphics only on light (working bead) |
| `amber` | `#E8920A` | 2.20:1 | `#F59E0B` | 9.05:1 | Graphics only on light (awaiting bead) |
| `emerald` | `#05A86B` | 2.75:1 | `#10B981` | 7.66:1 | Graphics only on light (arrowhead, done bead) |
| `emeraldText` | `#047857` | 4.90:1 | `#34D399` | 10.11:1 | Accent text safe (AA) |

## Typography

- Wordmark & cards use **Archivo** (variable `wdth,wght`, SIL Open Font License 1.1), downloaded at a pinned `google/fonts` commit and SHA-256 verified into `~/.cache/herdr-keep-brand/`.
- All committed SVGs contain outlined `<path>` glyphs only — do not re-typeset the wordmark.

## Clear Space & Minimum Sizes

- **Clear space**: Keep at least `0.2×` mark width empty on every side.
- **Minimum sizes**: `mark-small` at 16–24 px, full `mark-color` at ≥32 px, `wordmark` at ≥80 px wide, `logo-horizontal` at ≥28 px tall.

## Do / Don't

- **Do**: use `readme-banner-dark.svg` / `readme-banner-light.svg` inside `<picture>` with `prefers-color-scheme`; keep dark and light palettes paired.
- **Don't**: stretch, rotate, add drop shadows outside the icon system, recolor outside `brand.json`, or pair with Herdr marks in a way that implies official affiliation.

## Third-Party Marks & License

- `herdr-keep` is an independent companion project for [Herdr](https://herdr.dev) and is not officially affiliated with or endorsed by Herdr.
- These brand assets are stored as regular Git files (~1.8 MB total, rarely changed, no Git LFS required) and licensed under the repository [MIT License](../../LICENSE).

## Regenerate

```bash
nix shell nixpkgs#resvg nixpkgs#oxipng --command python3 assets/brand/build.py
```

Pass `--font-file /path/to/Archivo.ttf` to build offline with a local copy. The generator is deterministic: running it twice produces zero byte changes.
