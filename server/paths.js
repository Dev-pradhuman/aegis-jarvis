import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SERVER_ROOT = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(SERVER_ROOT, '..');
export const DEFAULT_DATA_DIR = path.join(SERVER_ROOT, 'data');
export const DATA_DIR = process.env.JARVIS_DATA_DIR || DEFAULT_DATA_DIR;
export const DIST_DIR = path.join(PROJECT_ROOT, 'dist');
export const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');
export const PLUGINS_DIR = path.join(SERVER_ROOT, 'plugins');
