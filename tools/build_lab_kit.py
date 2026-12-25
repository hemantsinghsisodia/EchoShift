"""Models the lab kit after docs/concepts/props-sheet.webp and writes public/models/lab_kit.glb.

Developer tool only (needs Blender 5.2). Run from the repo root:

    blender --background --factory-startup --python tools/build_lab_kit.py -- [--preview DIR]

Everything is authored in the game's axes: x right, y up, z toward the front (the file's +Z). Blender is Z up, so
vertices are converted on the way in ((x, y, z) -> (x, -z, y)) and the exporter converts them back.

Each part is one node. Material names say what a face is made of (PropKit.js reads them); parts that show a state are
separate nodes the game draws with its own glow materials. A node's transform is where the game hangs a moving part
(the lever's hinge, the lens seat, the orb's centre). The vertex colour's red is baked shading (1 = open); the rest
marks what the game moves (see moving).

Exits non-zero when a part is over its triangle budget.
"""

import math
import random
import sys
from contextlib import contextmanager, nullcontext
from pathlib import Path

import bpy
import numpy as np
from mathutils import Matrix, Vector
from mathutils.bvhtree import BVHTree
from mathutils.geometry import tessellate_polygon

ROOT = Path(__file__).resolve().parent.parent
OUTPUT = ROOT / 'public' / 'models' / 'lab_kit.glb'

# name -> (file material, linear colour, metalness, roughness). The game overrides all of this per kind.
MATERIALS = {
    'metal': ('Kit_Metal', (0.024, 0.028, 0.037), 0.6, 0.45),
    'paint': ('Kit_Paint', (0.80, 0.77, 0.70), 0.02, 0.5),
    'brass': ('Kit_Brass', (0.60, 0.40, 0.14), 0.85, 0.35),
    'steel': ('Kit_Steel', (0.42, 0.43, 0.45), 0.7, 0.4),
    'orange': ('Kit_Orange', (0.85, 0.22, 0.02), 0.0, 0.45),
    'emissive': ('Kit_Emissive', (0.10, 0.55, 0.75), 0.3, 0.25),
    'state': ('Kit_State', (0.02, 0.15, 1.0), 0.0, 0.3),
}

# What the game's kit material can move a vertex with. The codes match KIT_MOTION.kinds in src/render/PropKit.js.
MOTION = {'wave': 1, 'bar': 2, 'needle': 3, 'blink': 4, 'level': 5}

# Faces whose normals are closer than this (cosine of 50 degrees) meet in a sharp edge.
BEVEL_FROM = 0.64

# Shading bake: rays per vertex, how far they look (m), how dark full occlusion gets.
AO_RAYS = 48
AO_DISTANCE = 0.22
AO_STRENGTH = 0.7
AO_FLOOR = 0.42


def V(*p):
    return Vector(p)


# ---------------------------------------------------------------------------------------------------- geometry builder


class Geo:
    """Triangles of one part, with one normal per vertex. Identical vertices are shared."""

    def __init__(self):
        self.p, self.n, self.t = [], [], []
        # Per vertex, the vertex colour's (green, blue, alpha) of one the game moves, else None (see moving).
        self.tags = []
        self.tag = None
        self.lookup = {}
        self.faces_seen = set()
        self.matrix = Matrix.Identity(4)

    @contextmanager
    def frame(self, matrix):
        """Draw in a local frame (used for the tilted console head)."""
        old = self.matrix
        self.matrix = old @ matrix
        try:
            yield
        finally:
            self.matrix = old

    def v(self, p, n):
        p = self.matrix @ Vector(p)
        n = (self.matrix.to_3x3() @ Vector(n)).normalized()
        tag = self.tag(p) if self.tag else None
        key = (round(p.x, 5), round(p.y, 5), round(p.z, 5), round(n.x, 3), round(n.y, 3), round(n.z, 3), tag)
        i = self.lookup.get(key)
        if i is None:
            i = self.lookup[key] = len(self.p)
            self.p.append(p)
            self.n.append(n)
            self.tags.append(tag)
        return i

    def tri(self, a, b, c, mat):
        """A triangle, wound to face the way its vertex normals do. Degenerate and duplicate ones are dropped."""
        if len({a, b, c}) < 3:
            return
        cross = (self.p[b] - self.p[a]).cross(self.p[c] - self.p[a])
        if cross.length < 1e-9:
            return
        if cross.dot(self.n[a] + self.n[b] + self.n[c]) < 0:
            b, c = c, b
        key = frozenset((a, b, c))
        if key in self.faces_seen:
            return
        self.faces_seen.add(key)
        self.t.append((a, b, c, mat))

    def quad(self, a, b, c, d, mat):
        self.tri(a, b, c, mat)
        self.tri(a, c, d, mat)

    def mark(self):
        return len(self.t)

    def cut(self, start, axis, value):
        """A loop cut: split the triangles drawn since `start` along a plane, so the shading there stays local."""
        axis = 'xyz'.index(axis)
        made = {}

        def split(i, j):
            key = (min(i, j), max(i, j))
            if key not in made:
                a, b = self.p[key[0]], self.p[key[1]]
                k = (value - a[axis]) / (b[axis] - a[axis])
                normal = self.n[key[0]].lerp(self.n[key[1]], k).normalized()
                assert self.tags[key[0]] == self.tags[key[1]], 'a cut between vertices that move differently'
                made[key] = len(self.p)
                self.p.append(a.lerp(b, k))
                self.n.append(normal)
                self.tags.append(self.tags[key[0]])
            return made[key]

        old, self.t = self.t[start:], self.t[:start]
        for a, b, c, mat in old:
            side = [self.p[i][axis] - value for i in (a, b, c)]
            if max(side) <= 1e-6 or min(side) >= -1e-6:
                self.t.append((a, b, c, mat))
                continue
            low, high = [], []
            ring = (a, b, c)
            for k in range(3):
                i, j = ring[k], ring[(k + 1) % 3]
                di, dj = side[k], side[(k + 1) % 3]
                if di <= 1e-6:
                    low.append(i)
                if di >= -1e-6:
                    high.append(i)
                if (di < -1e-6 and dj > 1e-6) or (di > 1e-6 and dj < -1e-6):
                    m = split(i, j)
                    low.append(m)
                    high.append(m)
            for poly in (low, high):
                for k in range(1, len(poly) - 1):
                    self.t.append((poly[0], poly[k], poly[k + 1], mat))


def newell(loop):
    n = Vector((0, 0, 0))
    for i, a in enumerate(loop):
        b = loop[(i + 1) % len(loop)]
        n += Vector(((a.y - b.y) * (a.z + b.z), (a.z - b.z) * (a.x + b.x), (a.x - b.x) * (a.y + b.y)))
    return n.normalized()


def solid(g, mat, faces, bevel=0.01, skip=(), flat=()):
    """
    A polyhedron with a one-segment chamfer on every edge between two drawn faces.

    faces: {id: (outward, [outer loop, hole loops...])}. Each face keeps its own normal right up to the chamfer, which
    blends between the two neighbours: flat faces stay flat and edges catch the light like rounded ones.
    skip: ids of hidden faces (not drawn, no chamfer against them). flat: ids whose edges stay sharp.
    Corners already cut at 45 degrees or less are chamfers of their own and are left as crisp facets.
    """
    points, ids = [], {}

    def pid(p):
        key = (round(p[0], 5), round(p[1], 5), round(p[2], 5))
        if key not in ids:
            ids[key] = len(points)
            points.append(Vector(p))
        return ids[key]

    prepared = {}
    for fid, (hint, loops) in faces.items():
        hint = Vector(hint)
        done = []
        for li, loop in enumerate(loops):
            idx = [pid(p) for p in loop]
            facing = newell([points[i] for i in idx]).dot(hint)
            if (li == 0 and facing < 0) or (li > 0 and facing > 0):
                idx.reverse()
            done.append(idx)
        normal = newell([points[i] for i in done[0]])
        prepared[fid] = (normal, done)

    edges = {}
    for fid, (_, loops) in prepared.items():
        for loop in loops:
            for i, a in enumerate(loop):
                b = loop[(i + 1) % len(loop)]
                edges.setdefault((min(a, b), max(a, b)), []).append(fid)

    def width(a, b):
        owners = edges[(min(a, b), max(a, b))]
        if len(owners) != 2 or any(f in skip or f in flat for f in owners):
            return 0.0
        return bevel if prepared[owners[0]][0].dot(prepared[owners[1]][0]) < BEVEL_FROM else 0.0

    corner, plain = {}, set()
    for fid, (normal, loops) in prepared.items():
        if fid in skip:
            continue
        for loop in loops:
            for i, v in enumerate(loop):
                prev, nxt = loop[i - 1], loop[(i + 1) % len(loop)]
                in1 = normal.cross((points[v] - points[prev]).normalized()).normalized()
                in2 = normal.cross((points[nxt] - points[v]).normalized()).normalized()
                w1, w2 = width(prev, v), width(v, nxt)
                c = in1.dot(in2)
                if abs(c) > 0.999:
                    offset = in1 * max(w1, w2)
                else:
                    offset = in1 * ((w1 - c * w2) / (1 - c * c)) + in2 * ((w2 - c * w1) / (1 - c * c))
                corner[(fid, v)] = g.v(points[v] + offset, normal)
                if w1 == 0 and w2 == 0:
                    plain.add((fid, v))

    def across(fid, a, b):
        return next((f for f in edges[(min(a, b), max(a, b))] if f != fid and f not in skip), None)

    around = {}
    for fid, (normal, loops) in prepared.items():
        if fid in skip:
            continue
        rings = []
        for loop in loops:
            ring = []
            for i, v in enumerate(loop):
                prev, nxt = loop[i - 1], loop[(i + 1) % len(loop)]
                # A face with sharp edges at a corner whose neighbours chamfer each other has that corner cut off.
                cut_off = []
                if (fid, v) in plain:
                    for other in (across(fid, prev, v), across(fid, v, nxt)):
                        if other is not None and (other, v) in corner:
                            p = g.p[corner[(other, v)]]
                            if (p - g.p[corner[(fid, v)]]).length > 1e-5:
                                cut_off.append(g.v(g.matrix.inverted() @ p, g.matrix.to_3x3().inverted() @ g.n[corner[(fid, v)]]))
                placed = cut_off or [corner[(fid, v)]]
                ring.extend(placed)
                around.setdefault(v, []).extend(placed)
            rings.append(ring)
        local = [i for ring in rings for i in ring]
        world = g.matrix.inverted()
        shape = [[world @ g.p[i] for i in ring] for ring in rings]
        for a, b, c in tessellate_polygon(shape):
            g.tri(local[a], local[b], local[c], mat)

    for (a, b), owners in edges.items():
        if width(a, b) > 0:
            f1, f2 = owners
            g.quad(corner[(f1, a)], corner[(f1, b)], corner[(f2, b)], corner[(f2, a)], mat)

    for indices in around.values():
        unique = list({(round(g.p[i].x, 5), round(g.p[i].y, 5), round(g.p[i].z, 5)): i for i in indices}.values())
        if len(unique) < 3:
            continue
        mid = sum((g.p[i] for i in unique), Vector()) / len(unique)
        axis = sum((g.n[i] for i in unique), Vector()).normalized()
        u = (g.p[unique[0]] - mid).normalized()
        w = axis.cross(u)
        unique.sort(key=lambda i: math.atan2((g.p[i] - mid).dot(w), (g.p[i] - mid).dot(u)))
        for k in range(1, len(unique) - 1):
            g.tri(unique[0], unique[k], unique[k + 1], mat)


AXES = {
    'x': lambda u, v, t: (t, v, u),
    'y': lambda u, v, t: (u, t, v),
    'z': lambda u, v, t: (u, v, t),
}


def area(profile):
    return sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(profile, profile[1:] + profile[:1])) / 2


def ccw(profile):
    return list(profile) if area(list(profile)) > 0 else list(profile)[::-1]


def cw(profile):
    return ccw(profile)[::-1]


def side_faces(faces, prefix, loop, m, t0, t1):
    for i, a in enumerate(loop):
        b = loop[(i + 1) % len(loop)]
        out = Vector(m(b[1] - a[1], -(b[0] - a[0]), 0))
        faces[f'{prefix}{i}'] = (out, [[m(*a, t0), m(*b, t0), m(*b, t1), m(*a, t1)]])


def prism(g, mat, profile, axis, t0, t1, bevel=0.012, holes=(), skip=(), flat=()):
    """
    A 2D outline extruded along an axis (the outline is (x, y) for 'z', (z, y) for 'x', (x, z) for 'y').
    Face ids: 'cap0' (at t0), 'cap1' (at t1), 's0'... the sides of the outline, 'h0'... the sides of a hole.
    """
    m = AXES[axis]
    outer = ccw(profile)
    inner = [cw(h) for h in holes]
    faces = {
        'cap0': (-Vector(m(0, 0, 1)), [[m(*a, t0) for a in loop] for loop in [outer, *inner]]),
        'cap1': (Vector(m(0, 0, 1)), [[m(*a, t1) for a in loop] for loop in [outer, *inner]]),
    }
    side_faces(faces, 's', outer, m, t0, t1)
    for k, hole in enumerate(inner):
        side_faces(faces, f'h{k}_', hole, m, t0, t1)
    solid(g, mat, faces, bevel, skip, flat)


def recessed(g, mat, outline, hole, axis, t0, t1, depth, bevel=0.012, back=False, skip=()):
    """A prism with a pocket `depth` deep in its t1 face (and in its t0 face too with `back`)."""
    m = AXES[axis]
    outer, inner = ccw(outline), cw(hole)
    up = Vector(m(0, 0, 1))
    faces = {
        'cap1': (up, [[m(*a, t1) for a in outer], [m(*a, t1) for a in inner]]),
        'floor1': (up, [[m(*a, t1 - depth) for a in inner]]),
    }
    side_faces(faces, 'w1_', inner, m, t1 - depth, t1)
    if back:
        faces['cap0'] = (-up, [[m(*a, t0) for a in outer], [m(*a, t0) for a in inner]])
        faces['floor0'] = (-up, [[m(*a, t0 + depth) for a in inner]])
        side_faces(faces, 'w0_', inner, m, t0, t0 + depth)
    else:
        faces['cap0'] = (-up, [[m(*a, t0) for a in outer]])
    side_faces(faces, 's', outer, m, t0, t1)
    solid(g, mat, faces, bevel, skip)


BOX_FACES = {'-z': 'cap0', '+z': 'cap1', '-y': 's0', '+x': 's1', '+y': 's2', '-x': 's3'}


def box(g, mat, x0, x1, y0, y1, z0, z1, bevel=0.012, skip=(), flat=()):
    prism(g, mat, [(x0, y0), (x1, y0), (x1, y1), (x0, y1)], 'z', z0, z1, bevel,
          skip={BOX_FACES[s] for s in skip}, flat={BOX_FACES[s] for s in flat})


def hexa(g, mat, low, high, bevel=0.012, skip=()):
    """A tapered box from its four bottom and four top corners (same order round)."""
    pts = [Vector(p) for p in (*low, *high)]
    mid = sum(pts, Vector()) / 8
    loops = {'-y': low, '+y': high}
    for i in range(4):
        loops[f's{i}'] = [low[i], low[(i + 1) % 4], high[(i + 1) % 4], high[i]]
    faces = {}
    for fid, loop in loops.items():
        centre = sum((Vector(p) for p in loop), Vector()) / 4
        faces[fid] = (centre - mid, [loop])
    solid(g, mat, faces, bevel, skip)


def rect(hw, hh, cx=0.0, cy=0.0):
    return [(cx - hw, cy - hh), (cx + hw, cy - hh), (cx + hw, cy + hh), (cx - hw, cy + hh)]


def octagon(hw, hh, c, cx=0.0, cy=0.0):
    """A rectangle with its corners cut off."""
    return [(cx - hw + c, cy - hh), (cx + hw - c, cy - hh), (cx + hw, cy - hh + c), (cx + hw, cy + hh - c),
            (cx + hw - c, cy + hh), (cx - hw + c, cy + hh), (cx - hw, cy + hh - c), (cx - hw, cy - hh + c)]


def ngon(r, n, cx=0.0, cy=0.0, phase=0.0):
    return [(cx + r * math.cos(phase + i * 2 * math.pi / n), cy + r * math.sin(phase + i * 2 * math.pi / n)) for i in range(n)]


def profile_normals(profile, smooth):
    """Per segment (normal at its start, normal at its end) for a lathe or sweep outline, outward = (dh, -dr)."""
    segs = []
    for a, b in zip(profile, profile[1:]):
        d = Vector((b[0] - a[0], b[1] - a[1]))
        segs.append((Vector((d.y, -d.x)).normalized(), d.length))
    out = [[n, n] for n, _ in segs]
    for i in range(len(segs) - 1):
        (na, la), (nb, lb) = segs[i], segs[i + 1]
        if na.angle(nb, 0) > math.radians(smooth):
            continue
        # Face-weighted: a long flat keeps its normal right into a short chamfer.
        if la > 2.0 * lb:
            n = na
        elif lb > 2.0 * la:
            n = nb
        else:
            n = (na + nb).normalized()
        out[i][1] = n
        out[i + 1][0] = n
    return out


def lathe(g, mat, profile, seg, at=(0, 0, 0), axis='y', smooth=50, phase=0.0, sweep=2 * math.pi):
    """
    Revolve an (r, h) outline around an axis through `at` (h along the axis; '-x' etc. point it the other way).
    Listed from the outside bottom, up and inward, so the surface faces out.
    """
    sign = -1.0 if axis.startswith('-') else 1.0
    name = axis[-1]
    origin = Vector(at)

    def place(r, h, a):
        c, s = math.cos(a) * r, math.sin(a) * r
        return {'x': (sign * h, c, s), 'y': (c, sign * h, s), 'z': (c, s, sign * h)}[name]

    def direction(n, a):
        return place(n.x, n.y, a)

    for (a, b), (na, nb) in zip(zip(profile, profile[1:]), profile_normals(profile, smooth)):
        for j in range(seg):
            a0, a1 = phase + sweep * j / seg, phase + sweep * (j + 1) / seg
            q = [
                g.v(origin + Vector(place(*a, a0)), direction(na, a0)),
                g.v(origin + Vector(place(*a, a1)), direction(na, a1)),
                g.v(origin + Vector(place(*b, a1)), direction(nb, a1)),
                g.v(origin + Vector(place(*b, a0)), direction(nb, a0)),
            ]
            if a[0] < 1e-6:
                q[1] = q[0]
            if b[0] < 1e-6:
                q[2] = q[3]
            g.quad(*q, mat)


def arc(g, mat, outline, a0, a1, steps, smooth=50, caps=True):
    """Sweep a closed (r, z) cross-section round an arc in the XY plane (angles in degrees), with flat end caps."""
    loop = list(outline)
    if area(loop) < 0:
        loop.reverse()
    closed = loop + [loop[0]]
    normals = profile_normals(closed, smooth)

    def place(r, z, a):
        return (r * math.cos(a), r * math.sin(a), z)

    angles = [math.radians(a0 + (a1 - a0) * i / steps) for i in range(steps + 1)]
    for (p, q), (np_, nq) in zip(zip(closed, closed[1:]), normals):
        for t0, t1 in zip(angles, angles[1:]):
            g.quad(g.v(place(*p, t0), place(np_.x, np_.y, t0)), g.v(place(*p, t1), place(np_.x, np_.y, t1)),
                   g.v(place(*q, t1), place(nq.x, nq.y, t1)), g.v(place(*q, t0), place(nq.x, nq.y, t0)), mat)
    if caps:
        for a, sign in ((angles[0], -1), (angles[-1], 1)):
            normal = (-math.sin(a) * sign, math.cos(a) * sign, 0)
            ring = [g.v(place(*p, a), normal) for p in loop]
            for tri in tessellate_polygon([[Vector((p[0], p[1], 0)) for p in loop]]):
                g.tri(*(ring[i] for i in tri), mat)


def tube(g, mat, path, radius, sides, caps=True):
    """A round tube along a polyline."""
    path = [Vector(p) for p in path]
    tangents = []
    for i in range(len(path)):
        a, b = path[max(i - 1, 0)], path[min(i + 1, len(path) - 1)]
        tangents.append((b - a).normalized())
    ref = Vector((0, 0, 1)) if abs(tangents[0].z) < 0.9 else Vector((1, 0, 0))
    u = tangents[0].cross(ref).normalized()
    rings = []
    for p, t in zip(path, tangents):
        u = (u - t * u.dot(t)).normalized()
        w = t.cross(u)
        rings.append([g.v(p + (u * math.cos(a) + w * math.sin(a)) * radius, u * math.cos(a) + w * math.sin(a))
                      for a in (i * 2 * math.pi / sides for i in range(sides))])
    for r0, r1 in zip(rings, rings[1:]):
        for i in range(sides):
            g.quad(r0[i], r0[(i + 1) % sides], r1[(i + 1) % sides], r1[i], mat)
    if caps:
        for ring, t, p in ((rings[0], -tangents[0], path[0]), (rings[-1], tangents[-1], path[-1])):
            cap = [g.v(g.matrix.inverted() @ g.p[i], t) for i in ring]
            for i in range(1, sides - 1):
                g.tri(cap[0], cap[i], cap[i + 1], mat)


def bolt(g, at, axis, r=0.04, h=0.016, sides=6, mat='brass'):
    """A domed screw head standing on a face (axis is the way it points)."""
    lathe(g, mat, [(r, 0), (r * 0.72, h), (0, h)], sides, at, axis, smooth=70, phase=math.pi / 6)


def hexhead(g, at, axis, r=0.03, h=0.014, mat='brass'):
    """A cheaper screw head: tapered hexagonal sides and a flat top."""
    sign = -1.0 if axis.startswith('-') else 1.0
    lathe(g, mat, [(r, 0), (r * 0.76, h)], 6, at, axis, smooth=70)
    k = 'xyz'.index(axis[-1])
    normal = Vector((0, 0, 0))
    normal[k] = sign
    u, w = Vector((0, 0, 0)), Vector((0, 0, 0))
    first, second = {0: (1, 2), 1: (0, 2), 2: (0, 1)}[k]
    u[first], w[second] = 1, 1
    top = Vector(at) + normal * h
    ring = [g.v(top + (u * math.cos(a) + w * math.sin(a)) * r * 0.76, normal) for a in (i * math.pi / 3 for i in range(6))]
    for i in range(1, 5):
        g.tri(ring[0], ring[i], ring[i + 1], mat)


def stud(g, at, axis, r=0.014, h=0.008, sides=6, mat='brass'):
    """The smallest screw: a low pyramid."""
    lathe(g, mat, [(r, 0), (0, h)], sides, at, axis, smooth=80)


def quad(g, mat, a, b, c, d, normal):
    """A single flat rectangle: slats, printed lines, screens."""
    g.quad(g.v(a, normal), g.v(b, normal), g.v(c, normal), g.v(d, normal), mat)


def decal(g, mat, centre, normal, up, w, h):
    n, u = Vector(normal).normalized(), Vector(up).normalized()
    r = u.cross(n).normalized()
    c = Vector(centre)
    quad(g, mat, c - r * w / 2 - u * h / 2, c + r * w / 2 - u * h / 2, c + r * w / 2 + u * h / 2,
         c - r * w / 2 + u * h / 2, n)


def raised(g, mat, outline, z, height, inset, axis='z'):
    """A shallow raised panel with slanted sides: `outline` on the face at `z`, standing `height` proud of it."""
    m = AXES[axis]
    low = ccw(outline)
    n = len(low)
    high = []
    for i, p in enumerate(low):
        a, b = Vector(low[i - 1]), Vector(low[(i + 1) % n])
        p = Vector(p)
        e1, e2 = (p - a).normalized(), (b - p).normalized()
        in1, in2 = Vector((-e1.y, e1.x)), Vector((-e2.y, e2.x))
        c = in1.dot(in2)
        offset = in1 * inset if abs(c) > 0.999 else (in1 + in2) * (inset / (1 + c))
        high.append(tuple(p + offset))
    top = z + height
    up = Vector(m(0, 0, 1 if height > 0 else -1))
    faces = {'top': (up, [[m(*p, top) for p in high]])}
    for i in range(n):
        j = (i + 1) % n
        a, b = low[i], low[j]
        out = Vector(m(b[1] - a[1], -(b[0] - a[0]), 0)).normalized()
        faces[f's{i}'] = (out + up, [[m(*a, z), m(*b, z), m(*high[j], top), m(*high[i], top)]])
    solid(g, mat, faces, bevel=0.0)


# --------------------------------------------------------------------------------------------------------------- parts

PARTS = []


def part(name, at=(0, 0, 0), tilt=0.0, ground=None):
    """
    Register a part builder. `at`/`tilt` (about x, radians) become the node's transform and the builder draws relative
    to it. `ground` adds a plane to the shading bake: 'floor' (y = 0), 'wall' (z = 0) or 'ceiling' (y = 0, above).
    """
    def register(fn):
        PARTS.append((name, fn, Vector(at), tilt, ground))
        return fn

    return register


# ---- door -------------------------------------------------------------------------------------------------------
# A post is drawn as the left one: the doorway is on its +x side. The game turns it round for the right.

# The shaft runs into the foot and top blocks, so its end vertices are not shaded where they cannot be seen.
POST_Y0, POST_Y1 = 0.35, 3.25
SLOT = (-0.088, -0.038, 0.78, 2.72)  # x0, x1, y0, y1 of the light slot in each face of a post
SHAFT_Z, LIP_Z, SLOT_DEPTH = 0.27, 0.232, 0.04


@part('door_post', ground='floor')
def door_post(g):
    # Foot block with its front and back top edges cut back.
    prism(g, 'metal', [(-0.308, 0), (0.308, 0), (0.308, 0.34), (0.258, 0.42), (-0.258, 0.42), (-0.308, 0.34)],
          'x', -0.15, 0.15, bevel=0.018, skip={'s0'})
    # Stepped shaft: a proud outer band and a set-back lip beside the doorway.
    x0, x1, y0, y1 = SLOT
    y_low, y_high = POST_Y0, POST_Y1
    faces = {}
    for k, s in (('f', 1), ('b', -1)):
        z, lip, floor = s * SHAFT_Z, s * LIP_Z, s * (SHAFT_Z - SLOT_DEPTH)
        hole = [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]
        faces[f'{k}face'] = ((0, 0, s), [[(-0.15, y_low, z), (0.045, y_low, z), (0.045, y_high, z), (-0.15, y_high, z)],
                                        [(x, y, z) for x, y in hole]])
        faces[f'{k}floor'] = ((0, 0, s), [[(x, y, floor) for x, y in hole]])
        for i in range(4):
            a, b = hole[i], hole[(i + 1) % 4]
            mid = Vector(((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, 0))
            inward = Vector(((x0 + x1) / 2, (y0 + y1) / 2, 0)) - mid
            inward = Vector((inward.x, 0, 0)) if a[0] == b[0] else Vector((0, inward.y, 0))
            faces[f'{k}wall{i}'] = (inward, [[(a[0], a[1], z), (b[0], b[1], z), (b[0], b[1], floor), (a[0], a[1], floor)]])
        faces[f'{k}step'] = ((1, 0, 0), [[(0.045, y_low, z), (0.045, y_low, lip), (0.045, y_high, lip), (0.045, y_high, z)]])
        faces[f'{k}lip'] = ((0, 0, s), [[(0.045, y_low, lip), (0.15, y_low, lip), (0.15, y_high, lip), (0.045, y_high, lip)]])
    faces['outer'] = ((-1, 0, 0), [[(-0.15, y_low, -SHAFT_Z), (-0.15, y_low, SHAFT_Z),
                                    (-0.15, y_high, SHAFT_Z), (-0.15, y_high, -SHAFT_Z)]])
    faces['inner'] = ((1, 0, 0), [[(0.15, y_low, -LIP_Z), (0.15, y_low, LIP_Z), (0.15, y_high, LIP_Z), (0.15, y_high, -LIP_Z)]])
    solid(g, 'metal', faces, bevel=0.012, flat={f'{k}floor' for k in 'fb'})
    # Top block with the big cut corner on the outside: the frame's silhouette.
    prism(g, 'metal', [(-0.15, 3.2), (0.15, 3.2), (0.15, 3.5), (-0.03, 3.5), (-0.15, 3.38)], 'z', -0.308, 0.308, bevel=0.018)
    for s, axis in ((1, 'z'), (-1, '-z')):
        bolt(g, (-0.01, 3.35, s * 0.308), axis, r=0.048, h=0.017, sides=8)
        bolt(g, (0.0, 0.19, s * 0.308), axis, r=0.048, h=0.017, sides=8)


@part('door_post_state', ground='floor')
def door_post_state(g):
    x0, x1, y0, y1 = SLOT
    for s in (1, -1):
        z0, z1 = sorted((s * (SHAFT_Z - SLOT_DEPTH), s * (SHAFT_Z - 0.014)))
        box(g, 'state', x0 + 0.008, x1 - 0.008, y0 + 0.01, y1 - 0.01, z0, z1, bevel=0, skip={'-z'} if s > 0 else {'+z'})


HEADER_Z = 0.295
BAR = octagon(0.43, 0.06, 0.045, 0, 3.352)


@part('door_header')
def door_header(g):
    recessed(g, 'metal', rect(1.2, 0.15, 0, 3.35), BAR, 'z', -HEADER_Z, HEADER_Z, 0.045, bevel=0.018, back=True,
             skip={'s1', 's3'})
    # Cut corners of the doorway, in front of and behind the leaves.
    for side in (-1, 1):
        x = side * 1.2
        for z0, z1 in ((0.19, 0.272), (-0.272, -0.19)):
            prism(g, 'metal', [(x, 3.21), (x - side * 0.17, 3.21), (x, 3.04)], 'z', z0, z1, bevel=0.012,
                  skip={'s0', 's2'})


@part('door_header_state')
def door_header_state(g):
    bar = octagon(0.405, 0.038, 0.03, 0, 3.352)
    prism(g, 'state', bar, 'z', HEADER_Z - 0.045, HEADER_Z - 0.014, bevel=0, skip={'cap0'})
    prism(g, 'state', bar, 'z', -HEADER_Z + 0.014, -HEADER_Z + 0.045, bevel=0, skip={'cap1'})


@part('door_leaf', ground='floor')
def door_leaf(g):
    # The meeting edge is +x. Both faces carry the same detail.
    box(g, 'paint', -0.6, 0.568, 0, 3.2, -0.142, 0.142, bevel=0.012, skip={'-y', '+y', '-x'})
    panel = [(-0.37, 0.22), (0.36, 0.22), (0.47, 0.33), (0.47, 2.87), (0.35, 2.99), (-0.36, 2.99), (-0.47, 2.88),
             (-0.47, 1.22), (-0.41, 1.16), (-0.41, 0.74), (-0.47, 0.68), (-0.47, 0.32)]
    for z, h in ((0.142, 0.022), (-0.142, -0.022)):
        raised(g, 'paint', panel, z, h, 0.028)
    box(g, 'metal', 0.566, 0.597, 0, 3.2, -0.158, 0.158, bevel=0.008, skip={'-y', '+y', '-x'})
    for s in (1, -1):
        z0, z1 = sorted((s * 0.142, s * 0.175))
        prism(g, 'metal', [(z0 if s > 0 else z1, 1.28), (s * 0.175, 1.33), (s * 0.175, 1.87), (z0 if s > 0 else z1, 1.92)],
              'x', -0.565, -0.505, bevel=0.01, skip={'s3'})


# ---- plate ------------------------------------------------------------------------------------------------------

PLATE_SEG = 28


@part('plate_base', ground='floor')
def plate_base(g):
    lathe(g, 'metal', [(1.0, 0), (1.0, 0.05), (0.972, 0.079), (0.81, 0.079), (0.772, 0.056)], PLATE_SEG, smooth=50)
    lathe(g, 'brass', [(0.772, 0.056), (0.752, 0.074), (0.722, 0.074), (0.703, 0.058)], PLATE_SEG, smooth=50)
    lathe(g, 'metal', [(0.703, 0.058), (0.701, 0.012)], PLATE_SEG)
    for k in range(6):
        a = math.pi / 2 + k * math.pi / 3
        bolt(g, (0.89 * math.cos(a), 0.079, 0.89 * math.sin(a)), 'y', r=0.052, h=0.019, sides=8)


@part('plate_disc_state')
def plate_disc_state(g):
    lathe(g, 'state', [(0.702, 0.05), (0, 0.05)], PLATE_SEG)


@part('plate_line_state')
def plate_line_state(g):
    lathe(g, 'state', [(0.638, 0.054), (0.612, 0.054)], PLATE_SEG)


# ---- console ----------------------------------------------------------------------------------------------------

HEAD_TILT = math.radians(32)
HEAD_AT = Vector((0, 1.105, 0.012))
HEAD = Matrix.Translation(HEAD_AT) @ Matrix.Rotation(HEAD_TILT, 4, 'X')
# Where the lever, button and segments hang: on the dais in the lower half of the head's face.
CONTROL_Z = 0.085
CONTROL_AT = HEAD @ Vector((0, 0.024, CONTROL_Z))
SCREEN = (0.282, -0.226, -0.092)  # half width, z0, z1 in the head's frame


def pedestal_at(y):
    """Half width and front z of the tapered pedestal at height y."""
    k = (y - 0.14) / (0.93 - 0.14)
    return 0.135 + (0.21 - 0.135) * k, 0.115 + (0.145 - 0.115) * k


@part('console_body', ground='floor')
def console_body(g):
    # Small enough that no corner passes 0.35 m from the middle, so the foot stays by its collision box however the
    # console is turned.
    prism(g, 'metal', octagon(0.27, 0.27, 0.06), 'y', 0, 0.075, bevel=0.018, skip={'cap0'})
    for x in (-0.2, 0.2):
        for z in (-0.2, 0.2):
            bolt(g, (x, 0.075, z), 'y', r=0.036, h=0.017, sides=6)
    prism(g, 'paint', octagon(0.19, 0.165, 0.035), 'y', 0.06, 0.15, bevel=0.016, skip={'cap0'})
    start = g.mark()
    low, high = pedestal_at(0.14), pedestal_at(0.93)
    hexa(g, 'paint',
         [(-low[0], 0.14, -0.11), (low[0], 0.14, -0.11), (low[0], 0.14, low[1]), (-low[0], 0.14, low[1])],
         [(-high[0], 0.93, -0.13), (high[0], 0.93, -0.13), (high[0], 0.93, high[1]), (-high[0], 0.93, high[1])],
         bevel=0.022, skip={'-y'})
    g.cut(start, 'y', 0.26)
    # Raised front panel following the taper, and the dark notch under the head.
    outline = [(-0.06, 0.22), (0.06, 0.22), (0.095, 0.3), (0.145, 0.8), (-0.145, 0.8), (-0.095, 0.3)]
    slope = (0.145 - 0.115) / (0.93 - 0.14)
    lean = Matrix(((1, 0, 0, 0), (0, 1, 0, 0), (0, slope, 1, 0.115 - slope * 0.14), (0, 0, 0, 1)))
    with g.frame(lean):
        raised(g, 'paint', outline, 0.0, 0.016, 0.018)
        raised(g, 'metal', [(-0.085, 0.825), (0.085, 0.825), (0.125, 0.9), (-0.125, 0.9)], 0.0, 0.006, 0.004)
    # Three slits in each side.
    for side in (-1, 1):
        for z in (-0.05, -0.008, 0.034):
            quad(g, 'metal', *[(side * (pedestal_at(y)[0] + 0.004), y, zz) for y, zz in
                               ((0.46, z - 0.01), (0.46, z + 0.01), (0.69, z + 0.01), (0.69, z - 0.01))],
                 (side, -0.1, 0))
    box(g, 'metal', -0.165, 0.165, 0.9, 1.04, -0.11, 0.095, bevel=0.016, skip={'-y'})

    with g.frame(HEAD):
        prism(g, 'metal', octagon(0.355, 0.255, 0.07), 'y', -0.118, -0.082, bevel=0.012, skip={'cap1'})
        prism(g, 'paint', octagon(0.375, 0.275, 0.082), 'y', -0.084, 0.0, bevel=0.022)
        prism(g, 'metal', octagon(0.336, 0.244, 0.06), 'y', -0.002, 0.012, bevel=0.007, skip={'cap0'})
        for x in (-0.3, 0.3):
            for z in (-0.208, 0.208):
                stud(g, (x, 0.012, z), 'y', r=0.022, h=0.011)
        hw, z0, z1 = SCREEN
        prism(g, 'metal', rect(hw + 0.018, (z1 - z0) / 2 + 0.014, 0, (z0 + z1) / 2), 'y', 0.012, 0.027, bevel=0,
              holes=[rect(hw, (z1 - z0) / 2, 0, (z0 + z1) / 2)], skip={'cap0'})
        # The sheet's figure-eight trace, so the screen reads as a display and not a lamp.
        mid = (z0 + z1) / 2
        wave = [(0.17 * math.sin(a), mid + 0.036 * math.sin(2 * a)) for a in (i * math.tau / 14 for i in range(15))]
        for a, b in zip(wave, wave[1:]):
            d = Vector((b[0] - a[0], b[1] - a[1])).normalized() * 0.0045
            quad(g, 'metal', (a[0] - d.y, 0.0185, a[1] + d.x), (b[0] - d.y, 0.0185, b[1] + d.x),
                 (b[0] + d.y, 0.0185, b[1] - d.x), (a[0] + d.y, 0.0185, a[1] - d.x), (0, 1, 0))
        # A chamfered plate for the lever or button, with the lever's slot surround and four screws.
        prism(g, 'metal', octagon(0.176, 0.163, 0.062, 0, CONTROL_Z), 'y', 0.012, 0.024, bevel=0.008, skip={'cap0'})
        for x in (-0.14, 0.14):
            for z in (-0.128, 0.128):
                stud(g, (x, 0.024, CONTROL_Z + z), 'y', r=0.013, h=0.008)
        prism(g, 'metal', octagon(0.078, 0.098, 0.022, 0, CONTROL_Z), 'y', 0.024, 0.035, bevel=0,
              holes=[rect(0.056, 0.07, 0, CONTROL_Z)], skip={'cap0'})
        # Brass knob on the left, a lit key and an orange one on the right.
        lathe(g, 'brass', [(0.048, 0.012), (0.043, 0.022)], 10, (-0.253, 0, 0.082), smooth=30)
        lathe(g, 'brass', [(0.034, 0.012), (0.034, 0.038), (0.026, 0.047), (0, 0.047)], 10, (-0.253, 0, 0.082))
        for mat, z in (('emissive', 0.05), ('orange', 0.13)):
            box(g, mat, 0.224, 0.284, 0.012, 0.032, z - 0.028, z + 0.028, bevel=0.007, skip={'-y'})
        # Dark surround for the light on the back.
        box(g, 'metal', -0.262, 0.262, -0.072, -0.012, -0.281, -0.268, bevel=0.005, skip={'+z'})


@part('console_screen_state')
def console_screen_state(g):
    hw, z0, z1 = SCREEN
    with g.frame(HEAD):
        quad(g, 'state', (-hw, 0.017, z0), (hw, 0.017, z0), (hw, 0.017, z1), (-hw, 0.017, z1), (0, 1, 0))


@part('console_back_state')
def console_back_state(g):
    with g.frame(HEAD):
        box(g, 'state', -0.23, 0.23, -0.056, -0.028, -0.288, -0.28, bevel=0, skip={'+z'})


@part('console_lever', at=CONTROL_AT, tilt=HEAD_TILT)
def console_lever(g):
    # Hinge at the origin, standing out of the face (+y); the game leans it up or down about x.
    profile = [(-0.032, 0.0), (0.032, 0.0), (0.031, 0.078), (0.054, 0.128), (0.048, 0.172), (-0.027, 0.17),
               (-0.04, 0.092)]
    prism(g, 'orange', profile, 'x', -0.056, 0.056, bevel=0.012)
    lathe(g, 'metal', [(0, -0.064), (0.028, -0.064), (0.028, 0.064), (0, 0.064)], 8, (0, 0.006, 0), 'x', smooth=30)


@part('console_button_state', at=CONTROL_AT, tilt=HEAD_TILT)
def console_button_state(g):
    lathe(g, 'state', [(0.13, 0.008), (0.13, 0.022), (0.112, 0.038), (0, 0.045)], 24, smooth=60)


@part('console_segment', at=CONTROL_AT, tilt=HEAD_TILT)
def console_segment(g):
    # One of ten, at twelve o'clock (-z, up the face); the game turns it about the head's normal.
    a0, a1 = math.radians(-90 - 14), math.radians(-90 + 14)
    ring = []
    for r in (0.138, 0.168):
        ring.append([(r * math.cos(a), r * math.sin(a)) for a in (a0, (a0 + a1) / 2, a1)])
    outline = ring[1] + ring[0][::-1]
    prism(g, 'state', outline, 'y', 0.0, 0.012, bevel=0, skip={'cap0', 's3', 's4'})


# ---- laser ------------------------------------------------------------------------------------------------------

LENS_Y = 0.30  # the height of room 6's low beam, so the beam leaves the middle of the lens


@part('laser_post_low', ground='floor')
def laser_post_low(g):
    prism(g, 'metal', octagon(0.16, 0.16, 0.03), 'y', 0, 0.052, bevel=0.017, skip={'cap0'})
    for x in (-0.113, 0.113):
        for z in (-0.113, 0.113):
            hexhead(g, (x, 0.052, z), 'y', r=0.031, h=0.015)
    # A short column with a channel down the front, widening into the head.
    column = [(-0.072, -0.064), (0.064, -0.064), (0.064, -0.042), (0.044, -0.028), (0.044, 0.028), (0.064, 0.042),
              (0.064, 0.064), (-0.072, 0.064)]
    prism(g, 'metal', column, 'y', 0.032, 0.19, bevel=0.009, skip={'cap0', 'cap1'})
    hexa(g, 'metal', [(-0.072, 0.158, -0.064), (0.064, 0.158, -0.064), (0.064, 0.158, 0.064), (-0.072, 0.158, 0.064)],
         [(-0.078, 0.206, -0.097), (0.078, 0.206, -0.097), (0.078, 0.206, 0.097), (-0.078, 0.206, 0.097)],
         bevel=0, skip={'-y', '+y'})
    # The head: the whole lens block, its top edges cut back, with a brass plate on top to catch the eye.
    head = [(-0.09, 0.197), (0.09, 0.197), (0.09, 0.4), (0.062, 0.43), (-0.062, 0.43), (-0.09, 0.4)]
    prism(g, 'metal', head, 'z', -0.11, 0.11, bevel=0.012, skip={'s0'})
    quad(g, 'brass', (-0.044, 0.4312, -0.078), (0.044, 0.4312, -0.078), (0.044, 0.4312, 0.078), (-0.044, 0.4312, 0.078),
         (0, 1, 0))
    for side in (-1, 1):
        quad(g, 'brass', (-0.074, 0.358, side * 0.1112), (0.074, 0.358, side * 0.1112), (0.074, 0.384, side * 0.1112),
             (-0.074, 0.384, side * 0.1112), (0, 0, side))
        # Louvres on the column: each slat leans out at the top and throws a shadow under it.
        for y in (0.078, 0.108, 0.138):
            quad(g, 'metal', (-0.048, y - 0.011, side * 0.0645), (0.032, y - 0.011, side * 0.0645),
                 (0.032, y + 0.007, side * 0.08), (-0.048, y + 0.007, side * 0.08), (0, -0.62, side * 0.78))
    lathe(g, 'brass', [(0.08, 0.09), (0.075, 0.108), (0.061, 0.113), (0.048, 0.098)], 14, (0, LENS_Y, 0), 'x', smooth=60)
    lathe(g, 'metal', [(0.05, 0.096), (0, 0.096)], 14, (0, LENS_Y, 0), 'x')
    for y in (-0.078, 0.078):
        for z in (-0.087, 0.087):
            stud(g, (0.09, LENS_Y + y, z), 'x', r=0.015, h=0.01)


@part('laser_lens_state', at=(0.096, LENS_Y, 0))
def laser_lens_state(g):
    lathe(g, 'state', [(0.049, 0), (0.035, 0.022), (0, 0.031)], 14, axis='x', smooth=70)


@part('laser_post_tall', ground='floor')
def laser_post_tall(g):
    # The -x end of a sheet's frame: its recess faces the sheet (+x). The game turns it round for the other end.
    prism(g, 'metal', octagon(0.1, 0.092, 0.018), 'y', 0, 0.24, bevel=0.015, skip={'cap0'})
    prism(g, 'metal', octagon(0.1, 0.092, 0.018), 'y', 3.13, 3.35, bevel=0.015)
    start = g.mark()
    shaft = [(-0.082, -0.078), (0.085, -0.078), (0.085, -0.052), (0.035, -0.042), (0.035, 0.042), (0.085, 0.052),
             (0.085, 0.078), (-0.082, 0.078)]
    prism(g, 'metal', shaft, 'y', 0.24, 3.13, bevel=0.01, skip={'cap0', 'cap1'})
    g.cut(start, 'y', 0.4)
    g.cut(start, 'y', 2.97)
    for s, axis in ((1, 'z'), (-1, '-z')):
        bolt(g, (-0.01, 0.12, s * 0.092), axis, r=0.028, h=0.008)
        bolt(g, (-0.01, 3.24, s * 0.092), axis, r=0.028, h=0.008)


@part('laser_header')
def laser_header(g):
    # A metre long, stretched by the game. Its underside is a dark channel the grid starts from.
    profile = [(-0.09, 3.19), (-0.056, 3.19), (-0.044, 3.242), (0.044, 3.242), (0.056, 3.19), (0.09, 3.19), (0.09, 3.35),
               (-0.09, 3.35)]
    prism(g, 'metal', profile, 'x', -0.5, 0.5, bevel=0.012, skip={'cap0', 'cap1'})


# ---- energy node --------------------------------------------------------------------------------------------------

ORB_AT = (0, 1.42, 0)  # the ring's foot sits just over the base's collar


@part('node_base', ground='floor')
def node_base(g):
    lathe(g, 'metal', [(0.448, 0), (0.448, 0.082), (0.422, 0.11), (0.33, 0.11)], 22)
    for k in range(6):
        a = math.pi / 6 + k * math.pi / 3
        stud(g, (0.39 * math.cos(a), 0.11, 0.39 * math.sin(a)), 'y', r=0.03, h=0.018)
    # Off-white drum in panels, then the charcoal collar, a brass ring and the neck.
    lathe(g, 'paint', [(0.35, 0.09), (0.35, 0.53)], 22)
    for k in range(5):
        a = math.pi / 2 + (k + 0.5) * 2 * math.pi / 5
        out = (math.cos(a), 0, math.sin(a))
        decal(g, 'metal', (0.3525 * out[0], 0.315, 0.3525 * out[2]), out, (0, 1, 0), 0.016, 0.385)
    lathe(g, 'metal', [(0.374, 0.52), (0.374, 0.61), (0.352, 0.634), (0.25, 0.634)], 22)
    lathe(g, 'brass', [(0.256, 0.634), (0.256, 0.668), (0.234, 0.69), (0.14, 0.69)], 20)
    lathe(g, 'metal', [(0.15, 0.69), (0.115, 0.735), (0.115, 0.9), (0, 0.9)], 18, smooth=40)


@part('node_ring', at=ORB_AT)
def node_ring(g):
    band = [(0.392, -0.022), (0.408, -0.038), (0.454, -0.038), (0.47, -0.022), (0.47, 0.022), (0.454, 0.038),
            (0.408, 0.038), (0.392, 0.022)]
    for a0, a1 in ((90, 256), (-76, 66)):
        arc(g, 'brass', band, a0, a1, 16)
        # The dark measuring band inside (its outer side is hidden in the brass), with its ticks.
        inner = [(0.394, -0.024), (0.352, -0.024), (0.352, 0.024), (0.394, 0.024)]
        for p, q, normal in ((inner[0], inner[1], (0, -1)), (inner[1], inner[2], (-1, 0)), (inner[2], inner[3], (0, 1))):
            angles = [math.radians(a0 + 1.5 + (a1 - a0 - 3) * i / 11) for i in range(12)]
            for t0, t1 in zip(angles, angles[1:]):
                corners = []
                for (r, z), a in ((p, t0), (p, t1), (q, t1), (q, t0)):
                    radial = (math.cos(a) * normal[0], math.sin(a) * normal[0], normal[1])
                    corners.append(g.v((r * math.cos(a), r * math.sin(a), z), radial))
                g.quad(*corners, 'metal')
        for k in range(4):
            a = math.radians(a0 + (a1 - a0) * (k + 0.5) / 4)
            out = Vector((math.cos(a), math.sin(a), 0))
            for s in (1, -1):
                decal(g, 'brass', out * 0.373 + Vector((0, 0, s * 0.0255)), (0, 0, s), out, 0.013, 0.03)
    # Side hinges: a charcoal knuckle and a brass barrel holding the orb's axle.
    for axis in ('x', '-x'):
        lathe(g, 'metal', [(0.022, 0.29), (0.022, 0.362), (0.078, 0.362), (0.078, 0.408)], 14, axis=axis, smooth=30)
        lathe(g, 'brass', [(0.076, 0.406), (0.076, 0.486), (0.056, 0.503), (0, 0.503)], 14, axis=axis)
    # Stem from the base up to the orb, with the brass cup it sits in.
    lathe(g, 'metal', [(0.088, -0.53), (0.088, -0.355)], 16)
    lathe(g, 'brass', [(0.092, -0.362), (0.114, -0.346), (0.114, -0.312), (0.064, -0.288)], 18, smooth=60)


@part('node_orb', at=ORB_AT)
def node_orb(g):
    profile = [(0.3 * math.cos(a), 0.3 * math.sin(a)) for a in (math.radians(-90 + i * 180 / 12) for i in range(13))]
    profile[0], profile[-1] = (0, -0.3), (0, 0.3)
    lathe(g, 'steel', profile, 22, smooth=80)


# ---- reactor ------------------------------------------------------------------------------------------------------
# The machine over room 8's node (ReactorView). The rings are modelled in the XY plane round the origin, like node_ring,
# and the game lays them flat. Each keeps inside its own shell of distances from the origin (outer 1.80..2.16, middle
# 1.28..1.66, inner 0.80..1.16), so they can never touch at any angle. A light strip takes the same steps round as its
# band, or the band's flats would show through it.

OUTER = (1.86, 2.02, 0.12)  # inner radius, outer radius and half depth of a ring's band
OUTER_STEPS = 16  # to a quarter
MID = (1.435, 1.56, 0.07)
INNER = (0.92, 1.02, 0.06)
INNER_STEPS = 44


def chamfered(r0, r1, h, c):
    """A band's (r, z) cross-section with its corners cut by c."""
    return [(r0, -h + c), (r0 + c, -h), (r1 - c, -h), (r1, -h + c), (r1, h - c), (r1 - c, h), (r0 + c, h), (r0, h - c)]


def face_arc(g, mat, p, q, normal, a0, a1, steps):
    """The strip from p to q of an (r, z) outline, swept round as `arc` does. `normal` is (radial, z)."""
    for i in range(steps):
        corners = []
        for (r, z), k in ((p, i), (p, i + 1), (q, i + 1), (q, i)):
            a = math.radians(a0 + (a1 - a0) * k / steps)
            out = (math.cos(a) * normal[0], math.sin(a) * normal[0], normal[1])
            corners.append(g.v((r * math.cos(a), r * math.sin(a), z), out))
        g.quad(*corners, mat)


def about_z(degrees):
    """The frame `degrees` round a ring: x outward, y along the ring, z along its axis."""
    return Matrix.Rotation(math.radians(degrees), 4, 'Z')


@part('reactor_ring_outer')
def reactor_ring_outer(g):
    r0, r1, h = OUTER
    for k in range(4):
        a = 45 + 90 * k
        arc(g, 'metal', chamfered(r0, r1, h, 0.022), a, a + 90, OUTER_STEPS, caps=False)
        # A knuckle hides each joint.
        with g.frame(about_z(a)):
            box(g, 'steel', 1.825, 2.09, -0.14, 0.14, -0.155, 0.155, bevel=0.028)
            for y in (-0.072, 0.072):
                for s, axis in ((1, 'z'), (-1, '-z')):
                    bolt(g, (1.958, y, s * 0.155), axis, r=0.036, h=0.017)
            for z in (-0.075, 0.075):
                bolt(g, (2.09, 0, z), 'x', r=0.036, h=0.017)


@part('reactor_ring_outer_state')
def reactor_ring_outer_state(g):
    r0, _, h = OUTER
    step = 90 / OUTER_STEPS
    for k in range(4):
        a = 45 + 90 * k
        span = (a + step, a + 90 - step, OUTER_STEPS - 2)
        face_arc(g, 'state', (r0 - 0.002, -0.036), (r0 - 0.002, 0.036), (-1, 0), *span)
        for s in (-1, 1):
            face_arc(g, 'state', (1.925, s * (h + 0.002)), (1.957, s * (h + 0.002)), (0, s), *span)


@part('reactor_ring_mid')
def reactor_ring_mid(g):
    r0, r1, h = MID
    a0, a1, steps = 98, 442, 54  # split at the top
    c = 0.018
    # Its inner corners stay sharp: the measuring band covers most of that face.
    arc(g, 'brass', [(r0, -h), (r1 - c, -h), (r1, -h + c), (r1, h - c), (r1 - c, h), (r0, h)], a0, a1, steps)
    inner, z = 1.365, 0.045
    face_arc(g, 'metal', (inner, -z), (r0, -z), (0, -1), a0, a1, steps)
    face_arc(g, 'metal', (inner, -z), (inner, z), (-1, 0), a0, a1, steps)
    face_arc(g, 'metal', (inner, z), (r0, z), (0, 1), a0, a1, steps)
    for k in range(18):
        a = math.radians(a0 + (a1 - a0) * (k + 0.5) / 18)
        out = Vector((math.cos(a), math.sin(a), 0))
        for s in (1, -1):
            decal(g, 'brass', out * 1.4 + Vector((0, 0, s * (z + 0.0015))), (0, 0, s), out, 0.018, 0.045)
    # End caps either side of the split.
    for a in (a0, a1):
        with g.frame(about_z(a)):
            box(g, 'metal', 1.345, 1.575, -0.03, 0.03, -0.082, 0.082, bevel=0.014)
            for s, axis in ((1, 'z'), (-1, '-z')):
                bolt(g, (1.5, 0, s * 0.082), axis, r=0.022, h=0.012)
    # Side hinges, as on the node: a charcoal knuckle and a brass barrel.
    for axis in ('x', '-x'):
        lathe(g, 'metal', [(0, 1.29), (0.032, 1.29), (0.032, 1.36), (0.096, 1.36), (0.096, 1.45), (0, 1.45)], 10,
              axis=axis, smooth=30)
        lathe(g, 'brass', [(0, 1.545), (0.092, 1.545), (0.092, 1.612), (0.066, 1.636), (0, 1.636)], 10, axis=axis)


@part('reactor_ring_inner')
def reactor_ring_inner(g):
    r0, r1, h = INNER
    arc(g, 'steel', chamfered(r0, r1, h, 0.016), 0, 360, INNER_STEPS, caps=False)
    # Six magnet coils, each a charcoal block bound twice in brass.
    for k in range(6):
        with g.frame(about_z(30 + 60 * k)):
            box(g, 'metal', 0.875, 1.07, -0.095, 0.095, -0.088, 0.088, bevel=0.016)
            for y in (-0.048, 0.048):
                box(g, 'brass', 0.869, 1.076, y - 0.015, y + 0.015, -0.094, 0.094, bevel=0, skip={'-y', '+y'})
            for s, axis in ((1, 'z'), (-1, '-z')):
                stud(g, (0.973, 0, s * 0.088), axis, r=0.022, h=0.012)


@part('reactor_ring_inner_state')
def reactor_ring_inner_state(g):
    r = INNER[0] - 0.002
    face_arc(g, 'state', (r, -0.022), (r, 0.022), (-1, 0), 0, 360, INNER_STEPS)


@part('reactor_crown', ground='ceiling')
def reactor_crown(g):
    # Hangs from y = 0: the outlines are (radius, depth under the ceiling).
    lathe(g, 'metal', [(0.74, 0), (0.74, 0.07), (0.7, 0.11), (0.52, 0.11), (0.52, 0.17), (0.49, 0.2), (0.32, 0.2)], 24,
          axis='-y')
    lathe(g, 'steel', [(0.34, 0.19), (0.34, 0.3), (0.31, 0.33), (0.25, 0.33)], 20, axis='-y')
    lathe(g, 'brass', [(0.36, 0.32), (0.36, 0.37), (0.33, 0.4), (0.24, 0.4)], 20, axis='-y')
    # The nozzle the column of light comes out of, with a hollow tip.
    lathe(g, 'metal', [(0.24, 0.39), (0.23, 0.5), (0.17, 0.69), (0.15, 0.75), (0.105, 0.75), (0, 0.69)], 18, axis='-y',
          smooth=40)
    for k in range(4):
        a = math.pi / 4 + k * math.pi / 2
        out = Vector((math.cos(a), 0, math.sin(a)))
        tube(g, 'steel', [out * 0.62 + Vector((0, -0.1, 0)), out * 0.2 + Vector((0, -0.6, 0))], 0.028, 6)
    for k in range(8):
        a = math.pi / 8 + k * math.pi / 4
        hexhead(g, (0.62 * math.cos(a), -0.11, 0.62 * math.sin(a)), '-y', r=0.034, h=0.018)


# ---- furnace and platform -----------------------------------------------------------------------------------------


@part('furnace_base', ground='floor')
def furnace_base(g):
    # Charcoal square for a 2.4 m field: a raised outer frame, a channel the state ring glows in, an inner curb.
    prism(g, 'metal', octagon(1.35, 1.35, 0.09), 'y', 0, 0.079, bevel=0.018, holes=[rect(1.215, 1.215)], skip={'cap0'})
    prism(g, 'metal', rect(1.22, 1.22), 'y', 0, 0.052, bevel=0, holes=[rect(1.02, 1.02)],
          skip={'cap0', 's0', 's1', 's2', 's3', 'h0_0', 'h0_1', 'h0_2', 'h0_3'})
    prism(g, 'metal', rect(1.025, 1.025), 'y', 0, 0.075, bevel=0.013, holes=[rect(0.94, 0.94)], skip={'cap0'})
    for x in (-1.272, 1.272):
        for z in (-1.272, 1.272):
            bolt(g, (x, 0.079, z), 'y', r=0.047, h=0.019, sides=8)


@part('furnace_grate', ground='floor')
def furnace_grate(g):
    quad(g, 'metal', (-0.945, 0.008, -0.945), (0.945, 0.008, -0.945), (0.945, 0.008, 0.945), (-0.945, 0.008, 0.945), (0, 1, 0))
    for i in range(7):
        z = -0.78 + i * 0.26
        box(g, 'metal', -0.945, 0.945, 0.008, 0.052, z - 0.036, z + 0.036, bevel=0.011, skip={'-y', '-x', '+x'})
    for x in (-0.47, 0.47):
        box(g, 'steel', x - 0.028, x + 0.028, 0.04, 0.062, -0.945, 0.945, bevel=0.008, skip={'-y', '-z', '+z'})


@part('platform_deck')
def platform_deck(g):
    # Origin at the middle of the walking surface.
    prism(g, 'metal', octagon(1.5, 1.5, 0.11), 'y', -0.4, -0.045, bevel=0.035)
    prism(g, 'metal', octagon(1.5, 1.5, 0.11), 'y', -0.047, -0.008, bevel=0.012, holes=[rect(1.375, 1.375)], skip={'cap0'})
    for sx in (-1, 1):
        for sz in (-1, 1):
            plate = [(0.014, 0.014), (1.372, 0.014), (1.372, 1.372), (0.014, 1.372)]
            prism(g, 'paint', [(sx * x, sz * z) for x, z in plate], 'y', -0.046, 0.0, bevel=0.013, skip={'cap0'})
            bolt(g, (sx * 1.425, -0.008, sz * 1.425), 'y', r=0.033, h=0.008, sides=8)


# ---- wall trim ----------------------------------------------------------------------------------------------------
# Flat brass details, origin at the middle of the face that goes against the wall.


@part('trim_roundel', ground='wall')
def trim_roundel(g):
    lathe(g, 'brass', [(0.225, 0), (0.222, 0.02), (0.21, 0.03), (0.182, 0.03), (0.172, 0.012)], 32, axis='z', smooth=60)
    lathe(g, 'brass', [(0.104, 0), (0.1, 0.024), (0.066, 0.03), (0.058, 0.012)], 20, axis='z', smooth=60)
    lathe(g, 'brass', [(0.047, 0), (0.044, 0.036), (0.03, 0.046), (0, 0.046)], 14, axis='z', smooth=60)
    for k in range(4):
        a = k * math.pi / 2
        u = Vector((math.cos(a), math.sin(a), 0))
        decal(g, 'metal', u * 0.138 + Vector((0, 0, 0.012)), (0, 0, 1), u, 0.018, 0.082)
        stud(g, u * 0.197 + Vector((0, 0, 0.03)), 'z', r=0.017, h=0.01)


@part('trim_stud', ground='wall')
def trim_stud(g):
    box(g, 'brass', -0.055, 0.055, -0.055, 0.055, 0, 0.022, bevel=0.012, skip={'-z'})
    bolt(g, (0, 0, 0.022), 'z', r=0.03, h=0.012, sides=8)


@part('trim_bracket', ground='wall')
def trim_bracket(g):
    plate = [(-0.06, -0.06), (0.06, -0.06), (0.06, 0.028), (0.028, 0.06), (-0.028, 0.06), (-0.06, 0.028)]
    prism(g, 'brass', plate, 'z', 0, 0.018, bevel=0.01, skip={'cap0'})
    for x in (-0.028, 0.028):
        bolt(g, (x, -0.02, 0.018), 'z', r=0.018, h=0.01, sides=8)


# ---- props: wall ----------------------------------------------------------------------------------------------------
# Back at z = 0, reaching toward +z no further than KIT_CATALOG's depth.


@part('decor_pipe', ground='wall')
def decor_pipe(g):
    at = (0, 0.45, 0.079)

    def turned(mat, profile, seg=16, smooth=40):
        lathe(g, mat, profile, seg, at, 'x', smooth=smooth, phase=math.pi / 16)

    turned('paint', [(0.062, -0.14), (0.062, 0.14)])
    for s in (-1, 1):
        def along(points):
            pts = [(r, s * x) for r, x in points]
            return pts if s > 0 else pts[::-1]

        turned('brass', along([(0.067, 0.135), (0.067, 0.192)]))
        turned('metal', along([(0.05, 0.188), (0.05, 0.234), (0.079, 0.234), (0.079, 0.304), (0.046, 0.304)]),
               smooth=20)
        turned('steel', along([(0.046, 0.3), (0.046, 0.362), (0.034, 0.362)]), smooth=20)
        turned('metal', along([(0.035, 0.35), (0, 0.35)]))
        for k in range(8):
            a = math.pi / 8 + k * math.pi / 4
            y, z = 0.45 + 0.0635 * math.sin(a), 0.079 + 0.0635 * math.cos(a)
            for x, out in ((0.304, 1), (0.234, -1)):
                stud(g, (s * x, y, z), 'x' if s * out > 0 else '-x', r=0.014, h=0.008, sides=5)
        box(g, 'metal', s * 0.21 - 0.02, s * 0.21 + 0.02, 0.41, 0.49, 0, 0.05, bevel=0, skip={'-z'})
    # The seams between the jacket's panels.
    for a in (34, -34):
        r = math.radians(a)
        out = (0, math.sin(r), math.cos(r))
        decal(g, 'metal', (0, 0.45 + 0.0612 * out[1], 0.079 + 0.0612 * out[2]), out, (1, 0, 0), 0.009, 0.262)


@part('decor_elbow', ground='wall')
def decor_elbow(g):
    y, x, z = 0.40, -0.23, 0.195
    bend = 0.11
    path = [(x, y, 0.02), (x, y, z - bend)]
    path += [(x + bend - bend * math.cos(a), y, z - bend + bend * math.sin(a))
             for a in (math.radians(i * 18) for i in range(1, 6))]
    path += [(0.245, y, z)]
    tube(g, 'steel', path, 0.052, 12, caps=False)
    lathe(g, 'metal', [(0.09, 0), (0.09, 0.02), (0.076, 0.032), (0.05, 0.032)], 14, (x, y, 0), 'z', smooth=50)
    for k in range(8):
        a = math.pi / 8 + k * math.pi / 4
        stud(g, (x + 0.071 * math.cos(a), y + 0.071 * math.sin(a), 0.031), 'z', r=0.013, h=0.007, sides=5)
    lathe(g, 'paint', [(0.068, -0.03), (0.068, 0.15)], 14, (0, y, z), 'x')
    for bx in (-0.066, 0.168):
        lathe(g, 'brass', [(0.052, bx - 0.022), (0.074, bx - 0.016), (0.074, bx + 0.022), (0.052, bx + 0.022)], 14,
              (0, y, z), 'x', smooth=20)
    lathe(g, 'metal', [(0.05, 0.235), (0.076, 0.246), (0.076, 0.292), (0.058, 0.308), (0, 0.308)], 14, (0, y, z), 'x',
          smooth=45)


@part('decor_cable', ground='wall')
def decor_cable(g):
    for side in (-1, 1):
        x = side * 0.445
        box(g, 'paint', x - 0.05, x + 0.05, 0.46, 0.64, 0, 0.075, bevel=0.016, skip={'-z'})
        stud(g, (x, 0.615, 0.075), 'z', r=0.018, h=0.01)
        box(g, 'metal', x - 0.053, x + 0.053, 0.49, 0.585, 0.02, 0.082, bevel=0, skip={'-z'})
    for mat, y, sag, z, r in (('metal', 0.565, 0.24, 0.055, 0.018), ('orange', 0.535, 0.15, 0.072, 0.012),
                              ('metal', 0.505, 0.11, 0.035, 0.015)):
        path = [(-0.4 + 0.8 * i / 7, y - sag * (1 - (2 * i / 7 - 1) ** 2), z) for i in range(8)]
        tube(g, mat, path, r, 6, caps=False)


@part('decor_rack', ground='wall')
def decor_rack(g):
    xs, zs = 0.325, (0.026, 0.214)
    # Faces turned to the wall ('-z') are left out: nobody can see them, and the dials need the triangles.
    for x in (-xs, xs):
        for z in zs:
            front = 0.017 if z > 0.1 else 0.022
            box(g, 'metal', x - 0.022, x + 0.022, 0.03, 1.84, z - 0.022, z + front, bevel=0.009, skip={'-z', '-y', '+y'})
            box(g, 'brass', x - 0.025, x + 0.025, 0.0, 0.036, z - 0.025, z + 0.025, bevel=0, skip={'-z', '-y'})
    # Chunky top and bottom rails make the frame; the back pair stays square-edged.
    for y0, y1 in ((1.812, 1.88), (0.058, 0.118)):
        for z, bevel in zip(zs, (0, 0.014)):
            box(g, 'metal', -0.35, 0.35, y0, y1, z - 0.026 if z < 0.1 else z - 0.024, z + 0.026 if z < 0.1 else z + 0.02,
                bevel=bevel, skip={'-z'})
        for x in (-xs, xs):
            box(g, 'metal', x - 0.022, x + 0.022, y0 + 0.008, y1 - 0.006, 0.04, 0.2, bevel=0, skip={'-z', '+z'})
    for x in (-0.318, 0.318):
        for y in (0.088, 1.84):
            prism(g, 'metal', octagon(0.04, 0.04, 0.014, x, y), 'z', 0.188, 0.2365, bevel=0, skip={'cap0'})
            stud(g, (x, y, 0.2365), 'z', r=0.019, h=0.0035)
    # A dark back and sides: pale wall seen through the slots beside the units would break up into dashes.
    box(g, 'metal', -0.303, 0.303, 0.1, 1.83, 0.02, 0.03, bevel=0, skip={'-x', '+x', '-y', '+y', '-z'})
    for x in (-xs, xs):
        box(g, 'metal', x - 0.004, x + 0.004, 0.1, 1.83, 0.03, 0.21, bevel=0, skip={'-y', '+y', '-z', '+z'})
    face = 0.214
    # Sides of a dial's ring and knob: as many as the triangle budget holds.
    seg = 14
    for i in range(5):
        y0 = 0.14 + i * 0.335
        y1 = y0 + 0.292
        mid = (y0 + y1) / 2
        box(g, 'steel', -0.287, 0.287, y0, y1, 0.04, face, bevel=0.012, skip={'-z'})
        box(g, 'metal', -0.305, 0.305, y0 - 0.026, y0 - 0.004, 0.19, 0.225, bevel=0, skip={'-z', '-x', '+x'})
        for sx in (-0.262, 0.262):
            for sy in (y0 + 0.028, y1 - 0.028):
                stud(g, (sx, sy, face), 'z', r=0.011, h=0.006)
        if i in (0, 4):
            for k in range(4):
                decal(g, 'metal', (-0.12, mid - 0.072 + k * 0.048, face + 0.001), (0, 0, 1), (0, 1, 0), 0.22, 0.022)
            for dy in (-0.035, 0.035):
                decal(g, 'metal', (0.135, mid + dy, face + 0.001), (0, 0, 1), (0, 1, 0), 0.16, 0.048)
                with blinking(g, 0.67 if (i, dy) == (4, 0.035) else None):
                    decal(g, 'emissive', (0.135, mid + dy, face + 0.002), (0, 0, 1), (0, 1, 0), 0.14, 0.028)
        elif i == 3:
            for k in range(4):
                decal(g, 'metal', (-0.14, mid - 0.066 + k * 0.044, face + 0.001), (0, 0, 1), (0, 1, 0), 0.2, 0.02)
            # A ring needs its inner wall as well as its outer one, or a side of it vanishes at an angle.
            lathe(g, 'brass', [(0.078, 0), (0.07, 0.012), (0.063, 0)], seg, (0.12, mid, face), 'z', smooth=30)
            lathe(g, 'brass', [(0.046, 0), (0.042, 0.032), (0, 0.034)], seg, (0.12, mid, face), 'z', smooth=40)
        elif i == 2:
            for k in range(4):
                decal(g, 'metal', (-0.2 + k * 0.04, mid, face + 0.001), (0, 0, 1), (0, 1, 0), 0.02, 0.15)
            with blinking(g, 0.07):
                decal(g, 'emissive', (0.01, mid, face + 0.001), (0, 0, 1), (0, 1, 0), 0.085, 0.03)
            for x in (0.11, 0.195):
                hexhead(g, (x, mid, face), 'z', r=0.035, h=0.018)
        else:
            for x in (-0.12, 0.12):
                lathe(g, 'brass', [(0.088, 0), (0.08, 0.014), (0.073, 0)], seg, (x, mid, face), 'z', smooth=30)
                lathe(g, 'brass', [(0.046, 0), (0.04, 0.024), (0, 0.026)], seg, (x, mid, face), 'z', smooth=40)


@part('decor_console', ground='wall')
def decor_console(g):
    # The sheet's switch cabinet with a screen where its lever would be.
    cy = 0.74
    prism(g, 'metal', octagon(0.275, 0.39, 0.085, 0, cy), 'z', 0, 0.07, bevel=0.012, skip={'cap0'})
    inner = octagon(0.17, 0.285, 0.055, 0, cy)
    recessed(g, 'paint', octagon(0.262, 0.376, 0.085, 0, cy), inner, 'z', 0.06, 0.135, 0.038, bevel=0.017, skip={'cap0'})
    prism(g, 'metal', octagon(0.152, 0.268, 0.047, 0, cy), 'z', 0.095, 0.112, bevel=0.007, skip={'cap0'})
    prism(g, 'metal', rect(0.13, 0.15, 0, cy - 0.015), 'z', 0.11, 0.126, bevel=0.006, holes=[rect(0.112, 0.132, 0, cy - 0.015)],
          skip={'cap0'})
    decal(g, 'emissive', (0, cy - 0.015, 0.116), (0, 0, 1), (0, 1, 0), 0.226, 0.266)
    for k, w in enumerate((0.15, 0.1, 0.17, 0.07)):
        decal(g, 'metal', (-0.09 + w / 2, cy + 0.07 - k * 0.045, 0.117), (0, 0, 1), (0, 1, 0), w, 0.012)
    decal(g, 'emissive', (0, cy + 0.2, 0.114), (0, 0, 1), (0, 1, 0), 0.11, 0.028)
    for k in range(3):
        decal(g, 'steel', (0, cy - 0.205 - k * 0.022, 0.113), (0, 0, 1), (0, 1, 0), 0.16, 0.009)
    for x in (-0.2, 0.2):
        for y in (cy - 0.31, cy + 0.31):
            bolt(g, (x, y, 0.135), 'z', r=0.029, h=0.013)
    for side in (-1, 1):
        for k in range(4):
            decal(g, 'metal', (side * 0.264, cy - 0.09 + k * 0.06, 0.092), (side, 0, 0), (0, 1, 0), 0.04, 0.032)


@part('decor_vent', ground='wall')
def decor_vent(g):
    cy = 0.55
    prism(g, 'metal', octagon(0.4, 0.385, 0.09, 0, cy), 'z', 0, 0.024, bevel=0.008, skip={'cap0'})
    prism(g, 'paint', octagon(0.375, 0.36, 0.085, 0, cy), 'z', 0.022, 0.062, bevel=0.015, holes=[ngon(0.262, 14, 0, cy)],
          skip={'cap0'})
    for x in (-0.29, 0.29):
        for y in (cy - 0.275, cy + 0.275):
            bolt(g, (x, y, 0.062), 'z', r=0.025, h=0.011)
    for dy in (-0.1, 0.1):
        box(g, 'metal', -0.265, 0.265, cy + dy - 0.012, cy + dy + 0.012, 0.062, 0.074, bevel=0.006, skip={'-z'})


@part('decor_vent_fan', at=(0, 0.55, 0.04))
def decor_vent_fan(g):
    lathe(g, 'brass', [(0.058, -0.008), (0.05, 0.008), (0, 0.012)], 10, axis='z', smooth=60)
    for k in range(5):
        a = k * 2 * math.pi / 5
        rot = Matrix.Rotation(a, 4, 'Z')
        pts = [rot @ Vector(p) for p in ((0.045, -0.02, -0.006), (0.23, -0.04, -0.008), (0.215, 0.075, 0.006),
                                          (0.045, 0.025, 0.004))]
        n = (pts[1] - pts[0]).cross(pts[3] - pts[0]).normalized()
        quad(g, 'steel', *pts, n)


@part('decor_conduit', ground='wall')
def decor_conduit(g):
    box(g, 'metal', -0.59, 0.59, 0.485, 0.575, 0, 0.06, bevel=0.018, skip={'-z'})
    for x in (-0.53, 0.53):
        box(g, 'brass', x - 0.028, x + 0.028, 0.47, 0.59, 0, 0.07, bevel=0.009, skip={'-z'})
    recessed(g, 'paint', octagon(0.22, 0.145, 0.045, 0, 0.485), rect(0.15, 0.07, 0, 0.485), 'z', 0, 0.1, 0.018,
             bevel=0.014, skip={'cap0'})
    decal(g, 'metal', (0, 0.485, 0.0835), (0, 0, 1), (0, 1, 0), 0.29, 0.13)
    decal(g, 'emissive', (-0.03, 0.51, 0.085), (0, 0, 1), (0, 1, 0), 0.18, 0.024)
    for k in range(3):
        decal(g, 'emissive', (-0.1 + k * 0.05, 0.455, 0.085), (0, 0, 1), (0, 1, 0), 0.024, 0.024)
    for x in (-0.19, 0.19):
        for y in (0.385, 0.585):
            stud(g, (x, y, 0.1), 'z', r=0.014, h=0.009)
    for side in (-1, 1):
        x = side * 0.36
        box(g, 'steel', x - 0.07, x + 0.07, 0.34, 0.41, 0, 0.05, bevel=0.012, skip={'-z'})
        tube(g, 'metal', [(x, 0.41, 0.025), (x, 0.49, 0.025)], 0.016, 6, caps=False)


@part('decor_placard', ground='wall')
def decor_placard(g):
    prism(g, 'metal', octagon(0.224, 0.14, 0.035, 0, 0.69), 'z', 0, 0.014, bevel=0.006, skip={'cap0'})
    prism(g, 'paint', octagon(0.204, 0.122, 0.026, 0, 0.69), 'z', 0.012, 0.022, bevel=0.005, skip={'cap0'})
    decal(g, 'emissive', (-0.02, 0.773, 0.0232), (0, 0, 1), (0, 1, 0), 0.3, 0.036)
    for k, w in enumerate((0.33, 0.24, 0.3, 0.18)):
        decal(g, 'metal', (-0.17 + w / 2, 0.717 - k * 0.04, 0.0232), (0, 0, 1), (0, 1, 0), w, 0.014)
    for x in (-0.178, 0.178):
        stud(g, (x, 0.79, 0.022), 'z', r=0.011, h=0.007)


# ---- fittings: the rooms' large equipment -----------------------------------------------------------------------------
# Laid out by src/render/RoomFittings.js. Back on the wall plane, foot on the floor (the display's own foot is its
# lower edge: the game hangs it).


def trace(g, mat, pts, width, z):
    """A thin line drawn on a face that looks forward: a flat strip along the points (x, y)."""
    for a, b in zip(pts, pts[1:]):
        d = Vector((b[0] - a[0], b[1] - a[1])).normalized() * (width / 2)
        quad(g, mat, (a[0] + d.y, a[1] - d.x, z), (b[0] + d.y, b[1] - d.x, z), (b[0] - d.y, b[1] + d.x, z),
             (a[0] - d.y, a[1] + d.x, z), (0, 0, 1))


def panel(g, mat, x, y, w, h, z):
    """A flat rectangle on a face that looks forward."""
    decal(g, mat, (x, y, z), (0, 0, 1), (0, 1, 0), w, h)


@contextmanager
def moving(g, motion, green=0.0, blue=0.0, extra=0.0):
    """
    Mark the vertices drawn inside for the game to move. The vertex colour's red stays the baked shading, alpha becomes
    the motion's code / 8 (a still vertex has 1) and green and blue its two parameters, 0..1 or functions of the
    vertex's place. `extra` goes on top of alpha: a wave's half width, far below the 1/16 that would change the code.
    """
    def tag(p):
        pair = [f(p) if callable(f) else f for f in (green, blue)]
        assert all(0 <= v <= 1 for v in pair) and 0 <= extra < 0.05, (motion, pair, extra)
        return (*(round(v, 5) for v in pair), MOTION[motion] / 8 + extra)

    old, g.tag = g.tag, tag
    try:
        yield
    finally:
        g.tag = old


def wave(g, x0, step, count, y, amplitude, k, width, z):
    """A sine trace `k` radians per metre, modelled flat at its middle height `y`: the game bends it and runs it along."""
    with moving(g, 'wave', lambda p: 0.5 + math.copysign(amplitude, p.y - y), k / 64, width / 2):
        trace(g, 'emissive', [(x0 + i * step, y) for i in range(count)], width, z)


def bar(g, x, y, w, h, z, seed, motion='bar'):
    """A lit column `h` tall on `y`, which the game shortens: only its top vertices carry the height it can give up."""
    with moving(g, motion, lambda p: h if p.y > y + h / 2 else 0.0, seed):
        panel(g, 'emissive', x, y + h / 2, w, h, z)


def blinking(g, seed):
    """A small lamp that blinks slowly, at a pace `seed` (0..1) sets; None leaves it lit."""
    return nullcontext() if seed is None else moving(g, 'blink', blue=seed)


def louvres(g, x, y, w, h, z, n):
    """Slanted slats over a dark slot, standing just proud of the face at `z`."""
    panel(g, 'metal', x, y, w + 0.02, h + 0.01, z + 0.001)
    pitch = h / n
    for i in range(n):
        top = y + h / 2 - i * pitch
        prism(g, 'paint', [(z, top), (z, top - pitch * 0.34), (z + 0.016, top - pitch * 0.66), (z + 0.016, top - pitch * 0.32)],
              'x', x - w / 2, x + w / 2, bevel=0, skip={'s0'})


def dial(g, x, y, z, r, turn, seg=14):
    """A brass ring round a dark face, with a needle and its hub."""
    lathe(g, 'brass', [(r, 0), (r * 0.91, 0.016), (r * 0.78, 0.004)], seg, (x, y, z), 'z', smooth=35)
    lathe(g, 'metal', [(r * 0.79, 0.005), (0, 0.005)], seg, (x, y, z), 'z')
    a = math.radians(turn)
    with moving(g, 'needle', lambda p: 0.5 + p.x - x, lambda p: 0.5 + p.y - y):
        trace(g, 'paint', [(x, y), (x + math.sin(a) * r * 0.66, y + math.cos(a) * r * 0.66)], r * 0.11, z + 0.0065)
    stud(g, (x, y, z + 0.0065), 'z', r=r * 0.16, h=0.008)


def handle(g, x0, x1, y0, y1, z0, z1):
    """A brass grip."""
    box(g, 'brass', x0, x1, y0, y1, z0, z1, bevel=min(x1 - x0, y1 - y0) * 0.3, skip={'-z'})


@part('decor_bank', ground='wall')
def decor_bank(g):
    cy = 1.055
    box(g, 'metal', -1.075, 1.075, 0, 0.11, 0, 0.245, bevel=0.014, skip={'-z', '-y'})
    outline = octagon(1.1, 0.965, 0.1, 0, cy)
    prism(g, 'metal', outline, 'z', 0, 0.2, bevel=0.012, skip={'cap0'})
    prism(g, 'metal', outline, 'z', 0.198, 0.25, bevel=0.014, holes=[octagon(1.02, 0.885, 0.06, 0, cy)], skip={'cap0'})
    # The crown the runs drop into, with a gland for each dropper (RoomFittings BIG_GROUPS).
    box(g, 'metal', -1.03, 1.03, 2.015, 2.07, 0, 0.27, bevel=0.016, skip={'-z'})
    for x in (-0.62, 0.62):
        lathe(g, 'brass', [(0.064, 0), (0.064, 0.02), (0.05, 0.03), (0, 0.03)], 12, (x, 2.07, 0.16), smooth=35)
    z = 0.228
    face = 0.198

    def door(x, y0, y1, hw=0.33):
        prism(g, 'paint', octagon(hw, (y1 - y0) / 2, 0.04, x, (y0 + y1) / 2), 'z', face, z, bevel=0.012, skip={'cap0'})

    # Left: a tall door with a raised panel over its louvres.
    door(-0.69, 0.17, 1.94)
    raised(g, 'paint', [(-0.93, 0.85), (-0.45, 0.85), (-0.45, 1.72), (-0.53, 1.8), (-0.93, 1.8)], z, 0.012, 0.022)
    louvres(g, -0.69, 0.49, 0.42, 0.36, z, 6)
    panel(g, 'emissive', -0.69, 1.877, 0.22, 0.026, z + 0.002)
    handle(g, -0.425, -0.39, 1.02, 1.24, z, 0.262)
    # Middle: screen, dials, two drawers.
    door(0, 1.27, 1.94)
    prism(g, 'metal', octagon(0.28, 0.235, 0.05, 0, 1.63), 'z', z - 0.002, 0.252, bevel=0.008,
          holes=[rect(0.235, 0.185, 0, 1.63)], skip={'cap0'})
    panel(g, 'metal', 0, 1.63, 0.48, 0.38, z + 0.002)
    for k in range(1, 4):
        panel(g, 'steel', 0, 1.445 + k * 0.092, 0.44, 0.0035, z + 0.0028)
    wave(g, -0.2, 0.025, 17, 1.66, 0.05, 21, 0.01, z + 0.004)
    for k, h in enumerate((0.05, 0.085, 0.035, 0.065)):
        bar(g, -0.15 + k * 0.045, 1.47, 0.024, h, z + 0.004, k * 0.618 % 1)
    for x, seed in ((-0.19, 0.13), (-0.11, 0.52)):
        with blinking(g, seed):
            panel(g, 'emissive', x, 1.332, 0.045, 0.022, z + 0.002)
    for x in (0.11, 0.19):
        stud(g, (x, 1.332, z), 'z', r=0.022, h=0.012)
    door(0, 0.82, 1.24)
    for x, turn in ((-0.2, -50), (0, 20), (0.2, 65)):
        dial(g, x, 1.03, z, 0.078, turn)
    door(0, 0.17, 0.79)
    for y in (0.345, 0.625):
        raised(g, 'paint', octagon(0.27, 0.11, 0.03, 0, y), z, 0.01, 0.014)
        handle(g, -0.085, 0.085, y + 0.03, y + 0.06, z + 0.008, 0.262)
    # Right: an indicator panel over a cupboard.
    door(0.69, 1.27, 1.94)
    prism(g, 'metal', octagon(0.235, 0.21, 0.045, 0.69, 1.64), 'z', z - 0.002, z + 0.01, bevel=0.006, skip={'cap0'})
    for k, w in enumerate((0.33, 0.21, 0.28)):
        with blinking(g, 0.81 if k == 1 else None):
            panel(g, 'emissive', 0.69 - (0.34 - w) / 2, 1.755 - k * 0.07, w, 0.024, z + 0.011)
    for x in (0.59, 0.69, 0.79):
        lathe(g, 'brass', [(0.03, 0), (0.024, 0.022), (0, 0.022)], 10, (x, 1.52, z + 0.01), 'z', smooth=30)
    panel(g, 'steel', 0.69, 1.345, 0.3, 0.035, z + 0.002)
    door(0.69, 0.17, 1.24)
    raised(g, 'paint', [(0.53, 0.27), (0.93, 0.27), (0.93, 0.8), (0.45, 0.8), (0.45, 0.35)], z, 0.012, 0.022)
    louvres(g, 0.69, 1.03, 0.42, 0.2, z, 4)
    handle(g, 0.39, 0.425, 0.86, 1.08, z, 0.262)
    for x in (-1.06, 1.06):
        for y in (0.24, 1.87):
            hexhead(g, (x, y, 0.25), 'z', r=0.027, h=0.014)
    for x in (-0.345, 0.345):
        for y in (0.133, 1.978):
            hexhead(g, (x, y, 0.25), 'z', r=0.027, h=0.014)


# Half round upright vessels, one either side of the middle: their centres, their radius.
TANK_X, TANK_R = 0.31, 0.25


@part('decor_tanks', ground='wall')
def decor_tanks(g):
    prism(g, 'metal', [(-0.65, 0), (0.65, 0), (0.65, 0.22), (0.57, 0.3), (-0.57, 0.3), (-0.65, 0.22)], 'y', 0, 0.2,
          bevel=0.02, skip={'s0', 'cap0'})
    for x in (-0.5, -0.12, 0.12, 0.5):
        hexhead(g, (x, 0.1, 0.3), 'z', r=0.026, h=0.012) if abs(x) < 0.3 else bolt(g, (x, 0.1, 0.3), 'z', r=0.03, h=0.012)
    # A backboard ties the two into one unit.
    prism(g, 'metal', octagon(0.62, 0.87, 0.14, 0, 1.05), 'z', 0, 0.028, bevel=0.008, skip={'cap0'})
    r = TANK_R

    def half(mat, x, profile, smooth=45):
        lathe(g, mat, profile, 11, (x, 0, 0.002), smooth=smooth, sweep=math.pi)

    for x in (-TANK_X, TANK_X):
        half('metal', x, [(r + 0.028, 0.2), (r + 0.028, 0.25), (r, 0.272)])
        half('paint', x, [(r, 0.26), (r, 1.72)])
        for y in (0.47, 1.5):
            half('brass', x, [(r - 0.002, y), (r + 0.022, y + 0.016), (r + 0.022, y + 0.052), (r - 0.002, y + 0.068)], 30)
        half('metal', x, [(r, 1.7), (r + 0.028, 1.714), (r + 0.028, 1.76), (r + 0.004, 1.774)], 30)
        half('metal', x, [(r + 0.004, 1.77), (r - 0.022, 1.855), (r - 0.085, 1.925), (r - 0.17, 1.965), (0, 1.978)], 60)
        # The stub a dropper plugs into (RoomFittings BIG_GROUPS).
        lathe(g, 'steel', [(0.05, 1.88), (0.05, 2.115)], 10, (x, 0, 0.16), smooth=40)
        lathe(g, 'brass', [(0.05, 2.105), (0.072, 2.118), (0.072, 2.148), (0.06, 2.16), (0, 2.16)], 12, (x, 0, 0.16), smooth=30)
    # A gauge on the left vessel.
    at = (-TANK_X, 1.14, 0.235)
    lathe(g, 'metal', [(0.098, 0), (0.098, 0.032), (0.086, 0.042)], 16, at, 'z', smooth=30)
    lathe(g, 'brass', [(0.086, 0.04), (0.078, 0.052), (0.068, 0.042)], 16, at, 'z', smooth=30)
    lathe(g, 'paint', [(0.069, 0.043), (0, 0.043)], 16, at, 'z')
    for k in range(5):
        a = math.radians(-100 + k * 50)
        trace(g, 'metal', [(-TANK_X + math.sin(a) * 0.044, 1.14 + math.cos(a) * 0.044),
                           (-TANK_X + math.sin(a) * 0.06, 1.14 + math.cos(a) * 0.06)], 0.007, 0.2793)
    with moving(g, 'needle', lambda p: 0.5 + p.x + TANK_X, lambda p: 0.5 + p.y - 1.14):
        trace(g, 'metal', [(-TANK_X, 1.14), (-TANK_X + 0.035, 1.175)], 0.009, 0.28)
    stud(g, (-TANK_X, 1.14, 0.28), 'z', r=0.013, h=0.008)
    # A narrow lit sight glass on the right one.
    box(g, 'metal', TANK_X - 0.05, TANK_X + 0.05, 0.66, 1.36, 0.22, 0.272, bevel=0.014, skip={'-z'})
    bar(g, TANK_X, 0.71, 0.03, 0.6, 0.2732, 0.0, 'level')
    for k in range(5):
        panel(g, 'metal', TANK_X, 0.79 + k * 0.11, 0.034, 0.006, 0.274)
    for y0, y1 in ((0.64, 0.7), (1.32, 1.38)):
        box(g, 'brass', TANK_X - 0.056, TANK_X + 0.056, y0, y1, 0.24, 0.286, bevel=0.012, skip={'-z'})
    # A valve between the two.
    lathe(g, 'brass', [(0.052, 0.04), (0.046, 0.058), (0.036, 0.042)], 12, (0, 0.85, 0), 'z', smooth=30)
    for a in (0, 90):
        d = (math.cos(math.radians(a)) * 0.044, math.sin(math.radians(a)) * 0.044)
        trace(g, 'brass', [(-d[0], 0.85 - d[1]), (d[0], 0.85 + d[1])], 0.009, 0.049)
    tube(g, 'steel', [(-0.1, 0.85, 0.034), (0.1, 0.85, 0.034)], 0.018, 6, caps=False)


@part('decor_display', ground='wall')
def decor_display(g):
    cy = 0.5
    recessed(g, 'metal', octagon(0.95, 0.5, 0.11, 0, cy), octagon(0.875, 0.415, 0.065, 0, cy), 'z', 0, 0.066, 0.03,
             bevel=0.014, skip={'cap0'})
    z = 0.0366
    for k in range(1, 8):
        panel(g, 'steel', -0.875 + k * 0.219, cy, 0.0035, 0.8, z)
    for k in range(1, 4):
        panel(g, 'steel', 0, cy - 0.415 + k * 0.2075, 1.72, 0.0035, z + 0.0002)
    wave(g, -0.82, 0.047, 24, 0.66, 0.135, 8.6, 0.011, z + 0.0012)
    wave(g, -0.82, 0.047, 24, 0.66, 0.075, 8.6, 0.006, z + 0.0014)
    for k, h in enumerate((0.11, 0.19, 0.14, 0.24, 0.17, 0.09)):
        bar(g, 0.44 + k * 0.07, 0.16, 0.03, h, z + 0.001, k * 0.618 % 1)
    trace(g, 'emissive', [(x, 0.25 + (0.06 if i % 4 in (1, 2) else 0)) for i, x in enumerate((-0.8, -0.68, -0.68, -0.54, -0.54,
          -0.4, -0.4, -0.22, -0.22, -0.06, -0.06, 0.14, 0.14, 0.3))], 0.008, z + 0.001)
    for k, w in enumerate((0.26, 0.17, 0.22)):
        panel(g, 'emissive', 0.42 + w / 2, 0.82 - k * 0.05, w, 0.014, z + 0.001)
    for x in (-0.885, 0.885):
        for y in (0.085, 0.915):
            hexhead(g, (x, y, 0.066), 'z', r=0.024, h=0.014)
    panel(g, 'emissive', 0, 0.042, 0.16, 0.018, 0.0665)


@part('decor_cabinet', ground='wall')
def decor_cabinet(g):
    box(g, 'metal', -0.43, 0.43, 0, 0.11, 0, 0.228, bevel=0.012, skip={'-z', '-y'})
    prism(g, 'metal', octagon(0.45, 0.905, 0.085, 0, 0.995), 'z', 0, 0.2, bevel=0.016, skip={'cap0'})
    z = 0.232
    # The door, with the sheet's one big cut corner.
    door = [(-0.37, 0.19), (0.37, 0.19), (0.37, 1.68), (0.25, 1.8), (-0.37, 1.8)]
    prism(g, 'paint', door, 'z', 0.198, z, bevel=0.014, skip={'cap0'})
    raised(g, 'paint', [(-0.27, 0.72), (0.25, 0.72), (0.25, 1.4), (0.17, 1.48), (-0.27, 1.48)], z, 0.012, 0.024)
    louvres(g, -0.02, 0.44, 0.5, 0.3, z, 5)
    prism(g, 'metal', octagon(0.2, 0.075, 0.022, -0.08, 1.635), 'z', z - 0.002, z + 0.008, bevel=0.004, skip={'cap0'})
    for k, w in enumerate((0.3, 0.2)):
        with blinking(g, 0.34 if k == 1 else None):
            panel(g, 'emissive', -0.23 + w / 2, 1.662 - k * 0.052, w, 0.022, z + 0.009)
    # Latches on the right, hinges on the left.
    for y in (0.82, 1.3):
        box(g, 'brass', 0.29, 0.39, y - 0.035, y + 0.035, z - 0.002, 0.25, bevel=0.008, skip={'-z'})
        handle(g, 0.315, 0.345, y - 0.055, y + 0.055, 0.248, 0.262)
    for y in (0.4, 1.02, 1.6):
        box(g, 'brass', -0.405, -0.362, y - 0.07, y + 0.07, 0.198, z + 0.012, bevel=0.012, skip={'-z'})
    for x in (-0.405, 0.405):
        for y in (0.175, 1.815):
            hexhead(g, (x, y, 0.2), 'z', r=0.024, h=0.014)


@part('decor_bench_unit', ground='wall')
def decor_bench_unit(g):
    box(g, 'metal', -0.86, 0.86, 0, 0.11, 0, 0.245, bevel=0, skip={'-z', '-y', '+y'})
    box(g, 'metal', -0.88, 0.88, 0.095, 0.87, 0, 0.25, bevel=0.016, skip={'-z'})
    for x, w in ((-0.58, 0.265), (0, 0.275), (0.58, 0.265)):
        prism(g, 'paint', octagon(w, 0.355, 0.035, x, 0.48), 'z', 0.248, 0.274, bevel=0.012, skip={'cap0'})
    # Doors at the ends, three drawers in the middle.
    for x, side in ((-0.58, 1), (0.58, -1)):
        louvres(g, x, 0.27, 0.34, 0.16, 0.274, 2)
        raised(g, 'paint', octagon(0.19, 0.19, 0.04, x, 0.6), 0.274, 0.01, 0.018)
        handle(g, x + side * 0.215 - 0.016, x + side * 0.215 + 0.016, 0.53, 0.69, 0.274, 0.298)
    for y in (0.245, 0.48, 0.715):
        if y > 0.3:
            panel(g, 'metal', 0, y - 0.118, 0.5, 0.012, 0.2745)
        handle(g, -0.075, 0.075, y + 0.015, y + 0.043, 0.272, 0.298)
    # Worktop.
    prism(g, 'metal', [(-0.9, 0), (0.9, 0), (0.9, 0.27), (0.87, 0.3), (-0.87, 0.3), (-0.9, 0.27)], 'y', 0.865, 0.925,
          bevel=0.014, skip={'s0'})
    top = 0.925
    # An oscilloscope.
    prism(g, 'paint', octagon(0.27, 0.165, 0.05, -0.52, top + 0.162), 'z', 0.02, 0.21, bevel=0.018, skip={'cap0'})
    prism(g, 'metal', octagon(0.165, 0.11, 0.028, -0.6, top + 0.172), 'z', 0.208, 0.228, bevel=0.006,
          holes=[rect(0.135, 0.085, -0.6, top + 0.172)], skip={'cap0'})
    panel(g, 'metal', -0.6, top + 0.172, 0.28, 0.18, 0.2112)
    wave(g, -0.72, 0.03, 9, top + 0.172, 0.048, 30, 0.008, 0.2125)
    for y in (0.235, 0.14):
        lathe(g, 'brass', [(0.034, 0), (0.028, 0.026), (0, 0.026)], 8, (-0.335, top + y, 0.208), 'z', smooth=30)
    with blinking(g, 0.93):
        panel(g, 'emissive', -0.335, top + 0.065, 0.07, 0.022, 0.212)
    # A meter box with two dials.
    prism(g, 'metal', octagon(0.22, 0.12, 0.04, 0.1, top + 0.117), 'z', 0.02, 0.17, bevel=0.014, skip={'cap0'})
    for x, turn in ((0.0, -35), (0.2, 45)):
        dial(g, x, top + 0.135, 0.17, 0.072, turn, 10)
    panel(g, 'emissive', 0.1, top + 0.035, 0.12, 0.018, 0.1712)
    # A stoppered cylinder in a stand: the unit's highest point.
    at = (0.6, 0, 0.14)
    lathe(g, 'metal', [(0.11, top), (0.11, top + 0.05), (0.082, top + 0.066)], 8, at, smooth=30)
    lathe(g, 'paint', [(0.082, top + 0.06), (0.082, top + 0.25)], 8, at, smooth=30)
    lathe(g, 'brass', [(0.082, top + 0.19), (0.094, top + 0.205), (0.082, top + 0.22)], 8, at, smooth=70)
    lathe(g, 'metal', [(0.09, top + 0.245), (0.09, top + 0.3), (0.04, top + 0.325)], 7, at, smooth=35)
    lathe(g, 'brass', [(0.04, top + 0.322), (0.026, 1.28), (0, 1.28)], 8, at, smooth=35)
    panel(g, 'emissive', 0.6, top + 0.125, 0.022, 0.07, 0.2235)


# ---- fittings: the pieces of the pipe runs and cable trays ------------------------------------------------------------
# The straight pipes and drop cables are drawn by the game (FittingRuns.js).


def ring(g, mat, x0, x1, r_in, r_out, at=(0, 0, 0), axis='x', seg=8):
    """A collar round a pipe lying along `axis`, chamfered down to the pipe at both ends."""
    c = min(0.008, (x1 - x0) / 4)
    lathe(g, mat, [(r_in, x0), (r_out, x0 + c), (r_out, x1 - c), (r_in, x1)], seg, at, axis, smooth=25)


# Many of these stand in one room, so they are kept very light.


@part('decor_run_clamp', ground='wall')
def decor_run_clamp(g):
    # Holds the thick pipe (0.21 above, 0.15 out) over the thin one (0.16 out): RoomFittings UPPER and LOWER.
    box(g, 'metal', -0.034, 0.034, -0.085, 0.295, 0, 0.022, bevel=0, skip={'-z'})
    for y, z in ((0, 0.108), (0.21, 0.08)):
        box(g, 'metal', -0.016, 0.016, y - 0.016, y + 0.016, 0.02, z, bevel=0, skip={'-z', '+z'})
    ring(g, 'brass', -0.03, 0.03, 0.05, 0.064, (0, 0, 0.16))
    ring(g, 'brass', -0.036, 0.036, 0.07, 0.084, (0, 0.21, 0.15))
    for y in (-0.052, 0.105):
        stud(g, (0, y, 0.022), 'z', r=0.014, h=0.01)


@part('decor_run_flange')
def decor_run_flange(g):
    for s in (-1, 1):
        sign = 'x' if s > 0 else '-x'
        lathe(g, 'metal', [(0.084, 0.006), (0.084, 0.026), (0.076, 0.032), (0.048, 0.032)], 8, axis=sign, smooth=25)
    lathe(g, 'brass', [(0.07, -0.006), (0.07, 0.006)], 8, axis='x')


@part('decor_run_elbow')
def decor_run_elbow(g):
    # Joins a pipe coming from -x to one leaving toward +z; the origin is where their lines cross.
    bend = 0.12
    path = [(-bend + bend * math.sin(a), 0, bend - bend * math.cos(a)) for a in (i * math.pi / 8 for i in range(5))]
    tube(g, 'metal', path, 0.05, 8, caps=False)
    lathe(g, 'brass', [(0.064, -0.11), (0.064, -0.138), (0.05, -0.145)], 8, axis='x', smooth=25)
    lathe(g, 'brass', [(0.064, 0.11), (0.064, 0.138), (0.05, 0.145)], 8, at=(0, 0, 0), axis='z', smooth=25)


@part('decor_run_tee')
def decor_run_tee(g):
    ring(g, 'metal', -0.09, 0.09, 0.048, 0.066)
    lathe(g, 'brass', [(0.07, -0.014), (0.07, 0.014)], 8, axis='x')
    lathe(g, 'metal', [(0.056, 0.02), (0.056, 0.09), (0.066, 0.097), (0.066, 0.115), (0.04, 0.115)], 8, axis='-y', smooth=25)


# Where the cables lie across a tray: (height over its underside, offset from its middle, radius, material). The drops
# (FittingRuns) and the bend below use the same.
CABLES = ((0.032, -0.095, 0.022, 'metal'), (0.028, -0.04, 0.018, 'paint'), (0.032, 0.022, 0.021, 'metal'),
          (0.026, 0.08, 0.015, 'steel'))


@part('decor_tray')
def decor_tray(g):
    # Two metres of cable ladder, stretched a little to make up a length.
    for s in (-1, 1):
        z0, z1 = sorted((s * 0.162, s * 0.182))
        box(g, 'steel', -1.0, 1.0, 0, 0.05, z0, z1, bevel=0, skip={'-x', '+x'})
    for k in range(4):
        x = -0.75 + k * 0.5
        box(g, 'steel', x - 0.02, x + 0.02, -0.004, 0.01, -0.164, 0.164, bevel=0, skip={'-z', '+z'})
    for y, z, r, mat in CABLES:
        tube(g, mat, [(-1.0, y, z), (1.0, y, z)], r, 5, caps=False)


@part('decor_tray_rod')
def decor_tray_rod(g):
    box(g, 'metal', -0.016, 0.016, -0.02, -0.002, -0.198, 0.198, bevel=0)
    for s in (-1, 1):
        tube(g, 'metal', [(0, -0.004, s * 0.19), (0, 0.3, s * 0.19)], 0.008, 4, caps=False)
        box(g, 'metal', -0.025, 0.025, 0.288, 0.3, *sorted((s * 0.168, s * 0.2)), bevel=0, skip={'+y'})


@part('decor_tray_end')
def decor_tray_end(g):
    box(g, 'metal', -0.018, 0.018, -0.01, 0.068, -0.188, 0.188, bevel=0.007)
    for z in (-0.12, 0.12):
        stud(g, (-0.018, 0.03, z), '-x', r=0.014, h=0.004)


@part('decor_tray_bend')
def decor_tray_bend(g):
    # The cables leave the tray and turn down: from x = 0 toward +x, where the wall is.
    bend = 0.12
    for y, z, r, mat in CABLES:
        path = [(bend * math.sin(a), y - bend + bend * math.cos(a), z) for a in (i * math.pi / 6 for i in range(4))]
        tube(g, mat, path, r, 5, caps=False)
    for s in (-1, 1):
        box(g, 'metal', 0, 0.03, 0, 0.052, *sorted((s * 0.16, s * 0.184)), bevel=0.006, skip={'-x'})


@part('decor_tray_tie')
def decor_tray_tie(g):
    # A strap round the hanging cables.
    box(g, 'metal', -0.03, 0.03, -0.017, 0.017, -0.126, 0.104, bevel=0.006)
    for z in (-0.066, 0.051):
        stud(g, (-0.03, 0, z), '-x', r=0.012, h=0.008)


# ---- props: floor ---------------------------------------------------------------------------------------------------


@part('decor_crate', ground='floor')
def decor_crate(g):
    zc = 0.275
    hx, hz = 0.308, 0.228
    box(g, 'paint', -hx, hx, 0.052, 0.292, zc - hz, zc + hz, bevel=0.012, skip={'+y'})
    box(g, 'metal', -hx + 0.008, hx - 0.008, 0.29, 0.316, zc - hz + 0.008, zc + hz - 0.008, bevel=0, skip={'-y', '+y'})
    box(g, 'paint', -hx, hx, 0.314, 0.44, zc - hz, zc + hz, bevel=0.034, skip={'-y'})
    raised(g, 'paint', [(-0.215, zc - 0.135), (0.215, zc - 0.135), (0.215, zc + 0.07), (0.16, zc + 0.13),
                        (-0.16, zc + 0.13), (-0.215, zc + 0.07)], 0.44, 0.012, 0.018, axis='y')
    raised(g, 'paint', [(-0.11, 0.09), (0.11, 0.09), (0.175, 0.155), (0.175, 0.235), (-0.175, 0.235), (-0.175, 0.155)],
           zc + hz, 0.013, 0.016)
    # Charcoal corners: caps on the lid and feet underneath, joined by an edge strip.
    for sx in (-1, 1):
        for sz in (-1, 1):
            def block(y0, y1, size):
                # The outer vertical edge is cut away; only the top is rounded over.
                cut = 0.035
                corners = [(0.33 - size, 0.25 - size), (0.33, 0.25 - size), (0.33, 0.25 - cut), (0.33 - cut, 0.25),
                           (0.33 - size, 0.25)]
                # Both ends skip the underside: it sits on the floor, or too low to be seen from standing height.
                prism(g, 'metal', [(sx * x, zc + sz * z) for x, z in corners], 'y', y0, y1, bevel=0.016,
                      skip={'cap0'})

            block(0.355, 0.458, 0.105)
            block(0.0, 0.108, 0.102)
            box(g, 'metal', *sorted((sx * 0.27, sx * 0.315)), 0.08, 0.38, *sorted((zc + sz * 0.19, zc + sz * 0.235)),
                bevel=0, skip={'-y', '+y', '-x' if sx > 0 else '+x', '-z' if sz > 0 else '+z'})
            if sz > 0:
                for y in (0.405, 0.054):
                    stud(g, (sx * 0.262, y, zc + 0.25), 'z', r=0.019, h=0.009)
    for x in (-0.14, 0.14):
        box(g, 'brass', x - 0.032, x + 0.032, 0.308, 0.368, zc + hz - 0.004, zc + hz + 0.026, bevel=0.01, skip={'-z'})
        box(g, 'brass', x - 0.026, x + 0.026, 0.238, 0.304, zc + hz - 0.004, zc + hz + 0.02, bevel=0, skip={'-z'})
    for sx in (-1, 1):
        prism(g, 'brass', octagon(0.115, 0.066, 0.022, zc, 0.212), 'x', sx * hx, sx * (hx + 0.022), bevel=0,
              holes=[rect(0.08, 0.035, zc, 0.212)], skip={'cap0' if sx > 0 else 'cap1'})
        decal(g, 'metal', (sx * (hx + 0.002), 0.212, zc), (sx, 0, 0), (0, 1, 0), 0.166, 0.076)
        x0, x1 = sorted((sx * hx, sx * (hx + 0.018)))
        box(g, 'steel', x0, x1, 0.198, 0.226, zc - 0.075, zc + 0.075, bevel=0, skip={'-z', '+z', '-x' if sx > 0 else '+x'})


@part('decor_canister', ground='floor')
def decor_canister(g):
    at = (0, 0, 0.18)

    def turned(mat, profile, smooth=50, seg=16):
        lathe(g, mat, profile, seg, at, smooth=smooth)

    turned('metal', [(0.174, 0), (0.174, 0.082), (0.145, 0.106)])
    turned('paint', [(0.15, 0.085), (0.15, 0.67), (0.12, 0.745), (0.06, 0.766)])
    for y in (0.17, 0.6):
        turned('brass', [(0.148, y), (0.162, y + 0.027), (0.148, y + 0.054)], smooth=80)
    turned('metal', [(0.064, 0.762), (0.064, 0.822), (0.04, 0.822)], smooth=20, seg=16)
    turned('brass', [(0.052, 0.818), (0.056, 0.872), (0.038, 0.9), (0, 0.9)], seg=16)
    box(g, 'metal', -0.042, 0.042, 0.27, 0.55, 0.305, 0.34, bevel=0, skip={'-z'})
    decal(g, 'emissive', (0, 0.41, 0.341), (0, 0, 1), (0, 1, 0), 0.036, 0.23)


@part('decor_pillar', ground='floor')
def decor_pillar(g):
    zc = 0.12
    prism(g, 'metal', octagon(0.138, 0.112, 0.028, 0, zc), 'y', 0, 0.2, bevel=0.018, skip={'cap0'})
    # The shaft runs into the base and the capital, so its hidden ends do not shade the whole length.
    prism(g, 'paint', octagon(0.1, 0.082, 0.032, 0, zc), 'y', 0.15, 1.9, bevel=0, skip={'cap0', 'cap1'})
    for y in (0.34, 1.7):
        prism(g, 'brass', octagon(0.108, 0.09, 0.034, 0, zc), 'y', y, y + 0.045, bevel=0)
    prism(g, 'metal', octagon(0.13, 0.106, 0.028, 0, zc), 'y', 1.86, 2.07, bevel=0.018)
    box(g, 'metal', -0.03, 0.03, 0.52, 1.52, zc + 0.076, zc + 0.094, bevel=0.008, skip={'-z'})
    decal(g, 'emissive', (0, 1.02, zc + 0.0952), (0, 0, 1), (0, 1, 0), 0.022, 0.94)
    for x in (-0.07, 0.07):
        bolt(g, (x, 0.1, zc + 0.112), 'z', r=0.018, h=0.008)
    bolt(g, (0, 1.965, zc + 0.106), 'z', r=0.022, h=0.01)


# ---- props: ceiling ---------------------------------------------------------------------------------------------------
# Hang from y = 0 and reach toward +z from the origin.


@part('decor_duct', ground='ceiling')
def decor_duct(g):
    prism(g, 'paint', [(0.055, -0.19), (0.395, -0.19), (0.415, -0.15), (0.415, -0.02), (0.035, -0.02), (0.035, -0.15)],
          'x', -0.77, 0.77, bevel=0.012, skip={'cap0', 'cap1', 's3'})
    for x in (-0.765, -0.25, 0.25, 0.765):
        prism(g, 'metal', [(0.042, -0.21), (0.408, -0.21), (0.432, -0.165), (0.432, 0), (0.018, 0), (0.018, -0.165)],
              'x', x - 0.035, x + 0.035, bevel=0.009, skip={'s3'})
        for z in (0.1, 0.35):
            stud(g, (x, -0.21, z), '-y', r=0.014, h=0.004)
    for x in (-0.51, 0.0, 0.51):
        decal(g, 'metal', (x, -0.1915, 0.225), (0, -1, 0), (0, 0, 1), 0.3, 0.012)


@part('decor_truss', ground='ceiling')
def decor_truss(g):
    for z0, z1 in ((0.004, 0.034), (0.086, 0.116)):
        box(g, 'metal', -0.66, 0.66, -0.048, -0.012, z0, z1, bevel=0.009, skip={'+y'} if False else ())
    n = 6
    for i in range(n):
        x0, x1 = -0.62 + i * 1.24 / n, -0.62 + (i + 1) * 1.24 / n
        za, zb = (0.03, 0.09) if i % 2 == 0 else (0.09, 0.03)
        a, b = Vector((x0, -0.034, za)), Vector((x1, -0.034, zb))
        side = (b - a).cross(Vector((0, 1, 0))).normalized() * 0.01
        quad(g, 'paint', a - side, b - side, b + side, a + side, (0, -1, 0))
    for x in (-0.678, 0.678):
        box(g, 'brass', x - 0.022, x + 0.022, -0.055, 0.0, 0.0, 0.12, bevel=0.009, skip={'+y'})
    decal(g, 'emissive', (0, -0.0485, 0.019), (0, -1, 0), (0, 0, 1), 0.9, 0.012)


@part('decor_ceiling_vent', ground='ceiling')
def decor_ceiling_vent(g):
    zc = 0.45
    prism(g, 'steel', octagon(0.45, 0.45, 0.035, 0, zc), 'y', -0.032, 0, bevel=0.012, holes=[rect(0.375, 0.375, 0, zc)],
          skip={'cap1'})
    quad(g, 'metal', (-0.38, -0.003, zc - 0.38), (0.38, -0.003, zc - 0.38), (0.38, -0.003, zc + 0.38),
         (-0.38, -0.003, zc + 0.38), (0, -1, 0))
    for i in range(7):
        z = zc - 0.3 + i * 0.1
        with g.frame(Matrix.Translation((0, -0.016, z)) @ Matrix.Rotation(math.radians(24), 4, 'X')):
            box(g, 'steel', -0.376, 0.376, -0.006, 0.004, -0.03, 0.03, bevel=0.003, skip={'+y', '-x', '+x'})
    for x in (-0.412, 0.412):
        for z in (zc - 0.412, zc + 0.412):
            stud(g, (x, -0.032, z), '-y', r=0.018, h=0.008)


# ---- wall clock -----------------------------------------------------------------------------------------------------
# Room 4's (ClockView): origin at its middle, on the wall plane. The hand goes clockwise, as seen from the front, once an
# Echo cycle; 0 s is at the top.

CLOCK_SEG = 36
CLOCK_SECONDS = 15  # CYCLE_SECONDS in src/core/config.js
CLOCK_DIAL_Z = 0.095
CLOCK_PRINT_Z = CLOCK_DIAL_Z + 0.002  # marks, band and plate, clear of the dial


def clock_spot(seconds, r):
    """(x, y) on the dial `seconds` round from the top, `r` out from the middle."""
    a = seconds / CLOCK_SECONDS * 2 * math.pi
    return (r * math.sin(a), r * math.cos(a))


@part('clock_case', ground='wall')
def clock_case(g):
    # A chronometer, outside in: charcoal body, brass bezel, a channel the light sits in, the dial sunk under its lip.
    lathe(g, 'metal', [(1.1, 0), (1.1, 0.088), (1.066, 0.12), (1.018, 0.12)], CLOCK_SEG, axis='z', smooth=40)
    lathe(g, 'brass', [(1.018, 0.12), (1.0, 0.145), (0.952, 0.147), (0.93, 0.122)], CLOCK_SEG, axis='z', smooth=40)
    lathe(g, 'metal', [(0.93, 0.122), (0.93, 0.08), (0.8, 0.08), (0.8, 0.108), (0.782, 0.108), (0.77, CLOCK_DIAL_Z)],
          CLOCK_SEG, axis='z', smooth=30)
    lathe(g, 'paint', [(0.77, CLOCK_DIAL_Z), (0, CLOCK_DIAL_Z)], CLOCK_SEG, axis='z')
    for k in range(12):
        x, y = clock_spot(k * CLOCK_SECONDS / 12, 0.977)
        stud(g, (x, y, 0.1455), 'z', r=0.022, h=0.011, mat='steel')
    # A mark a second, the fives long and thick.
    for s in range(CLOCK_SECONDS):
        inner, width = (0.54, 0.066) if s % 5 == 0 else (0.62, 0.038)
        trace(g, 'metal', [clock_spot(s, inner), clock_spot(s, 0.7)], width, CLOCK_PRINT_Z)
    # The last three seconds, banded along the dial's edge.
    for i in range(8):
        a, b = 12 + 3 * i / 8, 12 + 3 * (i + 1) / 8
        corners = [(*clock_spot(t, r), CLOCK_PRINT_Z) for t, r in ((a, 0.712), (b, 0.712), (b, 0.766), (a, 0.766))]
        quad(g, 'orange', *corners, (0, 0, 1))
    # The seat of the hand's boss, and the maker's plate low on the dial.
    lathe(g, 'brass', [(0.115, CLOCK_DIAL_Z), (0.1, 0.108), (0, 0.108)], 12, axis='z', smooth=40)
    panel(g, 'metal', 0, -0.35, 0.23, 0.085, CLOCK_PRINT_Z)
    panel(g, 'brass', 0, -0.35, 0.15, 0.016, CLOCK_PRINT_Z + 0.002)
    # Four steel clamps over the rim.
    for k in range(4):
        with g.frame(Matrix.Rotation(math.pi / 4 + k * math.pi / 2, 4, 'Z')):
            box(g, 'steel', -0.05, 0.05, 1.028, 1.094, 0.08, 0.134, bevel=0, skip={'-z'})
            stud(g, (0, 1.061, 0.134), 'z', r=0.02, h=0.009)


@part('clock_hand')
def clock_hand(g):
    # Pointing at the top; the game turns it about z. Bold enough to read across the room, with a short tail.
    outline = [(-0.075, -0.25), (0.075, -0.25), (0.085, -0.185), (0.045, -0.115), (0.062, 0.03), (0.028, 0.66),
               (0, 0.7), (-0.028, 0.66), (-0.062, 0.03), (-0.045, -0.115), (-0.085, -0.185)]
    prism(g, 'metal', outline, 'z', 0.112, 0.126, bevel=0.004, skip={'cap0'})
    lathe(g, 'brass', [(0.088, 0.125), (0.081, 0.141), (0.05, 0.149), (0, 0.151)], 16, axis='z', smooth=60)


@part('clock_ring_state')
def clock_ring_state(g):
    # Flat in the channel, proud of its floor. The game lights the share of the cycle still to come.
    lathe(g, 'state', [(0.914, 0.091), (0.816, 0.091)], 2 * CLOCK_SEG, axis='z')


# ---- control room -----------------------------------------------------------------------------------------------------
# What is seen through room 1's observation window (ControlRoomView). Origin at the middle of the opening, on the wall's
# face, +z into room 1, x to the right as room 1 sees it. The control room lies behind the wall (z < 0): its floor is 1.3 m
# above room 1's, and from the floor of room 1 one looks up into it over the sill, so what counts stands high.

WINDOW_HW, WINDOW_HH = 2.0, 1.15  # half of WINDOW.width and height in src/render/ControlWindow.js
WINDOW_REACH = 0.14  # WINDOW.frame
WINDOW_FACE = 0.062  # how far the frame stands off the wall: with its bolts, within WINDOW.depth
LINING = 0.03
WINDOW_BACK = -0.41  # just past the wall's far face
MULLIONS = (-0.657, 0.657)
MULLION_HW = 0.028

CONTROL_HW = 2.6
CONTROL_FLOOR, CONTROL_CEILING = -1.75, 1.45
CONTROL_BACK = -3.4
DESK_TOP = -1.02  # 2.03 m above room 1's floor: just clear of the sill
SCREEN_AT = (0, 0.3, -3.33)  # the big screen's face, which the game draws the plan on


@part('window_frame')
def window_frame(g):
    iw, ih = WINDOW_HW - LINING, WINDOW_HH - LINING
    prism(g, 'metal', octagon(WINDOW_HW + WINDOW_REACH, WINDOW_HH + WINDOW_REACH, 0.09), 'z', 0, WINDOW_FACE,
          bevel=0.018, holes=[rect(iw, ih)], skip={'cap0'})
    # The hole's lining, right through the wall: four faces looking into the opening.
    for y, up in ((-ih, 1), (ih, -1)):
        quad(g, 'metal', (-iw, y, WINDOW_BACK), (iw, y, WINDOW_BACK), (iw, y, 0), (-iw, y, 0), (0, up, 0))
    for x, way in ((-iw, 1), (iw, -1)):
        quad(g, 'metal', (x, -ih, WINDOW_BACK), (x, ih, WINDOW_BACK), (x, ih, 0), (x, -ih, 0), (way, 0, 0))
    for x in MULLIONS:
        box(g, 'metal', x - MULLION_HW, x + MULLION_HW, -ih, ih, -0.16, -0.075, bevel=0.012, skip={'-y', '+y', '-z'})
    # A steel bead round each of the three panes, which hang at z = -0.12.
    edges = [-iw, MULLIONS[0] - MULLION_HW, MULLIONS[0] + MULLION_HW, MULLIONS[1] - MULLION_HW, MULLIONS[1] + MULLION_HW, iw]
    for x0, x1 in zip(edges[::2], edges[1::2]):
        cx, hw = (x0 + x1) / 2, (x1 - x0) / 2
        prism(g, 'steel', rect(hw, ih, cx), 'z', -0.128, -0.092, bevel=0, holes=[rect(hw - 0.018, ih - 0.018, cx)],
              skip={'cap0', 's0', 's1', 's2', 's3'})
    for x in (-(WINDOW_HW + 0.058), WINDOW_HW + 0.058):
        for y in (-(WINDOW_HH + 0.058), WINDOW_HH + 0.058):
            bolt(g, (x, y, WINDOW_FACE), 'z', r=0.03, h=0.016)


def tiled(g, place, normal, us, vs, mat):
    """A face of the control room as a grid of flat cells between the cuts `us` and `vs`; `mat(i, j)` names each one."""
    for i, (u0, u1) in enumerate(zip(us, us[1:])):
        for j, (v0, v1) in enumerate(zip(vs, vs[1:])):
            if mat(i, j):
                quad(g, mat(i, j), place(u0, v0), place(u1, v0), place(u1, v1), place(u0, v1), normal)


def joints(lo, hi, at, width=0.016):
    """The cuts of a wall with a joint at each of `at`: the odd cells are the joints."""
    return [lo, *(j + s * width / 2 for j in at for s in (-1, 1)), hi]


def control_shell(g):
    """Floor, ceiling and walls, seen from inside only. The wall panels are the lab's, but plainer."""
    # A skirting and a rail at the lab's own rail height.
    rows = [CONTROL_FLOOR, CONTROL_FLOOR + 0.13, -0.63, -0.6, CONTROL_CEILING]

    def panelling(i, j):
        return 'metal' if j == 0 else 'steel' if j == 2 or i % 2 else 'paint'

    tiled(g, lambda u, v: (u, v, CONTROL_BACK), (0, 0, 1), joints(-CONTROL_HW, CONTROL_HW, (-1.3, 0, 1.3)), rows, panelling)
    for x, way in ((-CONTROL_HW, 1), (CONTROL_HW, -1)):
        tiled(g, lambda u, v, x=x: (x, v, u), (way, 0, 0), joints(CONTROL_BACK, WINDOW_BACK, (-2.4, -1.4)), rows, panelling)
    xs, zs = [-CONTROL_HW, -1.3, 0, 1.3, CONTROL_HW], [CONTROL_BACK, -2.4, -1.4, WINDOW_BACK]
    tiled(g, lambda u, v: (u, CONTROL_FLOOR, v), (0, 1, 0), xs, zs, lambda i, j: 'steel')
    tiled(g, lambda u, v: (u, CONTROL_CEILING, v), (0, -1, 0), joints(-CONTROL_HW, CONTROL_HW, (-1.3, 0, 1.3)),
          joints(CONTROL_BACK, WINDOW_BACK, (-2.4, -1.4)), lambda i, j: 'steel' if i % 2 or j % 2 else 'paint')
    # The wall with the window in it, round the lining's far end.
    iw, ih = WINDOW_HW - LINING, WINDOW_HH - LINING
    tiled(g, lambda u, v: (u, v, WINDOW_BACK), (0, 0, -1), [-CONTROL_HW, -iw, iw, CONTROL_HW],
          [CONTROL_FLOOR, -ih, ih, CONTROL_CEILING], lambda i, j: None if (i, j) == (1, 1) else 'paint')


def monitor(g, x, turn, seed):
    """
    A slim screen on an arm at the back of the desk, facing the chair's side of it but swung `turn` degrees round, so
    that from room 1 one sees its back and, from one side, some of its lit face.
    """
    z = -0.74
    lathe(g, 'steel', [(0.062, 0), (0.052, 0.014), (0, 0.014)], 8, (x, DESK_TOP, z), 'y')
    tube(g, 'steel', [(x, DESK_TOP, z), (x, DESK_TOP + 0.26, z), (x, DESK_TOP + 0.35, z)], 0.016, 6, caps=False)
    with g.frame(Matrix.Translation((x, 0, z)) @ Matrix.Rotation(math.radians(turn), 4, 'Y')):
        low, high = DESK_TOP + 0.18, DESK_TOP + 0.53
        box(g, 'metal', -0.27, 0.27, low, high, 0.014, 0.05, bevel=0.01)
        box(g, 'steel', -0.07, 0.07, low + 0.1, low + 0.22, -0.004, 0.014, bevel=0.006, skip={'+z'})
        face, mid = 0.0515, (low + high) / 2
        for k, w in enumerate((0.3, 0.19, 0.25)):
            panel(g, 'emissive', -0.22 + w / 2, mid + 0.09 - k * 0.045, w, 0.014, face)
        for k, h in enumerate((0.05, 0.09, 0.065, 0.11, 0.045)):
            bar(g, -0.2 + k * 0.05, mid - 0.13, 0.026, h, face, (seed + k * 0.618) % 1)
        panel(g, 'emissive', 0.14, mid - 0.075, 0.15, 0.1, face)
        panel(g, 'metal', 0.14, mid - 0.075, 0.134, 0.084, face + 0.0006)
        trace(g, 'emissive', [(0.08, mid - 0.09), (0.11, mid - 0.06), (0.14, mid - 0.085), (0.17, mid - 0.055), (0.2, mid - 0.07)],
              0.008, face + 0.0012)


def control_desk(g):
    """The desk along the window, and what was left on it."""
    box(g, 'steel', -2.2, 2.2, DESK_TOP - 0.05, DESK_TOP, -1.08, -0.47, bevel=0.012)
    box(g, 'brass', -2.19, 2.19, DESK_TOP - 0.032, DESK_TOP - 0.016, -0.47, -0.465, bevel=0, skip={'-z'})
    for x in (-1.95, 1.95):
        box(g, 'metal', x - 0.22, x + 0.22, CONTROL_FLOOR, DESK_TOP - 0.05, -1.02, -0.56, bevel=0.012, skip={'-y', '+y'})

    monitor(g, -1.38, 84, 0.13)
    monitor(g, 1.46, -84, 0.57)

    # A mug.
    lathe(g, 'orange', [(0.04, 0), (0.047, 0.115), (0.039, 0.115), (0.036, 0.03), (0, 0.03)], 9, (0.3, DESK_TOP, -0.68), 'y', smooth=60)
    tube(g, 'orange', [(0.34, DESK_TOP + 0.092, -0.68), (0.372, DESK_TOP + 0.082, -0.68), (0.372, DESK_TOP + 0.045, -0.68),
                       (0.338, DESK_TOP + 0.03, -0.68)], 0.008, 4, caps=False)

    # A gooseneck lamp, left on: its shade open below, with the bulb filling it and a lit lip round its edge.
    lathe(g, 'metal', [(0.095, 0), (0.085, 0.026), (0, 0.026)], 9, (0.93, DESK_TOP, -0.82), 'y')
    tube(g, 'brass', [(0.93, DESK_TOP + 0.02, -0.82), (0.94, DESK_TOP + 0.24, -0.83), (0.9, DESK_TOP + 0.4, -0.79),
                      (0.8, DESK_TOP + 0.46, -0.72), (0.71, DESK_TOP + 0.43, -0.68)], 0.013, 5, caps=False)
    at = (0.66, DESK_TOP + 0.3, -0.66)
    lathe(g, 'metal', [(0.11, 0.014), (0.075, 0.09), (0.035, 0.13), (0, 0.13)], 10, at, 'y')
    lathe(g, 'state', [(0.103, 0), (0.11, 0.014)], 10, at, 'y')
    lathe(g, 'state', [(0, 0), (0.103, 0)], 10, at, 'y')

    # A headset, set down.
    for x in (-0.52, -0.34):
        lathe(g, 'metal', [(0.05, 0), (0.05, 0.028), (0.03, 0.045), (0, 0.045)], 8, (x, DESK_TOP, -0.7), 'y')
    tube(g, 'steel', [(-0.52, DESK_TOP + 0.04, -0.7), (-0.5, DESK_TOP + 0.11, -0.7), (-0.43, DESK_TOP + 0.14, -0.7),
                      (-0.36, DESK_TOP + 0.11, -0.7), (-0.34, DESK_TOP + 0.04, -0.7)], 0.011, 5, caps=False)

    # A clipboard and a keyboard.
    with g.frame(Matrix.Translation((-0.04, 0, -0.67)) @ Matrix.Rotation(math.radians(-14), 4, 'Y')):
        box(g, 'paint', -0.11, 0.11, DESK_TOP, DESK_TOP + 0.012, -0.14, 0.14, bevel=0, skip={'-y'})
        box(g, 'brass', -0.045, 0.045, DESK_TOP + 0.012, DESK_TOP + 0.03, -0.135, -0.1, bevel=0, skip={'-y'})
    box(g, 'metal', -1.05, -0.65, DESK_TOP, DESK_TOP + 0.024, -1.02, -0.88, bevel=0.008, skip={'-y'})


def control_screens(g):
    """The screen wall: the big screen (its face is control_plan_state) and six small ones round it."""
    x, y, _ = SCREEN_AT
    box(g, 'metal', x - 1.01, x + 1.01, y - 0.585, y + 0.585, CONTROL_BACK, -3.336, bevel=0.016, skip={'-z'})
    for dx in (-1.01 + 0.045, 1.01 - 0.045):
        for dy in (-0.585 + 0.045, 0.585 - 0.045):
            hexhead(g, (x + dx, y + dy, -3.336), 'z', r=0.018, h=0.01, mat='steel')
    face = -3.337
    screens = ((-1.45, 0.62, 'wave'), (-1.45, 0.1, 'bars'), (1.45, 0.62, 'bars'), (1.45, 0.1, 'wave'),
               (-0.56, -0.54, 'text'), (0.56, -0.54, 'wave'))
    for n, (cx, cy, shows) in enumerate(screens):
        box(g, 'metal', cx - 0.33, cx + 0.33, cy - 0.22, cy + 0.22, CONTROL_BACK, -3.34, bevel=0.014, skip={'-z'})
        # A lit rule just inside the bezel.
        for dx, dy, w, h in ((0, 0.182, 0.58, 0.009), (0, -0.182, 0.58, 0.009), (-0.29, 0, 0.009, 0.356), (0.29, 0, 0.009, 0.356)):
            panel(g, 'emissive', cx + dx, cy + dy, w, h, face)
        if shows == 'wave':
            wave(g, cx - 0.24, 0.04, 13, cy + 0.035, 0.06, 21, 0.012, face + 0.0008)
            for k, w in enumerate((0.21, 0.13)):
                panel(g, 'emissive', cx - 0.24 + w / 2, cy - 0.09 - k * 0.045, w, 0.015, face)
        elif shows == 'bars':
            for k, h in enumerate((0.12, 0.22, 0.16, 0.27, 0.1)):
                bar(g, cx - 0.2 + k * 0.1, cy - 0.135, 0.056, h, face + 0.0008, (n * 0.37 + k * 0.618) % 1)
        else:
            for k, (indent, w) in enumerate(((0, 0.3), (0.05, 0.38), (0.05, 0.22), (0, 0.42), (0.05, 0.17), (0, 0.26))):
                panel(g, 'emissive', cx - 0.24 + indent + w / 2, cy + 0.125 - k * 0.05, w, 0.017, face)


def control_fittings(g):
    """A rack at one side, a shut door at the other, and a cable tray under the ceiling."""
    x = 2.2
    box(g, 'metal', x, CONTROL_HW, CONTROL_FLOOR, 1.0, -3.3, -2.3, bevel=0.016, skip={'-y', '+x'})
    for k in range(9):
        y = -1.46 + k * 0.27
        quad(g, 'steel', (x - 0.002, y, -3.2), (x - 0.002, y, -2.4), (x - 0.002, y + 0.022, -2.4), (x - 0.002, y + 0.022, -3.2),
             (-1, 0, 0))
    for y, z in ((0.82, -2.46), (0.82, -2.56), (0.28, -2.46), (-0.26, -3.05), (-0.26, -2.95), (-0.8, -2.46), (-0.8, -2.56)):
        quad(g, 'emissive', (x - 0.003, y, z), (x - 0.003, y, z - 0.04), (x - 0.003, y + 0.028, z - 0.04), (x - 0.003, y + 0.028, z),
             (-1, 0, 0))

    x = -CONTROL_HW
    for y0, y1, z0, z1, skip in ((CONTROL_FLOOR, 0.33, -2.1, -2.02, {'-x', '-y'}), (CONTROL_FLOOR, 0.33, -3.08, -3.0, {'-x', '-y'}),
                                 (0.33, 0.41, -3.08, -2.02, {'-x'})):
        box(g, 'steel', x, x + 0.04, y0, y1, z0, z1, bevel=0.01, skip=skip)
    quad(g, 'metal', (x + 0.008, CONTROL_FLOOR, -3.0), (x + 0.008, CONTROL_FLOOR, -2.1), (x + 0.008, 0.33, -2.1),
         (x + 0.008, 0.33, -3.0), (1, 0, 0))
    box(g, 'brass', x, x + 0.07, -0.7, -0.655, -2.32, -2.17, bevel=0.008, skip={'-x'})

    for z in (-2.5, -2.16):
        box(g, 'steel', -CONTROL_HW, CONTROL_HW, 1.27, 1.31, z - 0.014, z + 0.014, bevel=0, skip={'-x', '+x'})
    for k in range(9):
        cx = -2.4 + k * 0.6
        box(g, 'steel', cx - 0.016, cx + 0.016, 1.275, 1.292, -2.5, -2.16, bevel=0, skip={'-z', '+z'})
    for cx in (-1.8, 1.8):
        box(g, 'metal', cx - 0.012, cx + 0.012, 1.31, CONTROL_CEILING, -2.34, -2.32, bevel=0, skip={'-y', '+y'})
    for mat, radius, z, sag in (('metal', 0.026, -2.27, 0.0), ('orange', 0.015, -2.4, 0.016)):
        tube(g, mat, [(-CONTROL_HW, 1.34, z), (-1.3, 1.31 + sag, z + 0.02), (0.3, 1.33, z - 0.03), (1.5, 1.31 + sag, z + 0.02),
                      (CONTROL_HW, 1.34, z)], radius, 4, caps=False)


@part('control_room')
def control_room(g):
    control_shell(g)
    control_desk(g)
    control_screens(g)
    control_fittings(g)


@part('control_chair', at=(-0.85, CONTROL_FLOOR, -1.75))
def control_chair(g):
    """A high-backed swivel chair facing the window: y = 0 is the floor, and the origin is on its swivel axis."""
    for k in range(5):
        with g.frame(Matrix.Rotation(k * 2 * math.pi / 5 + 0.3, 4, 'Y')):
            box(g, 'metal', 0.02, 0.29, 0.055, 0.09, -0.024, 0.024, bevel=0, skip={'-x'})
            box(g, 'metal', 0.27, 0.32, 0.0, 0.055, -0.028, 0.028, bevel=0, skip={'-y'})
    lathe(g, 'steel', [(0.036, 0.08), (0.036, 0.47)], 8, (0, 0, 0), 'y')
    prism(g, 'metal', octagon(0.25, 0.23, 0.07), 'y', 0.46, 0.545, bevel=0.025)
    for x in (-0.285, 0.285):
        box(g, 'steel', x - 0.016, x + 0.016, 0.5, 0.72, -0.07, -0.03, bevel=0, skip={'+y'})
        box(g, 'metal', x - 0.038, x + 0.038, 0.72, 0.755, -0.15, 0.12, bevel=0)
    box(g, 'steel', -0.035, 0.035, 0.5, 0.66, -0.275, -0.235, bevel=0)
    # The back and the head rest, which stand dark against the screens.
    prism(g, 'metal', octagon(0.23, 0.35, 0.1, 0, 0.95), 'z', -0.29, -0.215, bevel=0.025)
    for x in (-0.07, 0.07):
        box(g, 'steel', x - 0.008, x + 0.008, 1.29, 1.34, -0.262, -0.244, bevel=0, skip={'-y', '+y'})
    prism(g, 'metal', octagon(0.14, 0.085, 0.045, 0, 1.41), 'z', -0.29, -0.21, bevel=0.025)
    quad(g, 'orange', (-0.13, 1.1, -0.2135), (0.13, 1.1, -0.2135), (0.13, 1.122, -0.2135), (-0.13, 1.122, -0.2135), (0, 0, 1))


@part('control_plan_state', at=SCREEN_AT)
def control_plan_state(g):
    """The big screen's face: the game draws its plan of room 1 on it."""
    panel(g, 'state', 0, 0, 1.9, 1.05, 0)


# ---- hunter dock ------------------------------------------------------------------------------------------------------
# Room 6's Hunter dock (HunterDockView): two bays behind glass, one for a sleeping Hunter and one it has left. Origin at
# the middle of the opening, on the wall's face, +z into the room, x to the right as the room sees it. The numbers are
# DOCK's and BAY's in src/render/HunterDock.js; the bay at +x is the sleeper's.

DOCK_HW, DOCK_HH = 1.45, 0.97  # half of DOCK.width and height
DOCK_REACH = 0.13  # DOCK.frame
DOCK_LINING = 0.05  # DOCK.lining
DOCK_MULLION = 0.12  # DOCK.mullion
BAY_X, BAY_HW, BAY_HH = 0.76, 0.64, 1.04  # BAY.x, half and tall
BAY_BACK, BAY_AXIS = -1.05, -0.62  # BAY.back and axis
BAY_CORE = 0.06  # BAY.core: the height of the sleeper's core over the middle
# The clamp pads' inner radius round the axis: about 3 cm past the widest the sleeper gets beside its core.
PAD_RADIUS = 0.262


@part('dock_frame')
def dock_frame(g):
    inner = DOCK_HH - DOCK_LINING
    sides = (-1, 1)
    prism(g, 'metal', octagon(DOCK_HW + DOCK_REACH, DOCK_HH + DOCK_REACH, 0.09), 'z', 0, WINDOW_FACE, bevel=0.018,
          holes=[rect(BAY_HW, inner, s * BAY_X) for s in sides], skip={'cap0'})
    for s in sides:
        # Each hole's lining, right through the wall: four faces looking into the opening.
        x0, x1 = sorted((s * DOCK_MULLION, s * (DOCK_HW - DOCK_LINING)))
        for y, up in ((-inner, 1), (inner, -1)):
            quad(g, 'metal', (x0, y, WINDOW_BACK), (x1, y, WINDOW_BACK), (x1, y, 0), (x0, y, 0), (0, up, 0))
        for x, way in ((x0, 1), (x1, -1)):
            quad(g, 'metal', (x, -inner, WINDOW_BACK), (x, inner, WINDOW_BACK), (x, inner, 0), (x, -inner, 0), (way, 0, 0))
        # A steel bead round the pane, which hangs at z = -0.12.
        prism(g, 'steel', rect(BAY_HW, inner, s * BAY_X), 'z', -0.128, -0.092, bevel=0,
              holes=[rect(BAY_HW - 0.018, inner - 0.018, s * BAY_X)], skip={'cap0', 's0', 's1', 's2', 's3'})
    for x in (-(DOCK_HW + 0.058), DOCK_HW + 0.058):
        for y in (-(DOCK_HH + 0.058), DOCK_HH + 0.058):
            bolt(g, (x, y, WINDOW_FACE), 'z', r=0.03, h=0.016)
    # A slim lip under the glass.
    box(g, 'steel', -DOCK_HW, DOCK_HW, -DOCK_HH - 0.012, -DOCK_HH + 0.022, WINDOW_FACE, 0.078, bevel=0.007, skip={'-z'})


SEGMENTS = {'0': 'abcdef', '1': 'bc', '2': 'abged'}


def digits(g, text, x, y, z, w=0.056, h=0.1, t=0.012, gap=0.024):
    """Lit seven-segment figures on a face that looks forward, from (x, y) at their bottom left."""
    spots = {'a': (0, h - t, w, h), 'b': (w - t, h / 2, w, h), 'c': (w - t, 0, w, h / 2), 'd': (0, 0, w, t),
             'e': (0, 0, t, h / 2), 'f': (0, h / 2, t, h), 'g': (0, (h - t) / 2, w, (h + t) / 2)}
    for k, figure in enumerate(text):
        left = x + k * (w + gap)
        for name in SEGMENTS[figure]:
            x0, y0, x1, y1 = spots[name]
            panel(g, 'state', left + (x0 + x1) / 2, y + (y0 + y1) / 2, x1 - x0, y1 - y0, z)


def dock_walls(g, cx):
    """A bay's back, sides, floor and ceiling, seen from inside only: pale panels with a few thin steel joints."""
    def panelled(i, j):
        return 'steel' if i % 2 or j % 2 else 'paint'

    x0, x1 = cx - BAY_HW, cx + BAY_HW
    rows = joints(-BAY_HH, BAY_HH, (-0.55,), 0.012)
    tiled(g, lambda u, v: (u, v, BAY_BACK), (0, 0, 1), joints(x0, x1, (cx - 0.36, cx + 0.36), 0.012), rows, panelled)
    for x, way in ((x0, 1), (x1, -1)):
        tiled(g, lambda u, v, x=x: (x, v, u), (way, 0, 0), joints(BAY_BACK, WINDOW_BACK, (-0.78,), 0.012), rows, panelled)
    for y, up in ((-BAY_HH, 1), (BAY_HH, -1)):
        quad(g, 'paint', (x0, y, BAY_BACK), (x1, y, BAY_BACK), (x1, y, WINDOW_BACK), (x0, y, WINDOW_BACK), (0, up, 0))


def dock_lights(g, cx):
    """A slim bar in each front corner, lit toward the bay, and the ring on the back wall round the line of the core."""
    for s in (-1, 1):
        x0, x1 = sorted((cx + s * 0.585, cx + s * 0.612))
        inward = x0 if s > 0 else x1
        y0, y1, z0, z1 = -0.82, 0.74, -0.5, -0.435
        quad(g, 'emissive', (inward, y0, z0), (inward, y0, z1), (inward, y1, z1), (inward, y1, z0), (-s, 0, 0))
        quad(g, 'emissive', (x0, y0, z0), (x1, y0, z0), (x1, y1, z0), (x0, y1, z0), (0, 0, -1))
        quad(g, 'metal', (x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1), (0, 0, 1))
    lathe(g, 'emissive', [(0.45, 0), (0.41, 0)], 24, (cx, BAY_CORE, BAY_BACK + 0.004), 'z')


def dock_pedestal(g, cx):
    """The stand on the floor, with the cup the tail's tip hangs into."""
    at = (cx, -BAY_HH, BAY_AXIS)
    lathe(g, 'metal', [(0.155, 0), (0.085, 0.14)], 8, at, 'y')
    lathe(g, 'steel', [(0.085, 0.14), (0.125, 0.2), (0.125, 0.236), (0.095, 0.236), (0.085, 0.14), (0, 0.14)], 8, at, 'y',
          smooth=20)


def dock_collar(g, cx, opened):
    """The ring round the top tip, on its stem from the ceiling; opened, its two halves stand apart."""
    y = 0.62
    section = [(0.112, 0), (0.142, 0), (0.142, 0.075), (0.112, 0.075)]
    tube(g, 'steel', [(cx, y + 0.07, BAY_AXIS), (cx, BAY_HH, BAY_AXIS)], 0.03, 6, caps=False)
    # arc() sweeps in the XY plane: turned flat, its cross-section's second number is the height.
    flat = Matrix.Rotation(-math.pi / 2, 4, 'X')
    if not opened:
        with g.frame(Matrix.Translation((cx, y, BAY_AXIS)) @ flat):
            arc(g, 'metal', section, 0, 360, 9, smooth=45, caps=False)
        lathe(g, 'steel', [(0, 0.074), (0.112, 0.074)], 9, (cx, y, BAY_AXIS), 'y')
        return
    for s, a0 in ((1, -90), (-1, 90)):
        with g.frame(Matrix.Translation((cx + s * 0.075, y, BAY_AXIS)) @ flat):
            arc(g, 'metal', section, a0, a0 + 180, 4, smooth=50)
    box(g, 'steel', cx - 0.2, cx + 0.2, y + 0.075, y + 0.093, BAY_AXIS - 0.022, BAY_AXIS + 0.022, bevel=0)


def dock_arm(g, cx, s, opened):
    """
    A C-shaped clamp arm from the back wall on side `s` (-1 left, 1 right): shut, its pad curves round the sleeper beside
    the core; opened, it is swung out and up.
    """
    root = (cx + s * 0.48, BAY_CORE, BAY_BACK)
    reach = BAY_AXIS - BAY_BACK
    x, y, z = root
    box(g, 'metal', x - 0.06, x + 0.06, y - 0.08, y + 0.08, z, z + 0.04, bevel=0, skip={'-z'})
    swing = Matrix.Translation(root)
    if opened:
        swing = swing @ Matrix.Rotation(math.radians(s * 9), 4, 'Y') @ Matrix.Rotation(math.radians(-40), 4, 'X')
    with g.frame(swing):
        # Root-local: the axis it closes on stands 0.48 inward and `reach` out.
        if opened:
            path = [(0, 0, 0.03), (0, 0, 0.28), (-s * 0.015, 0, 0.39), (-s * 0.08, 0, reach + 0.02)]
        else:
            path = [(0, 0, 0.03), (0, 0, 0.3), (-s * 0.07, 0, reach - 0.012), (-s * 0.19, 0, reach)]
        tube(g, 'steel', path, 0.028, 5)
        stud(g, (0, 0, path[1][2] + 0.027), 'z', r=0.024, h=0.016)
        centre = -s * 0.48 + (s * 0.14 if opened else 0)
        with g.frame(Matrix.Translation((centre, 0, reach)) @ Matrix.Rotation(-math.pi / 2, 4, 'X')):
            mid = 0 if s > 0 else 180
            outer = PAD_RADIUS + 0.038
            arc(g, 'metal', [(PAD_RADIUS, -0.085), (outer, -0.085), (outer, 0.085), (PAD_RADIUS, 0.085)], mid - 24,
                mid + 24, 3, smooth=30)


def dock_cables(g, cx):
    """What the one now on patrol left hanging from its collar, cut loose."""
    z = BAY_AXIS
    for path in (
            [(cx - 0.14, 0.64, z + 0.03), (cx - 0.185, 0.42, z + 0.06), (cx - 0.17, 0.2, z + 0.08),
             (cx - 0.11, 0.07, z + 0.08), (cx - 0.075, -0.05, z + 0.06)],
            [(cx + 0.14, 0.64, z - 0.04), (cx + 0.15, 0.3, z - 0.02), (cx + 0.165, -0.06, z),
             (cx + 0.21, -0.28, z + 0.02), (cx + 0.29, -0.35, z + 0.04)],
            [(cx - 0.01, 0.7, z - 0.07), (cx - 0.035, 0.2, z - 0.09), (cx - 0.055, -0.24, z - 0.08),
             (cx - 0.035, -0.5, z - 0.05), (cx + 0.02, -0.585, z - 0.01)]):
        tube(g, 'metal', path, 0.014, 4, caps=False)
        # Its torn end.
        end, before = Vector(path[-1]), Vector(path[-2])
        tube(g, 'orange', [end, end + (end - before).normalized() * 0.04], 0.018, 4)


@part('dock_shell')
def dock_shell(g):
    for side, number in ((-1, '01'), (1, '02')):
        cx, opened = side * BAY_X, side < 0
        dock_walls(g, cx)
        dock_lights(g, cx)
        dock_pedestal(g, cx)
        dock_collar(g, cx, opened)
        for s in (-1, 1):
            dock_arm(g, cx, s, opened)
        if opened:
            dock_cables(g, cx)

        # The header inside the top: its lamp and the bay's number.
        z = -0.45
        x0, x1 = cx - BAY_HW, cx + BAY_HW
        quad(g, 'metal', (x0, 0.76, z), (x1, 0.76, z), (x1, BAY_HH, z), (x0, BAY_HH, z), (0, 0, 1))
        quad(g, 'steel', (x0, 0.76, z - 0.05), (x1, 0.76, z - 0.05), (x1, 0.76, z), (x0, 0.76, z), (0, -1, 0))
        a, b, low, high, cut = cx - 0.155, cx - 0.055, 0.828, 0.864, 0.018
        for corner, edge in ((low, ((a + cut, low), (b - cut, low))), (high, ((b - cut, high), (a + cut, high)))):
            mid = (low + high) / 2
            ends = ((a, mid), (b, mid)) if corner == low else ((b, mid), (a, mid))
            quad(g, 'state', (*ends[0], z + 0.004), (*edge[0], z + 0.004), (*edge[1], z + 0.004), (*ends[1], z + 0.004), (0, 0, 1))
        digits(g, number, cx - 0.015, 0.796, z + 0.004)


# ---- crane ------------------------------------------------------------------------------------------------------------
# Room 2's monorail hoist (CraneView). The beam runs along z; its origin is on its axis, at the ceiling, half way along.
# The trolley and the load have the swing's pivot under the trolley as theirs, x across the beam. All of it is seen from
# below, so what faces the ceiling is left open.

CRANE_PIVOT = 4.4  # CRANE.pivot in src/render/CraneView.js
CRANE_HALF_BEAM = 5.3  # half of CRANE.beam.length
CRANE_BEAM = (-0.38, -0.14)  # the beam's underside and top below the ceiling: 4.62 and 4.86 m over the floor
FLANGE_HW, FLANGE_T, WEB_HW = 0.08, 0.025, 0.015
WHEEL_Y = 0.29  # the trolley's axles, over the pivot: the wheels stand on the lower flange
PALLET = (-1.11, -1.035)  # CRANE.pallet's underside and top, from the pivot
SLING = (0.54, 0.46)  # where the slings come down to the pallet, just outside the crate however it is turned


@part('crane_rail', ground='ceiling')
def crane_rail(g):
    low, high = CRANE_BEAM
    end = CRANE_HALF_BEAM - 0.02
    profile = [(-FLANGE_HW, low), (FLANGE_HW, low), (FLANGE_HW, low + FLANGE_T), (WEB_HW, low + FLANGE_T),
               (WEB_HW, high - FLANGE_T), (FLANGE_HW, high - FLANGE_T), (FLANGE_HW, high), (-FLANGE_HW, high),
               (-FLANGE_HW, high - FLANGE_T), (-WEB_HW, high - FLANGE_T), (-WEB_HW, low + FLANGE_T),
               (-FLANGE_HW, low + FLANGE_T)]
    # An I-beam between its end plates. What only the ceiling could see of it is not drawn.
    prism(g, 'metal', profile, 'z', -end, end, bevel=0, skip={'cap0', 'cap1', 's2', 's6', 's10'})
    for s in (-1, 1):
        # A plate bolted to each wall, under the cornice and over the pipes, and a fin under the beam's end.
        box(g, 'metal', -0.13, 0.13, -0.44, -0.13, *sorted((s * end, s * CRANE_HALF_BEAM)), bevel=0,
            skip={'+z' if s > 0 else '-z'})
        for x in (-0.1, 0.1):
            for y in (-0.415, -0.155):
                stud(g, (x, y, s * end), '-z' if s > 0 else 'z', r=0.02, h=0.012)
        prism(g, 'metal', [(s * end, low), (s * (end - 0.16), low), (s * end, -0.44)], 'x', -0.012, 0.012, bevel=0)
        # End stops on the lower flange, as high as the axles.
        stop = s * (CRANE_HALF_BEAM - 0.4)
        box(g, 'brass', -0.075, 0.075, low + FLANGE_T, low + 0.07, stop - 0.03, stop + 0.03, bevel=0, skip={'-y'})
    # Four hangers: a plate on the ceiling, two rods and a clamp over the top flange.
    for z in (-3.7, -1.3, 1.1, 3.5):
        box(g, 'steel', -0.1, 0.1, -0.014, 0, z - 0.07, z + 0.07, bevel=0, skip={'+y'})
        for x in (-0.055, 0.055):
            tube(g, 'steel', [(x, -0.014, z), (x, high + 0.012, z)], 0.011, 3, caps=False)
        box(g, 'metal', -0.098, 0.098, high, high + 0.014, z - 0.045, z + 0.045, bevel=0)


@part('crane_trolley')
def crane_trolley(g):
    side = [(-0.24, 0.06), (-0.2, 0.02), (0.2, 0.02), (0.24, 0.06), (0.24, 0.3), (0.18, 0.34), (-0.18, 0.34),
            (-0.24, 0.3)]
    for s in (-1, 1):
        sign = 'x' if s > 0 else '-x'
        # A side plate outside the flange, two wheels inside it on the flange, their axle bolts and a brass plate.
        prism(g, 'metal', side, 'x', *sorted((s * 0.092, s * 0.11)), bevel=0)
        for z in (-0.17, 0.17):
            lathe(g, 'steel', [(0, -0.016), (0.045, -0.016), (0.045, 0.016), (0, 0.016)], 8,
                  (s * 0.053, WHEEL_Y, z), 'x', smooth=40)
            stud(g, (s * 0.11, WHEEL_Y, z), sign, r=0.022, h=0.014)
        decal(g, 'brass', (s * 0.1105, 0.17, 0), (s, 0, 0), (0, 1, 0), 0.14, 0.07)
    box(g, 'metal', -0.092, 0.092, 0.1, 0.18, -0.17, 0.17, bevel=0, skip={'-x', '+x'})
    # The hoist drum, low between the plates.
    lathe(g, 'steel', [(0, -0.092), (0.072, -0.092), (0.072, -0.078), (0.058, -0.078), (0.058, 0.078), (0.072, 0.078),
                       (0.072, 0.092), (0, 0.092)], 8, (0, 0.03, 0), 'x', smooth=30)
    # The motor on one side, with cooling fins under it and an orange end, and the gearbox on the other.
    box(g, 'metal', 0.11, 0.34, -0.02, 0.14, -0.1, 0.1, bevel=0.014, skip={'-x'})
    for k in range(3):
        box(g, 'steel', 0.14 + 0.065 * k, 0.175 + 0.065 * k, -0.036, -0.02, -0.085, 0.085, bevel=0, skip={'+y'})
    lathe(g, 'orange', [(0.072, 0), (0.06, 0.03), (0, 0.042)], 10, (0.34, 0.06, 0), 'x', smooth=45)
    box(g, 'metal', -0.25, -0.11, -0.01, 0.13, -0.08, 0.08, bevel=0.014, skip={'+x'})
    # The lamp's seat.
    lathe(g, 'steel', [(0.052, 0), (0.052, 0.012), (0.04, 0.012)], 8, (-0.18, -0.01, 0), '-y', smooth=30)


def webbing(g, mat, path, across, width):
    """A flat strap along `path`, its width running `across`: both its faces, as it is too thin to show an edge."""
    half = Vector(across).normalized() * (width / 2)
    for a, b in zip(path, path[1:]):
        a, b = Vector(a), Vector(b)
        normal = (b - a).cross(half).normalized()
        for n in (normal, -normal):
            quad(g, mat, a - half, b - half, b + half, a + half, n)


@part('crane_load')
def crane_load(g):
    under, top = PALLET
    # Two cables off the drum, the orange hook block and its hook.
    for x in (-0.055, 0.055):
        tube(g, 'steel', [(x, 0, 0), (x, -0.1, 0)], 0.008, 3, caps=False)
    box(g, 'orange', -0.085, 0.085, -0.175, -0.095, -0.05, 0.05, bevel=0.016)
    for s in (-1, 1):
        stud(g, (0, -0.135, s * 0.05), 'z' if s > 0 else '-z', r=0.024, h=0.012)
    tube(g, 'steel', [(0, -0.175, 0), (0, -0.19, 0), (0.018, -0.205, 0), (0, -0.222, 0), (-0.018, -0.21, 0)], 0.008, 4)
    # A strap to each corner: out over the crate's lid to just past its edge, then down its side to a steel lug.
    sx_, sz_ = SLING
    for sx in (-1, 1):
        for sz in (-1, 1):
            x, z = sx * sx_, sz * sz_
            webbing(g, 'orange', [(0, -0.2, 0), (x, -0.372, z), (x, top + 0.015, z)], (-z, 0, x), 0.042)
            box(g, 'steel', x - 0.024, x + 0.024, top, top + 0.032, z - 0.024, z + 0.024, bevel=0, skip={'-y'})
            stud(g, (x + sx * 0.024, top + 0.016, z), 'x' if sx > 0 else '-x', r=0.013, h=0.008)
    # The pallet: a pale deck, three charcoal runners under it, four steel slats across those, and a brass plate.
    box(g, 'paint', -0.575, 0.575, top - 0.023, top, -0.495, 0.495, bevel=0)
    for c in (-0.44, 0, 0.44):
        box(g, 'metal', -0.565, 0.565, under + 0.014, top - 0.023, c - 0.045, c + 0.045, bevel=0, skip={'+y'})
    for x in (-0.47, -0.16, 0.16, 0.47):
        # A slat's outline is (x, z), extruded upward; its ends are cut back at the corners.
        prism(g, 'steel', octagon(0.055, 0.495, 0.02, x), 'y', under, under + 0.014, bevel=0, skip={'cap1'})
    box(g, 'brass', -0.09, 0.09, under + 0.007, under + 0.014, -0.035, 0.035, bevel=0, skip={'+y'})
    for x in (-0.07, 0.07):
        stud(g, (x, under + 0.007, 0), '-y', r=0.012, h=0.006)


@part('crane_beacon_state')
def crane_beacon_state(g):
    # A small dome under the gearbox, pointing down.
    lathe(g, 'state', [(0.04, 0), (0.038, 0.022), (0.024, 0.042), (0, 0.05)], 8, (-0.18, -0.022, 0), '-y', smooth=70)


# ---- vault ------------------------------------------------------------------------------------------------------------
# Room 3's vault surround (VaultView) on one face of the wall: x across the doorway, y up from the floor, z out of the
# wall. Modelled round the laser's opening, 2.4 x 3.2 m; nothing comes within 4 cm of it. The jaws are modelled shut, the
# side one as the right-hand one (the game mirrors it for the left); they slide 0.15 m away from the doorway, over a bed
# with a lit channel and in under a deeper keeper, their bolts running through collars on it.

VAULT_IN = (1.24, 3.24)  # half the opening's width and its height, with VAULT.margin, of src/render/VaultView.js
VAULT_OUT = (2.05, 4.0, 0.4)  # VAULT.half, .top and .chamfer
VAULT_BOLT_Z, VAULT_BOLT_R = 0.135, 0.052
VAULT_BOLTS_Y = (0.75, 2.3)  # the side jaws' bolts
VAULT_BOLTS_X = (-0.62, 0.62)  # the top jaw's
VAULT_JAW_Z = (0.085, 0.14)


def vault_arch(d):
    """The outline `d` inside the outer one, from the right foot over the top to the left foot: (x, y) points."""
    hw, top, cut = VAULT_OUT
    x, y, c = hw - d, top - d, cut - d * (2 - math.sqrt(2))
    return [(x, 0), (x, y - c), (x - c, y), (c - x, y), (-x, y - c), (-x, 0)]


def vault_door(e):
    """The square outline `e` outside what is kept clear of the doorway, the same way round."""
    x, y = VAULT_IN[0] + e, VAULT_IN[1] + e
    return [(x, 0), (x, y), (-x, y), (-x, 0)]


def vault_face(g, mat, inner, outer, z):
    """The flat strip between two outlines at depth z."""
    for i in range(len(inner) - 1):
        quad(g, mat, V(*inner[i], z), V(*inner[i + 1], z), V(*outer[i + 1], z), V(*outer[i], z), (0, 0, 1))


def vault_wall(g, mat, path, z0, z1, out):
    """A wall along an outline from depth z0 to z1, facing away from the doorway (out 1) or into it (-1)."""
    for a, b in zip(path, path[1:]):
        normal = Vector((b[1] - a[1], -(b[0] - a[0]), 0)).normalized() * out
        quad(g, mat, V(*a, z0), V(*b, z0), V(*b, z1), V(*a, z1), normal)


@part('vault_frame', ground='wall')
def vault_frame(g):
    # The outer band: its side, a chamfer, a steel trim, a groove for the strip and a charcoal inside.
    vault_wall(g, 'metal', vault_arch(0), 0, 0.07, 1)
    low, high = vault_arch(0), vault_arch(0.02)
    for i in range(5):
        a, b = Vector((*low[i], 0)), Vector((*low[i + 1], 0))
        out = Vector((b.y - a.y, a.x - b.x, 0)).normalized()
        quad(g, 'steel', V(*low[i], 0.07), V(*low[i + 1], 0.07), V(*high[i + 1], 0.09), V(*high[i], 0.09),
             out + Vector((0, 0, 1)))
    vault_face(g, 'steel', vault_arch(0.085), vault_arch(0.02), 0.09)
    vault_wall(g, 'metal', vault_arch(0.085), 0.075, 0.09, -1)
    vault_wall(g, 'metal', vault_arch(0.12), 0.075, 0.09, 1)
    vault_face(g, 'metal', vault_arch(0.19), vault_arch(0.12), 0.09)
    vault_wall(g, 'metal', vault_arch(0.19), 0.06, 0.09, -1)

    # The bed: its reveal in the doorway with a steel edge, the channel the jaws uncover, and the plate they slide on.
    vault_wall(g, 'metal', vault_door(0), 0, 0.075, -1)
    vault_face(g, 'steel', vault_door(0), vault_door(0.015), 0.075)
    vault_wall(g, 'metal', vault_door(0.015), 0.055, 0.075, 1)
    vault_face(g, 'metal', vault_door(0.015), vault_door(0.04), 0.055)
    vault_face(g, 'metal', vault_door(0.11), vault_door(0.135), 0.055)
    vault_wall(g, 'metal', vault_door(0.135), 0.055, 0.075, -1)
    vault_face(g, 'metal', vault_door(0.135), vault_door(0.15), 0.075)
    vault_wall(g, 'metal', vault_door(0.15), 0.06, 0.075, 1)
    inner, outer = vault_door(0.15), vault_arch(0.19)
    ids = [g.v(V(*p, 0.06), (0, 0, 1)) for p in (*inner, *outer)]
    d0, d1, d2, d3, a0, a1, a2, a3, a4, a5 = ids
    for tri in ((d0, a0, a1), (d0, a1, d1), (d1, a1, a2), (d1, a2, a3), (d1, a3, d2), (d2, a3, a4), (d2, a4, a5),
                (d2, a5, d3)):
        g.tri(*tri, 'metal')

    # The keeper the jaws run in under, open where the collars are.
    (ox, oy), (cx, cy), (ix, iy), (jx, jy) = vault_arch(0.19)[1], vault_arch(0.19)[2], vault_arch(0.33)[2], vault_arch(0.33)[1]
    gap = 0.09
    low_bolt, high_bolt = VAULT_BOLTS_Y
    top_bolt = VAULT_BOLTS_X[1]
    for s in (1, -1):
        pieces = [
            [(jx, 0), (ox, 0), (ox, low_bolt - gap), (jx, low_bolt - gap)],
            [(jx, low_bolt + gap), (ox, low_bolt + gap), (ox, high_bolt - gap), (jx, high_bolt - gap)],
            [(jx, high_bolt + gap), (ox, high_bolt + gap), (ox, oy), (cx, cy), (top_bolt + gap, cy),
             (top_bolt + gap, iy), (ix, iy), (jx, jy)],
        ]
        for k, profile in enumerate(pieces):
            prism(g, 'metal', [(s * x, y) for x, y in profile], 'z', 0.06, 0.16, bevel=0, skip={'cap0'})
    half = top_bolt - gap
    box(g, 'metal', -half, half, iy, cy, 0.06, 0.16, bevel=0, skip={'-z'})

    # Steel plates set into it.
    mid = (jx + ox) / 2
    for s in (-1, 1):
        for y0, y1 in ((low_bolt + 0.17, high_bolt - 0.17), (high_bolt + 0.17, jy - 0.1)):
            raised(g, 'steel', rect(0.046, (y1 - y0) / 2, s * mid, (y0 + y1) / 2), 0.16, 0.012, 0.012)
        decal(g, 'steel', (s * (top_bolt + 0.5), (iy + cy) / 2, 0.161), (0, 0, 1), (0, 1, 0), 0.56, 0.08)
    raised(g, 'steel', rect(half - 0.1, 0.046, 0, (iy + cy) / 2), 0.16, 0.012, 0.012)

    # Brass collars for the bolts.
    for y in VAULT_BOLTS_Y:
        for s in (-1, 1):
            prism(g, 'brass', octagon(0.074, 0.074, 0.03, VAULT_BOLT_Z, y), 'x', *sorted((s * 1.73, s * 1.85)), bevel=0)
    for x in VAULT_BOLTS_X:
        prism(g, 'brass', octagon(0.074, 0.074, 0.03, x, VAULT_BOLT_Z), 'y', 3.69, 3.79, bevel=0)

    # Corner bolts: two heads where the keeper turns, small ones round the steel trim.
    turn = (vault_arch(0.26)[1], vault_arch(0.26)[2])
    at = ((turn[0][0] + turn[1][0]) / 2, (turn[0][1] + turn[1][1]) / 2)
    for s in (-1, 1):
        hexhead(g, (s * at[0], at[1], 0.16), 'z', r=0.045, h=0.018)
        for x, y in ((1.998, 0.4), (1.998, 1.55), (1.998, 2.75), (1.2, 3.948)):
            stud(g, (s * x, y, 0.09), 'z', r=0.024, h=0.014)

    # A plinth under each leg, and hazard stripes over it, rising toward the doorway.
    for s in (-1, 1):
        box(g, 'metal', *sorted((s * 1.7, s * VAULT_OUT[0])), 0, 0.2, 0, 0.19, bevel=0, skip={'-y', '-z'})
        for k in range(3):
            y = 0.23 + 0.13 * k
            points = [(ox - 0.008, y), (jx + 0.008, y + 0.08), (jx + 0.008, y + 0.15), (ox - 0.008, y + 0.07)]
            quad(g, 'orange', *(V(s * px, py, 0.161) for px, py in points), (0, 0, 1))


def vault_bolt(g, start, axis, length):
    """A locking bolt from inside a jaw: a steel cylinder with a brass button on its end."""
    r = VAULT_BOLT_R
    lathe(g, 'steel', [(r, 0), (r, length - 0.016), (r - 0.014, length)], 8, start, axis, smooth=30)
    lathe(g, 'brass', [(r - 0.014, length), (0, length)], 8, start, axis, smooth=30)


@part('vault_jaw_side', ground='wall')
def vault_jaw_side(g):
    # A steel plate with four teeth toward the doorway and a brass wear plate on each, a rib down its back edge and two
    # bolts out of that.
    tooth, notch, outer = VAULT_IN[0], VAULT_IN[0] + 0.07, 1.6
    teeth = ((0.02, 0.5), (0.94, 1.4), (1.84, 2.3), (2.74, 3.23))
    outline = [(outer, 0.02), (outer, 3.23)]
    for i, (y0, y1) in enumerate(reversed(teeth)):
        outline += [(tooth, y1), (tooth, y0)]
        below = len(teeth) - 2 - i
        if below >= 0:
            outline += [(notch, y0 - 0.07), (notch, teeth[below][1] + 0.07)]
    prism(g, 'steel', outline, 'z', *VAULT_JAW_Z, bevel=0, skip={'cap0'})
    for y0, y1 in teeth:
        raised(g, 'brass', rect(0.03, (y1 - y0) / 2 - 0.05, tooth + 0.04, (y0 + y1) / 2), VAULT_JAW_Z[1], 0.012, 0.008)
    # The rib covers the bolts' roots.
    box(g, 'steel', 1.46, 1.54, 0.02, 3.23, VAULT_JAW_Z[1], 0.19, bevel=0, skip={'-z'})
    for y in VAULT_BOLTS_Y:
        vault_bolt(g, (1.5, y, VAULT_BOLT_Z), 'x', 1.86 - 1.5)


@part('vault_jaw_top', ground='wall')
def vault_jaw_top(g):
    # The same over the doorway: three teeth, the outer two covering the corners.
    tooth, notch, outer, hw = VAULT_IN[1], VAULT_IN[1] + 0.07, 3.6, 1.6
    outline = [(-hw, tooth), (-1.05, tooth), (-0.98, notch), (-0.4, notch), (-0.33, tooth), (0.33, tooth), (0.4, notch),
               (0.98, notch), (1.05, tooth), (hw, tooth), (hw, outer), (-hw, outer)]
    prism(g, 'steel', outline, 'z', *VAULT_JAW_Z, bevel=0, skip={'cap0'})
    for x0, x1 in ((-1.55, -1.1), (-0.28, 0.28), (1.1, 1.55)):
        raised(g, 'brass', rect((x1 - x0) / 2, 0.03, (x0 + x1) / 2, tooth + 0.04), VAULT_JAW_Z[1], 0.012, 0.008)
    box(g, 'steel', -hw, hw, 3.46, 3.54, VAULT_JAW_Z[1], 0.19, bevel=0, skip={'-z'})
    for x in VAULT_BOLTS_X:
        vault_bolt(g, (x, 3.5, VAULT_BOLT_Z), 'y', 3.83 - 3.5)


@part('vault_strip_state')
def vault_strip_state(g):
    # The slim line in the outer band's groove, and the floor of the channel the jaws uncover.
    vault_face(g, 'state', vault_arch(0.12), vault_arch(0.085), 0.076)
    vault_face(g, 'state', vault_door(0.04), vault_door(0.11), 0.056)


# ---- skylight ---------------------------------------------------------------------------------------------------------
# Room 9's skylight (SkylightView) round its own upright axis: the collar on the ceiling (y = 0, hanging below it) and the
# steel frame with its glazing bars (y = 0 at the glazing; the game hangs it SKYLIGHT.depth higher).

SKY_R = 1.35  # the opening, as the escape chamber's config gives it
SKY_COLLAR = 1.52  # SKYLIGHT.collar past it, of src/render/Skylight.js
SKY_HUB = 0.4  # PATCH.hub, of src/render/SkylightView.js: the floor's patch of sun has the shadows of these bars


@part('skylight_collar', ground='ceiling')
def skylight_collar(g):
    lathe(g, 'steel', [(SKY_R, 0), (SKY_R + 0.015, -0.045), (SKY_COLLAR - 0.02, -0.045), (SKY_COLLAR, 0)], 32)
    r = (SKY_R + SKY_COLLAR) / 2
    for i in range(8):
        a = (i + 0.5) * math.pi / 4
        hexhead(g, (r * math.cos(a), -0.045, r * math.sin(a)), '-y', r=0.028, h=0.012)


@part('skylight_frame')
def skylight_frame(g):
    lathe(g, 'steel', [(SKY_R - 0.1, 0.03), (SKY_R - 0.1, -0.03), (SKY_R + 0.005, -0.03)], 32)
    lathe(g, 'steel', [(SKY_HUB - 0.035, 0.025), (SKY_HUB - 0.035, -0.025), (SKY_HUB + 0.035, -0.025),
                       (SKY_HUB + 0.035, 0.025)], 16)
    for i in range(6):
        with g.frame(Matrix.Rotation(-i * math.pi / 3, 4, 'Y')):
            box(g, 'steel', SKY_HUB + 0.02, SKY_R - 0.09, -0.025, 0.025, -0.022, 0.022, bevel=0, skip={'+y', '-x', '+x'})


# ---- triad ------------------------------------------------------------------------------------------------------------
# Room 7's emblem, on the inner wall beside the gate (TriadView): three woven rings, one for each plate, on a rounded
# triangle of a plate, with a three-sided lens in the middle. Origin at the emblem's middle on the wall's face, +z into
# the room. Numbers match TRIAD in src/render/TriadView.js.

TRIAD_SPREAD = 0.45  # each ring's middle from the middle of the three
TRIAD_CENTRE = -0.1125  # which sits this far below the emblem's
TRIAD_CENTRES = [(TRIAD_SPREAD * math.cos(math.radians(a)), TRIAD_CENTRE + TRIAD_SPREAD * math.sin(math.radians(a)))
                 for a in (210, 330, 90)]  # left, right, top
TRIAD_RADIUS, TRIAD_HALF = 0.675, 0.065  # a ring's middle line, and half its width
TRIAD_LIP = 0.027  # from the middle line to the flanges' inner edges: the light shows between them
TRIAD_SEG = 32
TRIAD_BACK, TRIAD_PANEL = 0.048, 0.076  # the plate's back, clear of the wall's rail, and its face
TRIAD_LOW, TRIAD_HIGH = 0.110, 0.153  # a ring's face where it passes under another, and where over
TRIAD_THICK = 0.034
TRIAD_SUNK = 0.005  # the light below the flanges' face
TRIAD_LEVEL = 11  # degrees to either side of a crossing that a ring stays level
TRIAD_EDGE = 0.84  # the plate's edge from the rings' middles


def triad_crossings(i):
    """(angle in degrees, over) of each place ring i crosses another, by angle: each passes over the next."""
    out = []
    ax, ay = TRIAD_CENTRES[i]
    for j in (k for k in range(3) if k != i):
        bx, by = TRIAD_CENTRES[j]
        d = math.hypot(bx - ax, by - ay)
        h = math.sqrt(TRIAD_RADIUS ** 2 - (d / 2) ** 2)
        for side in (-1, 1):
            px = (ax + bx) / 2 - side * h * (by - ay) / d
            py = (ay + by) / 2 + side * h * (bx - ax) / d
            out.append((math.degrees(math.atan2(py - ay, px - ax)) % 360, j == (i + 1) % 3))
    return sorted(out)


def triad_height(i, angle):
    """The face of ring i at `angle` (degrees): level where it crosses another, eased from one level to the other."""
    marks = triad_crossings(i)
    marks = [(marks[-1][0] - 360, marks[-1][1]), *marks, (marks[0][0] + 360, marks[0][1])]
    angle %= 360
    for (a, over_a), (b, over_b) in zip(marks, marks[1:]):
        if a <= angle <= b:
            t = min(1.0, max(0.0, (angle - a - TRIAD_LEVEL) / (b - a - 2 * TRIAD_LEVEL)))
            low, high = (TRIAD_HIGH if over else TRIAD_LOW for over in (over_a, over_b))
            return low + (high - low) * t * t * (3 - 2 * t)


def triad_point(i, r, angle, drop=0.0):
    cx, cy = TRIAD_CENTRES[i]
    a = math.radians(angle)
    return (cx + r * math.cos(a), cy + r * math.sin(a), triad_height(i, angle) - drop)


def triad_face(g, mat, i, inner, outer, drop=0.0):
    """A strip of ring i's face between two radii, `drop` below it, tilting where the ring climbs."""
    def vertex(r, angle):
        slope = (triad_height(i, angle + 1) - triad_height(i, angle - 1)) / (math.radians(2) * r)
        a = math.radians(angle)
        return g.v(triad_point(i, r, angle, drop), (slope * math.sin(a), -slope * math.cos(a), 1))

    for s in range(TRIAD_SEG):
        a0, a1 = 360 * s / TRIAD_SEG, 360 * (s + 1) / TRIAD_SEG
        g.quad(vertex(outer, a0), vertex(outer, a1), vertex(inner, a1), vertex(inner, a0), mat)


def triad_side(g, mat, i, r, out):
    """Ring i's wall at radius `r`, looking away from its middle (`out` 1) or toward it (-1). It has no underside: the
    camera is never behind it."""
    def vertex(angle, drop):
        a = math.radians(angle)
        return g.v(triad_point(i, r, angle, drop), (out * math.cos(a), out * math.sin(a), 0))

    for s in range(TRIAD_SEG):
        a0, a1 = 360 * s / TRIAD_SEG, 360 * (s + 1) / TRIAD_SEG
        g.quad(vertex(a0, 0), vertex(a1, 0), vertex(a1, TRIAD_THICK), vertex(a0, TRIAD_THICK), mat)


def triad_triangle(r):
    """The corners of the lens, or of its bezel, `r` from the middle of the three rings, one straight up."""
    return [(r * math.cos(math.radians(a)), TRIAD_CENTRE + r * math.sin(math.radians(a))) for a in (90, 210, 330)]


def triad_edge(rho, steps=8):
    """The plate's edge `rho` out from the rings' middles: three arcs joined by straight runs, each point with its way out."""
    out = []
    for i, start in ((2, 30), (0, 150), (1, 270)):
        cx, cy = TRIAD_CENTRES[i]
        for k in range(steps + 1):
            a = math.radians(start + 120 * k / steps)
            out.append(((cx + rho * math.cos(a), cy + rho * math.sin(a)), (math.cos(a), math.sin(a))))
    return out


@part('triad_plate', ground='wall')
def triad_plate(g):
    def rim(mat, outer, z0, inner, z1, lean):
        """The band from the outline `outer` at z0 to `inner` at z1, facing out by `lean` and forward by the rest."""
        low, high = triad_edge(outer), triad_edge(inner)
        for k in range(len(low)):
            j = (k + 1) % len(low)
            corners = ((low[k], z0), (low[j], z0), (high[j], z1), (high[k], z1))
            g.quad(*[g.v((p[0], p[1], z), (n[0] * lean, n[1] * lean, 1 - lean)) for (p, n), z in corners], mat)

    # A charcoal edge with a chamfer and a flat rim round a pale enamel panel.
    rim('metal', TRIAD_EDGE, TRIAD_BACK, TRIAD_EDGE, TRIAD_PANEL - 0.006, 1.0)
    rim('metal', TRIAD_EDGE, TRIAD_PANEL - 0.006, TRIAD_EDGE - 0.006, TRIAD_PANEL, 0.5)
    rim('metal', TRIAD_EDGE - 0.006, TRIAD_PANEL, TRIAD_EDGE - 0.06, TRIAD_PANEL, 0.0)
    face = [g.v((p[0], p[1], TRIAD_PANEL), (0, 0, 1)) for p, _ in triad_edge(TRIAD_EDGE - 0.06)]
    for k in range(1, len(face) - 1):
        g.tri(face[0], face[k], face[k + 1], 'paint')
    # Brass bolts: in the panel where the rings leave most room, and on the rim at the three corners.
    for a in (30, 150, 270):
        c, s = math.cos(math.radians(a)), math.sin(math.radians(a))
        hexhead(g, (0.965 * c, TRIAD_CENTRE + 0.965 * s, TRIAD_PANEL), 'z', r=0.028, h=0.012)
    for a in (90, 210, 330):
        c, s = math.cos(math.radians(a)), math.sin(math.radians(a))
        r = TRIAD_SPREAD + TRIAD_EDGE - 0.033
        hexhead(g, (r * c, TRIAD_CENTRE + r * s, TRIAD_PANEL), 'z', r=0.02, h=0.01)
    # Two blocks that hold it off the wall, under the rail that runs behind it.
    for x in (-0.6, 0.6):
        box(g, 'metal', x - 0.05, x + 0.05, -0.8, -0.7, 0, TRIAD_BACK, bevel=0, skip={'-z', '+z'})


@part('triad_rings', ground='wall')
def triad_rings(g):
    for i in range(3):
        triad_side(g, 'steel', i, TRIAD_RADIUS + TRIAD_HALF, 1)
        triad_face(g, 'steel', i, TRIAD_RADIUS + TRIAD_LIP, TRIAD_RADIUS + TRIAD_HALF)
        triad_face(g, 'steel', i, TRIAD_RADIUS - TRIAD_HALF, TRIAD_RADIUS - TRIAD_LIP)
        triad_side(g, 'steel', i, TRIAD_RADIUS - TRIAD_HALF, -1)
    # The lens' brass bezel: its front, its outside and the wall of the seat.
    outer, inner = triad_triangle(0.2), triad_triangle(0.145)
    front = TRIAD_PANEL + 0.018
    for k in range(3):
        j = (k + 1) % 3
        a = math.radians(150 + 120 * k)  # the way the side from corner k to the next looks
        away = (math.cos(a), math.sin(a), 0)
        quad(g, 'brass', (*outer[k], front), (*outer[j], front), (*inner[j], front), (*inner[k], front), (0, 0, 1))
        quad(g, 'brass', (*outer[k], TRIAD_PANEL), (*outer[j], TRIAD_PANEL), (*outer[j], front), (*outer[k], front), away)
        quad(g, 'brass', (*inner[k], front), (*inner[j], front), (*inner[j], front - 0.006), (*inner[k], front - 0.006),
             (-away[0], -away[1], 0))


@part('triad_strip_state')
def triad_strip_state(g):
    # Each ring's light, its edges under the flanges, and the lens. The game tells them apart by where they are.
    for i in range(3):
        triad_face(g, 'state', i, TRIAD_RADIUS - TRIAD_LIP - 0.01, TRIAD_RADIUS + TRIAD_LIP + 0.01, drop=TRIAD_SUNK)
    corners = triad_triangle(0.145)
    apex = Vector((0, TRIAD_CENTRE, 0.106))
    for k in range(3):
        a, b = (Vector((*corners[j % 3], TRIAD_PANEL + 0.012)) for j in (k, k + 1))
        normal = (b - a).cross(apex - a)
        g.tri(g.v(a, normal), g.v(b, normal), g.v(apex, normal), 'state')


# ---- fan --------------------------------------------------------------------------------------------------------------
# Room 5's ventilation fan, high in its north wall. All in the fan's own space (see WallFan.js): 0 in the middle of the
# orifice on the wall's face, +z into the room. The game turns `fan_rotor` about z and draws the duct behind itself.

FAN_R = 1.12
FAN_HALF, FAN_CHAMFER = 1.35, 0.28
FAN_BLADES = 5
# A blade's stations out from the hub: radius, chord, pitch off the rotor's plane and sweep (both degrees). WallFanView
# takes a blade to stand at the middle station's sweep.
FAN_BLADE = ((0.22, 0.26, 40, 0), (0.45, 0.5, 33, 4), (0.68, 0.65, 27, 9), (0.91, 0.66, 23, 15), (1.07, 0.42, 21, 20))
FAN_HUB_Z = -0.1
FAN_EDGE = 0.07                     # the lighter strip along each blade's leading edge
FAN_CAMBER = 0.03
FAN_WIRES = (0.43, 0.73, 1.02)      # the guard's rings
FAN_ROUND = 28


@part('fan_housing', ground='wall')
def fan_housing(g):
    outline = octagon(FAN_HALF, FAN_HALF, FAN_CHAMFER)
    face = octagon(FAN_HALF - 0.025, FAN_HALF - 0.025, FAN_CHAMFER - 0.015)
    # The square's sides, and the chamfer round its face.
    for i in range(8):
        j = (i + 1) % 8
        a, b, c, d = outline[i], outline[j], face[i], face[j]
        out = Vector((b[1] - a[1], a[0] - b[0], 0)).normalized()
        quad(g, 'metal', (*a, 0), (*b, 0), (*b, 0.145), (*a, 0.145), out)
        quad(g, 'metal', (*a, 0.145), (*b, 0.145), (*d, 0.17), (*c, 0.17), (out + Vector((0, 0, 1))).normalized())

    # The face, from that edge in to the bell mouth: fanned from the mouth's own points, so that no crack opens there.
    lip = 1.2
    angles = [2 * math.pi * i / FAN_ROUND for i in range(FAN_ROUND)]

    def inner(a):
        return (lip * math.cos(a), lip * math.sin(a), 0.17)

    def outer(a):
        ray = Vector((math.cos(a), math.sin(a)))
        for i in range(8):
            p, q = Vector(face[i]), Vector(face[(i + 1) % 8])
            edge = q - p
            cross = ray.x * edge.y - ray.y * edge.x
            if abs(cross) < 1e-9:
                continue
            far = (p.x * edge.y - p.y * edge.x) / cross
            along = (p.x * ray.y - p.y * ray.x) / cross
            if far > 0 and -1e-9 <= along <= 1 + 1e-9:
                return (*(ray * far), 0.17)

    front = (0, 0, 1)

    def tri(a, b, c):
        g.tri(g.v(a, front), g.v(b, front), g.v(c, front), 'metal')

    for i, a in enumerate(angles):
        b = angles[(i + 1) % FAN_ROUND]
        corners = [p for p in face if 1e-9 < (math.atan2(p[1], p[0]) - a) % (2 * math.pi) < (b - a) % (2 * math.pi)]
        if corners:
            corner = (*corners[0], 0.17)
            tri(inner(a), outer(a), corner)
            tri(inner(a), corner, inner(b))
            tri(inner(b), corner, outer(b))
        else:
            quad(g, 'metal', inner(a), outer(a), outer(b), inner(b), front)

    # The orifice's steel bell mouth, rounding in to the duct.
    lathe(g, 'steel', [(lip, 0.17), (1.162, 0.192), (FAN_R, 0.15), (FAN_R, -0.02)], FAN_ROUND, axis='z', smooth=65)
    for sx in (-1, 1):
        for sy in (-1, 1):
            hexhead(g, (sx * 1.14, sy * 1.14, 0.17), 'z', r=0.05, h=0.022)

    # Behind the blades: three thin steel struts to the duct's side and the motor they hold.
    for k in range(3):
        with g.frame(Matrix.Rotation(math.pi / 2 + k * 2 * math.pi / 3, 4, 'Z')):
            for y0, y1, z0, z1, normal in ((-0.016, 0.016, -0.3, -0.3, (0, 0, 1)), (0.016, 0.016, -0.34, -0.3, (0, 1, 0)),
                                           (-0.016, -0.016, -0.34, -0.3, (0, -1, 0))):
                quad(g, 'steel', (0.16, y0, z0), (FAN_R + 0.01, y0, z0), (FAN_R + 0.01, y1, z1), (0.16, y1, z1), normal)
    lathe(g, 'metal', [(0.17, -0.5), (0.17, -0.24)], 16, axis='z')


@part('fan_guard')
def fan_guard(g):
    # Few wires, and none so thin that it shimmers from the far end of the room.
    half, low, high = 0.012, 0.177, 0.194
    for r in FAN_WIRES:
        lathe(g, 'steel', [(r + half, low), (r, high), (r - half, low)], 24, axis='z', smooth=10)
    for k in range(4):
        with g.frame(Matrix.Rotation(math.pi / 4 + k * math.pi / 2, 4, 'Z')):
            for side in (-half, half):
                normal = Vector((0, math.copysign(0.016, side), half)).normalized()
                quad(g, 'steel', (0.08, side, 0.174), (1.17, side, 0.174), (1.17, 0, 0.19), (0.08, 0, 0.19), normal)
    lathe(g, 'steel', [(0.1, 0.176), (0, 0.197)], 12, axis='z', smooth=80)


@part('fan_rotor')
def fan_rotor(g):
    def point(blade, station, share):
        r, chord, pitch, sweep = station
        pitch = math.radians(pitch)
        s = share[0] * chord + share[1]
        angle = blade * 2 * math.pi / FAN_BLADES + math.radians(sweep) + s * math.cos(pitch) / r
        bow = FAN_CAMBER * (1 - (2 * s / chord) ** 2)
        return Vector((r * math.cos(angle), r * math.sin(angle), FAN_HUB_Z + s * math.sin(pitch) + bow))

    # Across a blade: its trailing edge, its middle, and the strip at its leading edge (the side it turns toward).
    across = ((-0.5, 0), (0, 0), (0.5, -FAN_EDGE), (0.5, 0))
    for blade in range(FAN_BLADES):
        rows = [[point(blade, station, share) for share in across] for station in FAN_BLADE]
        normals = []
        for i, row in enumerate(rows):
            line = []
            for j in range(len(row)):
                out = rows[min(i + 1, len(rows) - 1)][j] - rows[max(i - 1, 0)][j]
                over = row[min(j + 1, len(row) - 1)] - row[max(j - 1, 0)]
                n = out.cross(over).normalized()
                line.append(n if n.z > 0 else -n)
            normals.append(line)
        # Both faces: the back is seen past the blade's edge from under the fan.
        for side in (1, -1):
            ids = [[g.v(p, n * side) for p, n in zip(row, line)] for row, line in zip(rows, normals)]
            for i in range(len(rows) - 1):
                for j in range(len(across) - 1):
                    g.quad(ids[i][j], ids[i][j + 1], ids[i + 1][j + 1], ids[i + 1][j], 'steel' if j == 2 else 'metal')

    # The hub, with a pale enamel cap and its brass nut.
    lathe(g, 'steel', [(0.24, -0.2), (0.24, -0.015), (0.215, 0.005)], 20, axis='z')
    lathe(g, 'paint', [(0.215, 0.005), (0.195, 0.05), (0.13, 0.085), (0, 0.097)], 20, axis='z', smooth=60)
    hexhead(g, (0, 0, 0.096), 'z', r=0.04, h=0.016)


# -------------------------------------------------------------------------------------------------------------- shading


def hemisphere(count, seed=7):
    """Fixed cosine-weighted directions about +z, so the bake is the same every time."""
    rng = random.Random(seed)
    out = []
    for i in range(count):
        u = (i + rng.random()) / count
        a = i * 2.399963 + rng.random() * 0.3
        r = math.sqrt(u)
        out.append(Vector((r * math.cos(a), r * math.sin(a), math.sqrt(max(0.0, 1 - u)))))
    return out


def bake(g, ground):
    """Occlusion per vertex against the part itself (and the surface it stands or hangs on)."""
    points = list(g.p)
    tris = [t[:3] for t in g.t]
    if ground:
        s = 4.0
        base = len(points)
        if ground == 'floor':
            points += [V(-s, -0.002, -s), V(-s, -0.002, s), V(s, -0.002, s), V(s, -0.002, -s)]
        elif ground == 'ceiling':
            points += [V(-s, 0.002, -s), V(s, 0.002, -s), V(s, 0.002, s), V(-s, 0.002, s)]
        else:
            points += [V(-s, -s, -0.002), V(s, -s, -0.002), V(s, s, -0.002), V(-s, s, -0.002)]
        tris += [(base, base + 1, base + 2), (base, base + 2, base + 3)]
    tree = BVHTree.FromPolygons(points, tris, all_triangles=True)
    # A step from the vertex toward its triangles, so a ray never starts exactly in a corner.
    toward = [Vector() for _ in g.p]
    for a, b, c, _ in g.t:
        mid = (g.p[a] + g.p[b] + g.p[c]) / 3
        for i in (a, b, c):
            toward[i] += (mid - g.p[i]).normalized()
    dirs = hemisphere(AO_RAYS)
    shade = []
    for p, n, inward in zip(g.p, g.n, toward):
        t = n.orthogonal().normalized()
        b = n.cross(t)
        origin = p + n * 0.004
        if inward.length > 1e-6:
            origin += inward.normalized() * 0.005
        occluded = 0.0
        for d in dirs:
            ray = t * d.x + b * d.y + n * d.z
            hit, normal, _, distance = tree.ray_cast(origin, ray, AO_DISTANCE)
            # Only front faces count: a vertex buried inside another block must not smear black over its own face.
            if hit is not None and ray.dot(normal) < 0:
                occluded += 1 - 0.5 * distance / AO_DISTANCE
        shade.append(max(AO_FLOOR, 1 - AO_STRENGTH * occluded / len(dirs)))
    return shade


# ---------------------------------------------------------------------------------------------------------------- scene


def blender(p):
    return Vector((p.x, -p.z, p.y))


def make_materials():
    out = {}
    for key, (name, colour, metal, rough) in MATERIALS.items():
        mat = bpy.data.materials.new(name)
        mat.use_nodes = True
        bsdf = mat.node_tree.nodes.get('Principled BSDF')
        bsdf.inputs['Base Color'].default_value = (*colour, 1)
        bsdf.inputs['Metallic'].default_value = metal
        bsdf.inputs['Roughness'].default_value = rough
        out[key] = mat
    return out


def build_object(name, fn, at, tilt, ground, materials):
    g = Geo()
    fn(g)
    # Bake in the part's own frame, with the ground where it really is.
    place = Matrix.Translation(at) @ Matrix.Rotation(tilt, 4, 'X')
    if ground and (at.length > 0 or tilt):
        raise ValueError(f'{name}: a grounded part cannot have a transform')
    shade = bake(g, ground)
    used_verts = sorted({i for t in g.t for i in t[:3]})
    remap = {old: new for new, old in enumerate(used_verts)}
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([blender(g.p[i]) for i in used_verts], [], [[remap[i] for i in t[:3]] for t in g.t])
    keys = list(dict.fromkeys(t[3] for t in g.t))
    for key in keys:
        mesh.materials.append(materials[key])
    mesh.polygons.foreach_set('material_index', [keys.index(t[3]) for t in g.t])
    mesh.polygons.foreach_set('use_smooth', [True] * len(g.t))
    mesh.normals_split_custom_set_from_vertices([blender(g.n[i]) for i in used_verts])
    colour = mesh.color_attributes.new('Col', 'FLOAT_COLOR', 'POINT')
    # Grey shading on a still vertex; a moving one keeps only its red (see moving).
    colour.data.foreach_set('color', [c for i in used_verts for c in (shade[i], *(g.tags[i] or (shade[i], shade[i], 1.0)))])
    mesh.color_attributes.active_color = colour
    mesh.update()
    obj = bpy.data.objects.new(name, mesh)
    obj.location = blender(place.translation)
    obj.rotation_euler = (tilt, 0, 0)
    bpy.context.scene.collection.objects.link(obj)
    return obj, len(g.t)


def clear_scene():
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)


def export(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(path), export_format='GLB', export_yup=True, export_apply=False,
        export_vertex_color='ACTIVE', export_all_vertex_colors=False, export_texcoords=False, export_normals=True,
        export_materials='EXPORT', export_animations=False, export_cameras=False, export_lights=False)


# -------------------------------------------------------------------------------------------------------------- budgets


def check_budgets(tris):
    """Triangles of each object as the game draws it."""
    door = 2 * (tris['door_post'] + tris['door_post_state'] + tris['door_leaf']) + tris['door_header'] + tris['door_header_state']
    console = tris['console_body'] + tris['console_screen_state'] + tris['console_back_state']
    switch = console + tris['console_lever']
    button = console + tris['console_button_state'] + 10 * tris['console_segment']
    rows = [
        ('door (assembled)', door, 1200),
        ('console with lever', switch, 1000),
        ('console with button and ten segments', button, 1000),
        ('node', tris['node_base'] + tris['node_ring'] + tris['node_orb'], 2200),
        ('reactor_ring_outer', tris['reactor_ring_outer'], 1800),
        ('reactor_ring_outer_state', tris['reactor_ring_outer_state'], 500),
        ('reactor_ring_mid', tris['reactor_ring_mid'], 1500),
        ('reactor_ring_inner', tris['reactor_ring_inner'], 1200),
        ('reactor_ring_inner_state', tris['reactor_ring_inner_state'], 200),
        ('reactor_crown', tris['reactor_crown'], 900),
        ('plate', tris['plate_base'] + tris['plate_disc_state'] + tris['plate_line_state'], 700),
        ('laser_post_low with lens', tris['laser_post_low'] + tris['laser_lens_state'], 400),
        ('laser_post_tall', tris['laser_post_tall'], 400),
        ('decor_rack', tris['decor_rack'], 1000),
        ('decor_crate', tris['decor_crate'], 600),
        ('decor_pipe', tris['decor_pipe'], 700),
        ('decor_elbow', tris['decor_elbow'], 600),
        ('decor_canister', tris['decor_canister'], 500),
        ('decor_bank', tris['decor_bank'], 1800),
        ('decor_tanks', tris['decor_tanks'], 1400),
        ('decor_display', tris['decor_display'], 900),
        ('decor_cabinet', tris['decor_cabinet'], 900),
        ('decor_bench_unit', tris['decor_bench_unit'], 900),
        ('trim_roundel', tris['trim_roundel'], 480),
        ('clock_case', tris['clock_case'], 1100),
        ('clock_hand', tris['clock_hand'], 200),
        ('clock_ring_state', tris['clock_ring_state'], 200),
        ('window_frame', tris['window_frame'], 450),
        ('control_room', tris['control_room'], 2400),
        ('control_chair', tris['control_chair'], 450),
        ('control_plan_state', tris['control_plan_state'], 4),
        ('dock_frame', tris['dock_frame'], 320),
        ('dock_shell', tris['dock_shell'], 1150),
        ('crane_rail', tris['crane_rail'], 260),
        ('crane_trolley', tris['crane_trolley'], 520),
        ('crane_load', tris['crane_load'], 420),
        ('crane_beacon_state', tris['crane_beacon_state'], 60),
        ('vault_frame', tris['vault_frame'], 550),
        ('vault_jaw_side', tris['vault_jaw_side'], 178),
        ('vault_jaw_top', tris['vault_jaw_top'], 156),
        ('vault_strip_state', tris['vault_strip_state'], 16),
        ('skylight_collar', tris['skylight_collar'], 340),
        ('skylight_frame', tris['skylight_frame'], 360),
        ('triad_plate', tris['triad_plate'], 320),
        ('triad_rings', tris['triad_rings'], 800),
        ('triad_strip_state', tris['triad_strip_state'], 200),
        ('fan_housing', tris['fan_housing'], 500),
        ('fan_guard', tris['fan_guard'], 340),
        ('fan_rotor', tris['fan_rotor'], 460),
        ('the fan, its three together', tris['fan_housing'] + tris['fan_guard'] + tris['fan_rotor'], 1200),
    ]
    grouped = ('door_', 'console_', 'node_', 'plate_', 'laser_post', 'laser_lens', 'decor_rack', 'decor_crate', 'decor_pipe',
               'decor_elbow', 'decor_canister', 'decor_bank', 'decor_tanks', 'decor_display', 'decor_cabinet',
               'decor_bench_unit', 'trim_roundel', 'reactor_', 'clock_', 'window_', 'control_', 'dock_', 'crane_',
               'vault_', 'skylight_', 'triad_', 'fan_')
    rows += [(name, n, 350) for name, n in tris.items() if not name.startswith(grouped)]
    print('  per part: ' + ', '.join(f'{k} {v}' for k, v in tris.items()))
    over = []
    for name, n, budget in rows:
        print(f'  {name:40s} {n:5d} / {budget}' + ('   OVER' if n > budget else ''))
        if n > budget:
            over.append(name)
    return over


# -------------------------------------------------------------------------------------------------------------- preview

STATE_BLUE = (0.023, 0.152, 1.0)


def preview_materials():
    """Dress the materials for the preview renders, with the baked shading multiplied in like the game does."""
    for key, (name, colour, metal, rough) in MATERIALS.items():
        mat = bpy.data.materials[name]
        tree = mat.node_tree
        bsdf = tree.nodes.get('Principled BSDF')
        if key in ('state', 'emissive'):
            glow = STATE_BLUE if key == 'state' else (0.05, 0.6, 0.85)
            bsdf.inputs['Base Color'].default_value = (glow[0] * 0.15, glow[1] * 0.15, glow[2] * 0.15, 1)
            bsdf.inputs['Emission Color'].default_value = (*glow, 1)
            bsdf.inputs['Emission Strength'].default_value = 0.95
            continue
        attr = tree.nodes.new('ShaderNodeAttribute')
        attr.attribute_name = 'Col'
        mix = tree.nodes.new('ShaderNodeMix')
        mix.data_type = 'RGBA'
        mix.blend_type = 'MULTIPLY'
        mix.inputs[0].default_value = 0.85
        mix.inputs[6].default_value = (*colour, 1)
        # Only red is shading: a moving vertex keeps its parameters in the other channels.
        split = tree.nodes.new('ShaderNodeSeparateColor')
        tree.links.new(attr.outputs['Color'], split.inputs['Color'])
        tree.links.new(split.outputs['Red'], mix.inputs[7])
        tree.links.new(mix.outputs[2], bsdf.inputs['Base Color'])


def orb_material():
    mat = bpy.data.materials.new('Preview_Orb')
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes.get('Principled BSDF')
    bsdf.inputs['Base Color'].default_value = (0.02, 0.12, 0.6, 1)
    bsdf.inputs['Roughness'].default_value = 0.08
    bsdf.inputs['Alpha'].default_value = 0.8
    bsdf.inputs['Emission Color'].default_value = (*STATE_BLUE, 1)
    bsdf.inputs['Emission Strength'].default_value = 0.45
    return mat


def game_matrix(offset=(0, 0, 0), yaw=0.0, at=(0, 0, 0), tilt=0.0, spin=0.0, lean=0.0, scale=(1, 1, 1), flip=False,
                turn=0.0):
    """Blender world matrix for a part placed in an assembly, from game-space numbers."""
    m = Matrix.Translation(blender(Vector(offset))) @ Matrix.Rotation(yaw, 4, 'Z')
    if flip:
        m = m @ Matrix.Rotation(math.pi, 4, 'X')
    m = m @ Matrix.Translation(blender(Vector(at))) @ Matrix.Rotation(tilt, 4, 'X')
    # spin is about the part's own up axis (game y = Blender z), lean about its own x.
    m = m @ Matrix.Rotation(spin, 4, 'Z') @ Matrix.Rotation(lean, 4, 'X')
    # turn is clockwise as seen from the front (a clock's hand).
    m = m @ Matrix.Rotation(turn, 4, 'Y')
    return m @ Matrix.Diagonal((scale[0], scale[2], scale[1], 1))


def assemblies():
    turn = math.pi
    door = [('door_post', {'offset': (-1.35, 0, 0)}), ('door_post', {'offset': (1.35, 0, 0), 'yaw': turn}),
            ('door_post_state', {'offset': (-1.35, 0, 0)}), ('door_post_state', {'offset': (1.35, 0, 0), 'yaw': turn}),
            ('door_header', {}), ('door_header_state', {}), ('door_leaf', {'offset': (-0.6, 0, 0)}),
            ('door_leaf', {'offset': (0.6, 0, 0), 'yaw': turn})]
    console = [('console_body', {}), ('console_screen_state', {}), ('console_back_state', {})]
    switch = console + [('console_lever', {'lean': math.radians(-28)})]
    button = console + [('console_button_state', {})]
    button += [('console_segment', {'spin': i * 2 * math.pi / 10}) for i in range(10)]
    # One post turned so its lens looks past the camera's left, like the sheet's.
    low = [('laser_post_low', {'yaw': -math.pi / 2}), ('laser_lens_state', {'yaw': -math.pi / 2})]
    frame = [('laser_post_tall', {'offset': (-1.3, 0, 0)}), ('laser_post_tall', {'offset': (1.3, 0, 0), 'yaw': turn}),
             ('laser_header', {'scale': (2.4, 1, 1)})]
    node = [('node_base', {}), ('node_ring', {}), ('node_orb', {})]
    plate = [('plate_base', {}), ('plate_disc_state', {}), ('plate_line_state', {})]
    furnace = [('furnace_base', {}), ('furnace_grate', {})]
    deck = [('platform_deck', {'offset': (0, 0.4, 0)})]
    # The reactor as it hangs in a 6 m room, each ring tilted and swung a different way (ReactorView).
    reactor = [('reactor_crown', {'offset': (0, 6, 0)})]
    for names, tilt, swing in ((('reactor_ring_outer', 'reactor_ring_outer_state'), 12, 0),
                               (('reactor_ring_mid',), 21, 130),
                               (('reactor_ring_inner', 'reactor_ring_inner_state'), 33, 250)):
        stand = {'offset': (0, 4.45, 0), 'spin': math.radians(swing), 'lean': math.radians(tilt - 90)}
        reactor += [(name, stand) for name in names]
    # The wall clock ten seconds into a cycle, its light run down to the hand.
    clock = [('clock_case', {}), ('clock_hand', {'turn': 2 * turn * 10 / CLOCK_SECONDS}), ('clock_ring_state', {})]
    # Room 1's window with all that is behind it, the chair turned aside as the game has it.
    window = [('window_frame', {}), ('control_room', {}), ('control_chair', {'spin': math.radians(-35)}),
              ('control_plan_state', {})]
    dock = [('dock_frame', {}), ('dock_shell', {})]
    objects = [(door, -28, 14), (plate, 18, 32), (switch, 30, 30), (low, -30, 22), (node, 0, 14), (button, 30, 30),
               (frame, 24, 14), (furnace, 28, 36), (deck, 30, 30), (reactor, 30, 6),
               (clock, 24, 10), (window, 0, 0), (window, 26, 6),
               (dock, 0, 0), (dock, 26, 8)]

    def single(name, az=30, el=20, extra=None, **kw):
        return ([(name, kw)] + (extra or []), az, el)

    props = [
        single('decor_rack', 28, 18), single('decor_pipe', 40, 24), single('decor_crate', 32, 26),
        single('decor_console', 30, 14),
        single('decor_elbow', 34, 34), single('decor_cable', 22, 14),
        ([('decor_vent', {}), ('decor_vent_fan', {})], 24, 12), single('decor_conduit', 24, 18),
        single('decor_placard', 22, 10), single('decor_canister', 30, 20), single('decor_pillar', 30, 12),
        single('decor_ceiling_vent', 24, 42, flip=True), single('decor_duct', 30, 36, flip=True),
        single('decor_truss', 24, 46, flip=True),
        single('trim_roundel', 20, 10), single('trim_stud', 30, 22), single('trim_bracket', 30, 22),
        ([('console_body', {}), ('console_screen_state', {}), ('console_back_state', {}),
          ('console_button_state', {})], 205, 24),
        ([('laser_post_low', {'offset': (-0.45, 0, 0)}), ('laser_lens_state', {'offset': (-0.45, 0, 0)}),
          ('laser_post_low', {'offset': (0.45, 0, 0), 'yaw': math.pi}),
          ('laser_lens_state', {'offset': (0.45, 0, 0), 'yaw': math.pi})], 18, 20),
        ([('door_leaf', {})], 24, 8),
        single('window_frame', 24, 10), single('control_chair', 36, 16), single('dock_frame', 24, 10),
    ]
    return objects, props


# Where the window views look from, in the window's own space: eye height in room 1 (1.6 m) is 1.45 under the middle of
# the opening. The plate stands 2.3 m from the wall, level with that middle.
WINDOW_EYES = (('window_plate', (0, -1.45, 2.3), (0, -0.35, -0.6)), ('window_aside', (-2.5, -1.45, 3.4), (0, -0.45, -1.2)),
               ('window_far', (0, -1.45, 8.0), (0, -0.2, -1.0)))
# The same for the dock, whose middle is 0.3 m under the eye: facing it, along the wall, and close to each bay.
DOCK_EYES = (('dock_front', (0, 0.3, 2.7), (0, -0.1, -0.5)), ('dock_aside', (-3.0, 0.3, 2.0), (-0.2, -0.2, -0.5)),
             ('dock_entrance', (3.2, 0.3, 2.6), (0.1, -0.2, -0.5)), ('dock_asleep', (0.55, 0.3, 1.15), (0.76, -0.12, -0.62)),
             ('dock_empty', (-0.55, 0.3, 1.15), (-0.76, -0.12, -0.62)), ('dock_far', (1.0, 0.3, 7.5), (0, -0.2, -0.5)))


def stage_only(items):
    """Takes everything but `items` out of the render, which is a view in perspective from here on."""
    scene = bpy.context.scene
    # scene.objects, not the top collection: the sheets' floor plane lives in a child one and would hide the top.
    for obj in scene.objects:
        if obj not in items:
            obj.hide_render = obj.type in ('MESH', 'LIGHT')
    scene.render.resolution_x, scene.render.resolution_y = 960, 540
    scene.render.film_transparent = False


def plain_material(name, colour):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    mat.node_tree.nodes.get('Principled BSDF').inputs['Base Color'].default_value = (*colour, 1)
    return mat


def area_lamp(name, colour, power, at, size, facing):
    light = bpy.data.lights.new(name, 'AREA')
    light.color, light.energy, light.size = colour, power, size
    obj = bpy.data.objects.new(name, light)
    obj.location = blender(Vector(at))
    if facing:
        obj.rotation_euler = (-blender(Vector(facing))).to_track_quat('Z', 'Y').to_euler()
    bpy.context.scene.collection.objects.link(obj)
    return obj


def shoot(out_dir, eyes):
    """A render from each of `eyes` (name, from, toward), with the game's field of view."""
    scene = bpy.context.scene
    camera = bpy.data.objects.new('preview_cam', bpy.data.cameras.new('preview_cam'))
    camera.data.type = 'PERSP'
    camera.data.sensor_fit = 'VERTICAL'
    camera.data.angle_y = math.radians(75)  # the game's field of view
    scene.collection.objects.link(camera)
    scene.camera = camera
    for name, eye, target in eyes:
        camera.location = blender(Vector(eye))
        camera.rotation_euler = (blender(Vector(target)) - blender(Vector(eye))).to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = str(out_dir / f'{name}.png')
        bpy.ops.render.render(write_still=True)
        print(f'preview: {scene.render.filepath}')
    bpy.data.objects.remove(camera, do_unlink=True)


def opening_views(out_dir, hw, hh, low, high, lamps, items, eyes):
    """
    Something in a hole in a wall as a player sees it, in perspective: a stand-in wall from `low` to `high` with a hole
    `hw` by `hh` to each side of the middle, the parts in `items` behind it, and area lamps in place of the light the
    game's own shader gives what is behind. `items` are objects placed already.
    """
    scene = bpy.context.scene
    stage_only(items)
    wall = plain_material('Preview_Wall', (0.62, 0.6, 0.56))
    outer_x = 7.0
    points, faces = [], []
    for x0, x1, y0, y1 in ((-outer_x, -hw, low, high), (hw, outer_x, low, high), (-hw, hw, low, -hh), (-hw, hw, hh, high)):
        faces.append(range(len(points), len(points) + 4))
        points += [blender(V(x, y, -0.001)) for x, y in ((x0, y0), (x1, y0), (x1, y1), (x0, y1))]
    mesh = bpy.data.meshes.new('preview_wall')
    mesh.from_pydata(points, [], faces)
    mesh.materials.append(wall)
    stand_in = bpy.data.objects.new('preview_wall', mesh)
    scene.collection.objects.link(stand_in)

    # The room's own sun, on the wall and the frame; what is behind the wall it cannot reach.
    extras = [stand_in, sun('preview_key', 2.2, (1.0, 0.94, 0.86), (-0.4, 0.5, 0.75), 30)]
    extras += [area_lamp(*lamp) for lamp in lamps]
    shoot(out_dir, eyes)
    for obj in (*extras, *items):
        bpy.data.objects.remove(obj, do_unlink=True)


def behind_wall(source, spin=0.0):
    """A copy of a built part where the game hangs it."""
    copy = source.copy()
    bpy.context.scene.collection.objects.link(copy)
    anchor = source.location
    copy.matrix_world = game_matrix(at=(anchor.x, anchor.z, -anchor.y), spin=math.radians(spin))
    copy.hide_render = False
    return copy


def window_views(out_dir, parts):
    """The window from room 1. The screens' blue and the desk lamp's warm stand in for the control room's light."""
    items = [behind_wall(parts[name], turn) for name, turn in
             (('window_frame', 0), ('control_room', 0), ('control_chair', -35), ('control_plan_state', 0))]
    lamps = (('screens', (0.3, 0.55, 1.0), 14, (0, 0.6, -2.9), 1.6, (0, 0, 1)),
             ('lamp', (1.0, 0.6, 0.25), 3, (0.66, -0.76, -0.66), 0.08, None))
    opening_views(out_dir, WINDOW_HW, WINDOW_HH, -3.05, 1.95, lamps, items, WINDOW_EYES)


def glow_material(name, colour, strength):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes.get('Principled BSDF')
    bsdf.inputs['Base Color'].default_value = (0, 0, 0, 1)
    bsdf.inputs['Emission Color'].default_value = (*colour, 1)
    bsdf.inputs['Emission Strength'].default_value = strength
    return mat


def dock_views(out_dir, parts):
    """
    The Hunter dock from room 6, its two bays lit as differently as the game has them, with the Hunter's own model hung
    in the sleeper's (all dark: its glow and rim are the game's).
    """
    shell = behind_wall(parts['dock_shell'])
    shell.data = shell.data.copy()
    names = [m.name for m in shell.data.materials]
    lit = {'Kit_Emissive': (((0.7, 0.85, 1.0), 1.6), ((0.55, 0.5, 0.4), 0.35)),
           'Kit_State': (((0.3, 0.6, 1.0), 1.2), ((1.0, 0.55, 0.05), 1.3))}
    for name, both in lit.items():
        for side, (colour, strength) in zip(('asleep', 'empty'), both):
            shell.data.materials.append(glow_material(f'{name}_{side}', colour, strength))
    for polygon in shell.data.polygons:
        name = names[polygon.material_index] if polygon.material_index < len(names) else None
        if name in lit:
            side = 0 if polygon.center.x > 0 else 1
            polygon.material_index = len(names) + 2 * list(lit).index(name) + side
    items = [behind_wall(parts['dock_frame']), shell]

    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=str(ROOT / 'public' / 'models' / 'hunter.glb'))
    hunter = [o for o in bpy.data.objects if o not in before]
    dark = bpy.data.materials.new('Preview_Hunter')
    dark.use_nodes = True
    bsdf = dark.node_tree.nodes.get('Principled BSDF')
    bsdf.inputs['Base Color'].default_value = (0.035, 0.035, 0.04, 1)
    bsdf.inputs['Metallic'].default_value = 0.6
    bsdf.inputs['Roughness'].default_value = 0.4
    hang = bpy.data.objects.new('preview_hang', None)
    bpy.context.scene.collection.objects.link(hang)
    # Its feet 1.17 m under the core, facing the room.
    hang.location = blender(V(BAY_X, BAY_CORE - 1.17, BAY_AXIS))
    hang.rotation_euler = (0, 0, math.pi)
    for obj in hunter:
        if obj.type == 'MESH':
            obj.data.materials.clear()
            obj.data.materials.append(dark)
        if obj.parent is None:
            obj.parent = hang
    items += [hang, *hunter]

    lamps = []
    for side, colour, power in ((1, (0.82, 0.89, 1.0), 9.0), (-1, (1.0, 0.93, 0.82), 4.5)):
        cx = side * BAY_X
        lamps += [(f'dock_front_{side}', colour, power * 0.55, (cx, 0.3, -0.47), 0.7, (0, -0.2, -1)),
                  (f'dock_ring_{side}', colour, power * (0.45 if side > 0 else 0.1), (cx, 0.06, -0.93), 0.6, (0, 0, 1)),
                  (f'dock_top_{side}', colour, power * 0.3, (cx, 0.7, -0.7), 0.5, None)]
    opening_views(out_dir, DOCK_HW, DOCK_HH, -1.3, 2.6, lamps, items, DOCK_EYES)


# Where the crane is seen from, in room 2's own space, the eye 1.6 m over the floor: coming in, from under the load, from
# beside it, and at the beam's end over the pipes. The last is close to the trolley, to look its details over.
CRANE_EYES = (('crane_enter', (0, 1.6, 7.0), (1.2, 3.5, 0.5)), ('crane_under', (1.6, 1.6, 1.25), (1.85, 4.2, 0.1)),
              ('crane_aside', (-1.4, 1.6, 2.2), (1.85, 3.9, 0.0)), ('crane_wall', (0.4, 1.6, 0.4), (1.85, 4.5, -2.8)),
              ('crane_close', (0.5, 3.5, 1.3), (1.85, 4.3, 0.0)))


def slab(x0, x1, y0, y1, z0, z1, material):
    """A box of a stand-in room, in the game's coordinates."""
    points = [blender(V(x, y, z)) for x in (x0, x1) for y in (y0, y1) for z in (z0, z1)]
    mesh = bpy.data.meshes.new('preview_slab')
    mesh.from_pydata(points, [], [(0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)])
    mesh.materials.append(material)
    obj = bpy.data.objects.new('preview_slab', mesh)
    bpy.context.scene.collection.objects.link(obj)
    return obj


def crane_views(out_dir, parts):
    """
    The crane in a stand-in for room 2 (floor, walls, ceiling, its lamps, the cable tray beside the beam and the pipes
    under its north end), the trolley at stop A.
    """
    scene = bpy.context.scene

    def placed(name, at, **kw):
        copy = parts[name].copy()
        scene.collection.objects.link(copy)
        copy.matrix_world = game_matrix(offset=at, **kw)
        copy.hide_render = False
        return copy

    hung = (1.85, CRANE_PIVOT, 0.0)
    # The crate as the game sets it down: its middle (0.275 m from its back) under the pivot, turned 12 degrees.
    turn, off = math.radians(12), 0.275 * 1.4
    stands = (1.85 - off * math.sin(turn), CRANE_PIVOT + PALLET[1], -off * math.cos(turn))
    items = [placed('crane_rail', (1.85, 5.0, 2.5)), placed('crane_trolley', hung), placed('crane_load', hung),
             placed('decor_crate', stands, spin=turn, scale=(1.4, 1.4, 1.4))]
    beacon = placed('crane_beacon_state', hung)
    beacon.data = beacon.data.copy()
    beacon.data.materials.clear()
    beacon.data.materials.append(glow_material('Preview_Beacon', (1.0, 0.45, 0.02), 1.5))
    items.append(beacon)
    stage_only(items)

    wall = plain_material('Preview_Room', (0.62, 0.6, 0.56))
    floor = plain_material('Preview_Floor', (0.42, 0.42, 0.42))
    dark = plain_material('Preview_Run', (0.05, 0.055, 0.07))
    lamp = glow_material('Preview_Lamp', (1.0, 0.95, 0.9), 2.2)
    stand = [slab(-8, 8, -0.1, 0, -3.2, 8.2, floor), slab(-8, 8, 5, 5.1, -3.2, 8.2, wall),
             slab(-8, -1.2, 0, 5, -3.2, -2.8, wall), slab(1.2, 8, 0, 5, -3.2, -2.8, wall),
             slab(-1.2, 1.2, 3.2, 5, -3.2, -2.8, wall), slab(-8, 8, 0, 5, 7.8, 8.2, wall),
             slab(-8.2, -7.8, 0, 5, -3.2, 8.2, wall), slab(7.8, 8.2, 0, 5, -3.2, 8.2, wall),
             slab(2.467, 2.867, 4.7, 4.765, -2.8, 7.8, dark), slab(-7.8, 7.8, 4.38, 4.52, -2.72, -2.58, dark),
             slab(-7.8, 7.8, 4.19, 4.29, -2.69, -2.59, dark)]
    stand += [slab(x - 1.2, x + 1.2, 4.944, 4.95, z - 0.6, z + 0.6, lamp) for x in (-5.333, 0, 5.333) for z in (-2, 2, 6)]
    # What the floor throws back up, which is most of what the undersides are lit by.
    stand.append(area_lamp('preview_bounce', (0.95, 0.95, 1.0), 90, (0.5, 0.05, 2.0), 6.0, (0, 1, 0)))
    shoot(out_dir, CRANE_EYES)
    for obj in (*stand, *items):
        bpy.data.objects.remove(obj, do_unlink=True)


def fittings():
    """The rooms' equipment, and the pieces of its runs."""
    def one(name, az, el, **kw):
        return ([(name, kw)], az, el)

    big = [one('decor_bank', 20, 12), one('decor_tanks', 26, 14), one('decor_cabinet', 28, 14),
           one('decor_display', 18, 8), one('decor_bench_unit', 26, 18), one('decor_bank', 0, 0),
           one('decor_tanks', 70, 10), one('decor_bench_unit', 0, 2), one('decor_display', 0, 0)]
    small = [one('decor_run_clamp', 55, 16), one('decor_run_flange', 40, 20), one('decor_run_elbow', 30, 55),
             one('decor_run_tee', 35, 12), one('decor_tray', 35, 40), one('decor_tray_rod', 40, 14),
             one('decor_tray_end', -50, 20), one('decor_tray_bend', 20, 25), one('decor_tray_tie', -50, 20)]
    return big, small


def look(camera, az, el, corners):
    """Point an orthographic camera at the corners from azimuth/elevation (degrees) and fit them."""
    a, e = math.radians(az), math.radians(el)
    toward = Vector((math.sin(a) * math.cos(e), math.sin(e), math.cos(a) * math.cos(e)))
    back = blender(toward)
    quat = (-back).to_track_quat('-Z', 'Y')
    right, up = quat @ Vector((1, 0, 0)), quat @ Vector((0, 1, 0))
    xs = [c.dot(right) for c in corners]
    ys = [c.dot(up) for c in corners]
    mid = right * (min(xs) + max(xs)) / 2 + up * (min(ys) + max(ys)) / 2
    mid += back.normalized() * (sum(c.dot(back.normalized()) for c in corners) / len(corners))
    camera.location = mid + back.normalized() * 30
    camera.rotation_euler = quat.to_euler()
    camera.data.ortho_scale = max(max(xs) - min(xs), max(ys) - min(ys)) * 1.1


# Where the vault is seen from, in room 3's own space, the eye 1.6 m over the floor: from across the room, aslant, and
# 1.2 m from the wall, at a jaw and up at a corner.
VAULT_EYES = (('vault_far', (0, 1.6, 6.0), (0, 2.0, -2.8)), ('vault_aslant', (2.2, 1.6, 0.6), (0.1, 2.0, -2.8)),
              ('vault_close', (0.4, 1.6, -1.6), (1.45, 1.75, -2.8)), ('vault_corner', (0.7, 1.6, -1.45), (1.6, 3.4, -2.8)))


def vault_views(out_dir, parts):
    """
    The vault on the south face of room 3's inner wall, in a stand-in for the room with its laser, the equipment beside
    the door and the pipes over it: the jaws shut under a red strip, and open under a green one.
    """
    scene = bpy.context.scene
    face = -2.8

    def placed(name, at, **kw):
        copy = parts[name].copy()
        scene.collection.objects.link(copy)
        copy.matrix_world = game_matrix(offset=at, **kw)
        copy.hide_render = False
        return copy

    for on, label in ((True, 'shut'), (False, 'open')):
        back = 0.0 if on else 0.15
        items = [placed('vault_frame', (0, 0, face)), placed('vault_jaw_side', (back, 0, face)),
                 placed('vault_jaw_side', (-back, 0, face), scale=(-1, 1, 1)), placed('vault_jaw_top', (0, back, face))]
        strip = placed('vault_strip_state', (0, 0, face))
        strip.data = strip.data.copy()
        strip.data.materials.clear()
        strip.data.materials.append(glow_material(f'Preview_Vault_{label}', (1.0, 0.03, 0.02) if on else (0.02, 1.0, 0.2), 1.6))
        items.append(strip)
        items += [placed('decor_bank', (-3.75, 0, face)), placed('decor_cabinet', (3.28, 0, face)),
                  placed('decor_cabinet', (4.22, 0, face))]
        items += [placed('laser_post_tall', (s * 1.1, 0, -3.0), yaw=0.0 if s < 0 else math.pi) for s in (-1, 1)]
        items.append(placed('laser_header', (0, 0, -3.0), scale=(2.4, 1, 1)))
        stage_only(items)

        wall = plain_material('Preview_Room', (0.62, 0.6, 0.56))
        floor = plain_material('Preview_Floor', (0.42, 0.42, 0.42))
        dark = plain_material('Preview_Run', (0.05, 0.055, 0.07))
        lamp = glow_material('Preview_Lamp', (1.0, 0.95, 0.9), 2.2)
        stand = [slab(-10, 10, -0.1, 0, -7.2, 7.2, floor), slab(-10, 10, 5, 5.1, -7.2, 7.2, wall),
                 slab(-10, -1.2, 0, 5, -3.2, face, wall), slab(1.2, 10, 0, 5, -3.2, face, wall),
                 slab(-1.2, 1.2, 3.2, 5, -3.2, face, wall), slab(-10, 10, 0, 5, -7.2, -6.8, wall),
                 slab(-10.2, -9.8, 0, 5, -7.2, 7.2, wall), slab(9.8, 10.2, 0, 5, -7.2, 7.2, wall),
                 slab(-9.6, 9.4, 4.38, 4.52, -2.72, -2.58, dark), slab(-9.6, 9.4, 4.19, 4.29, -2.69, -2.59, dark)]
        for s in (-1, 1):
            stand.append(slab(*sorted((s * 1.55, s * 9.8)), 2.43, 2.57, face, face + 0.045, dark))
        stand += [slab(x - 1.2, x + 1.2, 4.944, 4.95, z - 0.6, z + 0.6, lamp) for x in (-6.667, 0, 6.667) for z in (-5, -1, 3)]
        if on:
            beam = glow_material('Preview_Laser', (1.0, 0.02, 0.02), 1.4)
            stand += [slab(-1.0, 1.0, y - 0.008, y + 0.008, -3.01, -2.99, beam) for y in (0.3 * k for k in range(1, 11))]
            stand += [slab(x - 0.006, x + 0.006, 0, 3.2, -3.01, -2.99, beam) for x in (0.3 * k for k in range(-3, 4))]
        stand.append(area_lamp('preview_bounce', (0.95, 0.95, 1.0), 110, (0.0, 1.4, 2.5), 5.0, (0, 0.1, -1)))
        shoot(out_dir, [(f'{name}_{label}', eye, target) for name, eye, target in VAULT_EYES])
        for obj in (*stand, *items):
            bpy.data.objects.remove(obj, do_unlink=True)


def skylight_views(out_dir, parts):
    """
    The skylight in a stand-in for the escape chamber (floor, walls, ceiling with its hole, its lamps, the pale shaft and a
    blue sky): from just inside the door looking in, and from under it looking up.
    """
    scene = bpy.context.scene

    def placed(name, at, **kw):
        copy = parts[name].copy()
        scene.collection.objects.link(copy)
        copy.matrix_world = game_matrix(offset=at, **kw)
        copy.hide_render = False
        return copy

    def round_of(name, points, faces, material):
        mesh = bpy.data.meshes.new(name)
        mesh.from_pydata([blender(Vector(p)) for p in points], [], faces)
        mesh.materials.append(material)
        obj = bpy.data.objects.new(name, mesh)
        scene.collection.objects.link(obj)
        return obj

    items = [placed('skylight_collar', (0, 6, 0)), placed('skylight_frame', (0, 8.4, 0)),
             placed('decor_cabinet', (2.88, 0, 3.8), yaw=math.pi), placed('decor_cabinet', (-3.8, 0, 3.25), yaw=math.pi / 2)]
    stage_only(items)

    wall = plain_material('Preview_Room', (0.62, 0.6, 0.56))
    floor = plain_material('Preview_Floor', (0.42, 0.42, 0.42))
    lamp = glow_material('Preview_Lamp', (1.0, 0.95, 0.9), 2.2)
    n, half = 64, SKY_R + 0.01
    angles = [2 * math.pi * i / n for i in range(n)]
    rim = [(SKY_R * math.sin(a), SKY_R * math.cos(a)) for a in angles]
    square = [(half * math.sin(a) / max(abs(math.sin(a)), abs(math.cos(a))),
               half * math.cos(a) / max(abs(math.sin(a)), abs(math.cos(a)))) for a in angles]
    ring = [(i, (i + 1) % n) for i in range(n)]
    stand = [slab(-4, 4, -0.1, 0, -4, 4, floor), slab(-4.2, -4, 0, 6, -4, 4, wall), slab(4, 4.2, 0, 6, -4, 4, wall),
             slab(-4, 4, 0, 6, -4.2, -4, wall), slab(-4, -1.1, 0, 6, 4, 4.2, wall), slab(1.1, 4, 0, 6, 4, 4.2, wall),
             slab(-1.1, 1.1, 3.2, 6, 4, 4.2, wall),
             slab(-4, -half, 6, 6.3, -4, 4, wall), slab(half, 4, 6, 6.3, -4, 4, wall),
             slab(-half, half, 6, 6.3, -4, -half, wall), slab(-half, half, 6, 6.3, half, 4, wall),
             round_of('preview_spandrel', [(x, 6, z) for x, z in (*rim, *square)],
                      [(i, n + i, n + j, j) for i, j in ring], wall)]
    # The shaft in two bands, the upper one brighter, and the sky over it.
    for y0, y1, glow in ((6, 7.3, 0.55), (7.3, 8.4, 0.95)):
        stand.append(round_of('preview_shaft', [(x, y, z) for y in (y0, y1) for x, z in rim],
                              [(i, j, n + j, n + i) for i, j in ring], glow_material(f'Preview_Shaft{glow}', (0.8, 0.85, 0.95), glow)))
    stand.append(round_of('preview_sky', [(x, 8.45, z) for x, z in rim], [tuple(range(n))],
                          glow_material('Preview_Sky', (0.08, 0.3, 0.9), 1.0)))
    stand += [slab(x - 1.2, x + 1.2, 5.94, 5.95, z - 0.6, z + 0.6, lamp) for x in (-2, 2) for z in (-2, 2)]
    stand.append(area_lamp('preview_bounce', (0.95, 0.95, 1.0), 160, (0.0, 2.0, 0.0), 5.0, (0, 1, 0)))
    stand.append(area_lamp('preview_day', (1.0, 0.94, 0.82), 120, (0.0, 8.2, 0.0), 2.0, (0, -1, 0)))
    shoot(out_dir, [('skylight_door', (0, 1.6, 3.5), (0, 3.6, 0)), ('skylight_up', (0.6, 1.6, 1.4), (0, 8.4, 0)),
                    ('skylight_close', (1.6, 4.2, 1.9), (0, 6.4, 0))])
    for obj in (*stand, *items):
        bpy.data.objects.remove(obj, do_unlink=True)


def triad_views(out_dir, parts):
    """
    The emblem on the wall right of room 7's gate, in a stand-in for the room with the gate shut, the rail and the post
    behind it, the racks beyond and the pipes over it: from the entrance, from close and aslant, with no plate held,
    with two and with all three.
    """
    scene = bpy.context.scene
    face, at = -6.8, (3.6, 2.25, -6.8)

    def placed(name, where, **kw):
        copy = parts[name].copy()
        scene.collection.objects.link(copy)
        copy.matrix_world = game_matrix(offset=where, **kw)
        copy.hide_render = False
        return copy

    lit = glow_material('Preview_Triad_Lit', (0.02, 1.0, 0.2), 1.35)
    dim = glow_material('Preview_Triad_Dim', (0.023, 0.152, 1.0), 0.8)
    off = glow_material('Preview_Triad_Off', (0.01, 0.016, 0.033), 1.0)
    for held, label in (((), 'none'), ((0, 2), 'two'), ((0, 1, 2), 'all')):
        items = [placed('triad_plate', at), placed('triad_rings', at), placed('triad_strip_state', at)]
        strip = items[-1]
        strip.data = strip.data.copy()
        strip.data.materials.clear()
        for material in (lit, dim, off):
            strip.data.materials.append(material)
        for polygon in strip.data.polygons:
            x, y, z = polygon.center
            x, y = x, z  # the part's own frame: the game's (x, y, z) is Blender's (x, -z, y)
            if math.hypot(x, y - TRIAD_CENTRE) < 0.2:
                polygon.material_index = 0 if len(held) == 3 else 2
                continue
            ring = min(range(3), key=lambda i: abs(math.hypot(x - TRIAD_CENTRES[i][0], y - TRIAD_CENTRES[i][1])
                                                   - TRIAD_RADIUS))
            polygon.material_index = 0 if ring in held else 1
        items += [placed('decor_rack', (6.12, 0, face)), placed('decor_rack', (6.85, 0, face)),
                  placed('decor_cabinet', (7.7, 0, face)), placed('decor_bank', (-3.75, 0, face)),
                  placed('trim_stud', (5.0, 2.5, face + 0.065), scale=(1.9, 1.9, 1)),
                  placed('trim_stud', (5.0, 3.75, face + 0.065), scale=(1.9, 1.9, 1))]
        stage_only(items)

        wall = plain_material('Preview_Room', (0.62, 0.6, 0.56))
        floor = plain_material('Preview_Floor', (0.42, 0.42, 0.42))
        dark = plain_material('Preview_Run', (0.05, 0.055, 0.07))
        gate = plain_material('Preview_Gate', (0.12, 0.13, 0.16))
        lamp = glow_material('Preview_Lamp', (1.0, 0.95, 0.9), 2.2)
        stand = [slab(-12, 12, -0.1, 0, -10, 10, floor), slab(-12, 12, 5, 5.1, -10, 10, wall),
                 slab(-12, -1.2, 0, 5, -7.2, face, wall), slab(1.2, 8.8, 0, 5, -7.2, face, wall),
                 slab(9.2, 12, 0, 5, -7.2, face, wall), slab(-1.2, 1.2, 3.2, 5, -7.2, face, wall),
                 slab(-1.2, 1.2, 0, 3.2, -7.08, -6.92, gate), slab(-1.5, -1.2, 0, 3.5, -7.25, -6.75, dark),
                 slab(1.2, 1.5, 0, 3.5, -7.25, -6.75, dark), slab(-1.5, 1.5, 3.2, 3.5, -7.25, -6.75, dark),
                 slab(-12, 12, 0, 5, -10, -9.8, wall), slab(-12.2, -11.8, 0, 5, -10, 10, wall),
                 slab(11.8, 12.2, 0, 5, -10, 10, wall), slab(1.5, 8.8, 2.43, 2.57, face, face + 0.045, dark),
                 slab(1.5, 5.77, 0, 0.14, face, face + 0.03, dark), slab(4.93, 5.07, 0, 5, face, face + 0.065, dark),
                 slab(1.5, 8.8, 4.88, 5, face, face + 0.05, dark),
                 slab(-11.4, 8.3, 4.38, 4.52, -6.72, -6.58, dark), slab(-11.4, 8.3, 4.19, 4.29, -6.69, -6.59, dark)]
        stand += [slab(x - 1.2, x + 1.2, 4.944, 4.95, z - 0.6, z + 0.6, lamp) for x in (-8, 0, 8) for z in (-4, 0, 4)]
        stand.append(area_lamp('preview_bounce', (0.95, 0.95, 1.0), 220, (1.5, 2.0, 1.5), 6.0, (0, 0.1, -1)))
        shoot(out_dir, [(f'triad_{name}_{label}', eye, target) for name, eye, target in (
            ('entrance', (0, 1.62, 8.5), (2.0, 2.0, -7)), ('close', (2, 1.62, -3), (3.5, 2.2, face)),
            ('aslant', (-0.6, 1.62, -4.6), (3.6, 2.25, face)))])
        for obj in (*stand, *items):
            bpy.data.objects.remove(obj, do_unlink=True)


# The fan from room 5's shuttle, from its south deck and from the island under it, and close. The wall it is in stands
# at z = 0 here, 11.8 m north of the room's middle.
FAN_EYES = (('fan_shuttle', (0, 1.6, 10.8), (0, 3.7, 0)), ('fan_deck', (-2, 1.6, 21.8), (0, 3.8, 0)),
            ('fan_under', (0.8, 1.6, 3.8), (0, 4.0, 0)), ('fan_close', (1.9, 3.9, 3.1), (0, 4.7, 0)))


def fan_views(out_dir, parts):
    """
    The fan in a stand-in for room 5: its north wall with the hole, the duct and the lamp the game draws behind it, the
    floors either side of the pit, the steel and the pipes round it and the ceiling's lamps. The light on the floor and
    the shaft are the game's own shaders' and are not here.
    """
    scene = bpy.context.scene
    items = []
    for name, turn in (('fan_housing', 0), ('fan_guard', 0), ('fan_rotor', 25)):
        copy = parts[name].copy()
        scene.collection.objects.link(copy)
        copy.matrix_world = game_matrix(offset=(0, 4.75, 0), turn=math.radians(turn))
        copy.hide_render = False
        items.append(copy)
    plate = parts['plate_base'].copy()
    scene.collection.objects.link(plate)
    plate.matrix_world = game_matrix(offset=(0, 0, 2.8))
    plate.hide_render = False
    items.append(plate)
    stage_only(items)

    wall = plain_material('Preview_Room', (0.62, 0.6, 0.56))
    floor = plain_material('Preview_Floor', (0.42, 0.42, 0.42))
    pit = plain_material('Preview_Pit', (0.02, 0.03, 0.05))
    steel = plain_material('Preview_Steel', (0.3, 0.31, 0.33))
    lamp = glow_material('Preview_Lamp', (1.0, 0.95, 0.9), 2.6)
    hole = 1.18
    low, high = 4.75 - hole, 4.75 + hole
    stand = [slab(-10, -7.2, 0, 7, -0.4, 0, wall), slab(-4.8, -hole, 0, 7, -0.4, 0, wall), slab(hole, 10, 0, 7, -0.4, 0, wall),
             slab(-hole, hole, 0, low, -0.4, 0, wall), slab(-hole, hole, high, 7, -0.4, 0, wall),
             slab(-7.2, -4.8, 3.2, 7, -0.4, 0, wall), slab(-7.2, -4.8, 0, 3.2, -0.5, -0.4, pit),
             slab(-10.2, -10, 0, 7, 0, 24, wall), slab(10, 10.2, 0, 7, 0, 24, wall), slab(-10, 10, 0, 7, 23.8, 24, wall),
             slab(-10, 10, -0.1, 0, 0, 5.8, floor), slab(-10, 10, -2.1, -2, 5.8, 14.8, pit),
             slab(-10, 10, -0.1, 0, 14.8, 23.8, floor), slab(-10, 10, 7, 7.3, -0.4, 24, wall),
             slab(-1.5, 1.5, -0.3, 0.02, 11.8, 13.8, steel)]
    # The rail, the posts (the one behind the fan cut), the pipes and the cable tray.
    stand += [slab(-4.5, 9.8, 2.43, 2.57, 0, 0.045, steel), slab(-9.8, -7.5, 2.43, 2.57, 0, 0.045, steel),
              slab(-1.07, -0.93, 0, low + 0.01 - 0.17, 0, 0.065, steel), slab(-1.07, -0.93, 6.1, 7, 0, 0.065, steel),
              slab(3.93, 4.07, 0, 7, 0, 0.065, steel), slab(8.93, 9.07, 0, 7, 0, 0.065, steel),
              slab(-9.8, 9.8, 6.2, 6.29, 0.1, 0.19, steel), slab(-9.8, 9.8, 6.42, 6.49, 0.1, 0.19, steel),
              slab(-0.25, 0.25, 6.66, 6.74, 0, 14, steel), slab(2.1, 3.4, 0, 2.16, 0, 0.3, steel),
              slab(-7.2, -4.8, 3.75, 4.25, 0.2, 0.25, pit)]

    def disc(name, z, radius, material):
        points = [blender(V(radius * math.cos(a), 4.75 + radius * math.sin(a), z))
                  for a in (2 * math.pi * i / 48 for i in range(48))]
        mesh = bpy.data.meshes.new(name)
        mesh.from_pydata(points, [], [tuple(range(48))])
        mesh.materials.append(material)
        obj = bpy.data.objects.new(name, mesh)
        scene.collection.objects.link(obj)
        return obj

    # The duct in three rings, each paler than the one before, and the lamp at its end.
    for (z0, z1), level in zip(((0, -0.45), (-0.45, -0.9), (-0.9, -1.3)), (0.2, 0.45, 0.9)):
        n = 48
        points = [blender(V(1.13 * math.cos(a), 4.75 + 1.13 * math.sin(a), z))
                  for z in (z0, z1) for a in (2 * math.pi * i / n for i in range(n))]
        mesh = bpy.data.meshes.new('preview_duct')
        mesh.from_pydata(points, [], [(i, (i + 1) % n, n + (i + 1) % n, n + i) for i in range(n)])
        mesh.materials.append(glow_material(f'Preview_Duct{level}', (0.8, 0.9, 1.0), level))
        obj = bpy.data.objects.new('preview_duct', mesh)
        scene.collection.objects.link(obj)
        stand.append(obj)
    stand.append(disc('preview_diffuser', -1.3, 1.13, glow_material('Preview_Diffuser', (0.82, 0.92, 1.0), 2.1)))

    stand += [slab(x - 1.2, x + 1.2, 6.94, 6.95, z - 0.6, z + 0.6, lamp) for x in (-5, 0, 5) for z in (4, 11, 18)]
    for z, power in ((3.5, 130), (11, 130), (19, 130)):
        stand.append(area_lamp(f'preview_ceiling{z}', (0.96, 0.96, 1.0), power, (0.0, 6.5, z), 6.0, (0, -1, 0)))
    stand.append(area_lamp('preview_bounce', (0.95, 0.95, 1.0), 90, (0.0, 0.6, 9.0), 8.0, (0, 1, -0.6)))
    stand.append(area_lamp('preview_work', (0.82, 0.9, 1.0), 25, (0.0, 4.75, -1.0), 1.8, (0, -0.35, 1)))
    shoot(out_dir, FAN_EYES)
    for obj in (*stand, *items):
        bpy.data.objects.remove(obj, do_unlink=True)


def sun(name, energy, colour, toward, angle):
    light = bpy.data.lights.new(name, 'SUN')
    light.energy, light.color, light.angle = energy, colour, math.radians(angle)
    obj = bpy.data.objects.new(name, light)
    obj.rotation_euler = (-blender(Vector(toward))).to_track_quat('-Z', 'Y').to_euler()
    bpy.context.scene.collection.objects.link(obj)
    return obj


def render_previews(out_dir, parts, sheets=None):
    out_dir.mkdir(parents=True, exist_ok=True)
    preview_materials()
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.samples = 40
    scene.cycles.use_denoising = True
    scene.render.film_transparent = True
    scene.view_settings.view_transform = 'Standard'
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGBA'
    world = bpy.data.worlds.new('preview')
    world.use_nodes = True
    background = world.node_tree.nodes['Background']
    background.inputs[0].default_value = (0.78, 0.76, 0.73, 1)
    background.inputs[1].default_value = 0.62
    scene.world = world
    # Warm soft key from the upper left, a cooler fill from the right, a rim from behind.
    sun('key', 2.3, (1.0, 0.93, 0.83), (-0.55, 0.8, 0.55), 40)
    sun('fill', 0.75, (0.88, 0.92, 1.0), (0.9, 0.25, 0.35), 60)
    sun('rim', 0.8, (1.0, 0.97, 0.93), (0.25, 0.55, -0.85), 30)
    camera = bpy.data.objects.new('cam', bpy.data.cameras.new('cam'))
    camera.data.type = 'ORTHO'
    scene.collection.objects.link(camera)
    scene.camera = camera
    bpy.ops.mesh.primitive_plane_add(size=60)
    ground = bpy.context.active_object
    ground.is_shadow_catcher = True
    orb = orb_material()
    line = bpy.data.materials['Kit_State'].copy()
    line.node_tree.nodes.get('Principled BSDF').inputs['Emission Color'].default_value = (0.3, 0.75, 1.0, 1)
    line.node_tree.nodes.get('Principled BSDF').inputs['Emission Strength'].default_value = 1.4
    for obj in parts.values():
        obj.hide_render = True

    if sheets is None:
        objects, props = assemblies()
        big, small = fittings()
        sheets = (('kit_objects', objects, 3, 534), ('kit_props', props, 4, 400), ('kit_fittings', big, 3, 534),
                  ('kit_runs', small, 3, 400))
    grey = np.array([0.505, 0.505, 0.505])
    for sheet, cells, cols, cell in sheets:
        width = min(1600, cols * cell)
        scene.render.resolution_x = scene.render.resolution_y = cell
        rows = math.ceil(len(cells) / cols)
        canvas = np.ones((rows * cell, width, 4), dtype=np.float32)
        canvas[..., :3] = grey
        for index, (items, az, el) in enumerate(cells):
            placed = []
            for name, kw in items:
                source = parts[name]
                copy = source.copy()
                if name == 'plate_line_state':
                    copy.data = source.data.copy()
                    copy.data.materials.clear()
                    copy.data.materials.append(line)
                if name == 'node_orb':
                    copy.data = source.data.copy()
                    copy.data.materials.clear()
                    copy.data.materials.append(orb)
                scene.collection.objects.link(copy)
                anchor = source.location
                at = (anchor.x, anchor.z, -anchor.y)
                copy.matrix_world = game_matrix(at=at, tilt=source.rotation_euler.x, **kw)
                copy.hide_render = False
                placed.append(copy)
            bpy.context.view_layer.update()
            corners = [o.matrix_world @ Vector(c) for o in placed for c in o.bound_box]
            low = min(c.z for c in corners)
            ground.location = (0, 0, low - 0.001)
            look(camera, az, el, corners)
            path = out_dir / f'_{sheet}_{index}.png'
            scene.render.filepath = str(path)
            bpy.ops.render.render(write_still=True)
            image = bpy.data.images.load(str(path))
            pixels = np.empty(cell * cell * 4, dtype=np.float32)
            image.pixels.foreach_get(pixels)
            pixels = pixels.reshape(cell, cell, 4)
            bpy.data.images.remove(image)
            path.unlink()
            row, col = divmod(index, cols)
            x0 = col * (width // cols)
            y0 = (rows - 1 - row) * cell
            w = min(cell, width - x0)
            alpha = pixels[:, :w, 3:4]
            canvas[y0:y0 + cell, x0:x0 + w, :3] = pixels[:, :w, :3] * alpha + grey * (1 - alpha)
            for o in placed:
                bpy.data.objects.remove(o, do_unlink=True)
        image = bpy.data.images.new(sheet, width, rows * cell, alpha=True)
        image.pixels.foreach_set(canvas.ravel())
        image.filepath_raw = str(out_dir / f'{sheet}.png')
        image.file_format = 'PNG'
        image.save()
        print(f'preview: {image.filepath_raw}')


def main():
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    preview = Path(argv[argv.index('--preview') + 1]).resolve() if '--preview' in argv else None
    clear_scene()
    materials = make_materials()
    parts, tris = {}, {}
    for name, fn, at, tilt, ground in PARTS:
        parts[name], tris[name] = build_object(name, fn, at, tilt, ground, materials)
    export(OUTPUT)
    size = OUTPUT.stat().st_size
    print(f'{OUTPUT.name}: {size / 1024:.0f} KB, {len(parts)} parts, {sum(tris.values())} triangles')
    over = check_budgets(tris)
    if preview:
        render_previews(preview, parts)
        window_views(preview, parts)
        dock_views(preview, parts)
        crane_views(preview, parts)
        vault_views(preview, parts)
        skylight_views(preview, parts)
        triad_views(preview, parts)
        fan_views(preview, parts)
    if over:
        print('FAIL over budget:', ', '.join(over))
        sys.exit(1)


if __name__ == '__main__':
    main()
