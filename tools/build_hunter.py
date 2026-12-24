"""Models the Hunter after docs/concepts/hunter-*.webp and writes public/models/hunter.glb.

Developer tool only (needs Blender 5.2). Run from the repo root:

    blender --background --factory-startup --python tools/build_hunter.py -- [--preview DIR]

The file holds one node per moving part, all in the game's axes (front = -Z), origin on the floor under the Hunter:

    core                the drum: iris rings, lens, arm sockets, the flank linkages and armoured back
    blade_0 .. blade_7  clockwise from the top right as seen from the front; origin at the hinge, geometry closed
    shutter_0, _1       the upper and lower halves of the closed face's middle, inboard of the front blades' edges
    fin_0 .. fin_3      the flank plates between a front and a rear blade, clockwise from the top right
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

Closed, the front is one skin, laid out from the front and cut along the front blades' edges between the blades and the
shutters, so that no seam shows. The flank plates carry the outline and its layered tips. Open, the shutters are inside
the drum and the flank plates lie behind the front blades.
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

# The flank plates turn about their own hinge, fitted so that open they lie just behind the front blade beside them.
FIN = Turn((0.86633, 2.13584, -1.66298), (0.2105, 0.04683, 0.09331))

# name -> (shape, mirrored left/right, mirrored up/down), clockwise from the top right.
BLADES = [(REAR, 1, 1), (FRONT, 1, 1), (FRONT, 1, -1), (REAR, 1, -1), (REAR, -1, -1), (FRONT, -1, -1),
          (FRONT, -1, 1), (REAR, -1, 1)]

# The shutters turn half round about a level line inside the drum, which carries them back into it: the upper one up
# and over, the lower one down and under, each to its own depth.
SHUTTERS = (Turn((-math.radians(177.0), 0, 0), (0, 0.045, 0.045)), Turn((math.radians(177.0), 0, 0), (0, -0.045, 0.060)))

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
    band = 0.02 if blade.front else 0.045  # the red band's share of the blade's width
    columns = [0, 1, 2, 3]
    # The band starts to a point at the knee, so that no step of red stands out there.
    mids = [[blade.mid(r, v) for v in (0.0, band * lerp(0.2, 1.0, smooth(blade.knee, blade.knee + 0.06, r)), 0.5, 1.0)]
            for r in stations]
    outer, inner = [], []
    for r, row in zip(stations, mids):
        o, i = [], []
        for v, p in zip((0.0, band, 0.5, 1.0), row):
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
            # The front blades' outer side is wholly under their skin of plates, so only the rear pair needs one.
            if not blade.front:
                g.pose = 'closed'
                quad = [outer[k][c], outer[k + 1][c], outer[k + 1][c + 1], outer[k][c + 1]]
                # Open, the rear blades twist so that part of the outer side is what the front sees.
                g.quad(*[g.v(p, n) for p, n in quad], GLOW if glowing(k, c) else PLATE)

    def wall(a, b, mat, toward):
        g.face([outer[a[0]][a[1]][0], outer[b[0]][b[1]][0], inner[b[0]][b[1]][0], inner[a[0]][a[1]][0]], mat,
               outer[a[0]][a[1]][0] - outer[toward[0]][toward[1]][0])

    last = len(columns) - 1
    g.pose = 'closed'
    for k in range(len(stations) - 1):
        wall((k, 0), (k + 1, 0), GLOW if glowing(k, 0) else EDGE, (k, 2))
        wall((k, last), (k + 1, last), EDGE, (k, last - 1))
    for c in range(last):
        wall((0, c), (0, c + 1), EDGE, (1, c))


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


# ------------------------------------------------------------------------------------------------------- the closed face
#
# Seen closed from the front the Hunter is one smooth skin: two long plates either side of a thin red line, a slim vent
# slot beyond each, and a second plate out to the front blades' back edge. Where the front blades' edges leave the middle
# line, lower down, the skin is carried by the shutters instead. It is cut along those edges, with the same points on both
# sides, so that no seam shows.

SLIT = 0.0030  # half width of the red line
SLIT_TOP, SLIT_FOOT = 0.0128, 0.0020
TIP = 0.575  # where the face ends, above and below the core
# Half width of the central plates, and the outer edge of the vent slots, against height from the core.
CENTRE = [(0.0, 0.056), (0.115, 0.058), (0.150, 0.077), (0.168, 0.090), (0.190, 0.088), (0.235, 0.073), (0.30, 0.058),
          (0.36, 0.047), (0.43, 0.036), (0.49, 0.026), (0.535, 0.015), (0.575, 0.002)]
VENT_OUT = [(0.0, 0.097), (0.060, 0.096), (0.115, 0.089), (0.150, 0.083)]
SHOULDER = 0.168  # above it the slot is only a groove between the plates
FACE_ROWS = [0.0, 0.055, 0.115, 0.150, 0.168, 0.195, 0.360, 0.430, 0.490, 0.535, TIP]


def lower_edge():
    """Height -> x of the closed front blade's edge below the slit (below that edge the shutters show)."""
    rows = [FRONT.mid(r, 0.0) for r in np.linspace(FRONT.root, FRONT.knee, 14)]
    ys, xs = [p.y for p in rows], [p.x for p in rows]
    xs[-1] = 0.0
    return lambda y: float(np.interp(y, ys, xs, right=0.0)), rows[-1].y


def face_layout():
    """(rows, seam, edge): heights to cut the face at, where shutter meets blade, and the blades' back edge."""
    lead, peak = lower_edge()
    back = [FRONT.mid(r, 1.0) for r in np.linspace(FRONT.root, FRONT.tip, 24)]
    ys, xs = [p.y for p in back], [p.x for p in back]
    edge = lambda y: float(np.interp(y, ys, xs))
    # No wider, anywhere, than can hide behind the drum once folded. (Its pointed top ends up behind the tail.)
    seam = lambda y: 0.0 if y >= peak - 1e-6 else min(0.156 if y < 0.01 else 0.150 if y < 0.15 else 0.143, lead(y))
    return sorted(FACE_ROWS + [peak]), seam, edge, peak


def slit_half(y):
    return SLIT * max(0.15, min(1.0, (TIP - y) / 0.035))


def on_face(x, y, h):
    """(point, normal) `h` proud of the bud, seen at (x, y) from the front."""
    p = from_front(x, y)
    n = shell_normal(p)
    return p + n * h, n


def face_columns(y, edge):
    """Across the face at one height: (x, how proud) from the slit to the blades' back edge."""
    c = along(CENTRE, y)
    d = along(VENT_OUT, y) if y < SHOULDER - 1e-6 else c + 0.004
    e = edge(y)
    cols = [(slit_half(y), 0.0100), (c - 0.004, 0.0100), (c, 0.0072), (c + 0.0015, 0.0045), (d - 0.0015, 0.0045),
            (d, 0.0090), (lerp(d, e, 0.5), 0.0090), (e, 0.0085)]
    out, x0 = [], 0.0
    for x, h in cols:
        x0 = max(x0, min(x, max(e, slit_half(y))))
        out.append((x0, h))
    return out


# What each strip of the face is made of, and how much of its baked light it keeps.
FACE_PARTS = [(PLATE, False), (EDGE, False), (PLATE, WALL), (PLATE, True), (EDGE, False), (PLATE, False),
              (PLATE, False)]
FACE_SLOPES = (1, 2, 4)  # strips that are chamfers, shaded flat


def skin(g, rows, side, seam, edge):
    """The part of the face's right half on one side of the seam: +1 the blade's (outboard), -1 the shutter's."""
    for y0, y1 in zip(rows, rows[1:]):
        c0, c1 = face_columns(y0, edge), face_columns(y1, edge)
        s = {y0: seam(y0), y1: seam(y1)}
        for k, (mat, dark) in enumerate(FACE_PARTS):
            quad = [(*c0[k], y0), (*c0[k + 1], y0), (*c1[k + 1], y1), (*c1[k], y1)]
            poly = []
            for i, a in enumerate(quad):
                b = quad[(i + 1) % 4]
                va, vb = (a[0] - s[a[2]]) * side, (b[0] - s[b[2]]) * side
                if va >= 0:
                    poly.append(a)
                if (va > 0 and vb < 0) or (va < 0 and vb > 0):
                    t = va / (va - vb)
                    poly.append(tuple(lerp(a[c], b[c], t) for c in range(3)))
            # Drop repeated corners, and whatever has no area left.
            poly = [q for i, q in enumerate(poly) if math.hypot(q[0] - poly[i - 1][0], q[2] - poly[i - 1][2]) > 2e-4]
            area = sum(a[0] * b[2] - b[0] * a[2] for a, b in zip(poly, poly[1:] + poly[:1]))
            if len(poly) < 3 or abs(area) < 4e-6:
                continue
            pts = [on_face(x, y, h) for x, h, y in poly]
            if k in FACE_SLOPES:
                g.face([p for p, _ in pts], mat, sum((n for _, n in pts), Vector()), dark=dark)
            else:
                ids = [g.v(p, n, dark) for p, n in pts]
                for i in range(1, len(ids) - 1):
                    g.tri(ids[0], ids[i], ids[i + 1], mat)


def slit(g, rows, inner=True):
    """The right half of the red line: a low ridge along the middle, one width from tip to tip."""
    for y0, y1 in zip(rows, rows[1:]):
        w0, w1 = slit_half(y0), slit_half(y1)
        top = [on_face(0, y0, SLIT_TOP), on_face(w0, y0, SLIT_TOP), on_face(w1, y1, SLIT_TOP), on_face(0, y1, SLIT_TOP)]
        g.quad(*[g.v(p, n) for p, n in top], GLOW)
        walls = [(w0, w1, 1)] + ([(0, 0, -1)] if inner else [])
        for a, b, out in walls:
            g.face([on_face(a, y0, SLIT_FOOT)[0], on_face(b, y1, SLIT_FOOT)[0], on_face(b, y1, SLIT_TOP)[0],
                    on_face(a, y0, SLIT_TOP)[0]], GLOW, V(out, 0, 0))


# Pointed plates laid over the second plate, upper right: rows of (height, inner edge x, outer edge x), and how proud.
# The lower one laps over the upper one's foot.
FACE_SHARDS = [
    ([(0.458, 0.058, 0.060), (0.400, 0.064, 0.090), (0.330, 0.079, 0.126), (0.265, 0.099, 0.158), (0.215, 0.126, 0.177),
      (0.188, 0.150, 0.153)], 0.0125),
    ([(0.268, 0.102, 0.105), (0.200, 0.113, 0.150), (0.120, 0.137, 0.184), (0.050, 0.160, 0.198), (0.010, 0.174, 0.190)],
     0.0142),
]


def shard(g, rows, top):
    """A thin pointed plate over the face, bevelled down to it along both edges, a little higher at its outer one."""
    at = lambda x, y, h: on_face(x, y, h)[0]
    for (y0, a0, b0), (y1, a1, b1) in zip(rows, rows[1:]):
        out = shell_normal(from_front((a0 + b0 + a1 + b1) / 4, (y0 + y1) / 2))
        quad = [on_face(a0, y0, top - 0.0015), on_face(b0, y0, top), on_face(b1, y1, top), on_face(a1, y1, top - 0.0015)]
        g.quad(*[g.v(p, n) for p, n in quad], PLATE)
        for x0, x1, h, side in ((a0, a1, top - 0.0015, -1), (b0, b1, top, 1)):
            g.face([at(x0 + side * 0.004, y0, 0.0086), at(x1 + side * 0.004, y1, 0.0086), at(x1, y1, h), at(x0, y0, h)],
                   EDGE if side < 0 else PLATE, out + V(side, 0, 0), dark=False if side < 0 else WALL)


def slats(g):
    """Slats across the lower part of a vent slot, so that it reads as a vent."""
    for y in (0.028, 0.064, 0.100):
        x0, x1 = along(CENTRE, y) + 0.002, along(VENT_OUT, y) - 0.002
        low = [on_face(x0, y - 0.004, 0.0045)[0], on_face(x1, y, 0.0045)[0]]
        high = [on_face(x0, y - 0.003, 0.0074)[0], on_face(x1, y + 0.001, 0.0074)[0]]
        back = [on_face(x0, y + 0.004, 0.0074)[0], on_face(x1, y + 0.008, 0.0074)[0]]
        out = shell_normal(from_front(x0, y))
        g.face([high[0], high[1], back[1], back[0]], STEEL, out, dark=SLAT)
        g.face([low[0], low[1], high[1], high[0]], PLATE, out + V(0, -1, 0))


def baffle(g, rows, off):
    """
    A dark sheet inside the bud, along the flank near its tip, so that one cannot look through between the two blades
    there: rows of (height, from angle, to angle).
    """
    for (y0, a0, b0), (y1, a1, b1) in zip(rows, rows[1:]):
        quad = [shell(y0, a0, off), shell(y0, b0, off), shell(y1, b1, off), shell(y1, a1, off)]
        g.face(quad, PLATE, shell_normal(shell((y0 + y1) / 2, (a0 + a1 + b0 + b1) / 4)), dark=WALL)


def outer_front(g):
    """The front blade seen closed: its share of the face, the slit above the shutters, a bolt on the shoulder."""
    g.pose = 'closed'
    rows, seam, edge, peak = face_layout()
    skin(g, rows, 1, seam, edge)
    slit(g, sorted([y for y in rows if y >= peak - 1e-6] + [0.556]))
    # Skirts, so that nothing can be looked into under the skin's two long edges.
    for y0, y1 in zip(rows, rows[1:]):
        for where, out, top in ((edge, 1, 0.0085), (seam, -1, None)):
            x0, x1 = where(y0), where(y1)
            if out < 0 and x0 < 0.004:
                continue
            h0 = top or float(np.interp(x0, *zip(*face_columns(y0, edge))))
            h1 = top or float(np.interp(x1, *zip(*face_columns(y1, edge))))
            g.face([on_face(x0, y0, 0.002)[0], on_face(x1, y1, 0.002)[0], on_face(x1, y1, h1)[0],
                    on_face(x0, y0, h0)[0]], EDGE, V(out, 0, 0))
    for shard_rows, top in FACE_SHARDS:
        shard(g, shard_rows, top)
    baffle(g, [(0.400, 62, 76), (0.465, 55, 82), (0.505, 48, 76), (0.540, 42, 62)], -0.018)


def sheet(g, rows, ridge=0.002, lip=0.008):
    """
    A broad pointed plate lying on the flank: rows of (height, angle of one long edge, of the other, proud), angles round
    the bud from the front. A ridge runs down it and its edges drop to a worn chamfer.
    """
    lines = []
    for y, a, b, off in rows:
        near = lambda phi: off(phi) if callable(off) else off
        mid, bevel = lerp(a, b, 0.4), min(2.4, (b - a) * 0.25)
        pts = [shell(y, a, near(a)), shell(y, a + bevel, near(a + bevel) + 0.0012),
               shell(y, mid, near(mid) + (ridge if b - a > 4 else 0)), shell(y, b, near(b))]
        lines.append(pts)
    for r0, r1 in zip(lines, lines[1:]):
        for c, mat in enumerate((EDGE, PLATE, PLATE)):
            quad = [r0[c], r0[c + 1], r1[c + 1], r1[c]]
            quad = [q for i, q in enumerate(quad) if (q - quad[i - 1]).length > 1e-4]
            if len(quad) < 3:
                continue
            if mat == PLATE:
                # Shaded smoothly, as the bud is curved: flat facets would show as a patchwork.
                ids = [g.v(q, shell_normal(q)) for q in quad]
                for i in range(1, len(ids) - 1):
                    g.tri(ids[0], ids[i], ids[i + 1], mat)
            else:
                out = sum((shell_normal(q) for q in quad), Vector())
                g.face(quad[:3], mat, out)
                if len(quad) == 4:
                    g.face([quad[0], quad[2], quad[3]], mat, out)
        for c, other in ((0, 2), (3, 2)):
            a, b = r0[c], r1[c]
            down = lambda q: q - shell_normal(q) * lip
            g.face([a, b, down(b), down(a)], EDGE, (a + b) / 2 - (r0[other] + r1[other]) / 2)


def outer_rear(g):
    """The rear blade seen closed: one broad plate over its flank and back, up to the bud's point, with a bolt."""
    g.pose = 'closed'
    sheet(g, [(0.110, 128, 143, -0.010), (0.200, 112, 152, -0.006), (0.300, 101, 148, -0.004), (0.400, 92, 137, 0.000),
              (0.490, 85, 116, 0.001), (0.540, 76, 105, 0.001), (0.566, 80, 96, 0.001)], ridge=0.003)
    p = shell(0.272, 126, 0.0)
    bolt(g, p, shell_normal(p))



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
    else:
        # The front blade's arm runs down into the bracket that stands on the drum.
        bar(g, at(0.197, 0.141, 0.012), at(near + 0.012, z_near - 0.004), 0.020, 0.012, STEEL, normal())
    # The clevis on the blade, bolted through.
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


def build_shutter():
    """The right half of a shutter: the face below the front blades' edges, and the slit down to the middle."""
    g = Part()
    g.pose = 'closed'
    rows, seam, edge, peak = face_layout()
    rows = [y for y in rows if y <= peak + 1e-6]
    skin(g, rows, -1, seam, edge)
    slit(g, rows, inner=False)
    slats(g)
    p, n = on_face(0.073, 0.174, 0.0100)
    bolt(g, p, n)
    return g


# The two plates of each flank, upper right: (height, angle of the front edge, of the back edge, how proud where they make
# the closed bud's outline). Each ends above in a long point that stands a little off the body: the two notches of the
# outline.
SHARD_HIGH = [(0.190, 72, 76, 0.004), (0.265, 61, 98, 0.0055), (0.330, 60, 106, 0.0070), (0.400, 67, 104, 0.0110),
              (0.476, 90, 90, 0.0180)]
SHARD_LOW = [(0.000, 56, 81, 0.004), (0.065, 57, 82, 0.0050), (0.130, 59, 94, 0.0075), (0.190, 63, 101, 0.0105),
             (0.245, 72, 102, 0.0140), (0.292, 90, 90, 0.0195)]
SHARD_INNER = 0.0118  # how proud their front edges stand: over the face's skin


def build_fin():
    """
    The flank plates, upper right: what closes the side of the bud between the front blade and the rear one. Open, they
    lie hidden behind the front blade.
    """
    g = Part()
    g.pose = 'closed'
    for rows in (SHARD_HIGH, SHARD_LOW):
        sheet(g, [(y, a, b, lambda phi, s=s: lerp(SHARD_INNER, s, smooth(70, 90, phi))) for y, a, b, s in rows])
    for y, phi in ((0.085, 66), (0.300, 70)):
        p = shell(y, phi, SHARD_INNER + 0.0012)
        bolt(g, p, shell_normal(p))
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
    kit.lathe(g, EDGE, [(0.184, 0.018), (0.175, 0.044)], 20, axis='z')
    kit.lathe(g, PLATE, [(0.175, 0.044), (0.161, 0.044), (0.156, 0.030), (0.0, 0.030)], 20, axis='z', smooth=35)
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
        bar(g, d * 0.140 + V(0, 0, 0.060), d * 0.204 + V(0, 0, 0.086), 0.040, 0.020, STEEL, inset=0.006, edge=EDGE)
        stud(g, d * 0.196 + V(0, 0, 0.101), (0, 0, 1), 0.012, 0.006)
    # The post that reaches forward from the drum's rim to the root of each front blade, open.
    a = math.radians(FRONT.angle)
    d, side = V(math.cos(a), math.sin(a), 0), V(math.sin(a), -math.cos(a), 0)
    for mx, my in ((1, 1), (1, -1), (-1, -1), (-1, 1)):
        flip = lambda v: V(v.x * mx, v.y * my, v.z)
        bar(g, flip(d * 0.176 + side * 0.012 + V(0, 0, 0.030)), flip(d * 0.188 + side * 0.012 + V(0, 0, 0.134)), 0.022,
            0.014, STEEL, flip(d), 0.005, EDGE)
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
    # A spine plate, deep enough that no line of sight runs from one side window out between the rear blades.
    keel = [V(0, -0.200, -0.088), V(0, -0.130, -0.167), V(0, 0, -0.177), V(0, 0.130, -0.167), V(0, 0.200, -0.088)]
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
    shutter = build_shutter()
    for i, (my, turn) in enumerate(zip((1, -1), SHUTTERS)):
        node = Node(f'shutter_{i}', turn.hinge, turn)
        node.add(shutter, 1, my)
        node.add(shutter, -1, my)
        nodes.append(node)
    fin = build_fin()
    for i, (mx, my) in enumerate(((1, 1), (1, -1), (-1, -1), (-1, 1))):
        turn = FIN.mirrored(mx, my)
        node = Node(f'fin_{i}', turn.hinge, turn)
        node.add(fin, mx, my)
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
                light[i] = red * node.dark.get(i, 1.0)  # what is recessed catches less of it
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
