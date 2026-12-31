import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';
import { beforeAll, afterEach, afterAll } from 'vitest';
import Note from '../src/models/Note.js';
import { resetRateLimiters } from '../src/middleware/rateLimit.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const REQUIRED_TEST_DB_NAME = 'vapormic_test';
const DEFAULT_TEST_MONGODB_URI = `mongodb://127.0.0.1:27017/${REQUIRED_TEST_DB_NAME}`;

const realUploadsDir = path.resolve(__dirname, '../uploads');

const parseDbNameFromUri = (uri) => {
  if (!uri || typeof uri !== 'string') {
    throw new Error('[Test Safety] Missing test MongoDB URI. Aborting.');
  }

  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error(`[Test Safety] Invalid test MongoDB URI: "${uri}". Aborting.`);
  }

  return parsed.pathname.replace(/^\/+/, '');
};

const assertSafeUri = (uri) => {
  const dbName = parseDbNameFromUri(uri);
  if (dbName !== REQUIRED_TEST_DB_NAME) {
    throw new Error(
      `[Test Safety] Refusing to use database "${dbName}". Only "${REQUIRED_TEST_DB_NAME}" is allowed.`
    );
  }
};

const assertSafeTestDatabase = () => {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error(
      `[Test Safety] NODE_ENV must be "test" (got "${process.env.NODE_ENV}"). Aborting.`
    );
  }

  const dbName = mongoose.connection.name;
  if (dbName !== REQUIRED_TEST_DB_NAME) {
    throw new Error(
      `[Test Safety] Refusing operation on database "${dbName}". Only "${REQUIRED_TEST_DB_NAME}" is allowed.`
    );
  }
};

const assertSafeTempUploadsDir = (dirPath) => {
  const resolved = path.resolve(dirPath);
  if (!resolved || resolved === realUploadsDir) {
    throw new Error(
      `[Test Safety] Refusing to use uploads directory "${resolved}". Must be isolated from "${realUploadsDir}".`
    );
  }
  const tmpRoot = path.resolve(os.tmpdir());
  if (!resolved.startsWith(tmpRoot + path.sep)) {
    throw new Error(
      `[Test Safety] Temporary uploads directory "${resolved}" must be inside OS temp directory "${tmpRoot}".`
    );
  }
};

// Always ignore any dev/prod MONGODB_URI and only accept TEST_MONGODB_URI or the dedicated default.
const testMongoUri = process.env.TEST_MONGODB_URI || DEFAULT_TEST_MONGODB_URI;
assertSafeUri(testMongoUri);

// Set test environment variables before test files import app / upload middleware.
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = testMongoUri;

const tempUploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vapormic-test-uploads-'));
assertSafeTempUploadsDir(tempUploadsDir);
process.env.UPLOADS_DIR = tempUploadsDir;

beforeAll(async () => {
  assertSafeUri(testMongoUri);
  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(testMongoUri);
  }
  try {
    assertSafeTestDatabase();
  } catch (error) {
    await mongoose.disconnect();
    throw error;
  }
});

afterEach(async () => {
  // Verify database safety before every destructive cleanup operation.
  assertSafeTestDatabase();
  await Note.deleteMany({});
  await resetRateLimiters();

  // Verify temp upload directory isolation before deleting test files.
  assertSafeTempUploadsDir(tempUploadsDir);
  if (fs.existsSync(tempUploadsDir)) {
    for (const entry of fs.readdirSync(tempUploadsDir)) {
      fs.rmSync(path.join(tempUploadsDir, entry), { recursive: true, force: true });
    }
  }
});

afterAll(async () => {
  if (mongoose.connection.readyState !== 0) {
    // Verify database safety before dropping the test database.
    assertSafeTestDatabase();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }

  assertSafeTempUploadsDir(tempUploadsDir);
  if (fs.existsSync(tempUploadsDir)) {
    fs.rmSync(tempUploadsDir, { recursive: true, force: true });
  }
});
