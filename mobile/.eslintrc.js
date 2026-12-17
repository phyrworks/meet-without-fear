// AR2-2: console output reaches device logs and, in production, Sentry breadcrumbs. A console
// call may name ids, counts, lengths and flags, never what a user wrote or what the AI wrote to
// them. These selectors catch the common shapes: a content-named variable or response object
// passed whole, and a content-named property read (`data.message.content`, `x.draft.slice(0, 9)`)
// unless only its `.length`, id or metadata (`data.message.id`) or its truthiness (`!!x.content`)
// is logged. Error and Ably `reason` messages are allowed. An object under another name still
// gets through, so review console calls anyway.
const CONSOLE_CALL = "CallExpression[callee.object.name='console']";
const CONTENT_NAMES = 'message|messages|draft|content|text|prompt|suggestedContent|statement';
const WHOLE_OBJECT_NAMES = 'data|_data|result|response|res|suggestion|payload|body';
// A content-named read followed by one of these is fine; followed by another content name, the
// outer read is judged on its own.
const SAFE_NEXT_PROPERTY = `length|id|role|stage|type|status|${CONTENT_NAMES}`;
const CONSOLE_CONTENT_MESSAGE =
  'Do not log user or AI content: log ids, lengths or flags instead (AR2-2, see mobile/.eslintrc.js).';

module.exports = {
  extends: 'expo',
  ignorePatterns: ['/dist/*'],
  rules: {
    // eslint-config-expo 58 (SDK 58 upgrade, work-4aso.1) brings eslint-plugin-react-hooks 7, whose React Compiler
    // rules are errors by default. The code predates them: they are warnings until it is brought in line (follow-up).
    'react-hooks/refs': 'warn',
    'react-hooks/set-state-in-effect': 'warn',
    'react-hooks/preserve-manual-memoization': 'warn',
    'react-hooks/immutability': 'warn',
    'react-hooks/purity': 'warn',
    'no-restricted-syntax': [
      'error',
      {
        selector: `${CONSOLE_CALL} > Identifier[name=/^(${CONTENT_NAMES}|${WHOLE_OBJECT_NAMES})$/]`,
        message: CONSOLE_CONTENT_MESSAGE,
      },
      {
        selector:
          `${CONSOLE_CALL} MemberExpression[property.name=/^(${CONTENT_NAMES})$/]` +
          `:not(MemberExpression[property.name=/^(${SAFE_NEXT_PROPERTY})$/] > *)` +
          ":not(UnaryExpression[operator='!'] > *)" +
          ":not(UnaryExpression[operator='!'] > ChainExpression > *)" +
          ':not([object.name=/^(e|err|error|reason)$/])' +
          ':not([object.property.name=/^(error|reason)$/])',
        message: CONSOLE_CONTENT_MESSAGE,
      },
    ],
    'no-restricted-properties': ['error', { property: 'randomUUID', message: "UUIDv7 only: use uuidv7() from '@meet-without-fear/shared' (shared/src/utils/uuid-v7.ts), never v4." }],
    'no-restricted-imports': [
      'error',
      {
        paths: [
          { name: 'uuid', message: "UUIDv7 only: use uuidv7() from '@meet-without-fear/shared' (shared/src/utils/uuid-v7.ts), never v4." },
          { name: 'crypto', importNames: ['randomUUID'], message: "UUIDv7 only: use uuidv7() from '@meet-without-fear/shared' (shared/src/utils/uuid-v7.ts), never v4." },
        ],
      },
    ],
  },
  overrides: [
    {
      files: ['**/__tests__/**', '**/*.test.ts', '**/*.test.tsx'],
      rules: { 'no-restricted-properties': 'off', 'no-restricted-imports': 'off', 'no-restricted-syntax': 'off' },
    },
  ],
  settings: {
    'import/extensions': ['.js', '.jsx', '.ts', '.tsx'],
    'import/resolver': {
      typescript: {
        project: './tsconfig.json',
      },
    },
  },
};
