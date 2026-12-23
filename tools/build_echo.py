"""Models the Echo's armoured suit after docs/concepts/echo-turnaround.webp and splices it into public/models/echo.glb.

Developer tool only (needs Blender 5.2). Run from the repo root:

    blender --background --factory-startup --python tools/build_echo.py -- [--preview DIR]

The file's skeleton, inverse bind matrices and clips are copied byte for byte; only the mesh is replaced, so the script
runs again on its own output and gives the same file. Exits non-zero when the suit is over budget.

The suit is authored in metres in the game's axes: x toward the character's left, y up, z the way the toes point.
Every body segment is a surface of rounded cross-sections, so each point on it has an address: an angle round it
(degrees, 0 = front, 90 = the outer side) and a distance along it. Plates, circuit lines and bolts are drawn in that
address space, then raised off the surface.

One mesh, one material. Vertex colour: R = part kind / 255, G = baked shading (255 = open), B = distance along a
circuit line from the chest device (0 elsewhere), A = 0 on the outer edge of a plate's chamfer and 255 elsewhere, so
the game can draw that edge bright.
"""

import json
import math
import struct
import sys
from pathlib import Path

import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree
from mathutils.geometry import delaunay_2d_cdt

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.dont_write_bytecode = True  # the import below would otherwise leave tools/__pycache__ behind
import build_lab_kit as kit  # noqa: E402  the hemisphere of rays and the preview lights

ROOT = Path(__file__).resolve().parent.parent
MODEL = ROOT / 'public' / 'models' / 'echo.glb'

# Metres per unit of the file: ECHO_SCALE in src/render/EchoModel.js.
SCALE = 1.75 / 4.8966

SUIT, ARMOUR, LINE, VISOR, LENS, TRIM = range(6)

MAX_TRIANGLES = 8600
MAX_BYTES = 700 * 1024

# Shading bake: rays per vertex, how far they look (m), how dark full occlusion gets.
AO_RAYS, AO_DISTANCE, AO_STRENGTH, AO_FLOOR = 40, 0.055, 0.8, 0.45

# A circuit line's far end (the ankles) sits about this far from the chest device.
LINE_REACH = 1.5


def V(*p):
    return Vector(p)


def smooth(a, b, x):
    """0 below a, 1 above b, eased between."""
    k = min(1.0, max(0.0, (x - a) / (b - a)))
    return k * k * (3 - 2 * k)


class Table:
    """A monotone cubic through rows of (v, value, value, ...): smooth, and it never overshoots a row."""

    def __init__(self, rows):
        self.x = [r[0] for r in rows]
        self.cols = [[r[i] for r in rows] for i in range(1, len(rows[0]))]
        self.slopes = [self._slopes(c) for c in self.cols]

    def _slopes(self, y):
        x, n = self.x, len(y)
        d = [(y[i + 1] - y[i]) / (x[i + 1] - x[i]) for i in range(n - 1)]
        m = [d[0]] + [0.0] * (n - 2) + [d[-1]]
        for i in range(1, n - 1):
            if d[i - 1] * d[i] > 0:
                w1, w2 = 2 * (x[i + 1] - x[i]) + (x[i] - x[i - 1]), (x[i + 1] - x[i]) + 2 * (x[i] - x[i - 1])
                m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i])
        return m

    def __call__(self, v):
        x = self.x
        v = min(x[-1], max(x[0], v))
        i = 0
        while i < len(x) - 2 and v > x[i + 1]:
            i += 1
        h = x[i + 1] - x[i]
        t = (v - x[i]) / h
        a, b = (1 + 2 * t) * (1 - t) ** 2, t * (1 - t) ** 2
        c, d = t * t * (3 - 2 * t), t * t * (t - 1)
        return [a * y[i] + b * h * m[i] + c * y[i + 1] + d * h * m[i + 1] for y, m in zip(self.cols, self.slopes)]


# ------------------------------------------------------------------------------------------------------------- surfaces


class Surface:
    """Rounded cross-sections along a segment. `section(v)` is (centre, outer, front, half width, front, back, power)."""

    def __init__(self, section):
        self.section = section

    def point(self, u, v):
        centre, outer, front, w, df, db, power = self.section(v)
        a = math.radians(u)
        s, c = math.sin(a), math.cos(a)
        depth = db + (df - db) * (c + 1) / 2
        x = w * math.copysign(abs(s) ** (2 / power), s)
        z = depth * math.copysign(abs(c) ** (2 / power), c)
        return centre + outer * x + front * z

    def normal(self, u, v):
        du = self.point(u + 0.7, v) - self.point(u - 0.7, v)
        dv = self.point(u, v + 0.003) - self.point(u, v - 0.003)
        n = du.cross(dv)
        out = self.point(u, v) - self.section(v)[0]
        if n.length < 1e-10:
            return out.normalized()
        n.normalize()
        return n if n.dot(out) >= 0 else -n

    def at(self, u, v, h=0.0):
        return self.point(u, v) + self.normal(u, v) * h

    def radius(self, v):
        """The mean radius there: how long a degree of the address is."""
        _, _, _, w, df, db, _ = self.section(v)
        return (w + (df + db) / 2) / 2


# ----------------------------------------------------------------------------------------------------------------- mesh


class Mesh:
    """Triangles with one normal, kind, weighting and line distance per vertex. Identical vertices are shared."""

    def __init__(self):
        self.p, self.n, self.kind, self.w, self.line, self.edge = [], [], [], [], [], []
        self.tris = []
        self.lookup = {}
        self.parts = {}
        self.part = 'other'

    def v(self, p, n, kind, weights, line=0.0, edge=False):
        n = n.normalized()
        key = (round(p.x, 5), round(p.y, 5), round(p.z, 5), round(n.x, 2), round(n.y, 2), round(n.z, 2), kind,
               round(line, 2), edge)
        i = self.lookup.get(key)
        if i is None:
            i = self.lookup[key] = len(self.p)
            self.p.append(p)
            self.n.append(n)
            self.kind.append(kind)
            self.w.append(weights)
            self.line.append(line)
            self.edge.append(edge)
        return i

    def tri(self, a, b, c):
        """Wound to face the way its vertex normals do. Degenerate ones are dropped."""
        if len({a, b, c}) < 3:
            return
        cross = (self.p[b] - self.p[a]).cross(self.p[c] - self.p[a])
        if cross.length < 1e-9:
            return
        if cross.dot(self.n[a] + self.n[b] + self.n[c]) < 0:
            b, c = c, b
        self.tris.append((a, b, c))
        self.parts[self.part] = self.parts.get(self.part, 0) + 1

    def quad(self, a, b, c, d):
        """Split along the shorter diagonal."""
        if (self.p[a] - self.p[c]).length <= (self.p[b] - self.p[d]).length:
            self.tri(a, b, c)
            self.tri(a, c, d)
        else:
            self.tri(a, b, d)
            self.tri(b, c, d)


# ------------------------------------------------------------------------------------------- shapes in the address space


def area(pts):
    return sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(pts, pts[1:] + pts[:1])) / 2


def subdivide(pts, step, closed=True):
    """Extra points so that no edge is longer than `step`."""
    out = []
    pairs = list(zip(pts, pts[1:] + pts[:1])) if closed else list(zip(pts, pts[1:]))
    for a, b in pairs:
        length = math.hypot(b[0] - a[0], b[1] - a[1])
        n = max(1, math.ceil(length / step - 0.15))
        out += [(a[0] + (b[0] - a[0]) * i / n, a[1] + (b[1] - a[1]) * i / n) for i in range(n)]
    if not closed:
        out.append(pts[-1])
    return out


def inset(pts, by):
    """A counter-clockwise outline moved `by` inward, point for point."""
    out = []
    for i, p in enumerate(pts):
        a, b = pts[i - 1], pts[(i + 1) % len(pts)]
        e1 = Vector((p[0] - a[0], p[1] - a[1])).normalized()
        e2 = Vector((b[0] - p[0], b[1] - p[1])).normalized()
        n1, n2 = Vector((-e1.y, e1.x)), Vector((-e2.y, e2.x))
        k = 1 + n1.dot(n2)
        offset = (n1 + n2) * (by / k) if k > 0.35 else (n1 + n2).normalized() * by * 1.6
        out.append((p[0] + offset.x, p[1] + offset.y))
    return out


def inside(p, poly):
    hit = False
    for a, b in zip(poly, poly[1:] + poly[:1]):
        if (a[1] > p[1]) != (b[1] > p[1]) and p[0] < a[0] + (p[1] - a[1]) / (b[1] - a[1]) * (b[0] - a[0]):
            hit = not hit
    return hit


def edge_distance(p, poly):
    best = 1e9
    for a, b in zip(poly, poly[1:] + poly[:1]):
        dx, dy = b[0] - a[0], b[1] - a[1]
        k = max(0.0, min(1.0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / max(1e-12, dx * dx + dy * dy)))
        best = min(best, math.hypot(p[0] - a[0] - dx * k, p[1] - a[1] - dy * k))
    return best


def grid_points(poly, step, clear):
    """A staggered grid of points inside `poly`, at least `clear` from its edge."""
    xs, ys = [p[0] for p in poly], [p[1] for p in poly]
    out = []
    row, y = 0, min(ys) + step * 0.5
    while y < max(ys):
        x = min(xs) + step * (0.25 if row % 2 else 0.75)
        while x < max(xs):
            if inside((x, y), poly) and edge_distance((x, y), poly) > clear:
                out.append((x, y))
            x += step
        y += step * 0.87
        row += 1
    return out


def triangulate(loops, extra, domain):
    """Constrained Delaunay triangles inside loop `domain`, keeping every loop's edges."""
    verts, edges, faces = [], [], []
    for k, loop in enumerate(loops):
        base = len(verts)
        verts += [Vector(p) for p in loop]
        edges += [(base + i, base + (i + 1) % len(loop)) for i in range(len(loop))]
        if k == domain:
            faces.append(list(range(base, base + len(loop))))
    verts += [Vector(p) for p in extra]
    out_v, _, out_f, _, _, _ = delaunay_2d_cdt(verts, edges, faces, 1, 1e-7)
    return [(p.x, p.y) for p in out_v], out_f


class Body:
    """The mesh being built, and the plates that hide parts of the undersuit."""

    def __init__(self):
        self.mesh = Mesh()
        self.covers = {}
        self.skin = []  # triangle ranges a circuit line can lie on
        self.lines = []

    def plate(self, surf, outline, height, weight, kind=ARMOUR, chamfer=0.007, base=-0.002, step=0.056, round_=1.3,
              lip=False, cover=True):
        """
        A plate standing `height` off the surface inside `outline` (address points), with one chamfer down to `base`.
        `weight(point)` gives the bone weights of the surface point under each vertex. The surface curves round the
        body and hardly along it, so it is cut `round_` times finer that way. `lip` adds a short wall under the
        chamfer, for shells that stand well clear.
        """
        mid = sum(v for _, v in outline) / len(outline)
        r = surf.radius(mid)
        wide = r * round_  # the metric of the triangulation: distances round the body count for more
        flat = [(math.radians(u) * wide, v) for u, v in outline]
        if area(flat) < 0:
            flat.reverse()
        outer = [(s / round_, v) for s, v in subdivide(flat, step)]
        inner = inset(outer, chamfer)
        stretched = [(s * round_, v) for s, v in inner]
        pts, faces = triangulate([stretched], grid_points(stretched, step * 1.15, step * 0.6), 0)
        pts = [(s / round_, v) for s, v in pts]

        def address(p):
            return math.degrees(p[0] / r), p[1]

        def vert(p, h, n=None, edge=False):
            u, v = address(p)
            normal = surf.normal(u, v)
            point = surf.point(u, v)
            return self.mesh.v(point + normal * h, normal if n is None else n, kind, weight(point), edge=edge)

        first = len(self.mesh.tris)
        top = [vert(p, height) for p in pts]
        for f in faces:
            self.mesh.tri(*(top[i] for i in f))
        rows = [[] for _ in range(3 if lip else 2)]
        for p, q in zip(inner, outer):
            u, v = address(q)
            n = surf.normal(u, v)
            out = surf.point(u, v) - surf.point(*address(p))
            out = (out - n * out.dot(n)).normalized()
            rows[0].append(vert(p, height))
            if lip:
                rows[1].append(vert(q, height - chamfer * 0.8, n + out * 1.1, edge=True))
                rows[2].append(vert(q, base, out + n * 0.1))
            else:
                rows[1].append(vert(q, base, out + n * 0.45, edge=True))
        for upper, lower in zip(rows, rows[1:]):
            for i in range(len(outer)):
                j = (i + 1) % len(outer)
                self.mesh.quad(upper[i], upper[j], lower[j], lower[i])
        self.skin.append((first, len(self.mesh.tris)))
        if cover:
            self.covers.setdefault(surf, []).append((wide, stretched, weight))

    def loft(self, surf, us, vs, weight, kind=SUIT, ribs=(), close=(False, False), dome=0.012):
        """The undersuit: a grid over the surface, less whatever a plate hides for good."""
        first = len(self.mesh.tris)
        grid = []
        for row, v in enumerate(vs):
            ring = []
            for u in us:
                point = surf.point(u, v)
                n = surf.normal(u, v)
                h = 0.0022 if row in ribs else 0.0
                ring.append(self.mesh.v(point + n * h, n, kind, weight(point)))
            grid.append(ring)
        hidden = {}

        def covered(j, i):
            if (j, i) not in hidden:
                hidden[(j, i)] = self.is_covered(surf, us[i], vs[j], weight)
            return hidden[(j, i)]

        n = len(us)
        for j in range(len(vs) - 1):
            for i in range(n):
                k = (i + 1) % n
                corners = ((j, i), (j, k), (j + 1, k), (j + 1, i))
                if all(covered(*c) for c in corners):
                    continue
                self.mesh.quad(*(grid[a][b] for a, b in corners))
        for ring, v, shut, step in ((grid[0], vs[0], close[0], -1), (grid[-1], vs[-1], close[1], 1)):
            if not shut:
                continue
            centre, *_ = surf.section(v)
            axis = (surf.section(v + step * 0.001)[0] - centre).normalized()
            tip = self.mesh.v(centre + axis * dome, axis, kind, weight(centre))
            for i in range(n):
                self.mesh.tri(ring[i], ring[(i + 1) % n], tip)
        self.skin.append((first, len(self.mesh.tris)))

    def dome(self, surf, edge, tip, rings, height, weight, kind=ARMOUR, chamfer=0.008, base=-0.009):
        """
        A shell closed at `tip` (distance along `surf`) and open at `edge`, one (u, v) for each column round it. It
        passes through the full `rings`, then three more part of the way to the edge, and ends in a chamfer and a wall
        down to `base`.
        """
        mesh = self.mesh

        def vert(u, v, h, n=None, edge=False):
            normal = surf.normal(u, v)
            point = surf.point(u, v)
            return mesh.v(point + normal * h, normal if n is None else n, kind, weight(point), edge=edge)

        first = len(mesh.tris)
        last = rings[-1]
        inner = [(u, v - chamfer) for u, v in edge]
        rows = [[vert(u, r, height) for u, _ in edge] for r in rings]
        rows += [[vert(u, last + (v - last) * f, height) for u, v in inner] for f in (1 / 3, 2 / 3, 1.0)]
        centre = surf.section(tip)[0]
        outward = (centre - surf.section(rings[0])[0]).normalized()
        point = centre + outward * height
        apex = mesh.v(point, outward, kind, weight(centre))
        lip, wall = [], []
        for u, v in edge:
            n = surf.normal(u, v)
            out = surf.point(u, v) - surf.point(u, v - chamfer)
            out = (out - n * out.dot(n)).normalized()
            lip.append(vert(u, v, height - chamfer * 0.8, n + out * 1.1, edge=True))
            wall.append(vert(u, v, base, out + n * 0.1))
        rows += [lip, wall]
        count = len(edge)
        for i in range(count):
            mesh.tri(apex, rows[0][i], rows[0][(i + 1) % count])
        for upper, lower in zip(rows, rows[1:]):
            for i in range(count):
                j = (i + 1) % count
                mesh.quad(upper[i], upper[j], lower[j], lower[i])
        self.skin.append((first, len(mesh.tris)))

    def is_covered(self, surf, u, v, weight):
        """Is this point well inside a plate that moves exactly as it does?"""
        point = surf.point(u, v)
        mine = weight(point)
        for r, poly, plate_weight in self.covers.get(surf, ()):
            for turn in (0, 360, -360):
                p = (math.radians(u + turn) * r, v)
                if inside(p, poly) and edge_distance(p, poly) > 0.006:
                    theirs = plate_weight(point)
                    if all(abs(mine.get(k, 0) - theirs.get(k, 0)) < 0.08 for k in set(mine) | set(theirs)):
                        return True
        return False

    def line(self, surf, path, height, weight, start, width=0.0072, ridge=0.0032, kind=LINE, step=0.031):
        """
        A ridge along `path` (address points), kinks and all, about `height` off the surface. `start` is the distance
        from the chest device to its first point; the line distance runs on from there. Drawn by draw_lines().
        """
        self.lines.append((surf, path, height, weight, start, width, ridge, kind, step, self.mesh.part))

    def draw_lines(self):
        """Every line, laid onto the facets that are really under it so it neither sinks nor floats."""
        tris = [t for a, b in self.skin for t in self.mesh.tris[a:b]]
        under = BVHTree.FromPolygons(list(self.mesh.p), tris, all_triangles=True)
        for surf, path, height, weight, start, width, ridge, kind, step, part in self.lines:
            self.mesh.part = part
            r = surf.radius(sum(v for _, v in path) / len(path))
            pts = subdivide([(math.radians(u) * r, v) for u, v in path], step, closed=False)
            travelled = 0.0
            sections = []
            for i, p in enumerate(pts):
                dirs = []
                if i:
                    dirs.append(Vector((p[0] - pts[i - 1][0], p[1] - pts[i - 1][1])).normalized())
                    travelled += math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1])
                if i + 1 < len(pts):
                    dirs.append(Vector((pts[i + 1][0] - p[0], pts[i + 1][1] - p[1])).normalized())
                t = sum(dirs, Vector((0, 0))).normalized()
                across = Vector((-t.y, t.x)) * (width / 2 / max(0.6, t.dot(dirs[0])))
                value = min(1.0, (start + travelled) / LINE_REACH) if kind == LINE else 0.0
                here = []
                for k, lift in ((-1, -0.0006), (0, ridge), (1, -0.0006)):
                    s, v = p[0] + across.x * k, p[1] + across.y * k
                    u = math.degrees(s / r)
                    n = surf.normal(u, v)
                    point = surf.point(u, v)
                    hit = under.ray_cast(point + n * (height + 0.012), -n, 0.03)[0]
                    found = (hit - point).dot(n) if hit is not None else height
                    h = found if abs(found - height) < 0.008 else height
                    side = point - surf.point(math.degrees(p[0] / r), p[1])
                    normal = n if k == 0 else n + side.normalized() * 0.8
                    here.append(self.mesh.v(point + n * (h + lift), normal, kind, weight(point), value))
                sections.append(here)
            for a, b in zip(sections, sections[1:]):
                self.mesh.quad(a[0], a[1], b[1], b[0])
                self.mesh.quad(a[1], a[2], b[2], b[1])
            self.mesh.tri(*sections[0])
            self.mesh.tri(*sections[-1])

    def bolt(self, surf, u, v, height, weight, r=0.0085, sides=6):
        """A small brass screw head."""
        n = surf.normal(u, v)
        at = surf.point(u, v) + n * height
        side = n.orthogonal().normalized()
        other = n.cross(side)
        weights = weight(surf.point(u, v))
        ring = []
        for i in range(sides):
            a = i * 2 * math.pi / sides
            out = side * math.cos(a) + other * math.sin(a)
            ring.append(self.mesh.v(at + out * r - n * 0.001, n + out, TRIM, weights))
        tip = self.mesh.v(at + n * r * 0.55, n, TRIM, weights)
        for i in range(sides):
            self.mesh.tri(ring[i], ring[(i + 1) % sides], tip)

    def turned(self, centre, axis, profile, sides, weights):
        """A round fitting: `profile` is (radius, height along axis, kind of the band up to the next point)."""
        axis = axis.normalized()
        side = axis.orthogonal().normalized()
        other = axis.cross(side)
        normals = []
        for i, (r, h, _) in enumerate(profile):
            a, b = profile[max(i - 1, 0)], profile[min(i + 1, len(profile) - 1)]
            dr, dh = b[0] - a[0], b[1] - a[1]
            normals.append(Vector((dh, -dr)).normalized())
        for i, ((r0, h0, kind), (r1, h1, _)) in enumerate(zip(profile, profile[1:])):
            rings = []
            for r, h, n in ((r0, h0, normals[i]), (r1, h1, normals[i + 1])):
                ring = []
                for k in range(sides):
                    a = k * 2 * math.pi / sides
                    out = side * math.cos(a) + other * math.sin(a)
                    ring.append(self.mesh.v(centre + out * r + axis * h, out * n.x + axis * n.y, kind, weights))
                rings.append(ring)
            for k in range(sides):
                j = (k + 1) % sides
                self.mesh.quad(rings[0][k], rings[0][j], rings[1][j], rings[1][k])

    def regions(self, surf, r, domain, areas, height, kind, weight, grid, step=0.03):
        """
        One skin over `domain` cut into areas that share their edges: `areas` are (name, address outline), the first
        match wins, anything else is 'suit'. Each name has its own height and kind; a step gets a wall. Returns the
        bottom and top edges of the domain as (u, v, name) points in order round them, for caps to meet.
        """
        flat = [[(math.radians(u) * r, v) for u, v in poly] for _, poly in areas]
        edge = [(math.radians(u) * r, v) for u, v in domain]
        loops = [subdivide(edge, step)] + [subdivide(p, step * 0.8) for p in flat]
        columns, rows_ = grid
        extra = [p for p in ((math.radians(u) * r, v) for u in columns for v in rows_)
                 if all(edge_distance(p, loop) > step * 0.3 for loop in loops)]
        pts, faces = triangulate(loops, extra, 0)
        first = len(self.mesh.tris)

        def vert(i, name, normal=None):
            u, v = math.degrees(pts[i][0] / r), pts[i][1]
            n = surf.normal(u, v)
            point = surf.point(u, v)
            return self.mesh.v(point + n * height[name], n if normal is None else normal, kind[name], weight(point))

        owner = {}
        rims = [{}, {}]
        ends = (min(v for _, v in domain), max(v for _, v in domain))
        for f in faces:
            mid = (sum(pts[i][0] for i in f) / 3, sum(pts[i][1] for i in f) / 3)
            name = next((nm for (nm, _), poly in zip(areas, flat) if inside(mid, poly)), 'suit')
            self.mesh.tri(*(vert(i, name) for i in f))
            for i in f:
                for rim, end in zip(rims, ends):
                    if abs(pts[i][1] - end) < 1e-5:
                        rim[i] = name
            for k in range(3):
                a, b = f[k], f[(k + 1) % 3]
                owner.setdefault((min(a, b), max(a, b)), []).append((name, f[(k + 2) % 3]))
        for (a, b), sides in owner.items():
            if len(sides) != 2 or height[sides[0][0]] == height[sides[1][0]]:
                continue
            high, low = sorted(sides, key=lambda s: -height[s[0]])
            # The wall faces the lower side.
            mid = (surf.point(math.degrees(pts[a][0] / r), pts[a][1])
                   + surf.point(math.degrees(pts[b][0] / r), pts[b][1])) / 2
            toward = surf.point(math.degrees(pts[low[1]][0] / r), pts[low[1]][1]) - mid
            n = surf.normal(math.degrees(pts[a][0] / r), pts[a][1])
            run = surf.point(math.degrees(pts[b][0] / r), pts[b][1]) - surf.point(math.degrees(pts[a][0] / r), pts[a][1])
            run = (run - n * run.dot(n)).normalized()
            out = (toward - n * toward.dot(n) - run * toward.dot(run)).normalized() + n * 0.4
            h, l = high[0], low[0]

            def side_vert(i, name):
                u, v = math.degrees(pts[i][0] / r), pts[i][1]
                point = surf.point(u, v)
                return self.mesh.v(point + surf.normal(u, v) * height[name], out, kind[h], weight(point))

            self.mesh.quad(side_vert(a, h), side_vert(b, h), side_vert(b, l), side_vert(a, l))
        self.skin.append((first, len(self.mesh.tris)))
        return [sorted((math.degrees(pts[i][0] / r), pts[i][1], name) for i, name in rim.items()) for rim in rims]


# ------------------------------------------------------------------------------------------------------------------ rig


class Rig:
    """The file's skeleton: joint places in the bind pose, and its clips for the previews."""

    def __init__(self, gltf, blob):
        self.gltf, self.blob = gltf, blob
        nodes = gltf['nodes']
        self.parent = {c: i for i, n in enumerate(nodes) for c in n.get('children', [])}
        skin = gltf['skins'][0]
        self.joints = skin['joints']
        self.names = [nodes[i]['name'] for i in self.joints]
        self.index = {name: i for i, name in enumerate(self.names)}
        self.inverse = [m.reshape(4, 4).T for m in self.read(skin['inverseBindMatrices'])]
        self.bind = {name: V(*(np.linalg.inv(m)[:3, 3] * SCALE)) for name, m in zip(self.names, self.inverse)}

    def read(self, accessor):
        a = self.gltf['accessors'][accessor]
        if a['componentType'] != 5126:
            raise ValueError('only float accessors are read')
        width = {'SCALAR': 1, 'VEC3': 3, 'VEC4': 4, 'MAT4': 16}[a['type']]
        view = self.gltf['bufferViews'][a['bufferView']]
        start = view.get('byteOffset', 0) + a.get('byteOffset', 0)
        return np.frombuffer(self.blob, '<f4', a['count'] * width, start).reshape(a['count'], width).astype(float)

    def pose(self, clip=None, time=0.0, turn=None):
        """
        Skinning matrices (bind space in file units -> posed) for a moment of a clip, or the bind pose. `turn` rotates
        a joint and everything under it about its own place: {name: (axis, radians)}.
        """
        nodes = self.gltf['nodes']
        local = [{'translation': n.get('translation', [0, 0, 0]), 'rotation': n.get('rotation', [0, 0, 0, 1]),
                  'scale': n.get('scale', [1, 1, 1])} for n in nodes]
        if clip:
            anim = next(a for a in self.gltf['animations'] if a['name'].lower().endswith('_' + clip))
            for channel in anim['channels']:
                sampler = anim['samplers'][channel['sampler']]
                times, values = self.read(sampler['input'])[:, 0], self.read(sampler['output'])
                i = int(np.clip(np.searchsorted(times, time, 'right') - 1, 0, len(times) - 1))
                j = min(i + 1, len(times) - 1)
                k = 0.0 if j == i or sampler.get('interpolation') == 'STEP' else (time - times[i]) / (times[j] - times[i])
                k = float(np.clip(k, 0, 1))
                a, b = values[i], values[j]
                if channel['target']['path'] == 'rotation' and np.dot(a, b) < 0:
                    b = -b
                value = a + (b - a) * k
                if channel['target']['path'] == 'rotation':
                    value = value / np.linalg.norm(value)
                local[channel['target']['node']][channel['target']['path']] = value
        world = {}

        def of(i):
            if i not in world:
                x, y, z, w = local[i]['rotation']
                m = np.identity(4)
                m[:3, :3] = [[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                             [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                             [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]]
                m[:3, :3] *= np.array(local[i]['scale'])
                m[:3, 3] = local[i]['translation']
                world[i] = of(self.parent[i]) @ m if i in self.parent else m
            return world[i]

        matrices = [of(j) @ inv for j, inv in zip(self.joints, self.inverse)]
        for name, (axis, angle) in (turn or {}).items():
            root = self.joints[self.index[name]]
            at = of(root)[:3, 3]
            c, s = math.cos(angle), math.sin(angle)
            ax = np.array(axis, float) / np.linalg.norm(axis)
            cross = np.array([[0, -ax[2], ax[1]], [ax[2], 0, -ax[0]], [-ax[1], ax[0], 0]])
            rot = np.identity(4)
            rot[:3, :3] = np.identity(3) * c + cross * s + np.outer(ax, ax) * (1 - c)
            rot[:3, 3] = at - rot[:3, :3] @ at
            for n, j in enumerate(self.joints):
                k = j
                while k != root and k in self.parent:
                    k = self.parent[k]
                if k == root:
                    matrices[n] = rot @ matrices[n]
        return matrices


# ---------------------------------------------------------------------------------------------------------------- shape

# The turnaround's front figure, in its own pixels: crown at row 13, sole at row 975, middle at column 334. The rig's
# legs are shorter than the drawing's, so rows are mapped between landmarks, not by one scale.
ROWS = Table([(13, 1.765), (148, 1.515), (175, 1.452), (237, 1.312), (300, 1.19), (355, 1.075), (400, 0.975),
              (425, 0.928), (505, 0.782), (540, 0.72), (640, 0.545), (668, 0.482), (700, 0.42), (890, 0.135), (975, 0.0)])
PIXEL = 0.00175  # metres per pixel across


def row(py):
    return ROWS(py)[0]


# y, half width, front, back, z of the middle, power of the section's roundness.
TORSO = Table([
    (0.765, 0.040, 0.040, 0.050, 0.008, 2.0), (0.795, 0.098, 0.062, 0.074, 0.008, 2.1),
    (0.825, 0.140, 0.076, 0.098, 0.004, 2.3), (0.865, 0.157, 0.083, 0.110, 0.000, 2.4),
    (0.920, 0.146, 0.083, 0.098, 0.004, 2.4), (0.980, 0.124, 0.078, 0.078, 0.008, 2.3),
    (1.040, 0.112, 0.074, 0.070, 0.008, 2.3), (1.100, 0.116, 0.078, 0.073, 0.006, 2.3),
    (1.180, 0.133, 0.092, 0.083, 0.004, 2.3), (1.240, 0.148, 0.104, 0.092, 0.002, 2.4),
    (1.300, 0.160, 0.108, 0.098, 0.000, 2.5), (1.355, 0.166, 0.100, 0.096, -0.006, 2.5),
    (1.400, 0.162, 0.087, 0.091, -0.016, 2.4), (1.432, 0.148, 0.074, 0.082, -0.024, 2.2),
    (1.458, 0.126, 0.063, 0.073, -0.030, 2.1), (1.482, 0.084, 0.052, 0.063, -0.037, 2.0)])

# y, half width, front, back.
HEAD = Table([
    (1.515, 0.022, 0.066, 0.004), (1.524, 0.043, 0.088, 0.010), (1.545, 0.060, 0.101, 0.034),
    (1.575, 0.075, 0.111, 0.076), (1.610, 0.085, 0.116, 0.106), (1.650, 0.088, 0.115, 0.114),
    (1.690, 0.086, 0.109, 0.114), (1.720, 0.078, 0.097, 0.105), (1.744, 0.064, 0.080, 0.088),
    (1.757, 0.049, 0.061, 0.068), (1.765, 0.030, 0.038, 0.043)])
HEAD_Z = -0.018

NECK = Table([(1.420, 0.084, 0.066, 0.076), (1.455, 0.076, 0.064, 0.072), (1.478, 0.062, 0.058, 0.064),
              (1.500, 0.054, 0.055, 0.058), (1.530, 0.052, 0.054, 0.055), (1.575, 0.053, 0.052, 0.053)])

# y, centre outward of the joint line, z, half width, front, back.
LEG = Table([
    (0.070, 0.000, -0.020, 0.028, 0.031, 0.031), (0.140, 0.000, -0.012, 0.028, 0.030, 0.031),
    (0.200, 0.000, 0.000, 0.033, 0.033, 0.038), (0.260, 0.001, 0.008, 0.043, 0.038, 0.056),
    (0.330, 0.002, 0.018, 0.054, 0.042, 0.070), (0.390, 0.002, 0.027, 0.052, 0.043, 0.063),
    (0.445, 0.000, 0.036, 0.044, 0.045, 0.048), (0.485, 0.000, 0.040, 0.045, 0.049, 0.047),
    (0.540, -0.001, 0.035, 0.052, 0.055, 0.056), (0.620, -0.005, 0.026, 0.065, 0.069, 0.070),
    (0.700, -0.009, 0.017, 0.076, 0.080, 0.084), (0.750, -0.011, 0.011, 0.078, 0.083, 0.092),
    (0.800, -0.018, 0.008, 0.071, 0.076, 0.086), (0.850, -0.030, 0.004, 0.050, 0.060, 0.066)])

# distance along from the shoulder joint, half thickness outward, half width front to back.
ARM = Table([
    (-0.090, 0.028, 0.030), (-0.068, 0.054, 0.058), (-0.038, 0.064, 0.067), (-0.010, 0.064, 0.067), (0.030, 0.061, 0.063),
    (0.090, 0.050, 0.053), (0.170, 0.046, 0.048), (0.235, 0.039, 0.041), (0.265, 0.038, 0.040),
    (0.315, 0.049, 0.051), (0.370, 0.047, 0.050), (0.460, 0.036, 0.040), (0.530, 0.028, 0.031),
    (0.575, 0.024, 0.030)])

# The stand-up collar, about the neck's axis, from the front opening round to the back:
# (degrees, foot height, foot radius, top height, top radius).
COLLAR = Table([(5, 1.412, 0.086, 1.422, 0.087), (13, 1.421, 0.085, 1.445, 0.084), (30, 1.440, 0.084, 1.476, 0.080), (45, 1.452, 0.083, 1.494, 0.077),
                (70, 1.462, 0.086, 1.508, 0.075), (100, 1.468, 0.086, 1.518, 0.074),
                (135, 1.468, 0.079, 1.526, 0.074), (180, 1.466, 0.074, 1.530, 0.073)])

# The shoulder pad's own surface: distance along, shift outward, half thickness, half width.
PAD = Table([
    (-0.108, 0.004, 0.008, 0.014), (-0.097, 0.004, 0.038, 0.042), (-0.078, 0.004, 0.060, 0.064),
    (-0.046, 0.004, 0.072, 0.076), (-0.008, 0.003, 0.074, 0.079), (0.036, 0.003, 0.070, 0.076),
    (0.080, 0.003, 0.061, 0.067), (0.115, 0.002, 0.052, 0.059)])

# The shoulder pad's free edge: (degrees round the arm from its upper side, distance along), all the way round.
PAD_EDGE = [(-90, -0.060), (-58, -0.050), (-34, -0.038), (-12, -0.018), (8, 0.022), (19, 0.043), (30, 0.061),
            (43, 0.073), (58, 0.081), (90, 0.086), (122, 0.081), (150, 0.061), (172, 0.022), (192, -0.018), (214, -0.038), (238, -0.050)]

# Along the foot: z, half width, underside, top.
BOOT = Table([
    (-0.088, 0.022, 0.028, 0.090), (-0.077, 0.042, 0.014, 0.118), (-0.053, 0.050, 0.012, 0.138),
    (-0.020, 0.052, 0.012, 0.148), (0.024, 0.051, 0.012, 0.130), (0.062, 0.053, 0.012, 0.108),
    (0.104, 0.055, 0.015, 0.094), (0.140, 0.053, 0.021, 0.088), (0.162, 0.048, 0.027, 0.083),
    (0.174, 0.040, 0.033, 0.076), (0.181, 0.025, 0.042, 0.065)])

# The ankle cuff: height, half width, front, back.
CUFF = Table([(0.070, 0.045, 0.050, 0.051), (0.112, 0.036, 0.038, 0.038), (0.145, 0.031, 0.033, 0.033),
              (0.180, 0.028, 0.030, 0.031)])

# The glove's palm, from the wrist: half thickness, half width, drop of the middle.
HAND = Table([
    (-0.025, 0.021, 0.027, 0.000), (0.005, 0.020, 0.031, 0.000), (0.040, 0.019, 0.043, 0.000),
    (0.078, 0.0165, 0.045, -0.001), (0.096, 0.0115, 0.042, -0.003)])

# Fingers from the knuckles: place across the hand (+ is the thumb side), length, radius.
FINGERS = ((0.0305, 0.078, 0.0112), (0.0100, 0.088, 0.0114), (-0.0107, 0.083, 0.0110), (-0.0305, 0.064, 0.0100))

# Head areas: azimuth and height. Mirrored about the front. The glass wraps back to the ears, half the helmet's depth.
VISOR_EDGE = [(0, 1.745), (18, 1.7445), (36, 1.742), (54, 1.737), (68, 1.729), (78, 1.718), (86, 1.704), (90.5, 1.687),
              (92, 1.664), (91.5, 1.646), (89, 1.628), (83, 1.608), (74, 1.590), (62, 1.572), (48, 1.557), (32, 1.544),
              (16, 1.537), (0, 1.535)]
# Under this the helmet shows the hood: chin, jaw line up past the ear, then round the back.
SHELL_EDGE = Table([(0, 1.5162), (26, 1.5178), (48, 1.530), (66, 1.552), (80, 1.578), (92, 1.607), (102, 1.640),
                    (116, 1.664), (138, 1.684), (160, 1.696), (180, 1.699)])
EAR_U = 98  # the ear discs sit on the back edge of the glass


def mirrored(half):
    """An outline drawn from the front middle round one side, closed up with its mirror image."""
    return half + [(-u, v) for u, v in reversed(half[1:-1])]


class Figure:
    def __init__(self, rig):
        self.rig = rig
        self.body = Body()
        self.torso = Surface(lambda y: self._column(TORSO(y), y))
        self.head = Surface(self._head_section)
        self.neck = Surface(self._neck_section)
        self.legs = {s: Surface(self._leg_section(s)) for s in 'LR'}
        self.arms = {s: Surface(self._arm_section(s)) for s in 'LR'}
        self.pads = {s: Surface(self._pad_section(s)) for s in 'LR'}
        self.boots = {s: Surface(self._boot_section(s)) for s in 'LR'}
        self.hands = {s: Surface(self._hand_section(s)) for s in 'LR'}

    # ---- sections

    def _column(self, row_, y):
        w, df, db, z, power = row_
        return V(0, y, z), V(1, 0, 0), V(0, 0, 1), w, df, db, power

    def _head_section(self, y):
        w, df, db = HEAD(y)
        return V(0, y, HEAD_Z), V(1, 0, 0), V(0, 0, 1), w, df, db, 2.1

    def _neck_section(self, y):
        w, df, db = NECK(y)
        return V(0, y, -0.034), V(1, 0, 0), V(0, 0, 1), w, df, db, 2.0

    def _joint_x(self, side, y):
        """Sideways place of the leg's joint line at a height, from this side's own joints."""
        b = self.rig.bind
        rows = [b[f'Foot.{side}'], b[f'LowerLeg.{side}'], b[f'UpperLeg.{side}']]
        return Table([(p.y, p.x) for p in rows])(y)[0]

    def _leg_section(self, side):
        sign = 1 if side == 'L' else -1

        def section(y):
            dx, z, w, df, db = LEG(y)
            centre = V(self._joint_x(side, y) + sign * dx, y, z)
            return centre, V(sign, 0, 0), V(0, 0, 1), w, df, db, 2.15

        return section

    def arm_axis(self, side, t):
        """A point of the arm's bone line, `t` from the shoulder joint."""
        b = self.rig.bind
        s, e, w = b[f'UpperArm.{side}'], b[f'LowerArm.{side}'], b[f'Palm.{side}']
        upper = (e - s).length
        if t <= upper:
            return s + (e - s) * (t / upper)
        return e + (w - e) * ((t - upper) / (w - e).length)

    def _arm_frame(self, side, t):
        along = (self.arm_axis(side, t + 0.02) - self.arm_axis(side, t - 0.02)).normalized()
        up = V(0, 1, 0)
        outer = (up - along * up.dot(along)).normalized()
        front = V(0, 0, 1)
        front = (front - along * front.dot(along) - outer * front.dot(outer)).normalized()
        return outer, front

    def _arm_section(self, side):
        def section(t):
            wo, wf = ARM(t)
            outer, front = self._arm_frame(side, t)
            return self.arm_axis(side, t), outer, front, wo, wf, wf, 2.05

        return section

    def _pad_section(self, side):
        def section(t):
            shift, wo, wf = PAD(t)
            outer, front = self._arm_frame(side, t)
            return self.arm_axis(side, t) + outer * shift, outer, front, wo, wf, wf, 2.3

        return section

    def _boot_section(self, side):
        sign = 1 if side == 'L' else -1

        def section(z):
            w, low, high = BOOT(z)
            centre = V(self.rig.bind[f'Foot.{side}'].x, (low + high) / 2, z)
            half = (high - low) / 2
            return centre, V(sign, 0, 0), V(0, 1, 0), w, half, half, 3.2

        return section

    def _hand_section(self, side):
        def section(t):
            thick, wide, drop = HAND(t)
            wrist, elbow = self.rig.bind[f'Palm.{side}'], self.rig.bind[f'LowerArm.{side}']
            along = (wrist - elbow).normalized()
            centre = wrist + along * t + V(0, drop, 0)
            return centre, V(0, 1, 0), V(0, 0, 1), thick, wide, wide, 2.5

        return section

    # ---- weights, from the surface point under a vertex

    def torso_weights(self, p):
        side = 'L' if p.x >= 0 else 'R'
        a = smooth(0.79, 0.91, p.y)
        b = smooth(1.00, 1.16, p.y)
        w = {'Hips': 1 - a, 'Abdomen': a * (1 - b), 'Torso': a * b}

        def give(bone, share):
            for k in w:
                w[k] *= 1 - share
            w[bone] = w.get(bone, 0) + share

        # The shoulder girdle follows the shoulder, the sides of the seat follow the thighs, the neck's foot the neck.
        give(f'Shoulder.{side}', 0.45 * smooth(0.09, 0.16, abs(p.x)) * smooth(1.31, 1.40, p.y))
        give(f'UpperLeg.{side}', 0.5 * smooth(0.89, 0.79, p.y) * smooth(0.03, 0.12, abs(p.x)))
        give('Neck', 0.45 * smooth(1.44, 1.485, p.y) * smooth(0.085, 0.03, abs(p.x)))
        return {k: v for k, v in w.items() if v > 1e-4}

    def leg_weights(self, side):
        def weights(p):
            y = p.y
            if y > 0.69:
                a = smooth(0.69, 0.855, y)
                return {f'UpperLeg.{side}': 1 - a, 'Hips': a}
            if y > 0.30:
                a = smooth(0.42, 0.55, y)
                return {f'LowerLeg.{side}': 1 - a, f'UpperLeg.{side}': a}
            # The feet hang from the root, not from the shins: the ankle gives and takes over a long stretch.
            a = smooth(0.075, 0.23, y)
            return {f'Foot.{side}': 1 - a, f'LowerLeg.{side}': a}

        return weights

    def arm_weights(self, side):
        b = self.rig.bind
        upper = (b[f'LowerArm.{side}'] - b[f'UpperArm.{side}']).length
        wrist = upper + (b[f'Palm.{side}'] - b[f'LowerArm.{side}']).length
        along = (b[f'LowerArm.{side}'] - b[f'UpperArm.{side}']).normalized()

        def weights(p):
            d = p - b[f'UpperArm.{side}']
            t = d.dot(along)
            if t < 0.12:
                return {f'UpperArm.{side}': 1.0}
            if t < 0.4:
                a = smooth(upper - 0.055, upper + 0.055, t)
                return {f'UpperArm.{side}': 1 - a, f'LowerArm.{side}': a}
            a = smooth(wrist - 0.035, wrist + 0.025, t)
            return {f'LowerArm.{side}': 1 - a, f'Palm.{side}': a}

        return weights

    def neck_weights(self, p):
        if p.y < 1.49:
            a = smooth(1.43, 1.49, p.y)
            return {'Torso': 1 - a, 'Neck': a}
        a = smooth(1.50, 1.565, p.y)
        return {'Neck': 1 - a, 'Head': a}

    def only(self, bone):
        return lambda p: {bone: 1.0}

    # ---- address helpers for the torso, from the drawing

    def on_torso(self, x, y, back=False):
        """The address of the torso point that shows at (x, y) from the front, or from behind."""
        w, _, _, _, power = TORSO(y)
        s = min(0.985, abs(x) / w) ** (power / 2)
        u = math.copysign(math.degrees(math.asin(s)), x)
        return (180 - u, y) if back else (u, y)

    def front(self, pixels, mirror=False):
        """Outline points read off the front figure; `mirror` flips to the other side of the body."""
        out = [self.on_torso((-1 if mirror else 1) * (px - 334) * PIXEL, row(py)) for px, py in pixels]
        return out

    def back(self, pixels, mirror=False):
        """The same from the figure seen from behind, where the left of the picture is the character's left."""
        return [self.on_torso((1 if mirror else -1) * (px - 1202) * PIXEL, row(py), back=True) for px, py in pixels]

    # ---- the parts

    def build(self):
        for name, part in (('torso', self.build_torso), ('collar', self.build_collar), ('head', self.build_head), ('arms', self.build_arms),
                           ('legs', self.build_legs), ('boots', self.build_boots), ('hands', self.build_hands)):
            self.body.mesh.part = name
            part()
        self.body.draw_lines()
        return self.body.mesh

    def build_torso(self):
        body, torso, w = self.body, self.torso, self.torso_weights

        def plate(outline, height, **kw):
            body.plate(torso, outline, height, w, **kw)

        def both(pixels, height, from_back=False, **kw):
            for mirror in (False, True):
                view = self.back if from_back else self.front
                plate(view(pixels, mirror), height, **kw)

        # Chest: the strips along the collar bones, two breast plates and the ribs under them.
        both([(265, 172), (288, 161), (298, 176), (276, 190)], 0.0065, chamfer=0.004)
        both([(273, 193), (297, 177), (321, 188), (333, 199), (333, 268), (318, 273), (300, 276), (284, 270),
              (270, 262), (260, 250), (256, 238), (257, 226), (265, 212)], 0.014, chamfer=0.006)
        both([(268, 267), (288, 279), (305, 278), (320, 275), (332.5, 273), (332.5, 293), (318, 295), (308, 301),
              (299, 310), (284, 301), (271, 288)], 0.0095, chamfer=0.005)
        # Abdomen, in two, and the groin plate.
        plate(self.front([(301, 306), (314, 296), (334, 294), (354, 296), (367, 306), (362, 330), (355, 358),
                          (344, 366), (334, 369), (324, 366), (313, 358), (306, 330)]), 0.012)
        plate(self.front([(307, 358), (320, 367), (334, 372), (348, 367), (361, 358), (366, 386), (349, 419),
                          (340, 421), (328, 421), (319, 419), (302, 386)]), 0.010, chamfer=0.005)
        plate(self.front([(316, 426), (334, 429), (352, 426), (364, 442), (349, 484), (341, 500), (334, 504),
                          (327, 500), (319, 484), (304, 442)]), 0.013)
        # Belt: from beside the groin plate up over the hips to the tail-bone plate.
        path = [(17, 0.918), (34, 0.950), (55, 0.973), (90, 0.984), (125, 0.976), (158, 0.958)]
        for sign in (1, -1):
            outline = [(sign * u, y + 0.019) for u, y in path] + [(sign * u, y - 0.019) for u, y in reversed(path)]
            plate(outline, 0.013, step=0.06, chamfer=0.006)
            body.bolt(torso, sign * 33, 0.947, 0.013, w)
        # Collar: a thin band round the neck's foot, dipping to a V in front.
        top = [(0, 1.416), (9, 1.431), (20, 1.455), (38, 1.466), (65, 1.467), (110, 1.466), (145, 1.468), (180, 1.470)]
        upper = [(-u, y) for u, y in reversed(top[1:])] + top
        plate(upper + [(u, y - 0.012) for u, y in reversed(upper)], 0.0065, chamfer=0.003, step=0.075, round_=1.0)
        # Shoulder-blade plates and the spine: a short neck piece and six hexagons.
        both([(1136, 175), (1158, 162), (1177, 162), (1184, 175), (1178, 191), (1145, 191)], 0.010, from_back=True,
             chamfer=0.005)
        for top_row, bottom_row, half, point in ((161, 174, 15, 0.0), (176, 215, 25, 1), (218, 257, 23.5, 1),
                                                 (260, 295, 21.5, 1), (298, 330, 19.5, 1), (333, 363, 17.5, 1),
                                                 (366, 390, 17.5, 1)):
            mid = (top_row + bottom_row) / 2
            corner = half * (1 - 0.3 * point)
            outline = [(1202 - corner, top_row), (1202 + corner, top_row), (1202 + half, mid),
                       (1202 + corner, bottom_row), (1202 - corner, bottom_row), (1202 - half, mid)]
            if not point:
                outline = [outline[0], outline[1], outline[3], outline[4]]
            fixed_weights = w(torso.point(180, row(mid)))
            body.plate(torso, self.back(outline), 0.0115, lambda p, fixed=fixed_weights: fixed, chamfer=0.005,
                       step=0.07)
        # Tail-bone plate, with its raised hexagon.
        body.plate(torso, self.back([(1186, 393), (1218, 393), (1233, 416), (1223, 444), (1209, 481), (1202, 488),
                                     (1195, 481), (1181, 444), (1171, 416)]), 0.012, self.only('Hips'))
        body.plate(torso, self.back([(1189, 400), (1215, 400), (1224, 420), (1213, 447), (1191, 447), (1180, 420)]),
                   0.018, self.only('Hips'), base=0.010, chamfer=0.006, step=0.07, cover=False)

        for mirror in (False, True):
            # Device to collar bone, over the breast plate.
            body.line(torso, self.front([(313, 225), (307, 210), (298, 202), (283, 199), (273, 192)], mirror), 0.0142,
                      w, 0.04)
            # Waist sides, broken by the belt.
            body.line(torso, self.front([(268, 297), (286, 317), (294, 350), (291, 388)], mirror), 0.0004, w, 0.19)
            body.line(torso, self.front([(276, 415), (268, 440), (256, 458), (251, 470)], mirror), 0.0004, w, 0.42)
            # Two down the back.
            body.line(torso, self.back([(1145, 196), (1167, 221), (1171, 262), (1149, 289), (1151, 306), (1159, 320),
                                        (1163, 355), (1160, 388)], mirror), 0.0004, w, 0.28)
            body.line(torso, self.back([(1151, 417), (1143, 448), (1131, 465), (1126, 476)], mirror), 0.0004, w, 0.62)
        # Down the breastbone.
        body.line(torso, [(0, row(262)), (0, row(294)), (0, row(347))], 0.0125, w, 0.05, width=0.0061)
        for mirror in (False, True):
            u, y = self.front([(279, 190)], mirror)[0]
            body.bolt(torso, u, y, 0.0085, w)

        # The chest device: a brass ring with a domed lens.
        y = row(237)
        axis = torso.normal(0, y)
        base = torso.point(0, y)
        body.turned(base, axis, [(0.050, 0.008, TRIM), (0.048, 0.024, TRIM), (0.040, 0.028, TRIM),
                                 (0.035, 0.019, TRIM)], 18, w(base))
        body.turned(base, axis, [(0.035, 0.019, LENS), (0.023, 0.028, LENS), (0.0, 0.033, LENS)], 18, w(base))

        # The undersuit, under all of it.
        us = [i * 360 / 18 - 180 for i in range(18)]
        ys = [0.765, 0.795, 0.825, 0.862, 0.90, 0.94, 0.985, 1.035, 1.085, 1.14, 1.19, 1.245, 1.30, 1.35, 1.392, 1.428,
              1.456, 1.482]
        body.loft(torso, us, ys, w, close=(True, True))

    def build_collar(self):
        """Two dark flaps with a cream top and front edge, open at the throat and highest at the back."""
        mesh = self.body.mesh
        half = [5, 13, 22, 33, 47, 66, 88, 112, 140, 180]
        columns = half + [360 - u for u in reversed(half[:-1])]

        def weights(y):
            a = 0.5 * smooth(1.44, 1.53, y)
            return {'Torso': 1 - a, 'Neck': a}

        def profile(degrees):
            """(radius, height, outward, up) round the flap's section, outer foot to inner foot."""
            y0, r0, y1, r1 = COLLAR(degrees if degrees <= 180 else 360 - degrees)
            mid_y, mid_r = (y0 + y1) / 2, (r0 + r1) / 2 + 0.0025
            lip_y = y1 - 0.008
            lip_r = r1 + (r0 - r1) * 0.008 / max(y1 - y0, 0.008)
            return [(r0, y0, 1.0, 0.1), (mid_r, mid_y, 1.0, 0.25), (lip_r, lip_y, 1.0, 0.3),
                    (lip_r + 0.0015, lip_y, 1.0, 0.0), (r1 + 0.0015, y1, 0.8, 0.5), (r1 - 0.0050, y1 + 0.0008, -0.2, 1.0),
                    (r1 - 0.0055, y1 - 0.0020, -1.0, 0.3), (r0 - 0.0110, y0, -1.0, 0.2)]

        def vert(degrees, k, kind):
            r, y, out, up = profile(degrees)[k]
            a = math.radians(degrees)
            radial = V(math.sin(a), 0, math.cos(a))
            at = radial * r + V(0, y, -0.034)
            return mesh.v(at, radial * out + V(0, up, 0), kind, weights(y))

        last = len(columns) - 2
        for c, (a, b) in enumerate(zip(columns, columns[1:])):
            edge = c in (0, last)  # the front edges are cream from foot to top
            for lower, upper, kind in ((0, 1, SUIT), (1, 2, SUIT), (3, 4, ARMOUR), (4, 5, ARMOUR), (6, 7, SUIT)):
                kind = ARMOUR if edge else kind
                mesh.quad(vert(a, lower, kind), vert(b, lower, kind), vert(b, upper, kind), vert(a, upper, kind))
        for degrees, sign in ((columns[0], -1), (columns[-1], 1)):
            a = math.radians(degrees)
            side = V(math.cos(a), 0, -math.sin(a)) * sign
            ring = []
            for r, y, _, _ in profile(degrees):
                at = V(math.sin(a), 0, math.cos(a)) * r + V(0, y, -0.034)
                ring.append(mesh.v(at, side, ARMOUR, weights(y)))
            # A ladder up the section: outer points on one side, inner points on the other.
            for i, j, k in ((0, 1, 7), (1, 6, 7), (1, 2, 6), (2, 5, 6), (2, 4, 5)):
                mesh.tri(ring[i], ring[j], ring[k])

    def build_head(self):
        body = self.body
        edge = [(u, SHELL_EDGE(u)[0]) for u in (*range(0, 180, 9), 180)]
        ring = [(-u, y) for u, y in reversed(edge[1:])] + edge
        shell = ring + [(180, 1.763), (-180, 1.763)]  # no further than the domain, or a flange is left standing
        curve = [1.694, 1.712, 1.728, 1.741, 1.752]  # finer up the back of the crown, where it curves hardest
        domain = [(-180, 1.515), (180, 1.515), *((180, y) for y in curve), (180, 1.763), (-180, 1.763),
                  *((-180, y) for y in reversed(curve))]
        grid = (list(range(-165, 180, 15)), [1.527, 1.548, 1.575, 1.608, 1.640, 1.668, 1.694, 1.716, 1.734, 1.748])
        heights = {'visor': 0.0022, 'shell': 0.0055, 'suit': 0.0}
        kinds = {'visor': VISOR, 'shell': ARMOUR, 'suit': SUIT}
        bottom, top = body.regions(self.head, 0.082, domain, [('visor', mirrored(VISOR_EDGE)), ('shell', shell)],
                                   heights, kinds, self.only('Head'), grid, step=0.024)
        # Close the crown and the underside of the chin.
        for rim, tip, z, up in ((top, 1.7735, HEAD_Z, 1), (bottom, 1.512, 0.0, -1)):
            around = [body.mesh.v(self.head.at(u, v, heights[name]), self.head.normal(u, v), kinds[name], {'Head': 1.0})
                      for u, v, name in rim]
            centre = body.mesh.v(V(0, tip, z), V(0, up, 0), kinds[rim[0][2]], {'Head': 1.0})
            if up > 0:  # the crown is domed, with a ring half way
                ring = []
                for i, (_, _, name) in zip(around, rim):
                    at = body.mesh.p[i].lerp(body.mesh.p[centre], 0.5)
                    at.y += (tip - body.mesh.p[i].y) * 0.22
                    ring.append(body.mesh.v(at, (body.mesh.n[i] + V(0, 1.2, 0)).normalized(), kinds[name], {'Head': 1.0}))
                for k in range(len(around)):
                    j = (k + 1) % len(around)
                    if around[k] != around[j]:
                        body.mesh.quad(around[k], around[j], ring[j], ring[k])
                around = ring
            for a, b in zip(around, around[1:] + around[:1]):
                if a != b:
                    body.mesh.tri(a, b, centre)
        # Ear discs.
        for sign in (1, -1):
            at = self.head.point(sign * EAR_U, 1.640)
            body.turned(at, V(sign, 0, 0), [(0.0280, -0.004, TRIM), (0.0265, 0.012, TRIM), (0.0170, 0.015, TRIM),
                                            (0.0120, 0.009, TRIM), (0.0, 0.012, TRIM)], 11,
                        {'Head': 1.0})
        # The neck, with shallow folds.
        us = [i * 360 / 12 - 180 for i in range(12)]
        ys = [1.425, 1.458, 1.478, 1.498, 1.518, 1.545, 1.575]
        body.loft(self.neck, us, ys, self.neck_weights, ribs=(2, 4))

    def build_arms(self):
        body = self.body
        for side in 'LR':
            arm, pad = self.arms[side], self.pads[side]
            w = self.arm_weights(side)
            upper, fore = self.only(f'UpperArm.{side}'), self.only(f'LowerArm.{side}')
            # Shoulder pad: one dome, closed at the neck end. That end swings into view when the arm moves, so it has
            # no rim and no hole; only the free lower edge, down the front, outside and back, has a lip.
            body.dome(pad, PAD_EDGE, -0.108, (-0.102, -0.095, -0.086, -0.072), 0.003, upper)
            body.line(pad, [(38, -0.082), (34, -0.038), (50, 0.012), (48, 0.068)], 0.003, upper, 0.17)
            body.line(pad, [(142, -0.082), (146, -0.038), (130, 0.012), (132, 0.068)], 0.003, upper, 0.3)
            body.bolt(pad, 4, -0.062, 0.003, upper)
            body.bolt(pad, 40, 0.060, 0.003, upper)
            # Upper-arm plate on the outer side, turned a little to the front.
            body.plate(arm, [(34, 0.108), (108, 0.108), (120, 0.122), (117, 0.195), (103, 0.212), (40, 0.212),
                             (27, 0.195), (24, 0.122)], 0.010, upper, chamfer=0.006, round_=1.9, step=0.065,
                       cover=False)
            body.bolt(arm, 48, 0.124, 0.010, upper)
            body.bolt(arm, 48, 0.194, 0.010, upper)
            # Forearm guard: pointed over the elbow, down to the wrist band.
            body.plate(arm, [(96, 0.250), (130, 0.270), (164, 0.306), (158, 0.362), (140, 0.440), (134, 0.519),
                             (90, 0.527), (40, 0.519), (24, 0.430), (16, 0.345), (42, 0.316), (68, 0.280)], 0.011, fore,
                       chamfer=0.007, step=0.058, round_=2.1)
            body.line(arm, [(52, 0.325), (50, 0.360), (68, 0.394), (68, 0.505)], 0.011, fore, 0.55)
            body.line(arm, [(138, 0.318), (128, 0.362), (114, 0.394), (113, 0.505)], 0.011, fore, 0.6)
            body.bolt(arm, 98, 0.276, 0.011, fore, r=0.010)
            # Wrist band.
            us = [i * 360 / 11 - 180 for i in range(11)]
            rings = []
            for t, h in ((0.519, -0.002), (0.525, 0.012), (0.551, 0.012), (0.557, -0.002)):
                rings.append([body.mesh.v(arm.at(u, t, h), arm.normal(u, t), ARMOUR, {f'LowerArm.{side}': 1.0})
                              for u in us])
            for a, b in zip(rings, rings[1:]):
                for i in range(len(us)):
                    j = (i + 1) % len(us)
                    body.mesh.quad(a[i], a[j], b[j], b[i])
            body.bolt(arm, 60, 0.538, 0.012, fore, r=0.009)
            body.bolt(arm, 120, 0.538, 0.012, fore, r=0.009)
            us = [i * 360 / 10 - 180 for i in range(10)]
            ts = [-0.088, -0.066, -0.036, -0.004, 0.028, 0.065, 0.11, 0.165, 0.215, 0.240, 0.265, 0.290, 0.320, 0.37, 0.43,
                  0.49, 0.535, 0.575]
            body.loft(arm, us, ts, w, ribs=(8, 10), close=(True, False))

    def build_legs(self):
        body = self.body
        for side in 'LR':
            leg = self.legs[side]
            w = self.leg_weights(side)
            thigh, shin = self.only(f'UpperLeg.{side}'), self.only(f'LowerLeg.{side}')
            # The long outer thigh plate.
            body.plate(leg, [(80, 0.854), (54, 0.840), (34, 0.818), (0, 0.792), (-20, 0.732), (-52, 0.668),
                             (-55, 0.570), (-64, 0.530), (-44, 0.530), (-30, 0.558), (14, 0.562), (36, 0.536),
                             (60, 0.530), (92, 0.538), (122, 0.558), (134, 0.625), (148, 0.705), (158, 0.768),
                             (148, 0.814), (114, 0.842)], 0.012, thigh, step=0.062, round_=1.6)
            body.line(leg, [(78, 0.842), (58, 0.815), (25, 0.776), (21, 0.674), (37, 0.642), (31, 0.548)], 0.012,
                      thigh, 0.55)
            body.line(leg, [(108, 0.832), (125, 0.790), (123, 0.722), (109, 0.694), (107, 0.562)], 0.012, thigh, 0.62)
            body.bolt(leg, 6, 0.757, 0.012, thigh, r=0.0115)
            body.bolt(leg, 70, 0.838, 0.012, thigh)
            body.bolt(leg, 45, 0.545, 0.012, thigh)
            # Knee cap, in two steps. It takes part of the thigh's turn, so it stays on the front of a bent knee.
            half = {f'UpperLeg.{side}': 0.35, f'LowerLeg.{side}': 0.65}
            cap = lambda p, share=half: share
            body.plate(leg, [(-24, 0.536), (24, 0.536), (44, 0.512), (68, 0.483), (46, 0.452), (25, 0.429),
                             (-25, 0.429), (-46, 0.452), (-68, 0.483), (-44, 0.512)], 0.012, cap, step=0.062,
                       round_=1.5, cover=False)
            body.plate(leg, [(-17, 0.523), (17, 0.523), (33, 0.483), (19, 0.442), (-19, 0.442), (-33, 0.483)], 0.022,
                       cap, base=0.010, chamfer=0.009, step=0.07, cover=False)
            body.bolt(leg, 43, 0.483, 0.012, cap, r=0.0070)
            body.bolt(leg, -43, 0.483, 0.012, cap, r=0.0070)
            # Shin guard, wrapping the calf all round but for a slot inside at the back and a notch behind the knee,
            # with a raised panel on the outer side.
            body.plate(leg, [(-92, 0.408), (-46, 0.424), (-22, 0.402), (22, 0.402), (46, 0.424), (96, 0.414),
                             (146, 0.402), (180, 0.368), (214, 0.404), (242, 0.388), (238, 0.300), (232, 0.215),
                             (226, 0.138), (180, 0.122), (100, 0.122), (55, 0.114), (30, 0.130), (-30, 0.130),
                             (-58, 0.116), (-84, 0.150), (-88, 0.225), (-106, 0.300), (-108, 0.374)], 0.012, shin,
                       step=0.056, round_=2.0)
            body.plate(leg, [(62, 0.392), (128, 0.378), (138, 0.325), (102, 0.245), (70, 0.292)], 0.018, shin,
                       base=0.010, chamfer=0.006, step=0.065, round_=1.8, cover=False)
            body.line(leg, [(48, 0.404), (37, 0.382), (30, 0.360), (31, 0.314), (47, 0.290), (44, 0.146)], 0.012,
                      shin, 1.0)
            body.line(leg, [(160, 0.362), (162, 0.312), (150, 0.286), (152, 0.146)], 0.012, shin, 1.04)
            body.bolt(leg, -8, 0.376, 0.012, shin, r=0.010)
            body.bolt(leg, 74, 0.138, 0.012, shin)
            body.bolt(leg, -60, 0.140, 0.012, shin)
            us = [i * 360 / 12 - 180 for i in range(12)]
            ys = [0.070, 0.12, 0.165, 0.21, 0.255, 0.31, 0.365, 0.41, 0.44, 0.465, 0.49, 0.518, 0.55, 0.60, 0.66, 0.705,
                  0.745, 0.79, 0.852]
            body.loft(leg, us, ys, w, ribs=(9, 11), close=(False, True))

    def build_boots(self):
        body = self.body
        for side in 'LR':
            sign = 1 if side == 'L' else -1
            boot = self.boots[side]
            foot = {f'Foot.{side}': 1.0}
            x = self.rig.bind[f'Foot.{side}'].x
            weight = self.only(f'Foot.{side}')
            us = [i * 360 / 10 for i in range(10)]
            zs = [-0.088, -0.077, -0.053, -0.020, 0.024, 0.062, 0.104, 0.140, 0.162, 0.174, 0.181]
            body.loft(boot, us, zs, weight, close=(True, True), dome=0.004)
            # The sole: the upper's footprint, a little proud of it, the toe lifted off the floor.
            half = [(-0.091, 0.022), (-0.079, 0.043), (-0.050, 0.052), (0.010, 0.053), (0.066, 0.055),
                    (0.112, 0.056), (0.152, 0.050), (0.175, 0.037), (0.184, 0.016)]
            outline = [(w, z) for z, w in half] + [(-w, z) for z, w in reversed(half)]
            flat = outline if area(outline) > 0 else outline[::-1]
            inner = inset(flat, 0.005)
            lift = lambda z: 0.012 * smooth(0.10, 0.185, z)
            rings = []
            for loop, y, tilt in ((inner, 0.000, -1.0), (flat, 0.006, -0.1), (flat, 0.020, 0.2), (inner, 0.025, 1.0)):
                ring = []
                for i, p in enumerate(loop):
                    a, b = flat[i - 1], flat[(i + 1) % len(flat)]
                    out = V(b[1] - a[1], 0, -(b[0] - a[0])).normalized()
                    ring.append(body.mesh.v(V(x + p[0], y + lift(p[1]), p[1]), out + V(0, tilt, 0), SUIT, foot))
                rings.append(ring)
            for a, b in zip(rings, rings[1:]):
                for i in range(len(flat)):
                    j = (i + 1) % len(flat)
                    body.mesh.quad(a[i], a[j], b[j], b[i])
            count = len(inner)
            for y, up, ring in ((0.000, -1, rings[0]), (0.025, 1, rings[-1])):
                # A ladder across the foot: the outline runs down one side and back up the other.
                ids = [body.mesh.v(V(x + p[0], y + lift(p[1]), p[1]), V(0, up, 0), SUIT, foot) for p in inner]
                for i in range(len(half) - 1):
                    j = i if area(outline) > 0 else count - 2 - i
                    body.mesh.quad(ids[j], ids[j + 1], ids[count - 2 - j], ids[count - 1 - j])
            # The cuff round the ankle, which bends with the shin.
            def cuff_section(y, x=x, sign=sign):
                w, df, db = CUFF(y)
                return V(x, y, LEG(y)[1] - 0.003), V(sign, 0, 0), V(0, 0, 1), w, df, db, 2.2

            cuff = Surface(cuff_section)
            ankle = self.leg_weights(side)
            body.loft(cuff, [i * 360 / 10 - 180 for i in range(10)], [0.07, 0.112, 0.145, 0.180], ankle)
            # The pale trim: from high at the back of the ankle down and forward along the outer side.
            body.line(boot, [(44, -0.068), (66, -0.046), (96, -0.014), (110, 0.022), (114, 0.090), (116, 0.146)], 0.001,
                      weight, 0, width=0.011, ridge=0.0035, kind=ARMOUR, step=0.034)
            body.bolt(boot, 80, 0.004, 0.002, weight, r=0.0115)

    def build_hands(self):
        body = self.body
        for side in 'LR':
            hand = self.hands[side]
            wrist = self.rig.bind[f'Palm.{side}']
            elbow = self.rig.bind[f'LowerArm.{side}']
            along = (wrist - elbow).normalized()

            def weights(p, side=side, wrist=wrist, along=along):
                t = (p - wrist).dot(along)
                if t < 0.05:
                    a = smooth(-0.02, 0.012, t)
                    return {f'LowerArm.{side}': 1 - a, f'Palm.{side}': a}
                if t < 0.104:
                    a = smooth(0.064, 0.104, t)
                    return {f'Palm.{side}': 1 - a, f'MiddleHand.{side}': a}
                a = smooth(0.112, 0.150, t)
                return {f'MiddleHand.{side}': 1 - a, f'Fingers.{side}': a}

            us = [i * 360 / 10 - 180 for i in range(10)]
            body.loft(hand, us, [-0.025, 0.008, 0.042, 0.078, 0.096], weights, close=(False, True))
            # Four fingers, curled a little toward the palm.
            for across, length, radius in FINGERS:
                base = wrist + along * 0.090 + V(0, -0.003, across)
                path = [base, base + along * length * 0.45 + V(0, -0.004, across * 0.04),
                        base + along * length * 0.78 + V(0, -0.014, across * 0.08),
                        base + along * length + V(0, -0.028, across * 0.10)]
                self._digit(path, [radius, radius * 0.95, radius * 0.86, radius * 0.66], weights)
            # The thumb: from the heel of the hand forward and out.
            base = wrist + along * 0.020 + V(0, -0.006, 0.026)
            joint = wrist + along * 0.064 + V(0, -0.012, 0.050)
            tip = joint + along * 0.036 + V(0, -0.010, 0.004)

            def thumb_weights(p, side=side, base=base, axis=(joint - base).normalized(), reach=(joint - base).length):
                t = (p - base).dot(axis)
                if t < 0.028:
                    a = smooth(0.0, 0.028, t)
                    return {f'Palm.{side}': 1 - a, f'Thumb1.{side}': a}
                a = smooth(reach - 0.016, reach + 0.008, t)
                return {f'Thumb1.{side}': 1 - a, f'Thumb2.{side}': a}

            self._digit([base, joint, tip], [0.019, 0.0135, 0.0088], thumb_weights)

    def _digit(self, path, radii, weights, sides=5):
        """A round finger along a path, closed with a blunt tip."""
        dirs = [(b - a).normalized() for a, b in zip(path, path[1:])]
        rings = []
        for i, (point, r) in enumerate(zip(path, radii)):
            axis = (dirs[max(i - 1, 0)] + dirs[min(i, len(dirs) - 1)]).normalized()
            outer = V(0, 1, 0)
            outer = (outer - axis * outer.dot(axis)).normalized()
            front = axis.cross(outer)
            ring = []
            for k in range(sides):
                a = k * 2 * math.pi / sides
                out = outer * math.cos(a) + front * math.sin(a)
                ring.append(self.body.mesh.v(point + out * r, out, SUIT, weights(point)))
            rings.append(ring)
        for a, b in zip(rings, rings[1:]):
            for k in range(sides):
                j = (k + 1) % sides
                self.body.mesh.quad(a[k], a[j], b[j], b[k])
        tip = self.body.mesh.v(path[-1] + dirs[-1] * radii[-1] * 0.8, dirs[-1], SUIT, weights(path[-1]))
        for k in range(sides):
            self.body.mesh.tri(rings[-1][k], rings[-1][(k + 1) % sides], tip)


# -------------------------------------------------------------------------------------------------------------- shading


def bake(mesh):
    """Occlusion per vertex against the whole suit in its bind pose."""
    tree = BVHTree.FromPolygons(mesh.p, mesh.tris, all_triangles=True)
    # A step from the vertex toward its triangles, so a ray never starts exactly in a corner.
    toward = [Vector() for _ in mesh.p]
    for a, b, c in mesh.tris:
        mid = (mesh.p[a] + mesh.p[b] + mesh.p[c]) / 3
        for i in (a, b, c):
            toward[i] += (mid - mesh.p[i]).normalized()
    dirs = kit.hemisphere(AO_RAYS)
    shade = []
    for p, n, inward in zip(mesh.p, mesh.n, toward):
        t = n.orthogonal().normalized()
        b = n.cross(t)
        origin = p + n * 0.0025
        if inward.length > 1e-6:
            origin += inward.normalized() * 0.003
        occluded = 0.0
        for d in dirs:
            ray = t * d.x + b * d.y + n * d.z
            hit, normal, _, distance = tree.ray_cast(origin, ray, AO_DISTANCE)
            # Only front faces count: a vertex buried inside another part must not smear black over its own face.
            if hit is not None and ray.dot(normal) < 0:
                occluded += 1 - 0.5 * distance / AO_DISTANCE
        shade.append(max(AO_FLOOR, 1 - AO_STRENGTH * occluded / len(dirs)))
    return shade


# -------------------------------------------------------------------------------------------------------------- the file


def arrays(mesh, shade, rig):
    """The mesh as the file stores it, unused vertices dropped."""
    used = sorted({i for t in mesh.tris for i in t})
    remap = {old: new for new, old in enumerate(used)}
    position = np.array([mesh.p[i] for i in used], '<f4') / np.float32(SCALE)
    normal = np.array([mesh.n[i] for i in used], '<f4')
    color = np.array([[mesh.kind[i], round(shade[i] * 255), round(mesh.line[i] * 255), 0 if mesh.edge[i] else 255]
                      for i in used], 'u1')
    joints = np.zeros((len(used), 4), 'u1')
    weights = np.zeros((len(used), 4), 'u1')
    for row_, i in enumerate(used):
        top = sorted(mesh.w[i].items(), key=lambda kv: (-kv[1], kv[0]))[:4]
        total = sum(v for _, v in top)
        share = [int(v / total * 255) for _, v in top]
        share[0] += 255 - sum(share)
        for k, ((bone, _), value) in enumerate(zip(top, share)):
            if value:
                joints[row_, k] = rig.index[bone]
                weights[row_, k] = value
    index = np.array([remap[i] for t in mesh.tris for i in t], '<u2')
    return position.astype('<f4'), normal, color, joints, weights, index


def read_glb(path):
    data = path.read_bytes()
    size = struct.unpack_from('<I', data, 12)[0]
    gltf = json.loads(data[20:20 + size])
    at = 20 + size
    length = struct.unpack_from('<I', data, at)[0]
    return gltf, data[at + 8:at + 8 + length]


def splice(gltf, blob, position, normal, color, joints, weights, index):
    """
    The same file with its meshes swapped for one, `EchoSuit`. Nodes, skin and clips are untouched but for the
    renumbering; the clips' and inverse bind matrices' bytes are copied as they are.
    """
    old_nodes = gltf['nodes']
    mesh_nodes = [i for i, n in enumerate(old_nodes) if 'mesh' in n]
    first = mesh_nodes[0]
    order = [i for i in range(len(old_nodes)) if i not in mesh_nodes]
    at = sum(1 for i in order if i < first)
    order.insert(at, None)
    number = {old: new for new, old in enumerate(order) if old is not None}
    nodes = []
    for old in order:
        if old is None:
            nodes.append({'mesh': 0, 'name': 'EchoSuit', 'skin': 0})
            continue
        node = dict(old_nodes[old])
        if 'children' in node:
            children = [at if c == first else number.get(c) for c in node['children']]
            node['children'] = [c for c in children if c is not None]
        nodes.append(node)

    keep = [gltf['skins'][0]['inverseBindMatrices']]
    for animation in gltf['animations']:
        for sampler in animation['samplers']:
            keep += [sampler['input'], sampler['output']]
    keep = sorted(set(keep))
    accessors, views, chunks = [], [], []
    offset = 0

    def add(view, data):
        nonlocal offset
        view = {**view, 'buffer': 0, 'byteLength': len(data), 'byteOffset': offset}
        views.append(view)
        chunks.append(data + b'\0' * (-len(data) % 4))
        offset += len(chunks[-1])
        return len(views) - 1

    accessor_number, view_number = {}, {}
    for old in keep:
        accessor = dict(gltf['accessors'][old])
        view = accessor['bufferView']
        if view not in view_number:
            source = gltf['bufferViews'][view]
            start = source.get('byteOffset', 0)
            view_number[view] = add(source, blob[start:start + source['byteLength']])
        accessor['bufferView'] = view_number[view]
        accessor_number[old] = len(accessors)
        accessors.append(accessor)

    def attribute(data, kind, component, target=34962, **extra):
        view = add({'target': target}, data.tobytes())
        accessors.append({'bufferView': view, 'componentType': component, 'count': len(data), 'type': kind, **extra})
        return len(accessors) - 1

    attributes = {
        'POSITION': attribute(position, 'VEC3', 5126, min=position.min(0).tolist(), max=position.max(0).tolist()),
        'NORMAL': attribute(normal, 'VEC3', 5126),
        'COLOR_0': attribute(color, 'VEC4', 5121, normalized=True),
        'JOINTS_0': attribute(joints, 'VEC4', 5121),
        'WEIGHTS_0': attribute(weights, 'VEC4', 5121, normalized=True),
    }
    indices = attribute(index, 'SCALAR', 5123, target=34963)

    out = {k: v for k, v in gltf.items() if k not in ('extensionsUsed', 'extensionsRequired')}
    out['nodes'] = nodes
    out['scenes'] = [{**s, 'nodes': [number[i] for i in s['nodes']]} for s in gltf['scenes']]
    out['skins'] = [{**s, 'joints': [number[j] for j in s['joints']],
                     'inverseBindMatrices': accessor_number[s['inverseBindMatrices']]} for s in gltf['skins']]
    out['animations'] = [{
        **a,
        'channels': [{**c, 'target': {**c['target'], 'node': number[c['target']['node']]}} for c in a['channels']],
        'samplers': [{**s, 'input': accessor_number[s['input']], 'output': accessor_number[s['output']]}
                     for s in a['samplers']],
    } for a in gltf['animations']]
    out['meshes'] = [{'name': 'EchoSuit', 'primitives': [{'attributes': attributes, 'indices': indices, 'material': 0}]}]
    out['materials'] = [{'name': 'EchoSuit', 'pbrMetallicRoughness': {
        'baseColorFactor': [0.04, 0.07, 0.12, 1], 'metallicFactor': 0.85, 'roughnessFactor': 0.28}}]
    out['accessors'] = accessors
    out['bufferViews'] = views
    out['buffers'] = [{'byteLength': offset}]
    text = json.dumps(out, separators=(',', ':')).encode()
    text += b' ' * (-len(text) % 4)
    body = b''.join(chunks)
    return b''.join([struct.pack('<III', 0x46546C67, 2, 28 + len(text) + len(body)),
                     struct.pack('<II', len(text), 0x4E4F534A), text,
                     struct.pack('<II', len(body), 0x004E4942), body])


# -------------------------------------------------------------------------------------------------------------- preview

# The drawing's colours by kind: linear base colour, roughness, metalness, glow.
PREVIEW = {
    SUIT: ((0.060, 0.063, 0.068), 0.55, 0.1, 0.0),
    ARMOUR: ((0.56, 0.52, 0.44), 0.42, 0.05, 0.0),
    LINE: ((0.01, 0.11, 0.85), 0.4, 0.0, 1.3),
    VISOR: ((0.004, 0.004, 0.005), 0.07, 0.0, 0.0),
    LENS: ((0.03, 0.30, 1.0), 0.15, 0.0, 1.6),
    TRIM: ((0.45, 0.28, 0.08), 0.35, 0.85, 0.0),
}


def drawing_pose(rig):
    """Arms at the sides, a little out, as the drawing stands."""
    down = math.radians(76.5)
    return rig.pose(turn={'UpperArm.L': ((0, 0, 1), -down), 'UpperArm.R': ((0, 0, 1), down)})


def skinned(mesh, rig, matrices):
    """Posed positions and normals in metres."""
    count = len(mesh.p)
    total = np.zeros((count, 3, 4))
    for i, weights in enumerate(mesh.w):
        for bone, value in weights.items():
            total[i] += matrices[rig.index[bone]][:3] * value
        total[i] /= sum(weights.values())
    position = np.array(mesh.p) / SCALE
    normal = np.array(mesh.n)
    out_p = (np.einsum('ijk,ik->ij', total[:, :, :3], position) + total[:, :, 3]) * SCALE
    out_n = np.einsum('ijk,ik->ij', total[:, :, :3], normal)
    out_n /= np.maximum(1e-9, np.linalg.norm(out_n, axis=1))[:, None]
    return out_p, out_n


def preview_materials():
    import bpy

    out = []
    for kind, (colour, rough, metal, glow) in PREVIEW.items():
        mat = bpy.data.materials.new(f'Echo_{kind}')
        mat.use_nodes = True
        tree = mat.node_tree
        bsdf = tree.nodes.get('Principled BSDF')
        bsdf.inputs['Roughness'].default_value = rough
        bsdf.inputs['Metallic'].default_value = metal
        attr = tree.nodes.new('ShaderNodeAttribute')
        attr.attribute_name = 'Shade'
        mix = tree.nodes.new('ShaderNodeMix')
        mix.data_type = 'RGBA'
        mix.blend_type = 'MULTIPLY'
        mix.inputs[0].default_value = 0.85
        mix.inputs[6].default_value = (*colour, 1)
        tree.links.new(attr.outputs['Color'], mix.inputs[7])
        tree.links.new(mix.outputs[2], bsdf.inputs['Base Color'])
        if glow:
            bsdf.inputs['Emission Color'].default_value = (*colour, 1)
            bsdf.inputs['Emission Strength'].default_value = glow
        out.append(mat)
    return out


def place(mesh, shade, rig, matrices, materials, at=(0, 0, 0), yaw=0.0):
    """A posed copy of the suit in the Blender scene, turned `yaw` about its own middle and moved to `at`."""
    import bpy

    position, normal = skinned(mesh, rig, matrices)
    c, s = math.cos(yaw), math.sin(yaw)
    turn = np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]])
    position = position @ turn.T + np.array(at)
    normal = normal @ turn.T
    data = bpy.data.meshes.new('pose')
    data.from_pydata([kit.blender(Vector(p)) for p in position], [], [list(t) for t in mesh.tris])
    for mat in materials:
        data.materials.append(mat)
    data.polygons.foreach_set('material_index', [mesh.kind[t[0]] for t in mesh.tris])
    data.polygons.foreach_set('use_smooth', [True] * len(mesh.tris))
    data.normals_split_custom_set_from_vertices([kit.blender(Vector(n)) for n in normal])
    colour = data.color_attributes.new('Shade', 'FLOAT_COLOR', 'POINT')
    colour.data.foreach_set('color', [c for i in range(len(mesh.p)) for c in (shade[i], shade[i], shade[i], 1.0)])
    data.update()
    obj = bpy.data.objects.new('pose', data)
    bpy.context.scene.collection.objects.link(obj)
    return obj


def setup_scene(background=(0.162, 0.162, 0.162)):
    """Cycles with the kit preview's three suns over a plain backdrop."""
    import bpy

    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.samples = 48
    scene.cycles.use_denoising = True
    scene.render.film_transparent = False
    scene.view_settings.view_transform = 'Standard'
    scene.render.image_settings.file_format = 'PNG'
    world = bpy.data.worlds.new('preview')
    world.use_nodes = True
    tree = world.node_tree
    sky = tree.nodes['Background']
    sky.inputs[0].default_value = (0.78, 0.76, 0.73, 1)
    sky.inputs[1].default_value = 0.55
    # The camera sees the drawing's flat grey; the figure is still lit by the soft sky.
    flat = tree.nodes.new('ShaderNodeBackground')
    flat.inputs[0].default_value = (*background, 1)
    path = tree.nodes.new('ShaderNodeLightPath')
    mix = tree.nodes.new('ShaderNodeMixShader')
    tree.links.new(path.outputs['Is Camera Ray'], mix.inputs[0])
    tree.links.new(sky.outputs[0], mix.inputs[1])
    tree.links.new(flat.outputs[0], mix.inputs[2])
    tree.links.new(mix.outputs[0], tree.nodes['World Output'].inputs[0])
    scene.world = world
    kit.sun('key', 2.2, (1.0, 0.94, 0.86), (-0.5, 0.65, 0.7), 40)
    kit.sun('fill', 0.7, (0.88, 0.92, 1.0), (0.9, 0.2, 0.45), 60)
    kit.sun('rim', 1.0, (1.0, 0.97, 0.93), (0.35, 0.6, -0.75), 30)
    camera = bpy.data.objects.new('cam', bpy.data.cameras.new('cam'))
    camera.data.type = 'ORTHO'
    scene.collection.objects.link(camera)
    scene.camera = camera
    return scene, camera


def shoot(scene, camera, path, width, height, centre, span, azimuth=0.0, elevation=0.0):
    """Render what an orthographic camera sees: `span` metres across the longer side, centred on `centre`."""
    import bpy

    a, e = math.radians(azimuth), math.radians(elevation)
    back = kit.blender(Vector((math.sin(a) * math.cos(e), math.sin(e), math.cos(a) * math.cos(e))))
    camera.location = kit.blender(Vector(centre)) + back * 20
    camera.rotation_euler = (-back).to_track_quat('-Z', 'Y').to_euler()
    camera.data.ortho_scale = span
    scene.render.resolution_x, scene.render.resolution_y = width, height
    scene.render.filepath = str(path)
    bpy.ops.render.render(write_still=True)
    print(f'preview: {path}')


def render_previews(out_dir, mesh, shade, rig):
    out_dir.mkdir(parents=True, exist_ok=True)
    scene, camera = setup_scene()
    materials = preview_materials()

    # The turnaround, at the drawing's own size and places: front, side facing left, back.
    metres = 1.765 / 962  # per pixel of the drawing
    pose = drawing_pose(rig)
    figures = [place(mesh, shade, rig, pose, materials, ((px - 768) * metres, 0, 0), yaw)
               for px, yaw in ((334, 0.0), (767, -math.pi / 2), (1201, math.pi))]
    shoot(scene, camera, out_dir / 'echo_turnaround.png', 1536, 1024, (0, (975 - 512) * metres, 0), 1536 * metres)
    import bpy

    for obj in figures:
        bpy.data.objects.remove(obj, do_unlink=True)

    # Poses: a three-quarter view from the front above, from behind below.
    moments = [('idle', 0.0), ('walk', 0.13), ('walk', 0.78), ('run', 0.0), ('run', 0.22), ('jump', 0.14),
               ('jump', 0.42)]
    for row_, (lift, yaw) in enumerate(((2.45, -0.72), (0.0, -0.72 + math.pi))):
        for column, (clip, time) in enumerate(moments):
            matrices = rig.pose(clip, time)
            position, _ = skinned(mesh, rig, matrices)
            # The clips hover the hips; stand each figure by its feet, the airborne one a little up.
            low = position[:, 1].min()
            drop = low if low < 0.1 else low - 0.12
            place(mesh, shade, rig, matrices, materials, ((column - 3) * 1.12, lift - drop, 0), yaw)
    shoot(scene, camera, out_dir / 'echo_poses.png', 2100, 1320, (0, 2.2, 0), 8.0, elevation=6)


# ----------------------------------------------------------------------------------------------------------------- main


def build():
    gltf, blob = read_glb(MODEL)
    rig = Rig(gltf, blob)
    mesh = Figure(rig).build()
    return gltf, blob, rig, mesh, bake(mesh)


def main():
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    preview = Path(argv[argv.index('--preview') + 1]).resolve() if '--preview' in argv else None
    gltf, blob, rig, mesh, shade = build()
    data = splice(gltf, blob, *arrays(mesh, shade, rig))
    MODEL.write_bytes(data)
    triangles = len(mesh.tris)
    kinds = {name: sum(1 for t in mesh.tris if mesh.kind[t[0]] == k)
             for k, name in enumerate(('suit', 'armour', 'line', 'visor', 'lens', 'trim'))}
    print(f'{MODEL.name}: {len(data) / 1024:.0f} KB, {len(mesh.p)} vertices, {triangles} triangles')
    print('  by part: ' + ', '.join(f'{k} {v}' for k, v in mesh.parts.items()))
    print('  by kind: ' + ', '.join(f'{k} {v}' for k, v in kinds.items()))
    if preview:
        render_previews(preview, mesh, shade, rig)
    over = []
    if triangles > MAX_TRIANGLES:
        over.append(f'{triangles} triangles (at most {MAX_TRIANGLES})')
    if len(data) > MAX_BYTES:
        over.append(f'{len(data)} bytes (at most {MAX_BYTES})')
    if over:
        print('FAIL over budget:', ', '.join(over))
        sys.exit(1)


if __name__ == '__main__':
    main()
