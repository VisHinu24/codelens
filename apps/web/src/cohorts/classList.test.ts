import { describe, expect, it } from 'vitest';
import { parseClassList } from './classList';

describe('class list', () => {
  it('reads rows, skips a header and blank lines, and keeps quoted commas', () => {
    const text = [
      'Name,Repository,Student ID,Branch',
      'Asha Rao,https://github.com/a/shop,asha@college.edu,main',
      '',
      '"Rao, Ben",https://github.com/b/shop',
    ].join('\r\n');
    expect(parseClassList(text)).toEqual({
      rows: [
        {
          submitterName: 'Asha Rao',
          repoUrl: 'https://github.com/a/shop',
          studentRef: 'asha@college.edu',
          branch: 'main',
        },
        { submitterName: 'Rao, Ben', repoUrl: 'https://github.com/b/shop' },
      ],
      errors: [],
    });
  });

  it('accepts tab-separated rows pasted from a spreadsheet', () => {
    expect(parseClassList('Asha\thttps://github.com/a/shop\troll-7').rows[0]).toMatchObject({
      submitterName: 'Asha',
      studentRef: 'roll-7',
    });
  });

  it('names the lines it cannot read', () => {
    expect(parseClassList('Asha,https://github.com/a/b\nonly-a-name').errors).toEqual([
      'Line 2: expected name, repository URL',
    ]);
  });
});
