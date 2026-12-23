import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../src/server-mvp';
import { VERSION } from '../src/generated/build-info';

const backendDir = join(__dirname, '..');
const packageVersion = JSON.parse(readFileSync(join(backendDir, 'package.json'), 'utf8')).version;

describe('version reporting', () => {
  it('generated build info matches package.json', () => {
    expect(VERSION).toBe(packageVersion);
  });

  it('the drift check passes on the committed generated files', () => {
    const result = spawnSync('node', ['scripts/generate-runtime-files.mjs', '--check'], {
      cwd: backendDir,
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
  });

  it('GET /api/health reports the package version', async () => {
    const response = await request(app).get('/api/health');
    expect(response.status).toBe(200);
    expect(response.body.version).toBe(packageVersion);
  });

  it('GET / and /api/health/detail report the same version', async () => {
    expect((await request(app).get('/')).body.version).toBe(packageVersion);
    const detail = await request(app).get('/api/health/detail');
    expect(detail.body.version).toBe(packageVersion);
  });
});
