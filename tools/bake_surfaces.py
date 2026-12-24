"""Bakes the tiling wall, floor and ceiling maps from the concept images.

Developer tool only (needs Pillow and NumPy). Run from the repo root, for every kind or only the ones named:

    python tools/bake_surfaces.py [floor] [wall] [ceiling] [plate]

Each concept image shows four quarter panels with the seam cross in the middle. Shifted by half in both axes the
seams land on the tile edges, so one image is exactly one panel. The walls' plates are the exception: their shader
draws the seams, bevels and bolts (WallPlates.js), so `plate` is an albedo of the plain ceramic alone, put together
from the wall image's quarter panels. Exits non-zero if any map would not tile.
"""

import sys
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / 'docs' / 'concepts'
OUTPUT = ROOT / 'public' / 'textures'
SIZE = 1024
KINDS = ('floor', 'wall', 'ceiling')
# The parts (from, to) of the wall image, the same across and down, that are plain ceramic: clear of the dark rim,
# the seam cross, the four bolts and the chips along the seams. Their four crossings make the plate tile.
PLATE_CROPS = ((24, 552), (700, 1228))

# Ceiling light slots and vents in the source image (x0, y0, x1, y1), and how far down the same half the clean
# ceiling that replaces them is. The lamps are geometry in the game, and the vents become parts in a later step.
CEILING_FIXTURES = [
    ((52, 289, 574, 339), 92),
    ((680, 289, 1202, 339), 92),
    ((196, 894, 429, 991), 120),
    ((824, 894, 1057, 991), 120),
]

# The main seam in the normal map, in texels from the tile edge: flat floor out to GROOVE_FLOOR, wall up to
# GROOVE_EDGE. Materials.js fades grooves assuming at least 6 texels across. The floor is flat for the two
# outermost texels so that opposite edges still match in the 512 maps.
GROOVE_FLOOR = 2.5
GROOVE_EDGE = 5.0
# Depth in texels: the steepest wall leans the normal to about +-0.37, channel values 80-175.
GROOVE_DEPTH = 0.9
# The concept seams are lit from one side, so their two halves differ. The outermost EDGE_MATCH texels are made
# equal to their mirror on the opposite edge (two, so the 512 maps match too), easing out by EDGE_BLEND.
EDGE_MATCH = 2
EDGE_BLEND = 6
# The wall panels are 1.25 m in the game, so their four bolts come round often: they are kept this strong (colour
# contrast and depth), enough to read close up without dotting a whole wall.
BOLT_STRENGTH = 0.4


def luminance(rgb):
    return rgb @ np.array([0.2126, 0.7152, 0.0722])


def smoothstep(a, b, x):
    t = np.clip((x - a) / (b - a), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def seam_position(profile):
    """Boundary (in pixels) through the middle of the seam line found near the centre of a brightness profile."""
    n = len(profile)
    lo = n // 2 - 30
    darkest = lo + int(np.argmin(profile[lo:n // 2 + 30]))
    window = profile[darkest - 6:darkest + 7]
    weight = np.clip(np.median(profile) - window, 0, None) ** 2
    return int(round(float((weight * np.arange(darkest - 6, darkest + 7)).sum() / weight.sum()) + 0.5))


def trim_rim(img, width=10):
    """The images have a darkened rim, which the shift would turn into a cross in mid panel: mirror the inside over it."""
    inner = img[width:-width, width:-width]
    return np.pad(inner, ((width, width), (width, width), (0, 0)), mode='symmetric')


def paint_out_fixtures(img):
    """Replace the ceiling's slots and vents with plain ceiling, and even out the two halves' brightness."""
    feather = 6
    for (x0, y0, x1, y1), down in CEILING_FIXTURES:
        h, w = y1 - y0, x1 - x0
        ry = np.minimum(np.arange(h) + 1, np.arange(h)[::-1] + 1) / feather
        rx = np.minimum(np.arange(w) + 1, np.arange(w)[::-1] + 1) / feather
        alpha = np.clip(np.minimum.outer(ry, rx), 0, 1)[..., None]
        patch = img[y0 + down:y1 + down, x0:x1]
        img[y0:y1, x0:x1] = img[y0:y1, x0:x1] * (1 - alpha) + patch * alpha
    seam = seam_position(np.median(luminance(img), axis=1))
    top = np.median(img[40:seam - 40].reshape(-1, 3), axis=0)
    bottom = np.median(img[seam + 40:-40].reshape(-1, 3), axis=0)
    mid = (top + bottom) / 2
    img[:seam] += mid - top
    img[seam:] += mid - bottom
    return img


def wrapped_blur(a, sigma):
    """Gaussian blur that wraps at the edges (multiplication in frequency space is circular)."""
    fy = np.fft.fftfreq(a.shape[0])[:, None]
    fx = np.fft.rfftfreq(a.shape[1])[None, :]
    kernel = np.exp(-2.0 * (np.pi * sigma) ** 2 * (fx * fx + fy * fy))
    return np.fft.irfft2(np.fft.rfft2(a) * kernel, s=a.shape)


def flatten_drift(img, sigma=90, edge=24):
    """Divide out slow brightness drift, keeping the mean. Seams, bevels and bolts are left out of the estimate."""
    lum = luminance(img)
    mask = (np.abs(lum - np.median(lum)) < 10).astype(np.float64)
    mask[:edge] = mask[-edge:] = 0
    mask[:, :edge] = mask[:, -edge:] = 0
    drift = wrapped_blur(lum * mask, sigma) / np.maximum(wrapped_blur(mask, sigma), 1e-6)
    return img * (lum[mask > 0].mean() / drift)[..., None]


def crossfade_column(img, m, width=32):
    """Hide the step at column boundary `m` (where the old left and right edges met) by fading mirrored sides."""
    half = width // 2
    x = np.arange(m - half, m + half)
    mirror = 2 * m - 1 - x
    left = img[:, np.where(x < m, x, mirror)]
    right = img[:, np.where(x >= m, x, mirror)]
    t = smoothstep(0.0, 1.0, (x - (m - half) + 0.5) / width)[None, :, None]
    img[:, x] = left * (1 - t) + right * t
    return img


def resize_wrapped(img, size):
    """Lanczos resize that samples across the tile edges, so the edges stay seamless."""
    n = img.shape[0]
    pad = n // 2
    padded = np.pad(img, ((pad, pad), (pad, pad), (0, 0)), mode='wrap')
    out_pad = size // 2
    channels = [
        np.asarray(Image.fromarray(padded[..., c].astype(np.float32)).resize((size * 2, size * 2), Image.LANCZOS))
        for c in range(3)
    ]
    return np.stack(channels, axis=-1)[out_pad:out_pad + size, out_pad:out_pad + size].astype(np.float64)


def match_edges(img):
    """Blend the outermost rows and columns with the opposite ones, fully at the tile edge."""
    for axis in (0, 1):
        a = np.moveaxis(img, axis, 0)
        d = np.arange(EDGE_BLEND)
        w = (1 - smoothstep(EDGE_MATCH - 1, EDGE_BLEND, d))[:, None, None]
        near, far = a[d].copy(), a[-1 - d].copy()
        both = (near + far) / 2
        a[d] = near + (both - near) * w
        a[-1 - d] = far + (both - far) * w
    return img


def albedo_map(kind):
    img = np.asarray(Image.open(SOURCE / f'{kind}-surface.webp').convert('RGB'), np.float64).copy()
    n = img.shape[0]
    if img.shape[1] != n:
        sys.exit(f'{kind}: expected a square concept image, got {img.shape[1]}x{n}')
    img = trim_rim(img)
    if kind == 'ceiling':
        img = paint_out_fixtures(img)
    lum = luminance(img)
    seam_x = seam_position(np.median(lum, axis=0))
    seam_y = seam_position(np.median(lum, axis=1))
    img = np.roll(img, shift=(-seam_y, -seam_x), axis=(0, 1))
    img = flatten_drift(img)
    img = crossfade_column(img, n - seam_x)
    img = crossfade_column(img.transpose(1, 0, 2), n - seam_y).transpose(1, 0, 2)
    return np.clip(match_edges(resize_wrapped(img, SIZE)), 0, 255)


def plate_albedo():
    img = np.asarray(Image.open(SOURCE / 'wall-surface.webp').convert('RGB'), np.float64)
    crops = [[img[y0:y1, x0:x1].copy() for x0, x1 in PLATE_CROPS] for y0, y1 in PLATE_CROPS]
    middle = np.median(np.array(crops).reshape(-1, 3), axis=0)
    for crop in (c for row in crops for c in row):
        crop += middle - np.median(crop.reshape(-1, 3), axis=0)
        # A few flecks are the ceramic's own; a seam or a bolt is thousands of dark texels.
        if (np.abs(luminance(crop) - luminance(middle)) > 22).sum() > 150:
            sys.exit('plate: a seam or a bolt is inside a crop')
    tile = flatten_drift(np.concatenate([np.concatenate(row, axis=1) for row in crops], axis=0))
    # Rolled by a quarter, the four joins lie inside the tile and its edges inside a crop, so only the joins need hiding.
    half = tile.shape[0] // 2
    tile = np.roll(tile, shift=(half // 2, half // 2), axis=(0, 1))
    for join in (half // 2, half + half // 2):
        tile = crossfade_column(tile, join)
        tile = crossfade_column(tile.transpose(1, 0, 2), join).transpose(1, 0, 2)
    return np.clip(resize_wrapped(tile, SIZE), 0, 255)


def edge_distance():
    """Texel distance of every texel from the nearest tile edge, per axis."""
    d = np.minimum(np.arange(SIZE) + 0.5, SIZE - np.arange(SIZE) - 0.5)
    return np.meshgrid(d, d)


def find_bolts(albedo):
    """(x, y, radius) of the bolt near each corner of the wall panel."""
    lum = luminance(albedo)
    panel = np.median(lum)
    bolts = []
    for y0 in (14, SIZE - 62):
        for x0 in (14, SIZE - 62):
            ys, xs = np.nonzero(np.abs(lum[y0:y0 + 48, x0:x0 + 48] - panel) > 22)
            if len(xs) < 150:
                sys.exit(f'wall: no bolt found near ({x0}, {y0})')
            bolts.append((x0 + (xs.min() + xs.max()) / 2, y0 + (ys.min() + ys.max()) / 2,
                          (xs.max() - xs.min() + ys.max() - ys.min()) / 4 + 0.5))
    return bolts


def fade_bolts(albedo, bolts):
    """The bolts blended toward the panel colour, down to BOLT_STRENGTH of their contrast."""
    panel = np.median(albedo.reshape(-1, 3), axis=0)
    yy, xx = np.mgrid[0:SIZE, 0:SIZE].astype(np.float64)
    for bx, by, radius in bolts:
        weight = ((1 - smoothstep(radius + 2, radius + 8, np.hypot(xx - bx, yy - by))) * (1 - BOLT_STRENGTH))[..., None]
        albedo = albedo * (1 - weight) + panel * weight
    return albedo


def relief(kind, albedo, bolts=()):
    """Height (texels, 0 = panel face), how deep in a seam or bolt each texel is, and the scratch mask."""
    dx, dy = edge_distance()
    groove = np.maximum(1 - smoothstep(GROOVE_FLOOR, GROOVE_EDGE, dx), 1 - smoothstep(GROOVE_FLOOR, GROOVE_EDGE, dy))
    height = -GROOVE_DEPTH * groove
    recess = groove.copy()
    if bolts:
        yy, xx = np.mgrid[0:SIZE, 0:SIZE].astype(np.float64)
        for bx, by, radius in bolts:
            r = np.hypot(xx - bx, yy - by)
            sink = 1 - smoothstep(radius - 2.5, radius + 1.5, r)
            socket = 1 - smoothstep(radius * 0.35 - 1.5, radius * 0.35 + 1.5, r)
            height -= BOLT_STRENGTH * (0.9 * sink + 0.9 * socket)
            recess = np.maximum(recess, BOLT_STRENGTH * (0.5 * sink + 0.5 * socket))
    lum = luminance(albedo)
    scratch = np.clip((wrapped_blur(lum, 4) - lum - 8) / 20, 0, 1) * (1 - np.clip(recess * 3, 0, 1))
    return height, recess, scratch


def normal_map(height):
    """OpenGL convention (+G up); image rows grow downward, so the row gradient keeps its sign."""
    gx = (np.roll(height, -1, axis=1) - np.roll(height, 1, axis=1)) / 2
    gy = (np.roll(height, -1, axis=0) - np.roll(height, 1, axis=0)) / 2
    n = np.stack([-gx, gy, np.ones_like(height)], axis=-1)
    return n / np.linalg.norm(n, axis=-1, keepdims=True)


def halve(a):
    return (a[0::2, 0::2] + a[1::2, 0::2] + a[0::2, 1::2] + a[1::2, 1::2]) / 4


def to_bytes(a):
    return np.clip(np.rint(a), 0, 255).astype(np.uint8)


def encode_normal(n):
    return to_bytes(n * 127.5 + 127.5)


def check_tiling(path):
    """Opposite edges must differ no more than neighbouring pixels do, or the tile shows a line."""
    a = np.asarray(Image.open(path).convert('RGB'), np.float64)
    failures = []
    for axis, name in ((1, 'left/right'), (0, 'top/bottom')):
        edge = np.abs(a.take(0, axis=axis) - a.take(-1, axis=axis)).mean()
        neighbour = np.abs(np.diff(a, axis=axis)).mean()
        if edge > 1.5 * neighbour + 1:
            failures.append(f'{path.name}: {name} edges differ by {edge:.2f}, neighbours by {neighbour:.2f}')
    return failures


def bake_plate():
    albedo = plate_albedo()
    failures = []
    for size, data in zip(('1k', '512'), (albedo, halve(albedo))):
        path = OUTPUT / f'plate_albedo_{size}.webp'
        Image.fromarray(to_bytes(data)).save(path, 'WEBP', quality=95, method=6)
        failures += check_tiling(path)
    mean = albedo.reshape(-1, 3).mean(0)
    print(f'plate: albedo mean ({mean[0]:.0f}, {mean[1]:.0f}, {mean[2]:.0f})')
    return failures


def bake(kind):
    if kind == 'plate':
        return bake_plate()
    albedo = albedo_map(kind)
    # Found on the full-strength bolts: faded ones are too faint to pick out.
    bolts = find_bolts(albedo) if kind == 'wall' else []
    if bolts:
        albedo = fade_bolts(albedo, bolts)
    height, recess, scratch = relief(kind, albedo, bolts)
    normal = normal_map(height)
    occlusion = 1 - 0.45 * recess
    roughness = np.clip(0.88 + 0.12 * np.maximum(recess, scratch), 0.85, 1.0)
    orm = np.stack([occlusion, roughness, np.ones_like(occlusion)], axis=-1) * 255

    small_normal = halve(normal)
    small_normal /= np.linalg.norm(small_normal, axis=-1, keepdims=True)
    maps = {
        'albedo': (to_bytes(albedo), to_bytes(halve(albedo))),
        'normal': (encode_normal(normal), encode_normal(small_normal)),
        'orm': (to_bytes(orm), to_bytes(halve(orm))),
    }
    failures = []
    for name, pair in maps.items():
        for size, data in zip(('1k', '512'), pair):
            path = OUTPUT / f'{kind}_{name}_{size}.webp'
            # Normals and ORM are mostly flat, so lossless is small and keeps the channels exact.
            options = {'quality': 95} if name == 'albedo' else {'lossless': True, 'quality': 100}
            Image.fromarray(data).save(path, 'WEBP', method=6, **options)
            failures += check_tiling(path)
    mean = albedo.reshape(-1, 3).mean(0)
    print(f'{kind}: albedo mean ({mean[0]:.0f}, {mean[1]:.0f}, {mean[2]:.0f}), '
          f'normal range {maps["normal"][0][..., :2].min()}-{maps["normal"][0][..., :2].max()}')
    return failures


def main():
    every = KINDS + ('plate',)
    wanted = sys.argv[1:] or every
    if any(kind not in every for kind in wanted):
        sys.exit(f'unknown kind: pick from {", ".join(every)}')
    OUTPUT.mkdir(parents=True, exist_ok=True)
    failures = [f for kind in wanted for f in bake(kind)]
    total = sum(p.stat().st_size for p in OUTPUT.glob('*.webp'))
    print(f'public/textures: {total / 1024:.0f} KB')
    for failure in failures:
        print('FAIL', failure)
    sys.exit(1 if failures else 0)


if __name__ == '__main__':
    main()
