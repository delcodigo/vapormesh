import { describe, expect, it } from 'vitest';
import { assignAutoUvs, defaultPalette, Mesh, type Vec3 } from '@/core';
import { box } from '@/modeler/primitives';
import { exportGltf, GltfFormatError, parseGltf } from './gltf';

const palette = defaultPalette();
const cube = () => {
  const m = box(1, 2, 3);
  assignAutoUvs(m);
  return m;
};
const jsonOf = (glb: Uint8Array) => {
  const dv = new DataView(glb.buffer, glb.byteOffset);
  return JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + dv.getUint32(12, true))));
};
const area = (m: Mesh) => m.points.reduce((s, p) => s + Math.abs(p[0]) + Math.abs(p[1]) + Math.abs(p[2]), 0);

describe('exportGltf', () => {
  it('writes a valid glb header with one node and primitive per layer and surface', () => {
    const { bytes, binary, triangles } = exportGltf([cube()], palette);
    const dv = new DataView(bytes.buffer);
    expect(binary).toBe(true);
    expect(dv.getUint32(0, true)).toBe(0x46546c67);
    expect(dv.getUint32(8, true)).toBe(bytes.length);
    expect(bytes.length % 4).toBe(0);
    expect(triangles).toBe(12);
    const json = jsonOf(bytes);
    expect(json.nodes).toHaveLength(1);
    expect(json.meshes[0].primitives).toHaveLength(1);
    expect(json.materials).toHaveLength(1);
    const pos = json.accessors[json.meshes[0].primitives[0].attributes.POSITION];
    expect(pos.min).toEqual([-0.5, -1, -1.5]);
  });

  it('honours options: no uvs, normals or materials; scale; merge; text form', () => {
    const { bytes } = exportGltf([cube(), cube()], palette, { uvs: false, normals: false, materials: false, scale: 2, merge: true, binary: false });
    const json = JSON.parse(new TextDecoder().decode(bytes));
    expect(json.nodes).toHaveLength(1);
    expect(json.meshes[0].primitives).toHaveLength(2);
    expect(json.materials).toBeUndefined();
    expect(Object.keys(json.meshes[0].primitives[0].attributes)).toEqual(['POSITION']);
    expect(json.accessors[0].max).toEqual([1, 2, 3]);
    expect(json.buffers[0].uri).toMatch(/^data:application\/octet-stream;base64,/);
  });

  it('embeds textures with nearest sampling and marks unlit materials', () => {
    const m = cube();
    m.surfaces[0]!.texture = 'Checker';
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const json = jsonOf(exportGltf([m], palette, { images: new Map([['Checker', png]]), unlit: true }).bytes);
    expect(json.images).toHaveLength(1);
    expect(json.samplers[0].magFilter).toBe(9728);
    expect(json.materials[0].pbrMetallicRoughness.baseColorTexture.index).toBe(0);
    expect(json.extensionsUsed).toContain('KHR_materials_unlit');
  });
});

describe('parseGltf', () => {
  it('round-trips geometry, surfaces and UVs through a glb', () => {
    const m = cube();
    m.surfaces[0] = { ...m.surfaces[0]!, name: 'Wood', colorIndex: 40, specular: 0.5, doubleSided: true, smoothing: true, smoothingAngle: 60 };
    const back = parseGltf(exportGltf([m], palette).bytes, palette);
    expect(back.groups).toHaveLength(1);
    const g = back.groups[0]!.mesh;
    expect(g.points).toHaveLength(8); // welded again
    expect(g.polygons).toHaveLength(12); // triangles
    expect(g.polygons.every((p) => p.uvs?.length === 3)).toBe(true);
    expect(area(g)).toBeCloseTo(area(m), 4);
    expect(g.surfaces[0]).toMatchObject({ name: 'Wood', colorIndex: 40, specular: 0.5, doubleSided: true, smoothing: true, smoothingAngle: 60 });
  });

  it('round-trips the text form and detects flat versus smooth from normals', () => {
    const back = parseGltf(exportGltf([cube()], palette, { binary: false }).bytes, palette);
    expect(back.groups[0]!.mesh.surfaces[0]!.smoothing).toBe(false);
  });

  it('applies node transforms', () => {
    const glb = exportGltf([cube()], palette, { binary: false }).bytes;
    const json = JSON.parse(new TextDecoder().decode(glb));
    json.nodes[0].translation = [10, 0, 0];
    const back = parseGltf(new TextEncoder().encode(JSON.stringify(json)), palette);
    expect(Math.min(...back.groups[0]!.mesh.points.map((p: Vec3) => p[0]))).toBeCloseTo(9.5);
  });

  it('reports a missing external file and rejects other things', () => {
    const json = { asset: { version: '2.0' }, buffers: [{ uri: 'a.bin', byteLength: 4 }], bufferViews: [{ buffer: 0, byteLength: 4 }], accessors: [{ bufferView: 0, componentType: 5126, count: 1, type: 'SCALAR' }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], nodes: [{ mesh: 0 }] };
    expect(() => parseGltf(new TextEncoder().encode(JSON.stringify(json)), palette)).toThrow(/needs a\.bin/);
    expect(() => parseGltf(new TextEncoder().encode('nope'), palette)).toThrow(GltfFormatError);
    expect(() => parseGltf(new TextEncoder().encode(JSON.stringify({ asset: { version: '1.0' } })), palette)).toThrow(/2\.0/);
  });
});
