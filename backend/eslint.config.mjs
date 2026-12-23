// ESLint flat config for the Quittance backend.
// `no-console` is an error across backend/src. The only allowed exception is
// the startup banner in server-mvp.ts, which carries an explicit disable
// comment around the banner itself. Application logs go through utils/log.ts.
export default [
  {
    ignores: ['dist/', 'node_modules/'],
  },
  {
    files: ['src/**/*.ts'],
    rules: {
      'no-console': 'error',
    },
  },
];
