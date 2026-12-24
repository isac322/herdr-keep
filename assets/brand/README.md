# herdr-keep Brand Kit

SVG-first brand assets for `herdr-keep`, built deterministically from one constants file ([`brand.json`](brand.json)) and one generator ([`build.py`](build.py)) with both **Light (Warm Ivory)** and **Dark (Obsidian)** themes.

## Concept

The clockwise horn, arrow, track, and inner coil follow cubic Bézier curves fitted to the 1024 × 1024 R20-07 reference. The three beads mark agent states. Cyan means working, amber means awaiting input or snoozed, and jade means done. The small mark keeps the same horn, arrow, track centerline, and bead centers. It omits the coil, widens the track, and enlarges the beads for legibility.

Both themes share the same geometry. The light icon uses median interior colors from the reference and a radial ivory gradient. The dark palette preserves the contrast order of the shapes against obsidian. The generator checks that paired SVGs differ only in fill, stroke, and gradient stop colors.

## Files

| Folder | Files | Purpose | Ground |
|---|---|---|---|
| `mark/` | `mark-color-{light,dark}.svg` | Full mark (≥32 px) | Light / Dark |
| `mark/` | `mark-small-{light,dark}.svg` | Simplified mark (16–24 px) | Light / Dark |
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
| `android/app/src/main/res/drawable/` | `ic_launcher_{bg,fg,mono}.xml`, `ic_stat_keep.xml` | Android launcher layers, themed icon, and notification icon | Light |

## Palette (Contrast vs Theme Ground)

| Role | Light | Ratio vs `#FAF5EC` | Dark | Ratio vs `#0B0D12` | Usage |
|---|---|---:|---|---:|---|
| `ground` | `#FAF5EC` | 1.00:1 | `#0B0D12` | 1.00:1 | Canvas and gradient midpoint color |
| `groundHighlight` | `#FDFBF7` | 1.05:1 | `#141923` | 1.10:1 | Gradient center |
| `groundEdge` | `#F6F0E5` | 1.04:1 | `#06080C` | 1.03:1 | Gradient edge |
| `surface` | `#FFFFFF` | 1.09:1 | `#12161F` | 1.07:1 | Pills and cards |
| `border` | `#D9D2C5` | 1.38:1 | `#242B38` | 1.37:1 | Hairlines and frames |
| `ink` | `#303339` | 11.66:1 | `#F4F1E9` | 17.22:1 | Horn, wordmark, and body text |
| `coil` | `#32353A` | 11.33:1 | `#F1EEE6` | 16.76:1 | Inner coil |
| `muted` | `#59606D` | 5.83:1 | `#9CA6B8` | 7.92:1 | Subtitles and metadata |
| `track` | `#E1C7A1` | 1.50:1 | `#384457` | 1.97:1 | Inner ring |
| `cyan` | `#2DBEEC` | 2.00:1 | `#3BBBF0` | 8.84:1 | Working bead |
| `amber` | `#F8A101` | 1.92:1 | `#F2970B` | 8.52:1 | Awaiting or snoozed bead |
| `jade` | `#0EB57C` | 2.44:1 | `#13D194` | 9.79:1 | Done bead |
| `emerald` | `#11AE7D` | 2.62:1 | `#19D99C` | 10.59:1 | Arrowhead |
| `emeraldText` | `#047857` | 5.05:1 | `#34D399` | 10.11:1 | Accent text (AA) |

## Typography

- Wordmark & cards use **Plus Jakarta Sans** (variable `wght`, split weight: `herdr-` Medium 500 muted / `keep` Bold 700 ink, SIL Open Font License 1.1), downloaded at a pinned `google/fonts` commit and SHA-256 verified into `~/.cache/herdr-keep-brand/`.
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

Pass `--font-file /path/to/PlusJakartaSans-wght.ttf` to build offline with a local copy. The generator is deterministic: running it twice produces zero byte changes.
