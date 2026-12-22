// eslint.config.mjs — R3-1082: ESLint 9 with only the shared type-aware rules
// (implementation_standards R17's mechanical half), spread from their one home in
// verify-checks; no rule name is spelled here. A general lint config is a separate
// decision.
//
// `npm run lint` is `eslint --max-warnings 0`; the scope lives here: src/, as
// tsconfig.json includes it. eslint-suppressions.json holds the accepted violations
// (none today) and may only shrink.

import ts from 'typescript-eslint';
import { typeAwareRules } from '@immediately-run/verify-checks/eslint-type-aware';

export default [
  {
    // ESLint lints JavaScript unless told otherwise; scripts/ and test/ are out of scope.
    name: 'global-ignores',
    ignores: ['**/*.{js,cjs,mjs}'],
  },
  {
    name: 'type-aware (R3-1082)',
    files: ['src/**/*.ts'],
    languageOptions: {
      parser: ts.parser,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    plugins: { '@typescript-eslint': ts.plugin },
    rules: { ...typeAwareRules },
  },
];
