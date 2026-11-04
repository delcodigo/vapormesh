import type * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { ModelerState } from '@/modeler';
import { createBall } from '@/modeler/primitives';
import { box } from '@/modeler/primitives';
import { MeshParts, MeshView } from './meshView';

describe('MeshView', () => {
  it('builds once for every viewport that shares the parts, and again only when the state changes', () => {
    const s = new ModelerState(box());
    const parts = new MeshParts(s);
    const a = new MeshView(s, parts);
    const b = new MeshView(s, parts);
    a.update();
    b.update();
    expect(a.group.children.length).toBeGreaterThan(0);
    expect(a.group.children[0]!.type).toBe(b.group.children[0]!.type);
    expect((a.group.children[0] as THREE.Mesh).geometry).toBe((b.group.children[0] as THREE.Mesh).geometry);
    const before = parts.parts;
    a.update();
    expect(parts.parts).toBe(before);
    s.applyPick(0, 'replace');
    a.update();
    expect(parts.parts).not.toBe(before);
  });

  it('draws a layer too big to spread into one call when hiding hidden lines', () => {
    const s = new ModelerState(createBall({ radius: [1, 1, 1], center: [0, 0, 0], sides: 200, segments: 100, axis: 'y' }));
    expect(() => new MeshView(s).update(true)).not.toThrow();
  });
});

describe('ModelerState.modelVersion', () => {
  it('stays put for selection changes and moves for edits', () => {
    const s = new ModelerState(box());
    const v = s.modelVersion;
    s.applyPick(1, 'replace');
    s.applySelection([0, 1], 'add');
    s.setMode('points');
    s.setTool('move');
    expect(s.modelVersion).toBe(v);
    s.changed();
    expect(s.modelVersion).toBe(v + 1);
  });
});
