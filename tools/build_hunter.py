"""Models the Hunter after docs/concepts/hunter-*.webp and writes public/models/hunter.glb.

Developer tool only (needs Blender 5.2). Run from the repo root:

    blender --background --factory-startup --python tools/build_hunter.py -- [--preview DIR]

The file holds one node per moving part, all in the game's axes (front = -Z), origin on the floor under the Hunter:

    core                the drum: iris rings, lens, arm sockets, the flank linkages, side cheeks and armoured back
    blade_0 .. blade_7  clockwise from the top right as seen from the front; origin at the hinge, geometry closed
    shutter_0, _1       the upper and lower plates that fill the front of the bud under the blades' tips
    fin_0, _1           keel plates in the bud's middle plane, so that no light shows through its flank
    tail_0 .. tail_6    vertebrae from top to tip, each parented to the one above, origin at its joint

A node that turns carries `extras.open`, the quaternion [x, y, z, w] of its open (or, for the tail, curled) pose;
its closed rotation is none. Vertex colour: R = baked shading (255 = open), G = red light from the glowing edges and
the core, B = what it is (0 charcoal plate, 64 worn edge, 128 steel, 191 glowing edge or slit, 255 lens).

Exits non-zero when the model is over budget. The script writes the file itself, so it is small and always the same.

How the blades are made: everything is authored from the front, with x to the viewer's right, y up, z toward the
viewer and the origin at the core's centre (turned half round into the game's axes on the way out). Closed, the
blades lie on an almond-shaped shell. Open, each is turned about a hinge. Its outline is drawn as it must look when
open, traced from the picture; every point is then carried back through that turn onto the shell, so the same rigid
plate fits both. The turns and hinges were solved so that the front blades' red edges land on x = 0 and every blade
shows its inner face when open.
"""

import json
import math
import struct
import sys
from pathlib import Path

import numpy as np
from mathutils import Matrix, Quaternion, Vector
from mathutils.bvhtree import BVHTree
from mathutils.geometry import delaunay_2d_cdt

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.dont_write_bytecode = True  # the imports below would otherwise leave tools/__pycache__ behind
import build_lab_kit as kit  # noqa: E402  the geometry builder, the bake's rays and the preview lights
from build_echo import Table  # noqa: E402  a smooth curve through measured rows

ROOT = Path(__file__).resolve().parent.parent
OUTPUT = ROOT / 'public' / 'models' / 'hunter.glb'
CONCEPTS = ROOT / 'docs' / 'concepts'

CORE_Y = 1.17
PLATE, EDGE, STEEL, GLOW, LENS = range(5)
PART_BYTE = (0, 64, 128, 191, 255)
VENT, SLAT, WALL = 0.3, 0.55, 0.6  # baked dimming of the vent slots, their slats and the drum's side
MAX_TRIANGLES = 7000
MAX_BYTES = 300 * 1024

# Shading bake: rays per vertex, how far they look (m), how dark full occlusion gets.
AO_RAYS, AO_DISTANCE, AO_STRENGTH, AO_FLOOR = 40, 0.075, 0.8, 0.4
# How far the red light reaches from a glowing edge and from the lens.
EDGE_REACH, CORE_REACH = 0.10, 0.12


def V(*p):
    return Vector(p)


def smooth(a, b, x):
    k = min(1.0, max(0.0, (x - a) / (b - a)))
    return k * k * (3 - 2 * k)


def lerp(a, b, k):
    return a + (b - a) * k


def along(rows, x):
    """Straight lines through (x, y) rows."""
    return float(np.interp(x, [r[0] for r in rows], [r[1] for r in rows]))


# ------------------------------------------------------------------------------------------------------------- the bud

# Height from the core's centre, half width (from hunter-calm-and-hunting) and half depth (from hunter-side).
BUD = [(-0.575, 0.012, 0.020), (-0.53, 0.065, 0.050), (-0.47, 0.102, 0.085), (-0.38, 0.148, 0.135),
       (-0.29, 0.178, 0.168), (-0.18, 0.202, 0.184), (-0.06, 0.219, 0.188), (0.0, 0.220, 0.188), (0.06, 0.218, 0.188),
       (0.14, 0.208, 0.185), (0.22, 0.191, 0.176), (0.31, 0.166, 0.159), (0.40, 0.131, 0.133), (0.49, 0.085, 0.086),
       (0.545, 0.046, 0.043), (0.58, 0.004, 0.004)]
_curve = Table(BUD)
_YS = np.linspace(BUD[0][0], BUD[-1][0], 1500)
_AB = np.array([_curve(y) for y in _YS])


def half(y):
    """(half width, half depth) of the bud at a height."""
    return float(np.interp(y, _YS, _AB[:, 0])), float(np.interp(y, _YS, _AB[:, 1]))


def shell(y, phi, off=0.0):
    """A point on the bud, `phi` degrees round from the front toward the viewer's right, `off` metres proud."""
    a, b = half(y)
    p = math.radians(phi)
    return V((a + off) * math.sin(p), y, (b + off) * math.cos(p))


def shell_normal(p):
    """Outward from the bud at (or near) a point."""
    y = min(BUD[-1][0] - 0.004, max(BUD[0][0] + 0.004, p.y))
    a, b = half(y)
    a1, b1 = half(y + 0.003)
    a0, b0 = half(y - 0.003)
    da, db = (a1 - a0) / 0.006, (b1 - b0) / 0.006
    n = V(p.x / (a * a), -(p.x * p.x * da / a ** 3 + p.z * p.z * db / b ** 3), p.z / (b * b))
    if n.length < 1e-6:
        return V(0, 1 if p.y > 0 else -1, 0)
    return n.normalized()


def from_front(x, y, off=0.0):
    """The point of the front of the bud seen at (x, y)."""
    a, _ = half(y)
    return shell(y, math.degrees(math.asin(max(-1.0, min(1.0, x / (a + off))))), off)


# ------------------------------------------------------------------------------------------------------------ the turns


class Turn:
    """The rigid turn from closed to open about a hinge: a rotation vector and a point."""

    def __init__(self, rotvec, hinge):
        axis = V(*rotvec)
        self.q = Quaternion(axis.normalized(), axis.length)
        self.m = self.q.to_matrix()
        self.hinge = V(*hinge)

    def open(self, p):
        return self.hinge + self.m @ (p - self.hinge)

    def closed(self, p):
        return self.hinge + self.m.transposed() @ (p - self.hinge)

    def mirrored(self, mx, my):
        """The turn of the part's mirror image."""
        q = self.q
        w, x, y, z = q.w, q.x, q.y, q.z
        if mx < 0:
            y, z = -y, -z
        if my < 0:
            x, z = -x, -z
        out = Turn.__new__(Turn)
        out.q = Quaternion((w, x, y, z))
        out.m = out.q.to_matrix()
        out.hinge = V(self.hinge.x * mx, self.hinge.y * my, self.hinge.z)
        return out


class Blade:
    """One of the two blade shapes, drawn for the upper right of the front view."""

    def __init__(self, front, angle, turn, knee, lead, back):
        self.front, self.angle, self.turn = front, angle, turn
        # (distance from the core's centre, sideways toward the red side) of the two long edges, seen open.
        self.lead, self.back = lead, back
        self.tip = lead[-1][0]
        self.root = lead[0][0]
        self.knee = knee  # where the red edge starts
        self.off = 0.0 if front else -0.022

    def open_xy(self, r, v):
        """Seen open from the front: v = 0 is the red leading edge, 1 the back edge."""
        t = lerp(along(self.lead, r), along(self.back, r), v)
        a = math.radians(self.angle)
        return (r * math.cos(a) + t * math.sin(a), r * math.sin(a) - t * math.cos(a))

    def sight(self, xy):
        """The closed positions of everything seen at `xy` when open: the line of sight, turned back."""
        z = np.linspace(-0.75, 0.45, 960)
        opened = np.stack([np.full_like(z, xy[0]), np.full_like(z, xy[1]), z], 1)
        h = np.array(self.turn.hinge)
        m = np.array([list(row) for row in self.turn.m])
        return (opened - h) @ m + h  # the inverse turn applied to row vectors

    def cast(self, xy):
        """
        The point of the closed blade's mid surface that lands at `xy` in the front view when open, and whether the
        bud is there to be landed on.
        """
        pts = self.sight(xy)
        y = np.clip(pts[:, 1], BUD[0][0], BUD[-1][0])
        a = np.interp(y, _YS, _AB[:, 0]) + self.off
        b = np.interp(y, _YS, _AB[:, 1]) + self.off
        a, b = np.maximum(a, 0.004), np.maximum(b, 0.004)
        value = (pts[:, 0] / a) ** 2 + (pts[:, 2] / b) ** 2 - 1
        value += np.where(pts[:, 1] > BUD[-1][0], (pts[:, 1] - BUD[-1][0]) * 200, 0)
        value += np.where(pts[:, 1] < BUD[0][0], (BUD[0][0] - pts[:, 1]) * 200, 0)
        inside = value < 0
        best = None
        for i in np.nonzero(inside[:-1] != inside[1:])[0]:
            s = value[i] / (value[i] - value[i + 1])
            p = pts[i] * (1 - s) + pts[i + 1] * s
            # The front blades are the front half of the bud, the rear blades its back half.
            if (self.front and p[2] < -0.02) or (not self.front and p[2] > 0.02):
                continue
            if best is None or (p[2] > best[2]) == self.front:
                best = p
        if best is None:
            best = pts[int(np.argmin(value))]
            return V(float(best[0]), float(best[1]), float(best[2])), False
        return V(float(best[0]), float(best[1]), float(best[2])), True

    def mid(self, r, v):
        p, hit = self.cast(self.open_xy(r, v))
        if not hit and not self.front:
            # Near the rear blade's tip the line of sight can pass the bud by. Keep the outline exact and choose the
            # depth that carries the surface on smoothly from the part that did land.
            near = min(r, self.tip - 0.024)
            row = [self.cast(self.open_xy(near, k))[0] for k in (0.5, 1.0)]
            ref = row[0] + (row[1] - row[0]) * ((v - 0.5) / 0.5)
            if r > near:
                before = self.cast(self.open_xy(near - 0.02, 0.5))[0]
                ref += (row[0] - before) * ((r - near) / 0.02)
            pts = self.sight(self.open_xy(r, v))
            best = pts[int(np.argmin(((pts - np.array(ref)) ** 2).sum(1)))]
            p = V(float(best[0]), float(best[1]), float(best[2]))
        p.y = max(p.y, 0.0)
        if self.front and r <= self.root + 1e-4:
            p.y = 0.0  # the upper and lower roots meet on the level middle line
        if self.front:
            # The pair's red edges meet on the centre line: that is the slit. The turn brings them to within a couple
            # of centimetres; the rest is eased in across the half of the blade next to the edge.
            if v < 0.5 and r >= self.knee - 1e-4:
                edge = self.cast(self.open_xy(r, 0.0))[0].x
                p.x -= (edge - 0.0015) * (1 - v / 0.5)
            p.x = max(p.x, 0.0015)
        else:
            p.x = max(p.x, 0.002)
        return p

    def thick(self, r, v):
        """Half the wedge section: a knife at the red edge, thickest toward the back, thin at the tip."""
        body = 0.0022 + 0.0058 * smooth(0, 0.6, v)
        return body * (0.35 + 0.65 * smooth(self.tip, self.tip - 0.16, r))


# Traced from the open picture, each from its own blade: the front pair (the level blades) is longer and slimmer than
# the rear pair (the upright ones).
FRONT = Blade(True, 22.5, Turn((1.040418, 2.681074, -1.234434), (0.184194, 0.043358, 0.125896)), 0.435,
              [(0.185, 0.042), (0.283, 0.087), (0.363, 0.114), (0.435, 0.132), (0.521, 0.098), (0.597, 0.062),
               (0.673, 0.025), (0.722, 0.002)],
              [(0.185, -0.019), (0.260, -0.037), (0.345, -0.049), (0.428, -0.061), (0.485, -0.034), (0.626, -0.010),
               (0.722, 0.002)])
REAR = Blade(False, 67.5, Turn((-0.701652, 0.855162, -0.603304), (0.183680, 0.248191, -0.149365)), 0.370,
             [(0.188, 0.068), (0.270, 0.120), (0.370, 0.164), (0.434, 0.154), (0.523, 0.127), (0.611, 0.084),
              (0.690, 0.030)],
             [(0.188, -0.020), (0.270, -0.024), (0.380, -0.046), (0.454, -0.006), (0.542, 0.024), (0.621, 0.034),
              (0.690, 0.030)])

# name -> (shape, mirrored left/right, mirrored up/down), clockwise from the top right.
BLADES = [(REAR, 1, 1), (FRONT, 1, 1), (FRONT, 1, -1), (REAR, 1, -1), (REAR, -1, -1), (FRONT, -1, -1),
          (FRONT, -1, 1), (REAR, -1, 1)]

# The shutters turn half round about a level line inside the drum, which carries them back into it: the upper one up
# and over, the lower one down and under, each to its own depth.
SHUTTERS = (Turn((-math.radians(177.0), 0, 0), (0, 0.045, 0.045)), Turn((math.radians(177.0), 0, 0), (0, -0.045, 0.060)))
# The fins fold back and down, the lower one up, until they lie behind the drum.
FINS = (Turn((-math.radians(177.0), 0, 0), (0, 0.172, -0.068)), Turn((math.radians(177.0), 0, 0), (0, -0.172, -0.068)))

# The tail's links: joint height (from the core's centre), half width, and how far each bends when open: back at
# first, then forward again, so that seen from the front the open tail is shorter but still ends in its spike.
TAIL = [(-0.170, 0.036, 24), (-0.290, 0.042, 24), (-0.410, 0.048, 15), (-0.520, 0.052, 6), (-0.620, 0.052, -5),
        (-0.718, 0.044, -16), (-0.808, 0.036, -22)]
TAIL_END = -0.920


# ------------------------------------------------------------------------------------------------------ mesh helpers


class Part(kit.Geo):
    """The kit's builder, remembering for each vertex which pose it is seen in (for the bake)."""

    def __init__(self):
        super().__init__()
        self.seen = []
        self.pose = 'closed'
        self.dark = {}  # vertex -> how much of its baked light it keeps

    def v(self, p, n, dark=False):
        p, n = Vector(p), Vector(n)
        n = n.normalized() if n.length > 1e-9 else V(0, 0, 1)
        q = self.matrix @ p
        m = (self.matrix.to_3x3() @ n).normalized()
        key = (round(q.x, 5), round(q.y, 5), round(q.z, 5), round(m.x, 2), round(m.y, 2), round(m.z, 2), self.pose, dark)
        i = self.lookup.get(key)
        if i is None:
            i = self.lookup[key] = len(self.p)
            self.p.append(q)
            self.n.append(m)
            self.seen.append(self.pose)
            if dark:
                self.dark[i] = VENT if dark is True else dark
        return i

    def face(self, pts, mat, outward, dark=False):
        """A flat facet (a triangle fan), shaded with its own normal, facing the side `outward` is on."""
        pts = [Vector(p) for p in pts]
        n = kit.newell(pts)
        if n.length < 0.5:
            return
        if n.dot(outward) < 0:
            n = -n
        ids = [self.v(p, n, dark) for p in pts]
        for i in range(1, len(ids) - 1):
            self.tri(ids[0], ids[i], ids[i + 1], mat)


def inset_polygon(poly, by):
    """Move each corner inward by about `by` along its bisector (poly counter-clockwise)."""
    out = []
    n = len(poly)
    for i, p in enumerate(poly):
        a, b, p = Vector(poly[i - 1]), Vector(poly[(i + 1) % n]), Vector(p)
        e1, e2 = (p - a).normalized(), (b - p).normalized()
        n1, n2 = Vector((-e1.y, e1.x)), Vector((-e2.y, e2.x))
        k = 1 + n1.dot(n2)
        offset = n1 * by if k < 0.1 else (n1 + n2) * (by / k)
        if offset.length > by * 2.2:
            offset = offset.normalized() * by * 2.2
        out.append(tuple(p + offset))
    return out


def inside_polygon(p, poly):
    x, y = p
    hit = False
    for a, b in zip(poly, poly[1:] + poly[:1]):
        if (a[1] > y) != (b[1] > y) and x < a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1]):
            hit = not hit
    return hit


def fill(g, poly, at, mat, step, dark=False, flip=False):
    """
    Triangulate a polygon in a 2D parameter space and put it on a surface: `at(u, v)` gives (point, normal).
    Interior points every `step` keep it on the curve.
    """
    pts = [Vector(p) for p in poly]
    xs, ys = [p[0] for p in poly], [p[1] for p in poly]
    y = min(ys) + step
    while y < max(ys) - step * 0.6:
        x = min(xs) + step
        while x < max(xs) - step * 0.6:
            near = min(((Vector((x, y)) - Vector(a)).length for a in poly), default=1)
            if inside_polygon((x, y), poly) and near > step * 0.55:
                pts.append(Vector((x, y)))
            x += step
        y += step
    edges = [(i, (i + 1) % len(poly)) for i in range(len(poly))]
    verts, _, faces, *_ = delaunay_2d_cdt(pts, edges, [list(range(len(poly)))], 1, 1e-7)
    ids = []
    for u, v in verts:
        p, n = at(u, v)
        ids.append(g.v(p, -n if flip else n, dark))
    for f in faces:
        for i in range(1, len(f) - 1):
            g.tri(ids[f[0]], ids[f[i]], ids[f[i + 1]], mat)


def plate(g, poly, at, base, height, inset, mat=PLATE, edge=EDGE, step=0.09, dark=False, seg=0.11):
    """
    A raised angular plate with a chamfer: `poly` in parameter space, `at(u, v, h)` = (point, normal) `h` proud of the
    surface. Its foot is at `base`, its face at `height`, `inset` in (parameter units) from the foot.
    """
    low = list(poly)
    if sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(low, low[1:] + low[:1])) < 0:
        low.reverse()
    high = inset_polygon(low, inset) if inset else low
    # Split both rings alike, so the chamfer's quads match.
    foot, top = [], []
    n = len(low)
    for i in range(n):
        j = (i + 1) % n
        length = math.hypot(low[j][0] - low[i][0], low[j][1] - low[i][1])
        k = max(1, math.ceil(length / seg - 0.25))
        for s in range(k):
            foot.append(tuple(lerp(low[i][c], low[j][c], s / k) for c in (0, 1)))
            top.append(tuple(lerp(high[i][c], high[j][c], s / k) for c in (0, 1)))
    fill(g, top, lambda u, v: at(u, v, height), mat, step, dark)
    if height == base:
        return
    centre = (sum(p[0] for p in top) / len(top), sum(p[1] for p in top) / len(top))
    _, up = at(*centre, height)
    for i in range(len(foot)):
        j = (i + 1) % len(foot)
        a0, _ = at(*foot[i], base)
        b0, _ = at(*foot[j], base)
        b1, _ = at(*top[j], height)
        a1, _ = at(*top[i], height)
        # Outward: away from the plate's middle, along the surface, and up.
        du, dv = foot[j][0] - foot[i][0], foot[j][1] - foot[i][1]
        length = math.hypot(du, dv) or 1.0
        mu, mv = (foot[i][0] + foot[j][0]) / 2, (foot[i][1] + foot[j][1]) / 2
        out_p, _ = at(mu + dv / length * 0.01, mv - du / length * 0.01, base)
        mid_p, _ = at(mu, mv, base)
        outward = (out_p - mid_p).normalized() + up * 0.6
        g.face([a0, b0, b1, a1], edge, outward)


def bolt(g, at, normal, r=0.009, h=0.004, sides=5):
    """A screw head standing on a surface."""
    n = Vector(normal).normalized()
    u = n.orthogonal().normalized()
    w = n.cross(u)
    ring = lambda rad, up: [Vector(at) + n * up + (u * math.cos(a) + w * math.sin(a)) * rad
                            for a in (i * 2 * math.pi / sides for i in range(sides))]
    low, high = ring(r, 0.0), ring(r * 0.68, h)
    for i in range(sides):
        j = (i + 1) % sides
        out = (low[i] + low[j]) / 2 - Vector(at)
        g.face([low[i], low[j], high[j], high[i]], STEEL, out + n * r)
    g.face(high, STEEL, n)


def stud(g, at, normal, r, h):
    """A small pointed pin: four triangles."""
    n = Vector(normal).normalized()
    u = n.orthogonal().normalized()
    w = n.cross(u)
    ring = [Vector(at) + (u * math.cos(a) + w * math.sin(a)) * r for a in (i * math.pi / 2 for i in range(4))]
    top = Vector(at) + n * h
    for i in range(4):
        g.face([ring[i], ring[(i + 1) % 4], top], STEEL, (ring[i] + ring[(i + 1) % 4]) / 2 - Vector(at) + n * r)


def frustum(g, low, high, mat, edge=None, cap=True):
    """Sides and top of a solid from a foot ring to a top ring (same order)."""
    mid = sum((Vector(p) for p in low), Vector()) / len(low)
    top = sum((Vector(p) for p in high), Vector()) / len(high)
    up = (top - mid).normalized()
    n = len(low)
    for i in range(n):
        j = (i + 1) % n
        out = (Vector(low[i]) + Vector(low[j])) / 2 - mid
        g.face([low[i], low[j], high[j], high[i]], mat if edge is None else edge, out + up * 0.01)
    if cap:
        g.face(high, mat, up)


def bar(g, a, b, width, thick, mat, up=(0, 0, 1), inset=0.004, edge=None):
    """A flat bar from a to b, `width` across and `thick` toward `up`, with chamfered sides."""
    a, b = Vector(a), Vector(b)
    d = (b - a).normalized()
    u = Vector(up)
    u = (u - d * u.dot(d)).normalized()
    s = d.cross(u)
    low = [a - s * width / 2, b - s * width / 2, b + s * width / 2, a + s * width / 2]
    i = inset
    high = [a + u * thick + d * i - s * (width / 2 - i), b + u * thick - d * i - s * (width / 2 - i),
            b + u * thick - d * i + s * (width / 2 - i), a + u * thick + d * i + s * (width / 2 - i)]
    frustum(g, low, high, mat, edge)


# ------------------------------------------------------------------------------------------------------------- blades


def blade_outline(g, blade):
    """The wedge itself: an inner and an outer face a little apart, joined round the edge."""
    stations = [blade.root, 0.235, 0.27, 0.325, blade.knee, 0.435, 0.49, 0.545, 0.60, 0.652, blade.tip - 0.022,
                blade.tip]
    if blade.front:
        stations = [blade.root, 0.235, 0.29, 0.36, blade.knee, 0.49, 0.545, 0.60, 0.652, blade.tip - 0.025, blade.tip]
    stations = sorted({round(r, 4) for r in stations if blade.root - 1e-6 <= r <= blade.tip + 1e-6})
    columns = [0.0, 0.075 if blade.front else 0.05, 0.5, 1.0]
    mids = [[blade.mid(r, v) for v in columns] for r in stations]
    outer, inner = [], []
    for r, row in zip(stations, mids):
        o, i = [], []
        for v, p in zip(columns, row):
            n = shell_normal(p)
            t = blade.thick(r, v)
            o.append((p + n * t, n))
            i.append((p - n * t, n))
        outer.append(o)
        inner.append(i)

    def glowing(k, c):
        return c == 0 and stations[k] >= blade.knee - 1e-4

    for k in range(len(stations) - 1):
        for c in range(len(columns) - 1):
            # The inner face is the one seen open.
            g.pose = 'open'
            quad = [inner[k][c], inner[k + 1][c], inner[k + 1][c + 1], inner[k][c + 1]]
            ids = [g.v(p, -n) for p, n in quad]
            g.quad(*ids, GLOW if glowing(k, c) else PLATE)
            g.pose = 'closed'
            quad = [outer[k][c], outer[k + 1][c], outer[k + 1][c + 1], outer[k][c + 1]]
            ids = [g.v(p, n) for p, n in quad]
            # Only the front blades show red from outside: that is the slit.
            g.quad(*ids, GLOW if glowing(k, c) and blade.front else PLATE)

    def wall(a, b, mat, toward):
        g.face([outer[a[0]][a[1]][0], outer[b[0]][b[1]][0], inner[b[0]][b[1]][0], inner[a[0]][a[1]][0]], mat,
               outer[a[0]][a[1]][0] - outer[toward[0]][toward[1]][0])

    last = len(columns) - 1
    if blade.front:
        slit_ridge(g, [outer[k][0] for k in range(len(stations)) if glowing(k, 0)],
                   [outer[k][1] for k in range(len(stations)) if glowing(k, 0)])
    for k in range(len(stations) - 1):
        wall((k, 0), (k + 1, 0), GLOW if glowing(k, 0) and blade.front else EDGE, (k, 2))
        wall((k, last), (k + 1, last), EDGE, (k, last - 1))
    for c in range(last):
        wall((0, c), (0, c + 1), EDGE, (1, c))


def slit_ridge(g, edge_row, next_row):
    """The red keel that stands proud along a front blade's edge: what shows as the arc from the side."""
    g.pose = 'closed'
    lift = [along([(0.30, 0.0250), (0.40, 0.0255), (0.47, 0.0295), (0.53, 0.0190), (0.58, 0.001)], p.y) for p, _ in edge_row]
    low_a = [p for p, _ in edge_row]
    low_b = [p.lerp(q, 0.55) for (p, _), (q, _) in zip(edge_row, next_row)]
    top_a = [p + n * h for (p, n), h in zip(edge_row, lift)]
    top_b = [p + n * h for p, (_, n), h in zip(low_b, next_row, lift)]
    for i in range(len(edge_row) - 1):
        n = edge_row[i][1]
        g.face([top_a[i], top_a[i + 1], top_b[i + 1], top_b[i]], GLOW, n)
        g.face([low_b[i], low_b[i + 1], top_b[i + 1], top_b[i]], GLOW, V(1, 0, 0))
        g.face([low_a[i], low_a[i + 1], top_a[i + 1], top_a[i]], GLOW, V(-1, 0, 0))


def inner_details(g, blade):
    """What is seen with the blade open: an angled panel with a louvred vent, a back rail and two bolts."""
    g.pose = 'open'

    def at(r, v, h):
        p = blade.mid(r, v)
        n = shell_normal(p)
        return p - n * (blade.thick(r, v) + h), -n

    # Parameters are (r, v); v is about 0.2 m across, so it is scaled to keep the triangles' shape.
    scale = 0.19
    surface = lambda r, w, h: at(r, w / scale, h)
    q = lambda rows: [(r, v * scale) for r, v in rows]
    plate(g, q([(0.205, 0.40), (0.395, 0.50), (0.455, 0.66), (0.438, 0.84), (0.208, 0.84)]), surface, 0.0, 0.0045,
          0.006, step=0.2)
    # The vent: a dark slot with slats across it.
    slot = [(0.232, 0.54), (0.390, 0.57), (0.405, 0.78), (0.250, 0.80)]
    plate(g, q(slot), surface, 0.0045, 0.0062, 0.006, mat=PLATE, edge=STEEL, step=0.2, dark=True, seg=0.2)
    for i in range(3):
        r = lerp(0.256, 0.362, i / 2)
        plate(g, q([(r, 0.605), (r + 0.012, 0.608), (r + 0.019, 0.756), (r + 0.007, 0.758)]), surface, 0.0062, 0.0085,
              0.0, edge=PLATE, step=0.2, seg=0.2, dark=SLAT)
    # A raised rail along the back edge, out to the tip.
    tip = blade.tip
    plate(g, q([(0.200, 0.865), (0.385, 0.865), (0.470, 0.80), (0.560, 0.79), (tip - 0.05, 0.70), (tip - 0.04, 0.93),
                (0.560, 0.965), (0.385, 0.975), (0.200, 0.975)]), surface, 0.0, 0.005, 0.0045, mat=PLATE, step=0.2)
    for r, v in ((0.222, 0.70), (0.226, 0.20)):
        p, n = at(r, v, 0.0045 if v > 0.4 else 0.0)
        bolt(g, p, n, 0.0085, 0.004)


def shingle(g, y0, tip_y):
    """A long pointed plate lying diagonally on the front blade's flank, from low at the front to high at the back."""
    up = lambda k: lerp(y0, tip_y, k)
    # Nothing may pass the blade's back edge, or it would show round the open blade.
    edge = [FRONT.mid(r, 1.0) for r in np.linspace(FRONT.root, FRONT.tip - 0.02, 16)]
    rows = [(p.y, math.degrees(math.atan2(p.x / max(0.004, half(p.y)[0]), p.z / max(0.004, half(p.y)[1])))) for p in edge]
    at = lambda y, phi, off: shell(y, min(phi, along(rows, y) - 3), off)
    ring = [at(y0, 40, 0.015), at(y0 - 0.030, 62, 0.012), at(up(0.50), 77, 0.014), at(tip_y, 70, 0.016),
            at(up(0.55), 52, 0.019)]
    n = shell_normal(shell(up(0.4), 62))
    g.face([ring[0], ring[1], ring[2], ring[4]], PLATE, n)
    g.face([ring[4], ring[2], ring[3]], PLATE, n)
    # Its chamfered sides.
    mid = sum(ring, Vector()) / len(ring)
    for i in range(5):
        p, q = ring[i], ring[(i + 1) % 5]
        down = lambda v: v - shell_normal(v) * 0.008
        g.face([p, q, down(q), down(p)], EDGE, (p + q) / 2 - mid)


def spur(g, r, v, depth):
    """
    A pointed tooth that breaks the closed bud's outline. Its tip is chosen as a point `depth` behind the open rear
    blade (at r, v on its outline), so that the open flower shows nothing of it from the front.
    """
    def hidden(r, v, d):
        xy = REAR.open_xy(r, v)
        return REAR.turn.closed(V(xy[0], xy[1], REAR.turn.open(REAR.mid(r, v)).z - d))

    tip = hidden(r, v, depth)
    a, b = hidden(r - 0.105, v + 0.02, 0.004), hidden(r - 0.085, v + 0.34, 0.004)
    ridge = hidden(r - 0.060, v + 0.12, depth * 0.75)
    out = V(tip.x, 0, tip.z).normalized()
    across = (b - a).normalized()
    g.face([a, ridge, tip], PLATE, out - across)
    g.face([ridge, b, tip], PLATE, out + across)
    g.face([a, b, ridge], EDGE, V(0, -1, 0))
    g.face([a, b, tip], PLATE, -out, dark=WALL)


def lower_edge():
    """Height -> x of the closed front blade's edge below the slit (below that edge the shutters show)."""
    rows = [FRONT.mid(r, 0.0) for r in np.linspace(FRONT.root, FRONT.knee, 14)]
    ys, xs = [p.y for p in rows], [p.x for p in rows]
    xs[-1] = 0.0
    return lambda y: float(np.interp(y, ys, xs, right=0.0)), rows[-1].y


def outer_front(g):
    """The front blade seen closed: three layered plates, a vent between the first two, bolts."""
    g.pose = 'closed'

    def at(x, y, h):
        p = from_front(x, y, FRONT.off)
        n = shell_normal(p)
        return p + n * (0.0068 + h), n

    edge, _ = lower_edge()
    lead = lambda y: max(0.012, edge(y) + 0.008)  # just outside the blade's lower edge
    # The plate along the slit, with the shoulder that carries a bolt.
    plate(g, [(0.0150, 0.502), (0.037, 0.460), (0.066, 0.385), (0.088, 0.285), (0.112, 0.180), (lead(0.150), 0.150),
              (lead(0.215), 0.215), (lead(0.265), 0.265), (0.0160, 0.325), (0.0135, 0.430)], at, 0.0, 0.0085, 0.0055)
    # The broad second plate, outboard of the vent.
    plate(g, [(0.056, 0.500), (0.096, 0.430), (0.128, 0.350), (0.158, 0.275), (0.180, 0.180), (0.192, 0.060),
              (0.176, 0.030), (lead(0.03) + 0.014, 0.030), (0.150, 0.095), (0.132, 0.180), (0.108, 0.280),
              (0.086, 0.380)], at, 0.0, 0.0072, 0.0060)
    vent = [(0.084, 0.345), (0.108, 0.280), (0.132, 0.180), (0.150, 0.095), (lead(0.075), 0.075), (lead(0.145), 0.145),
            (0.108, 0.200), (0.092, 0.275)]
    plate(g, vent, at, 0.0008, 0.0008, 0.0, dark=True, step=0.2)
    for i in range(4):
        y = lerp(0.100, 0.215, i / 3)
        x0 = max(lead(y), along([(0.150, lead(0.150)), (0.180, 0.112), (0.285, 0.088)], y)) + 0.003
        x1 = along([(0.095, 0.150), (0.180, 0.132), (0.280, 0.108)], y) - 0.003
        if x1 - x0 > 0.008:
            plate(g, [(x0, y - 0.006), (x1, y - 0.002), (x1, y + 0.007), (x0, y + 0.003)], at, 0.0008, 0.0035, 0.0,
                  edge=PLATE, step=0.2, seg=0.2, dark=SLAT)
    # The scale that carries the blade's plates on toward the side window.
    reach = 0.19

    def flank(s, y, h):
        p = shell(y, math.degrees(s / reach), -0.010)
        n = shell_normal(p)
        return p + n * h, n

    q = lambda rows: [(math.radians(phi) * reach, y) for phi, y in rows]
    plate(g, q([(50, 0.205), (70, 0.175), (77, 0.105), (72, 0.040), (60, 0.012), (52, 0.070)]), flank, -0.002, 0.009, 0.007)

    def louvre(s, y, h):
        p = shell(y, math.degrees(s / reach), 0.0)
        n = shell_normal(p)
        return p + n * h, n

    plate(g, q([(44, 0.165), (58, 0.205), (58, 0.290), (48, 0.385), (44, 0.280)]), louvre, 0.0150, 0.0165, 0.004,
          edge=EDGE, step=0.2, dark=True, seg=0.2)
    for i in range(3):
        y = lerp(0.215, 0.300, i / 2)
        plate(g, q([(45.5, y - 0.008), (56, y + 0.006), (56, y + 0.016), (45.5, y + 0.002)]), louvre, 0.0165, 0.0195,
              0.0, edge=PLATE, step=0.2, seg=0.2, dark=SLAT)
    shingle(g, 0.300, 0.490)
    shingle(g, 0.160, 0.350)
    for x, y, lift in ((0.068, 0.300, 0.0085), (0.170, 0.222, 0.0075)):
        p, n = at(x, y, lift)
        bolt(g, p, n)


def outer_rear(g):
    """The rear blade seen closed: two layered plates with pointed tips on the flank and back, a vent, a bolt."""
    g.pose = 'closed'
    reach = 0.19  # metres per radian round the bud, to keep the triangles' shape

    def at(s, y, h):
        p = shell(y, math.degrees(s / reach), REAR.off)
        n = shell_normal(p)
        return p + n * (0.0068 + h), n

    q = lambda rows: [(math.radians(phi) * reach, y) for phi, y in rows]
    plate(g, q([(84, 0.520), (101, 0.430), (110, 0.300), (118, 0.130), (112, 0.075), (101, 0.150), (91, 0.270),
                (81, 0.395)]), at, -0.002, 0.0135, 0.008)
    plate(g, q([(122, 0.440), (138, 0.350), (150, 0.220), (157, 0.070), (143, 0.040), (132, 0.160), (124, 0.300)]),
          at, -0.002, 0.0100, 0.007)
    vent = q([(114, 0.300), (123, 0.285), (135, 0.110), (123, 0.100)])
    plate(g, vent, at, 0.0008, 0.0008, 0.0, dark=True, step=0.2)
    for i in range(3):
        y = lerp(0.140, 0.252, i / 2)
        phi0 = along([(0.100, 123), (0.300, 114)], y) + 2
        phi1 = along([(0.110, 135), (0.285, 123)], y) - 1
        plate(g, q([(phi0, y - 0.006), (phi1, y - 0.002), (phi1, y + 0.007), (phi0, y + 0.003)]), at, 0.0008, 0.0040,
              0.0, edge=PLATE, step=0.2, seg=0.2, dark=SLAT)
    p, n = at(math.radians(106) * reach, 0.272, 0.0135)
    bolt(g, p, n)
    spur(g, 0.615, 0.08, 0.052)
    spur(g, 0.530, 0.18, 0.055)
    spur(g, 0.440, 0.11, 0.055)



def open_face_z(blade, r, v=0.45):
    """Depth of the open blade's inner face near its root, where its arm lands."""
    p = blade.mid(r, v)
    return blade.turn.open(p - shell_normal(p) * blade.thick(r, v)).z


def arm(g, blade):
    """The steel arm that carries a blade, drawn as it stands open and carried back to closed."""
    g.pose = 'open'
    a = math.radians(blade.angle)
    d, s = V(math.cos(a), math.sin(a), 0), V(math.sin(a), -math.cos(a), 0)
    at = lambda r, z, w=0.0: blade.turn.closed(d * r + s * w + V(0, 0, z))
    normal = lambda z=1.0: (blade.turn.m.transposed() @ V(0, 0, z)).normalized()
    end = 0.298
    near = 0.232 if blade.front else 0.240
    lift = 0.012 if blade.front else 0.003  # enough to keep the arm inside the closed bud
    z_near, z_end = open_face_z(blade, near) + lift, open_face_z(blade, end) + lift
    if not blade.front:
        # The rear blade's arm runs all the way into the iris.
        start, z0 = 0.172, 0.078
        bar(g, at(start, z0), at(near + 0.012, z_near - 0.004), 0.029, 0.017, STEEL, normal())
    # The clevis on the blade, bolted through. The front pair's arm stops here: its other half stands on the drum.
    bar(g, at(near, z_near), at(end, z_end), 0.043, 0.020, STEEL, normal(), 0.007, EDGE)
    for k in (0.24, 0.76):
        bolt(g, at(lerp(near, end, k), lerp(z_near, z_end, k) + 0.020), normal(), 0.0085, 0.0045)


def build_blade(blade):
    g = Part()
    blade_outline(g, blade)
    inner_details(g, blade)
    (outer_front if blade.front else outer_rear)(g)
    arm(g, blade)
    return g


# ----------------------------------------------------------------------------------------------------------- shutters


def build_shutter(upper):
    """A plate under the front blades' tips: it carries the slit and the middle plates on down to the middle."""
    g = Part()
    g.pose = 'closed'

    def at(x, y, h):
        p = from_front(x, y)
        n = shell_normal(p)
        return p + n * (0.0068 + h), n

    edge, peak = lower_edge()  # the front blade's lower edge, and where it leaves the middle line
    # The upper one's lower edge laps behind the lower one's, so no light shows along the middle.
    low, sink = (-0.007, -0.0025) if upper else (0.0, 0.0)
    # No wider, anywhere, than can hide behind the drum once folded. (Its pointed top ends up behind the tail.)
    hem = lambda y: min(0.150 if y < 0.15 else 0.143, edge(y) + 0.004)
    foot = min(0.156, edge(0.001) + 0.004)
    plate(g, [(-foot, low), (foot, low), (hem(0.048), 0.048), (hem(0.097), 0.097), (hem(0.200), 0.200),
              (0.016, peak + 0.006), (-0.016, peak + 0.006), (-hem(0.200), 0.200), (-hem(0.097), 0.097),
              (-hem(0.048), 0.048)], at, 0.0015 + sink, 0.0080 + sink, 0.003, step=0.08)
    for side in (1, -1):
        m = lambda rows: [(x * side, y) for x, y in rows]
        # The narrow middle plate with its shoulder.
        plate(g, m([(0.009, peak - 0.004), (0.028, 0.262), (0.074, 0.168), (0.050, 0.128), (0.044, 0.002),
                    (0.009, 0.002), (0.009, 0.130)]), at, 0.0078, 0.0132, 0.0055)
        # The vent beside it: a slim dark slot, pointed at the top, with slats.
        slot = m([(0.054, 0.002), (0.104, 0.002), (0.092, 0.072), (0.064, 0.140), (0.054, 0.096)])
        plate(g, slot, at, 0.0084, 0.0084, 0.0, dark=True, step=0.2)
        for i in range(4):
            y = lerp(0.012, 0.082, i / 3)
            x1 = along([(0.002, 0.100), (0.072, 0.088), (0.098, 0.078)], y)
            plate(g, m([(0.057, y - 0.004), (x1, y), (x1, y + 0.007), (0.057, y + 0.003)]), at, 0.0084, 0.0105, 0.0,
                  edge=PLATE, step=0.2, seg=0.2, dark=SLAT)
    # The slit itself, one strip across the centre line.
    rows = [0.001, 0.08, 0.16, 0.24, peak + 0.004]
    w, foot = 0.0065, 0.002
    tops = [0.0178, 0.0178, 0.0180, 0.0182, 0.0182]  # as proud as the blades' own edges, which carry it on
    for y0, y1, t0, t1 in zip(rows, rows[1:], tops, tops[1:]):
        quad = [at(-w, y0, t0), at(w, y0, t0), at(w, y1, t1), at(-w, y1, t1)]
        g.quad(*[g.v(p, n) for p, n in quad], GLOW)
        for sx in (-w, w):
            g.face([at(sx, y0, foot)[0], at(sx, y1, foot)[0], at(sx, y1, t1)[0], at(sx, y0, t0)[0]], GLOW,
                   V(sx, 0, 0))
    return g


def build_fin():
    """
    A keel plate standing in the middle plane of the bud, between its front and back halves: what the flank's dark gaps
    open onto, so that no light shows through. Drawn for the upper half.
    """
    g = Part()
    g.pose = 'closed'
    shape = [(-0.108, 0.171), (0.092, 0.171), (0.096, 0.290), (0.068, 0.425), (0.022, 0.508), (-0.008, 0.490),
             (-0.042, 0.400), (-0.086, 0.285)]  # (depth toward the front, height)
    layer = [(-0.074, 0.200), (-0.022, 0.208), (0.030, 0.300), (0.026, 0.400), (0.010, 0.455), (-0.026, 0.370),
             (-0.062, 0.280)]
    for side in (1, -1):
        def at(z, y, h, side=side):
            return V(side * h, y, z), V(side, 0, 0)

        plate(g, shape, at, 0.0, 0.006, 0.007, step=0.2, seg=0.2)
        plate(g, layer, at, 0.006, 0.011, 0.006, step=0.2, seg=0.2)
    return g


# --------------------------------------------------------------------------------------------------------------- core


def sector(g, r0, r1, a0, a1, z0, z1, mat, edge, inset=0.004):
    """One block of a segmented ring round the front axis (angles in degrees)."""
    pol = lambda r, a, z: V(r * math.cos(math.radians(a)), r * math.sin(math.radians(a)), z)
    deg0, deg1 = math.degrees(inset / r0), math.degrees(inset / r1)
    low = [pol(r0, a0, z0), pol(r1, a0, z0), pol(r1, a1, z0), pol(r0, a1, z0)]
    high = [pol(r0 + inset, a0 + deg0, z1), pol(r1 - inset, a0 + deg1, z1), pol(r1 - inset, a1 - deg1, z1),
            pol(r0 + inset, a1 - deg0, z1)]
    frustum(g, low, high, mat, edge)


def annulus(g, r0, r1, z, mat, seg=18):
    pol = lambda r, a: V(r * math.cos(a), r * math.sin(a), z)
    for i in range(seg):
        a, b = 2 * math.pi * i / seg, 2 * math.pi * (i + 1) / seg
        g.quad(*[g.v(p, (0, 0, 1)) for p in (pol(r0, a), pol(r1, a), pol(r1, b), pol(r0, b))], mat)


def build_core():
    g = Part()
    # The drum: a charcoal can with a worn rim.
    g.pose = 'closed'
    first = len(g.p)
    kit.lathe(g, PLATE, [(0.0, -0.092), (0.105, -0.092), (0.170, -0.072), (0.184, -0.056), (0.184, 0.018)], 20,
              axis='z', smooth=35)
    g.dark.update({i: WALL for i in range(first, len(g.p))})
    g.pose = 'open'
    kit.lathe(g, EDGE, [(0.184, 0.018), (0.175, 0.044)], 24, axis='z')
    kit.lathe(g, PLATE, [(0.175, 0.044), (0.161, 0.044), (0.156, 0.030), (0.0, 0.030)], 24, axis='z', smooth=35)
    # The iris: rings of blocks stepping forward to the lens, red light in the grooves.
    for i in range(12):
        sector(g, 0.131, 0.157, i * 30 + 2, i * 30 + 28, 0.030, 0.056, PLATE, EDGE)
    annulus(g, 0.119, 0.132, 0.0345, PLATE)
    annulus(g, 0.161, 0.167, 0.0465, EDGE)
    for i in range(12):
        sector(g, 0.106, 0.127, i * 30 + 4, i * 30 + 26, 0.034, 0.060, STEEL if i % 3 == 1 else PLATE, EDGE)
    annulus(g, 0.094, 0.106, 0.040, GLOW)
    for i in range(12):
        sector(g, 0.078, 0.099, i * 30 + 18, i * 30 + 42, 0.038, 0.070, PLATE, EDGE)
    annulus(g, 0.054, 0.076, 0.050, GLOW)
    for i in range(10):
        sector(g, 0.056, 0.071, i * 36 + 3, i * 36 + 31, 0.050, 0.082, STEEL, EDGE, 0.003)
    # The lens: white-hot when hunting, a dull red eye on patrol.
    kit.lathe(g, EDGE, [(0.056, 0.050), (0.053, 0.080)], 16, axis='z', smooth=35)
    kit.lathe(g, GLOW, [(0.053, 0.080), (0.046, 0.083)], 16, axis='z', smooth=35)
    kit.lathe(g, LENS, [(0.046, 0.081), (0.040, 0.093), (0.027, 0.101), (0.0, 0.105)], 16, axis='z', smooth=70)
    pol = lambda r, a, z, w=0.0: V(r * math.cos(a) - w * math.sin(a), r * math.sin(a) + w * math.cos(a), z)
    # Four radial ribs, level and upright.
    for i in range(4):
        a = i * math.pi / 2
        bar(g, pol(0.064, a, 0.066), pol(0.168, a, 0.052), 0.019, 0.019, STEEL, inset=0.004, edge=PLATE)
        bar(g, pol(0.066, a, 0.084), pol(0.092, a, 0.081), 0.008, 0.003, GLOW, inset=0.001)
    # Eight sockets that the arms run into.
    for i in range(8):
        a = math.radians(22.5 + 45 * i)
        rear = i % 4 in (1, 2)  # the sockets at 67.5 degrees reach further, to meet the rear blades' arms
        bar(g, pol(0.108, a, 0.062), pol(0.184 if rear else 0.160, a, 0.074), 0.042, 0.022, STEEL, inset=0.007,
            edge=EDGE)
        bar(g, pol(0.109, a, 0.078), pol(0.130, a, 0.086), 0.026, 0.008, GLOW, inset=0.003)
        stud(g, pol(0.150, a, 0.096), (0, 0, 1), 0.011, 0.006)
    # The front blades' arms turn on brackets that stand on the drum.
    for i in (1, 2, 5, 6):
        a = math.radians(67.5 - 45 * i)
        d = V(math.cos(a), math.sin(a), 0)
        bar(g, d * 0.140 + V(0, 0, 0.060), d * 0.208 + V(0, 0, 0.092), 0.040, 0.020, STEEL, inset=0.006, edge=EDGE)
        stud(g, d * 0.201 + V(0, 0, 0.108), (0, 0, 1), 0.012, 0.006)
    # A pale collar at the top, split in the middle, with the cross mark under the split.
    for a0, a1 in ((74, 89.2), (90.8, 106)):
        sector(g, 0.180, 0.208, a0, a1, 0.040, 0.118, STEEL, STEEL, 0.004)
    for a, b, w in (((0, 0.158, 0.096), (0, 0.176, 0.096), 0.004), ((-0.008, 0.170, 0.096), (0.008, 0.170, 0.096), 0.004)):
        bar(g, a, b, w, 0.003, STEEL, inset=0.0005)
    # The armoured back: a spine between two red strips.
    g.pose = 'closed'
    back = (0, 0, -1)
    bar(g, V(0, -0.150, -0.088), V(0, 0.150, -0.088), 0.040, 0.034, STEEL, back, 0.009, EDGE)
    for x in (-0.042, 0.042):
        bar(g, V(x, -0.105, -0.090), V(x, 0.105, -0.090), 0.009, 0.008, GLOW, back, 0.002)
    # A cheek either side, standing forward of the drum between the front blades' roots, so that no light shows
    # through the closed bud from the side.
    for x in (-1, 1):
        for face in (-1, 1):
            def cheek(z, y, h, x=x, face=face):
                lean = math.copysign(0.163 + (0.082 - z) * 0.22, x)
                return V(lean + face * h, y, z), V(face, 0, 0.22 * math.copysign(1, x * face)).normalized()

            plate(g, [(0.035, -0.072), (0.136, -0.098), (0.151, -0.045), (0.151, 0.045), (0.136, 0.098), (0.035, 0.072)],
                  cheek, 0.0,
                  0.005, 0.007, step=0.2, seg=0.2)
    keel = [V(0, -0.052, -0.112), V(0, -0.022, -0.172), V(0, 0.022, -0.172), V(0, 0.052, -0.112)]
    for side in (-0.005, 0.005):
        g.face([p + V(side, 0, 0) for p in keel], PLATE, V(side, 0, 0))
    for a, b in zip(keel, keel[1:]):
        g.face([a - V(0.005, 0, 0), b - V(0.005, 0, 0), b + V(0.005, 0, 0), a + V(0.005, 0, 0)], EDGE,
               (a + b) / 2 - V(0, 0, -0.12))
    for x in (-0.085, 0.085):
        bar(g, V(x, -0.090, -0.086), V(x, 0.090, -0.086), 0.036, 0.022, PLATE, back, 0.008, EDGE)
    # The flanks, seen through the side window of the closed bud: a rail between red strips, and two links. All of it
    # hugs the drum's side wall, so that from the front the open flower shows none of it.
    for side in (1, -1):
        out = V(side, 0, 0)
        on = lambda y, z, r: V(side * math.sqrt(r * r - y * y), y, z)
        for z, width, r, mat in ((0.020, 0.008, 0.188, GLOW), (-0.014, 0.022, 0.191, STEEL), (-0.048, 0.008, 0.188, GLOW)):
            ys = [-0.140, -0.095, -0.048, 0.0, 0.048, 0.095, 0.140]
            for y0, y1 in zip(ys, ys[1:]):
                quad = [on(y0, z - width / 2, r), on(y0, z + width / 2, r), on(y1, z + width / 2, r), on(y1, z - width / 2, r)]
                g.face(quad, mat, out)
                if mat == STEEL:
                    for edge in (z - width / 2, z + width / 2):
                        g.face([on(y0, edge, r), on(y1, edge, r), on(y1, edge, 0.183), on(y0, edge, 0.183)], EDGE,
                               V(0, 0, edge - z))
        for y0, y1 in ((0.098, 0.060), (-0.106, -0.064)):
            a, b = on(y0, 0.028, 0.196), on(y1, -0.054, 0.196)
            bar(g, a, b, 0.028, 0.011, STEEL, out, 0.005, EDGE)
            for p in (a, b):
                bolt(g, p + out * 0.011, out, 0.0105, 0.005)
        bar(g, on(0.0, 0.028, 0.189), on(0.0, -0.052, 0.189), 0.022, 0.010, STEEL, out, 0.004, EDGE)
    return g


# --------------------------------------------------------------------------------------------------------------- tail


def vertebra(g, y, length, w, depth=0.82):
    """A chevron plate on each side of a neck, pointing down and overlapping the one below."""
    d = w * depth
    top_l, top_r = V(-w, y, 0), V(w, y, 0)
    top_f, top_b = V(0, y - length * 0.28, d), V(0, y - length * 0.28, -d)
    mid_l, mid_r = V(-w * 0.82, y - length * 0.62, 0), V(w * 0.82, y - length * 0.62, 0)
    low_f, low_b = V(0, y - length * 0.86, d * 0.78), V(0, y - length * 0.86, -d * 0.78)
    end = V(0, y - length * 1.14, 0)
    for f, low in ((top_f, low_f), (top_b, low_b)):
        out = V(0, 0, f.z)
        for side, mid in ((top_l, mid_l), (top_r, mid_r)):
            sx = V(side.x, 0, 0)
            g.face([side, f, low], PLATE, out + sx)
            g.face([side, low, mid], PLATE, out + sx)
            g.face([mid, low, end], PLATE, out + sx - V(0, w, 0))
        g.face([top_l, f, top_r], PLATE, V(0, 1, 0))
        # The worn ridge down the middle and along the chevron's upper edges.
        ridge = V(0.0035, 0, 0)
        lift = V(0, 0, 0.0012 if f.z > 0 else -0.0012)
        g.face([f + lift - ridge, f + lift + ridge, low + lift + ridge, low + lift - ridge], EDGE, out)
        for side in (top_l, top_r):
            drop = V(0, -0.007, 0)
            g.face([side + lift, f + lift, f + lift + drop, side + lift + drop], EDGE, out)
        for side in (top_l, top_r):
            p = side.lerp(low, 0.34) + V(0, -0.004, 0)
            n = (low - side).cross(f - side)
            if n.dot(out) < 0:
                n = -n
            stud(g, p, n, w * 0.14, 0.0035)


def build_tail(index):
    g = Part()
    y, w, _ = TAIL[index]
    y1 = TAIL[index + 1][0] if index + 1 < len(TAIL) else TAIL_END
    length = y - y1
    if index + 1 < len(TAIL):
        kit.tube(g, PLATE, [(0, y + 0.012, 0), (0, y1, 0)], w * 0.46, 6, caps=False)
        # The link that passes through the bud's lower point is flatter, so that it stays inside.
        vertebra(g, y - 0.004, length * 0.98, w, 0.6 if index == 3 else 0.82)
    else:
        # The last link ends in a spike.
        vertebra(g, y - 0.004, length * 0.52, w)
        ring = [V(-w * 0.5, y - length * 0.45, 0), V(0, y - length * 0.45, w * 0.45),
                V(w * 0.5, y - length * 0.45, 0), V(0, y - length * 0.45, -w * 0.45)]
        end = V(0, TAIL_END, 0)
        for i in range(4):
            a, b = ring[i], ring[(i + 1) % 4]
            g.face([a, b, end], PLATE, (a + b) / 2 - V(0, y - length * 0.6, 0))
    return g


# ----------------------------------------------------------------------------------------------------------- the model


class Node:
    """One node of the file: triangles in the front-view frame (closed), its origin and its turn."""

    def __init__(self, name, origin, turn=None, parent=None):
        self.name, self.origin, self.turn, self.parent = name, origin, turn, parent
        self.p, self.n, self.t, self.seen, self.dark = [], [], [], [], {}

    def add(self, g, mx=1, my=1):
        """Take a builder's triangles, mirrored if asked."""
        base = len(self.p)
        m = V(mx, my, 1)
        self.p += [V(p.x * m.x, p.y * m.y, p.z) for p in g.p]
        self.n += [V(n.x * m.x, n.y * m.y, n.z) for n in g.n]
        self.seen += g.seen
        self.dark.update({base + i: k for i, k in g.dark.items()})
        flip = mx * my < 0
        for a, b, c, mat in g.t:
            if flip:
                b, c = c, b
            self.t.append((base + a, base + b, base + c, mat))

    def placed(self, amount):
        """Positions and normals with the node turned `amount` of the way to open."""
        if self.turn is None or amount == 0:
            return self.p, self.n
        q = Quaternion().slerp(self.turn.q, amount)
        h = self.turn.hinge
        return [h + q @ (p - h) for p in self.p], [q @ n for n in self.n]


def tail_positions(nodes, amount):
    """The tail links' positions and normals, each bent about its own joint and carried by the ones above."""
    out = {}
    carry = Matrix.Identity(4)
    for node in [n for n in nodes if n.name.startswith('tail_')]:
        q = Quaternion().slerp(node.turn.q, amount)
        step = Matrix.Translation(node.origin) @ q.to_matrix().to_4x4() @ Matrix.Translation(-node.origin)
        carry = carry @ step
        turn = carry.to_3x3()
        out[node.name] = ([carry @ p for p in node.p], [turn @ n for n in node.n])
    return out


def pose(nodes, amount):
    """Every node's positions and normals `amount` of the way open."""
    tail = tail_positions(nodes, amount)
    return {n.name: tail[n.name] if n.name in tail else n.placed(amount) for n in nodes}


def model():
    nodes = []
    core = Node('core', V(0, 0, 0))
    core.add(build_core())
    nodes.append(core)
    shapes = {blade: build_blade(blade) for blade in (FRONT, REAR)}
    for i, (blade, mx, my) in enumerate(BLADES):
        turn = blade.turn.mirrored(mx, my)
        node = Node(f'blade_{i}', turn.hinge, turn)
        node.add(shapes[blade], mx, my)
        nodes.append(node)
    for i, (my, turn) in enumerate(zip((1, -1), SHUTTERS)):
        node = Node(f'shutter_{i}', turn.hinge, turn)
        node.add(build_shutter(my > 0), 1, my)
        nodes.append(node)
    fin = build_fin()
    for i, (my, turn) in enumerate(zip((1, -1), FINS)):
        node = Node(f'fin_{i}', turn.hinge, turn)
        node.add(fin, 1, my)
        nodes.append(node)
    parent = None
    for i, (y, _, bend) in enumerate(TAIL):
        # Bending back: the lower end goes away from the viewer.
        turn = Turn.__new__(Turn)
        turn.q = Quaternion((1, 0, 0), math.radians(bend))
        turn.m = turn.q.to_matrix()
        turn.hinge = V(0, y, 0)
        node = Node(f'tail_{i}', turn.hinge, turn, parent)
        node.add(build_tail(i))
        nodes.append(node)
        parent = node.name
    return nodes


# -------------------------------------------------------------------------------------------------------------- shading


def bake(nodes):
    """
    Per node: (occlusion, red light) per vertex. Each vertex is judged in the pose it is seen in: outer faces with the
    Hunter closed, inner faces and the iris with it open.
    """
    result = {n.name: ([1.0] * len(n.p), [0.0] * len(n.p)) for n in nodes}
    dirs = kit.hemisphere(AO_RAYS)
    lens = V(0, 0, 0.09)
    for which, amount in (('closed', 0.0), ('open', 1.0)):
        placed = pose(nodes, amount)
        points, tris = [], []
        for node in nodes:
            base = len(points)
            points += placed[node.name][0]
            tris += [(base + a, base + b, base + c) for a, b, c, _ in node.t]
        tree = BVHTree.FromPolygons(points, tris, all_triangles=True)
        for node in nodes:
            p, n = placed[node.name]
            shade, light = result[node.name]
            toward = [Vector() for _ in p]
            for a, b, c, _ in node.t:
                mid = (p[a] + p[b] + p[c]) / 3
                for i in (a, b, c):
                    toward[i] += (mid - p[i]).normalized()
            glow = sorted({i for t in node.t if t[3] == GLOW for i in t[:3]})
            glow_p = np.array([p[i] for i in glow]) if glow else None
            steel = {i for t in node.t if t[3] in (STEEL, EDGE) for i in t[:3]}
            for i in range(len(p)):
                if node.seen[i] != which:
                    continue
                normal = n[i].normalized()
                t = normal.orthogonal().normalized()
                b = normal.cross(t)
                origin = p[i] + normal * 0.0022
                if toward[i].length > 1e-6:
                    origin += toward[i].normalized() * 0.0026
                occluded = 0.0
                for d in dirs:
                    ray = t * d.x + b * d.y + normal * d.z
                    hit, face, _, distance = tree.ray_cast(origin, ray, AO_DISTANCE)
                    # Only front faces count: a vertex buried inside another part must not smear black over its face.
                    if hit is not None and ray.dot(face) < 0:
                        occluded += 1 - 0.5 * distance / AO_DISTANCE
                shade[i] = max(AO_FLOOR, 1 - AO_STRENGTH * occluded / len(dirs))
                shade[i] *= node.dark.get(i, 1.0)
                # The red light: from the node's own glowing edges and from the lens.
                red = max(0.0, 1 - max(0.0, (p[i] - lens).length - 0.045) / CORE_REACH)
                if glow_p is not None:
                    d = float(np.sqrt(((glow_p - np.array(p[i])) ** 2).sum(1).min()))
                    red = max(red, max(0.0, 1 - d / EDGE_REACH))
                if i in steel:
                    red *= 0.25
                elif node.name == 'core' and i not in glow:
                    red *= 0.7
                light[i] = red
    return result


# ----------------------------------------------------------------------------------------------------------------- file


def game(p):
    """Front view (x right, y up, z toward the viewer, from the core) to the game's axes (front = -Z, floor at 0)."""
    return (-p.x, p.y + CORE_Y, -p.z)


def game_quat(q):
    return [-q.x, q.y, -q.z, q.w]


def write_glb(path, nodes, colours):
    accessors, views, chunks, meshes, out_nodes = [], [], [], [], []
    offset = 0

    def accessor(data, kind, component, target, stride=None, **extra):
        nonlocal offset
        raw = data.tobytes()
        views.append({'buffer': 0, 'byteOffset': offset, 'byteLength': len(raw), 'target': target})
        if stride:
            views[-1]['byteStride'] = stride
        chunks.append(raw + b'\0' * (-len(raw) % 4))
        offset += len(chunks[-1])
        accessors.append({'bufferView': len(views) - 1, 'componentType': component, 'count': len(data), 'type': kind,
                          **extra})
        return len(accessors) - 1

    index_of = {n.name: i for i, n in enumerate(nodes)}
    origin_of = {n.name: Vector(game(n.origin)) for n in nodes}
    for node in nodes:
        shade, light = colours[node.name]
        origin = origin_of[node.name]
        # One vertex per (builder vertex, what it is).
        keys, order, index = {}, [], []
        for a, b, c, mat in node.t:
            for i in (a, b, c):
                key = (i, mat)
                if key not in keys:
                    keys[key] = len(order)
                    order.append(key)
                index.append(keys[key])
        position = np.array([tuple(Vector(game(node.p[i])) - origin) for i, _ in order], '<f4')
        # Normals as signed bytes (KHR_mesh_quantization), padded to four.
        normal = np.array([(-node.n[i].x, node.n[i].y, -node.n[i].z, 0) for i, _ in order])
        normal = np.clip(np.round(normal * 127), -127, 127).astype('i1')
        colour = np.array([(round(shade[i] * 255), round(light[i] * 255), PART_BYTE[mat], 255) for i, mat in order], 'u1')
        attributes = {
            'POSITION': accessor(position, 'VEC3', 5126, 34962, min=position.min(0).tolist(),
                                 max=position.max(0).tolist()),
            'NORMAL': accessor(normal, 'VEC3', 5120, 34962, stride=4, normalized=True),
            'COLOR_0': accessor(colour, 'VEC4', 5121, 34962, normalized=True),
        }
        indices = accessor(np.array(index, '<u2'), 'SCALAR', 5123, 34963)
        meshes.append({'name': node.name, 'primitives': [{'attributes': attributes, 'indices': indices, 'material': 0}]})
        entry = {'name': node.name, 'mesh': len(meshes) - 1}
        local = origin - origin_of[node.parent] if node.parent else origin
        if local.length > 1e-9:
            entry['translation'] = [round(c, 6) for c in local]
        if node.turn is not None:
            entry['extras'] = {'open': [round(c, 7) for c in game_quat(node.turn.q)]}
        out_nodes.append(entry)
    for node in nodes:
        if node.parent:
            out_nodes[index_of[node.parent]].setdefault('children', []).append(index_of[node.name])
    gltf = {
        'asset': {'version': '2.0', 'generator': 'tools/build_hunter.py'},
        'extensionsUsed': ['KHR_mesh_quantization'],
        'extensionsRequired': ['KHR_mesh_quantization'],
        'scene': 0,
        'scenes': [{'nodes': [index_of[n.name] for n in nodes if not n.parent]}],
        'nodes': out_nodes,
        'meshes': meshes,
        'materials': [{'name': 'Hunter', 'pbrMetallicRoughness': {
            'baseColorFactor': [0.03, 0.03, 0.034, 1], 'metallicFactor': 0.7, 'roughnessFactor': 0.42}}],
        'accessors': accessors,
        'bufferViews': views,
        'buffers': [{'byteLength': offset}],
    }
    text = json.dumps(gltf, separators=(',', ':')).encode()
    text += b' ' * (-len(text) % 4)
    body = b''.join(chunks)
    data = b''.join([struct.pack('<III', 0x46546C67, 2, 28 + len(text) + len(body)),
                     struct.pack('<II', len(text), 0x4E4F534A), text,
                     struct.pack('<II', len(body), 0x004E4942), body])
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return len(data)


# --------------------------------------------------------------------------------------------------------------- checks


def touching(nodes):
    """Which moving parts cross each other on the way open (all turning together)."""
    moving = [n for n in nodes if n.name.startswith(('blade_', 'shutter_', 'fin_', 'core'))]
    found = {}
    for step in range(0, 11):
        amount = step / 10
        placed = pose(nodes, amount)
        trees = {n.name: BVHTree.FromPolygons(placed[n.name][0], [t[:3] for t in n.t], all_triangles=True, epsilon=0.0)
                 for n in moving}
        for i, a in enumerate(moving):
            for b in moving[i + 1:]:
                hits = trees[a.name].overlap(trees[b.name])
                if hits:
                    found.setdefault((a.name, b.name), []).append((amount, len(hits)))
    return found


def limits(nodes):
    """The numbers the tests hold the model to, for the log."""
    for amount in (0.0, 0.5, 1.0):
        placed = pose(nodes, amount)
        pts = [Vector(game(p)) for n in nodes for p in placed[n.name][0]]
        blade = [Vector(game(p)) for n in nodes if n.name.startswith('blade_') for p in placed[n.name][0]]
        print(f'  open {amount:.1f}: y {min(p.y for p in pts):.3f} to {max(p.y for p in pts):.3f}, '
              f'lowest blade {min(p.y for p in blade):.3f}, furthest from the axis '
              f'{max(math.hypot(p.x, p.z) for p in pts):.3f}')


# -------------------------------------------------------------------------------------------------------------- preview


def srgb_to_linear(c):
    return ((c / 255 + 0.055) / 1.055) ** 2.4


BACKDROP = (203, 203, 203)

# What the game's material will do, roughly: linear base colour, metalness, roughness.
PREVIEW = {PLATE: ((0.030, 0.030, 0.033), 0.55, 0.42), EDGE: ((0.095, 0.095, 0.103), 0.75, 0.33),
           STEEL: ((0.27, 0.27, 0.28), 0.85, 0.34), GLOW: ((0.20, 0.004, 0.008), 0.0, 0.4),
           LENS: ((0.30, 0.01, 0.015), 0.0, 0.2)}
RED = (1.0, 0.012, 0.030)


def preview_materials(heat):
    """`heat` 0 = on patrol, 1 = hunting."""
    import bpy

    out = []
    for part, (colour, metal, rough) in PREVIEW.items():
        mat = bpy.data.materials.new(f'Hunter_{part}_{heat}')
        mat.use_nodes = True
        tree = mat.node_tree
        bsdf = tree.nodes.get('Principled BSDF')
        bsdf.inputs['Metallic'].default_value = metal
        bsdf.inputs['Roughness'].default_value = rough
        attr = tree.nodes.new('ShaderNodeAttribute')
        attr.attribute_name = 'Col'
        split = tree.nodes.new('ShaderNodeSeparateColor')
        tree.links.new(attr.outputs['Color'], split.inputs[0])
        base = tree.nodes.new('ShaderNodeMix')
        base.data_type = 'RGBA'
        base.blend_type = 'MULTIPLY'
        base.inputs[0].default_value = 1.0
        base.inputs[6].default_value = (*colour, 1)
        shade = tree.nodes.new('ShaderNodeCombineColor')
        for i in range(3):
            tree.links.new(split.outputs[0], shade.inputs[i])
        tree.links.new(shade.outputs[0], base.inputs[7])
        tree.links.new(base.outputs[2], bsdf.inputs['Base Color'])
        bsdf.inputs['Emission Color'].default_value = (*RED, 1)
        if part == GLOW:
            bsdf.inputs['Emission Strength'].default_value = 0.75 + 0.5 * heat
        elif part == LENS:
            if heat:
                # White at the middle, red at the rim.
                # Blender's y is the front axis, its z the height.
                where = tree.nodes.new('ShaderNodeNewGeometry')
                flat_pos = tree.nodes.new('ShaderNodeVectorMath')
                flat_pos.operation = 'MULTIPLY'
                flat_pos.inputs[1].default_value = (1, 0, 1)
                tree.links.new(where.outputs['Position'], flat_pos.inputs[0])
                radius = tree.nodes.new('ShaderNodeVectorMath')
                radius.operation = 'DISTANCE'
                radius.inputs[1].default_value = (0, 0, CORE_Y)
                tree.links.new(flat_pos.outputs[0], radius.inputs[0])
                far = tree.nodes.new('ShaderNodeMapRange')
                far.inputs['From Min'].default_value = 0.022
                far.inputs['From Max'].default_value = 0.046
                tree.links.new(radius.outputs['Value'], far.inputs['Value'])
                ramp = tree.nodes.new('ShaderNodeValToRGB')
                ramp.color_ramp.elements[0].position = 0.0
                ramp.color_ramp.elements[0].color = (1.0, 0.92, 0.88, 1)
                ramp.color_ramp.elements[1].position = 1.0
                ramp.color_ramp.elements[1].color = (1.0, 0.05, 0.06, 1)
                tree.links.new(far.outputs['Result'], ramp.inputs[0])
                tree.links.new(ramp.outputs[0], bsdf.inputs['Emission Color'])
                bsdf.inputs['Base Color'].default_value = (0, 0, 0, 1)
                tree.links.remove(bsdf.inputs['Base Color'].links[0])
                bsdf.inputs['Emission Strength'].default_value = 4.0
            else:
                bsdf.inputs['Emission Strength'].default_value = 0.35
        else:
            # Red light from the edges and the core, strongest close to them.
            power = tree.nodes.new('ShaderNodeMath')
            power.operation = 'POWER'
            power.inputs[1].default_value = 2.2
            tree.links.new(split.outputs[1], power.inputs[0])
            amount = tree.nodes.new('ShaderNodeMath')
            amount.operation = 'MULTIPLY'
            amount.inputs[1].default_value = 0.05 + 0.16 * heat
            tree.links.new(power.outputs[0], amount.inputs[0])
            tree.links.new(amount.outputs[0], bsdf.inputs['Emission Strength'])
        out.append(mat)
    return out


def place(nodes, colours, materials, amount, at=(0, 0, 0), yaw=0.0, lean=True):
    """The Hunter in the Blender scene, `amount` open. Without `lean`, each blade is stood up into the front plane."""
    import bpy

    placed = pose(nodes, amount)
    turn = Matrix.Rotation(yaw, 3, 'Y')
    made = []
    for node in nodes:
        p, n = placed[node.name]
        p = [Vector(game(q)) for q in p]
        n = [V(-q.x, q.y, -q.z) for q in n]
        if not lean and node.name.startswith('blade_'):
            # Undo the sweep: stretch each blade out along its radius by the slope from its root to its tip.
            radii = [math.hypot(q.x, q.y - CORE_Y) for q in p]
            root, tip = min(radii), max(range(len(p)), key=radii.__getitem__)
            behind = [q.z for q, r in zip(p, radii) if r < root + 0.03]
            angle = math.atan2(abs(p[tip].z - sum(behind) / len(behind)), radii[tip] - root)
            print(f'  {node.name}: leans {math.degrees(angle):.0f} degrees')
            stretch = 1 / math.cos(angle)
            flat = []
            for q in p:
                d = V(q.x, q.y - CORE_Y, 0)
                r = d.length
                k = r if r < 0.19 else 0.19 + (r - 0.19) * stretch
                flat.append(V(d.x / max(r, 1e-6) * k, CORE_Y + d.y / max(r, 1e-6) * k, q.z * 0.15))
            p = flat
        p = [turn @ (q - V(0, CORE_Y, 0)) + V(0, CORE_Y, 0) + Vector(at) for q in p]
        n = [turn @ q for q in n]
        data = bpy.data.meshes.new(node.name)
        data.from_pydata([kit.blender(q) for q in p], [], [list(t[:3]) for t in node.t])
        for mat in materials:
            data.materials.append(mat)
        data.polygons.foreach_set('material_index', [t[3] for t in node.t])
        data.polygons.foreach_set('use_smooth', [True] * len(node.t))
        data.normals_split_custom_set_from_vertices([kit.blender(q) for q in n])
        colour = data.color_attributes.new('Col', 'FLOAT_COLOR', 'POINT')
        shade, light = colours[node.name]
        colour.data.foreach_set('color', [c for i in range(len(node.p)) for c in (shade[i], light[i], 0.0, 1.0)])
        data.update()
        obj = bpy.data.objects.new(node.name, data)
        bpy.context.scene.collection.objects.link(obj)
        made.append(obj)
    return made


def setup_scene():
    import bpy

    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.samples = 40
    scene.cycles.use_denoising = True
    scene.render.film_transparent = False
    scene.view_settings.view_transform = 'Standard'
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGBA'
    world = bpy.data.worlds.new('preview')
    world.use_nodes = True
    tree = world.node_tree
    sky = tree.nodes['Background']
    sky.inputs[0].default_value = (0.80, 0.79, 0.77, 1)
    sky.inputs[1].default_value = 0.75
    # The camera sees the pictures' flat grey; the model is still lit by the soft sky.
    flat = tree.nodes.new('ShaderNodeBackground')
    flat.inputs[0].default_value = (*[srgb_to_linear(c) for c in BACKDROP], 1)
    light = tree.nodes.new('ShaderNodeLightPath')
    mix = tree.nodes.new('ShaderNodeMixShader')
    tree.links.new(light.outputs['Is Camera Ray'], mix.inputs[0])
    tree.links.new(sky.outputs[0], mix.inputs[1])
    tree.links.new(flat.outputs[0], mix.inputs[2])
    tree.links.new(mix.outputs[0], tree.nodes['World Output'].inputs[0])
    scene.world = world
    # The game's front is -Z, so the key stands at -Z, up and to the viewer's left.
    kit.sun('key', 2.4, (1.0, 0.95, 0.88), (0.45, 0.65, -0.70), 35)
    kit.sun('fill', 0.8, (0.90, 0.93, 1.0), (-0.85, 0.15, -0.45), 60)
    kit.sun('rim', 1.3, (1.0, 0.97, 0.93), (-0.30, 0.65, 0.70), 30)
    camera = bpy.data.objects.new('cam', bpy.data.cameras.new('cam'))
    camera.data.type = 'ORTHO'
    scene.collection.objects.link(camera)
    scene.camera = camera
    return scene, camera


def render(out_dir, name, width, height, left, top, scale, azimuth=180.0, elevation=0.0):
    """
    An orthographic shot: `scale` pixels per metre, with `left`, `top` the pixel where the core's axis and the height
    1.17 m fall. Azimuth 180 looks at the front.
    """
    import bpy

    scene = bpy.context.scene
    camera = scene.camera
    a, e = math.radians(azimuth), math.radians(elevation)
    back = V(math.sin(a) * math.cos(e), math.sin(e), math.cos(a) * math.cos(e))
    quat = (-kit.blender(back)).to_track_quat('-Z', 'Y')
    right, up = quat @ V(1, 0, 0), quat @ V(0, 1, 0)
    target = kit.blender(V(0, CORE_Y, 0))
    target += right * ((width / 2 - left) / scale) + up * ((top - height / 2) / scale)
    camera.location = target + kit.blender(back) * 20
    camera.rotation_euler = quat.to_euler()
    camera.data.ortho_scale = max(width, height) / scale
    scene.render.resolution_x, scene.render.resolution_y = width, height
    path = out_dir / f'_{name}.png'
    scene.render.filepath = str(path)
    bpy.ops.render.render(write_still=True)
    pixels = load_pixels(path)
    path.unlink()
    return pixels


def load_pixels(path):
    """Top row first, RGBA 0..1."""
    import bpy

    image = bpy.data.images.load(str(path))
    w, h = image.size
    pixels = np.empty(w * h * 4, dtype=np.float32)
    image.pixels.foreach_get(pixels)
    bpy.data.images.remove(image)
    return pixels.reshape(h, w, 4)[::-1].copy()


def save_pixels(path, pixels):
    import bpy

    h, w = pixels.shape[:2]
    image = bpy.data.images.new(path.stem, w, h, alpha=True)
    image.pixels.foreach_set(np.ascontiguousarray(pixels[::-1], dtype=np.float32).ravel())
    image.filepath_raw = str(path)
    image.file_format = 'PNG'
    image.save()
    bpy.data.images.remove(image)
    print(f'preview: {path}')


def halve(pixels):
    h, w = pixels.shape[0] // 2 * 2, pixels.shape[1] // 2 * 2
    p = pixels[:h, :w]
    return (p[0::2, 0::2] + p[1::2, 0::2] + p[0::2, 1::2] + p[1::2, 1::2]) / 4


def clear(objects):
    import bpy

    for obj in objects:
        bpy.data.objects.remove(obj, do_unlink=True)


def render_previews(out_dir, nodes, colours):
    out_dir.mkdir(parents=True, exist_ok=True)
    setup_scene()
    calm, hunting = preview_materials(0), preview_materials(1)

    # Framed like hunter-calm-and-hunting: the closed bud left of the open flower, each at the picture's own size.
    def states(lean):
        objects = place(nodes, colours, calm, 0.0)
        closed = render(out_dir, 'closed', 480, 941, 300, 413, 513)
        clear(objects)
        objects = place(nodes, colours, hunting, 1.0, lean=lean)
        opened = render(out_dir, 'open', 1192, 941, 989 - 480, 440 if lean else 462, 715 if lean else 640)
        clear(objects)
        return np.concatenate([closed, opened], axis=1)

    front = states(True)
    save_pixels(out_dir / 'hunter_states.png', front)
    save_pixels(out_dir / 'hunter_states_flat.png', states(False))

    # Framed like hunter-side: from the viewer's right, so the front is on the left.
    objects = place(nodes, colours, calm, 0.0)
    side = render(out_dir, 'side', 1024, 1536, 499, 42 + 0.58 * 956, 956, azimuth=-90.0)
    save_pixels(out_dir / 'hunter_side.png', side)
    clear(objects)

    # The way open, from the front and from behind to one side.
    rows = []
    for azimuth, elevation in ((180.0, 0.0), (35.0, 16.0)):
        cells = []
        for amount in (0.0, 0.25, 0.5, 0.75, 1.0):
            objects = place(nodes, colours, hunting if amount > 0 else calm, amount)
            cells.append(render(out_dir, 'cell', 420, 500, 210, 215, 270, azimuth, elevation))
            clear(objects)
        rows.append(np.concatenate(cells, axis=1))
    save_pixels(out_dir / 'hunter_opening.png', np.concatenate(rows, axis=0))

    # The pictures above (or beside) the renders.
    picture = load_pixels(CONCEPTS / 'hunter-calm-and-hunting.webp')
    ph, pw = picture.shape[:2]
    canvas = np.ones((ph + front.shape[0] + 8, max(pw, front.shape[1]), 4), np.float32)
    canvas[:ph, :pw] = picture
    canvas[ph + 8:, :front.shape[1]] = front
    drawing = load_pixels(CONCEPTS / 'hunter-side.webp')
    dh, dw = drawing.shape[:2]
    pair = np.ones((dh, dw + side.shape[1] + 8, 4), np.float32)
    pair[:, :dw] = drawing
    pair[:side.shape[0], dw + 8:] = side
    pair = halve(pair)
    wide = max(canvas.shape[1], pair.shape[1])
    both = np.ones((canvas.shape[0] + pair.shape[0] + 8, wide, 4), np.float32)
    both[:canvas.shape[0], :canvas.shape[1]] = canvas
    both[canvas.shape[0] + 8:, :pair.shape[1]] = pair
    save_pixels(out_dir / 'hunter_vs_concept.png', both)


# ----------------------------------------------------------------------------------------------------------------- main


def main():
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    preview = Path(argv[argv.index('--preview') + 1]).resolve() if '--preview' in argv else None
    nodes = model()
    colours = bake(nodes)
    size = write_glb(OUTPUT, nodes, colours)
    counts = {n.name: len(n.t) for n in nodes}
    triangles = sum(counts.values())
    print(f'{OUTPUT.name}: {size / 1024:.0f} KB, {triangles} triangles')
    groups = {}
    for name, n in counts.items():
        groups.setdefault(name.split('_')[0], []).append(n)
    print('  by part: ' + ', '.join(f'{k} {sum(v)} ({"+".join(map(str, v))})' for k, v in groups.items()))
    limits(nodes)
    for (a, b), steps in touching(nodes).items():
        print(f'  cross: {a} and {b} at ' + ', '.join(f'{s:.1f}({n})' for s, n in steps))
    if preview:
        render_previews(preview, nodes, colours)
    over = []
    if triangles > MAX_TRIANGLES:
        over.append(f'{triangles} triangles (at most {MAX_TRIANGLES})')
    if size > MAX_BYTES:
        over.append(f'{size} bytes (at most {MAX_BYTES})')
    if over:
        print('FAIL over budget:', ', '.join(over))
        sys.exit(1)


if __name__ == '__main__':
    main()
