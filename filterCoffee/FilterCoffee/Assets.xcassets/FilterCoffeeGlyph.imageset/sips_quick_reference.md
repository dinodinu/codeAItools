# sips Quick Reference

A concise command guide for common image tasks using `sips` on macOS.

## Inspect Images

### Show basic dimensions
```bash
sips -g pixelWidth -g pixelHeight image.jpg
```

### Show all metadata (verbose)
```bash
sips -g all image.jpg
```

### One-line output for multiple files
```bash
sips -1 -g pixelWidth -g pixelHeight *.jpg
```

## Resize

### Resize to exact width and height
```bash
sips -z 1080 1920 input.jpg --out output.jpg
```

### Resize by width only (preserve aspect)
```bash
sips --resampleWidth 1200 input.jpg --out output.jpg
```

### Resize by height only (preserve aspect)
```bash
sips --resampleHeight 800 input.jpg --out output.jpg
```

### Resize to fit within max edge
```bash
sips -Z 1600 input.jpg --out output.jpg
```

## Crop and Pad

### Center crop to size
```bash
sips -c 1080 1080 input.jpg --out cropped.jpg
```

### Apply crop offset from top-left
```bash
sips -c 1080 1080 --cropOffset 100 100 input.jpg --out cropped_offset.jpg
```

### Pad to canvas size (default black)
```bash
sips -p 1200 1200 input.jpg --out padded.jpg
```

### Pad with white background
```bash
sips -p 1200 1200 --padColor FFFFFF input.jpg --out padded_white.jpg
```

## Rotate and Flip

### Rotate clockwise
```bash
sips -r 90 input.jpg --out rotated.jpg
```

### Flip horizontally
```bash
sips -f horizontal input.jpg --out flipped_h.jpg
```

### Flip vertically
```bash
sips -f vertical input.jpg --out flipped_v.jpg
```

## Format Conversion

### Convert PNG to JPEG
```bash
sips -s format jpeg input.png --out output.jpg
```

### Convert JPEG to PNG
```bash
sips -s format png input.jpg --out output.png
```

### Convert and set JPEG quality
```bash
sips -s format jpeg -s formatOptions 85 input.png --out output.jpg
```

## DPI and Metadata

### Set DPI
```bash
sips -s dpiWidth 300 -s dpiHeight 300 input.jpg --out print.jpg
```

### Set description/artist
```bash
sips -s description "Product shot" -s artist "Design Team" input.jpg --out tagged.jpg
```

### Remove a metadata property
```bash
sips -d description input.jpg --out cleaned.jpg
```

## Color Profiles

### Extract embedded profile
```bash
sips -x extracted.icc input.jpg
```

### Embed profile
```bash
sips -e profile.icc input.jpg --out profiled.jpg
```

### Embed profile only if none exists
```bash
sips -E profile.icc input.jpg --out profiled_if_missing.jpg
```

## Batch Examples

### Resize all JPG files to max edge 1600
```bash
for f in *.jpg; do
  sips -Z 1600 "$f" --out "resized_$f"
done
```

### Convert all PNG files to JPG
```bash
for f in *.png; do
  base="${f%.png}"
  sips -s format jpeg "$f" --out "$base.jpg"
done
```

## Troubleshooting

### Show supported formats
```bash
sips --formats
```

### Show all property keys
```bash
sips -H
```

### Show built-in help
```bash
sips -h
```

## Notes

- `sips` modifies files in-place unless `--out` is specified.
- Use `--out` to avoid accidental overwrite.
- Prefer quoting filenames when they may contain spaces.
