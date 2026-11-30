#!/usr/bin/env node
/**
 * Production preflight (docs/runbooks/production-deploy.md). Reads files only; never calls a network.
 *
 *   node scripts/production-preflight.mjs [--github-output] [--dist <hotel-dist> <ops-dist>]
 *       Checks env.production of both wrangler.jsonc files. Prints every problem and exits 1 if any.
 *       --github-output  appends hotel_key, ops_key, hotel_origin, ops_origin to $GITHUB_OUTPUT
 *                        (publishable keys are public), only when the checks passed.
 *       --dist           then also checks the built bundles for the right Clerk key.
 *   node scripts/production-preflight.mjs --secrets <hotel.json> <ops.json>
 *       Checks `wrangler secret list` output by secret NAME only.
 *   node scripts/production-preflight.mjs --bookmark <file>
 *       Prints the D1 Time Travel bookmark from `wrangler d1 time-travel info --json` output.
 *
 * Wrangler config comments are allowed: files are parsed with TypeScript's JSONC reader.
 */
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  ADMIN_FILE,
  HOTEL_REQUIRED_SECRETS,
  OPS_REQUIRED_SECRETS,
  PMS_FILE,
  checkDistKeys,
  extractBookmark,
  validateProductionConfig,
  validateSecretList,
} from './lib/production-deploy.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RUNBOOK = 'docs/runbooks/production-deploy.md';

function fail(lines) {
  for (const l of lines) console.error(`- ${l}`);
  process.exit(1);
}

function readJsonc(relPath) {
  const text = readFileSync(join(ROOT, relPath), 'utf8');
  const { config, error } = ts.parseConfigFileTextToJson(relPath, text);
  if (error || config === undefined || config === null || typeof config !== 'object') {
    throw new Error(`${relPath}: cannot be parsed as JSON with comments`);
  }
  return config;
}

/** File text, or '' when it cannot be read (the checks then fail closed). */
function readText(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

function listBuiltFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(m?js|html)$/.test(name)) out.push({ path: p, text: readFileSync(p, 'utf8') });
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

function runConfig(args) {
  let pms;
  let admin;
  try {
    pms = readJsonc(PMS_FILE);
    admin = readJsonc(ADMIN_FILE);
  } catch (e) {
    fail([e.message]);
  }
  const result = validateProductionConfig({ pms, admin });
  for (const w of result.warnings) console.warn(`warning: ${w}`);
  if (result.errors.length > 0) {
    console.error(`Production preflight FAILED: ${result.errors.length} problem(s).`);
    fail(result.errors);
  }
  console.log('Production config: OK');

  if (args.includes('--github-output')) {
    const file = process.env.GITHUB_OUTPUT;
    if (!file) fail(['--github-output was given but GITHUB_OUTPUT is not set']);
    const lines = Object.entries(result.outputs).map(([k, v]) => {
      if (/[\r\n]/.test(v)) fail([`refusing to write ${k}: value has a line break`]);
      return `${k}=${v}`;
    });
    appendFileSync(file, `${lines.join('\n')}\n`);
    console.log('Wrote hotel_key, ops_key, hotel_origin, ops_origin to GITHUB_OUTPUT.');
  }

  const di = args.indexOf('--dist');
  if (di !== -1) {
    const hotelDir = args[di + 1];
    const opsDir = args[di + 2];
    if (!hotelDir || !opsDir) fail(['--dist needs two directories: <hotel-dist> <ops-dist>']);
    const stagingKeys = result.stagingKeys;
    const errors = [
      ...checkDistKeys({
        label: `${hotelDir} (hotel app)`,
        files: listBuiltFiles(resolve(hotelDir)),
        ownKey: result.outputs.hotel_key,
        otherKey: result.outputs.ops_key,
        stagingKeys,
      }),
      ...checkDistKeys({
        label: `${opsDir} (Ops Console)`,
        files: listBuiltFiles(resolve(opsDir)),
        ownKey: result.outputs.ops_key,
        otherKey: result.outputs.hotel_key,
        stagingKeys,
      }),
    ];
    if (errors.length > 0) {
      console.error(`Built-bundle check FAILED: ${errors.length} problem(s).`);
      fail(errors);
    }
    console.log('Built bundles: each app carries its own production Clerk key and no staging key.');
  }
}

function runSecrets(args) {
  const i = args.indexOf('--secrets');
  const hotelFile = args[i + 1];
  const opsFile = args[i + 2];
  if (!hotelFile || !opsFile) fail(['--secrets needs two files: <hotel.json> <ops.json>']);
  const errors = [
    ...validateSecretList(readText(hotelFile), HOTEL_REQUIRED_SECRETS, 'hotel app Worker (production)'),
    ...validateSecretList(readText(opsFile), OPS_REQUIRED_SECRETS, 'Ops Console Worker (production)'),
  ];
  if (errors.length > 0) {
    console.error(`Secret check FAILED: ${errors.length} problem(s). Set missing secrets as described in ${RUNBOOK}.`);
    fail(errors);
  }
  console.log('Production secrets: all required names are set on both Workers.');
}

function runBookmark(args) {
  const file = args[args.indexOf('--bookmark') + 1];
  const bookmark = file ? extractBookmark(readText(file)) : null;
  if (!bookmark) fail(['could not read a D1 Time Travel bookmark from the wrangler output']);
  console.log(bookmark);
}

const args = process.argv.slice(2);
if (args.includes('--secrets')) runSecrets(args);
else if (args.includes('--bookmark')) runBookmark(args);
else runConfig(args);
