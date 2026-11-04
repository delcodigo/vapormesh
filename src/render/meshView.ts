import * as THREE from 'three';
import type { Mesh } from '@/core';
import type { ModelerState } from '@/modeler';
import { THEME } from '@/theme';

const { wire: EDGE, point: POINT, selected: SELECTED, selectedFill: SELECTED_FILL } = THEME;

/** A key for the edge between two points that is the same whichever way round it is written. */
const edgeKey = (a: number, b: number, count: number) => (a < b ? a * count + b : b * count + a);

/** Each edge once, as line-segment positions. */
function uniqueEdges(mesh: Mesh): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  const count = mesh.points.length;
  mesh.polygons.forEach(({ points }, pi) => {
    if (mesh.hidden.has(pi)) return;
    points.forEach((a, i) => {
      const b = points[(i + 1) % points.length]!;
      const key = edgeKey(a, b, count);
      if (seen.has(key)) return;
      seen.add(key);
      pushSegment(out, mesh, a, b);
    });
  });
  return out;
}

function pushSegment(out: number[], mesh: Mesh, a: number, b: number): void {
  const p = mesh.points[a]!;
  const q = mesh.points[b]!;
  out.push(p[0], p[1], p[2], q[0], q[1], q[2]);
}

function pushPoint(out: number[], mesh: Mesh, a: number): void {
  const p = mesh.points[a]!;
  out.push(p[0], p[1], p[2]);
}

/** The visible polygons as a triangle fan each, for filling the depth buffer. */
function fanPositions(mesh: Mesh, out: number[]): void {
  mesh.polygons.forEach(({ points }, pi) => {
    if (mesh.hidden.has(pi)) return;
    for (let i = 1; i < points.length - 1; i++) {
      pushPoint(out, mesh, points[0]!);
      pushPoint(out, mesh, points[i]!);
      pushPoint(out, mesh, points[i + 1]!);
    }
  });
}

type PartKind = 'mesh' | 'lines' | 'points';
interface Part {
  kind: PartKind;
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  order: number;
}

/**
 * The wireframe, points and selection highlight of the model as geometry, built once and shared by every viewport's
 * MeshView (each puts the same geometry and materials in its own scene), instead of once per viewport.
 */
export class MeshParts {
  parts: Part[] = [];
  private built = '';

  constructor(private state: ModelerState) {}

  /** Rebuild if the state or the `occlude` choice changed since the last call. With `occlude`, only what the model does not cover is drawn. */
  update(occlude: boolean): Part[] {
    const key = `${this.state.version}|${occlude}`;
    if (this.built === key) return this.parts;
    this.built = key;
    this.dispose();
    const parts: Part[] = [];
    const lines = (pos: number[], color: number, order: number) => {
      if (!pos.length) return;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      parts.push({ kind: 'lines', geometry, material: new THREE.LineBasicMaterial({ color, depthTest: occlude }), order });
    };
    const points = (pos: number[], color: number, size: number, order: number) => {
      if (!pos.length) return;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      parts.push({ kind: 'points', geometry, material: new THREE.PointsMaterial({ color, size, sizeAttenuation: false, depthTest: occlude }), order });
    };

    const { mesh, mode, selectedPoints, selectedPolygons } = this.state;
    if (occlude) {
      // Invisible geometry that only writes depth, pushed back a little so edges lying on a surface still show.
      const hull: number[] = [];
      this.state.layers.forEach((layer, i) => {
        if (i === this.state.activeLayer || !this.state.isLayerHidden(i)) fanPositions(layer, hull);
      });
      if (hull.length) {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.Float32BufferAttribute(hull, 3));
        const material = new THREE.MeshBasicMaterial({
          colorWrite: false,
          side: THREE.DoubleSide,
          polygonOffset: true,
          polygonOffsetFactor: 1,
          polygonOffsetUnits: 1,
        });
        parts.push({ kind: 'mesh', geometry, material, order: -1 });
      }
    }
    this.state.layers.forEach((layer, i) => {
      if (i !== this.state.activeLayer && !this.state.isLayerHidden(i)) lines(uniqueEdges(layer), THEME.backgroundWire, 0);
    });
    const edges = new Set<number>();
    const edgePos: number[] = [];
    const selEdgePos: number[] = [];
    const fillPos: number[] = [];
    const count = mesh.points.length;

    mesh.polygons.forEach((poly, pi) => {
      if (mesh.hidden.has(pi)) return;
      const ids = poly.points;
      const selected = mode === 'polygons' && selectedPolygons.has(pi);
      for (let i = 0; i < ids.length; i++) {
        const a = ids[i]!;
        const b = ids[(i + 1) % ids.length]!;
        const edge = edgeKey(a, b, count);
        if (selected) pushSegment(selEdgePos, mesh, a, b);
        if (!edges.has(edge)) {
          edges.add(edge);
          pushSegment(edgePos, mesh, a, b);
        }
      }
      if (selected) {
        for (let i = 1; i < ids.length - 1; i++) {
          pushPoint(fillPos, mesh, ids[0]!);
          pushPoint(fillPos, mesh, ids[i]!);
          pushPoint(fillPos, mesh, ids[i + 1]!);
        }
      }
    });

    if (fillPos.length) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(fillPos, 3));
      const material = new THREE.MeshBasicMaterial({
        color: SELECTED_FILL,
        transparent: true,
        opacity: 0.28,
        side: THREE.DoubleSide,
        depthTest: occlude,
      });
      parts.push({ kind: 'mesh', geometry, material, order: 1 });
    }
    lines(edgePos, EDGE, 2);
    lines(selEdgePos, SELECTED, 3);

    const { activeTool, numericOp } = this.state;
    const usesPivot = (t: string | null) => t === 'rotate' || t === 'size';
    if (usesPivot(activeTool) || usesPivot(numericOp)) {
      const pivot = this.state.pivot();
      if (pivot) points([...pivot], THEME.pivot, 11, 6);
    }

    if (mode === 'points') {
      const all: number[] = [];
      const sel: number[] = [];
      const hidden = mesh.hiddenPoints();
      mesh.points.forEach((p, i) => {
        if (!hidden.has(i)) (selectedPoints.has(i) ? sel : all).push(p[0], p[1], p[2]);
      });
      points(all, POINT, 4, 4);
      points(sel, SELECTED, 8, 5);
    }
    this.parts = parts;
    return parts;
  }

  private dispose(): void {
    for (const { geometry, material } of this.parts) {
      geometry.dispose();
      material.dispose();
    }
    this.parts = [];
  }
}

/** Draws a ModelerState's mesh as wireframe + points + selection highlight. One instance per viewport. */
export class MeshView {
  readonly group = new THREE.Group();
  private built: Part[] | null = null;

  constructor(
    state: ModelerState,
    private shared: MeshParts = new MeshParts(state),
  ) {}

  /** Show the current parts, replacing the ones shown before if the model changed. */
  update(occlude = false): void {
    const parts = this.shared.update(occlude);
    if (parts === this.built) return;
    this.built = parts;
    this.group.clear(); // the geometry and materials belong to MeshParts: only the objects are ours
    for (const { kind, geometry, material, order } of parts) {
      const obj =
        kind === 'mesh' ? new THREE.Mesh(geometry, material) : kind === 'lines' ? new THREE.LineSegments(geometry, material) : new THREE.Points(geometry, material);
      obj.renderOrder = order;
      this.group.add(obj);
    }
  }
}
