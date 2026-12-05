# IMVT app icon

## Concept

A top-down four-way junction, the basic unit of the traffic model. The
crossing roads have concave curb-radius corners at the inner junction, a dashed
centre line and zebra crossings on the north and south arms. An east-west row of
rounded vehicle segments runs from green (free flow) through amber to red
(jammed), with the segments getting shorter and closer together toward the red
end. The mark has no text and no pin or map shapes, so it does not resemble any
existing map or navigation brand.

At 16 px a simplified source (`icon-16.svg`) keeps the roads and one solid
congestion band. At 32 px and 512 px the full detail is used.

## Palette

| Role              | Hex       |
|-------------------|-----------|
| Tile (deep teal)  | `#0F3D4C` |
| Road / markings   | `#E9F0F2` (roads), `#0F3D4C` (dashes, zebras) |
| Free flow (green) | `#2BB673` |
| Moderate (amber)  | `#F5A623` |
| Jammed (red)      | `#E5484D` |
| Wordmark tagline  | `#3E6470` |

## Files (imvt/web/img/)

- `icon.svg` - full-colour icon, 512x512 viewBox, rounded-square tile. Source for 32, 192, 512 and apple-touch renders.
- `icon-16.svg` - simplified 16 px source (fillets and one solid band; no dashes, zebras or separate vehicles).
- `icon-mask.svg` - single-colour (black) junction for mask-icon and monochrome use, transparent background.
- `logo-wordmark.svg` - icon, "IMVT" wordmark and tagline, generic `sans-serif` stack.
- `icon-16.png` (from `icon-16.svg`), `icon-32.png`, `icon-192.png`, `icon-512.png` - renders of `icon.svg`.
- `apple-touch-icon.png` - 180x180 render of `icon.svg` on a solid teal square, so iOS shows no transparent corners.
- `favicon.ico` - 16 and 32 px.

Regenerate the PNG and ICO files with `rsvg-convert` and ImageMagick: 16 px from `icon-16.svg`, the rest from `icon.svg`.
