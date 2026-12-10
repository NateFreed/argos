#!/bin/bash
# Draws the app icons from one SVG: a hub with three spokes (the sectors) in white on the
# accent blue from tokens.css. Needs rsvg-convert (librsvg). Run from the repo root.
set -euo pipefail
out=public/icons
mkdir -p "$out"

glyph='<g transform="translate(0 34)">
  <g stroke="#fff" stroke-width="22" stroke-linecap="round">
    <line x1="256" y1="256" x2="256" y2="120"/><line x1="256" y1="256" x2="138" y2="324"/><line x1="256" y1="256" x2="374" y2="324"/>
  </g>
  <circle cx="256" cy="256" r="54" fill="#fff"/>
  <circle cx="256" cy="120" r="34" fill="#fff"/><circle cx="138" cy="324" r="34" fill="#fff"/><circle cx="374" cy="324" r="34" fill="#fff"/>
</g>'
square="<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 512 512\"><rect width=\"512\" height=\"512\" fill=\"#007AFF\"/>$glyph</svg>"
rounded="<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 512 512\"><rect width=\"512\" height=\"512\" rx=\"112\" fill=\"#007AFF\"/>$glyph</svg>"

echo "$rounded" > "$out/favicon.svg"
echo "$rounded" | rsvg-convert -w 192 -h 192 -o "$out/icon-192.png"
echo "$rounded" | rsvg-convert -w 512 -h 512 -o "$out/icon-512.png"
# Full-bleed: Android masks it, iOS rounds the corners itself (and shows transparency as black).
echo "$square" | rsvg-convert -w 512 -h 512 -o "$out/maskable-512.png"
echo "$square" | rsvg-convert -w 180 -h 180 -o "$out/apple-touch-icon.png"
ls -l "$out"
