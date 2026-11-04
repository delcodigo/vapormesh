import { describe, expect, it } from 'vitest';
import { assignAutoUvs, defaultPalette } from '@/core';
import { exportParts, ModelerState } from '@/modeler';
import { box } from '@/modeler/primitives';
import { exportObj } from './obj';

const palette = defaultPalette();
const cube = () => {
  const m = box(1, 2, 3);
  assignAutoUvs(m);
  return m;
};
const lines = (s: string, prefix: string) => s.split('\n').filter((l) => l.startsWith(prefix));

describe('exportObj options', () => {
  it('can leave out UVs and materials', () => {
    const { obj, mtl } = exportObj([cube()], palette, 'a.mtl', { uvs: false, materials: false });
    expect(lines(obj, 'vt')).toHaveLength(0);
    expect(lines(obj, 'usemtl')).toHaveLength(0);
    expect(obj).not.toContain('mtllib');
    expect(lines(obj, 'f ')[0]).toMatch(/^f \d+ \d+ \d+ \d+$/);
    expect(mtl).toBe('');
  });

  it('triangulates, scales, and merges into one object', () => {
    const { obj, polygons } = exportObj([cube(), cube()], palette, 'a.mtl', { triangulate: true, scale: 2, merge: true });
    expect(polygons).toBe(24);
    expect(lines(obj, 'o ')).toEqual(['o Model']);
    expect(lines(obj, 'v ')[0]).toMatch(/^v -?1 -?2 -?3$/);
    expect(Math.max(...lines(obj, 'f ').flatMap((f) => f.slice(2).split(' ').map((c) => parseInt(c))))).toBe(16);
  });

  it('names objects and points surfaces at texture files', () => {
    const m = cube();
    m.surfaces[0]!.texture = 'Checker';
    const out = exportObj([m], palette, 'a.mtl', { names: ['Layer_4'], textures: new Map([['Checker', 'a_Checker.png']]) });
    expect(lines(out.obj, 'o ')).toEqual(['o Layer_4']);
    expect(out.mtl).toContain('map_Kd a_Checker.png');
  });
});

describe('exportParts', () => {
  const setup = () => {
    const state = new ModelerState(cube());
    state.layers[2] = cube();
    return state;
  };
  it('picks layers by scope', () => {
    const s = setup();
    expect(exportParts(s, { kind: 'all' }).map((p) => p.name)).toEqual(['Layer_1', 'Layer_3']);
    s.hiddenLayers.add(2);
    expect(exportParts(s, { kind: 'visible' }).map((p) => p.name)).toEqual(['Layer_1']);
    expect(exportParts(s, { kind: 'active' }).map((p) => p.name)).toEqual(['Layer_1']);
    expect(exportParts(s, { kind: 'layers', layers: [2, 5] }).map((p) => p.name)).toEqual(['Layer_3']);
  });
  it('exports the selection only, by points or by polygons', () => {
    const s = setup();
    s.mode = 'polygons';
    s.selectedPolygons.add(0);
    s.selectedPolygons.add(1);
    expect(exportParts(s, { kind: 'selection' })[0]!.mesh.polygons).toHaveLength(2);
    s.mode = 'points';
    const face = s.mesh.polygons[0]!.points;
    face.forEach((p) => s.selectedPoints.add(p));
    const part = exportParts(s, { kind: 'selection' })[0]!.mesh;
    expect(part.polygons).toHaveLength(1);
    expect(part.points).toHaveLength(4);
    s.selectedPoints.clear();
    expect(exportParts(s, { kind: 'selection' })).toEqual([]);
  });
  it('can skip hidden polygons', () => {
    const s = setup();
    s.mesh.hidden.add(0);
    expect(exportParts(s, { kind: 'active' }, true)[0]!.mesh.polygons).toHaveLength(5);
    expect(exportParts(s, { kind: 'active' })[0]!.mesh.polygons).toHaveLength(6);
  });
});
