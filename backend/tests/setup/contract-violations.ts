/**
 * Runs after every test file (vitest setupFiles): any JSON response sent by a
 * registered route during that file must match the schema declared for its
 * status in src/routes/definitions. This turns the whole existing suite into
 * a contract check of the OpenAPI document (issue #1280).
 */
import { afterAll } from 'vitest';
import { getContractViolations } from '../../src/routes/define-route';

afterAll(() => {
  const violations = getContractViolations();
  if (violations.length > 0) {
    const lines = violations
      .slice(0, 20)
      .map((v) => `  ${v.method.toUpperCase()} ${v.path} -> ${v.status}: ${v.problem}`);
    throw new Error(
      `Responses did not match their route definitions (${violations.length}):\n${lines.join('\n')}`,
    );
  }
});
