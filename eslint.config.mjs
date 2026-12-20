import firebaseRulesPlugin from '@firebase/eslint-plugin-security-rules';

export default [
  {
    ignores: ['dist/**/*', 'server/**', 'engine/**', 'node_modules/**'],
  },
  firebaseRulesPlugin.configs['flat/recommended'],
];
