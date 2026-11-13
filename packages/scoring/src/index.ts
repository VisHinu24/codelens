export * from './types';
export * from './categories';
export * from './rubric';

import { architecture, engineering, functionality, runnability, security } from './categories';
import type { CategoryResult, ScoringInput } from './types';

/** The five categories computed from the run (Understanding comes from the viva). */
export function scoreProject(input: ScoringInput): CategoryResult[] {
  return [
    runnability(input),
    functionality(input),
    architecture(input),
    security(input),
    engineering(input),
  ];
}
export * from './store';
