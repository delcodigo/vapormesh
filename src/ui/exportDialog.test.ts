import { describe, expect, it } from 'vitest';
import { cleanName } from './exportDialog';

describe('cleanName', () => {
  it('makes a safe file name and drops a typed extension', () => {
    expect(cleanName(' My Crate.obj ')).toBe('My_Crate');
    expect(cleanName('a/b:c')).toBe('a_b_c');
    expect(cleanName('crate.v2')).toBe('crate.v2');
    expect(cleanName('  .obj')).toBe('');
  });
});
