/** Parses a pasted class list: `name, repository URL, student ID (optional), branch (optional)`. */
export type ClassRow = {
  submitterName: string;
  repoUrl: string;
  studentRef?: string;
  branch?: string;
};

function splitCsvLine(line: string) {
  const cells: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',' || c === '\t') {
      cells.push(cell.trim());
      cell = '';
    } else cell += c;
  }
  cells.push(cell.trim());
  return cells;
}

export function parseClassList(text: string): { rows: ClassRow[]; errors: string[] } {
  const rows: ClassRow[] = [];
  const errors: string[] = [];
  text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .forEach((line, i) => {
      if (!line.trim()) return;
      const [name = '', repoUrl = '', studentRef = '', branch = ''] = splitCsvLine(line);
      // A header row from a spreadsheet.
      if (i === 0 && !/^https?:/i.test(repoUrl) && /name/i.test(name)) return;
      if (!name || !repoUrl) {
        errors.push(`Line ${i + 1}: expected name, repository URL`);
        return;
      }
      rows.push({
        submitterName: name,
        repoUrl,
        ...(studentRef ? { studentRef } : {}),
        ...(branch ? { branch } : {}),
      });
    });
  return { rows, errors };
}
