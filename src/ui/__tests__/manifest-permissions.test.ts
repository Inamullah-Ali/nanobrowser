// The manifest's permission lists. The product omits the extension-owned panel; autorun keeps it for browser checks.
import { describe, expect, it } from 'vitest';
import { OPTIONAL_PERMISSIONS, permissionLists } from '../manifest-permissions';

const FOUR = ['tabGroups', 'notifications', 'downloads', 'downloads.open'];

describe('manifest permission lists', () => {
  it('the product makes the four optional and requires none of them', () => {
    const product = permissionLists('product');
    expect([...OPTIONAL_PERMISSIONS].sort()).toEqual([...FOUR].sort());
    for (const p of FOUR) expect(product.permissions).not.toContain(p);
    expect([...product.optional_permissions].sort()).toEqual([...FOUR].sort());
  });

  it('the product requires scripting, for the page border, and does not ask for activeTab', () => {
    const product = permissionLists('product');
    expect(product.permissions).toContain('scripting');
    expect(product.permissions).not.toContain('activeTab');
    expect(product.optional_permissions).not.toContain('activeTab');
  });

  it('the autorun build requires the four and has nothing optional', () => {
    const autorun = permissionLists('autorun');
    for (const p of FOUR) expect(autorun.permissions).toContain(p);
    expect(autorun.optional_permissions).toEqual([]);
  });

  it('only autorun builds request extension-owned UI permissions', () => {
    expect(permissionLists('product').permissions).not.toContain('sidePanel');
    expect(permissionLists('autorun').permissions).toContain('sidePanel');
    expect(permissionLists('product').permissions).not.toContain('contextMenus');
    expect(permissionLists('autorun').permissions).toContain('contextMenus');
  });

  it('both builds require the same other permissions', () => {
    const autorunOnly = ['sidePanel', 'contextMenus', 'unlimitedStorage'];
    const others = (list: string[]) =>
      list.filter(p => !FOUR.includes(p) && !autorunOnly.includes(p)).sort();
    expect(others(permissionLists('product').permissions)).toEqual(others(permissionLists('autorun').permissions));
  });
});
